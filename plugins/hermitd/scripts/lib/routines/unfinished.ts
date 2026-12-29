// Resident-owned occurrences; the ledger and chat log remain the history.
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../cli';
import { acquireLockWithWait, releaseLock } from '../lockfile';
import { writeFileAtomic } from '../md-write';
import { markRecoveryPending } from '../recovery-marker';

export type Unfinished = {
  routine_id: string;
  skill: string;
  mark: string;
  delivery: string;
  dispatched_at?: string;
  started_at?: string;
  session_id?: string;
  state: 'dispatched' | 'started' | 'awaiting' | 'interrupted' | 'lost';
  cause?: 'unclean' | 'planned' | 'api' | 'update';
  retry_started_at?: string;
  chat?: string | null;
  ambiguous?: boolean;
  attempts: number;
  retry?: boolean;
  not_before?: string;
  refunds?: { count: number; at: string };
  lost_at?: string;
  notified?: boolean;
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

export function markDispatched(dir: string, entry: Omit<Unfinished, 'state' | 'attempts'>): void {
  withUnfinished(dir, store => {
    const key = `${entry.routine_id}@${entry.mark}`;
    store[key] ??= { ...entry, state: 'dispatched', attempts: 0 };
  });
}

export function markStarted(dir: string, entry: Omit<Unfinished, 'state' | 'attempts'>): void {
  withUnfinished(dir, store => {
    const key = `${entry.routine_id}@${entry.mark}`;
    // Emits queued behind a busy turn all start under the latest mark; the older ones never will.
    for (const [other, prior] of Object.entries(store)) {
      if (prior.routine_id === entry.routine_id && prior.state === 'dispatched'
          && Date.parse(prior.mark) < Date.parse(entry.mark)) delete store[other];
    }
    store[key] = { dispatched_at: store[key]?.dispatched_at, ...entry, state: 'started', attempts: 0 };
  });
}

export function clearEntries(dir: string, matches: (entry: Unfinished, key: string) => boolean): void {
  withUnfinished(dir, store => {
    for (const [key, entry] of Object.entries(store)) if (matches(entry, key)) delete store[key];
  });
}

// The update has stopped the resident. A completed run has already cleared its entry.
// Boot only stamps open entries, so it leaves this interruption and its retry budget intact.
export function stampUpdateInterruption(stateDir: string): void {
  const session = readJson(path.join(stateDir, 'runtime.json'))?.cc_session_id;
  if (session) stampInterrupted(path.dirname(stateDir), 'update', session);
}

const delegated = new Set(['subagent', 'workflow', 'teammate', 'cloud session', 'MCP task']);
export function delegatedRunning(tasks: any[]): boolean {
  return tasks.some(task => task.status === 'running' && delegated.has(task.type));
}

export function stampInterrupted(dir: string, cause: Unfinished['cause'], sessionId?: string, workerRunning = false): void {
  if ((cause === 'update' || cause === 'api') && !sessionId) return;
  withUnfinished(dir, store => {
    for (const entry of Object.values(store)) {
      if (sessionId === undefined && entry.state === 'lost' && !entry.notified) delete entry.lost_at;
      if (!['dispatched', 'started', 'awaiting'].includes(entry.state)) continue;
      if (sessionId !== undefined && (entry.state === 'dispatched' ? cause !== 'update' : entry.session_id !== sessionId)) continue;
      if (workerRunning && cause === 'api') { entry.state = 'awaiting'; continue; }
      entry.state = 'interrupted';
      entry.cause = cause;
    }
  });
}
