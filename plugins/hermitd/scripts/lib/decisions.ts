// Pending decisions and their confirmed-delivery budget. Reads fail closed.
import fs from 'node:fs';
import path from 'node:path';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { MAINTAINER_NEXT, readTaskInventory, readTasks, decodeDecision, pendingDecision, type Task, type Decision } from './tasks';
import { accessPolicy, destinationsFor, isPerson, membersOnly } from './access';
import { audienceVisible, closedChats, questionPolicy, recallScope } from './channel-auth';
import { readSettledConfig } from './config-read';
import { cachedThreadParent } from './channel-chats';
import { coversChat, parseKey } from './conversation-key';
import { clip } from './sanitize';
/** `host`: no chat gets this question, so it waits on the host and no view a chat can read names it. */
export type PendingDecision = { task: Task; decision: Decision; delivered: number; attempted_at: string | null; host: boolean };
/**
 * A budget entry is a bare confirmed-delivery count, or that count with the last attempt stamp. `asked` names the chats
 * that got the question. `seen_in` is set once another wait replaced it on the record: the only chats that may still see
 * it, none for a question the host alone had. `titled`: the record's title was that question;
 * `stall_at`: the record's stall line was.
 */
export type BudgetEntry = { delivered: number; attempted_at: string | null; told?: true; asked?: string[]; seen_in?: string[]; titled?: true; stall_at?: string };
const keyList = (value: unknown): value is string[] => Array.isArray(value) && value.every(key => typeof key === 'string');
export const DECISION_ATTEMPT_INTERVAL_MS = 24 * 3600000;
const validCount = (count: unknown): count is number => Number.isInteger(count) && Number(count) >= 0 && Number(count) <= 2;
export function readDeliveryBudget(dir: string): Record<string, BudgetEntry> {
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'decision-deliveries.json'), 'utf8')); }
  catch (error: any) { if (error.code === 'ENOENT') return {}; throw error; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_decision_budget');
  const out: Record<string, BudgetEntry> = {};
  for (const [key, entry] of Object.entries(value as Record<string, any>)) {
    if (validCount(entry)) { out[key] = { delivered: entry, attempted_at: null }; continue; }
    if (!entry || typeof entry !== 'object' || !validCount(entry.delivered) || (entry.attempted_at !== null && typeof entry.attempted_at !== 'string')) throw new Error('invalid_decision_budget');
    out[key] = { delivered: entry.delivered, attempted_at: entry.attempted_at, ...(entry.told === true && { told: true as const }),
      ...(keyList(entry.asked) && { asked: entry.asked }), ...(keyList(entry.seen_in) && { seen_in: entry.seen_in }), ...(entry.titled === true && { titled: true as const }), ...(typeof entry.stall_at === 'string' && { stall_at: entry.stall_at }) };
  }
  return out;
}
/** A delivery attempt is due: a chat gets it, budget unspent and no attempt in the last 24h. */
export function deliveryDue(row: PendingDecision, nowMs: number): boolean {
  if (row.host || row.delivered >= 2) return false;
  const last = row.attempted_at ? Date.parse(row.attempted_at) : NaN;
  return isNaN(last) || nowMs - last >= DECISION_ATTEMPT_INTERVAL_MS;
}
export function pendingDecisions(dir: string): { ok: true; records: PendingDecision[] } | { ok: false } {
  const inventory = readTaskInventory(dir);
  if (!inventory.ok) return { ok: false };
  try {
    const budget = readDeliveryBudget(dir);
    const onHost = hostQuestions(dir);
    return { ok: true, records: inventory.records.filter(task => task.status === 'open' && task.waiting_on !== null && task.decision !== null).map(task => {
      const decision = decodeDecision(task.decision!);
      const entry = budget[`${task.id}:${decision.generation}`];
      return { task, decision, delivered: entry?.delivered ?? 0, attempted_at: entry?.attempted_at ?? null, host: onHost(task, decision) };
    }) };
  } catch { return { ok: false }; }
}

/** The entry after one more try: a delivery when a chat got the question, and which chats have it. */
export const afterAttempt = (entry: BudgetEntry | undefined, nowMs: number, landed: boolean, asked: string[] = []): BudgetEntry => ({
  ...entry, delivered: Math.min(2, (entry?.delivered ?? 0) + Number(landed)), attempted_at: new Date(nowMs).toISOString(),
  ...(asked.length && { asked: [...new Set([...entry?.asked ?? [], ...asked])] }),
});

/** Stamp attempts on these decisions; `landed` also counts one delivery for each, in the chats `asked` names. */
export function recordDecisionAttempts(dir: string, keys: string[], nowMs: number, landed = false, asked: string[] = []): boolean {
  const lock = path.join(dir, 'state', 'decision-deliveries.lock');
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    if (!acquireLockWithWait(lock, 2000)) return false;
  } catch { return false; }
  try {
    const budget = readDeliveryBudget(dir);
    for (const key of keys) budget[key] = afterAttempt(budget[key], nowMs, landed, asked);
    writeFileAtomic(path.join(dir, 'state', 'decision-deliveries.json'), JSON.stringify(budget) + '\n');
    return true;
  } catch { return false; }
  finally { releaseLock(lock); }
}

/** Take the one line the chat a question came up in gets, or give it back (`told` false) when it did not land. False when another send has it. */
export function claimOriginLine(dir: string, key: string, told = true): boolean {
  const lock = path.join(dir, 'state', 'decision-deliveries.lock');
  if (!acquireLockWithWait(lock, 2000)) return false;
  try {
    const budget = readDeliveryBudget(dir);
    if ((budget[key]?.told === true) === told) return false;
    const { told: _, ...entry } = budget[key] ?? { delivered: 0, attempted_at: null };
    budget[key] = told ? { ...entry, told } : entry;
    writeFileAtomic(path.join(dir, 'state', 'decision-deliveries.json'), JSON.stringify(budget) + '\n');
    return true;
  } finally { releaseLock(lock); }
}

/**
 * A settings question the old home chat could not see stays on the host, and so does one the conversion found
 * waiting. Until the lab picks a route for operating questions, a chat that never got them does not start to.
 */
export function heldOnHost(config: unknown, task: Pick<Task, 'id' | 'conversation' | 'dedupe_key'>, generation?: number): boolean {
  const { record } = accessPolicy(config);
  if (generation !== undefined && record.held_questions.includes(`${task.id}:${generation}`)) return true;
  const hold = record.settings_hold;
  if (!hold || !task.conversation || !task.dedupe_key?.startsWith('settings:')) return false;
  return task.conversation !== `${hold.source}:${hold.home}` && !hold.shared.includes(task.conversation)
    && !(hold.channel_wide && parseKey(task.conversation).source === hold.source);
}

/** The chats an admin question is meant for. */
export function chosenChats(dir: string): (task: Task, decision: Decision) => string[] {
  const config = readSettledConfig(dir);
  const { chats } = destinationsFor(config, questionPolicy(dir, config), 'operator_question');
  return (task, decision) => heldOnHost(config, task, decision.generation) ? []
    : chats.map(chat => chat.key).filter(key => !membersOnly(config, parseKey(key).source)
      && !(task.conversation && closedChats(config, dir, key)?.(task.conversation)));
}

/**
 * The chats an admin question was really asked in, which are the only ones where a reply answers it: those a send or the
 * agent's own reply reached, and a chosen chat it came up in. A delivery counted before chats were kept went to the chosen ones.
 */
export function askedIn(dir: string, budget = readDeliveryBudget(dir)): (task: Task, decision: Decision) => string[] {
  const config = readSettledConfig(dir);
  const chosen = chosenChats(dir);
  return (task, decision) => {
    const entry = budget[`${task.id}:${decision.generation}`];
    if (entry?.asked) return entry.asked.filter(key => !membersOnly(config, parseKey(key).source));
    const chats = chosen(task, decision);
    return entry?.delivered ? chats : chats.filter(key => partOf(dir, key, task.conversation));
  };
}

/** Is a conversation this chat, or a public thread of it? */
function partOf(dir: string, chat: string, conversation: string | null): boolean {
  if (conversation === null) return false;
  const { source, chat: id } = parseKey(conversation);
  const parent = cachedThreadParent(dir, source, id);
  return coversChat(chat, conversation) || (parent !== null && coversChat(chat, `${source}:${parent}`));
}

/** Whether a question waits on the host alone: an admin question no chat of the lab gets. A chat that is only unreachable still counts as one. */
export function hostQuestions(dir: string): (task: Task, decision: Decision) => boolean {
  const config = readSettledConfig(dir);
  const { closed } = destinationsFor(config, questionPolicy(dir, config), 'operator_question');
  const chosen = chosenChats(dir);
  return (task, decision) => decision.authority === 'admin' && (heldOnHost(config, task, decision.generation) || (!closed.length && !chosen(task, decision).length));
}

/** A record whose title is itself the admin question, not the work a person asked for. */
const titleAsks = (task: Task): boolean => !isPerson(task.requester) || task.stall_status === null;

/** An approved proposal is the agent's own work from then on. One closed any other way than cancelled was approved. */
const approved = (task: Task): boolean => task.approved_rev !== null || (task.kind === 'proposal' && task.status === 'closed' && task.closed_by !== 'cancelled');

/** The admin question a record carries, waiting or answered. */
function adminQuestion(task: Task): Decision | null {
  const decision = task.decision === null ? null : decodeDecision(task.decision);
  return decision?.authority !== 'admin' || (decision.purpose === 'consent' && approved(task)) ? null : decision;
}

/**
 * Who reads a view: everyone in these chats at once (none: people no chat stands for), the agent's own session and the
 * lab's full page, whoever may recall everything, or someone at the host.
 */
export type Readers = string[] | 'agent' | 'recall_all' | 'host';

/** A section's entries as empty lines, so the line numbers of the rest still match the file. */
const blankSection = (body: string, name: string): string =>
  body.replace(new RegExp(`(^## ${name}\\n)([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'gm'), (_, heading: string, entries: string) => heading + entries.replace(/[^\n]+/g, ''));

/** A maintainer wait's next step is for the chats that get operating questions. The requester's chat reads only the status line. */
function withoutRepair(task: Task): Task {
  const line = task.stall_next === null ? null : MAINTAINER_NEXT + task.stall_next;
  if (task.waiting_on !== 'maintainer' && !task.body.includes(MAINTAINER_NEXT)) return task;
  // A record written before the marker existed carries the plain form while it waits.
  const plain = task.waiting_on === 'maintainer' && task.stall_next ? `; next: ${task.stall_next}` : null;
  const body = task.body.split('\n').map(text => {
    const at = text.indexOf(MAINTAINER_NEXT);
    return at >= 0 ? text.slice(0, at) : plain && text.endsWith(plain) ? text.slice(0, -plain.length) : text;
  }).join('\n');
  return { ...task, body, ...((task.waiting_on === 'maintainer' || (line && task.body.includes(line))) && { stall_next: null }) };
}

/**
 * What these readers may see of a task, in every state: the one rule for every brief, page, search and status. An admin
 * question belongs to the chats that got it, and to those the lab lets read them (`recall_all`, `shared_chats`,
 * `isolate_chats` off). Elsewhere a record that is only the question is null, and work a person asked for keeps its
 * title but not the question's text, choices, answer or how it ended. Which chats see the work at all is its audience, checked by the caller.
 */
export function taskView(dir: string, readers: Readers): (task: Task) => Task | null {
  if (readers === 'host') return task => task;
  let budget: Record<string, BudgetEntry> = {};
  try { budget = readDeliveryBudget(dir); } catch { /* unreadable: no question counts as asked anywhere */ }
  const past = new Map<string, BudgetEntry[]>();
  const generation = (key: string) => Number(key.slice(key.lastIndexOf(':') + 1));
  for (const [key, entry] of Object.entries(budget).sort(([a], [b]) => generation(a) - generation(b))) {
    const id = key.slice(0, key.lastIndexOf(':'));
    if (entry.seen_in) past.set(id, [...past.get(id) ?? [], entry]);
  }
  const asked = askedIn(dir, budget);
  const onHost = hostQuestions(dir);
  const config = readSettledConfig(dir);
  const chosen = chosenChats(dir);
  const scopes: { reader: string | null; scope: Record<string, any> }[] = readers === 'agent' ? []
    : readers === 'recall_all' ? [{ reader: null, scope: { all: true, closed: closedChats(config, dir) } }]
    : readers.map(reader => ({ reader, scope: recallScope(config, parseKey(reader).source, parseKey(reader).chat, dir) }));
  // `meant`: where a question no chat has yet is headed, so a reader of everything still never reads a private chat's.
  const got = (chats: string[], meant: string[] = []) => readers === 'agent' ? chats.length > 0
    : scopes.length > 0 && scopes.every(({ reader, scope }) => {
      const from = scope.all && !chats.length ? meant : chats;
      return (scope.all && !from.length) || from.some(chat => (reader !== null && partOf(dir, chat, reader)) || audienceVisible(scope, chat));
    });
  const repairs = destinationsFor(config, questionPolicy(dir, config), 'operator_question').chats.map(chat => chat.key).filter(key => !membersOnly(config, parseKey(key).source));
  const repairShown = readers === 'agent' || got(repairs);
  return record => {
    const task = repairShown ? record : withoutRepair(record);
    const decision = adminQuestion(task);
    const replaced = past.get(task.id) ?? [];
    if (!decision && !replaced.length) return task;
    const here = decision ? asked(task, decision) : [];
    const shown = !decision || got(here, chosen(task, decision)) || (readers === 'agent' && pendingDecision(task) !== null && !onHost(task, decision));
    // The title is the first question the record carried, whatever was asked on it since and wherever.
    const first = replaced.find(entry => entry.titled);
    const titleShown = approved(task) || (first ? got(first.seen_in!) : !decision || !titleAsks(task) || shown);
    if (!titleShown) {
      const asks = first && decision && shown && !replaced.some(entry => entry.stall_at === task.stall_at) ? task.stall_status : null;
      return asks === null ? null : { ...task, title: asks, summary: '', body: ['Progress', 'Decisions', 'Outcome'].reduce(blankSection, task.body) };
    }
    if (shown && replaced.every(entry => got(entry.seen_in!))) return task;
    const body = ['Progress', 'Decisions', ...(shown ? [] : ['Outcome'])].reduce(blankSection, task.body);
    const line = shown && !replaced.some(entry => entry.stall_at === task.stall_at && !got(entry.seen_in!));
    return line ? { ...task, body } : shown ? { ...task, body, stall_status: null, stall_next: null } : { ...task, body, decision: null, stall_status: null, stall_next: null, waiting_label: null, closed_reason: null };
  };
}

/** The records these readers may see, each as they may see it. */
export function tasksFor(dir: string, readers: Readers, records = readTasks(dir)): Task[] {
  const view = taskView(dir, readers);
  return records.flatMap(record => view(record) ?? []);
}

/** Keep where an admin question was asked once another wait takes its place on the record. */
export function keepQuestionPrivate(dir: string, task: Task): void {
  const decision = adminQuestion(task);
  if (!decision) return;
  const lock = path.join(dir, 'state', 'decision-deliveries.lock');
  if (!acquireLockWithWait(lock, 2000)) throw new Error('decision_budget_busy');
  try {
    const budget = readDeliveryBudget(dir);
    const key = `${task.id}:${decision.generation}`;
    budget[key] = { ...(budget[key] ?? { delivered: 0, attempted_at: null }), seen_in: askedIn(dir, budget)(task, decision), ...(titleAsks(task) && { titled: true as const }), ...(task.stall_at && { stall_at: task.stall_at }) };
    writeFileAtomic(path.join(dir, 'state', 'decision-deliveries.json'), JSON.stringify(budget) + '\n');
  } finally { releaseLock(lock); }
}

/** The newest question of a record that a chat may have got, so the next one never inherits its deliveries. */
export function lastGeneration(dir: string, id: string): number {
  return Math.max(0, ...Object.keys(readDeliveryBudget(dir)).filter(key => key.startsWith(id + ':')).map(key => Number(key.slice(id.length + 1))));
}

/** The questions waiting on the host, oldest first, for the host's own views. */
export function waitingOnHost(dir: string, nowMs = Date.now()): { id: string; question: string; age_s: number | null; choices: string[] }[] {
  const pending = pendingDecisions(dir);
  if (!pending.ok) return [];
  const line = (text: string, max: number) => clip(text.replace(/[\p{Cc}\s]+/gu, ' ').trim(), max);
  const age_s = (task: Task) => {
    const since = Date.parse(task.waiting_since ?? task.opened_at);
    return isNaN(since) ? null : Math.max(0, Math.floor((nowMs - since) / 1000));
  };
  // A repair only the maintainer can make carries no decision; closing the record says it is done.
  const config = readSettledConfig(dir);
  const repairs = destinationsFor(config, questionPolicy(dir, config), 'operator_question').chats.length ? []
    : readTasks(dir).filter(task => task.status === 'open' && task.waiting_on === 'maintainer' && !pending.records.some(row => row.task.id === task.id))
      .map(task => ({ id: task.id, question: line(task.stall_next || task.title, 200), age_s: age_s(task), choices: ['close'] }));
  return [...repairs, ...pending.records.filter(row => row.host).map(({ task, decision }) => {
    return { id: task.id, question: line(isPerson(task.requester) && task.stall_status || task.title, 200), age_s: age_s(task),
      choices: decision.options?.slice(0, 5).map((option, i) => `${i + 1}: ${line(option, 40)}`) ?? (decision.form ? [] : ['yes', 'no']) };
  })].sort((a, b) => (b.age_s ?? 0) - (a.age_s ?? 0));
}
