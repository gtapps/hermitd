import fs from 'node:fs';
import path from 'node:path';
import { hermitDir } from './lib/cc-compat';
import { runEvidence } from './lib/evidence-runner';
import { scanForInjection } from './lib/injection-scan';
import { writeFileAtomic } from './lib/md-write';
import { clip } from './lib/sanitize';
import { resolveHermitNowMs } from './lib/time';
import { mutateTask, readTasks, reportTaskError, TASK_ID } from './lib/tasks';

type Snapshot = { check: string | null; result_rev: number; status: string; dedupe_key: string | null; title: string; conversation: string | null };

// A check that fails on this many separate days is a wall worth saying out loud, once per episode.
const FAILING_DAYS = 3;
type Failure = { check: string; days: string[]; notified: boolean };

/** Counts failing days per record and check; returns the one-time notice data when the episode reaches FAILING_DAYS. */
function trackFailure(dir: string, id: string, snapshot: Snapshot, result: { exit: number; output: string }, open: boolean) {
  const file = path.join(dir, 'state', 'check-failures.json');
  let failures: Record<string, Failure> = {};
  try { failures = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  const openIds = new Set(readTasks(dir).filter(record => record.status === 'open').map(record => record.id));
  for (const key of Object.keys(failures)) if (!openIds.has(key)) delete failures[key];
  let notice: Record<string, unknown> | undefined;
  if (result.exit === 0 || !open) delete failures[id];
  else {
    // A replaced check starts a new episode.
    const entry = failures[id]?.check === snapshot.check ? failures[id] : { check: snapshot.check!, days: [], notified: false };
    const today = new Date(resolveHermitNowMs()).toISOString().slice(0, 10);
    if (!entry.days.includes(today)) entry.days.push(today);
    if (entry.days.length >= FAILING_DAYS && !entry.notified) {
      entry.notified = true;
      notice = { title: snapshot.title, conversation: snapshot.conversation, since: entry.days[0], days: entry.days.length, exit: result.exit,
        reason: clip(result.output.split(/\r?\n/).find(line => line.trim())?.trim() ?? '', 200) };
    }
    entry.days = entry.days.slice(-FAILING_DAYS);
    failures[id] = entry;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(failures, null, 2) + '\n');
  return notice;
}

async function runCheck(dir: string, id: string): Promise<{ digest: Record<string, unknown>; snapshot: Snapshot }> {
  const snapshot = mutateTask(dir, 'check-snapshot', id, {}, '') as Snapshot;
  if (snapshot.status !== 'open' || !snapshot.check) throw new Error('no_open_check');
  const hit = scanForInjection(snapshot.check);
  const result = hit
    ? { exit: 1, output: `injection-suspect:${hit.cls}` }
    : await runEvidence(snapshot.check, path.dirname(dir), 30);
  // Recorded in-process, never through task.ts: task.ts is pre-approved, so a CLI verb would let
  // a turn close a task by check without running it. Each mutateTask call holds the lock briefly.
  const digest = mutateTask(dir, 'check-result', id, {
    'result-rev': String(snapshot.result_rev), exit: String(result.exit), 'output-stdin': true,
  }, result.output) as Record<string, unknown>;
  const failing = trackFailure(dir, id, snapshot, result, digest.closed_by == null);
  return { digest: failing ? { ...digest, failing } : digest, snapshot };
}

async function main(): Promise<void> {
  const [id, ...extra] = process.argv.slice(2);
  if (!id || !TASK_ID.test(id) || extra.length) throw new Error('invalid_id');
  const dir = hermitDir();
  const { digest, snapshot } = await runCheck(dir, id);
  // A helper record closing by check proves its source task's work done, so the source's own
  // check runs now and one announcement covers both, instead of a second one at the daily run.
  const sourceId = digest.closed_by === 'check' && snapshot.dedupe_key?.startsWith('helper:') ? snapshot.dedupe_key.slice('helper:'.length) : null;
  if (!sourceId || !TASK_ID.test(sourceId)) { console.log(JSON.stringify(digest)); return; }
  let source: Record<string, unknown> | null;
  try { source = (await runCheck(dir, sourceId)).digest; }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    source = reason === 'no_open_check' || reason === 'not_found' ? null : { id: sourceId, error: reason };
  }
  console.log(JSON.stringify(source ? { ...digest, source } : digest));
}
main().catch(reportTaskError);
