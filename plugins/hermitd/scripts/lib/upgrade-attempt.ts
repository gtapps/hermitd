import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isContainer } from './container';
import { acquireLock, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { readBootId } from './routines/registry';
import { readTasks } from './tasks';
import { readLedger } from './upgrade-ledger';

export const EVENTS = [
  'attempt_started', 'stage', 'plan', 'no_work', 'blocked', 'cancelled', 'failed', 'apply',
  'render', 'note', 'deferred', 'finding', 'step', 'step_started',
  'finalize_started', 'finalized', 'deploy_pending', 'handback_denied', 'report_started', 'relayed', 'reported',
  'resume_queued', 'restart_requested', 'restart_dropped', 'health', 'restored',
] as const;
export const STAGES = [
  'confirmed', 'awaiting_approval', 'approved', 'pins_moved', 'pass_done', 'restarting',
  'restarted', 'evolve_started', 'finalized', 'second_restart', 'healthy',
] as const;
export const STATES = [
  'awaiting_confirmation', 'awaiting_approval', 'updating', 'restarting', 'migrating',
  'finalized', 'healthy', 'unhealthy', 'blocked', 'failed', 'cancelled', 'restored',
] as const;
export const BLOCKED_REASONS = [
  'claude_code_below_floor', 'bun_below_floor', 'loaded_core_unpinned',
  'loaded_core_older_than_applied', 'plan_error', 'finalize_failed',
  'steps_open', 'steps_failed', 'approval_required', 'host_behind',
] as const;
export const LOCK_STALE_MS = 120_000;
export const CLAIM_STALE_MS = 30 * 60_000;
export const ATTEMPT_ID = /^U-\d{8}T\d{6}Z-[a-f0-9]{4}$/;
const LOCK_FILE = 'upgrade.lock';

type EventName = typeof EVENTS[number];
export type AttemptState = typeof STATES[number];
export type RunnerEnd = 'finalized' | 'blocked' | 'no_work' | 'partial' | 'none';
export type Actor = { kind: 'operator:terminal' | 'agent:self' | 'agent:helper' | 'fleet' | 'cli'; id: string | null };
export type Target = { plugin: string; from: string; to: string };
export type StepClaim = { step_id: string; actor: string; claimed_at: string; refreshed_at: string };

export interface Attempt {
  attempt_id: string;
  requested_by: Actor;
  source: 'update' | 'evolve';
  targets: Target[];
  state: AttemptState;
  stage: string;
  stages: Record<string, string>;
  created_at: string;
  updated_at: string;
  installed: Record<string, string>;
  runner_end: RunnerEnd | null;
  claim: StepClaim | null;
  runner_agent_id: string | null;
  restart_requested_boot_id: string | null;
  deploy_pending: boolean;
}

export interface ReceiptEvent {
  ts: string;
  attempt_id: string;
  actor: string;
  event: EventName;
  [field: string]: unknown;
}

interface Lease {
  attempt_id: string;
  actor: string;
  verb: string;
  pid: number;
  where: 'host' | 'container';
  acquired_at: string;
  refreshed_at: string;
}

interface LockOptions {
  refreshMs?: number;
  attemptId?: string;
  actor?: string;
}

interface MintOptions {
  requested_by?: Actor;
  source: Attempt['source'];
  targets?: Target[];
  id?: string;
}

const activeLocks = new AsyncLocalStorage<{ root: string; attemptId: string; active: boolean }>();
const stamps = () => new Date().toISOString();
const terminalStates = new Set<AttemptState>(['finalized', 'healthy', 'unhealthy', 'blocked', 'failed', 'cancelled', 'restored']);

export function actorName(actor: Actor): string {
  return actor.id === null ? actor.kind : `${actor.kind}:${actor.id}`;
}

export function parseActor(value = 'cli'): Actor | null {
  for (const kind of ['operator:terminal', 'agent:self', 'agent:helper', 'fleet', 'cli'] as const) {
    if (value === kind) return { kind, id: null };
    if (value.startsWith(kind + ':') && value.length > kind.length + 1) {
      return { kind, id: value.slice(kind.length + 1) };
    }
  }
  return null;
}

export const upgradeRoot = (dir: string): string => path.resolve(dir, 'state', 'upgrade');

export function attemptDir(dir: string, id: string): string {
  if (!ATTEMPT_ID.test(id)) throw new Error('invalid_attempt_id');
  return path.join(upgradeRoot(dir), 'attempts', id);
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function writeJson(file: string, value: unknown): void {
  writeFileAtomic(file, JSON.stringify(value) + '\n', 0o600);
}

function ensureRoot(dir: string): string {
  const root = upgradeRoot(dir);
  // Refuse a symlinked state folder; symlinked ancestors (macOS /var, a linked home) are fine.
  if (fs.lstatSync(path.resolve(dir)).isSymbolicLink()) throw new Error('unsafe_upgrade_root');
  for (const folder of [path.dirname(root), root, path.join(root, 'attempts')]) {
    const info = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!info) {
      try { fs.mkdirSync(folder, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('unsafe_upgrade_root');
  }
  return root;
}

export function join(dir: string, id: string): Attempt | null {
  if (!ATTEMPT_ID.test(id)) return null;
  const attempt = readJson<Attempt>(path.join(attemptDir(dir, id), 'attempt.json'));
  return attempt?.attempt_id === id ? attempt : null;
}

function readCurrentId(dir: string): string | undefined {
  return readJson<{ attempt_id: string }>(path.join(upgradeRoot(dir), 'current.json'))?.attempt_id;
}

export function current(dir: string): Attempt | null {
  const id = readCurrentId(dir);
  return id ? join(dir, id) : null;
}

function ownsLease(content: string, lease: Lease): boolean {
  try {
    const actual = JSON.parse(content) as Lease;
    return actual.acquired_at === lease.acquired_at && actual.attempt_id === lease.attempt_id &&
      actual.verb === lease.verb && actual.pid === lease.pid && actual.where === lease.where;
  } catch { return false; }
}

function age(stamp: string | undefined, now: number): number {
  return now - Date.parse(stamp ?? '');
}

function acquireLease(file: string, lease: Lease): boolean {
  return acquireLock(file, LOCK_STALE_MS, {
    create() {
      try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      try { writeJson(file, lease); }
      catch (error) {
        try { fs.unlinkSync(file); } catch {}
        throw error;
      }
      return true;
    },
    held(content, mtimeMs) {
      let refreshedAt: string | undefined;
      try { refreshedAt = (JSON.parse(content) as Lease).refreshed_at; } catch {}
      const elapsed = age(refreshedAt, Date.now());
      return (Number.isFinite(elapsed) ? elapsed : Date.now() - mtimeMs) <= LOCK_STALE_MS;
    },
  });
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

export function withLock<T>(dir: string, verb: string, fn: () => T, options: LockOptions = {}): T {
  const root = ensureRoot(dir);
  const existing = activeLocks.getStore();
  if (existing?.root === root && existing.active) {
    if (options.attemptId && options.attemptId !== existing.attemptId) throw new Error('upgrade_locked');
    return fn();
  }
  const attempt = current(dir);
  const attemptId = options.attemptId ?? attempt?.attempt_id;
  if (!attemptId || !ATTEMPT_ID.test(attemptId)) throw new Error('missing_attempt');
  const file = path.join(root, LOCK_FILE);
  const stamp = stamps();
  const lease: Lease = {
    attempt_id: attemptId, actor: options.actor ?? (attempt ? actorName(attempt.requested_by) : 'cli'),
    verb, pid: process.pid, where: isContainer() ? 'container' : 'host',
    acquired_at: stamp, refreshed_at: stamp,
  };
  if (!acquireLease(file, lease)) throw new Error('upgrade_locked');
  const context = { root, attemptId, active: true };
  const owns = (content: string) => age(lease.refreshed_at, Date.now()) <= LOCK_STALE_MS && ownsLease(content, lease);
  const timer = options.refreshMs ? setInterval(() => {
    try {
      if (!owns(fs.readFileSync(file, 'utf8'))) return;
      lease.refreshed_at = stamps();
      writeJson(file, lease);
    } catch { /* The lease can expire. Its next owner can resume from the receipt. */ }
  }, options.refreshMs) : undefined;
  timer?.unref();
  const finish = () => {
    context.active = false;
    if (timer) clearInterval(timer);
    releaseLock(file, owns);
  };
  try {
    const result = activeLocks.run(context, fn);
    if (isPromise(result)) return result.finally(finish) as T;
    finish();
    return result;
  } catch (error) {
    finish();
    throw error;
  }
}

function makeId(): string {
  const stamp = stamps().slice(0, 19).replace(/[-:]/g, '');
  return `U-${stamp}Z-${randomBytes(2).toString('hex')}`;
}

function save(dir: string, attempt: Attempt, makeCurrent = false): void {
  writeJson(path.join(attemptDir(dir, attempt.attempt_id), 'attempt.json'), attempt);
  if (!makeCurrent && readCurrentId(dir) !== attempt.attempt_id) return;
  const { attempt_id, state, stage, updated_at } = attempt;
  writeJson(path.join(upgradeRoot(dir), 'current.json'), { attempt_id, state, stage, updated_at });
}

function requireAttempt(dir: string, id: string): Attempt {
  const attempt = join(dir, id);
  if (!attempt) throw new Error('unknown_attempt');
  return attempt;
}

export function isTerminal(attempt: Attempt): boolean {
  return terminalStates.has(attempt.state);
}

export function listAttempts(dir: string): Attempt[] {
  try {
    return fs.readdirSync(path.join(upgradeRoot(dir), 'attempts'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .flatMap(entry => join(dir, entry.name) ?? [])
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.attempt_id.localeCompare(a.attempt_id));
  } catch { return []; }
}

function prune(dir: string, id: string, now: number): void {
  const attempts = listAttempts(dir);
  const latestTerminal = attempts.find(isTerminal)?.attempt_id;
  // The answer to an open upgrade question is found through the receipt of the attempt that asked.
  let asking: (string | undefined)[];
  try { asking = readTasks(dir).filter(task => task.status === 'open').map(task => /^upgrade:(U-[^:]+):/.exec(task.dedupe_key ?? '')?.[1])
    // While a step is failed, its questions are matched through the receipt of every attempt it failed in.
    .concat(readLedger(dir).filter((row, _, rows) => rows.findLast(r => r.step_id === row.step_id)!.status === 'failed').map(row => row.attempt_id)); }
  catch { return; }
  const retained = new Set([id, ...asking, ...attempts.filter(attempt => attempt.attempt_id !== id).slice(0, 19).map(attempt => attempt.attempt_id)]);
  for (const attempt of attempts) {
    const folder = attemptDir(dir, attempt.attempt_id);
    if (!retained.has(attempt.attempt_id)) fs.rmSync(folder, { recursive: true, force: true });
    else if (isTerminal(attempt) && attempt.attempt_id !== latestTerminal && age(attempt.updated_at, now) > 14 * 24 * 60 * 60_000) {
      for (const name of ['before', 'last', 'violations', 'steps', 'copies']) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
    }
  }
}

export function mint(dir: string, options: MintOptions, createId = makeId): Attempt {
  // The lease and nested receipt write must agree on the candidate ID.
  for (let i = 0; i < 10; i++) {
    const attempt = mintOnce(dir, options, options.id ?? createId());
    if (attempt) return attempt;
  }
  throw new Error('upgrade_attempt_id_exhausted');
}

function mintOnce(dir: string, options: MintOptions, id: string): Attempt | null {
  const actor = options.requested_by ?? { kind: 'cli', id: null };
  return withLock(dir, 'mint', () => {
    const stamp = stamps();
    const state = options.source === 'update' ? 'awaiting_confirmation' : 'migrating';
    const attempt: Attempt = {
      attempt_id: id, requested_by: actor, source: options.source, targets: options.targets ?? [],
      state, stage: state, stages: {}, created_at: stamp, updated_at: stamp, installed: {},
      runner_end: null, claim: null, runner_agent_id: null, restart_requested_boot_id: null, deploy_pending: false,
    };
    try { fs.mkdirSync(attemptDir(dir, id), { mode: 0o700 }); }
    catch (error) {
      if (options.id === undefined && (error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
    // An update becomes current only once confirmed, so a declined one never displaces an open attempt.
    save(dir, attempt, options.source !== 'update');
    appendEvent(dir, id, 'attempt_started', {
      requested_by: actor, source: attempt.source, targets: attempt.targets,
    });
    prune(dir, id, Date.parse(stamp));
    return requireAttempt(dir, id);
  }, { attemptId: id, actor: actorName(actor) });
}

export function readReceipt(dir: string, id: string, strict = false): ReceiptEvent[] {
  if (!ATTEMPT_ID.test(id)) return [];
  let text: string;
  try { text = fs.readFileSync(path.join(attemptDir(dir, id), 'receipt.jsonl'), 'utf8'); }
  catch (error) {
    if (strict) throw error;
    return [];
  }
  return text.split('\n').flatMap(line => {
    if (!line) return [];
    try {
      const row = JSON.parse(line) as ReceiptEvent;
      if (row?.attempt_id === id && EVENTS.includes(row.event)) return [row];
      throw new Error('invalid_upgrade_receipt');
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  });
}

export function runnerEnd(events: ReceiptEvent[]): RunnerEnd {
  for (let i = events.length - 1; i >= 0; i--) {
    const { event } = events[i];
    if (event === 'finalized' || event === 'blocked' || event === 'no_work') return event;
  }
  return events.some(row => row.event !== 'attempt_started') ? 'partial' : 'none';
}

export function pendingFinalize(events: ReceiptEvent[]): { requested: string; from: string } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i];
    if (row.event === 'finalized') return null;
    if (row.event === 'finalize_started' && typeof row.requested === 'string' && typeof row.from === 'string') {
      return { requested: row.requested, from: row.from };
    }
  }
  return null;
}

export function updateAttempt(dir: string, id: string, change: (attempt: Attempt) => void): Attempt {
  return withLock(dir, 'attempt', () => {
    const attempt = requireAttempt(dir, id);
    change(attempt);
    attempt.updated_at = stamps();
    save(dir, attempt);
    return attempt;
  }, { attemptId: id });
}

export function appendEvent(
  dir: string, id: string, event: EventName, fields: Record<string, unknown> = {}, actor?: string,
): ReceiptEvent {
  return withLock(dir, event, () => {
    const attempt = requireAttempt(dir, id);
    const ts = stamps();
    const row = { ...fields, ts, attempt_id: id, event, actor: actor ?? actorName(attempt.requested_by) };
    const previous = attempt.runner_end;
    if (event === 'stage') {
      // A restart reported after the runner already ended must not reopen the attempt.
      const lateRestart = fields.stage === 'restarted' && (['evolve_started', 'finalized', 'second_restart'].includes(attempt.stage)
        || previous === 'finalized' || previous === 'no_work');
      if (typeof fields.stage === 'string') {
        if (!lateRestart) attempt.stage = fields.stage;
        attempt.stages[fields.stage] ??= ts;
      }
      if (!lateRestart && STATES.includes(fields.state as AttemptState)) attempt.state = fields.state as AttemptState;
      if (fields.installed && typeof fields.installed === 'object') {
        attempt.installed = fields.installed as Attempt['installed'];
        for (const target of attempt.targets) target.to = attempt.installed[target.plugin] ?? target.to;
      }
      if (typeof fields.runner_agent_id === 'string') attempt.runner_agent_id = fields.runner_agent_id;
      if (fields.stage === 'second_restart' && (previous === 'finalized' || previous === 'no_work')) attempt.state = 'finalized';
    }
    // The work is done; only the restart was dropped, so nothing is left to resume.
    if (event === 'restart_dropped' && (previous === 'finalized' || previous === 'no_work')) attempt.state = 'finalized';
    if (event === 'restart_requested' && (typeof fields.boot_id === 'string' || fields.boot_id === null)) {
      attempt.restart_requested_boot_id = fields.boot_id;
    }
    if (event === 'finalized' || event === 'no_work') {
      const restartExpected = readReceipt(dir, id).some(entry => entry.event === 'restart_requested');
      if (!restartExpected || attempt.stages.second_restart || previous === 'blocked') attempt.state = 'finalized';
      if (event === 'finalized') {
        attempt.stage = 'finalized';
        attempt.stages.finalized ??= ts;
      }
    }
    if (event === 'blocked' || event === 'cancelled' || event === 'failed' || event === 'restored') {
      attempt.state = event;
      attempt.stage = event;
    }
    if (event === 'deploy_pending') attempt.deploy_pending = true;
    if (event === 'health' && (fields.result === 'healthy' || fields.result === 'unhealthy') &&
        ['finalized', 'healthy', 'unhealthy'].includes(attempt.state)) {
      attempt.state = fields.result;
      if (fields.result === 'healthy') attempt.stages.healthy ??= ts;
    }
    if (event === 'finalized' || event === 'blocked' || event === 'no_work') attempt.runner_end = event;
    else if (event !== 'attempt_started' && (!previous || previous === 'none')) attempt.runner_end = 'partial';

    fs.appendFileSync(path.join(attemptDir(dir, id), 'receipt.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
    attempt.updated_at = ts;
    save(dir, attempt, event === 'stage' && fields.stage === 'confirmed');
    return row;
  }, { attemptId: id, actor });
}

export function claimStep(dir: string, id: string, stepId: string, actor: string, now = Date.now()): StepClaim | null {
  return withLock(dir, 'claim', () => {
    const attempt = requireAttempt(dir, id);
    const claim = attempt.claim;
    const freshClaim = claim && age(claim.refreshed_at, now) <= CLAIM_STALE_MS ? claim : null;
    if (freshClaim && (freshClaim.actor !== actor || freshClaim.step_id !== stepId)) return null;
    const stamp = new Date(now).toISOString();
    attempt.claim = {
      step_id: stepId, actor,
      claimed_at: freshClaim ? freshClaim.claimed_at : stamp,
      refreshed_at: stamp,
    };
    attempt.updated_at = stamp;
    save(dir, attempt);
    return attempt.claim;
  }, { attemptId: id, actor });
}

export function releaseClaim(dir: string, id: string, actor: string): void {
  withLock(dir, 'release-claim', () => {
    const attempt = requireAttempt(dir, id);
    if (attempt.claim?.actor !== actor) return;
    attempt.claim = null;
    attempt.updated_at = stamps();
    save(dir, attempt);
  }, { attemptId: id, actor });
}

export function stalled(dir: string, attempt: Attempt, now = Date.now()): boolean {
  if (isTerminal(attempt) || !(age(attempt.updated_at, now) > 60 * 60_000)) return false;
  const lease = readJson<Lease>(path.join(upgradeRoot(dir), LOCK_FILE));
  return !(lease && age(lease.refreshed_at, now) <= LOCK_STALE_MS) &&
    !(attempt.claim && age(attempt.claim.refreshed_at, now) <= CLAIM_STALE_MS);
}

export function loadedUpgradeVersion(dir: string): string | null {
  const bootId = readBootId(dir);
  if (!bootId) return null;
  const record = readJson<{ boot_id?: unknown; version?: unknown }>(path.join(dir, 'state', 'harness-mod-loaded.json'));
  return record?.boot_id === bootId && typeof record.version === 'string' ? record.version : null;
}

function boundedEvent(row: ReceiptEvent): ReceiptEvent {
  let remaining = 2400;
  function trim(value: unknown, depth: number): unknown {
    if (typeof value === 'string') {
      const excerpt = value.slice(0, Math.min(1200, remaining));
      remaining -= excerpt.length;
      return excerpt;
    }
    if (!value || typeof value !== 'object') return value;
    if (depth >= 4 || remaining <= 0) return null;
    if (Array.isArray(value)) return value.slice(0, 12).map(item => trim(item, depth + 1));
    return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, item]) =>
      [key.slice(0, 120), trim(item, depth + 1)]));
  }
  return trim(row, 0) as ReceiptEvent;
}

export function latestStopEvent(state: AttemptState, events: ReceiptEvent[]): ReceiptEvent | null {
  if (state !== 'blocked' && state !== 'failed') return null;
  const event = events.findLast(row => row.event === state);
  return event ? boundedEvent(event) : null;
}

function unreportedNotes(events: ReceiptEvent[]) {
  const lastReported = events.findLastIndex(row => row.event === 'reported');
  return events.filter((row, index) => index > lastReported && row.event === 'note');
}

export function pendingUpgradeReport(dir: string, id: string): boolean {
  const events = readReceipt(dir, id);
  const starts = events.slice(events.findLastIndex(row => row.event === 'reported') + 1).filter(row => row.event === 'report_started');
  const bootId = readBootId(dir);
  // One initial turn and one retry. A session reload can happen within the same boot.
  return runnerEnd(events) === 'finalized' && unreportedNotes(events).length > 0 &&
    starts.length < 2 && (!bootId || !starts.some(row => row.boot_id === bootId));
}

export function claimUpgradeReport(dir: string, id: string): boolean {
  return withLock(dir, 'report', () => {
    if (!pendingUpgradeReport(dir, id)) return false;
    appendEvent(dir, id, 'report_started', { boot_id: readBootId(dir) });
    return true;
  }, { attemptId: id });
}

export function pendingNotePage(dir: string, id: string, offset: number) {
  // Unlike the diagnostic summary, a report must carry the end of a long instruction.
  const parts = unreportedNotes(readReceipt(dir, id)).flatMap(row => {
    const note = boundedEvent(row);
    if (typeof row.text !== 'string' || row.text === note.text) return [note];
    return (row.text.match(/[\s\S]{1,1200}/gu) ?? []).map((text, part) => ({ ...note, text, part }));
  });
  const end = offset + 12;
  return { notes: parts.slice(offset, end), next: end < parts.length ? end : null };
}

export function summary(dir: string, id: string) {
  const attempt = requireAttempt(dir, id);
  const events = readReceipt(dir, id);
  const select = (name: EventName) => events.filter(row => row.event === name).slice(-12).map(boundedEvent);
  const finalized = events.findLast(row => row.event === 'finalized');
  const stop = latestStopEvent(attempt.state, events);
  return {
    attempt_id: id,
    state: attempt.state,
    reason: stop?.reason ?? null,
    detail: stop?.detail ?? stop?.errors ?? null,
    stage: attempt.stage,
    runner_end: runnerEnd(events),
    last_event: events.at(-1)?.event ?? null,
    notes: select('note'),
    deferred: select('deferred'),
    findings: select('finding'),
    deploy_pending: attempt.deploy_pending,
    finalized: finalized ? boundedEvent(finalized) : null,
  };
}
