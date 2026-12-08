// state/routine-paused.json — per-routine pause after consecutive failed runs.
//
// Shape: { "<id>": { "paused_at": "<ISO>", "failures": <n>, "entry_hash": "<sha256>" } }
// Writers: `finish` (sets on the failure that crosses the threshold, deletes on
// `fired`) and `resume` (deletes). `due`, `precheck` and `health` only read.
//
// A pause holds only while the routine's config entry is unchanged: `entry_hash`
// is the hash of the entry as written when the pause was set, so an operator who
// edits the routine (a fixed skill, a new schedule) lifts it without a resume.
// Missing or corrupt file reads as nothing paused.
//
// `due` imports this on every poll, so it stays fs-only.

import path from 'node:path';
import { writeFileAtomic } from '../md-write';
import { sha256 } from '../hash';
import { readJson } from '../cli';

type Json = any;

export type RoutinePause = { paused_at: string; failures: number; entry_hash: string };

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

function writePauses(hermitDir: string, pauses: Record<string, RoutinePause>): void {
  writeFileAtomic(pausePath(hermitDir), JSON.stringify(pauses, null, 2) + '\n');
}

export function setPause(hermitDir: string, routine: Json, failures: number): void {
  const pauses = readPauses(hermitDir);
  pauses[routine.id] = { paused_at: new Date().toISOString(), failures, entry_hash: entryHash(routine) };
  writePauses(hermitDir, pauses);
}

/** Drops the routine's pause. Returns whether one was there. */
export function clearPause(hermitDir: string, id: string): boolean {
  const pauses = readPauses(hermitDir);
  if (!(id in pauses)) return false;
  delete pauses[id];
  writePauses(hermitDir, pauses);
  return true;
}
