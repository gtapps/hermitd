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
  return effectivePin(corePins(hermitDir))?.installPath ?? null;
}

function effectivePin(pins: CorePin[]) {
  return pins.filter(pin => fs.existsSync(pin.installPath))
    .sort((a, b) => (SCOPE_RANK[a.scope] ?? 3) - (SCOPE_RANK[b.scope] ?? 3))[0];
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

// A path-based walk must reject replacements, including a directory swapped
// for a link between the entry check and descent.
function checkSnapshot(file: string, before: fs.BigIntStats): void {
  const after = fs.lstatSync(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
    throw new Error('changed');
  }
}

// Only compare distinct roots. Bound the total work across both trees.
function payload(root: string, budget: { entries: number; bytes: number }): string {
  const hash = createHash('sha256');
  function visit(dir: string, depth: number, snapshot: fs.BigIntStats): void {
    if (depth > 64) throw new Error('limit');
    if (!snapshot.isDirectory() || fs.realpathSync(dir) !== dir) throw new Error('changed');
    const names: string[] = [];
    const handle = fs.opendirSync(dir);
    try {
      checkSnapshot(dir, snapshot);
      for (let entry; (entry = handle.readSync());) {
        if (--budget.entries < 0) throw new Error('limit');
        if (entry.name.includes('\uFFFD')) throw new Error('invalid_name');
        names.push(entry.name);
      }
    } finally { handle.closeSync(); }
    for (const name of names.sort()) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { bigint: true });
      // Reject links and devices even at the root bookkeeping path.
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('unsupported_entry');
      if (!depth && name === '.in_use') continue;
      if (stat.isDirectory()) {
        hash.update(JSON.stringify(['dir', name]));
        visit(file, depth + 1, stat);
      } else {
        const size = Number(stat.size);
        budget.bytes -= size;
        if (budget.bytes < 0) throw new Error('limit');
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const data = Buffer.allocUnsafe(size);
          if (fs.readSync(fd, data, 0, size, 0) !== size) {
            throw new Error('changed');
          }
          checkSnapshot(file, stat);
          hash.update(JSON.stringify(['file', name, Number(stat.mode) & 0o111, size])).update(data);
        } finally { fs.closeSync(fd); }
      }
    }
    checkSnapshot(dir, snapshot);
    hash.update(']');
  }
  visit(root, 0, fs.lstatSync(root, { bigint: true }));
  return hash.digest('hex');
}

export function coreIdentity(dir: string, root: string, installed?: string) {
  const pins = corePins(dir);
  if (!pins.length) return { status: 'absent' } as const;
  const applies = (pin: CorePin) => installed === undefined || pin.version === installed;
  let reason = 'unreadable_pin';
  try {
    const executing = fs.realpathSync(root);
    for (const pin of pins) {
      if (!applies(pin)) continue;
      try {
        if (fs.realpathSync(pin.installPath) === executing) return { status: 'matched' } as const;
      } catch { /* Another applicable pin may be the exact root. */ }
    }
    // A copied tree does not establish which scope loaded it. Compare only
    // against the pin selected for the next start, before filtering by label.
    const pin = effectivePin(pins);
    if (pin && applies(pin)) {
      const budget = { entries: 32000, bytes: 128 * 1024 * 1024 };
      const target = fs.realpathSync(pin.installPath);
      if (payload(executing, budget) === payload(target, budget)) return { status: 'matched' } as const;
      reason = 'payload_differs';
    } else if (pin) reason = 'different_attempt';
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
