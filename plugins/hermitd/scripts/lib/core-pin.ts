/**
 * Whether the loaded core is a copy this project's next start loads. Claude Code can run a
 * core it fetched for a sibling's dependency range, or one a `/plugin` session picked,
 * without moving the project's pin; applying that copy's upgrade stamps a version the
 * next start does not load.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readRuntimeJson } from './runtime';
import { defaultConfigDir } from './setup-token';

/** Install paths of the core entries that apply to this project: its own scopes and user scope. */
export function pinnedCoreRoots(hermitDir: string): string[] {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  const configDir = typeof runtime?.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : defaultConfigDir();
  const project = path.dirname(path.resolve(hermitDir));
  let plugins: Record<string, unknown> = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch { return []; }
  const roots: string[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!id.startsWith('hermitd@') || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.installPath !== 'string') continue;
      if (entry.scope === 'user' || (typeof entry.projectPath === 'string' && path.resolve(entry.projectPath) === project)) {
        roots.push(path.resolve(entry.installPath));
      }
    }
  }
  return roots;
}

/** True only when this project has a core pin and none of them is the loaded copy. No file,
 *  no entry (a `--plugin-dir` or development install) and a matching pin all mean false. */
export function loadedCoreUnpinned(hermitDir: string, pluginRoot: string): boolean {
  // Compare real paths: Bun resolves symlinks in a script's own path, while install
  // paths keep the configured spelling.
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const roots = pinnedCoreRoots(hermitDir).map(real);
  return roots.length > 0 && !roots.includes(real(pluginRoot));
}
