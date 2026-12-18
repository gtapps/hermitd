import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { installHost } from './lib/host-install';
import { isContainer } from './lib/container';
import { resolvePlugin, isResolveError } from './lib/domain-hatch/resolve';
import { isDockerProject, marketplace, readRegistry, registerProject, prune } from './lib/host-registry';
import { dockerTransport, tmuxTransport, readRuntime, projectStatus, renderStatus, inspect } from './lib/hermit-status';
import { hostDriftRow, verdictLine } from './doctor-check';
import { browserEnabled } from './lib/browser-runtime';
import { printJson } from './lib/cli';
import { inside } from './lib/credproxy';
import { resolveProjection } from './lib/cc-compat';
import { classifyPlugins, appendHistory, spawnCommand, type PluginRow } from './lib/update-sequence';
import { formatCoreCandidate, normalizeExpectedCoreVersion, resolveCoreCandidate, withHostMarketplaceLock } from './lib/marketplace-catalog';
import { utcISOStamp } from './lib/time';
import { actorName, appendEvent, join, mint, parseActor } from './lib/upgrade-attempt';
import { askTerminal, askWithTimeout, UPDATE_PROMPT_TIMEOUT_MS } from './lib/terminal-prompt';

const coreRoot = path.resolve(import.meta.dir, '..');
const bunIsolation = '--config=/dev/null --no-env-file';
function restoreTmuxEnvironment(project: string): void {
  delete process.env.BUN_OPTIONS;
  let contents: string;
  try { contents = fs.readFileSync(path.join(project, '.env'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const [key, value] of Object.entries(parseEnv(contents))) {
    if (key !== 'BUN_OPTIONS' && key !== 'BASH_ENV') process.env[key] ??= value;
  }
}
function execute(command: string, args: string[], project: string, env: Record<string, string> = {}, pipeStderr = false): number {
  const result = spawnSync(command, args, {
    cwd: project, env: { ...process.env, ...env },
    ...(pipeStderr ? { stdio: ['inherit', 'inherit', 'pipe'], maxBuffer: 64 * 1024 * 1024 } : { stdio: 'inherit' }),
  });
  if (pipeStderr && result.stderr?.length) process.stderr.write(result.stderr);
  if (result.error) console.error(`[hermit] ${result.error.message}`);
  return result.status ?? 1;
}
function wrapper(project: string, name: string, args: string[]): number {
  return execute('bash', [path.join(project, '.hermit/bin', name), ...args], project);
}
function findProject(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    // A projected .hermit/ resolves to the real root above it.
    if (fs.existsSync(path.join(dir, '.hermit/config.json'))) {
      const hermit = resolveProjection(path.join(dir, '.hermit'));
      return fs.realpathSync(path.dirname(hermit));
    }
    if (dir === path.dirname(dir)) return;
  }
}
function warnProjectContainsHostConfig(project: string, root: string): void {
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const canonical = (candidate: string) => {
    try { return fs.realpathSync(candidate); } catch { return path.resolve(candidate); }
  };
  if (inside(canonical(root), project) || inside(canonical(configDir), project)) {
    console.error('[hermit] Warning: this project contains the host Claude configuration or plugin. The agent can change code the host runs.');
  }
}
function registry(root: string) { const mp = marketplace(root); return mp ? readRegistry(mp) : []; }
const SUBCOMMANDS: Record<string, string[]> = {
  skills: ['status', 'restore', 'archive', 'pin', 'unpin', 'rollback'],
  pause: ['on', 'off', 'snooze', 'status'], watchdog: ['run', 'install', 'uninstall'],
  docker: ['up', 'down', 'attach', 'agents', 'bash', 'login', 'setup-token', 'logs', 'restart', 'update', 'doctor'],
  credproxy: ['map', 'unmap', 'local', 'status', 'set', 'unset', 'render'],
  connector: ['enable', 'disable', 'status', 'pair', 'list', 'revoke', 'render'],
  approve: [],
};
const VERBS = ['status', 'start', 'stop', 'restart', 'attach', 'agents', 'update', 'doctor', 'docker', 'pause', 'watchdog', 'skills', 'run', 'install', 'register', 'credproxy', 'connector', 'approve', 'setup', 'mcp', 'audit'];
const USAGE = 'Usage: hermitd list|status|start|stop|restart|attach|agents|update|doctor|prune|docker|pause|watchdog|skills|run|credproxy|connector|approve|setup|mcp|audit [name] [args]';
const VERB_USAGE: Record<string, string> = {
  list: 'hermitd list [--json]', status: 'hermitd status [name] [--json]', prune: 'hermitd prune [name]',
  start: 'hermitd start [name] [--resume] [--build]', attach: 'hermitd attach [name] [--ignore-size]', restart: 'hermitd restart [name] [--fresh] [--build]',
  update: 'hermitd update [name] [--actor kind:id] [--expected-core-version <ver>] [--dry-run] [--yes] [--no-cc-update] [--plugins-only | --cc-only]', doctor: 'hermitd doctor [name] [--fix]', setup: 'hermitd setup [skill]',
  mcp: 'hermitd mcp serve [--roots <dir,dir>]', approve: 'hermitd approve [name]', audit: 'hermitd audit [name] [--days N] [--json] [--model <m>] [--effort <e>]', run: 'hermitd run [name] <script> [args]',
};
const HELP = ['--help', '-h'];
function usage(verb: string): string {
  if (VERB_USAGE[verb]) return `Usage: ${VERB_USAGE[verb]}`;
  if (!VERBS.includes(verb)) return USAGE;
  const subs = SUBCOMMANDS[verb];
  return subs?.length ? `Usage: hermitd ${verb} [name] ${subs.join('|')} [args]` : `Usage: hermitd ${verb} [name]`;
}
function target(args: string[], verb: string, cwd: string, root: string): string {
  const first = verb === 'setup' ? undefined : args[0];
  const matches = registry(root).filter(row => row.name === first || row.agent_name === first);
  if (matches.length > 1) throw new Error(`Ambiguous name ${first}: ${matches.map(row => row.project_dir).join(', ')}`);
  if (matches.length === 1) { args.shift(); return matches[0].project_dir; }
  if (first && !first.startsWith('-') && verb !== 'run' && !(SUBCOMMANDS[verb] ?? []).includes(first)) throw new Error(`Unknown hermit: ${first}`);
  const project = findProject(cwd);
  if (!project) throw new Error('No hermit project here. Pass a registered name.');
  return project;
}
function hostPlugins(project: string): any[] {
  const result = inspect('claude', ['plugin', 'list', '--json'], project);
  if (result.error || result.status !== 0) throw new Error('Could not read claude plugin list --json');
  const list = JSON.parse(result.stdout);
  if (!Array.isArray(list)) throw new Error('Invalid claude plugin list --json');
  return list;
}

export function hostInstall(project: string, list = hostPlugins(project)) {
  // `project` is a realpath; compare Claude Code's projectPath the same way (macOS /var -> /private/var, symlinked folders).
  const canonical = (p: unknown) => { if (typeof p !== 'string') return p; try { return fs.realpathSync(p); } catch { return p; } };
  const resolved = resolvePlugin(list.map(p => ({ ...p, projectPath: canonical(p?.projectPath) })), 'hermitd', project);
  if (isResolveError(resolved)) throw new Error(resolved.message);
  const ranks = ['local', 'project', 'user'];
  const entry = list.filter(p => p.enabled === true && p.id?.startsWith('hermitd@') && p.installPath === resolved.installPath
    && (p.scope === 'user' || canonical(p.projectPath) === project)).sort((a, b) => ranks.indexOf(a.scope) - ranks.indexOf(b.scope))[0];
  if (!entry) throw new Error('Core installation binding is unavailable');
  return { id: entry.id as string, scope: entry.scope as string, version: String(entry.version ?? ''), projectPath: entry.projectPath as string | undefined, installPath: resolved.installPath };
}
function dockerScript(project: string, args: string[], root: string, env: Record<string, string> = {}): number {
  return execute('bash', [path.join(root, 'scripts/hermitd-docker.sh'), ...args], project, env);
}

function dockerInstalledRows(project: string): PluginRow[] {
  // Read the running container by its Docker labels. Loading a pending Compose
  // file just to show the plan would read inputs before terminal approval.
  const listing = inspect('docker', [
    'ps', '--filter', 'label=com.docker.compose.service=hermit',
    '--filter', `label=com.docker.compose.project.working_dir=${project}`, '--format', '{{.ID}}',
  ], project);
  const ids = listing.stdout.trim().split(/\s+/).filter(Boolean);
  if (listing.status !== 0 || ids.length !== 1 || !/^[0-9a-f]{12,64}$/.test(ids[0])) {
    throw new Error('The project needs one running Docker agent to plan the update. Run: hermitd doctor');
  }
  const result = inspect('docker', ['exec', '--workdir', project, ids[0], 'claude', 'plugin', 'list', '--json'], project);
  if (result.status !== 0) throw new Error('Could not read the Docker agent’s installed plugins. Run: hermitd doctor');
  const list: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(list)) throw new Error('Invalid Docker agent plugin list.');
  return classifyPlugins(list, project, true).update;
}

async function updateProject(project: string, args: string[], docker: boolean, timeoutMs: number): Promise<number> {
  const actorIdx = args.indexOf('--actor');
  const actorArg = actorIdx < 0 ? undefined : args.splice(actorIdx, 2)[1];
  if (actorIdx >= 0 && !actorArg) throw new Error(usage('update'));
  const actor = parseActor(actorArg ?? process.env.HERMIT_UPGRADE_ACTOR ?? (process.stdin.isTTY ? 'operator:terminal' : 'cli'));
  if (!actor) throw new Error('Invalid update actor.');
  let rawExpected: string | undefined;
  const eqIdx = args.findIndex(arg => arg.startsWith('--expected-core-version='));
  if (eqIdx >= 0) {
    rawExpected = args.splice(eqIdx, 1)[0].slice('--expected-core-version='.length);
    if (!rawExpected) throw new Error(usage('update'));
  } else {
    const expIdx = args.indexOf('--expected-core-version');
    if (expIdx >= 0) {
      rawExpected = args.splice(expIdx, 2)[1];
      if (!rawExpected || rawExpected.startsWith('-')) throw new Error(usage('update'));
    }
  }
  const expectedCoreVersion = rawExpected === undefined ? undefined : normalizeExpectedCoreVersion(rawExpected);
  if (rawExpected !== undefined && !expectedCoreVersion) {
    throw new Error(`Invalid --expected-core-version '${rawExpected}' (expected semver like 1.4.61).`);
  }
  const expectedArgs = expectedCoreVersion ? ['--expected-core-version', expectedCoreVersion] : [];
  const list = hostPlugins(project);
  const host = hostInstall(project, list);
  const pluginsOnly = args.includes('--plugins-only');
  const ccOnly = args.includes('--cc-only');
  if (docker && ccOnly && expectedCoreVersion) throw new Error('--expected-core-version cannot be combined with --cc-only.');
  if (args.includes('--dry-run')) {
    if (!docker) return execute('bash', [path.join(host.installPath, 'scripts/hermitd-update.sh'), ...args, ...expectedArgs], project);
    console.log('[hermit] Dry run: skipping the host core update.');
    return dockerScript(project, ['update', ...args, ...expectedArgs], host.installPath);
  }
  const allowed = docker ? ['--yes', '-y', '--plugins-only', '--cc-only'] : ['--yes', '-y', '--no-cc-update'];
  if (args.some(arg => !allowed.includes(arg))) throw new Error(usage('update'));
  if (docker && pluginsOnly && ccOnly) throw new Error('--cc-only and --plugins-only are mutually exclusive.');
  const rows = docker ? (ccOnly ? [] : dockerInstalledRows(project)) : classifyPlugins(list, project).update;
  if (docker) {
    console.log('[hermit] Update plan (installed versions):');
    for (const row of rows) console.log(`  - ${row.id} (${row.scope}, v${row.version})`);
    if (expectedCoreVersion) console.log(`  Expected core version: v${expectedCoreVersion}`);
    if (!pluginsOnly) console.log('  Claude Code: rebuild the Docker image.');
  }
  if (!rows.length && (!docker || pluginsOnly)) {
    console.log('[hermit] Nothing to update.');
    return 0;
  }
  const dir = path.join(project, '.hermit');
  const { attempt_id: id } = mint(dir, {
    source: 'update', requested_by: actor,
    targets: rows.map(row => ({ plugin: row.id.split('@')[0], from: row.version, to: row.version })),
  });
  const env = { HERMIT_UPGRADE_ATTEMPT: id, HERMIT_UPGRADE_ACTOR: actorName(actor) };
  if (!docker) return execute('bash', [path.join(host.installPath, 'scripts/hermitd-update.sh'), ...args, ...expectedArgs], project, env);
  if (!args.includes('--yes') && !args.includes('-y')) {
    const answer = await askWithTimeout(signal => askTerminal('Continue? [y/N] ', signal), timeoutMs);
    if (!answer || !/^(y|yes)$/i.test(answer.trim())) {
      appendEvent(dir, id, 'cancelled', { reason: answer === undefined ? 'confirmation_timeout' : 'declined' });
      console.log('[hermit] Aborted.');
      return 0;
    }
  }
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  // A core older than Docker approval has no checker; the updated install's lifecycle records the baseline after the host update.
  const approve = path.join(host.installPath, 'scripts/approve.ts');
  if (fs.existsSync(approve)) {
    appendEvent(dir, id, 'stage', { stage: 'awaiting_approval', state: 'awaiting_approval' });
    const approval = execute(process.execPath, [approve, project], '/', {
      ...env, BUN_OPTIONS: bunIsolation, HERMIT_APPROVE_SUMMARY: '',
    });
    if (approval !== 0) {
      console.error('[hermit] Nothing was applied. A pending approval stays recorded as waiting.');
      dockerScript(project, ['notify-approval'], host.installPath, env);
      return approval;
    }
  }
  const recordHostBlock = (
    reason: 'expected_core_version_mismatch' | 'core_catalog_unreadable',
    detail: string,
    meta: { resolvedVersion?: string | null; ref?: string | null; revision?: string | null } = {},
  ) => {
    console.error(`[hermit] ${detail}`);
    const fields = {
      expected_core_version: expectedCoreVersion,
      resolved_core_version: meta.resolvedVersion ?? null,
      marketplace_ref: meta.ref ?? null,
      marketplace_revision: meta.revision ?? null,
    };
    try { appendEvent(dir, id, 'blocked', { reason, detail, ...fields }); } catch {}
    try {
      // The physical state folder, as the Docker update target writes it: the agent can plant a symlink here.
      const hermitDir = path.join(fs.realpathSync(project), '.hermit');
      if (fs.realpathSync(hermitDir) !== hermitDir) throw new Error('unsafe_state_dir');
      const stateDir = path.join(hermitDir, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      if (fs.realpathSync(stateDir) !== stateDir) throw new Error('unsafe_state_dir');
      appendHistory(path.join(stateDir, 'update-history.jsonl'), {
        doctor: { status: 'skipped', reason: 'blocked' },
        ts: utcISOStamp(),
        trigger: 'hermitd-docker update',
        mode: ccOnly ? 'cc-only' : pluginsOnly ? 'plugins-only' : 'full',
        plugins: rows.map(row => ({ id: row.id, scope: row.scope, before: row.version, after: row.version, status: 'unchanged' })),
        ...fields,
        pins_verified: false,
        restarted: false,
        await: { status: 'blocked', reason },
        attempt_id: id,
      });
    } catch {}
  };
  if (host.scope === 'user') console.error(`[hermit] Skipping shared user-scope host update: run \`claude plugin update ${host.id} --scope user\`, then \`hermitd update\`.`);
  else if (expectedCoreVersion) {
    const hostMp = host.id.split('@')[1] ?? '';
    if (!hostMp) {
      recordHostBlock('core_catalog_unreadable', `Expected core version v${expectedCoreVersion}, but host core plugin '${host.id}' has no marketplace; stopping before moving pins.`);
      return 1;
    }
    const hostRun = (argv: string[]) => spawnCommand(argv, project, { env: { ...env, BUN_OPTIONS: '' } });
    let blockedCode: number | null = null;
    let hostPinMoved = false;
    try {
      await withHostMarketplaceLock(hostMp, async () => {
        const refresh = await hostRun(['claude', 'plugin', 'marketplace', 'update', hostMp]);
        if (refresh.code !== 0) {
          recordHostBlock('core_catalog_unreadable', `Expected core version v${expectedCoreVersion}, but refreshing host marketplace '${hostMp}' failed (exit ${refresh.code}); stopping before moving pins.`);
          blockedCode = 1;
          return;
        }
        const res = await resolveCoreCandidate(hostRun, hostMp);
        if (!res.ok) {
          recordHostBlock('core_catalog_unreadable', `Expected core version v${expectedCoreVersion}, but host marketplace '${hostMp}' catalog could not be read (${res.reason}: ${res.detail}); stopping before moving pins.`, { ref: res.ref ?? null, revision: res.revision ?? null });
          blockedCode = 1;
          return;
        }
        if (res.candidate.version !== expectedCoreVersion) {
          recordHostBlock('expected_core_version_mismatch', `Expected core version v${expectedCoreVersion}, but host ${formatCoreCandidate(res.candidate)} resolved; stopping before moving pins.`, { resolvedVersion: res.candidate.version, ref: res.candidate.ref, revision: res.candidate.revision });
          blockedCode = 1;
          return;
        }
        const code = execute('claude', ['plugin', 'update', host.id, '--scope', host.scope], project, { ...env, BUN_OPTIONS: '' });
        if (code !== 0) {
          appendEvent(dir, id, 'failed', { stage: 'host_pin', reason: 'host_update_failed', detail: { exit_code: code } });
          blockedCode = code;
          return;
        }
        hostPinMoved = true;
        const postHost = hostInstall(project);
        if (postHost.version !== expectedCoreVersion) {
          const detail = postHost.version
            ? `host core pin is v${postHost.version} after the update`
            : 'the host core pin could not be read back after the update';
          recordHostBlock('expected_core_version_mismatch', `Expected core version v${expectedCoreVersion}, but ${detail}; stopping before container update.`, { resolvedVersion: postHost.version || null, ref: res.candidate.ref, revision: res.candidate.revision });
          blockedCode = 1;
        }
      }, { required: true });
    } catch (error) {
      const stop = hostPinMoved ? 'stopping before container update' : 'stopping before moving pins';
      recordHostBlock('core_catalog_unreadable', `Expected core version v${expectedCoreVersion}, but ${(error as Error).message}; ${stop}.`);
      return 1;
    }
    if (blockedCode !== null) return blockedCode;
  } else {
    const code = execute('claude', ['plugin', 'update', host.id, '--scope', host.scope], project, { ...env, BUN_OPTIONS: '' });
    if (code !== 0) {
      appendEvent(dir, id, 'failed', { stage: 'host_pin', reason: 'host_update_failed', detail: { exit_code: code } });
      return code;
    }
  }
  const fresh = hostInstall(project);
  return dockerScript(project, ['update', ...args.filter(arg => arg !== '-y' && arg !== '--yes'), '--yes', ...expectedArgs], fresh.installPath, env);
}
type DoctorCheck = { id: string; status: 'ok' | 'warn' | 'fail'; detail: string; fix?: string; installed_version?: string };
/**
 * An update passes its attempt id to the doctor --fix it runs, and the value can outlive the update
 * in a terminal's environment. The update writes its history row after that doctor run, so an
 * attempt with a row, a cancelled one, or an unknown id is not a running update. A stop before
 * any plugin update leaves no row, so an attempt untouched for two hours is not running either;
 * a running update's longest quiet stretch is its upgrade wait (30 + 15 minute caps).
 */
function updateRunning(project: string, id: string | undefined): boolean {
  if (!id) return false;
  const dir = path.join(project, '.hermit');
  const attempt = join(dir, id);
  if (!attempt || attempt.state === 'cancelled' || !(Date.now() - Date.parse(attempt.updated_at) <= 2 * 60 * 60_000)) return false;
  let history = '';
  try { history = fs.readFileSync(path.join(dir, 'state', 'update-history.jsonl'), 'utf8'); } catch {}
  return !history.split('\n').some(line => {
    try { return JSON.parse(line).attempt_id === id; } catch { return false; }
  });
}

function doctorProject(project: string, args: string[], useDocker: boolean, up: boolean): number {
  const fix = args[0] === '--fix';
  if (args.length > (fix ? 1 : 0)) throw new Error(usage('doctor'));
  let host: ReturnType<typeof hostInstall>;
  try { host = hostInstall(project); }
  catch (error) {
    console.error(`doctor needs \`claude plugin list\` to find the installed plugin: ${error instanceof Error ? error.message : error}. Check \`claude --version\`.`);
    return 1;
  }
  const runtime = useDocker ? {} : readRuntime(project);
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: host.installPath,
    ...(runtime.config_dir ? { CLAUDE_CONFIG_DIR: runtime.config_dir } : {}) };
  const capture = (command: string, argv: string[]) => {
    const result = spawnSync(command, argv, { cwd: project, env, encoding: 'utf8', timeout: 120000 });
    if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`);
    try { return JSON.parse(result.stdout); }
    catch { throw new Error('malformed doctor output'); }
  };
  const dockerArgs = (argv: string[]) => [path.join(host.installPath, 'scripts/hermitd-docker.sh'), 'doctor', ...argv];
  // The container cannot see the host's Tailscale, so the host checks phone sign-in, once:
  // a repair does not change it.
  const hermitDir = path.join(project, '.hermit');
  const hostDrift = useDocker && browserEnabled(hermitDir) ? hostDriftRow({ hermitDir }, undefined, 'browser-host') : null;
  const checks = (): DoctorCheck[] => {
    const report = useDocker ? capture('bash', dockerArgs([]))
      : capture(process.execPath, [path.join(host.installPath, 'scripts/doctor-check.ts'), path.join(project, '.hermit')]);
    if (!Array.isArray(report?.checks) || report.checks.length === 0 || !report.checks.every((row: DoctorCheck) =>
      row && typeof row.id === 'string' && ['ok', 'warn', 'fail'].includes(row.status) && typeof row.detail === 'string')) {
      throw new Error('malformed doctor report');
    }
    return hostDrift ? [...report.checks, hostDrift] : report.checks;
  };
  const before = checks();
  let after = before;
  if (fix) {
    const outcomes = new Map<string, string>();
    for (const row of before) {
      if (!row.fix || outcomes.has(row.fix)) continue;
      try {
        if (row.fix === 'evolve') {
          if (!up) outcomes.set(row.fix, 'skipped: start the agent with `hermitd start`; the upgrade runs at start');
          else if (!row.installed_version) outcomes.set(row.fix, 'failed: installed version missing');
          else {
            const result = useDocker ? capture('bash', dockerArgs(['evolve', row.installed_version]))
              : capture(process.execPath, [path.join(host.installPath, 'scripts/harness-request.ts'), '/reload-plugins', '--then',
                '/hermitd:hermit-evolve', 'unattended', '--expect-version', row.installed_version, '--purpose', 'upgrade']);
            outcomes.set(row.fix, result?.status === 'queued' ? 'queued' : result?.status === 'skipped'
              ? `skipped: ${result.reason ?? 'unknown'}` : `failed: ${result?.reason ?? result?.error ?? 'invalid repair output'}`);
          }
        } else if (row.fix === 'watchdog-install') {
          if (useDocker) outcomes.set(row.fix, 'skipped: watchdog install needs tmux mode');
          else {
            const code = wrapper(project, 'hermitd-watchdog', ['install']);
            outcomes.set(row.fix, code === 0 ? 'applied' : `failed: exit ${code}`);
          }
        } else if (row.fix === 'rebuild') {
          if (!useDocker) outcomes.set(row.fix, 'skipped: rebuild needs a Docker agent');
          else if (updateRunning(project, process.env.HERMIT_UPGRADE_ATTEMPT)) outcomes.set(row.fix, 'skipped: rebuild skipped during update; run `hermitd doctor --fix`');
          else if (!process.stdin.isTTY) outcomes.set(row.fix, 'skipped: rebuild needs a terminal; run `hermitd doctor --fix` on the host');
          else {
            console.log("Rebuilding the agent's image (a few minutes)...");
            const code = dockerScript(project, ['doctor', 'rebuild', ...(row.installed_version ? [row.installed_version] : [])], host.installPath);
            outcomes.set(row.fix, code === 0 ? 'applied' : `failed: exit ${code}`);
          }
        } else outcomes.set(row.fix, 'skipped: unknown repair');
      } catch (error) { outcomes.set(row.fix, `failed: ${error instanceof Error ? error.message : error}`); }
    }
    const rebuilt = outcomes.get('rebuild') === 'applied';
    if ([...outcomes.values()].some(outcome => outcome === 'applied' || outcome === 'queued')) {
      try { after = checks(); }
      catch (error) {
        if (!rebuilt) throw error;
        after = [{ id: 'recheck', status: 'warn', detail: `${error instanceof Error ? error.message : error}; rerun \`hermitd doctor\` once the agent has started` }];
      }
    }
    for (const [repair, outcome] of outcomes) {
      let suffix = '';
      if (repair === 'watchdog-install' && outcome === 'applied'
        && before.some(row => row.fix === repair && after.some(check => check.id === row.id && check.status !== 'ok'))) {
        suffix = '; the next scheduled run (within 5 minutes) confirms it';
      } else if (repair === 'rebuild' && rebuilt) {
        suffix = '; the container stayed up, the agent may still be starting';
      }
      console.log(`${repair}: ${outcome}${suffix}`);
    }
    const fixed = before.filter(row => row.fix && row.fix !== 'evolve' && row.fix !== 'rebuild' && row.status !== 'ok'
      && after.some(check => check.id === row.id && check.status === 'ok')).length + Number(rebuilt);
    console.log(`Fixed ${fixed}`);
  }
  const remaining = after.filter(row => row.status !== 'ok');
  const visible = after.filter(row => row.status !== 'ok' || (useDocker && row.id === 'image'));
  visible.forEach((row, i) => console.log(`${i + 1}. ${row.status} ${row.id}: ${row.detail}`));
  if (!remaining.length) console.log('All checks passed.');
  else if (!remaining.some(row => row.status === 'fail')) console.log(`No failures; ${remaining.length} warning(s).`);
  if (!fix) {
    const repairs = before.filter(row => row.fix).length;
    if (repairs) console.log(`\`hermitd doctor --fix\` applies ${repairs} safe repair(s)`);
  }
  return verdictLine(after).startsWith('FAIL') ? 1 : 0;
}
// The core install the audit runs from: a caller's HERMIT_PLUGIN_ROOT when it names a core
// plugin root, otherwise the agent's installed core.
function auditInstall(project: string): string {
  const pinned = process.env.HERMIT_PLUGIN_ROOT;
  if (pinned) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(pinned, '.claude-plugin/plugin.json'), 'utf8'))?.name === 'hermitd') return pinned;
    } catch { /* not a core root; fall back to the install */ }
  }
  return hostInstall(project).installPath;
}
// `--restricted` drops the agent's own permission rules, so its deny rules are passed back in,
// with denies for the files that hold secrets.
function auditSettings(project: string): string {
  const deny: string[] = [];
  for (const name of ['settings.json', 'settings.local.json']) {
    let rules: unknown;
    try { rules = JSON.parse(fs.readFileSync(path.join(project, '.claude', name), 'utf8'))?.permissions?.deny; } catch { continue; }
    if (Array.isArray(rules)) for (const rule of rules) if (typeof rule === 'string' && !deny.includes(rule)) deny.push(rule);
  }
  for (const tool of ['Read', 'Grep', 'Glob']) for (const glob of ['.env*', '.claude.local/**']) {
    const rule = `${tool}(${glob})`;
    if (!deny.includes(rule)) deny.push(rule);
  }
  return JSON.stringify({ disableAllHooks: true, permissions: { deny } });
}
interface AuditOptions { days: number; json: boolean; model?: string; effort?: string }
function auditOptions(args: string[]): AuditOptions {
  const options: AuditOptions = { days: 14, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(usage('audit'));
      return next;
    };
    if (arg === '--json') options.json = true;
    else if (arg === '--days') {
      options.days = Number(value());
      if (!Number.isInteger(options.days) || options.days < 1 || options.days > 365) throw new Error(usage('audit'));
    } else if (arg === '--model') options.model = value();
    else if (arg === '--effort') options.effort = value();
    else throw new Error(usage('audit'));
  }
  return options;
}
export function auditLaunchArgs(install: string, options: AuditOptions, settings: string, schema?: string): string[] {
  const prompt = `/hermitd:hermit-audit --inline --days ${options.days}${options.json ? ' --json' : ''}`;
  return [
    '-p', prompt,
    '--restricted', '--plugin-dir', install, '--add-dir', path.join(install, 'skills/hermit-audit'),
    '--permission-mode', 'dontAsk',
    '--tools', 'Read,Grep,Glob,Bash',
    '--allowedTools', 'Bash(.hermit/bin/hermitd-run hermit-audit *)',
    '--strict-mcp-config', '--no-session-persistence',
    '--settings', settings,
    '--max-turns', '40', '--output-format', 'json',
    ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['--effort', options.effort] : []),
    ...(options.json && schema !== undefined ? ['--json-schema', schema] : []),
  ];
}
// Prints the audit's report (or its JSON with --json) from the child's output envelope.
function auditOutput(result: ReturnType<typeof spawnSync>, json: boolean): number {
  const fail = (token: string) => { console.log(JSON.stringify({ error: token })); return 1; };
  const stdout = String(result.stdout ?? '');
  let envelope: any;
  try { envelope = JSON.parse(stdout); } catch { envelope = undefined; }
  if (envelope && typeof envelope.error === 'string' && !('type' in envelope)) {
    if (result.status === 0) return fail('audit_failed');
    console.log(JSON.stringify({ error: envelope.error }));
    return 1;
  }
  if (result.error) return fail('audit_launch_failed');
  if (!envelope || typeof envelope !== 'object') return fail(result.status === 0 ? 'audit_output_unparseable' : 'audit_failed');
  if (envelope.subtype === 'error_max_turns') return fail('audit_max_turns');
  if (envelope.is_error === true || result.status !== 0) return fail('audit_failed');
  if (json) {
    if (envelope.structured_output === undefined || envelope.structured_output === null) return fail('audit_no_structured_output');
    console.log(JSON.stringify(envelope.structured_output));
    return 0;
  }
  if (typeof envelope.result !== 'string' || !envelope.result.trim()) return fail('audit_empty');
  console.log(envelope.result);
  return 0;
}
function auditProject(project: string, args: string[], root: string): number {
  const options = auditOptions(args);
  const settings = auditSettings(project);
  const capture = { cwd: project, encoding: 'utf8' as const, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] as any };
  if (isDockerProject(project, root)) {
    const dockerArgs = ['audit', '--days', String(options.days), ...(options.json ? ['--json'] : []),
      ...(options.model ? ['--model', options.model] : []), ...(options.effort ? ['--effort', options.effort] : []),
      '--settings', settings];
    // The script runs on the host from this CLI's own core, never from a caller-named root the
    // container can write. HERMIT_PLUGIN_ROOT reaches the container only when the shared mount
    // makes it a path there too.
    const env = { ...process.env };
    if (env.HERMIT_PLUGIN_ROOT && !inside(path.resolve(env.HERMIT_PLUGIN_ROOT), project)) delete env.HERMIT_PLUGIN_ROOT;
    const result = spawnSync('bash', [path.join(root, 'scripts/hermitd-docker.sh'), ...dockerArgs], { ...capture, env });
    return auditOutput(result, options.json);
  }
  const install = auditInstall(project);
  if (!fs.existsSync(path.join(install, 'skills/hermit-audit/SKILL.md'))) {
    console.log(JSON.stringify({ error: 'core_predates_audit' }));
    console.error("[hermit] This agent's installed core predates hermitd audit. Run hermitd update first.");
    return 1;
  }
  const schema = options.json ? fs.readFileSync(path.join(install, 'skills/hermit-audit/report.schema.json'), 'utf8') : undefined;
  // BUN_OPTIONS keeps the collector's bun from loading the project's .env and bunfig.toml. Claude Code
  // warns about it when stderr is a terminal, so stderr is piped and printed afterwards.
  const env: Record<string, string | undefined> = { ...process.env, HERMIT_PLUGIN_ROOT: install, BUN_OPTIONS: bunIsolation };
  delete env.HERMIT_RESIDENT;
  delete env.HERMIT_MANAGED;
  const configDir = readRuntime(project).config_dir;
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  const result = spawnSync('claude', auditLaunchArgs(install, options, settings, schema), { ...capture, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.stderr) process.stderr.write(result.stderr);
  return auditOutput(result, options.json);
}
// `install` is the one helper verb here (hatch and docker-setup run it), so it prints the
// helper-script output; every other verb is an operator CLI. PATH notices stay on stderr.
function install(args: string[], cwd: string, root: string): number {
  try {
    if (isContainer()) { printJson({ status: 'skip', reason: 'container' }); return 0; }
    const project = target(args, 'install', cwd, root);
    if (isDockerProject(project, root)) warnProjectContainsHostConfig(project, root);
    if (!marketplace(root)) { printJson({ status: 'skip', reason: 'no_marketplace' }); return 0; }
    const { id, scope, projectPath } = hostInstall(project);
    const skipped = installHost(project, root, { id, scope, projectPath });
    if (skipped) printJson(skipped); else console.log('OK');
    return 0;
  } catch (error) {
    printJson({ error: `install_failed:${error instanceof Error ? error.message : error}` });
    return 1;
  }
}
function list(root: string, cwd: string, json: boolean): void {
  const entries = registry(root);
  const projects = new Map(entries.map(entry => [entry.project_dir, { registered: true, state: entry.state, name: entry.name }]));
  const discover = (dir: string) => {
    if (!dir || !fs.existsSync(path.join(dir, '.hermit/config.json'))) return;
    const canonical = fs.realpathSync(path.dirname(resolveProjection(path.join(dir, '.hermit'))));
    if (!projects.has(canonical)) projects.set(canonical, { registered: false, state: 'present', name: path.basename(canonical) });
  };
  const docker = inspect('docker', ['ps', '-a', '--filter', 'label=com.docker.compose.service=hermit', '--format', '{{.Label "com.docker.compose.project.working_dir"}}'], cwd);
  const tmux = inspect('tmux', ['list-sessions', '-F', '#{session_path}'], cwd);
  for (const [name, result] of [['docker', docker], ['tmux', tmux]] as const) {
    // A missing binary or an idle tmux server is an empty result, not a failure.
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' || (name === 'tmux' && result.status === 1 && /no server running/.test(result.stderr))) continue;
    if (result.error || result.status !== 0) console.error(`[hermit] ${name} discovery unavailable`);
    else result.stdout.split(/\r?\n/).forEach(discover);
  }
  const rows = [...projects].map(([project, entry]) => {
    try {
      if (entry.state !== 'present') return { ...entry, project_dir: project, transport: 'unknown', execution: 'unknown' };
      return { ...projectStatus(project, isDockerProject(project, root)), ...entry };
    } catch (error) {
      console.error(`[hermit] ${project}: ${error instanceof Error ? error.message : error}`);
      return { ...entry, project_dir: project, state: 'error', transport: 'unknown', error: String(error) };
    }
  });
  console.log(json ? JSON.stringify(rows) : renderStatus(rows));
  const missing = entries.filter(entry => entry.state === 'missing').length;
  if (missing && !json) console.log(`${missing} missing — run hermitd prune`);
}
export async function main(argv = process.argv.slice(2), cwd = process.cwd(), root = coreRoot, timeoutMs = UPDATE_PROMPT_TIMEOUT_MS): Promise<number> {
  const [verb, ...args] = argv;
  // Help never resolves a project or runs a verb. `run` and `agents` pass later arguments on.
  if (HELP.includes(verb)) { console.log(USAGE); return 0; }
  const named = verb === 'run' && HELP.includes(args[1]) && registry(root).some(row => row.name === args[0] || row.agent_name === args[0]);
  if (named || (verb === 'run' || verb === 'agents' ? HELP.includes(args[0]) : args.some(arg => HELP.includes(arg)))) {
    console.log(usage(verb));
    return 0;
  }
  if (verb === 'install') return install(args, cwd, root);
  if (verb === 'register' && isContainer()) return 0;
  if (verb === 'list' || verb === 'prune') {
    const project = verb === 'prune' && args[0]
      ? registry(root).find(row => [row.project_dir, row.name, row.agent_name].includes(args[0]))?.project_dir
      : findProject(cwd);
    if (project && isDockerProject(project, root)) warnProjectContainsHostConfig(project, root);
  }
  if (verb === 'list') { list(root, cwd, args.includes('--json')); return 0; }
  if (verb === 'prune') {
    const mp = marketplace(root);
    if (!mp) return 0;
    const { kept } = prune(mp, args[0]);
    for (const row of kept) console.error(`[hermit] kept ${row.project_dir}: ${row.reason}`);
    return kept.length ? 1 : 0;
  }
  if (!VERBS.includes(verb)) throw new Error(USAGE);
  if (verb === 'setup') {
    if (isContainer()) { printJson({ error: 'host_only' }); return 1; }
    if (args.length > 1) throw new Error(usage('setup'));
    const project = target(args, verb, cwd, root);
    const host = hostInstall(project);
    warnProjectContainsHostConfig(project, host.installPath);
    const options = ['--setting-sources', 'user'];
    if (host.scope !== 'user') options.push('--plugin-dir', host.installPath);
    if (args[0]) options.push('/hermitd:' + args[0]);
    // Claude Code passes BUN_OPTIONS on to its hooks but warns about it when stderr is a terminal.
    return execute('claude', options, project, { BUN_OPTIONS: bunIsolation }, true);
  }
  if (verb === 'mcp') {
    // The control surface runs from installed code, never a project wrapper. It runs from `/`,
    // so relative roots are resolved against the caller's folder first.
    if (args[0] !== 'serve') throw new Error(usage('mcp'));
    const absolute = (list: string) => list.split(',').map(r => r.trim()).filter(Boolean).map(r => path.resolve(cwd, r)).join(',');
    const rest = args.slice(1).map((arg, i, all) => all[i - 1] === '--roots' ? absolute(arg)
      : arg.startsWith('--roots=') ? '--roots=' + absolute(arg.slice('--roots='.length)) : arg);
    const env: Record<string, string> = { BUN_OPTIONS: bunIsolation };
    if (process.env.HERMIT_MCP_ROOTS) env.HERMIT_MCP_ROOTS = absolute(process.env.HERMIT_MCP_ROOTS);
    return execute(process.execPath, [path.join(root, 'scripts/mcp-server.ts'), ...rest], '/', env);
  }
  if (verb === 'approve') {
    if (isContainer()) { printJson({ error: 'host_only' }); return 1; }
    const project = target(args, verb, cwd, root);
    if (args.length) throw new Error(usage('approve'));
    if (!isDockerProject(project, root)) throw new Error('hermitd approve requires a Docker project');
    warnProjectContainsHostConfig(project, root);
    const host = hostInstall(project);
    const approve = path.join(host.installPath, 'scripts/approve.ts');
    if (!fs.existsSync(approve)) {
      // hermitd update skips a shared user-scope core, so it cannot bring this one forward.
      const step = host.scope === 'user' ? `claude plugin update ${host.id} --scope user` : 'hermitd update';
      throw new Error(`This agent's installed core predates hermitd approve. Run ${step} first.`);
    }
    return execute(process.execPath, [approve, project], '/', { BUN_OPTIONS: bunIsolation, HERMIT_APPROVE_SUMMARY: '1' });
  }
  if (verb === 'audit') {
    // Handled before the generic dispatch, which loads the project's .env into this process.
    const project = target(args, verb, cwd, root);
    return auditProject(project, args, root);
  }
  const project = target(args, verb, cwd, root);
  const runScript = verb === 'run' ? args[0]?.replace(/\.ts$/, '') : undefined;
  const channelToken = runScript === 'channel-token';
  const useDocker = !channelToken && isDockerProject(project, root);
  const hostStore = verb === 'credproxy' || verb === 'connector' || channelToken;
  if (useDocker && !hostStore) warnProjectContainsHostConfig(project, root);
  if (!hostStore && verb !== 'docker' && !useDocker) {
    restoreTmuxEnvironment(project);
  }
  if (verb === 'register') {
    registerProject(project, root, useDocker ? 'docker' : 'tmux');
    return 0;
  }
  if (verb === 'status') { console.log(renderStatus([projectStatus(project, useDocker)], args.includes('--json'))); return 0; }
  if (useDocker && (['start', 'restart', 'update'].includes(verb) || (verb === 'docker' && ['up', 'restart', 'update'].includes(args[0])))
    && !fs.existsSync(path.join(project, 'docker-compose.hermit.yml'))) {
    throw new Error(`No docker-compose.hermit.yml found in ${project}`);
  }
  if (verb === 'run' && !hostStore) {
    if (runScript === 'hermitd-cli') throw new Error('hermitd run refuses recursive hermitd-cli dispatch');
    if (useDocker && runScript === 'browser-host') {
      const install = hostInstall(project).installPath;
      return execute(process.execPath, [path.join(install, 'scripts/browser-host.ts'), ...args.slice(1)], project);
    }
    if (useDocker) return dockerScript(project, [verb, ...args], hostInstall(project).installPath);
    return wrapper(project, 'hermitd-run', args);
  }
  if (['pause', 'watchdog', 'skills'].includes(verb)) {
    if (useDocker) return dockerScript(project, [verb, ...args], hostInstall(project).installPath);
    return wrapper(project, `hermitd-${verb}`, args);
  }
  if (hostStore) {
    if (isContainer()) { printJson({ error: 'host_only' }); return channelToken ? 0 : 1; }
    // Runs only the installed plugin's script, from outside the project (bun reads bunfig.toml
    // from its cwd), so no file the agent can write executes.
    const install = fs.realpathSync(hostInstall(project).installPath);
    if (inside(install, project)) { printJson({ error: 'untrusted_install' }); return 1; }
    const [sub, ...rest] = channelToken ? args.slice(1) : args;
    const script = channelToken ? 'channel-token' : verb;
    return execute(process.execPath, [path.join(install, `scripts/${script}.ts`), sub ?? '', project, ...rest], '/', { BUN_OPTIONS: bunIsolation });
  }
  if (verb === 'docker') return args[0] === 'update' ? updateProject(project, args.slice(1), true, timeoutMs) : dockerScript(project, args, hostInstall(project).installPath);
  const docker = dockerTransport(project, useDocker);
  // A live conflict still deserves a diagnostic; Docker routing never falls back to tmux.
  const runtime = !useDocker || docker === 'up' ? readRuntime(project) : {};
  const tmux = tmuxTransport(project, runtime.tmux_session);
  if (docker === 'up' && tmux === 'up') throw new Error(`Live-owner conflict: Docker hermit and host tmux ${runtime.tmux_session} are both running`);
  if (docker === 'unknown' || tmux === 'unknown') throw new Error('Owner inspection failed: runtime is unknown');
  const interactive = !useDocker && runtime.runtime_mode === 'interactive' && tmux !== 'up';
  if (verb === 'doctor') return doctorProject(project, args, useDocker, useDocker ? docker === 'up' : tmux === 'up');
  if (verb === 'update') return updateProject(project, args, useDocker, timeoutMs);
  if (verb === 'agents') {
    if (useDocker) return dockerScript(project, ['agents', ...args], hostInstall(project).installPath);
    return execute('claude', ['agents', ...args], project, runtime.config_dir ? { CLAUDE_CONFIG_DIR: runtime.config_dir } : {});
  }
  if (interactive && verb === 'attach') { console.error('[hermit] Interactive session: nothing to attach to.'); return 1; }
  if (interactive && verb === 'stop') return wrapper(project, 'hermitd-stop', args);
  if (useDocker) return dockerScript(project, [verb === 'start' ? 'up' : verb === 'stop' ? 'down' : verb, ...args], hostInstall(project).installPath);
  if (verb === 'restart') {
    // Restart keeps the conversation unless --fresh; --resume is accepted as a no-op.
    const fresh = args.includes('--fresh');
    const rest = args.filter((a) => a !== '--fresh' && a !== '--resume');
    const code = wrapper(project, 'hermitd-stop', []);
    return code === 0 ? wrapper(project, 'hermitd-start', fresh ? rest : ['--resume', ...rest]) : code;
  }
  return wrapper(project, `hermitd-${verb}`, args);
}
if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`[hermit] ${error instanceof Error ? error.message : error}`); process.exitCode = 1; }
}
