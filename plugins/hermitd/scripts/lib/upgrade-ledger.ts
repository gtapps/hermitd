import fs from 'node:fs';
import path from 'node:path';
import { appendJsonlLine } from './append-jsonl';
import { readConfigOrNull } from './config-read';
import { extractSection } from './md-write';
import { cmpSemver } from './semver';
import { decodeDecision, mutateTask, readTasks, type Task } from './tasks';
import { listAttempts, readReceipt, upgradeRoot, withLock, type ReceiptEvent } from './upgrade-attempt';
import { changelogEntries, parseSteps, type UpgradeStep } from './upgrade-steps';

export const STEP_STATUSES = ['done', 'skipped', 'deferred', 'failed', 'reverted'] as const;
export type StepStatus = typeof STEP_STATUSES[number];
export interface LedgerRow {
  step_id: string;
  kind: UpgradeStep['kind'];
  status: StepStatus;
  verify?: string;
  hash: string;
  attempt_id: string;
  touched: string[];
  at: string;
  /** The plugin's version stamp when the row was written. */
  applied?: string;
}

export type PendingStep = UpgradeStep & { interrupted?: true; resume_task_id?: string; plugin_root: string };
export type StepSource = { plugin: string; from: string; to: string | null; root: string; changelog: string };

export const ledgerPath = (dir: string) => path.join(upgradeRoot(dir), 'ledger.jsonl');

/** Every row ever written, also those `readLedger` leaves out after going back to an older version. */
export function readRows(dir: string): LedgerRow[] {
  let text: string;
  try { text = fs.readFileSync(ledgerPath(dir), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return text.split('\n').filter(Boolean).map(line => {
    const row = JSON.parse(line) as LedgerRow;
    if (!row || typeof row.step_id !== 'string' || typeof row.hash !== 'string' || !STEP_STATUSES.includes(row.status)) {
      throw new Error('invalid_upgrade_ledger');
    }
    return row;
  });
}

/** The version stamps, or null when config.json cannot be read. */
const appliedVersions = (dir: string): Record<string, unknown> | null => readConfigOrNull(dir)?._hermit_versions ?? null;

const stampOf = (versions: Record<string, unknown>, plugin: string) =>
  typeof versions[plugin] === 'string' ? versions[plugin] : '0.0.0';

function stepTarget(stepId: string): { plugin: string; version: string } | null {
  const match = /^(.+)@([^@#]+)#/.exec(stepId);
  return match && { plugin: match[1], version: match[2] };
}

/**
 * The outcomes that hold for the versions this agent has now. Only going back to an older version lowers a stamp, and it
 * takes the effect of the newer steps with it. So a step above the stamp loses the rows from before its version was
 * reached. A question that is still open stays, because its step never ran. An upgrade that has not reached its version
 * yet keeps its rows, so it resumes where it stopped.
 */
export function readLedger(dir: string): LedgerRow[] {
  const ledger = readRows(dir);
  const versions = appliedVersions(dir);
  if (!versions) return ledger;
  const above = new Map<string, LedgerRow[]>();
  for (const row of ledger) {
    const target = stepTarget(row.step_id);
    if (!target || cmpSemver(stampOf(versions, target.plugin), target.version) >= 0) continue;
    above.set(row.step_id, [...above.get(row.step_id) ?? [], row]);
  }
  if (!above.size) return ledger;

  const receipts = new Map(listAttempts(dir).map(({ attempt_id }) => [attempt_id, readReceipt(dir, attempt_id)]));
  const finalized = [...receipts.values()].flat().filter(event => event.event === 'finalized');
  let tasks: Task[] | undefined;
  const dropped = new Set<LedgerRow>();
  for (const [stepId, rows] of above) {
    const { plugin, version } = stepTarget(stepId)!;
    const reached = (stamp: unknown) => typeof stamp === 'string' && cmpSemver(stamp, version) >= 0;
    // With its receipt gone nothing shows that the row is current, and repeating a step is safer than losing it.
    const last = rows.findLastIndex(row => reached(row.applied) || !receipts.get(row.attempt_id)?.length ||
      finalized.some(({ ts, core, siblings_confirmed }) => ts >= row.at && reached(plugin === 'hermitd'
        ? (core as { confirmed?: unknown } | undefined)?.confirmed
        : (siblings_confirmed as Record<string, unknown> | undefined)?.[plugin])));
    if (last < 0) continue;
    if (last === rows.length - 1 && rows[last].status === 'deferred') {
      const question = stepDeferral(dir, rows)?.task_id;
      tasks ??= readTasks(dir);
      if (question && tasks.some(task => task.id === question && task.status === 'open')) continue;
    }
    for (const row of rows.slice(0, last + 1)) dropped.add(row);
  }
  return ledger.filter(row => !dropped.has(row));
}

export function latestLedgerRows(dir: string): Map<string, LedgerRow> {
  return new Map(readLedger(dir).map(row => [row.step_id, row]));
}

export function recordLedgerRow(dir: string, row: LedgerRow): void {
  withLock(dir, 'ledger', () => {
    const plugin = stepTarget(row.step_id)?.plugin;
    const versions = plugin && appliedVersions(dir);
    const error = appendJsonlLine(ledgerPath(dir), JSON.stringify(versions ? { ...row, applied: stampOf(versions, plugin) } : row));
    if (error) throw new Error(error);
  }, { attemptId: row.attempt_id });
}

export function recordedAnswer(task: Task, generation: number, since?: string, resolvedAt?: string): string | null {
  if (task.waiting_on || !task.decision || decodeDecision(task.decision).generation !== generation) return null;
  const lines = extractSection(task.body, 'Decisions')?.split('\n') ?? [];
  // Closure needs one unambiguous answer already present at resolution.
  // Ordinary resume still reads the latest decision as before.
  if (resolvedAt) {
    const entries = lines.filter(line => line.trim());
    // Each renewed failure keeps the preceding Retry answers on this task.
    const expected = task.dedupe_key?.endsWith(':failure') ? generation : 1;
    if (entries.length !== expected) return null;
  }
  for (const line of lines.reverse()) {
    const match = /^- (\S+) \S+: (.+)$/.exec(line);
    if (match && resolvedAt && !(Date.parse(match[1]) <= Date.parse(resolvedAt))) return null;
    if (match && (!since || Date.parse(match[1]) >= Date.parse(since))) return match[2];
  }
  return null;
}

// A receipt follows its ledger write. Pair repeated outcomes in append order,
// declining incomplete histories (including rollback rows without a receipt).
export function stepReceipt(rows: LedgerRow[], row: LedgerRow, events: ReceiptEvent[]) {
  const peers = rows.filter(r => r.attempt_id === row.attempt_id && r.hash === row.hash && r.status === row.status);
  const receipts = events.filter(e => e.event === 'step' && e.hash === row.hash && e.status === row.status);
  const receipt = receipts[peers.indexOf(row)];
  return peers.length === receipts.length && receipt?.ts >= row.at ? receipt : undefined;
}

// Events and ledger rows are scoped to one instruction. Only a follow-up
// to this specific deferral can supply a missing task id.
export function rowDecision(rows: LedgerRow[], row: LedgerRow, events: ReceiptEvent[]) {
  const step = stepReceipt(rows, row, events);
  if (!step) return;
  const index = events.indexOf(step);
  const initial = events[index - 1];
  if (initial?.event !== 'deferred' || !(initial.ts <= row.at)) return;
  if (row.status === 'failed') return initial.decision_kind === 'scope' ? initial : undefined;
  if (row.status !== 'deferred' || initial.decision_kind !== undefined) return;

  const candidates = [initial];
  const next = rows[rows.indexOf(row) + 1];
  for (let i = index + 1; i < events.length; i++) {
    const event = events[i];
    if (event.event === 'step' || event.event === 'step_started' || (next && event.ts > next.at)) break;
    if (event.event !== 'deferred' || event.decision_kind !== undefined) continue;
    if (events[i + 1]?.event === 'step' && events[i + 1].status === 'deferred') break;
    candidates.push(event);
  }
  const linked = candidates.filter(e => typeof e.task_id === 'string');
  if (new Set(linked.map(e => JSON.stringify([e.task_id, e.generation]))).size !== 1 ||
      linked.some(e => e.options && JSON.stringify(e.options) !== JSON.stringify(initial.options))) return;
  const link: ReceiptEvent = { ...initial, ...linked[0], options: initial.options };
  return link;
}

// Did another attempt ask after this failure? Two receipts have no shared order within one millisecond, so a tie
// counts only for the step's first failure: a question about a failure cannot come before the first one.
export function askedAfter(question: ReceiptEvent, step: ReceiptEvent, rows: LedgerRow[], row: LedgerRow): boolean {
  return question.ts > step.ts || (question.ts === step.ts && rows.find(r => r.status === 'failed') === row);
}

export function stepDeferral(dir: string, rows: LedgerRow[]): ReceiptEvent | undefined {
  const row = rows.at(-1);
  if (!row) return;
  const events = readReceipt(dir, row.attempt_id).filter(e => e.step_id === row.step_id);
  const decision = rowDecision(rows, row, events);
  if (decision || row.status !== 'failed') return decision;

  // A finalizer can issue Retry/Skip in a different attempt, but only
  // after this failure. Never fall back to an earlier question.
  const step = stepReceipt(rows, row, events);
  if (!step) return;
  const failures = listAttempts(dir).flatMap(({ attempt_id }) => {
    const same = attempt_id === row.attempt_id;
    const candidates = same ? events.slice(events.indexOf(step) + 1) : readReceipt(dir, attempt_id);
    return candidates.filter(e => e.step_id === row.step_id && e.event === 'deferred' &&
      e.decision_kind === 'failure' && (same || askedAfter(e, step, rows, row)));
  });
  // A question closed without an answer is asked again, and only the latest one counts.
  return failures.sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
}

function interruptedSteps(receipts: ReceiptEvent[][], latest: Map<string, LedgerRow>): Set<string> {
  const interrupted = new Set<string>();
  for (const events of receipts) {
    const started = new Map<string, ReceiptEvent>();
    for (const event of events) {
      if (typeof event.step_id !== 'string') continue;
      if (event.event === 'step_started') started.set(event.step_id, event);
      else if (event.event === 'step') started.delete(event.step_id);
    }
    for (const [id, intent] of started) {
      const row = latest.get(id);
      if (!row || row.at < intent.ts) interrupted.add(id);
    }
  }
  return interrupted;
}

export function isInterrupted(dir: string, stepId: string): boolean {
  return interruptedSteps(listAttempts(dir).map(attempt => readReceipt(dir, attempt.attempt_id)),
    new Map(readRows(dir).map(row => [row.step_id, row]))).has(stepId);
}

export function planLedger(dir: string, sources: StepSource[]) {
  const ledger = readLedger(dir);
  const latest = new Map(ledger.map(row => [row.step_id, row]));
  const receipts = listAttempts(dir).map(attempt => readReceipt(dir, attempt.attempt_id));
  // An old start that a later row settled is not an interruption, even when going back dropped that row.
  const interrupted = interruptedSteps(receipts, new Map(readRows(dir).map(row => [row.step_id, row])));
  const resumed = new Map<string, string>();
  const deferred = [...latest.values()].filter(row => row.status === 'deferred');
  if (deferred.length) {
    const tasks = new Map(readTasks(dir).map(task => [task.id, task]));
    for (const row of deferred) {
      const events = receipts.find(group => group[0]?.attempt_id === row.attempt_id) ?? [];
      const event = rowDecision(ledger.filter(r => r.step_id === row.step_id), row,
        events.filter(e => e.step_id === row.step_id));
      if (!event || typeof event.task_id !== 'string') continue;
      const task = tasks.get(event.task_id);
      const generation = typeof event.generation === 'number' ? event.generation : 1;
      if (task && recordedAnswer(task, generation, event.ts) !== null) resumed.set(row.step_id, task.id);
    }
  }

  const steps: PendingStep[] = [];
  const hashDrift: UpgradeStep[] = [];
  const carryForward = [...interrupted, ...resumed.keys()];
  for (const source of sources) {
    const entries = changelogEntries(source.changelog).filter(({ version }) => version !== 'Unreleased' &&
      (source.to === null || cmpSemver(version, source.to) <= 0));
    entries.sort((a, b) => cmpSemver(a.version, b.version));
    for (const entry of entries) {
      const inSlice = cmpSemver(source.from, entry.version) < 0;
      const prefix = `${source.plugin}@${entry.version}#`;
      if (!inSlice && !carryForward.some(id => id.startsWith(prefix))) continue;
      for (const step of parseSteps(source.plugin, entry.version, entry.text)) {
        const wasInterrupted = interrupted.has(step.id);
        const resume = resumed.get(step.id);
        if (!inSlice && !wasInterrupted && !resume) continue;
        const row = latest.get(step.id);
        if (row?.status === 'done' && row.hash !== step.hash) hashDrift.push(step);
        if (row && row.status !== 'failed' && !resume) continue;
        steps.push({
          ...step, plugin_root: source.root,
          ...(wasInterrupted ? { interrupted: true } : {}),
          ...(resume ? { resume_task_id: resume } : {}),
        });
      }
    }
  }
  return { steps, hashDrift };
}

export function openStepDecision(dir: string, id: string, stepId: string, kind: 'failure', question: string, options: string[]): string {
  const result = mutateTask(dir, 'open', undefined, {
    title: question, done: 'Answer recorded and upgrade instruction resolved', requester: 'agent',
    'waiting-on': 'admin', 'dedupe-key': `upgrade:${id}:${stepId}:${kind}`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options,
      resume: 'hermit-evolve/deferred-step.md#resume' }),
  }, '') as { id: string };
  return result.id;
}
