/**
 * Whether the loaded core is a copy this project's next start loads. Claude Code can run a
 * core it fetched for a sibling's dependency range, or one a `/plugin` session picked,
 * without moving the project's pin; applying that copy's upgrade stamps a version the
 * next start does not load.
 */

import fs from 'node:fs';
import path from 'node:path';
import { hermitDir } from './cc-compat';
import { readJson } from './cli';
import { configExists } from './config-read';
import { MOD_LOADED_FILE } from './harness-mod';
import { readBootId } from './routines/registry';
import { readRuntimeJson } from './runtime';
import { defaultConfigDir } from './setup-token';

export const SCOPE_RANK: Readonly<Record<string, number>> = { local: 0, project: 1, user: 2 };

function real(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function corePins(hermitDir: string): { scope: string; installPath: string }[] {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  const configDir = typeof runtime?.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : defaultConfigDir();
  const project = real(path.dirname(path.resolve(hermitDir)));
  let plugins: Record<string, unknown> = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch { return []; }
  const pins: { scope: string; installPath: string }[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!id.startsWith('hermitd@') || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.installPath !== 'string') continue;
      if (entry.scope === 'user' || (typeof entry.projectPath === 'string' && real(entry.projectPath) === project)) {
        pins.push({ scope: entry.scope, installPath: path.resolve(entry.installPath) });
      }
    }
  }
  return pins;
}

/** Install paths of the core entries that apply to this project: its own scopes and user scope. */
export function pinnedCoreRoots(hermitDir: string): string[] {
  return corePins(hermitDir).map(pin => pin.installPath);
}

export function pinnedCoreRoot(hermitDir: string): string | null {
  const pins = corePins(hermitDir).filter(pin => fs.existsSync(pin.installPath));
  pins.sort((a, b) => (SCOPE_RANK[a.scope] ?? 3) - (SCOPE_RANK[b.scope] ?? 3));
  return pins[0]?.installPath ?? null;
}

export function targetCoreRoot(hermitDir: string): string | null {
  if (!configExists(hermitDir)) return null;
  const stateDir = path.join(hermitDir, 'state');
  const loaded = readJson(path.join(stateDir, MOD_LOADED_FILE));
  const sessionId = readRuntimeJson(stateDir)?.cc_session_id;
  const bootId = readBootId(hermitDir);
  if (typeof sessionId === 'string' && sessionId && loaded?.session_id === sessionId
      && bootId && loaded.boot_id === bootId && typeof loaded.root === 'string' && loaded.root) {
    return pinnedCoreRoots(hermitDir).map(real).includes(real(loaded.root)) ? loaded.root : null;
  }
  return pinnedCoreRoot(hermitDir);
}

/** True only when this project has a core pin and none of them is the loaded copy. No file,
 *  no entry (a `--plugin-dir` or development install) and a matching pin all mean false. */
export function loadedCoreUnpinned(hermitDir: string, pluginRoot: string): boolean {
  // Compare real paths: Bun resolves symlinks in a script's own path, while install
  // paths keep the configured spelling.
  const roots = pinnedCoreRoots(hermitDir).map(real);
  return roots.length > 0 && !roots.includes(real(pluginRoot));
}

if (import.meta.main && process.argv[2] === 'pinned-root') {
  const root = targetCoreRoot(hermitDir());
  if (root) console.log(root);
}
