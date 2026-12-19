/**
 * Which installed copy of a plugin applies to this project, from Claude Code's install
 * records (`<config dir>/plugins/installed_plugins.json`). A leaf module: channel-send
 * loads it in hooks, so it imports nothing heavier than the runtime file reader.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readRuntimeJson } from './runtime';
import { defaultConfigDir } from './setup-token';

export const SCOPE_RANK: Readonly<Record<string, number>> = { local: 0, project: 1, user: 2 };

export type InstallPin = { scope: string; installPath: string; version?: string };

function real(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** Install records of the plugins `matches` picks that apply to this project: its own scopes and user scope. */
export function installPins(hermitDir: string, matches: (id: string) => boolean): InstallPin[] {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  const configDir = typeof runtime?.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : defaultConfigDir();
  const project = real(path.dirname(path.resolve(hermitDir)));
  let plugins: Record<string, unknown> = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch { return []; }
  const pins: InstallPin[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!matches(id) || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.installPath !== 'string') continue;
      if (entry.scope === 'user' || (typeof entry.projectPath === 'string' && real(entry.projectPath) === project)) {
        pins.push({ version: entry.version, scope: entry.scope, installPath: path.resolve(entry.installPath) });
      }
    }
  }
  return pins;
}

/** The existing install with the narrowest scope. */
export function effectivePin(pins: InstallPin[]): InstallPin | undefined {
  return pins.filter(pin => fs.existsSync(pin.installPath))
    .sort((a, b) => (SCOPE_RANK[a.scope] ?? 3) - (SCOPE_RANK[b.scope] ?? 3))[0];
}

/** Where `<name>@<marketplace>` is installed for this project; null when nothing applies. */
export function pluginInstallRoot(hermitDir: string, pluginId: string): string | null {
  return effectivePin(installPins(hermitDir, id => id === pluginId))?.installPath ?? null;
}
