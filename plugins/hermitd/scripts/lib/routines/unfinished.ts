// Resident-owned occurrences; the ledger and chat log remain the history.
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../cli';
import { acquireLockWithWait, releaseLock } from '../lockfile';
import { writeFileAtomic } from '../md-write';
import { markRecoveryPending } from '../recovery-marker';
import { logRoutineEvent } from './event';

export type Unfinished = {
  routine_id: string;
  skill: string;
  mark: string;
  delivery: string;
  started_at?: string;
  session_id?: string;
  state: 'dispatched' | 'started' | 'awaiting' | 'unfinished';
  cause?: 'unclean' | 'planned' | 'api' | 'update';
  not_before?: number;
  notice_since?: number;
  chat?: string | null;
};
export type UnfinishedStore = Record<string, Unfinished>;
const storePath = (dir: string) => path.join(dir, 'state', 'routine-unfinished.json');

export function readUnfinished(dir: string): UnfinishedStore {
  try {
    const value = readJson(storePath(dir));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function withUnfinished<T>(dir: string, body: (store: UnfinishedStore) => T): T | undefined {
  const file = storePath(dir);
  const lock = `${file}.lock`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!acquireLockWithWait(lock, 5000)) return;
    try {
      const store = readUnfinished(dir);
      const before = JSON.stringify(store);
      const result = body(store);
      if (JSON.stringify(store) === before) return result;
      if (Object.keys(store).length) {
        writeFileAtomic(file, JSON.stringify(store) + '\n', undefined, { temporary: `${file}.${crypto.randomUUID()}.tmp` });
        markRecoveryPending(dir);
      } else { try { fs.unlinkSync(file); } catch {} }
      return result;
    } finally { releaseLock(lock); }
  } catch { return; }
}

export function markDispatched(dir: string, entry: Omit<Unfinished, 'state'>): void {
  withUnfinished(dir, store => {
    const key = `${entry.routine_id}@${entry.mark}`;
    store[key] ??= { ...entry, state: 'dispatched' };
  });
}

export function markStarted(dir: string, entry: Omit<Unfinished, 'state'>): void {
  withUnfinished(dir, store => {
    const key = `${entry.routine_id}@${entry.mark}`;
    // Emits queued behind a busy turn all start under the latest mark; the older ones never will.
    for (const [other, prior] of Object.entries(store)) {
      if (prior.routine_id === entry.routine_id && prior.state === 'dispatched'
          && Date.parse(prior.mark) < Date.parse(entry.mark)) delete store[other];
    }
    // A manual run can reuse the latest schedule mark while its notice is pending.
    const mark = store[key]?.state === 'unfinished' ? entry.started_at! : entry.mark;
    store[entry.routine_id + '@' + mark] = { ...entry, mark, state: 'started' };
  });
}

export function clearEntries(dir: string, matches: (entry: Unfinished, key: string) => boolean): void {
  withUnfinished(dir, store => {
    for (const [key, entry] of Object.entries(store)) if (matches(entry, key)) delete store[key];
  });
}

// The update has stopped the resident. A completed run has already cleared its entry.
export function stampUpdateInterruption(stateDir: string): void {
  stampInterrupted(path.dirname(stateDir), 'update');
}

/** An entry 1.5.0 had already closed or meant to retry. It is dropped, never reported as a new interruption. */
export const isOldEntry = (entry: Unfinished): boolean => !['dispatched', 'started', 'awaiting', 'unfinished'].includes(entry.state);

const delegated = new Set(['subagent', 'workflow', 'teammate', 'cloud session', 'MCP task']);
export function delegatedRunning(tasks: any[]): boolean {
  return tasks.some(task => task.status === 'running' && delegated.has(task.type));
}

export function stampInterrupted(dir: string, cause: Unfinished['cause'], sessionId?: string, workerRunning?: boolean): void {
  if (cause === 'api' && !sessionId) return;
  withUnfinished(dir, store => {
    const queued = new Set<string>();
    for (const [key, entry] of Object.entries(store).sort(([, a], [, b]) => Date.parse(b.mark) - Date.parse(a.mark))) {
      if (isOldEntry(entry)) { delete store[key]; continue; }
      if (entry.state === 'unfinished') continue;
      // A stopped resident owns all open work, including workers that survived /clear.
      if (cause === 'api') {
        if (entry.state === 'awaiting' ? workerRunning !== false : entry.session_id !== sessionId) continue;
      }
      // As in markStarted, only the newest queued mark would have run.
      if (entry.state === 'dispatched') {
        if (queued.has(entry.routine_id)) { delete store[key]; continue; }
        queued.add(entry.routine_id);
      }
      entry.state = 'unfinished';
      entry.cause = cause;
      logRoutineEvent(entry.routine_id, 'failed-interrupted', dir, entry.delivery, 'lost:' + cause);
    }
  });
}
