// Heartbeat line quarantine. A HEARTBEAT.md line that matches an injection
// pattern is moved out of the checklist into state/heartbeat-quarantine.json so
// the rest of the checklist keeps running. The stored text never re-enters model
// context: nothing reads this file except this module.
//
// The operator restores a line by answering yes to the admin consent decision the
// heartbeat skill opens through `heartbeat.ts ask restore` (dedupe key `heartbeat-quarantine:<hash>`). The next tick
// finds that approval, appends the line back, exempts its exact text from the scan
// and closes the record. A declined decision leaves the line quarantined, and the
// same text written again is removed without a second notice. A removed line with
// no question yet is reported again on every tick until the question exists, so a
// turn lost before it opens the question cannot leave the line gone unannounced.

import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../hash';
import { scanLine, type InjectionClass } from '../injection-scan';
import { dropTagChars } from '../sanitize';
import { acquireLockWithWait, releaseLock } from '../lockfile';
import { writeFileAtomic } from '../md-write';
import { checklistLock, writeChecklist } from '../heartbeat-items';
import { decodeDecision, mutateTask, readTasks } from '../tasks';

export const QUARANTINE_KEY = 'heartbeat-quarantine:';

type Entry = { text: string; cls: InjectionClass; removed_at: string; state: 'quarantined' | 'restored' | 'declined' };
type Store = { lines: Record<string, Entry> };
type Flagged = { index: number; text: string; cls: InjectionClass };

export type QuarantineChange = { removed: { hash: string; cls: InjectionClass }[]; restored: number };

const storePath = (dir: string) => path.join(dir, 'state', 'heartbeat-quarantine.json');
const lineHash = (text: string) => sha256(text).slice(0, 16);

function readStore(dir: string): Store {
  try {
    const value = JSON.parse(fs.readFileSync(storePath(dir), 'utf8'));
    if (value && typeof value.lines === 'object' && value.lines !== null) return value;
  } catch { /* missing or unreadable: start empty */ }
  return { lines: {} };
}

const exemptHashes = (store: Store) =>
  new Set(Object.entries(store.lines).filter(([, entry]) => entry.state === 'restored').map(([hash]) => hash));

/**
 * Flagged lines, without their line endings, that the operator has not restored.
 * The store is read only once a line is flagged, so a clean checklist costs no I/O.
 */
function flaggedLines(lines: string[], exempt: () => Set<string>): Flagged[] {
  const out: Flagged[] = [];
  lines.forEach((line, index) => {
    const text = line.replace(/\r?\n$/, '');
    const cls = scanLine(text);
    if (cls && !exempt().has(lineHash(text))) out.push({ index, text, cls });
  });
  return out;
}

const splitLines = (content: string): string[] => content.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function lazyExempt(dir: string): () => Set<string> {
  let exempt: Set<string> | undefined;
  return () => (exempt ??= exemptHashes(readStore(dir)));
}

/** The first flagged line for the precheck verdict, or null. */
export function firstFlaggedLine(dir: string, content: string): { cls: InjectionClass; line: number } | null {
  const [hit] = flaggedLines(splitLines(content), lazyExempt(dir));
  return hit ? { cls: hit.cls, line: hit.index + 1 } : null;
}

/**
 * Restores approved lines, then removes every flagged line that is not exempt.
 * `removed` lists lines seen for the first time and removed lines no question asks
 * about yet, so each is announced until its question exists.
 * Null means the checklist lock was busy or a write failed; nothing is lost.
 */
export function applyQuarantine(dir: string, now: string): QuarantineChange | null {
  const file = path.join(dir, 'HEARTBEAT.md');
  let content: string;
  try { content = fs.readFileSync(file, 'utf8'); } catch { return { removed: [], restored: 0 }; }
  // Lock-free early exit for the common tick: nothing flagged and nothing awaiting restore.
  if (flaggedLines(splitLines(content), lazyExempt(dir)).length === 0
    && !Object.values(readStore(dir).lines).some(entry => entry.state === 'quarantined')) return { removed: [], restored: 0 };

  const lock = checklistLock(dir);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) return null;
  const closeIds: string[] = [];
  let change: QuarantineChange;
  try {
    content = fs.readFileSync(file, 'utf8');
    const store = readStore(dir);

    const restoredTexts: string[] = [];
    const pending = Object.entries(store.lines).filter(([, entry]) => entry.state === 'quarantined');
    // An unreadable task store only delays restores; it must not block removing a new line.
    let tasks: ReturnType<typeof readTasks> = [];
    let tasksRead = false;
    if (pending.length > 0) { try { tasks = readTasks(dir); tasksRead = true; } catch { /* no restores this tick */ } }
    let declined = false;
    const unasked: QuarantineChange['removed'] = [];
    for (const [hash, entry] of pending) {
      const asked = tasks.filter(t => t.dedupe_key === QUARANTINE_KEY + hash);
      // Only a readable store can show that no question exists; else wait, never repeat.
      if (asked.length === 0) { if (tasksRead) unasked.push({ hash, cls: entry.cls }); continue; }
      // A question closed without restoring can never approve it, so stop polling for one.
      if (asked.length > 0 && asked.every(t => t.status !== 'open')) { entry.state = 'declined'; declined = true; continue; }
      const task = asked.find(t => t.status === 'open' && t.approved_by !== null);
      if (!task?.decision) continue;
      const decision = decodeDecision(task.decision);
      if (decision.purpose !== 'consent' || decision.authority !== 'admin') continue;
      entry.state = 'restored';
      restoredTexts.push(entry.text);
      closeIds.push(task.id);
    }

    const lines = splitLines(content);
    const exempt = exemptHashes(store);
    const flagged = flaggedLines(lines, () => exempt);
    const removed: QuarantineChange['removed'] = [...unasked];
    for (const { text, cls } of flagged) {
      // Hidden tag characters are dropped from the kept copy, so a restore brings back
      // only text the operator could see.
      const stored = dropTagChars(text);
      const hash = lineHash(stored);
      if (store.lines[hash]) continue;
      store.lines[hash] = { text: stored, cls, removed_at: now, state: 'quarantined' };
      removed.push({ hash, cls });
    }
    if (flagged.length === 0 && restoredTexts.length === 0) {
      if (declined) writeFileAtomic(storePath(dir), JSON.stringify(store, null, 2) + '\n', 0o600);
      return { removed, restored: 0 };
    }

    const drop = new Set(flagged.map(f => f.index));
    let next = lines.filter((_, index) => !drop.has(index)).join('');
    if (restoredTexts.length > 0) {
      const newline = content.includes('\r\n') ? '\r\n' : '\n';
      if (next && !next.endsWith('\n')) next += newline;
      next += restoredTexts.map(text => text + newline).join('');
    }
    // The store first: a crash between the writes keeps a removed line recoverable.
    writeFileAtomic(storePath(dir), JSON.stringify(store, null, 2) + '\n', 0o600);
    writeChecklist(dir, next);
    change = { removed, restored: restoredTexts.length };
  } catch {
    return null;
  } finally {
    releaseLock(lock);
  }
  // Outside the checklist lock: closing takes the task lock. A failed close leaves an
  // approved record whose line is already back, so the next tick does not restore twice.
  for (const id of closeIds) {
    try { mutateTask(dir, 'close', id, { by: 'confirmed', 'reason-stdin': true, actor: 'hermit' }, 'Heartbeat check restored'); } catch { /* the record stays open */ }
  }
  return change;
}
