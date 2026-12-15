/**
 * Whether the loaded core is a copy this project's next start loads. Claude Code can run a
 * core it fetched for a sibling's dependency range, or one a `/plugin` session picked,
 * without moving the project's pin; applying that copy's upgrade stamps a version the
 * next start does not load.
 */

import { createHash } from 'node:crypto';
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

type CorePin = { scope: string; installPath: string; version?: string };

function corePins(hermitDir: string): CorePin[] {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  const configDir = typeof runtime?.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : defaultConfigDir();
  const project = real(path.dirname(path.resolve(hermitDir)));
  let plugins: Record<string, unknown> = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch { return []; }
  const pins: CorePin[] = [];
  for (const [id, entries] of Object.entries(plugins)) {
    if (!id.startsWith('hermitd@') || !Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (typeof entry?.installPath !== 'string') continue;
      if (entry.scope === 'user' || (typeof entry.projectPath === 'string' && real(entry.projectPath) === project)) {
        pins.push({ version: entry.version, scope: entry.scope, installPath: path.resolve(entry.installPath) });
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
    return coreIdentity(hermitDir, loaded.root).status === 'matched' ? loaded.root : null;
  }
  return pinnedCoreRoot(hermitDir);
}

// Only compare distinct roots. Bound the total work across all applicable pins.
function payload(root: string, budget: { entries: number; bytes: number }): string {
  const hash = createHash('sha256');
  function visit(dir: string, depth: number): void {
    if (depth > 64) throw new Error('limit');
    const names: string[] = [];
    const handle = fs.opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (--budget.entries < 0) throw new Error('limit');
        if (entry.name.includes('\uFFFD')) throw new Error('invalid_name');
        names.push(entry.name);
      }
    } finally { handle.closeSync(); }
    for (const name of names.sort()) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      // Reject links and devices even at the root bookkeeping path.
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('unsupported_entry');
      if (!depth && name === '.in_use') continue;
      if (stat.isDirectory()) {
        hash.update(JSON.stringify(['dir', name]));
        visit(file, depth + 1);
      } else {
        budget.bytes -= stat.size;
        if (budget.bytes < 0) throw new Error('limit');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const data = Buffer.allocUnsafe(stat.size);
          if (fs.readSync(fd, data, 0, stat.size, 0) !== stat.size || fs.fstatSync(fd).size !== stat.size) {
            throw new Error('changed');
          }
          hash.update(JSON.stringify(['file', name, stat.mode & 0o111, stat.size])).update(data);
        } finally { fs.closeSync(fd); }
      }
    }
    hash.update(']');
  }
  visit(root, 0);
  return hash.digest('hex');
}

export function coreIdentity(dir: string, root: string, installed?: string) {
  const pins = corePins(dir);
  if (!pins.length) return { status: 'absent' } as const;
  const candidates = pins.filter(pin => installed === undefined || pin.version === installed);
  const roots = new Set<string>();
  let reason = 'payload_differs';
  try {
    const executing = fs.realpathSync(root);
    for (const pin of candidates) {
      try {
        const canonical = fs.realpathSync(pin.installPath);
        if (canonical === executing) return { status: 'matched' } as const;
        roots.add(canonical);
      } catch { reason = 'unreadable_pin'; }
    }
    const budget = { entries: 32000, bytes: 128 * 1024 * 1024 };
    if (roots.size) {
      const loaded = payload(executing, budget);
      for (const candidate of roots) {
        try {
          if (payload(candidate, budget) === loaded) return { status: 'matched' } as const;
        } catch (error) {
          reason = comparisonFailure(error);
        }
      }
    }
  } catch (error) { reason = comparisonFailure(error); }
  return { status: 'mismatch', detail: {
    executing_root: root.slice(0, 512), pins: pins.slice(0, 8).map(pin => pin.installPath.slice(0, 512)), reason,
  } } as const;
}

function comparisonFailure(error: unknown): string {
  return error instanceof Error && ['limit', 'unsupported_entry', 'invalid_name', 'changed'].includes(error.message)
    ? error.message : 'unreadable';
}

// Development installs without a pin do not block, but cannot select a dispatch target.
export function loadedCoreUnpinned(hermitDir: string, pluginRoot: string): boolean {
  return coreIdentity(hermitDir, pluginRoot).status === 'mismatch';
}

if (import.meta.main && process.argv[2] === 'pinned-root') {
  const root = targetCoreRoot(hermitDir());
  if (root) console.log(root);
}
