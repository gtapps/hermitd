/**
 * Docker adapter for the update sequence. Agent commands run inside the container
 * through `docker compose exec`, using the host plugin's compose-files.ts (the host
 * never runs files the agent can rewrite). The restart approves the Docker inputs,
 * rebuilds the image with the latest Claude Code unless --plugins-only, then takes
 * the stack down and up. Those steps stay in hermitd-docker.sh as `update-step`.
 *
 * State writes go through the physical project state folder, so a symlink the agent
 * planted there cannot redirect them.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveInputsMatch } from './approval';
import { composeInvocation, findSet } from './compose-files';
import { cmpSemver } from './semver';
import { reportHostCliInstall } from './update-target-host';
import {
  UpdateExit, out, err, printPluginLines, spawnCommand,
  type PluginRow, type RunOptions, type RunResult, type UpdateTarget,
} from './update-sequence';

const SERVICE = 'hermit';
const MARKER = 'update-in-progress.json';
const HOST_SCRIPTS = path.resolve(import.meta.dir, '..');

export function dockerTarget(projectDir: string, mode: { ccOnly: boolean; pluginsOnly: boolean }): UpdateTarget {
  const { ccOnly, pluginsOnly } = mode;
  // The approved Docker files; empty until approval, when compose-files.ts finds the applied set.
  let filesSet = '';
  let ccBefore = 'unknown';
  let ccLatest = 'unknown';
  let ccAfter = '';
  // Set when the image is rebuilt.
  let buildVersion = '';
  let countBefore = 0;

  const compose = async (args: string[], opts?: RunOptions): Promise<RunResult> => {
    let call: ReturnType<typeof composeInvocation>;
    // An unreadable stack fails the call, as the compose-files.ts subprocess did.
    try { call = composeInvocation(projectDir, filesSet, args); } catch (e) { return { code: 1, out: e instanceof Error ? e.message : String(e) }; }
    return spawnCommand(call.argv, projectDir, { ...opts, env: { ...opts?.env, ...call.env } });
  };
  const run = (argv: string[], opts?: RunOptions) => compose(['exec', '-T', SERVICE, ...argv], opts);
  // Steps that stay in shell; they share the terminal so approval can show its diff and ask.
  const step = (args: string[]) => spawnCommand(['bash', path.join(HOST_SCRIPTS, 'hermitd-docker.sh'), 'update-step', ...args],
    projectDir, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  const hostCli = (args: string[], opts?: RunOptions) =>
    spawnCommand(['bun', path.join(HOST_SCRIPTS, 'hermitd-cli.ts'), ...args], projectDir, opts);
  const runningCc = async () => (await run(['claude', '--version'])).out.match(/[0-9.]+/)?.[0] || 'unknown';

  /** The physical state folder; refuses a path the agent could have redirected with a symlink. */
  function stateDir(): string {
    const project = fs.realpathSync(projectDir);
    const hermitDir = path.join(project, '.hermit');
    if (fs.realpathSync(hermitDir) !== hermitDir) throw new Error('unsafe_state_dir');
    const dir = path.join(hermitDir, 'state');
    fs.mkdirSync(dir, { recursive: true });
    if (fs.realpathSync(dir) !== dir) throw new Error('unsafe_state_dir');
    return dir;
  }

  function oneOff([entrypoint, ...args]: string[], opts?: RunOptions) {
    return compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', entrypoint, SERVICE, ...args], opts);
  }

  async function approveInputs(): Promise<boolean> {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-update-'));
    try {
      const approved = path.join(scratch, 'files-set');
      if ((await step(['approve', approved])).code !== 0) return false;
      filesSet = fs.readFileSync(approved, 'utf8');
      return true;
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }

  async function build(action: 'build' | 'build-cached'): Promise<void> {
    const result = await step([action, filesSet, buildVersion]);
    if (result.code !== 0) throw new UpdateExit(result.code, false, 'image_build_failed');
  }

  return {
    trigger: 'hermitd-docker update',
    mode: ccOnly ? 'cc-only' : pluginsOnly ? 'plugins-only' : 'full',
    updatesPlugins: !ccOnly,
    // The container's config volume is single-tenant, so its user-scope plugins are this agent's.
    includeUserScope: true,
    // A Claude Code rebuild has work to do with no plugin listed.
    needsPlugins: false,
    // Mark the update in progress before moving the pins.
    markerAtStart: true,
    run,

    async prepare(list: unknown[]) {
      const [running, latest] = await Promise.all([
        runningCc(),
        pluginsOnly ? null : run(['npm', 'view', '@anthropic-ai/claude-code', 'version']),
      ]);
      ccBefore = running;
      if (latest) ccLatest = latest.code === 0 ? latest.out.trim() : 'unknown';
      countBefore = list.length;
    },

    printPlan(update: PluginRow[]) {
      out('[hermit] Update plan:');
      if (!pluginsOnly) out(`  Claude Code:  ${ccBefore} → ${ccLatest} (image rebuild, container bounces)`);
      else out('  Container:    bounces once after the plugin update (no image rebuild)');
      if (ccOnly) return;
      out('  Plugins to update (durable pin move):');
      if (update.length === 0) out('    (none)');
      for (const r of update) out(`    - ${r.id} (${r.scope}, v${r.version})`);
      out('  Apply method: refresh marketplaces, then claude plugin update per plugin (core first), then one restart; hermit-evolve runs at boot');
    },

    async updatePlugin({ id, scope }: PluginRow) {
      const r = await run(['claude', 'plugin', 'update', id, '--scope', scope, '--json'], { stderr: 'inherit' });
      let reply: { message?: unknown; skipReason?: unknown } = {};
      try { reply = JSON.parse(r.out.trim().split('\n').pop() ?? ''); } catch {}
      if (reply.message) err(`[hermit] ${reply.message}`);
      if (r.code === 0) return reply.skipReason === 'engine_range' ? 'held' : 'ok';
      err(`[hermit] Warning: update failed for ${id} — run manually inside the container:`);
      err(`[hermit]          claude plugin update ${id} --scope ${scope}`);
      return 'failed';
    },

    stateDir,
    stampMarker() {
      const dir = stateDir();
      const temporary = path.join(dir, `.update-marker-${crypto.randomUUID()}`);
      try {
        fs.writeFileSync(temporary, JSON.stringify({ at: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, path.join(dir, MARKER));
      } finally { fs.rmSync(temporary, { force: true }); }
    },
    clearMarker() {
      try { fs.rmSync(path.join(stateDir(), MARKER), { force: true }); } catch {}
    },

    // The container was checked running before the update started.
    live: async () => true,

    // A full update rebuilds the image with the latest Claude Code before the restart. Without the
    // rebuild the restart runs the image's Claude Code, so it must already meet the update's needs.
    async preflight(floor: string, held: boolean) {
      if (!pluginsOnly) return null;
      let why = held ? "an updated plugin needs a newer Claude Code" : '';
      if (!why && floor) {
        const r = await compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'claude', SERVICE, '--version']);
        const image = r.out.match(/[0-9]+(\.[0-9]+)+/)?.[0] ?? '';
        if (image && cmpSemver(image, floor) < 0) why = `the image's Claude Code ${image} is below hermitd's minimum ${floor}`;
      }
      if (!why) return null;
      err(`[hermit] With --plugins-only the restart keeps the current image, and ${why}: run \`hermitd update\` to rebuild it.`);
      return 'rebuild_required';
    },

    async beforeBounce(coreHeld) {
      if (coreHeld) {
        try { filesSet = findSet(projectDir, filesSet) ?? ''; } catch { throw new UpdateExit(1, false, 'approval_failed'); }
      }
      // A direct wrapper invocation can start without a baseline.
      if ((!coreHeld || !filesSet) && !await approveInputs()) throw new UpdateExit(1, false, 'approval_failed');
      if (pluginsOnly) return;
      buildVersion = ['', 'unknown'].includes(ccLatest) ? 'latest' : ccLatest;
      await build('build');
    },

    async finishHeldCore(argv) {
      const result = await oneOff(argv);
      if (result.code !== 0) throw new UpdateExit(result.code, false, 'pre_build_failed');
      if (!await approveInputs()) return false;
      await build('build-cached');
      return true;
    },

    // The restart starts the approved set's image, rebuilt or not; the updated core refuses an older Bun.
    // The install path is the container's, so the core's metadata is read there.
    async checkImage(core: string) {
      if (!core) return null;
      const meta = await run(['cat', `${core}/.claude-plugin/hermit-meta.json`]);
      let declared: unknown;
      let read = meta.code === 0;
      if (read) { try { declared = JSON.parse(meta.out).required_bun_version; } catch { read = false; } }
      const minimum = typeof declared === 'string' ? declared.replace(/^[>=\s]+/, '').trim() : '';
      if (read && !minimum) return null;
      const probe = read ? await oneOff(['bun', '--version']) : null;
      const image = probe?.code === 0 ? probe.out.match(/[0-9]+(\.[0-9]+)+/)?.[0] ?? '' : '';
      if (!image) {
        err(`[hermit] Could not check ${read ? "the image's Bun version" : "the updated core's Bun minimum"}, so the agent keeps running on its current image. Check \`hermitd docker logs\`, then rerun \`hermitd update\`.`);
        return 'bun_probe_failed';
      }
      if (cmpSemver(image, minimum) >= 0) return null;
      err(pluginsOnly
        ? `[hermit] With --plugins-only the restart keeps the current image, and the image's Bun ${image} is below hermitd's minimum ${minimum}: run \`hermitd update\` to rebuild it. The agent keeps running.`
        : `[hermit] The rebuilt image's Bun ${image} is below hermitd's minimum ${minimum}, so the agent keeps running on its current image. Set \`BUN_VERSION\` to ${minimum} or newer in a Dockerfile.hermit you maintain, or convert it with \`hermitd setup docker-customize\`, and make sure docker-build.hermit-local.sh does not install an older Bun; then rerun \`hermitd update\`.`);
      return 'bun_below_floor';
    },

    // A one-off container shares the config volume, so the pin moves on the rebuilt image.
    async updateHeld({ id, scope }: PluginRow) {
      const r = await compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'claude', SERVICE,
        'plugin', 'update', id, '--scope', scope], { stdout: 'inherit', stderr: 'inherit' });
      return r.code === 0;
    },

    async bounce(offline) {
      const down = await step(['bounce-down', filesSet, String(pluginsOnly)]);
      if (down.code !== 0) throw new UpdateExit(down.code, false, 'container_bounce_failed');
      if (offline) {
        try {
          const result = await oneOff(offline.argv, { stderr: 'pipe' });
          if (result.code !== 0) offline.failed(result.out || `Offline upgrade exited with code ${result.code}`);
        } catch (error) {
          offline.failed(String(error));
        }
        if (filesSet) {
          try {
            if (!liveInputsMatch(projectDir, filesSet)) offline.inputsChanged('Docker inputs changed after the image build');
          } catch (error) {
            offline.inputsChanged(String(error));
          }
        }
      }
      const up = await step(['bounce-up', filesSet, String(pluginsOnly)]);
      if (up.code !== 0) throw new UpdateExit(up.code, false, 'container_bounce_failed');
      return true;
    },

    async doctor(args: string[]) {
      await hostCli(args, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
    },

    async historyFields(o) {
      // Claude Code changes only with a restart, and a pinned rebuild names its version.
      ccAfter = !o.restarted ? ccBefore : buildVersion && buildVersion !== 'latest' ? buildVersion : await runningCc();
      let countAfter = 0;
      if (!ccOnly) {
        try { countAfter = JSON.parse((await run(['claude', 'plugin', 'list', '--json'])).out).length ?? 0; } catch {}
      }
      return {
        restarted: o.restarted,
        image_built: buildVersion !== '',
        await: { status: o.awaitStatus, reason: o.awaitReason || null },
        cc_before: ccBefore,
        cc_after: ccAfter,
        plugins_before_count: countBefore,
        plugins_after_count: countAfter,
      };
    },

    printSummary(o) {
      out();
      if (o.awaitStatus === 'timeout') out('[hermit] Update paused; no restart performed.');
      else if (o.awaitStatus === 'blocked') {
        out(o.awaitReason === 'bun_probe_failed' ? "[hermit] Update blocked: the image's Bun version could not be checked; rerun `hermitd update`."
          : o.awaitReason === 'bun_below_floor' && !pluginsOnly ? "[hermit] Update blocked: the rebuilt image's Bun is below hermitd's minimum; raise it, then rerun `hermitd update`."
          : '[hermit] Update blocked: the image needs a rebuild; run `hermitd update`.');
      }
      else out('[hermit] Update complete.');
      if (!pluginsOnly) out(`  Claude Code: ${ccBefore} → ${ccAfter}`);
      if (!ccOnly && o.plugins.length > 0) printPluginLines(o.plugins);
      if (!ccOnly && o.awaitStatus !== 'blocked') {
        if (o.restarted && o.anyOk) out('  Plugin updates loaded at the restart; hermit-evolve runs once the agent has started.');
      }
      out();
      out('Verify with:  hermitd status');
      out('Attach with:  hermitd attach');
      out();
      out('Note: if the session does not start, the OAuth token may have expired.');
      out('      Run: hermitd docker login');
    },

    async installHostCli() {
      reportHostCliInstall((await hostCli(['install'], { stderr: 'inherit' })).out);
    },
  };
}
