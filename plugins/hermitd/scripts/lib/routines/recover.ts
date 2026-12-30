import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../cli';
import { readExecutionRaw } from '../turn-state';
import { readSettledConfig } from '../config-read';
import { readTailLines } from '../cc-compat';
import { isPaused } from '../pause';
import { logRoutineEvent } from './event';
import { clearEntries, isOldEntry, readUnfinished, withUnfinished, type Unfinished } from './unfinished';
import type { QueueRequest } from '../harness-mod';

function ledger(dir: string): any[] {
  try {
    return readTailLines(path.join(dir, 'state/routine-metrics.jsonl'), 512 * 1024).lines.flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } catch { return []; }
}

export function recoveryTurnLive(dir: string, sessionId: string | undefined, lastTurnCompleteAt?: number | null): boolean {
  const execution = readExecutionRaw(dir);
  return execution?.state === 'in_flight' && execution.cc_session_id === sessionId
    && (lastTurnCompleteAt == null || Date.parse(execution.at ?? '') > lastTurnCompleteAt);
}

function noticeRecipient(dir: string, entry: Unfinished) {
  const matches = readSettledConfig(dir).routines?.filter((r: any) => r?.id === entry.routine_id);
  if (!matches?.length) return null;
  const [routine] = matches;
  if (routine.enabled === false || routine.skill !== entry.skill || (routine.chat ?? null) !== (entry.chat ?? null)) return null;
  // channel-send routes by the first ID. Don't guess between conflicting active copies.
  if (matches.some((r: any) => r.enabled !== false && r.on_interrupt !== routine.on_interrupt)) return null;
  if (routine.on_interrupt === undefined) return 'client';
  return routine.on_interrupt === 'technical' ? 'maintainer' : null;
}

function deferred(dir: string, now: number): boolean {
  const failure = readJson(path.join(dir, 'state/stop-failure.json'));
  return isPaused(dir).paused || now - Date.parse(failure?.at ?? '') < 3600000;
}

function pendingRecipient(dir: string, entry: Unfinished | undefined) {
  return entry?.state === 'unfinished' && !deferred(dir, Date.now()) && noticeRecipient(dir, entry);
}

// A missing route must not buy another model turn every idle minute.
// The claimed turn still rechecks the destination immediately before sending.
export function claimLostRoutine(dir: string, key: string, now: number): boolean {
  return withUnfinished(dir, store => {
    if (!pendingRecipient(dir, store[key]) || (store[key].not_before ?? 0) > now) return false;
    store[key].not_before = now + 86400000;
    return true;
  }) === true;
}

// A queued prompt may already own execution.json when the abort report arrives.
export function abortStartedRoutines(dir: string, session: string, endedAt: number): void {
  clearEntries(dir, entry => {
    if (entry.session_id !== session
        || !(Date.parse(entry.started_at ?? '') <= endedAt)) return false;
    if (entry.state !== 'started' && entry.state !== 'dispatched') return false;
    logRoutineEvent(entry.routine_id, 'failed-interrupted', dir, entry.delivery, 'aborted:-');
    return true;
  });
}

export function reconcileRoutines(dir: string, now: number): { entries: QueueRequest[]; pending: boolean } {
  const entries: QueueRequest[] = [];
  const held = deferred(dir, now);
  // The limit is read each time, so a new one also counts for a notice that already waits.
  const days = readSettledConfig(dir).routine_interrupt_notice_days;
  const window = (Number.isInteger(days) && days >= 1 ? days : 3) * 86400000;
  const stale = (entry: Unfinished) => isOldEntry(entry) || (!held && entry.state === 'unfinished' && !(entry.notice_since! + window > now));
  if (Object.values(readUnfinished(dir)).some(stale)) {
    withUnfinished(dir, store => {
      for (const [key, entry] of Object.entries(store)) {
        if (!stale(entry)) continue;
        if (isOldEntry(entry) || entry.notice_since !== undefined) delete store[key];
        else entry.notice_since = now;
      }
    });
  }
  const store = readUnfinished(dir);
  if (!held) {
    for (const [key, entry] of Object.entries(store)) {
      if (entry.state !== 'unfinished' || (entry.not_before ?? 0) > now || !noticeRecipient(dir, entry)) continue;
      entries.push({ source: 'recovery', purpose: 'routine-lost:' + key,
        commands: [{ command: '/hermitd:hermit-routines', arg: 'lost ' + key + ' ' + entry.cause }] });
    }
  }
  return { entries, pending: Object.keys(store).length > 0 };
}

export function recoveryReport(dir: string) {
  let since = 0;
  try { since = Date.parse(fs.readFileSync(path.join(dir, 'state/routine-recovery-since'), 'utf8').trim()); } catch {}
  return ledger(dir).filter(row => Date.parse(row.ts) >= since && row.event === 'failed-interrupted')
    .slice(-50).map(row => ({ routine_id: row.routine_id, ts: row.ts, event: row.event, detail: row.detail }));
}

export function pendingRecovery(dir: string) {
  return Object.values(readUnfinished(dir)).filter(entry => entry.state === 'unfinished')
    .map(entry => ({ routine_id: entry.routine_id, cause: entry.cause ?? '-', mark: entry.mark }));
}

// Only a delivery acknowledgement clears the notice. Reading it never spends it.
export function lostRoutine(dir: string, key: string) {
  const entry = readUnfinished(dir)[key];
  const recipient = pendingRecipient(dir, entry);
  if (!recipient) return { status: 'skipped', reason: 'nothing_lost' };
  return { status: 'lost', recipient, routine_id: entry.routine_id, cause: entry.cause ?? '-' };
}

export function clearLostRoutine(dir: string, key: string): void {
  clearEntries(dir, (entry, entryKey) => entryKey === key && entry.state === 'unfinished');
}
