// state/routine-paused.json: per-routine hold, either a pause after consecutive
// failed runs or a hold set by the routine's own precheck answering `HOLD <code>`.
//
// Shape: { "<id>": { "paused_at": "<ISO>", "failures": <n>, "entry_hash": "<sha256>",
//                    "kind"?: "failure" | "held", "code"?: "<token>", "notice"?: "pending" | "sent" } }
// A missing `kind` reads as a failure pause. A hold counts no failures; `notice`
// tracks its one notice until the client leg lands.
// Writers: `finish` (sets a failure pause on the failure that crosses the threshold,
// deletes any entry on `fired`), `resume` (deletes), and `due`/`precheck` (set,
// lift and mark the notice of a hold). `health` only reads.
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
import { SCRIPT_HOLD_MESSAGES, type GateVerdict } from './gate';

type Json = any;

export type RoutinePause = {
  paused_at: string; failures: number; entry_hash: string;
  kind?: 'failure' | 'held'; code?: string; notice?: 'pending' | 'sent';
};

export const isHold = (pause: RoutinePause | null | undefined): boolean => pause?.kind === 'held';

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

/** Holds the routine. The entry_hash still lifts it when the operator edits the routine. */
export function setHold(hermitDir: string, routine: Json, code: string, notice: 'pending' | 'sent' = 'pending'): void {
  updatePauses(hermitDir, pauses => {
    pauses[routine.id] = { paused_at: new Date().toISOString(), failures: 0, entry_hash: entryHash(routine), kind: 'held', code, notice };
    return true;
  });
}

/**
 * A precheck verdict applied to the routine's hold, shared by `due` (monitor) and
 * `precheck` (fallback). While held: HOLD again, or a runtime error, keeps it
 * (`kept`, consume without a wake); SKIP, WAKE or a resolve error (script gone)
 * clears it (`released`, then the verdict applies as usual). Not held: a HOLD sets
 * the hold (`held`), or `hold-failed` when it cannot be written, which wakes.
 */
type HoldStep =
  | { step: 'none' | 'released' | 'hold-failed' }
  | { step: 'kept'; error?: string }
  | { step: 'held'; code: string };

function applyHoldGate(
  hermitDir: string, routine: Json, pause: RoutinePause | null,
  gate: GateVerdict,
  notice: 'pending' | 'sent',
): HoldStep {
  if (isHold(pause)) {
    // A script-pin reason replaces whatever held the routine before, with its own notice: the
    // fix (restore or approve) differs from the one the earlier notice asked for.
    const code = gate.code || 'other';
    if (gate.verdict === 'hold' && code !== pause!.code && Object.hasOwn(SCRIPT_HOLD_MESSAGES, code)) {
      try { setHold(hermitDir, routine, code, notice); return { step: 'held', code }; } catch { return { step: 'kept' }; }
    }
    if (gate.verdict === 'hold') return { step: 'kept' };
    if (gate.verdict === 'error' && !gate.resolve) return { step: 'kept', error: gate.detail || 'spawn' };
    // A hold that could not be cleared stays held; the next fire re-runs the gate.
    try { clearPause(hermitDir, routine.id); } catch { return { step: 'kept' }; }
    return { step: 'released' };
  }
  if (gate.verdict !== 'hold') return { step: 'none' };
  const code = gate.code || 'other';
  try {
    setHold(hermitDir, routine, code, notice);
    return { step: 'held', code };
  } catch {
    return { step: 'hold-failed' };
  }
}

type GateEvent = { event: string; detail?: string; noticeCode?: string };
type GateOutcome = { action: 'held' | 'skip' | 'proceed'; events: GateEvent[] };

/** Interpret a gate once. The monitor defers events until its cursor persists,
 * while an already awake fallback hands a new hold notice to the caller. */
export function applyGateOutcome(
  hermitDir: string, routine: Json, pause: RoutinePause | null, gate: GateVerdict, delivery: 'monitor' | 'cron-create',
): GateOutcome {
  const events: GateEvent[] = [];
  if (gate.reviewed) events.push({ event: 'gate-reviewed', detail: gate.reviewed });
  const hold = applyHoldGate(hermitDir, routine, pause, gate, delivery === 'monitor' ? 'pending' : 'sent');
  if (hold.step === 'kept') {
    if (hold.error !== undefined) events.push({ event: 'precheck-error', detail: hold.error });
    else events.push({ event: 'skipped-held', noticeCode: pause?.notice === 'pending' ? pause.code || 'other' : undefined });
    return { action: 'held', events };
  }
  if (hold.step === 'held') {
    events.push({ event: 'held', detail: hold.code, noticeCode: hold.code });
    return { action: 'held', events };
  }
  if (hold.step === 'released') events.push({ event: 'released' });
  if (hold.step === 'hold-failed') events.push({ event: 'precheck-error', detail: 'hold-write' });
  if (gate.verdict === 'skip') {
    events.push({ event: 'skipped-precheck' });
    return { action: 'skip', events };
  }
  // Errors wake unless the routine is still held.
  if (gate.verdict === 'error') events.push({ event: 'precheck-error', detail: gate.detail });
  return { action: 'proceed', events };
}

/** Records that the hold's notice reached its chat. */
export function markHoldNotice(hermitDir: string, id: string): void {
  updatePauses(hermitDir, pauses => {
    const entry = pauses[id];
    if (!isHold(entry) || entry.notice === 'sent') return false;
    entry.notice = 'sent';
    return true;
  });
}

/** Drops the routine's pause or hold. Returns the removed entry, or null when there was none. */
export function clearPause(hermitDir: string, id: string): RoutinePause | null {
  let removed: RoutinePause | null = null;
  updatePauses(hermitDir, pauses => {
    if (!Object.hasOwn(pauses, id)) return false;
    removed = pauses[id];
    return delete pauses[id];
  });
  return removed;
}
