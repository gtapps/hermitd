/**
 * Which installed copy of a plugin applies to this project, from Claude Code's install
 * records (`<config dir>/plugins/installed_plugins.json`). A leaf module: channel-send
 * loads it in hooks, so it imports nothing heavier than the runtime file reader.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_BUN } from './isolated-bun';
import { readRuntimeJson } from './runtime';
import { defaultConfigDir } from './setup-token';

export const SCOPE_RANK: Readonly<Record<string, number>> = { local: 0, project: 1, user: 2 };

export type InstallPin = { scope: string; installPath: string; version?: string };

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** The path with links resolved; a missing one is only made absolute. */
export function realOr(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * Whether an install applies to this project: user scope, or the same folder however either path
 * is spelled. Claude Code records the real path; callers often hold the shell's, which keeps a symlink.
 */
export function appliesTo(entry: any, project: string): boolean {
  return entry?.scope === 'user'
    || (typeof entry?.projectPath === 'string' && entry.projectPath !== '' && realOr(entry.projectPath) === realOr(project));
}

/** Install records `matches` picks (by plugin id and raw record) that apply to this project: its own scopes and user scope. */
export function installPins(hermitDir: string, matches: (id: string, entry: any) => boolean): InstallPin[] {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  const configDir = typeof runtime?.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : defaultConfigDir();
  const project = path.dirname(path.resolve(hermitDir));
  let plugins: Record<string, unknown> = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch { return []; }
  const pins: InstallPin[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.installPath !== 'string' || !matches(id, entry)) continue;
      if (appliesTo(entry, project)) {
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

/**
 * Where `<name>@<marketplace>` is installed for this project; null when nothing applies. Only
 * a known scope with an absolute install path to a folder (and, below user scope, an absolute
 * project path) counts, since the answer picks code to run.
 */
export function pluginInstallRoot(hermitDir: string, pluginId: string): string | null {
  const known = (id: string, entry: any) =>
    id === pluginId && typeof entry.scope === 'string' && Object.hasOwn(SCOPE_RANK, entry.scope)
    && path.isAbsolute(entry.installPath) && isDirectory(entry.installPath)
    && (entry.scope === 'user' || (typeof entry.projectPath === 'string' && path.isAbsolute(entry.projectPath)));
  return effectivePin(installPins(hermitDir, known))?.installPath ?? null;
}

/**
 * The command that runs `file` from an installed plugin. Plugin code is trusted at install, so it
 * is not pinned; it must stay inside the plugin. A `.ts` file runs with this Bun, without the
 * project's Bun config or `.env`, which Bun reads from the working directory.
 */
export function pluginFileArgv(root: string, file: string): { argv: string[] } | { error: string } {
  let target: string;
  try {
    const base = fs.realpathSync(root);
    target = fs.realpathSync(path.resolve(base, file));
    if (target !== base && !target.startsWith(base + path.sep)) return { error: 'outside-plugin' };
    if (!fs.statSync(target).isFile()) return { error: 'not-a-file' };
  } catch {
    return { error: 'not-a-file' };
  }
  if (target.endsWith('.ts')) return { argv: [process.execPath, ...ISOLATED_BUN, target] };
  try { fs.accessSync(target, fs.constants.X_OK); } catch { return { error: 'not-executable' }; }
  return { argv: [target] };
}
