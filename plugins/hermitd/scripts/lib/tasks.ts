import { lastRoutineFire, lastRoutineEvent } from './routines/history';
import { readAlertState } from './alert-state';
import { readConfigOrNull, readSettledConfig } from './config-read';
import { failJson, printJson, readJson } from './cli';
import { clip } from './sanitize';
import { ISOLATED_BUN } from './isolated-bun';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { parseFrontmatter, globDirRecursive } from './frontmatter';
import { serializeValue, writeFileAtomic } from './md-write';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { baseChat, checkKey, coversChat, isKey, parseKey } from './conversation-key';
import { findResident } from './session-registry';
import { compactibleTokens, isOwnTurn } from './context-signal';
import { readContextSurface } from './context-surface';
import { allocateTaskShares, BY_TASK_RETENTION_DAYS, computeIndex, readCostIndex, costIndexPath } from './cost-log';
import { resolveHermitNowMs, todayYMD } from './time';
import { collectToolUseIds, costLogPath, transcriptDirFor } from './cc-compat';
import { accessPolicy, admitted, decidesHere, isActionName, isPerson, may, mayChange, type Sender } from './access';
import { currentRight } from './renamed-rights';
import { cachedParentChat, cachedThreadParent } from './channel-chats';
import { appendEvent, respondedEvent } from './proposals/event';
import { REVIEW_CALLS } from './learned-skills';
import { askedIn, chosenChats, jobRequestChat, keepQuestionPrivate, lastGeneration, readDeliveryBudget, recordDecisionAttempts, requestChat, taskView } from './decisions';
import { readHelperJob } from './helper-job';
import { accountFor, isAccountName } from './accounts';
import { REPORT_ID, reportAttachments, reportSummary, type ReportDelivery } from './helper-reports';
import { TASK_ID } from './task-decide-args';
import { readExecution, runningSubagentIds } from './turn-state';
import { workerOwnsTask } from './worker-owner';
import { normalizeForm, quickOptions, singleChoices, validateContent, type ElicitationContent, type ElicitationForm } from './elicitation-form';

export { TASK_ID } from './task-decide-args';
// What a correct call can still meet in the record's state (a replay, a race, a busy owner).
// Callers branch on these, so the CLIs print them as an exit-0 refusal, not an error.
const TASK_REFUSALS = new Set(['thread_required', 'thread_busy', 'not_found', 'not_open', 'owner_busy', 'result_rev_required', 'stale_result', 'stale_check', 'stale_wait', 'approver_required', 'check_needs_evidence', 'no_open_check', 'watch_not_found', 'not_decider', 'consent_required', 'answer_required', 'not_proposal', 'not_allowed']);
export function reportTaskError(error: unknown): void {
  if (error instanceof Error && TASK_REFUSALS.has(error.message)) printJson({ status: 'refused', reason: error.message, ...('needs' in error ? { needs: error.needs } : {}), ...('result_rev' in error ? { result_rev: error.result_rev } : {}), ...('next' in error ? { next: error.next } : {}), ...('open_to' in error ? { open_to: error.open_to } : {}) });
  else failJson(error);
}
const SLUG = /^[\w.:~+@;=-]+$/;
const HOUR = 3600000;
// Absolute, because a close outside the task skill has no plugin root to resolve against.
const LEARN_GUIDE = path.resolve(import.meta.dirname, '../../skills/task/learn.md');
const requiredStrings = ['id', 'type', 'title', 'created', 'summary', 'audience', 'status', 'opened_at', 'requester', 'handle', 'owner'] as const;
const nullableStrings = ['closed_at', 'closed_by', 'closed_actor', 'closed_reason', 'requester_name', 'origin_message_id', 'approver', 'due', 'conversation', 'card_chat_id', 'card_message_id', 'waiting_on', 'waiting_label', 'waiting_since', 'result', 'result_at', 'stall_at', 'stall_status', 'stall_next', 'dedupe_key', 'check', 'last_worker', 'kind', 'decision', 'approved_rev', 'approved_by', 'source', 'category', 'report_id', 'report_kind', 'delivery', 'receipt_report_id', 'account'] as const;
const booleans = ['muted', 'delegated'] as const;
const nullableDefaults = () => Object.fromEntries(nullableStrings.map(key => [key, null])) as Record<typeof nullableStrings[number], string | null>;
export type Task = Record<typeof requiredStrings[number], string> & Record<typeof nullableStrings[number], string | null> & Record<typeof booleans[number], boolean> & { tags: string[] | string | null; claims: string[]; result_rev: number; body: string };
// A worker owner is `worker:<agentId>`; the id is the harness's, not a conversation key.
// An agent id is lowercase hex (probed shape: `a5670124e38fb50cb`); the charset keeps
// the `worker:*` list wildcard, or any other non-id string, from being stored as an owner.
const WORKER_OWNER = /^worker:[0-9a-f]{8,}$/;
export const HELPER_OWNER = /^helper:[A-Za-z0-9._-]{1,64}$/;
const validOwner = (value: string) => value === 'resident' || WORKER_OWNER.test(value) || HELPER_OWNER.test(value);
// Open conversation records held by the resident, a worker, or a spawned helper.
// Records own real threads; chats without threads may share several records.
export const threadRecords = (dir: string): Task[] =>
  readTasks(dir).filter(record => record.status === 'open' && record.conversation !== null && validOwner(record.owner));
// Conversation bindings remain addressable after the task finishes.
export const conversationRecords = (dir: string): Task[] =>
  readTasks(dir).filter(record => record.conversation !== null);
const clean = (value: string) => value.replace(/[\r\n]+/g, ' ');
const iso = (value: string) => /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));

export function validateTask(record: Task): void {
  const fail = () => { throw new Error('invalid_record'); };
  for (const key of requiredStrings) if (typeof record[key] !== 'string' || !record[key]) fail();
  for (const key of nullableStrings) if (record[key] !== null && typeof record[key] !== 'string') fail();
  if (!TASK_ID.test(record.id) || record.type !== 'task' || !['open', 'closed'].includes(record.status)) fail();
  if (![null, 'check', 'confirmed', 'cancelled'].includes(record.closed_by)) fail();
  if (!Number.isInteger(record.result_rev) || record.result_rev < 0) fail();
  for (const key of booleans) if (typeof record[key] !== 'boolean') fail();
  if (!Array.isArray(record.claims) || record.claims.some(x => typeof x !== 'string' || !SLUG.test(x))) fail();
  if (Array.isArray(record.tags)) {
    if (record.tags.some(x => typeof x !== 'string' || !SLUG.test(x))) fail();
  } else if (record.tags !== null) {
    const tags = JSON.parse(record.tags);
    if (!Array.isArray(tags) || tags.some(x => typeof x !== 'string')) fail();
  }
  for (const key of ['report_id', 'receipt_report_id'] as const) if (record[key] !== null && !REPORT_ID.test(record[key]!)) fail();
  if (![null, 'result', 'needs-input', 'note'].includes(record.report_kind)) fail();
  if (![null, 'pending', 'sent', 'partial', 'failed', 'relay', 'no_channel'].includes(record.delivery)) fail();
  if (record.kind !== null && record.kind !== 'proposal') fail();
  if (record.approved_rev !== null && !/^\d+$/.test(record.approved_rev)) fail();
  if (record.decision !== null) decodeDecision(record.decision);
  for (const key of ['created', 'opened_at', 'closed_at', 'due', 'waiting_since', 'result_at', 'stall_at'] as const) if (record[key] !== null && !iso(record[key]!)) fail();
  if (record.created !== record.opened_at || (record.status === 'closed') !== (record.closed_by !== null && record.closed_at !== null)) fail();
  if (!validRequester(record.requester) || !SLUG.test(record.handle)) fail();
  try { if (record.conversation !== null) checkKey(record.conversation); if (record.audience !== 'operator') checkKey(record.audience); } catch { fail(); }
  if (!validOwner(record.owner)) fail();
  // Injected into the hook context and used as a SendMessage target, so only an agent id passes.
  if (record.last_worker !== null && !WORKER_OWNER.test('worker:' + record.last_worker)) fail();
  if (record.account !== null && !isAccountName(record.account)) fail();
}

export function decodeTask(text: string): Task {
  try {
    const fm = parseFrontmatter(text);
    if (!fm) throw new Error();
    const end = text.indexOf('\n---', 3);
    // The generic parser intentionally leaves JSON escapes alone. Decode only the
    // raw quoted scalar here, keeping all existing readers' behavior unchanged.
    for (const line of text.slice(4, end).split('\n')) {
      const match = line.match(/^(\w+):\s*(".*")\s*$/s);
      if (match) fm[match[1]] = JSON.parse(match[2]);
    }
    if (!/^\d+$/.test(String(fm.result_rev))) throw new Error();
    fm.result_rev = Number(fm.result_rev);
    for (const key of booleans) {
      if (fm[key] !== undefined && fm[key] !== 'true' && fm[key] !== 'false') throw new Error();
      fm[key] = fm[key] === 'true';
    }
    const fields = [...requiredStrings, ...nullableStrings, ...booleans, 'tags', 'claims', 'result_rev'];
    const record = { ...Object.fromEntries(fields.filter(key => key in fm).map(key => [key, fm[key]])), body: text.slice(end + 4).replace(/^\n/, '') } as Task;
    for (const key of nullableStrings) if (!(key in record)) record[key] = null;
    if (!Object.hasOwn(record, 'tags')) record.tags = null;
    validateTask(record);
    return record;
  } catch { throw new Error('invalid_record'); }
}

export function encodeTask(record: Task): string {
  validateTask(record);
  const keys = [...requiredStrings, ...nullableStrings, ...booleans, 'tags', 'claims', 'result_rev'] as const;
  // A bare `null` reads back as the null literal, so the string "null" must stay quoted.
  const encode = (value: unknown) => typeof value === 'string' ? (clean(value) === 'null' ? '"null"' : serializeValue(clean(value))) : serializeValue(value);
  return '---\n' + keys.map(key => `${key}: ${key === 'result' && record.result !== null ? JSON.stringify(record.result) : encode(record[key])}`).join('\n') + '\n---\n' + record.body;
}

export function readTasks(dir: string): Task[] {
  return globDirRecursive(path.join(dir, 'tasks')).map(file => {
    const record = decodeTask(fs.readFileSync(file, 'utf8'));
    if (path.basename(file) !== `${record.id}.md`) throw new Error('invalid_record');
    return record;
  }).sort((a, b) => a.opened_at.localeCompare(b.opened_at) || a.id.localeCompare(b.id));
}

export type Decision = {
  purpose: 'consent' | 'input' | 'result';
  authority: 'admin' | 'requester' | 'chat';
  options?: string[];
  generation: number;
  resume?: string;
  form?: ElicitationForm;
  closes_on?: string[];
  /** The rights the answer takes, one or two: whoever answers holds each. */
  rights?: string[];
  /** The chats the change is about. A right held in one chat only answers for that chat. */
  reaches?: string[];
};

/**
 * `closes_on` lists the answers that close the record when given, for a question
 * whose own answer is the whole of its work. Only a clear verdict counts, so each
 * entry is one of the decision's own answers; a label left out keeps it open.
 */
function validClosesOn(decision: Record<string, unknown>): boolean {
  if (decision.purpose !== 'input' || decision.form !== undefined || !Array.isArray(decision.closes_on)) return false;
  const answers: unknown[] = Array.isArray(decision.options) ? decision.options : ['yes', 'no'];
  return decision.closes_on.every(answer => answers.includes(answer));
}

/** Only a question put to a chat or to whoever decides may name the rights it takes. */
const validRights = ({ rights, authority }: Record<string, unknown>): boolean => Array.isArray(rights) && (rights.length === 1 || rights.length === 2)
  && rights.every(right => typeof right === 'string' && isActionName(right)) && (authority === 'admin' || authority === 'chat');

export function decodeDecision(value: string): Decision {
  const decision = JSON.parse(value);
  // Written by older versions, until the upgrade rewrites it (`migrateApprovers`). One unreadable record hides all the others.
  if (decision?.authority === 'approver') Object.assign(decision, { authority: 'admin', rights: ['work:permission-prompt'] });
  if (Array.isArray(decision?.rights)) decision.rights = decision.rights.map(currentRight);
  if (!decision || !['consent', 'input', 'result'].includes(decision.purpose)
    || !['admin', 'requester', 'chat'].includes(decision.authority)
    || !Number.isInteger(decision.generation) || decision.generation < 1
    || (decision.options !== undefined && (!Array.isArray(decision.options) || decision.options.some((x: unknown) => typeof x !== 'string')))
    || (decision.resume !== undefined && typeof decision.resume !== 'string')
    || (decision.form !== undefined && normalizeForm(decision.form) === 'unsupported')
    || (decision.closes_on !== undefined && !validClosesOn(decision))
    || (decision.rights !== undefined && !validRights(decision))
    || (decision.reaches !== undefined && (!decision.rights || !Array.isArray(decision.reaches) || decision.reaches.some((x: unknown) => typeof x !== 'string' || !x)))
    || Object.keys(decision).some(key => !['purpose', 'authority', 'options', 'generation', 'resume', 'form', 'closes_on', 'rights', 'reaches'].includes(key))) throw new Error('invalid_decision');
  return decision;
}

/** A record whose closure belongs to evidence or to a named person never closes on an answer. */
function ownsItsClosure(record: Task): boolean {
  return record.check !== null || record.approver !== null || record.kind === 'proposal';
}

/**
 * Refuses a question that would close itself on a record owning its own closure.
 * A check can still arrive after the question was opened, so the answer path tests
 * it again rather than refusing an edit the question never asked for.
 */
function guardClosesOn(record: Task, decision: Decision): void {
  if (decision.closes_on?.length && ownsItsClosure(record)) throw new Error('invalid_decision');
}

// A partial inventory must never look like an empty queue to decision readers.
export function readTaskInventory(dir: string): { ok: true; records: Task[] } | { ok: false } {
  const records: Task[] = [];
  const visit = (directory: string, root = false): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error: any) { if (root && error?.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const record = decodeTask(fs.readFileSync(file, 'utf8'));
        if (entry.name !== `${record.id}.md`) throw new Error('invalid_record');
        records.push(record);
      }
    }
  };
  try {
    visit(path.join(dir, 'tasks'), true);
    return { ok: true, records: records.sort((a, b) => a.opened_at.localeCompare(b.opened_at) || a.id.localeCompare(b.id)) };
  } catch { return { ok: false }; }
}

export type TaskImport = {
  key: string; title: string; created: string; body: string;
  status: 'proposed' | 'deferred' | 'dismissed' | 'accepted' | 'question';
  source?: string | null; category?: string | null; tags?: string | null;
  closedAt?: string | null; reason?: string; conversation?: string | null; requester?: string; decision?: Decision;
};

// Migration uses the same writer lock as every ordinary record mutation. IDs
// use the import instant, independently of preserved historical record dates.
export function importTaskRecords(dir: string, inputs: TaskImport[]): { key: string; action?: 'imported' | 'linked'; error?: string }[] {
  const lock = path.join(dir, 'state', 'tasks.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  // The budget lock nests inside the task lock; budget-lock holders never take the task lock.
  const budgetLock = path.join(dir, 'state', 'decision-deliveries.lock');
  if (!acquireLockWithWait(budgetLock, 2000)) { releaseLock(lock); throw new Error('decision_budget_busy'); }
  try {
    const inventory = readTaskInventory(dir);
    if (!inventory.ok) throw new Error('inventory_read_failed');
    const records = inventory.records;
    const results: { key: string; action?: 'imported' | 'linked'; error?: string }[] = [];
    let idTime = Date.now();
    const budgetPath = path.join(dir, 'state', 'decision-deliveries.json');
    const budgets = readDeliveryBudget(dir);
    for (const input of inputs) {
      if (records.some(record => record.dedupe_key === input.key)) {
        results.push({ key: input.key, action: 'linked' }); continue;
      }
      let id: string | undefined;
      while (!id) {
        try { id = allocateTaskId(records.map(record => record.id), new Date(idTime).toISOString()); }
        catch (error: any) { if (error.message !== 'id_collision') throw error; idTime += 1000; }
      }
      const record: Task = {
        ...nullableDefaults(),
        id, type: 'task', title: input.title, created: input.created, opened_at: input.created,
        summary: input.title, audience: input.conversation ?? 'operator', status: 'open', requester: input.requester ?? 'agent',
        handle: `import-${id.toLowerCase()}`, owner: 'resident', tags: input.tags ?? null,
        claims: [], result_rev: 0, muted: false, delegated: false, body: '## Progress\n\n## Decisions\n\n## Outcome\n',
      } as Task;
      record.kind = input.status === 'question' ? null : 'proposal';
      record.source = input.source ?? null; record.category = input.category ?? null;
      record.tags = input.tags ?? null; record.approver = null; record.dedupe_key = input.key;
      record.body += '\n## Proposal\n' + input.body;
      record.conversation = input.conversation ?? null;
      const decision: Decision = input.decision ?? { purpose: 'consent', authority: 'admin', generation: 1 };
      record.decision = JSON.stringify(decision);
      record.waiting_on = decision.authority; record.waiting_since = input.created;
      if (input.status === 'dismissed') finish(record, 'cancelled', 'migration', input.reason ?? input.status, input.closedAt ?? input.created);
      const encoded = encodeTask(record);
      fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
      const target = path.join(dir, 'tasks', id + '.md');
      writeFileAtomic(target, encoded);
      if (encodeTask(decodeTask(fs.readFileSync(target, 'utf8'))) !== encoded) throw new Error('import_verification_failed');
      records.push(record);
      budgets[`${id}:${decision.generation}`] = { delivered: 2, attempted_at: null };
      writeFileAtomic(budgetPath, JSON.stringify(budgets) + '\n');
      results.push({ key: input.key, action: 'imported' });
    }
    return results;
  } finally { releaseLock(budgetLock); releaseLock(lock); }
}

export function allocateTaskId(ids: string[], now: string): string {
  const base = 'T-' + now.slice(0, 10).replaceAll('-', '') + '-' + now.slice(11, 19).replaceAll(':', '');
  for (const suffix of ['', ...'0123456789abcdefghijklmnopqrstuvwxyz'].map(x => x ? `-${x}` : '')) if (!ids.includes(base + suffix)) return base + suffix;
  throw new Error('id_collision');
}

export function validRequester(value: string): boolean {
  if (value === 'operator' || value === 'agent') return true;
  try { checkKey(value); return true; } catch { return false; }
}

// Who a record waits on is a type, never a name, so it reads the same in every language:
// `requester` (the record's own), `admin`, `maintainer` (the admin, for a fault only they can
// fix), `chat` (anyone admitted to the record's chat), `agent` (the agent's own other work) or
// one member's `<source>:<user_id>`. A name or a note about the party is `waiting_label`.
export const WAITING_TYPES = ['requester', 'admin', 'maintainer', 'chat', 'agent'];
// A type in any case, or a member key as written; null for anything else.
function parseWaitingType(value: string): string | null {
  const lower = value.trim().toLowerCase();
  if (WAITING_TYPES.includes(lower)) return lower;
  return isKey(value.trim()) ? value.trim() : null;
}
// A requester's own id is the `requester` type. The agent cannot wait on itself and a requester
// at the terminal is the admin, so those records wait on `admin`.
function waitingType(record: Task, type: string): string {
  if (isKey(type) && type === record.requester) type = 'requester';
  return type === 'requester' && !isKey(record.requester) ? 'admin' : type;
}
function clearWait(record: Task): void {
  record.waiting_on = null;
  record.waiting_label = null;
  record.waiting_since = null;
}
/** The identity a wait names: the requester's own id for `requester`, else the type or member id. */
export const waitingParty = (record: Task): string | null => record.waiting_on === 'requester' ? record.requester : record.waiting_on;
/** The admin or the maintainer unblocks this record, on the admin route. */
export const waitsOnAdmin = (record: Task): boolean => record.waiting_on === 'admin' || record.waiting_on === 'maintainer';
export const waitingText = (record: Task) => `waiting on ${record.waiting_on}${record.waiting_label ? ` (${record.waiting_label})` : ''}`;

function append(record: Task, section: string, actor: string, text: string, now: string): void {
  const heading = `## ${section}\n`;
  if (!record.body.includes(heading)) record.body = record.body.trimEnd() + '\n\n' + heading;
  const start = record.body.indexOf(heading);
  const next = record.body.indexOf('\n## ', start + heading.length);
  const at = next === -1 ? record.body.length : next;
  record.body = record.body.slice(0, at).trimEnd() + `\n- ${now} ${clean(actor)}: ${clean(text)}\n` + record.body.slice(at);
}

export type TaskFlags = Record<string, string | boolean | string[]>;
const flag = (flags: TaskFlags, name: string): string | undefined => typeof flags[name] === 'string' ? flags[name] as string : undefined;
function required(flags: TaskFlags, name: string): string {
  const value = flag(flags, name)?.trim();
  if (!value) throw new Error(`missing_${name.replaceAll('-', '_')}`);
  return clean(value);
}
function dateFlag(flags: TaskFlags, name: string): string | null {
  const value = flag(flags, name);
  if (!value) return null;
  if (!iso(value)) throw new Error(`invalid_${name.replaceAll('-', '_')}`);
  return new Date(value).toISOString();
}
function waitingOnFlag(flags: TaskFlags): string | undefined {
  const value = flag(flags, 'waiting-on');
  if (value === undefined) return undefined;
  const type = parseWaitingType(value);
  if (type === null) throw new Error(`invalid_waiting_on:${WAITING_TYPES.join('|')}|<source>:<user_id> (a name goes in --waiting-label)`);
  return type;
}
function waitingLabelFlag(flags: TaskFlags): string | null {
  return 'waiting-label' in flags ? required(flags, 'waiting-label') : null;
}
function ownerFlag(flags: TaskFlags): string {
  // Re-stating the owner a record already has is a no-op.
  const value = flag(flags, 'owner') ?? '';
  if (!validOwner(value)) throw new Error('invalid_owner');
  return value;
}
function accountFlag(flags: TaskFlags): string | null {
  const value = flag(flags, 'account');
  if (value === undefined) return null;
  if (!isAccountName(value)) throw new Error('invalid_account');
  return value;
}
function checkOwnerAvailable(records: Task[], owner: string, id?: string): void {
  if (owner !== 'resident' && records.some(record => record.owner === owner && record.id !== id
    && (HELPER_OWNER.test(owner) ? isInProgress(record) : record.status === 'open'))) throw new Error('owner_busy');
}
function mutedFlag(flags: TaskFlags): boolean {
  const value = flag(flags, 'muted');
  if (value !== 'true' && value !== 'false') throw new Error('invalid_muted');
  return value === 'true';
}
function card(record: Task, value: string | undefined): void {
  if (value === undefined) return;
  if (record.owner !== 'resident') throw new Error('card_on_worker_task');
  let input;
  try { input = JSON.parse(value); } catch { throw new Error('invalid_card'); }
  if (!input || typeof input.chat_id !== 'string' || !input.chat_id || typeof input.message_id !== 'string' || !input.message_id || Object.keys(input).some(key => !['chat_id', 'message_id'].includes(key))) throw new Error('invalid_card');
  record.card_chat_id = input.chat_id;
  record.card_message_id = input.message_id;
}

// A helper record keyed `helper:<T>` does T's work, so the check that proves it done proves T done too.
// The first check is copied onto an open T that has none and no posted result (a revision bump would
// stale a pending acceptance). On an approved proposal a first check keeps consent. A T that already
// has a different check keeps it: replacing it is a consent change the agent takes in the open.
function mirrorCheck(record: Task, records: Task[], now: string): { source: Task | null; digest: Record<string, string> } | null {
  const sourceId = record.dedupe_key?.startsWith('helper:') ? record.dedupe_key.slice('helper:'.length) : null;
  const source = sourceId && records.find(r => r.id === sourceId && r.status === 'open');
  if (!source || source.check === record.check) return null;
  if (source.check !== null) return { source: null, digest: { source_check_differs: source.id } };
  if (source.result) return null;
  source.check = record.check;
  source.result_rev++;
  append(source, 'Progress', 'hermit', `Completion check copied from helper record ${record.id}.`, now);
  return { source, digest: { check_mirrored_to: source.id } };
}

// This is the only transition that assigns closed_by or closes a record.
function finish(record: Task, by: 'check' | 'confirmed' | 'cancelled', actor: string, reason: string, now: string): void {
  record.status = 'closed';
  record.closed_by = by;
  record.closed_at = now;
  record.closed_actor = actor;
  record.closed_reason = reason;
  clearWait(record);
  append(record, 'Outcome', actor, reason, now);
}

// Reads later.ts's ledger directly: `later.ts list` keeps only the last 10 settled
// rows, which would hide an older held claim.
function heldClaim(dir: string, id: string): boolean {
  let text: string;
  try { text = fs.readFileSync(path.join(dir, 'state', 'hypotheses.jsonl'), 'utf8'); } catch { return false; }
  return text.split('\n').some(line => {
    try { const row = JSON.parse(line); return row.id === id && row.state === 'held'; } catch { return false; }
  });
}

function reviewCallsReached(dir: string, record: Task): boolean {
  const runtime = readJson(path.join(dir, 'state/runtime.json'));
  const transcripts = transcriptDirFor(path.dirname(dir), runtime?.config_dir);
  const ids = new Set<string>();
  const sessions = new Set<string>();
  const visit = (session: unknown) => {
    if (typeof session !== 'string' || !session || sessions.has(session)) return;
    sessions.add(session);
    collectToolUseIds(path.join(transcripts, `${session}.jsonl`), record.opened_at, REVIEW_CALLS, ids);
  };
  visit(readExecution(dir).cc_session_id);
  visit(runtime?.cc_session_id);
  if (ids.size < REVIEW_CALLS) {
    const start = Date.parse(record.opened_at);
    for (const row of readTaskCostRows(dir).reverse()) {
      if (row?.guest !== true && !row?.subagent && Date.parse(row?.observed_at ?? row?.timestamp) >= start) visit(row.cc_session_id);
    }
  }
  return ids.size >= REVIEW_CALLS;
}

// A proposal opens on the admin's consent unless its decision resumes an apply procedure the
// operator listed in `tasks.chat_decided_proposals` and it is asked in a home chat or one that gets the agent's questions:
// then that chat may consent. Only the listed procedure applies a chat yes (proposal-create/apply.md).
export function chatDecidable(config: ReturnType<typeof readSettledConfig>, resume: string | undefined, conversation: string | null): boolean {
  const listed = config.tasks?.chat_decided_proposals;
  if (!Array.isArray(listed) || !resume || !listed.includes(resume) || conversation === null) return false;
  return parseKey(conversation).thread === undefined && decidesHere(config, accessPolicy(config), conversation);
}

export function pendingDecision(record: Task): Decision | null {
  return record.status === 'open' && record.waiting_on && record.decision ? decodeDecision(record.decision) : null;
}

/**
 * `--asked`: the caller already put this question in the record's chat through the reply tool. That counts as one
 * delivery only when the heartbeat would send it there too: an admin decision goes where the lab sends those questions,
 * so one asked elsewhere stays due there.
 */
function recordAsked(dir: string, record: Task): boolean {
  const decision = pendingDecision(record);
  if (!decision || !record.conversation) return false;
  if (decision.authority === 'admin') {
    const own = requestChat(dir, record);
    if (own) return recordDecisionAttempts(dir, [`${record.id}:${decision.generation}`], resolveHermitNowMs(), true, [own]);
    const { source, chat } = parseKey(record.conversation);
    // A public thread belongs to its parent chat, as it does when the answer arrives there.
    const parent = cachedThreadParent(dir, source, chat);
    const here = [record.conversation, ...(parent ? [`${source}:${parent}`] : [])];
    const asked = chosenChats(dir, record, decision).filter(to => here.some(key => coversChat(to, key)));
    if (!asked.length) return false;
    return recordDecisionAttempts(dir, [`${record.id}:${decision.generation}`], resolveHermitNowMs(), true, asked);
  }
  return recordDecisionAttempts(dir, [`${record.id}:${decision.generation}`], resolveHermitNowMs(), true);
}

export const agentQuestion = (r: Task) => r.requester === 'agent' && pendingDecision(r) !== null;

// The person a call names, for an access decision. The settings gate has matched the claim against the turn's own
// messages. `senderParent` is the parent of a sender chat that is a public thread of its own, resolved by the CLI
// through the channel's adapter; a `~thread` key already names its parent chat.
function claimedSender(dir: string, chat: string, user: string, senderParent: string | null): Sender {
  const { source, chat: chatId } = parseKey(chat);
  return { source, conversation: chat, chatId, user, verified: user, alone: true,
    parent: senderParent !== null ? { status: 'public', key: `${source}:${senderParent}` } : cachedParentChat(dir, source, chatId) };
}

/** May the named sender give this answer, and if not, who may when the lab's rules say. */
function decider(dir: string, record: Task, flags: TaskFlags, decision: Decision, senderParent: string | null = null): { allowed: boolean; who: string[] } {
  const chat = flag(flags, 'chat');
  const user = flag(flags, 'user');
  const no = { allowed: false, who: [] };
  if (!chat || !user) return no;
  try { checkKey(chat); } catch { return no; }
  const config = readSettledConfig(dir);
  const sender = claimedSender(dir, chat, user, senderParent);
  const policy = accessPolicy(config);
  const can = (action: string) => may(config, policy, sender, action);
  // A change of settings is decided by who may make it, whoever else decides for the agent.
  if (decision.rights) {
    if (decision.authority === 'chat' && record.conversation !== chat) return no;
    const held = decision.rights.map(right => mayChange(config, policy, sender, right, decision.reaches));
    return held.find(verdict => !verdict.allowed) ?? held[0];
  }
  // Whoever decides for the whole agent also answers a question put to one chat or person.
  const agent = can(answerRight(record));
  if (agent.allowed || decision.authority === 'admin') return agent;
  if (decision.authority === 'requester') return { ...no, allowed: (record.requester === user || record.requester === `${sender.source}:${user}`) && can('work:own-task').allowed };
  if (record.conversation !== chat) return no;
  return record.kind === 'proposal' ? can('answer:proposals') : { ...no, allowed: admitted(config, sender.source, user) };
}
const canDecide = (...args: Parameters<typeof decider>): boolean => decider(...args).allowed;

/** The right that answers an admin question on this record. */
export const answerRight = (record: Task): string => record.kind === 'proposal' ? 'answer:proposals-any' : 'answer:questions';

/** The chat an admin question came up in because a person there asked for the work, or null. */
export function requestedIn(record: Task): string | null {
  const decision = pendingDecision(record);
  const { conversation: chat, requester } = record;
  return decision?.purpose === 'input' && decision.authority === 'admin' && (!decision.rights || decision.rights.includes('job:manage')) && record.waiting_on !== 'maintainer'
    && chat !== null && isPerson(requester) && parseKey(requester).source === parseKey(chat).source ? chat : null;
}

/** May the person whose request raised an admin question answer it in the chat they asked in? */
export function askerDecides(dir: string, record: Task): boolean {
  const chat = requestedIn(record);
  return chat !== null && canDecide(dir, record, { chat, user: record.requester.slice(record.requester.indexOf(':') + 1) }, pendingDecision(record)!);
}

/** Refuses a task change the lab closed to the person it is made for. */
function requireAction(dir: string, chat: string, user: string, senderParent: string | null, action: string): void {
  checkKey(chat);
  const config = readSettledConfig(dir);
  const { reason, who } = may(config, accessPolicy(config), claimedSender(dir, chat, user, senderParent), action);
  // Admission is the inbound stage's: a person who only stopped being admitted keeps their record as it is.
  if (reason === 'not_granted') throw Object.assign(new Error('not_allowed'), { open_to: who });
}

const namesSender = (flags: TaskFlags) => 'chat' in flags || 'user' in flags;

function closeActor(flags: TaskFlags): string {
  if (flags.local === true) {
    if ('actor' in flags && flag(flags, 'actor') !== 'operator') throw new Error('conflicting_actor:operator');
    return 'operator';
  }
  if (!namesSender(flags)) return required(flags, 'actor');
  const chat = required(flags, 'chat');
  checkKey(chat);
  const actor = `${chat.split(':')[0]}:${required(flags, 'user')}`;
  if ('actor' in flags && flag(flags, 'actor') !== actor) throw new Error(`conflicting_actor:${actor}`);
  return actor;
}

function startConsent(record: Task, now: string, prior: Decision | null = null): void {
  const current = record.decision ? decodeDecision(record.decision) : null;
  const resume = (prior?.purpose === 'consent' ? prior.resume : undefined)
    ?? (current?.purpose === 'consent' ? current.resume : undefined);
  record.decision = JSON.stringify({
    purpose: 'consent', authority: 'admin', generation: Math.max(current?.generation ?? 0, prior?.generation ?? 0) + 1,
    ...(resume === undefined ? {} : { resume }),
  });
  record.approved_rev = null;
  record.approved_by = null;
  record.approver = null;
  record.waiting_on = 'admin';
  record.waiting_label = null;
  record.waiting_since = now;
}

function answerTask(dir: string, records: Task[], id: string | undefined, flags: TaskFlags, now: string, threadConversation: boolean, senderParent: string | null): { record?: Task; verdict: Record<string, unknown>; event?: Record<string, unknown> } {
  const local = flags.local === true;
  const chat = local ? null : required(flags, 'chat');
  if (!local) { required(flags, 'user'); checkKey(chat!); }
  const json = flag(flags, 'content');
  const reply = json === undefined ? required(flags, 'reply').toLowerCase() : '';
  // An admin decision is answered only in a chat it was asked in, by its id or not, and on the host. One on a job also where someone asked for that job.
  const parent = !local && senderParent !== null ? `${parseKey(chat!).source}:${senderParent}` : null;
  const here = local ? [] : [chat!, ...(parent ? [parent] : [])];
  const asked = local ? () => [] : askedIn(dir);
  const isHere = (to: string) => here.some(key => coversChat(to, key));
  const adminRouted = (record: Task, decision = pendingDecision(record)) => {
    if (decision?.authority !== 'admin') return false;
    if (asked(record, decision).some(isHere)) return true;
    const requested = jobRequestChat(dir, record, decision);
    return requested !== null && isHere(requested);
  };
  // A refusal names the groups that may answer, so the reply can say who to ask. A requester's question names nobody.
  const openTo = (record: Task) => decider(dir, record, flags, pendingDecision(record)!, senderParent).who;
  const refused = (record: Task) => {
    const who = openTo(record);
    return { verdict: { status: 'refused', reason: 'not_decider', ...(who.length ? { open_to: who } : {}) } };
  };
  const candidates = records.filter(record => {
    const decision = pendingDecision(record);
    return decision && (local || (record.conversation === chat && (decision.authority !== 'admin' || adminRouted(record, decision)))
      || (adminRouted(record, decision) && (!threadConversation || id !== undefined) && canDecide(dir, record, flags, decision, senderParent)));
  });
  // Naming an admin decision asked here shows it exists, so a non-admin learns it waits for the admin.
  const named = id && !local ? records.find(record => record.id === id) : undefined;
  if (named && !candidates.includes(named) && adminRouted(named)) return refused(named);
  // Someone who may decide it hears that this is not the place, instead of "nothing pending".
  if (named && !candidates.includes(named) && pendingDecision(named)?.authority === 'admin') {
    if (canDecide(dir, named, flags, pendingDecision(named)!, senderParent)) return { verdict: { status: 'refused', reason: 'asked_elsewhere' } };
    if (named.conversation === chat) return refused(named);
  }
  // In a chat set up for those questions, a reply from someone who may not answer hears who decides, not "nothing pending".
  const unanswered = !candidates.length && !id && !local ? records.find(record => adminRouted(record)) : undefined;
  if (unanswered && !canDecide(dir, unanswered, flags, pendingDecision(unanswered)!, senderParent)) return refused(unanswered);
  if (!candidates.length) return { verdict: { status: 'none', reason: local && id ? 'no_match' : 'no_pending' } };
  const target = id ? candidates.find(record => record.id === id) : undefined;
  if (id && !target) return { verdict: { status: 'none', reason: 'no_match' } };
  const permitted = local ? candidates : candidates.filter(record => canDecide(dir, record, flags, pendingDecision(record)!, senderParent));
  if (!permitted.length || (target && !permitted.includes(target))) return refused(target ?? candidates.find(record => openTo(record).length) ?? candidates[0]);
  const ambiguous = (reason: string, choices: Task[]) => ({ verdict: { status: 'ambiguous', reason, choices: choices.map(record => ({ id: record.id, title: record.title, options: pendingDecision(record)!.options ?? ['yes', 'no'] })) } });
  if (!id && permitted.length > 1) return ambiguous('multiple_pending', permitted);
  const record = target ?? permitted[0];
  const decision = pendingDecision(record)!;
  if (flags.generation !== undefined && Number(flags.generation) !== decision.generation) return { verdict: { status: 'stale' } };
  const form = decision.form;
  if (json !== undefined && !form) return { verdict: { status: 'refused', reason: 'no_form' } };
  const options = form ? quickOptions(form) : decision.options;
  let answer: string;
  let content: ElicitationContent | undefined;
  let submitted: unknown;
  if (json !== undefined) {
    try { submitted = JSON.parse(json); }
    catch { return { verdict: { status: 'invalid', field: '', reason: 'wrong_type' } }; }
    answer = 'accept';
  } else if (form && reply === 'decline') {
    answer = 'decline';
  } else if (options === undefined) {
    if (form || (reply !== 'yes' && reply !== 'no')) return { verdict: { status: 'none', reason: 'no_match' } };
    answer = reply;
  } else {
    // An exact label wins over yes/no, number and prefix readings of the same reply.
    const exact = options.filter(label => label.toLowerCase() === reply);
    if (form && exact.length > 1) return ambiguous('multiple_labels', [record]);
    if (exact.length) answer = exact[0];
    else if (reply === 'yes' || reply === 'no') return ambiguous('options_require_choice', [record]);
    else if (/^[+-]?\d+$/.test(reply)) {
      const index = Number(reply) - 1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= options.length) return ambiguous('number_out_of_range', [record]);
      answer = options[index];
    } else {
      const matches = options.filter(label => label.toLowerCase().startsWith(reply));
      if (!matches.length) return { verdict: { status: 'none', reason: 'no_match' } };
      if (matches.length > 1) return ambiguous('multiple_labels', [record]);
      answer = matches[0];
    }
    if (form && answer !== 'decline') {
      const [name, field] = Object.entries(form.properties)[0];
      if (field.type === 'boolean' && answer === 'no') answer = 'decline';
      else {
        const choices = singleChoices(field)?.filter(choice => choice.title === answer);
        if (choices && choices.length !== 1) return ambiguous('multiple_labels', [record]);
        submitted = { [name]: field.type === 'boolean' ? true : choices![0].const };
      }
    }
  }
  if (form && answer !== 'decline') {
    const checked = validateContent(form, submitted);
    if (!checked.ok) return { verdict: { status: 'invalid', field: checked.field, reason: checked.reason } };
    content = checked.content;
  }
  const actor = local ? 'operator' : required(flags, 'user');
  let event: Record<string, unknown> | undefined;
  if (form) append(record, 'Decisions', actor, content === undefined ? 'decline' : JSON.stringify(content), now);
  else if (decision.purpose === 'consent') {
    if (answer !== 'yes' && answer !== 'no') return { verdict: { status: 'none', reason: 'no_match' } };
    if (answer === 'no') finish(record, 'cancelled', actor, 'Consent declined: ' + answer, now);
    else { record.approved_rev = String(record.result_rev); record.approved_by = actor; }
    event = respondedEvent(record.id, answer === 'yes' ? 'accept' : 'dismiss');
  } else if (decision.purpose === 'result') {
    if (flags['result-rev'] !== undefined && Number(flags['result-rev']) !== record.result_rev) return { verdict: { status: 'stale' } };
    if (answer === 'no') {
      append(record, 'Decisions', actor, 'Result declined', now);
      record.result = null;
      record.result_at = null;
    } else finish(record, 'confirmed', actor, answer, now);
  } else append(record, 'Decisions', actor, answer, now);
  // A question that closes on this answer is finished by the answerer: its reason quotes
  // the verdict they gave, so a brief shows whose answer closed it.
  const closed = !!decision.closes_on?.includes(answer) && !ownsItsClosure(record);
  if (closed) finish(record, 'confirmed', actor, `Answered: ${answer}`, now);
  clearWait(record);
  return { record, event, verdict: {
    status: 'match', id: record.id, answer, generation: decision.generation, resume: decision.resume ?? null,
    ...(content === undefined ? {} : { content }),
    ...(closed ? { closed: true }
      : decision.purpose === 'input' ? { next: 'resume the answered procedure, then post its result or close the record once that work is done' }
      : {}),
  } };
}

/** Starts a maintainer's next step in a progress line, so a view can leave that step out for as long as the record exists. */
export const MAINTAINER_NEXT = '; next (maintainer): ';
const stallLine = (record: Task): string => `${record.stall_status}${record.waiting_on === 'maintainer' ? MAINTAINER_NEXT : '; next: '}${record.stall_next}`;

function closeLearning(dir: string, record: Task): { next?: string } {
  if (record.status !== 'closed' || record.closed_by === 'cancelled') return {};
  const config = readSettledConfig(dir);
  if (config.skills.learning && ['auto', 'bypassPermissions'].includes(config.permission_mode)
    && (record.delegated || reviewCallsReached(dir, record))) {
    return { next: `before the close reply, read ${LEARN_GUIDE}` };
  }
  return {};
}

export function closeAnsweredTask(dir: string, expected: Task, reason: string): unknown {
  return mutateTask(dir, 'close', expected.id, { by: 'confirmed', actor: 'hermit', 'result-rev': '0' },
    reason, false, null, undefined, expected);
}

function openFields(flags: TaskFlags) {
  const title = required(flags, 'title');
  const summary = flag(flags, 'done') ?? (flags['note-stdin'] ? title : required(flags, 'done'));
  const due = dateFlag(flags, 'due');
  const muted = 'muted' in flags ? mutedFlag(flags) : false;
  return { title, summary, due, muted };
}

export function mutateTask(dir: string, verb: string, id: string | undefined, flags: TaskFlags, input: string, threadConversation = false, senderParent: string | null = null, report?: { author: string; autoClose: boolean; store: (record: Task) => void }, expected?: Task, decisionFor?: (id: string) => string): unknown {
  if (id !== undefined && !TASK_ID.test(id)) throw new Error('invalid_id');
  // Checks that need no record run before the lock, so a call refused for its own flags never
  // reports lock_unavailable as if it had been taken.
  const explicit = verb === 'block' || (verb === 'open' && !decisionFor) ? flag(flags, 'decision') : undefined;
  let fields: ReturnType<typeof openFields> | undefined;
  let owner = 'resident';
  if (verb === 'open') {
    if (!validRequester(required(flags, 'requester'))) throw new Error('invalid_requester');
    const conversation = flag(flags, 'conversation');
    try { if (conversation !== undefined) checkKey(conversation); } catch { throw new Error('invalid_conversation'); }
    if ('owner' in flags) owner = ownerFlag(flags);
    // Keep dedupe's early return for opens without an explicit decision.
    if (explicit !== undefined) fields = openFields(flags);
  }
  if (verb === 'block' && flags.option) {
    if ('decision' in flags || flags['result-stdin']) throw new Error('option_with_decision');
    const options = (flags.option as string[]).map(label => clean(label.trim()));
    if (options.length < 2 || options.some(label => !label) || new Set(options.map(label => label.toLowerCase())).size !== options.length) throw new Error('invalid_options');
  }
  // Only block checks the wait before the decision. Resolving a requester needs the record.
  const waitType = verb === 'block' && explicit !== undefined ? waitingOnFlag(flags) : undefined;
  const decoded = explicit === undefined ? null : decodeDecision(explicit);
  const lock = path.join(dir, 'state', 'tasks.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    if (flags.local === true && namesSender(flags)) throw new Error('invalid_arguments');
    const records = readTasks(dir);
    const before = process.env.HERMIT_CONNECTOR_SOCKET ? new Map(records.map(record => [record.id, { ...record }])) : null;
    const now = new Date().toISOString();
    let record: Task;
    let digest: unknown;
    let progress = true;
    let event: Record<string, unknown> | undefined;
    let checkSet = false;
    if (verb === 'decide') {
      const token = required(flags, 'token');
      const pending = records.filter(record => pendingDecision(record));
      const target = id ? records.find(record => record.id === id) : pending.length === 1 ? pending[0] : undefined;
      if (token === 'close') {
        verb = 'close';
        flags = { local: true, by: 'confirmed', actor: 'operator', 'reason-stdin': true,
          ...(target?.result ? { 'result-rev': String(target.result_rev) } : {}) };
        input = 'closed by the operator';
      } else if (token === 'cancel' && (target && pendingDecision(target))?.purpose !== 'consent') {
        verb = 'cancel';
        flags = { local: true, actor: 'operator', 'reason-stdin': true };
        input = 'cancelled by the operator';
      } else {
        let reply = token === 'cancel' ? 'no' : token;
        const options = target && pendingDecision(target)?.options;
        if (target && /^[1-9]\d*$/.test(token) && options) {
          const index = Number(token) - 1;
          if (!Number.isSafeInteger(index) || index >= options.length) return {
            status: 'ambiguous', reason: 'number_out_of_range', choices: [{ id: target.id, options }],
          };
          reply = options[index];
        }
        verb = 'answer';
        flags = { local: true, reply };
      }
    }
    if (verb === 'answer') {
      const answered = answerTask(dir, records, id, flags, now, threadConversation, senderParent);
      if (answered.record) {
        writeFileAtomic(path.join(dir, 'tasks', answered.record.id + '.md'), encodeTask(answered.record));
        if (before) noticeTaskChange(dir, before.get(answered.record.id) ?? null, answered.record);
        if (answered.event) {
          const error = appendEvent(dir, answered.event);
          if (error) answered.verdict.warnings = ['metrics_append_failed'];
        }
      }
      return { ...answered.verdict, ...(answered.record ? closeLearning(dir, answered.record) : {}) };
    }
    if (verb === 'open') {
      const requester = required(flags, 'requester');
      const conversation = flag(flags, 'conversation') ?? null;
      // Work a person asked for in chat, so their right to ask is checked where it is recorded.
      if (isPerson(requester) && conversation !== null && isKey(conversation) && parseKey(conversation).source === parseKey(requester).source) {
        requireAction(dir, conversation, requester.slice(requester.indexOf(':') + 1), senderParent, 'work:ask');
      }
      const dedupe = flag(flags, 'dedupe-key') ?? null;
      // `once` (in-process callers only) treats any record with the key, closed included, as already asked.
      if (flags.once === true && dedupe && records.some(r => r.dedupe_key === dedupe)) return { status: 'skipped', reason: 'already_asked' };
      const existing = dedupe && records.find(r => (r.status === 'open' || (flags.kind === 'proposal' && r.kind === 'proposal' && r.closed_by === 'cancelled')) && r.dedupe_key === dedupe);
      if (existing) return { ...openDigest(dir, existing, records, false), ...(flags.asked ? { asked: false } : {}) };
      checkOwnerAvailable(records, owner);
      const { title, summary, due, muted } = fields ?? openFields(flags);
      const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'task';
      let handle = base;
      for (let n = 2; records.some(r => r.status === 'open' && r.handle === handle); n++) handle = `${base}-${n}`;
      record = {
        ...nullableDefaults(),
        id: allocateTaskId(records.map(r => r.id), now), type: 'task', title, created: now, summary,
        tags: ['task', requester], audience: conversation ?? 'operator', status: 'open', opened_at: now,
        requester, requester_name: flag(flags, 'requester-name') ?? null, origin_message_id: flag(flags, 'origin-message-id') ?? null,
        approver: flag(flags, 'approver') ?? null, due, conversation, handle, owner,
        dedupe_key: dedupe, claims: (flags.claim as string[] | undefined) ?? [], result_rev: 0,
        delegated: owner !== 'resident' || !!dedupe?.startsWith('helper:'),
        muted,
        body: '## Progress\n\n## Decisions\n\n## Approvals\n\n## Lessons\n\n## Outcome\n',
      } as Task;
      record.source = flag(flags, 'source') ?? null;
      record.category = flag(flags, 'category') ?? null;
      if ('tags' in flags) record.tags = flag(flags, 'tags') ?? null;
      record.kind = flag(flags, 'kind') ?? null;
      // An in-process caller can build a question that names the record's own id, in this same write.
      record.decision = decisionFor ? decisionFor(record.id) : explicit ?? null;
      const opened = record.decision === null ? null : decoded ?? decodeDecision(record.decision);
      const waiting = waitingOnFlag(flags);
      record.waiting_on = waiting === undefined ? null : waitingType(record, waiting);
      record.waiting_since = record.waiting_on === null ? null : now;
      if (record.kind === 'proposal') {
        record.approver = null;
        if (record.decision === null) record.decision = JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 1 });
        const consent = opened ?? decodeDecision(record.decision);
        const chatDecided = consent.authority === 'chat' && chatDecidable(readSettledConfig(dir), consent.resume, conversation);
        if (consent.purpose !== 'consent' || (consent.authority !== 'admin' && !chatDecided)) throw new Error('invalid_decision');
        record.waiting_on = consent.authority;
        record.waiting_since = now;
      }
      record.waiting_label = waitingLabelFlag(flags);
      if (record.waiting_label !== null && record.waiting_on === null) throw new Error('missing_waiting_on');
      if (threadConversation && !agentQuestion(record) && records.some(r => r.status === 'open' && r.conversation === conversation && !agentQuestion(r))) throw new Error('thread_busy');
      if (record.waiting_on !== null) progress = false;
      if (flags['body-stdin']) record.body += '\n## Proposal\n' + input;
      record.check = checkFlag(flags);
      checkSet = record.check !== null;
      if (opened) guardClosesOn(record, opened);
      card(record, flag(flags, 'card'));
      append(record, 'Progress', requester, 'Opened: ' + record.summary, now);
      if (flags['note-stdin'] && input.trim()) append(record, 'Progress', requester, input.trim(), now);
      // A duty record opens already stalled, in this one locked write, so no failure leaves it open without its wait.
      if ('next' in flags) {
        record.stall_at = now; record.stall_status = required(flags, 'status-line'); record.stall_next = required(flags, 'next');
        append(record, 'Progress', requester, stallLine(record), now);
        progress = true; // the turn that prepared the step worked on the record, as an open then a block would bind it
      }
      records.push(record);
      digest = openDigest(dir, record, records, true);
    } else {
      const found = records.find(r => r.id === id);
      if (!found) throw new Error('not_found');
      record = found;
      // A replacement question can be answered without advancing the result revision.
      if (expected && ((verb !== 'close' && verb !== 'block') ||
          (verb === 'block' && record.result_rev !== 0) || record.status !== 'open' || record.owner !== 'resident' ||
          record.requester !== 'agent' || record.waiting_on || record.result || ownsItsClosure(record) ||
          record.dedupe_key !== expected.dedupe_key || record.decision !== expected.decision ||
          record.body !== expected.body)) return { status: 'refused', reason: 'stale_wait' };
      if (report) {
        if (record.status !== 'open') throw new Error('closed');
        if (report.author === 'worker' ? !record.owner.startsWith('worker:') : report.author !== record.owner) throw new Error('not_owner');
      }
      if (verb === 'check-snapshot') return { check: record.check, result_rev: record.result_rev, status: record.status, dedupe_key: record.dedupe_key, title: record.title, conversation: record.conversation };
      if (verb === 'check-result' && (record.status !== 'open' || !record.check || !/^\d+$/.test(flag(flags, 'result-rev') ?? '') || Number(flags['result-rev']) !== record.result_rev)) throw new Error('stale_check');
      const muteOnly = verb === 'note' && !input.trim() && 'muted' in flags && Object.keys(flags).every(k => k === 'muted' || k === 'actor');
      if (record.status !== 'open' && !muteOnly) throw new Error('not_open');
      if (['close', 'cancel', 'note'].includes(verb) && flags.local !== true && namesSender(flags)) {
        requireAction(dir, required(flags, 'chat'), required(flags, 'user'), senderParent, 'work:own-task');
      }
      const decision = pendingDecision(record);
      // An agent-requested task is guarded only while its decision is pending; once
      // answered, the resumed procedure closes it like any other record.
      const protectedRecord = record.kind === 'proposal' || (decision !== null && (record.requester === 'agent' || decision.authority === 'admin'));
      // A duty's own evidence closes its record even while its question waits: the finding
      // went away, so the question no longer applies. Only the duty that keyed the record qualifies.
      const dutyActor = flag(flags, 'actor');
      const dutyEvidence = verb === 'close' && flag(flags, 'by') === 'check' && record.kind !== 'proposal'
        && flags.local !== true && !namesSender(flags) && !!dutyActor?.startsWith('duty:') && !!record.dedupe_key?.startsWith(dutyActor + ':');
      if (['check-result', 'close', 'cancel'].includes(verb) && protectedRecord && !dutyEvidence) {
        const authority = decision ?? { purpose: 'consent', authority: 'admin', generation: 1 } as Decision;
        const { allowed, who } = decider(dir, record, flags, authority, senderParent);
        const decides = flags.local === true || verb === 'check-result' || allowed;
        // A named sender who cannot decide hears that first, so nobody records consent on their behalf.
        if (!decides && namesSender(flags)) throw Object.assign(new Error('not_decider'), who.length ? { open_to: who } : {});
        if (decision?.purpose === 'consent' || (verb === 'check-result' && record.kind === 'proposal' && record.approved_rev === null)) throw new Error('consent_required');
        if (!decides) throw Object.assign(new Error('not_decider'), { needs: 'chat,user' });
      }
      // A plain wait (such as the browser lease) clears as before; only a pending decision needs its decider.
      if (verb === 'note' && flags['clear-waiting'] && decision && protectedRecord) {
        const { allowed: decides, who } = decider(dir, record, flags, decision, senderParent);
        if (!decides && namesSender(flags)) throw Object.assign(new Error('not_decider'), who.length ? { open_to: who } : {});
        if (decision.purpose === 'consent') throw new Error('consent_required');
        if (!decides) throw Object.assign(new Error('not_decider'), { needs: 'chat,user' });
      }
      // A pending question ends only through its answer (`task answer`), a new block or a cancel, so its reply is recorded.
      // Consent is guarded above; a result wait still clears, since an approved result finishes by its check.
      if (verb === 'note' && flags['clear-waiting'] && decision?.purpose === 'input') throw new Error('answer_required');
      // A report may name its own waiting party (the maintainer); otherwise its question is the requester's.
      if (report && verb === 'block' && !flags['result-stdin']) flags = { ...flags, 'waiting-on': flag(flags, 'waiting-on') ?? 'requester' };
      const actor = flag(flags, 'actor') ?? 'hermit';
      const line = clean(input.trim());
      if (verb === 'note') {
        if ('if-waiting-since' in flags && (!flags['clear-waiting'] || record.waiting_since !== flag(flags, 'if-waiting-since'))) throw new Error('stale_wait');
        if ('account' in flags && !('owner' in flags)) throw new Error('account_without_owner');
        const metadata = ['due', 'card', 'check', 'decision', 'approval', 'done', 'clear-waiting', 'owner', 'muted'].some(key => key in flags);
        if (!line && !metadata) throw new Error('empty');
        progress = !!line || 'owner' in flags;
        if (line) append(record, flags.decision ? 'Decisions' : 'Progress', actor, line, now);
        const checkChanged = 'check' in flags && record.check !== checkFlag(flags);
        const replacesCheck = checkChanged && record.check !== null;
        if (checkChanged) { record.check = checkFlag(flags); record.result_rev++; checkSet = record.check !== null; }
        if ('due' in flags) record.due = dateFlag(flags, 'due');
        card(record, flag(flags, 'card'));
        if ('owner' in flags) {
          const owner = ownerFlag(flags);
          checkOwnerAvailable(records, owner, record.id);
          if (WORKER_OWNER.test(record.owner)) record.last_worker = record.owner.slice('worker:'.length);
          // A new owner takes the account given with it; re-stating the same helper keeps its account.
          if (!HELPER_OWNER.test(owner)) record.account = null;
          else if ('account' in flags || owner !== record.owner) record.account = accountFlag(flags);
          record.owner = owner;
          if (owner !== 'resident') record.delegated = true;
        }
        if ('muted' in flags) record.muted = mutedFlag(flags);
        if (flags['clear-waiting']) clearWait(record);
        if ('done' in flags) {
          record.summary = required(flags, 'done');
          record.result_rev++;
          record.result = null;
          record.result_at = null;
          if (!('check' in flags)) record.check = null;
          append(record, 'Decisions', required(flags, 'actor'), 'Definition of done: ' + record.summary, now);
        }
        if ('approval' in flags) {
          const approval = required(flags, 'approval');
          const match = approval.match(/^(.+):\s+(.+)$/);
          if (!match) throw new Error('invalid_approval');
          append(record, 'Approvals', match[1], match[2], now);
        }
        if (record.kind === 'proposal' && ('done' in flags || replacesCheck)) startConsent(record, now);
        digest = { id, result_rev: record.result_rev };
      } else if (verb === 'lesson') {
        if (!line) throw new Error('empty');
        for (const lesson of input.trim().split(/\r?\n/).filter(line => line.trim())) append(record, 'Lessons', actor, lesson, now);
        digest = { id };
      } else if (verb === 'check-result') {
        const exit = flag(flags, 'exit');
        if (!flags['output-stdin'] || !/^-?\d+$/.test(exit ?? '')) throw new Error('invalid_check_result');
        if (Number(exit) === 0) {
          // Clearing the passed check is what ends the daily run: the record stays open with its
          // result, and a still-set check would re-execute the command on every later wake forever.
          if (record.approver || (record.kind === 'proposal' && decision?.purpose === 'result')) { record.check = null; append(record, 'Progress', 'hermit', `check passed; approver confirmation still required${line ? ' ' + line : ''}`, now); }
          else {
            // The reason is surfaced by every task report, so it carries a bounded proof; the body keeps the full output.
            finish(record, 'check', 'hermit', line ? `check:exit-0: ${clip(line, 200)}` : 'check:exit-0', now);
            if (line) append(record, 'Outcome', 'hermit', line, now);
          }
        } else append(record, 'Progress', 'hermit', `check:exit-${exit} ${line}`, now);
        // A close carries what its announcement needs: which record, and its own chat when it has one.
        digest = { id, closed_by: record.closed_by, result_rev: record.result_rev,
          ...(record.status === 'closed' ? { title: record.title, conversation: record.conversation } : {}) };
      } else if (verb === 'block') {
        const previous = decision ?? (record.decision ? decodeDecision(record.decision) : null);
        keepQuestionPrivate(dir, record);
        const previousGeneration = Math.max(previous?.generation ?? 0, lastGeneration(dir, record.id));
        // `--option` choices become an input decision whose decider is the wait's type. A record with
        // no chat makes it the admin's, since only an admin decision is asked and answered outside a
        // record's own chat.
        const options = (flags.option as string[] | undefined)?.map(label => clean(label.trim()));
        const type = waitType ?? waitingOnFlag(flags);
        const waiting = type === undefined ? undefined : waitingType(record, type);
        if (options && waiting === undefined) throw new Error('missing_waiting_on');
        if (options && !['requester', 'admin', 'maintainer', 'chat'].includes(waiting!)) throw new Error('invalid_waiting_on:requester|admin|maintainer|chat (who picks between the options)');
        const authority = record.conversation === null || waiting === 'admin' || waiting === 'maintainer' ? 'admin' : waiting as 'requester' | 'chat';
        const decisionFlag = options
          ? JSON.stringify({ purpose: 'input', authority, generation: previousGeneration + 1, options })
          : explicit;
        const awaitingConsent = record.kind === 'proposal' && decision?.purpose === 'consent';
        if (awaitingConsent && !decisionFlag) throw new Error('consent_required');
        const next = decisionFlag === undefined ? null : decoded ?? decodeDecision(decisionFlag);
        if (awaitingConsent && next?.purpose !== 'consent') throw new Error('consent_required');
        record.decision = decisionFlag ?? null;
        if (record.kind === 'proposal') {
          if (next?.purpose === 'consent') startConsent(record, now, previous);
          else if (flags['result-stdin']) record.decision = JSON.stringify({ purpose: 'result', authority: 'admin', generation: previousGeneration + 1 });
          else if (!next && waiting === 'agent') throw new Error('invalid_waiting_on');
        }
        if (record.decision !== null) {
          const next = decodeDecision(record.decision);
          record.decision = JSON.stringify({ ...next, generation: Math.max(next.generation, previousGeneration + 1) });
          guardClosesOn(record, next);
        }
        if (flags['result-stdin']) {
          if (!line) throw new Error('empty');
          record.result = input; record.result_rev++; record.result_at = now;
          // A named approver is free text: a member key waits on that member, anything else on the admin.
          record.waiting_on = waiting ?? waitingType(record, record.approver === null ? 'requester' : parseWaitingType(record.approver) ?? 'admin');
          append(record, 'Outcome', actor, line, now);
          digest = { id, listing: 'unconfirmed', result_rev: record.result_rev, waiting_on: record.waiting_on };
        } else {
          if (!flag(flags, 'status-line') || !flag(flags, 'next')) throw new Error('stall_needs_status_and_next');
          if (waiting === undefined) throw new Error('missing_waiting_on');
          // A question waits on its decider; `maintainer` stays, so its next step keeps to the admin route.
          record.waiting_on = options && waiting !== 'maintainer' ? authority : waiting;
          record.stall_at = now; record.stall_status = required(flags, 'status-line'); record.stall_next = required(flags, 'next');
          append(record, 'Progress', actor, stallLine(record), now);
          digest = { id, post_to: { conversation: record.conversation, requester: record.requester }, status_line: record.stall_status, next_step: record.stall_next, ...(options ? { authority } : {}) };
        }
        record.waiting_label = waitingLabelFlag(flags);
        if (record.kind === 'proposal') {
          record.approver = null;
          if (record.decision !== null) { record.waiting_on = decodeDecision(record.decision).authority; record.waiting_label = null; }
        }
        record.waiting_since = now;
        // A worker's result or question ends its hold, so the execution boundary stops
        // reading the record as running without waiting on the resident's hand-back.
        if (report?.author === 'worker' && WORKER_OWNER.test(record.owner)) {
          record.last_worker = record.owner.slice('worker:'.length);
          record.owner = 'resident';
        }
      } else if (verb === 'close') {
        const by = flag(flags, 'by');
        if (by !== 'check' && by !== 'confirmed') throw new Error('invalid_closed_by:check|confirmed');
        const closer = closeActor(flags);
        let reason = line;
        if (by === 'confirmed') {
          if (record.approver && closer !== record.approver) throw new Error('approver_required');
          // A posted result is confirmed against its revision, so an absent flag refuses with the
          // revision to pass; only a value that does not match the record is stale.
          if (record.result && !('result-rev' in flags)) throw Object.assign(new Error('result_rev_required'), { result_rev: record.result_rev });
          if ('result-rev' in flags && (!/^\d+$/.test(flag(flags, 'result-rev') ?? '') || Number(flags['result-rev']) !== record.result_rev)) throw new Error('stale_result');
          if (!reason) throw new Error('empty_reason');
        } else {
          if (record.approver) throw new Error('approver_required');
          const claim = (flags.claim as string[] | undefined)?.[0];
          if (closer.startsWith('duty:') && record.dedupe_key?.startsWith(closer + ':')) reason = closer;
          else if (closer === 'hermit' && claim && record.claims.includes(claim) && heldClaim(dir, claim)) reason = `later:${claim}:held`;
          else throw new Error('check_needs_evidence');
        }
        finish(record, by, closer, reason, now);
        digest = { id, closed_by: by, result_rev: record.result_rev, next_queued: nextQueued(records) };
      } else if (verb === 'cancel') {
        const closer = closeActor(flags);
        if (!line) throw new Error('empty_reason');
        finish(record, 'cancelled', closer, line, now);
        digest = { id, closed_by: 'cancelled', next_queued: nextQueued(records) };
      } else if (verb === 'dismiss') {
        // The operator's terminal drop of an open proposal: it can only cancel, never grant.
        if (record.kind !== 'proposal') throw new Error('not_proposal');
        if (!line) throw new Error('empty_reason');
        const pending = decision?.purpose === 'consent';
        finish(record, 'cancelled', 'operator', pending ? 'Consent declined: ' + line : line, now);
        // Only a pending decline is a response; an accepted proposal already logged its accept.
        if (pending) event = respondedEvent(record.id, 'dismiss');
        progress = false; // a drop is not work on the record, as with `answer --reply no`
        digest = { id, closed_by: 'cancelled', next_queued: nextQueued(records) };
      } else throw new Error('invalid_verb');
    }
    if (!expected && (verb === 'close' || verb === 'check-result')) {
      digest = { ...(digest as object), ...closeLearning(dir, record) };
    }
    // A named approver, a check or a proposal's admin decision still owns closure.
    if (report?.autoClose && HELPER_OWNER.test(report.author) && !ownsItsClosure(record)) {
      const tags = typeof record.tags === 'string' ? JSON.parse(record.tags) as string[] : record.tags;
      if (tags?.includes('auto-close')) finish(record, 'confirmed', report.author, 'Decision-free helper result', now);
    }
    const mirror = checkSet ? mirrorCheck(record, records, now) : null;
    if (mirror) digest = { ...(digest as object), ...mirror.digest };
    let encoded = encodeTask(record);
    if (report) {
      report.store(record);
      encoded = encodeTask(record);
    }
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    // The source is written first: a crash between the writes leaves the helper record without
    // its check, so the same note is retried and the mirror is then a no-op.
    if (mirror?.source) {
      writeFileAtomic(path.join(dir, 'tasks', mirror.source.id + '.md'), encodeTask(mirror.source));
      if (before) noticeTaskChange(dir, before.get(mirror.source.id) ?? null, mirror.source);
    }
    // Counted before the record is visible, so a heartbeat never sees the question without its count.
    if (flags.asked) digest = { ...(digest as object), asked: recordAsked(dir, record) };
    writeFileAtomic(path.join(dir, 'tasks', record.id + '.md'), encoded);
    if (before) noticeTaskChange(dir, before.get(record.id) ?? null, record);
    if (progress && !expected && !report?.author.startsWith('helper:')) bindTaskTurn(dir, record.id);
    if (event && appendEvent(dir, event)) digest = { ...(digest as object), warnings: ['metrics_append_failed'] };
    return digest;
  } finally { releaseLock(lock); }
}

// The trusted server resolves these chat IDs against its paired grants.
const CONNECTOR_CHAT = /^c-g[A-Za-z0-9]{8}$/;
const CONNECTOR_USER = /^g[A-Za-z0-9]{8}$/;
const TASK_NOTIFIER = path.resolve(import.meta.dirname, '../connector-task-event.ts');

export type TaskEvent = { chat_id: string; name: 'task.updated' | 'task.input_required'; data: Record<string, unknown> };

function connectorRecipient(record: Task): { chat: string; source: string } | null {
  const conversation = record.conversation && parseKey(baseChat(record.conversation));
  if (conversation && CONNECTOR_CHAT.test(conversation.chat)) return conversation;
  if (!record.requester.includes(':')) return null;
  const requester = parseKey(record.requester);
  return !requester.thread && CONNECTOR_USER.test(requester.chat) ? { source: requester.source, chat: `c-${requester.chat}` } : null;
}

function connectorQuestion(record: Task, { chat, source }: { chat: string; source: string }): Decision | null {
  const decision = pendingDecision(record);
  if (decision?.authority === 'chat' && record.conversation && baseChat(record.conversation) === `${source}:${chat}`) return decision;
  if (decision?.authority === 'requester' && record.requester === `${source}:${chat.slice(2)}`) return decision;
  return null;
}

function connectorStatus(record: Task, question: Decision | null): string {
  if (record.status === 'closed') return record.closed_by === 'cancelled' ? 'cancelled' : 'completed';
  return question ? 'input_required' : 'working';
}

function spawnTaskNotifier(events: TaskEvent[]): void {
  const child = spawn(process.execPath, [...ISOLATED_BUN, TASK_NOTIFIER, JSON.stringify(events)], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** Hand the write to the connector without waiting for the socket. */
export function noticeTaskChange(dir: string, before: Task | null, after: Task, notify = spawnTaskNotifier): void {
  if (!process.env.HERMIT_CONNECTOR_SOCKET) return;
  try {
    const recipient = connectorRecipient(after);
    const title = recipient && taskView(dir, [`${recipient.source}:${recipient.chat}`])(after)?.title;
    if (!recipient || title === undefined || title === null) return;
    const chat_id = recipient.chat;
    const question = connectorQuestion(after, recipient);
    const previous = before && connectorQuestion(before, recipient);
    const status = connectorStatus(after, question);
    const data = { task_id: after.id, title, status, updated_at: new Date().toISOString() };
    const events: TaskEvent[] = [];
    if (!before || connectorStatus(before, previous) !== status || before.title !== after.title) {
      events.push({ chat_id, name: 'task.updated', data });
    }
    if (question && question.generation !== previous?.generation) {
      const text = (question.purpose === 'result' ? after.result : null) ?? after.stall_status ?? title;
      events.push({ chat_id, name: 'task.input_required', data: { ...data, question: clip(text, 2000), options: question.options ?? ['yes', 'no'] } });
    }
    if (events.length) notify(events);
  } catch {}
}

// One-time rewrite of waits recorded as free text before `waiting_on` became a type. `operator` is
// the admin and a wait with a question takes its decider. Any other text becomes the label of an
// `admin` wait, or of an `agent` wait when it names what holds the browser.
export function migrateWaitingOn(dir: string): { status: 'ok'; migrated: number } {
  const lock = path.join(dir, 'state', 'tasks.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    let migrated = 0;
    for (const record of readTasks(dir)) {
      if (record.status !== 'open' || record.waiting_on === null) continue;
      const raw = record.waiting_on.trim();
      const typed = raw.toLowerCase() === 'operator' ? 'admin' : parseWaitingType(raw);
      let label = record.waiting_label;
      let on: string;
      if (typed !== null) on = waitingType(record, typed);
      else if (record.decision !== null) on = decodeDecision(record.decision).authority;
      else { on = TASK_ID.test(raw) || raw === 'idle-close' ? 'agent' : 'admin'; label ??= clean(raw); }
      if (on === record.waiting_on && label === record.waiting_label) continue;
      record.waiting_on = on;
      record.waiting_label = label;
      writeFileAtomic(path.join(dir, 'tasks', record.id + '.md'), encodeTask(record));
      migrated++;
    }
    return { status: 'ok', migrated };
  } finally { releaseLock(lock); }
}

// One-time rewrite of approval questions that only a paired approver could answer, and of the names rights had.
export function migrateApprovers(dir: string): { status: 'ok'; migrated: number } {
  const lock = path.join(dir, 'state', 'tasks.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    const old = readTasks(dir).flatMap(record => {
      const { authority, rights } = record.decision === null ? {} : JSON.parse(record.decision);
      const approver = authority === 'approver';
      return approver || (Array.isArray(rights) && rights.some(right => currentRight(right) !== right)) ? [{ record, approver }] : [];
    });
    const budget = readDeliveryBudget(dir);
    for (const { record, approver } of old) {
      const decision = decodeDecision(record.decision!);
      const key = `${record.id}:${decision.generation}`;
      // It was asked in the record's own chat, and is still answered there.
      if (approver && record.conversation && budget[key]?.delivered && !budget[key].asked && !recordDecisionAttempts(dir, [key], resolveHermitNowMs(), false, [record.conversation])) throw new Error('lock_unavailable');
      record.decision = JSON.stringify(decision);
      if (record.waiting_on === 'approver') record.waiting_on = 'admin';
      writeFileAtomic(path.join(dir, 'tasks', record.id + '.md'), encodeTask(record));
    }
    return { status: 'ok', migrated: old.length };
  } finally { releaseLock(lock); }
}

/** The agent id of the worker that owns this open record. */
export const workerOf = (record: Task): string | null => record.status === 'open' && WORKER_OWNER.test(record.owner) ? record.owner.slice('worker:'.length) : null;

// A worker that ended while it still owned a record left it without a result. Handing the record
// back makes it the resident's queued work for every reader. With no id, every worker is gone
// (a new process has none).
export function handBackWorkerTasks(dir: string, agentId?: string): string[] {
  const ended = (record: Task) => { const worker = workerOf(record); return worker !== null && (agentId === undefined || worker === agentId); };
  // Most subagents own no record, so records are parsed and the lock is taken only when one does.
  if (!workerOwnsTask(dir, agentId)) return [];
  const lock = path.join(dir, 'state', 'tasks.lock');
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    const now = new Date().toISOString();
    return readTasks(dir).filter(ended).map(record => {
      record.last_worker = workerOf(record);
      record.owner = 'resident';
      append(record, 'Progress', 'hermit', 'Worker ended without a result; handed back to the resident', now);
      writeFileAtomic(path.join(dir, 'tasks', record.id + '.md'), encodeTask(record));
      return record.id;
    });
  } finally { releaseLock(lock); }
}

export function settleReportDelivery(dir: string, id: string, reportId: string, delivery: ReportDelivery): boolean {
  const lock = path.join(dir, 'state', 'tasks.lock');
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    const record = readTasks(dir).find(task => task.id === id);
    if (!record || record.report_id !== reportId) return false;
    record.delivery = delivery;
    writeFileAtomic(path.join(dir, 'tasks', id + '.md'), encodeTask(record));
    return true;
  } finally { releaseLock(lock); }
}

// Records which report the resident already announced, so every notice path announces it once.
// Without a report id it leaves a report under a session watch that holds an unretried follow-up
// to the caller, which judges whether that watch's idle notice must retry first.
export function claimReportReceipt(dir: string, id: string, reportId?: string) {
  if (reportId !== undefined && !REPORT_ID.test(reportId)) throw new Error('invalid_report_id');
  const lock = path.join(dir, 'state', 'tasks.lock');
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  let records: Task[];
  let status: 'claimed' | 'watched';
  let followup: unknown;
  try {
    records = readTasks(dir);
    const record = records.find(task => task.id === id);
    if (!record) throw new Error('not_found');
    if (record.report_id === null) return { status: 'none' };
    if (reportId !== undefined && reportId !== record.report_id) return { status: 'stale', report_id: record.report_id };
    if (record.receipt_report_id === record.report_id) return { status: 'already', report_id: record.report_id };
    const monitors = reportId === undefined ? readJson(path.join(dir, 'state/monitors.runtime.json'))?.monitors : null;
    followup = (Array.isArray(monitors) ? monitors : []).find((entry: any) => entry?.class === 'peer-idle' && entry.followup && entry.retry !== true
      && Array.isArray(entry.records) && entry.records.some((pair: any) => pair?.record === id))?.followup;
    status = followup ? 'watched' : 'claimed';
    if (status === 'claimed') {
      record.receipt_report_id = record.report_id;
      writeFileAtomic(path.join(dir, 'tasks', id + '.md'), encodeTask(record));
    }
  } finally { releaseLock(lock); }
  const row = listTasks(dir, { all: true, id, 'with-decisions': true }, records).rows[0];
  return status === 'watched' ? { status, row, followup } : { status, row };
}

// `delegation` carries the configured model and effort for the worker this open usually precedes.
function openDigest(dir: string, record: Task, records: Task[], created: boolean) {
  return { id: record.id, handle: record.handle, created, open_count: records.filter(r => r.status === 'open').length, queued: taskListing(record, records).includes('queued'), delegation: readSettledConfig(dir).delegation };
}
export function taskListing(record: Task, records: Task[], shared = false): string[] {
  const labels: string[] = [];
  if (record.status === 'closed') return ['closed'];
  if (record.due && Date.parse(record.due) < Date.now()) labels.push('late');
  // An approved result whose outcome a check still has to observe needs nothing from anyone;
  // a named approver still confirms in words, so that record stays unconfirmed.
  if (record.result) labels.push(record.check && !record.waiting_on && !record.approver ? 'finishing' : 'unconfirmed');
  else if (record.waiting_on) labels.push(waitingText(record));
  if (isRunnable(record, records) && records.some(r => isRunnable(r, records) && (r.opened_at < record.opened_at || r.opened_at === record.opened_at && r.id < record.id))) labels.push('queued');
  if (shared) labels.push('shared');
  return labels.length ? labels : ['open'];
}

// The newer of a stall and a result is what a waiting record waits on now.
export function latestWaitIsStall(record: Task): boolean {
  return record.stall_at !== null && (!record.result_at || Date.parse(record.stall_at) > Date.parse(record.result_at));
}

// Open work nobody waits on, whether the resident, a worker or a helper runs it.
function isInProgress(record: Task): boolean {
  return record.status === 'open' && !record.result && !record.waiting_on;
}
// A source task whose work a helper holds under its `helper:<id>` record waits on that record, not the queue.
export function isRunnable(record: Task, records: Task[]): boolean {
  return isInProgress(record) && record.owner === 'resident'
    && !records.some(r => r.status === 'open' && r.dedupe_key === `helper:${record.id}`);
}
// The resident's first runnable record, else the first one a worker or helper runs.
export function currentWork(records: Task[]): Task | null {
  return records.find(r => isRunnable(r, records)) ?? records.find(isInProgress) ?? null;
}
function nextQueued(records: Task[]) {
  const next = records.find(r => isRunnable(r, records));
  return next ? { id: next.id, handle: next.handle, title: next.title } : null;
}
function checkFlag(flags: TaskFlags): string | null {
  const value = flag(flags, 'check');
  return !value || ['null', 'none', 'clear'].includes(value) ? null : value;
}

export function eligibleHelper(dir: string, conversation: string | null, folder: string) {
  try { if (conversation !== null) checkKey(conversation); } catch { throw new Error('invalid_conversation'); }
  const chatOf = (key: string | null) => key === null ? null : baseChat(key);
  const chat = chatOf(conversation);
  const records = readTasks(dir);
  const newestFirst = (a: Task, b: Task) =>
    Date.parse(b.closed_at ?? b.opened_at) - Date.parse(a.closed_at ?? a.opened_at) || b.id.localeCompare(a.id);
  let candidate: Task | undefined;
  for (const record of records) {
    if (!HELPER_OWNER.test(record.owner) || chatOf(record.conversation) !== chat) continue;
    if (!candidate || newestFirst(record, candidate) < 0) candidate = record;
  }
  const refused = (reason: string) => ({ status: 'not_eligible', reason });
  if (!candidate) return refused('no_helper_in_chat');
  const progress = candidate.body.match(/^## Progress\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';
  const handoffs = [...progress.matchAll(/\bHanded to helper ([A-Za-z0-9._-]+) \(([A-Za-z0-9-]{8,})\)/g)];
  const handoff = handoffs.at(-1);
  if (!handoff || 'helper:' + handoff[1] !== candidate.owner) return refused('missing_handoff');
  const bgId = handoff[2].slice(0, 8);
  const account = candidate.account === null ? null : accountFor(dir, candidate.account);
  if (candidate.account !== null && !account) return refused('unknown_account');
  const state = readHelperJob(bgId, account?.config_dir);
  if (!state) return refused('job_state_unreadable');
  const jobFolder = state.worktreePath ?? state.cwd;
  if (typeof jobFolder !== 'string' || path.resolve(jobFolder) !== path.resolve(folder)) return refused('different_folder');
  if (records.some(record => record.owner === candidate.owner && isInProgress(record))) return refused('helper_busy');
  return { eligible: true, helper: candidate.owner, bg_id: bgId, account: candidate.account };
}

// Startup needs the current report even when its task closed before the send.
function recoverReports(dir: string, records: Task[], limit: number) {
  const now = resolveHermitNowMs();
  const folder = path.join(dir, 'helper-reports');
  const pending = records.flatMap(({ id, report_id, receipt_report_id, delivery, conversation }) => {
    if (delivery !== 'pending' || !conversation || !report_id || report_id === receipt_report_id) return [];
    try {
      if (!fs.lstatSync(folder).isDirectory()) return [];
      const file = fs.lstatSync(path.join(folder, report_id + '.md'));
      if (!file.isFile() || file.mtimeMs > now || now - file.mtimeMs > 7 * 86400000) return [];
      return [{ id, report_id, conversation, stored_at: file.mtime.toISOString() }];
    } catch { return []; } // A missing report must not break the open inventory.
  }).sort((a, b) => a.stored_at.localeCompare(b.stored_at));
  return { recovery: pending.slice(0, limit), recovery_omitted: Math.max(0, pending.length - limit) };
}

export function listTasks(dir: string, flags: TaskFlags = {}, records = readTasks(dir)) {
  const owner = flag(flags, 'owner');
  const dedupePrefix = flag(flags, 'dedupe-prefix');
  const ownerPrefix = owner === 'worker:*' || owner === 'helper:*' ? owner.slice(0, -1) : null;
  if (owner && !ownerPrefix && !validOwner(owner)) throw new Error('invalid_owner');
  const limit = flags.limit === undefined ? 20 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('invalid_limit');
  const selected = records.filter(r => (!flags.all || flags.open ? r.status === 'open' : true)
    && (!owner || (ownerPrefix ? r.owner.startsWith(ownerPrefix) : r.owner === owner))
    && (!flags['with-check'] || !!r.check)
    && (dedupePrefix === undefined || r.dedupe_key?.startsWith(dedupePrefix))
    && ['conversation', 'requester', 'handle', 'id', 'dedupe-key'].every(key => !flag(flags, key) || r[key === 'dedupe-key' ? 'dedupe_key' : key as 'id'] === flag(flags, key)));
  const rows = selected.slice(0, limit).map(r => ({ id: r.id, handle: r.handle, dedupe_key: r.dedupe_key, kind: r.kind, decision: r.decision, approved_rev: r.approved_rev, approved_by: r.approved_by, source: r.source, category: r.category, tags: r.tags, listing: taskListing(r, records), requester: r.requester, title: r.title, due: r.due, result_rev: r.result_rev, report_id: r.report_id, report_kind: r.report_kind, delivery: r.delivery, ...(flags['with-decisions'] ? { receipt_report_id: r.receipt_report_id, next_step: r.stall_next, ...reportSummary(dir, r.report_id), ...reportAttachments(dir, r.report_id) } : {}), owner: r.owner, account: r.account, last_worker: r.last_worker, delegated: r.delegated, result: r.result === null ? null : clip(r.result.split(/\r?\n/).find(line => line.trim()) ?? '', 200), result_len: r.result?.length ?? 0, waiting_on: r.waiting_on, waiting_label: r.waiting_label, closed_by: r.closed_by, check: r.check, conversation: r.conversation, card_chat_id: r.card_chat_id, card_message_id: r.card_message_id }));
  const recovery = flags['recover-reports'] && !flags.chat && !flags.user ? recoverReports(dir, records, limit) : {};
  return { rows, total: selected.length, omitted: selected.length - rows.length, ...recovery, execution: readExecution(dir, { registryFallback: true }) };
}

export type BoundaryReason = 'execution-not-idle' | 'stale-identity' | 'idle-too-fresh' | 'worker-running' | 'registry-busy' | 'under-token-floor';
export function passesExecutionBoundary(dir: string, options: { minTokens?: number } = {}): { ok: true } | { ok: false; reason: BoundaryReason } {
  const execution = readExecution(dir);
  if (execution.state !== 'idle') return { ok: false, reason: 'execution-not-idle' };
  const runtime = readJson(path.join(dir, 'state/runtime.json'));
  if (!execution.cc_session_id || execution.cc_session_id !== runtime?.cc_session_id) return { ok: false, reason: 'stale-identity' };
  if (!execution.at || Date.now() - Date.parse(execution.at) < 60000) return { ok: false, reason: 'idle-too-fresh' };
  // A worker holds its record only while Claude Code still lists it as a running subagent:
  // an owner left behind by a worker that ended without handing back must not block for good.
  const running = new Set(runningSubagentIds(dir));
  if (running.size && readTasks(dir).some(r => running.has(workerOf(r) ?? ''))) return { ok: false, reason: 'worker-running' };
  const resident = findResident(runtime, runtime?.config_dir);
  if (resident && !['idle', 'shell'].includes(resident.status)) return { ok: false, reason: 'registry-busy' };
  if (options.minTokens !== undefined) {
    const entry = readTaskCostRows(dir).findLast(row => isOwnTurn(row, execution.cc_session_id!));
    // A row observed before the last reset describes a context compaction or a clear already shrank.
    const observedAt: string = entry?.observed_at ?? entry?.timestamp ?? '';
    const stale = !!observedAt && !!runtime?.last_context_reset_at && observedAt < runtime.last_context_reset_at;
    if (!entry || stale || compactibleTokens(entry, readContextSurface(dir)?.surface_upper_bound_tokens ?? null) < options.minTokens) return { ok: false, reason: 'under-token-floor' };
  }
  return { ok: true };
}
interface Binding { cc_session_id: string; task_ids: string[]; at: string; turn_id: string | null }
function readBinding(dir: string): Binding | null {
  const raw = readJson(path.join(dir, 'state/task-turn.json'));
  return raw && typeof raw.cc_session_id === 'string' && iso(raw.at ?? '') && Array.isArray(raw.task_ids) && raw.task_ids.length && raw.task_ids.every((id: unknown) => typeof id === 'string' && TASK_ID.test(id)) ? raw : null;
}
export function bindTaskTurn(dir: string, id: string): void {
  const execution = readExecution(dir);
  if (!execution.cc_session_id) return;
  const previous = readBinding(dir);
  const rows = readTaskCostRows(dir);
  const last = rows.filter(r => !r.subagent && r.cc_session_id === execution.cc_session_id).at(-1);
  const keep = previous && previous.cc_session_id === execution.cc_session_id && Date.now() - Date.parse(previous.at) <= HOUR && (!last?.observed_at || previous.at > last.observed_at);
  const taskIds = keep ? [...previous.task_ids] : [];
  if (!taskIds.includes(id)) taskIds.push(id);
  writeFileAtomic(path.join(dir, 'state/task-turn.json'), JSON.stringify({ cc_session_id: execution.cc_session_id, task_ids: taskIds, at: keep ? previous.at : new Date().toISOString(), turn_id: execution.turn_id }) + '\n');
}
export type Bucket = 'tasks' | 'conversation' | 'duties';
export interface TaskAttribution { task_id: string | null; task_ids?: string[]; bucket: Bucket; attribution: 'binding' | 'dispatch' | 'source'; binding_at?: string }
export const costBucket = (row: { bucket?: Bucket }): Bucket => row.bucket ?? 'conversation';
export function resolveTaskAttribution(dir: string, session: string, source: string, lastObserved: string | null): TaskAttribution {
  const binding = readBinding(dir);
  if (binding && Date.now() - Date.parse(binding.at) > HOUR) {
    try { fs.unlinkSync(path.join(dir, 'state/task-turn.json')); } catch {}
  } else if (binding && binding.cc_session_id === session && (!lastObserved || binding.at > lastObserved)) {
    return { task_id: binding.task_ids[0], ...(binding.task_ids.length > 1 ? { task_ids: binding.task_ids } : {}), bucket: 'tasks', attribution: 'binding', binding_at: binding.at };
  }
  return { task_id: null, bucket: source === 'heartbeat' || source.startsWith('routine:') ? 'duties' : 'conversation', attribution: 'source' };
}
export function consumeTaskBinding(dir: string, attribution: TaskAttribution): void {
  if (attribution.attribution !== 'binding') return;
  const lock = path.join(dir, 'state/tasks.lock');
  if (!acquireLockWithWait(lock, 2000)) return;
  try {
    const binding = readBinding(dir);
    if (binding?.at === attribution.binding_at) fs.unlinkSync(path.join(dir, 'state/task-turn.json'));
  } catch { /* already consumed */ } finally { releaseLock(lock); }
}
export function readTaskCostRows(dir: string): any[] {
  try { return fs.readFileSync(costLogPath(dir), 'utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }); } catch { return []; }
}
export function dispatchTaskAttribution(dir: string, rows: any[], session: string, boundary: string): TaskAttribution {
  const row = rows.filter(r => !r.subagent && r.cc_session_id === session && r.observed_at >= boundary).sort((a, b) => a.observed_at.localeCompare(b.observed_at))[0];
  if (row) return { task_id: row.task_id ?? null, ...(row.task_ids ? { task_ids: row.task_ids } : {}), bucket: costBucket(row), attribution: 'dispatch' };
  const binding = readBinding(dir);
  if (binding && binding.cc_session_id === session && binding.at >= boundary && Date.now() - Date.parse(binding.at) <= HOUR) return { task_id: binding.task_ids[0], ...(binding.task_ids.length > 1 ? { task_ids: binding.task_ids } : {}), bucket: 'tasks', attribution: 'dispatch' };
  return { task_id: null, bucket: 'conversation', attribution: 'dispatch' };
}
export interface PersonTasks { identity: string; name: string | null; promised: TaskSummary[]; late: TaskSummary[]; waiting: TaskSummary[] }
interface TaskSummary { id: string; handle: string; title: string; due: string | null; cost_usd: number; listing: string[] }
export function taskStandup(dir: string, days = 7, records = readTasks(dir)) {
  const timezone = readConfigOrNull(dir)?.timezone ?? 'UTC';
  const from = todayYMD(timezone, new Date(Date.now() - days * 86400000));
  const to = todayYMD(timezone);
  const totals: Record<string, number> = {};
  let preUpgrade = false;
  if (days <= BY_TASK_RETENTION_DAYS) {
    const index = readCostIndex(costIndexPath(dir)) ?? computeIndex(costLogPath(dir), timezone);
    for (const [id, buckets] of Object.entries(index.by_task) as [string, Record<string, { cost: number }>][]) {
      totals[id] = Object.entries(buckets).reduce((sum, [date, bucket]) => sum + (date >= from && date <= to ? bucket.cost : 0), 0);
    }
  } else {
    for (const row of readTaskCostRows(dir)) {
      const at = new Date(row.timestamp ?? row.observed_at);
      if (!Number.isFinite(at.getTime())) continue;
      const date = todayYMD(timezone, at);
      if (date < from || date > to) continue;
      if (!row.bucket) preUpgrade = true;
      for (const share of allocateTaskShares(row)) totals[share.task_id] = (totals[share.task_id] ?? 0) + share.cost;
    }
  }
  const people = new Map<string, PersonTasks>();
  const person = (identity: string, name: string | null = null) => {
    if (!people.has(identity)) people.set(identity, { identity, name, promised: [], late: [], waiting: [] });
    const p = people.get(identity)!;
    if (name) p.name = name;
    return p;
  };
  for (const record of records.filter(r => r.status === 'open').sort((a, b) => (a.due ?? 'z').localeCompare(b.due ?? 'z'))) {
    const listing = taskListing(record, records);
    const summary = { id: record.id, handle: record.handle, title: record.title, due: record.due, cost_usd: totals[record.id] ?? 0, listing };
    const p = person(record.requester, record.requester_name);
    p.promised.push(summary);
    if (listing.includes('late')) p.late.push(summary);
    if (record.waiting_on) person(waitingParty(record)!).waiting.push(summary);
  }
  return { by_person: [...people.values()].sort((a, b) => a.identity.localeCompare(b.identity)), closed: Object.fromEntries(['check', 'confirmed', 'cancelled'].map(by => [by, records.filter(r => r.closed_by === by && r.closed_at && todayYMD(timezone, new Date(r.closed_at)) >= from).map(r => ({ id: r.id, handle: r.handle, title: r.title, cost_usd: totals[r.id] ?? 0 }))])), pre_upgrade: preUpgrade, execution: readExecution(dir, { registryFallback: true }) };
}
/** Open work as startup context shows it. `hidden` names questions kept on the host: that context is every chat's. */
export function startupTasks(dir: string, records = readTasks(dir), rows = 4): string[] {
  const list = listTasks(dir, {}, records);
  return [
    `Open tasks: ${list.total}`,
    ...list.rows.slice(0, rows).map(r => `${r.id} ${r.handle} ${r.listing.join(', ')} ${r.requester} ${r.due ?? '-'}`),
  ];
}

export function deriveDuties(dir: string): { name: string; last_run: string | null; last_verdict: string | null; scope?: string }[] {
  const metrics = path.join(dir, 'state/routine-metrics.jsonl');
  const names = new Set<string>();
  const config = readSettledConfig(dir);
  for (const routine of config.routines) if (typeof routine?.id === 'string') names.add(routine.id);
  const rows: ReturnType<typeof deriveDuties> = [...names].sort().map(name => ({ name: `routine:${name}`, last_run: lastRoutineFire(metrics, name), last_verdict: lastRoutineEvent(metrics, name) }));
  const alert = readAlertState(path.join(dir, 'state/alert-state.json'));
  const value = alert.kind === 'ok' ? alert.value : null;
  const valid = value && value.alerts && typeof value.alerts === 'object' && !Array.isArray(value.alerts) && typeof value.total_ticks === 'number';
  const active = valid ? Object.values(value.alerts).filter((entry: any) => !entry.suppressed && !entry.resolved_at).length : 0;
  rows.push({ name: 'heartbeat', last_run: valid ? value.last_clean_eval_at ?? null : null, last_verdict: !valid || value.last_clean_eval_at === null ? 'frozen' : active ? `findings:${active}` : 'ok' });
  const watchDuties = readJson(path.join(dir, 'state/watch-duties.json'));
  for (const watch of config.monitors) {
    if (watch?.enabled !== true) continue;
    const duty = watchDuties?.watches?.[watch.id];
    rows.push({ name: `watch:${watch.id}`, last_run: duty?.last_event_at ?? null, last_verdict: duty?.last_verdict ?? null, scope: 'since session start' });
  }
  const registry = readJson(path.join(dir, 'state/monitors.runtime.json'));
  for (const watch of registry?.monitors ?? []) rows.push({ name: `watch:${watch.id}`, last_run: watch.last_event_at ?? null, last_verdict: watch.last_verdict ?? null, scope: 'since session start' });
  return rows;
}
// A watch event's duty record, built from its fixed shape so the requester, dedupe key and
// decision-free wait never come from the model. The prepared step rides in the event's notice.
export function openWatchDuty(dir: string, id: string, flags: TaskFlags): unknown {
  if (readSettledConfig(dir).tasks.duties_open_records === false) return { status: 'skipped', reason: 'duty_records_off' };
  const [event, title, done, next] = ['event', 'title', 'done', 'next'].map(name => required(flags, name));
  const open: TaskFlags = { requester: 'duty:watch', title, done, 'dedupe-key': `duty:watch:${id}:${event}`, 'waiting-on': 'admin', 'status-line': flag(flags, 'status-line') ?? title, next };
  const due = flag(flags, 'due');
  if (due !== undefined) open.due = due;
  return mutateTask(dir, 'open', undefined, open, '');
}
// A heartbeat finding's duty record, from the same fixed shape. Given the notice text, the record is
// opened with the admin's yes or no question already on it, resuming the duty procedure under its own
// id, in one write; the caller sends that question's one notice. An open record for the finding is
// returned as is.
export function openHeartbeatDuty(dir: string, key: string, flags: TaskFlags, client?: string): { id: string; created: boolean } | { status: 'skipped'; reason: string } {
  const [title, done, next] = ['title', 'done', 'next'].map(name => required(flags, name));
  const options = client === undefined ? [] : [required(flags, 'yes'), required(flags, 'no')];
  if (client !== undefined) {
    if (options[0].toLowerCase() === options[1].toLowerCase()) throw new Error('invalid_options');
    if (!client) throw new Error('missing_client');
  }
  if (readSettledConfig(dir).tasks.duties_open_records === false) return { status: 'skipped', reason: 'duty_records_off' };
  const open: TaskFlags = { requester: 'duty:heartbeat', title, done, 'dedupe-key': `duty:heartbeat:${key}`, 'waiting-on': 'admin',
    'status-line': 'status-line' in flags ? required(flags, 'status-line') : title, next };
  const question = client === undefined ? undefined
    : (id: string) => JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options, resume: `/hermitd:heartbeat duty ${id} --answer {answer}` });
  return mutateTask(dir, 'open', undefined, open, '', false, null, undefined, undefined, question) as { id: string; created: boolean };
}
export function recordWatchDuty(dir: string, id: string, verdict: string): void {
  const configured = readSettledConfig(dir).monitors.some((watch: any) => watch?.id === id);
  const file = path.join(dir, configured ? 'state/watch-duties.json' : 'state/monitors.runtime.json');
  const lock = file + '.lock';
  if (!acquireLockWithWait(lock, 2000)) throw new Error('lock_unavailable');
  try {
    const registry = readJson(file) ?? (configured ? { watches: {} } : null);
    if (configured) registry.watches[id] ??= {};
    const watch = configured ? registry.watches[id] : registry?.monitors?.find((entry: any) => entry.id === id);
    if (!watch) throw new Error('watch_not_found');
    watch.last_event_at = new Date().toISOString();
    watch.last_verdict = clean(verdict);
    writeFileAtomic(file, JSON.stringify(registry) + '\n');
  } finally { releaseLock(lock); }
}
