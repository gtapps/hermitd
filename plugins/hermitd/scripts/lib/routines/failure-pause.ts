// state/routine-paused.json: per-routine hold, either a pause after consecutive
// failed runs or a park set by the routine's own precheck answering `PARK <code>`.
//
// Shape: { "<id>": { "paused_at": "<ISO>", "failures": <n>, "entry_hash": "<sha256>",
//                    "kind"?: "failure" | "parked", "code"?: "<token>", "notice"?: "pending" | "sent" } }
// A missing `kind` reads as a failure pause. A park counts no failures; `notice`
// tracks its one notice until the client leg lands.
// Writers: `finish` (sets a failure pause on the failure that crosses the threshold,
// deletes any entry on `fired`), `resume` (deletes), and `due`/`precheck` (set,
// lift and mark the notice of a park). `health` only reads.
//
// A pause holds only while the routine's config entry is unchanged: `entry_hash`
// is the hash of the entry as written when the pause was set, so an operator who
// edits the routine (a fixed skill, a new schedule) lifts it without a resume.
// Missing or corrupt file reads as nothing paused. Writes hold the file's lock so
// parallel finishes cannot drop each other's change.
//
// `due` imports this on every poll, so it stays fs-only.

import path from 'node:path';
import { writeFileAtomic } from '../md-write';
import { sha256 } from '../hash';
import { readJson } from '../cli';
import { acquireLockWithWait, releaseLock } from '../lockfile';

type Json = any;

export type RoutinePause = {
  paused_at: string; failures: number; entry_hash: string;
  kind?: 'failure' | 'parked'; code?: string; notice?: 'pending' | 'sent';
};

export const isPark = (pause: RoutinePause | null | undefined): boolean => pause?.kind === 'parked';

export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;

/** The routine's threshold: its `max_consecutive_failures` when a non-negative integer, else the default. 0 never pauses. */
export function maxConsecutiveFailures(routine: Json): number {
  const value = routine?.max_consecutive_failures;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_CONSECUTIVE_FAILURES;
}

export function entryHash(routine: Json): string {
  return sha256(JSON.stringify(routine));
}

const pausePath = (hermitDir: string) => path.join(hermitDir, 'state', 'routine-paused.json');

export function readPauses(hermitDir: string): Record<string, RoutinePause> {
  const data = readJson(pausePath(hermitDir));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

/** The routine's pause, only while its config entry still matches the one that was paused. */
export function pauseFor(pauses: Record<string, RoutinePause>, routine: Json): RoutinePause | null {
  const entry = routine?.id ? pauses[routine.id] : undefined;
  return entry && typeof entry === 'object' && entry.entry_hash === entryHash(routine) ? entry : null;
}

/** Read-modify-write under the file's lock; `change` returns whether it changed anything. Throws when the lock stays busy. */
function updatePauses(hermitDir: string, change: (pauses: Record<string, RoutinePause>) => boolean): boolean {
  const lock = `${pausePath(hermitDir)}.lock`;
  if (!acquireLockWithWait(lock, 5000)) throw new Error('routine-paused.json lock busy');
  try {
    const pauses = readPauses(hermitDir);
    if (!change(pauses)) return false;
    writeFileAtomic(pausePath(hermitDir), JSON.stringify(pauses, null, 2) + '\n');
    return true;
  } finally { releaseLock(lock); }
}

export function setPause(hermitDir: string, routine: Json, failures: number): void {
  updatePauses(hermitDir, pauses => {
    pauses[routine.id] = { paused_at: new Date().toISOString(), failures, entry_hash: entryHash(routine) };
    return true;
  });
}

/** Parks the routine. The entry_hash still lifts it when the operator edits the routine. */
export function setPark(hermitDir: string, routine: Json, code: string, notice: 'pending' | 'sent' = 'pending'): void {
  updatePauses(hermitDir, pauses => {
    pauses[routine.id] = { paused_at: new Date().toISOString(), failures: 0, entry_hash: entryHash(routine), kind: 'parked', code, notice };
    return true;
  });
}

/**
 * A precheck verdict applied to the routine's park, shared by `due` (monitor) and
 * `precheck` (fallback). While parked: PARK again, or a runtime error, holds it
 * (`held`, consume without a wake); SKIP, WAKE or a resolve error (script gone)
 * clears it (`lifted`, then the verdict applies as usual). Unparked: a PARK sets
 * the park (`parked`), or `park-failed` when it cannot be written, which wakes.
 */
export type ParkStep =
  | { step: 'none' | 'lifted' | 'park-failed' }
  | { step: 'held'; error?: string }
  | { step: 'parked'; code: string };

export function applyParkGate(
  hermitDir: string, routine: Json, hold: RoutinePause | null,
  gate: { verdict: string; code?: string; detail?: string; resolve?: true },
  notice: 'pending' | 'sent' = 'pending',
): ParkStep {
  if (isPark(hold)) {
    if (gate.verdict === 'park') return { step: 'held' };
    if (gate.verdict === 'error' && !gate.resolve) return { step: 'held', error: gate.detail || 'spawn' };
    // A park that could not be cleared stays held; the next fire re-runs the gate.
    try { clearPause(hermitDir, routine.id); } catch { return { step: 'held' }; }
    return { step: 'lifted' };
  }
  if (gate.verdict !== 'park') return { step: 'none' };
  const code = gate.code || 'other';
  try {
    setPark(hermitDir, routine, code, notice);
    return { step: 'parked', code };
  } catch {
    return { step: 'park-failed' };
  }
}

/** Records that the park's notice reached its chat. */
export function markParkNotice(hermitDir: string, id: string): void {
  updatePauses(hermitDir, pauses => {
    const entry = pauses[id];
    if (!isPark(entry) || entry.notice === 'sent') return false;
    entry.notice = 'sent';
    return true;
  });
}

/** Drops the routine's pause or park. Returns the removed entry, or null when there was none. */
export function clearPause(hermitDir: string, id: string): RoutinePause | null {
  let removed: RoutinePause | null = null;
  updatePauses(hermitDir, pauses => {
    if (!Object.hasOwn(pauses, id)) return false;
    removed = pauses[id];
    return delete pauses[id];
  });
  return removed;
}
