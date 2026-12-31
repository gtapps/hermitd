import { SCOPE_RANK } from './lib/plugin-install';
import { bunProblem, pathBun, type BunProblem } from './lib/host-bun';
import { readHermitMeta } from './lib/plugin-siblings';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseEnv } from 'node:util';
import { installHost, restoreBin, hostInstall, hostPlugins, hostRemedy, type Host } from './lib/host-install';
import { isContainer } from './lib/container';
export { hostInstall } from './lib/host-install';
import { isDockerProject, marketplace, readRegistry, registerProject, prune } from './lib/host-registry';
import { dockerTransport, tmuxTransport, readRuntime, projectStatus, renderStatus, inspect } from './lib/hermit-status';
import { deploymentState, HOST_BEHIND, newerSnapshot, rendererCheck } from './lib/approval';
import { dockerFolder, runningAgents } from './lib/docker-folder';
import { pingStatus } from './lib/watchdog-ping';
import { readProjectEnv } from './lib/project-env';
import { adoptSessionConfigDir, readRuntimeJson } from './lib/runtime';
import { cmpSemver } from './lib/semver';
import { checkDockerApproval, resolvePaths, hostDriftRow, verdictLine } from './doctor-check';
import { browserEnabled } from './lib/browser-runtime';
import { isHelp, printJson } from './lib/cli';
import { agentFile } from './agent-file';
import { USAGE, help, isCommand, isSubcommand, usage } from './lib/cli-help';
import { inside } from './lib/credproxy';
import { resolveProjection } from './lib/cc-compat';
import { classifyPlugins, type PluginRow } from './lib/update-sequence';
import { actorName, appendEvent, join, mint, parseActor } from './lib/upgrade-attempt';
import { askTerminal, askWithTimeout, UPDATE_PROMPT_TIMEOUT_MS } from './lib/terminal-prompt';

// Capture before restoreTmuxEnvironment loads agent-writable download settings.
const hostEnv = { ...process.env };
delete hostEnv.BUN_OPTIONS;
const coreRoot = path.resolve(import.meta.dir, '..');
const bunIsolation = '--config=/dev/null --no-env-file';
function restoreTmuxEnvironment(project: string): void {
  delete process.env.BUN_OPTIONS;
  if (!isContainer()) {
    const { session, defaults, values } = readProjectEnv(project);
    for (const [key, value] of Object.entries({ ...session, ...defaults, ...values })) process.env[key] ??= value;
    return;
  }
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
function execute(command: string, args: string[], project: string, env: Record<string, string> = {}, pipeStderr = false, stdout: 'inherit' | 2 = 'inherit'): number {
  const result = spawnSync(command, args, {
    cwd: project, env: { ...process.env, ...env },
    ...(pipeStderr ? { stdio: ['inherit', stdout, 'pipe'], maxBuffer: 64 * 1024 * 1024 } : { stdio: ['inherit', stdout, 'inherit'] }),
  });
  if (pipeStderr && result.stderr?.length) process.stderr.write(result.stderr);
  if (result.error) console.error(`[hermit] ${result.error.message}`);
  return result.status ?? 1;
}
/** Git does not carry `.hermit/bin/`, so a clone has none until `hermitd install` runs there. */
function requireBin(project: string, names: string[]): void {
  const missing = names.find(name => !fs.existsSync(path.join(project, '.hermit/bin', name)));
  if (missing) throw new Error(`${path.join(project, '.hermit/bin', missing)} is missing. Run \`hermitd install\` in ${project} to put it back.`);
}
function wrapper(project: string, name: string, args: string[], stdout: 'inherit' | 2 = 'inherit'): number {
  requireBin(project, [name, 'hermitd-run']);
  return execute('bash', [path.join(project, '.hermit/bin', name), ...args], project, {}, false, stdout);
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
/** Help must still answer when the registry cannot be read. */
function isRegistered(name: string, root: string): boolean {
  try { return registry(root).some(row => row.name === name || row.agent_name === name); } catch { return false; }
}
function target(args: string[], verb: string, cwd: string, root: string): string {
  const first = verb === 'setup' ? undefined : args[0];
  const matches = registry(root).filter(row => row.name === first || row.agent_name === first);
  if (matches.length > 1) throw new Error(`Ambiguous name ${first}: ${matches.map(row => row.project_dir).join(', ')}`);
  if (matches.length === 1) { args.shift(); return matches[0].project_dir; }
  if (first && !first.startsWith('-') && verb !== 'run' && !isSubcommand(verb, first)) throw new Error(`Unknown hermit: ${first}`);
  const project = findProject(cwd);
  if (!project) throw new Error('No hermit project here. Pass a registered name.');
  return project;
}
function hostVersion(host: Host): string {
  return JSON.parse(fs.readFileSync(path.join(host.installPath, '.claude-plugin/plugin.json'), 'utf8')).version;
}

/** Run every Docker child below in the spelling the agent was started with; the lifecycle script reads PWD. */
function enterDockerFolder(project: string, typed?: string): string | undefined {
  const folder = dockerFolder(project, typed);
  if (folder) process.env.PWD = folder;
  return folder;
}
function dockerScript(project: string, args: string[], host: Host, env: Record<string, string> = {}, stdout: 'inherit' | 2 = 'inherit'): number {
  // The container runs the agent from these too.
  if (['up', 'restart'].includes(args[0])) requireBin(project, ['hermitd-start', 'hermitd-run']);
  if (['run', 'pause', 'skills', 'watchdog'].includes(args[0])) requireBin(project, [`hermitd-${args[0]}`, 'hermitd-run']);
  return execute('bash', [path.join(host.installPath, 'scripts/hermitd-docker.sh'), ...args], project,
    { ...env, HERMIT_HOST_REMEDY: hostRemedy(host) }, false, stdout);
}

// hermitd update skips a shared user-scope core, so it cannot bring this one forward.
const coreUpdateStep = (host: Host): string => host.scope === 'user' ? `\`${hostRemedy(host)}\` in the project on the host` : '`hermitd update`';

const isYesFlag = (arg: string | undefined): arg is string => arg === '--expect' || arg === '--by' || arg === '--via';
type ReviewFlags = { preview: boolean; json: boolean; values: Record<string, string | undefined> };
/** Take the preview and tool flags out of `args`, before a name lookup can match one. None: the terminal review. */
function reviewFlags(args: string[]): ReviewFlags | undefined {
  const flags: ReviewFlags = { preview: false, json: false, values: {} };
  const rest: string[] = [];
  let found = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--preview') flags.preview = true;
    else if (arg === '--json') flags.json = true;
    else if (isYesFlag(arg) && !Object.hasOwn(flags.values, arg)) {
      // A flag is never a value, so a forgotten one cannot swallow --json.
      flags.values[arg] = args[i + 1]?.startsWith('--') ? undefined : args[++i];
    }
    else { rest.push(arg); continue; }
    found = true;
  }
  if (!found) return;
  args.splice(0, args.length, ...rest);
  return flags;
}

/** `hermitd approve --preview` and `--expect`. With --json, every answer is one JSON object, and no caught message reaches it. */
function reviewProject(args: string[], { preview, json, values }: ReviewFlags, cwd: string, root: string): number {
  const fail = (error: string, next: string, cause?: unknown): number => {
    if (!json) throw cause ?? new Error(next);
    printJson({ error, next });
    return 1;
  };
  const { '--expect': expect, '--by': by, '--via': via } = values;
  const approving = Object.keys(values).length > 0;
  let project: string;
  try { project = target(args, 'approve', cwd, root); }
  catch (error) { return fail('agent_not_found', "Run `hermitd list --json` and pass one agent's name, or run this in the agent's folder.", error); }
  if (args.length || preview === approving || (approving && (expect === undefined || by === undefined || via === undefined))) {
    return fail('invalid_arguments', usage('approve'));
  }
  if (!isDockerProject(project, root)) return fail('not_docker', 'This agent does not run in Docker, so there is nothing to approve.');
  warnProjectContainsHostConfig(project, root);
  let host: Host;
  try { host = hostInstall(project); }
  catch (error) { return fail('core_not_found', 'Run `claude plugin list --json` in the project on the host and check that hermitd is installed there.', error); }
  const script = path.join(host.installPath, 'scripts/approve.ts');
  const tooOld = () => fail('core_too_old', `This agent's installed core predates hermitd approve --preview. Run ${coreUpdateStep(host)} first.`);
  if (!fs.existsSync(script)) return tooOld();
  const result = spawnSync(process.execPath, [script, 'review', project, ...(json ? ['--json'] : []), ...(approving ? ['--expect', expect!, '--by', by!, '--via', via!] : [])], {
    cwd: '/', env: { ...process.env, BUN_OPTIONS: bunIsolation, HERMIT_HOST_REMEDY: hostRemedy(host) },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  // How a core without `review` answers it.
  if (result.stderr?.trim() === '[hermit] usage') return tooOld();
  if (!json) {
    process.stdout.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    if (result.error) throw result.error;
    return result.status ?? 1;
  }
  let answer: object;
  try { answer = JSON.parse(result.stdout); } catch { return fail('review_failed', 'Run the same command without --json to read the error.'); }
  printJson(answer);
  return result.status ?? 1;
}

function dockerInstalledRows(project: string, ccOnly: boolean): PluginRow[] {
  // Read the running container by its Docker labels. Loading a pending Compose
  // file just to show the plan would read inputs before terminal approval.
  const agents = runningAgents(project);
  if (agents.length !== 1 || !/^[0-9a-f]{12,64}$/.test(agents[0].id)) {
    throw new Error('The project needs one running Docker agent to plan the update. Run: hermitd doctor');
  }
  const [{ id, dir }] = agents;
  const result = inspect('docker', ['exec', '--workdir', dir, id, 'claude', 'plugin', 'list', '--json'], project);
  let list: unknown;
  if (result.status === 0) {
    try { list = JSON.parse(result.stdout); } catch { /* handled below */ }
  }
  if (!Array.isArray(list)) {
    // Rebuilding a broken Claude Code installation must not depend on executing it.
    if (ccOnly) {
      console.error('[hermit] Cannot read the installed agent version. Checking Docker snapshots.');
      return [];
    }
    throw new Error('Could not read the Docker agent’s installed plugins. Run: hermitd doctor');
  }
  return classifyPlugins(list, project, true).update;
}

function hostBunProblem(install: string) {
  const minimum = readHermitMeta(install).required_bun_version;
  if (!minimum) return null;
  const bun = pathBun();
  return bun && bunProblem(minimum, bun.version, bun.realPath);
}

async function updateProject(project: string, args: string[], docker: boolean, timeoutMs: number): Promise<number> {
  const actorIdx = args.indexOf('--actor');
  const actorArg = actorIdx < 0 ? undefined : args.splice(actorIdx, 2)[1];
  if (actorIdx >= 0 && !actorArg) throw new Error(usage('update'));
  const actor = parseActor(actorArg ?? process.env.HERMIT_UPGRADE_ACTOR ?? (process.stdin.isTTY ? 'operator:terminal' : 'cli'));
  if (!actor) throw new Error('Invalid update actor.');
  const list = hostPlugins(project);
  const host = hostInstall(project, list);
  if (args.includes('--dry-run')) {
    if (!docker) return execute('bash', [path.join(host.installPath, 'scripts/hermitd-update.sh'), ...args], project);
    console.log('[hermit] Dry run: skipping the host core update.');
    return dockerScript(project, ['update', ...args], host);
  }
  const pluginsOnly = args.includes('--plugins-only');
  const ccOnly = args.includes('--cc-only');
  const allowed = docker ? ['--yes', '-y', '--plugins-only', '--cc-only'] : ['--yes', '-y', '--no-cc-update'];
  if (args.some(arg => !allowed.includes(arg))) throw new Error(usage('update'));
  if (docker && pluginsOnly && ccOnly) throw new Error('--cc-only and --plugins-only are mutually exclusive.');
  const problem = docker && hostBunProblem(host.installPath);
  if (problem) {
    console.error(problem.text);
    return 1;
  }
  const installed = docker ? dockerInstalledRows(project, ccOnly) : classifyPlugins(list, project).update;
  const rows = docker && ccOnly ? [] : installed;
  const agent = installed.filter(row => row.id.startsWith('hermitd@'))
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope])[0]?.version;
  if (docker && ccOnly && !agent) {
    const snapshot = newerSnapshot(project, hostVersion(host));
    if (snapshot) {
      console.error(`Host core ${hostVersion(host)} is behind Docker renderer ${snapshot}. Run \`${hostRemedy(host)}\` in the project on the host.`);
      return HOST_BEHIND;
    }
  }
  const version = docker && agent ? hostVersion(host) : undefined;
  const behind = version && agent && cmpSemver(version, agent) < 0;
  if (behind) {
    console.log(`[hermit] Host core ${version} is older than the agent's ${agent}.`);
    if (ccOnly || host.scope === 'user') {
      console.error(`Run \`${hostRemedy(host)}\` in the project on the host.`);
      return HOST_BEHIND;
    }
    console.log(`[hermit] First update the host core: ${hostRemedy(host)}`);
  }
  if (docker) {
    console.log('[hermit] Update plan (installed versions):');
    for (const row of rows) console.log(`  - ${row.id} (${row.scope}, v${row.version})`);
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
  if (!docker) return execute('bash', [path.join(host.installPath, 'scripts/hermitd-update.sh'), ...args], project, env);
  if (!args.includes('--yes') && !args.includes('-y')) {
    const answer = await askWithTimeout(signal => askTerminal('Continue? [y/N] ', signal), timeoutMs);
    if (!answer || !/^(y|yes)$/i.test(answer.trim())) {
      appendEvent(dir, id, 'cancelled', { reason: answer === undefined ? 'confirmation_timeout' : answer === null ? 'cancelled' : 'declined' });
      console.log(answer === null ? '[hermit] Cancelled, nothing was applied.' : '[hermit] Aborted.');
      return 0;
    }
  }
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  let fresh = host;
  function updateHost(): number {
    // Match the container update's catalog refresh even when the pins start equal.
    const market = host.id.split('@')[1];
    const refresh = execute('claude', ['plugin', 'marketplace', 'update', market], project, { ...env, BUN_OPTIONS: '' });
    if (refresh !== 0) console.error(`[hermit] Could not refresh ${market}. Checking the cached version.`);
    const code = execute('claude', ['plugin', 'update', host.id, '--scope', host.scope], project, { ...env, BUN_OPTIONS: '' });
    if (code !== 0) {
      appendEvent(dir, id, 'failed', { stage: 'host_pin', reason: 'host_update_failed', detail: { exit_code: code } });
      return code;
    }
    try { fresh = hostInstall(project); }
    catch (error) {
      appendEvent(dir, id, 'failed', { stage: 'host_pin', reason: 'plugin_list_unavailable' });
      throw error;
    }
    const blocked = hostBunProblem(fresh.installPath);
    if (blocked) {
      appendEvent(dir, id, 'blocked', { reason: 'bun_below_floor' });
      console.error(blocked.text + ' Then rerun `hermitd update`.');
      return 1;
    }
    if (agent && cmpSemver(hostVersion(fresh), agent) < 0) {
      appendEvent(dir, id, 'blocked', { reason: 'host_behind' });
      console.error(`Host core is still behind. Run \`${hostRemedy(fresh)}\` in the project on the host.`);
      return HOST_BEHIND;
    }
    return 0;
  }
  if (behind) {
    const code = updateHost();
    if (code) return code;
  }
  // A core older than Docker approval has no checker; the updated install's lifecycle records the baseline after the host update.
  const approve = path.join(fresh.installPath, 'scripts/approve.ts');
  if (fs.existsSync(approve)) {
    appendEvent(dir, id, 'stage', { stage: 'awaiting_approval', state: 'awaiting_approval' });
    const approval = execute(process.execPath, [approve, project], '/', {
      ...env, HERMIT_HOST_REMEDY: hostRemedy(fresh), BUN_OPTIONS: bunIsolation, HERMIT_APPROVE_SUMMARY: '',
    });
    if (approval !== 0) {
      if (approval === HOST_BEHIND) return approval;
      if (behind) console.error('[hermit] Host core updated. Docker changes were not applied.');
      else console.error('[hermit] Nothing was applied. A pending approval stays recorded as waiting.');
      dockerScript(project, ['notify-approval'], fresh, env);
      return approval;
    }
  }
  if (!behind && host.scope === 'user') console.error(`[hermit] Skipping shared user-scope host update. To update the host core for this agent only, run \`${hostRemedy(host)}\` in the project on the host. That local install then overrides the shared one there.`);
  if (!behind && host.scope !== 'user') {
    const code = updateHost();
    if (code) return code;
  }
  return dockerScript(project, ['update', ...args.filter(arg => arg !== '-y' && arg !== '--yes'), '--yes'], fresh,
    { ...env, HERMIT_RENDERER_WARNED: newerSnapshot(project, hostVersion(fresh)) ? '1' : '' });
}
/** Where doctor's progress lines and its child commands' output go: stderr when stdout carries only the JSON report. */
type DoctorOutput = { say: (line: string) => void; stdout: 'inherit' | 2 };
type DoctorCheck = { id: string; status: 'ok' | 'warn' | 'fail'; detail: string; diagnosis?: string; fix?: string; installed_version?: string };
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

function upgradeBun(project: string, docker: boolean, problem: BunProblem, run: string[], args: string[], out: DoctorOutput): number | null {
  const [command, ...upgradeArgs] = run;
  const file = command === 'brew' ? Bun.which('brew', { PATH: hostEnv.PATH }) : command;
  if (!file) {
    console.error('Homebrew is missing from PATH. ' + problem.text);
    return null;
  }
  out.say(problem.text + ' All agents of this user share this Bun. Upgrading now.');
  const result = spawnSync(file, upgradeArgs, { cwd: '/', env: hostEnv, stdio: ['inherit', out.stdout, 'inherit'] });
  const next = pathBun();
  if (result.status !== 0 || !next || !Bun.semver.satisfies(next.version, '>=' + problem.minimum)) {
    console.error('Bun upgrade failed or PATH still selects an unsupported Bun. ' + (next?.realPath ?? 'Check PATH.'));
    return null;
  }
  out.say(`Bun is now ${next.version}.`);
  if (!docker) out.say('Run `hermitd restart` to refresh the watchdog PATH.');
  return spawnSync(next.realPath, [import.meta.path, 'doctor', ...args], {
    cwd: project, env: { ...hostEnv, BUN_OPTIONS: bunIsolation }, stdio: 'inherit',
  }).status ?? 1;
}

function doctorProject(project: string, args: string[], useDocker: boolean, up: boolean): number {
  if (args.some(arg => !['--fix', '--full', '--json'].includes(arg))) throw new Error(usage('doctor'));
  const [fix, full, json] = ['--fix', '--full', '--json'].map(flag => args.includes(flag));
  const out: DoctorOutput = json ? { say: console.error, stdout: 2 } : { say: console.log, stdout: 'inherit' };
  let host: ReturnType<typeof hostInstall>;
  try { host = hostInstall(project); }
  catch (error) {
    console.error(`doctor needs \`claude plugin list\` to find the installed plugin: ${error instanceof Error ? error.message : error}. Check \`claude --version\`.`);
    return 1;
  }
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: host.installPath };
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
  let snapshot: ReturnType<typeof rendererCheck>;
  let snapshotError: string | undefined;
  if (useDocker) {
    try { snapshot = rendererCheck(project, hostVersion(host)); }
    catch (error) { snapshotError = error instanceof Error ? error.message : String(error); }
  }
  let report: { ts?: string; checks: DoctorCheck[]; [key: string]: unknown };
  const checks = (): DoctorCheck[] => {
    report = useDocker ? capture('bash', dockerArgs([]))
      : capture(process.execPath, [path.join(host.installPath, 'scripts/doctor-check.ts'), path.join(project, '.hermit')]);
    if (!Array.isArray(report?.checks) || report.checks.length === 0 || !report.checks.every((row: DoctorCheck) =>
      row && typeof row.id === 'string' && ['ok', 'warn', 'fail'].includes(row.status) && typeof row.detail === 'string')) {
      throw new Error('malformed doctor report');
    }
    const rows: DoctorCheck[] = report.checks;
    if (!useDocker) return rows;
    const problem = hostBunProblem(host.installPath);
    if (problem) rows.unshift({ id: 'host-bun', status: 'fail', detail: problem.text });
    const installed = rows.find(row => row.id === 'version-currency')?.installed_version;
    if (installed) {
      const version = hostVersion(host);
      if (cmpSemver(version, installed) < 0) rows.push({
        id: 'host-core', status: 'warn',
        detail: `Host core ${version} is older than the agent's ${installed}. Run \`${hostRemedy(host)}\` in the project on the host.`,
      });
    }
    if (snapshot) {
      if (!rows.some(row => row.id === 'host-core')) rows.push({
        id: 'host-core', status: 'warn',
        detail: `Host core ${hostVersion(host)} is behind Docker renderer ${snapshot.version}. Run \`${hostRemedy(host)}\` in the project on the host.`,
      });
    }
    if (snapshotError) {
      rows.push({ id: 'docker-inputs', status: 'fail', detail: snapshotError });
    }
    if (!rows.some(row => row.id === 'docker-approval')) {
      rows.push(checkDockerApproval(resolvePaths(hermitDir, host.installPath)) as DoctorCheck);
    }
    if (hostDrift) rows.push(hostDrift as DoctorCheck);
    if (!snapshot && !snapshotError) return rows;
    if (snapshotError || snapshot?.blocked) {
      for (const row of rows) {
        if (row.fix === 'rebuild') delete row.fix;
        if (typeof row.diagnosis === 'string') row.detail = row.diagnosis;
      }
    }
    if (snapshot && (snapshot.blocked || deploymentState(project) !== 'approved_not_deployed')) {
      return rows.filter(row => row.id !== 'docker-approval');
    }
    return rows;
  };
  // Only the host can select an executable or decide a review is pending.
  const problem = hostBunProblem(host.installPath);
  const pending = useDocker && !snapshot && !snapshotError && deploymentState(project) === 'approval_required';
  const skip = updateRunning(project, process.env.HERMIT_UPGRADE_ATTEMPT)
    ? 'skipped: during update; run `hermitd doctor --fix` afterwards'
    : !(process.stdin.isTTY && process.stdout.isTTY)
      ? 'skipped: needs a terminal; run `hermitd doctor --fix` on the host' : '';
  if (fix && problem) {
    if (!problem.run) out.say(problem.text);
    else if (skip) out.say('host-bun: ' + skip);
    else {
      const code = upgradeBun(project, useDocker, problem, problem.run, args, out);
      if (code !== null) return code;
    }
  }
  const before = checks();
  let after = before;
  if (fix) {
    const outcomes = new Map<string, string>();
    if (pending && !before.some(row => row.fix === 'rebuild')) {
      if (skip) out.say('docker-approval: ' + skip);
      else if (problem) out.say('docker-approval: skipped until Bun is upgraded.');
      else {
        out.say('A Docker change is waiting for your approval. Opening the review.');
        const code = execute(process.execPath, [path.join(host.installPath, 'scripts/approve.ts'), project], '/',
          { BUN_OPTIONS: bunIsolation, HERMIT_APPROVE_SUMMARY: '' }, false, out.stdout);
        outcomes.set('docker-approval', code === 0 ? 'applied' : 'not applied');
      }
    }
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
            const code = wrapper(project, 'hermitd-watchdog', ['install'], out.stdout);
            outcomes.set(row.fix, code === 0 ? 'applied' : `failed: exit ${code}`);
          }
        } else if (row.fix === 'rebuild') {
          if (!useDocker) outcomes.set(row.fix, 'skipped: rebuild needs a Docker agent');
          else if (updateRunning(project, process.env.HERMIT_UPGRADE_ATTEMPT)) outcomes.set(row.fix, 'skipped: rebuild skipped during update; run `hermitd doctor --fix`');
          else if (!process.stdin.isTTY) outcomes.set(row.fix, 'skipped: rebuild needs a terminal; run `hermitd doctor --fix` on the host');
          else {
            out.say("Rebuilding the agent's image (a few minutes)...");
            const code = dockerScript(project, ['doctor', 'rebuild', ...(row.installed_version ? [row.installed_version] : [])], host, {}, out.stdout);
            outcomes.set(row.fix, code === 0 ? 'applied' : `failed: exit ${code}`);
          }
        } else outcomes.set(row.fix, 'skipped: unknown repair');
      } catch (error) { outcomes.set(row.fix, `failed: ${error instanceof Error ? error.message : error}`); }
    }
    const rebuilt = outcomes.get('rebuild') === 'applied';
    const repairStarted = [...outcomes.values()].some(outcome => outcome === 'applied' || outcome === 'queued');
    if (repairStarted) {
      try { after = checks(); }
      catch (error) {
        if (!rebuilt) throw error;
        after = [{ id: 'recheck', status: 'warn', detail: `${error instanceof Error ? error.message : error}; rerun \`hermitd doctor\` once the agent has started` }];
        report = { ts: new Date().toISOString(), checks: after };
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
      out.say(`${repair}: ${outcome}${suffix}`);
    }
    if (!repairStarted && after.some(row => row.status !== 'ok')) {
      out.say('No repairs could be applied.');
    }
  }
  const ping = pingStatus(hermitDir);
  const exitCode = verdictLine(after).startsWith('FAIL') ? 1 : 0;
  if (json) {
    // The report for a container that is down is made on the host and carries no `ts`.
    printJson({ ts: new Date().toISOString(), ...report!, checks: after, ...(ping === 'off' ? {} : { watchdog_ping: ping }) });
    return exitCode;
  }
  const remaining = after.filter(row => row.status !== 'ok');
  if (full) console.log(after.map(row => `${row.status} ${row.id}: ${row.detail}`).join('\n') + '\n');
  if (fix && remaining.length) console.log(`${remaining.length} finding(s) need you:`);
  const visible = after.filter(row => row.status !== 'ok' || (!full && useDocker && row.id === 'image'));
  visible.forEach((row, i) => console.log(`${i + 1}. ${row.status} ${row.id}: ${row.detail}`));
  if (!remaining.length) console.log('All checks passed.');
  else if (!remaining.some(row => row.status === 'fail')) console.log(`No failures; ${remaining.length} warning(s).`);
  if (!fix) {
    const repairs = before.filter(row => row.fix).length + Number(!!problem?.run) + Number(pending);
    if (repairs) console.log(`\`hermitd doctor --fix\` can act on ${repairs} of these.`);
  }
  console.log('watchdog-ping: ' + ping);
  return exitCode;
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
  for (const tool of ['Read', 'Grep', 'Glob']) for (const glob of ['.env*', '.claude.local/**', '.hermit/state/helper-settings.json']) {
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
    enterDockerFolder(project);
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
  adoptSessionConfigDir(readRuntimeJson(path.join(project, '.hermit/state')));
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
  delete env.EVAL_HERMIT_RESIDENT;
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
    const host = hostInstall(project);
    const { id, scope, projectPath } = host;
    restoreBin(project, host);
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
      return { ...projectStatus(project, isDockerProject(project, root), json), ...entry };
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
  const [command, ...args] = argv;
  const verb = command === 'up' ? 'start' : command === 'down' ? 'stop' : command;
  // Help never resolves a project or runs a verb. `run` and `agents` pass later arguments on.
  if (isHelp(verb)) { console.log(help()); return 0; }
  // A registered name wins over a subcommand of the same name, as in target(). `mcp` takes no
  // name, and a help flag is always a help flag.
  const asked = verb !== 'mcp' && args.some(isHelp) && !isHelp(args[0]) && isRegistered(args[0], root) ? args.slice(1) : args;
  // The value of an approve flag is not a help request: help exits 0, which would read as approved.
  const helpFlag = (arg: string, i: number) => isHelp(arg) && !(verb === 'approve' && isYesFlag(asked[i - 1]));
  if (verb === 'run' || verb === 'agents' ? isHelp(asked[0]) : asked.some(helpFlag)) {
    console.log(help(verb, asked));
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
  if (!isCommand(verb)) throw new Error(USAGE);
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
  if (verb === 'backup' || verb === 'restore') {
    const at = args.findIndex(arg => !arg.startsWith('-'));
    const command = verb === 'restore' ? verb : at < 0 ? undefined : args.splice(at, 1)[0];
    return agentFile(command, args, { cwd, root }, names => target(names, verb, cwd, root));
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
    const flags = reviewFlags(args);
    if (isContainer()) { printJson({ error: 'host_only', ...(flags ? { next: 'Run this on the host, outside the container.' } : {}) }); return 1; }
    if (flags) return reviewProject(args, flags, cwd, root);
    const project = target(args, verb, cwd, root);
    if (args.length) throw new Error(usage('approve'));
    if (!isDockerProject(project, root)) throw new Error('hermitd approve requires a Docker project');
    warnProjectContainsHostConfig(project, root);
    const host = hostInstall(project);
    const approve = path.join(host.installPath, 'scripts/approve.ts');
    if (!fs.existsSync(approve)) {
      throw new Error(`This agent's installed core predates hermitd approve. Run ${coreUpdateStep(host)} first.`);
    }
    return execute(process.execPath, [approve, project], '/', { BUN_OPTIONS: bunIsolation, HERMIT_HOST_REMEDY: hostRemedy(host), HERMIT_APPROVE_SUMMARY: '1' });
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
    // `start` moves an agent to this shell's Claude folder. `register` writes to this shell's registry.
    if (verb !== 'start' && verb !== 'register') adoptSessionConfigDir(readRuntimeJson(path.join(project, '.hermit/state')));
    restoreTmuxEnvironment(project);
  }
  if (verb === 'register') {
    registerProject(project, root, useDocker ? 'docker' : 'tmux');
    return 0;
  }
  if (verb === 'status') {
    const json = args.includes('--json');
    console.log(renderStatus([projectStatus(project, useDocker, json)], json));
    return 0;
  }
  if (useDocker && (['start', 'restart', 'update'].includes(verb) || (verb === 'docker' && ['up', 'restart', 'update'].includes(args[0])))
    && !fs.existsSync(path.join(project, 'docker-compose.hermit.yml'))) {
    throw new Error(`No docker-compose.hermit.yml found in ${project}`);
  }
  const stopping = verb === 'stop' || (verb === 'docker' && args[0] === 'down');
  const folder = (useDocker && !hostStore ? enterDockerFolder(project, stopping ? process.env.PWD : undefined) : undefined) ?? project;
  if (verb === 'run' && !hostStore) {
    if (runScript === 'hermitd-cli') throw new Error('hermitd run refuses recursive hermitd-cli dispatch');
    if (useDocker && runScript === 'browser-host') {
      const host = hostInstall(project);
      return execute(process.execPath, [path.join(host.installPath, 'scripts/browser-host.ts'), ...args.slice(1)], project,
        { HERMIT_HOST_REMEDY: hostRemedy(host) });
    }
    if (useDocker) return dockerScript(project, [verb, ...args], hostInstall(project));
    return wrapper(project, 'hermitd-run', args);
  }
  if (['pause', 'watchdog', 'skills'].includes(verb)) {
    if (useDocker) return dockerScript(project, [verb, ...args], hostInstall(project));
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
  if (verb === 'docker') return args[0] === 'update' ? updateProject(project, args.slice(1), true, timeoutMs) : dockerScript(project, args, hostInstall(project));
  let dockerError = '';
  const docker = dockerTransport(project, useDocker, message => { dockerError = message; }, folder);
  // A live conflict still deserves a diagnostic; Docker routing never falls back to tmux.
  const runtime = !useDocker || docker === 'up' ? readRuntime(project) : {};
  const tmux = tmuxTransport(project, runtime.tmux_session);
  if (docker === 'up' && tmux === 'up') throw new Error(`Live-owner conflict: Docker hermit and host tmux ${runtime.tmux_session} are both running`);
  if (docker === 'unknown' || tmux === 'unknown') throw new Error(dockerError || 'Owner inspection failed: runtime is unknown');
  const interactive = !useDocker && runtime.runtime_mode === 'interactive' && tmux !== 'up';
  if (verb === 'doctor') return doctorProject(project, args, useDocker, useDocker ? docker === 'up' : tmux === 'up');
  if (verb === 'update') return updateProject(project, args, useDocker, timeoutMs);
  if (verb === 'agents') {
    if (useDocker) return dockerScript(project, ['agents', ...args], hostInstall(project));
    return execute('claude', ['agents', ...args], project);
  }
  if (interactive && verb === 'attach') { console.error('[hermit] Interactive session: nothing to attach to.'); return 1; }
  if (interactive && verb === 'stop') return wrapper(project, 'hermitd-stop', args);
  if (useDocker) return dockerScript(project, [verb === 'start' ? 'up' : verb === 'stop' ? 'down' : verb, ...args], hostInstall(project));
  if (verb === 'restart') {
    // Restart keeps the conversation unless --fresh; --resume is accepted as a no-op.
    const fresh = args.includes('--fresh');
    const rest = args.filter((a) => a !== '--fresh' && a !== '--resume');
    // Before the stop: an agent that cannot start again keeps running.
    requireBin(project, ['hermitd-stop', 'hermitd-start', 'hermitd-run']);
    const code = wrapper(project, 'hermitd-stop', []);
    return code === 0 ? wrapper(project, 'hermitd-start', fresh ? rest : ['--resume', ...rest]) : code;
  }
  return wrapper(project, `hermitd-${verb}`, args);
}
if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(`[hermit] ${error instanceof Error ? error.message : error}`); process.exitCode = 1; }
}
