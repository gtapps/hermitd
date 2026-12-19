/**
 * Host adapter for the update sequence: commands run directly in the project
 * folder, and the live agent is the host tmux resident, bounced by stop then start.
 * Claude Code is updated first with `claude update` under the agent's own profile.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readSettledConfig } from './config-read';
import { readHermitMeta } from './plugin-siblings';
import { readRuntimeJson } from './runtime';
import { cmpSemver } from './semver';
import { expandSessionName } from './tmux';
import {
  UpdateExit, out, err, printPluginLines, spawnCommand,
  type PluginRow, type RunOptions, type UpdateTarget,
} from './update-sequence';

export interface ClaudeCodeUpdate {
  status: 'updated' | 'unchanged' | 'failed' | 'skipped';
  before: string | null;
  after: string | null;
}

export function hostTarget(projectDir: string, options: { ccUpdate: boolean } = { ccUpdate: true }): UpdateTarget {
  const session = expandSessionName(readSettledConfig(path.join(projectDir, '.hermit')), projectDir);
  const stateDir = path.join(projectDir, '.hermit', 'state');
  // The agent's Claude Code profile: hermitd-start records the CLAUDE_CONFIG_DIR it launched with.
  const configDir = readRuntimeJson(stateDir)?.config_dir;
  const profile: Record<string, string> = typeof configDir === 'string' && configDir ? { CLAUDE_CONFIG_DIR: configDir } : {};
  const claudeVersion = async () => (await run(['claude', '--version'], { env: profile })).out.match(/[0-9]+(\.[0-9]+)+/)?.[0] ?? null;
  let ccUpdate: ClaudeCodeUpdate = { status: 'skipped', before: null, after: null };
  const markerPath = path.join(stateDir, 'update-in-progress.json');
  const run = (argv: string[], opts?: RunOptions) => spawnCommand(argv, projectDir, opts);
  const terminal = { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' } as const;
  const hermitBin = (name: string) => `.hermit/bin/${name}`;

  return {
    trigger: 'hermitd-update',
    mode: 'host-plugins',
    // Moving a user-scope pin from one project would move it for every project.
    updatesPlugins: true,
    includeUserScope: false,
    needsPlugins: true,
    markerAtStart: false,
    run,

    printPlan(update: PluginRow[], skipped: PluginRow[]) {
      out(`[hermit] Update plan (host, project: ${path.basename(projectDir)}):`);
      if (update.length === 0) {
        out('  Plugins to update: (none)');
      } else {
        out('  Plugins to update (durable pin move):');
        for (const r of update) out(`    - ${r.id} (${r.scope}, v${r.version})`);
      }
      if (skipped.length > 0) {
        out('  Skipped (user scope — shared across projects, update manually if intended):');
        for (const r of skipped) out(`    - ${r.id}  ->  claude plugin update ${r.id} --scope user`);
      }
      out(options.ccUpdate
        ? '  Claude Code: updated first with `claude update` (skip with --no-cc-update)'
        : '  Claude Code: left as is (--no-cc-update)');
      out('  A live tmux resident restarts once when quiet; hermit-evolve runs at its start.');
    },

    // Warn-only: a managed install (Homebrew, a package manager, npm without write access) can
    // refuse, and the restart then loads whatever Claude Code is on disk.
    async updateClaudeCode() {
      if (!options.ccUpdate) return;
      const before = await claudeVersion();
      out('[hermit] Updating Claude Code...');
      const r = await run(['claude', 'update'], { stdout: 'inherit', stderr: 'inherit', env: profile });
      const after = await claudeVersion();
      if (r.code !== 0) err(`[hermit] Warning: \`claude update\` failed (exit ${r.code}); continuing with Claude Code ${after ?? 'as installed'}.`);
      ccUpdate = { status: r.code !== 0 ? 'failed' : before !== after ? 'updated' : 'unchanged', before, after };
    },

    async updatePlugin({ id, scope }: PluginRow) {
      const r = await run(['claude', 'plugin', 'update', id, '--scope', scope, '--json'], { stderr: 'inherit' });
      let reply: { message?: unknown; skipReason?: unknown } = {};
      try { reply = JSON.parse(r.out.trim().split('\n').pop() ?? ''); } catch {}
      if (typeof reply.message === 'string') out(reply.message);
      if (reply.skipReason === 'engine_range') return 'held';
      if (r.code === 0) return 'ok';
      err(`[hermit] Warning: update failed for ${id} — run manually:`);
      err(`[hermit]          claude plugin update ${id} --scope ${scope}`);
      return 'failed';
    },

    stateDir() {
      fs.mkdirSync(stateDir, { recursive: true });
      return stateDir;
    },
    stampMarker() {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(markerPath, JSON.stringify({ at: new Date().toISOString() }) + '\n');
    },
    clearMarker() { fs.rmSync(markerPath, { force: true }); },

    async live(anyOk: boolean) {
      return anyOk && (await run(['tmux', 'has-session', '-t', `=${session}`], { stdout: 'ignore' })).code === 0;
    },

    printNotLive() {
      out(`[hermit] No live tmux session '${session}' — pins are moved (durable);`);
      out('[hermit] the next session start picks them up and runs hermit-evolve.');
    },

    async selfRun() {
      if (!process.env.TMUX) return false;
      return (await run(['tmux', 'display-message', '-p', '#S'])).out.trim() === session;
    },

    // The restart loads the Claude Code on disk; below core's minimum the core would not load.
    async preflight(floor: string, held: boolean, core: string) {
      const installed = await claudeVersion();
      if (held) {
        err('[hermit] A plugin update requires a different Claude Code version. Update Claude Code, then rerun `hermitd update`.');
        return 'cc_below_floor';
      }
      if (floor && installed && cmpSemver(installed, floor) < 0) {
        err(`[hermit] Claude Code ${installed} is below hermitd's minimum ${floor}: update Claude Code (\`claude update\` or your package manager), then rerun \`hermitd update\`.`);
        return 'cc_below_floor';
      }
      // The restart runs the updated core on the host's Bun; hermitd-start refuses one below this minimum.
      const declared = core ? readHermitMeta(core).required_bun_version : undefined;
      const minimum = typeof declared === 'string' ? declared.replace(/^[>=\s]+/, '').trim() : '';
      if (!minimum) return null;
      const bun = (await run(['bun', '--version'])).out.trim();
      if (!bun || cmpSemver(bun, minimum) >= 0) return null;
      err(`[hermit] Bun ${bun} is below hermitd's minimum ${minimum}: run \`bun upgrade\`, then rerun \`hermitd update\`.`);
      return 'bun_below_floor';
    },

    async bounce(offline) {
      const stop = await run([hermitBin('hermitd-stop')], terminal);
      if (stop.code !== 0) {
        err('[hermit] Stop failed; resident was not restarted.');
        return false;
      }
      if (offline) {
        try {
          const result = await run(offline.argv, { stderr: 'pipe' });
          if (result.code !== 0) offline.failed(result.out || `Offline upgrade exited with code ${result.code}`);
        } catch (error) {
          offline.failed(String(error));
        }
      }
      const start = await run([hermitBin('hermitd-start'), '--resume'], terminal);
      if (start.code !== 0) throw new UpdateExit(start.code, false, 'host_start_failed');
      return true;
    },

    async doctor(args: string[]) {
      await run([hermitBin('hermitd-run'), 'hermitd-cli', ...args], terminal);
    },

    historyFields: async o => ({ restarted: o.restarted, cc_update: ccUpdate }),

    printSummary(o) {
      out();
      out(o.awaitStatus === 'blocked'
        ? `[hermit] Update blocked: ${o.awaitReason === 'bun_below_floor' ? 'Bun' : 'Claude Code'} is below hermitd's minimum; update it, then rerun \`hermitd update\`.`
        : o.awaitStatus === 'timeout' ? '[hermit] Update paused; no restart performed.' : '[hermit] Update complete.');
      if (ccUpdate.status !== 'skipped') out(`  Claude Code: ${ccUpdate.before ?? '?'} → ${ccUpdate.after ?? '?'}${ccUpdate.status === 'failed' ? ' (claude update failed)' : ''}`);
      printPluginLines(o.plugins);
      if (o.restarted && o.anyOk) out('  The agent restarted with the updated plugins; hermit-evolve runs once it has started.');
    },

    async installHostCli() {
      const r = await run([hermitBin('hermitd-run'), 'hermitd-cli', 'install'], { stderr: 'inherit' });
      reportHostCliInstall(r.out);
    },
  };
}

/** Quiet on success and on the expected container / no-marketplace skips. */
export function reportHostCliInstall(output: string): void {
  const o = output.trim();
  if (o === 'OK' || o === '{"status":"skip","reason":"container"}' || o === '{"status":"skip","reason":"no_marketplace"}') return;
  err(`[hermit] Host CLI install: ${o}`);
}
