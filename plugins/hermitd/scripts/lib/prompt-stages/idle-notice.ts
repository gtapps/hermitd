import fs from 'node:fs';
import path from 'node:path';
import { acquireLockWithWait, releaseLock } from '../lockfile';
import { writeFileAtomic } from '../md-write';
import { readTasks, type Task } from '../tasks';
import type { StageContext, StageResult } from './types';

// Claude Code's own wording for a notify_when_idle notice about a finished turn. A
// reworded notice stops matching and reaches the agent as before, so this fails open.
const NOTICE = /^\[Cross-session idle notice\] "([^"\r\n]+)", which you asked to be notified about, is idle now/;

// A record is settled when its newest report is new for this watch and the agent
// already claimed it through `task receipt`.
function settled(record: Task | undefined, prior: unknown): boolean {
  return !!record && record.report_id !== null && record.report_id !== prior && record.receipt_report_id === record.report_id;
}

// A watch the agent still has to act on (no report yet, a poll to stop, a queued
// switch, an unclaimed report) keeps its notice. Every entry for the name must be
// settled, because the notice names a session, and session names can repeat.
function absorbable(entries: any[], records: Task[]): boolean {
  const byId = new Map(records.map(record => [record.id, record]));
  return entries.every(entry => !entry.poll_task_id && !entry.switch && Array.isArray(entry.records) && entry.records.length > 0
    && entry.records.every((pair: any) => settled(byId.get(pair?.record), pair?.prior_report)));
}

/** Consumes an idle notice for a helper whose reports were all relayed, so it costs no model turn. */
export function run(ctx: StageContext): StageResult | void {
  const name = NOTICE.exec(ctx.prompt)?.[1];
  if (!name) return;
  const file = path.join(ctx.dir, 'state', 'monitors.runtime.json');
  const lock = file + '.lock';
  if (!acquireLockWithWait(lock, 2000)) return;
  try {
    const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(registry?.monitors)) return;
    const matches = (entry: any) => entry?.class === 'peer-idle' && entry.target === name;
    const entries = registry.monitors.filter(matches);
    if (!entries.length || !absorbable(entries, readTasks(ctx.dir))) return;
    registry.monitors = registry.monitors.filter((entry: any) => !matches(entry));
    writeFileAtomic(file, JSON.stringify(registry) + '\n');
  } catch {
    return;
  } finally {
    releaseLock(lock);
  }
  return { block: `Helper ${name} went idle after its report was relayed; watch cleared` };
}
