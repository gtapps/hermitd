// Pending decisions and their confirmed-delivery budget. Reads fail closed.
import fs from 'node:fs';
import path from 'node:path';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { MAINTAINER_NEXT, readTaskInventory, readTasks, answerRight, askerDecides, decodeDecision, pendingDecision, requestedIn, type Task, type Decision } from './tasks';
import { accessPolicy, destinationsFor, heldOn, isPerson, mayChange, questionChats, ruleFor } from './access';
import { audienceVisible, recallScope } from './channel-auth';
import { readSettledConfig } from './config-read';
import { cachedChat, cachedParentChat, cachedThreadParent, directPerson } from './channel-chats';
import { coversChat, parseKey } from './conversation-key';
import { clip } from './sanitize';
/** `host`: no chat gets this question, so it waits on the host and no view a chat can read names it. */
export type PendingDecision = { task: Task; decision: Decision; delivered: number; attempted_at: string | null; host: boolean };
/**
 * A budget entry is a bare confirmed-delivery count, or that count with the last attempt stamp. `asked` names the chats
 * that got the question. `told`: it was sent past the chat it came up in. `seen_in` is set once another wait replaced it on the record: the only chats that may still see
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
    const onHost = hostQuestions(dir, budget);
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

/** May someone in this chat answer a question that takes these rights? */
export function heldIn(dir: string, key: string, rights: string[], reaches?: string[], config = readSettledConfig(dir)): boolean {
  const policy = accessPolicy(config);
  const { source, chat: chatId } = parseKey(key);
  const place = { source, conversation: key, chatId, parent: cachedParentChat(dir, source, chatId) };
  // In a chat known to be private with one person, only that person can answer.
  const person = directPerson(dir, source, chatId);
  return person === null ? heldOn(config, policy, place, rights, reaches)
    : rights.every(right => mayChange(config, policy, { ...place, user: person, verified: person, alone: true }, right, reaches).allowed);
}

/** May someone in this chat give the answer this decision waits for? */
function answerableIn(dir: string, key: string, task: Task, decision: Decision): boolean {
  if (decision.rights) return heldIn(dir, key, decision.rights, decision.reaches);
  return heldIn(dir, key, [answerRight(task)]) || (decision.authority === 'chat' && task.kind === 'proposal' && heldIn(dir, key, ['answer:proposals']));
}

/** The chosen chats where someone may answer a question that takes these rights. Any other is no place for it. */
export function chatsHolding(dir: string, rights: string[], reaches?: string[]): string[] {
  const config = readSettledConfig(dir);
  return questionChats(config, accessPolicy(config)).filter(key => heldIn(dir, key, rights, reaches));
}

/** The chats an admin question is meant for. */
export const chosenChats = (dir: string, task: Task, decision: Decision): string[] =>
  chatsHolding(dir, decision.rights ?? [answerRight(task)], decision.reaches);

/**
 * The chats an admin question was really asked in, which are the only ones where a reply answers it: those a send or the
 * agent's own reply reached, and a chosen chat it came up in. A delivery counted before chats were kept went to the chosen ones.
 */
export function askedIn(dir: string, budget = readDeliveryBudget(dir)): (task: Task, decision: Decision) => string[] {
  return (task, decision) => {
    const entry = budget[`${task.id}:${decision.generation}`];
    if (entry?.asked) return entry.asked;
    // A send that landed nowhere, or broke off halfway, asked nobody.
    if (entry?.attempted_at && !entry.delivered) return [];
    const chosen = chosenChats(dir, task, decision);
    return entry?.delivered ? chosen : chosen.filter(key => partOf(dir, key, task.conversation));
  };
}

/** A proposal or settings question that one chat decides: it takes a right held there, unlike a plain question to the people in it. */
export const chatBound = (task: Task, decision: Decision): boolean => decision.authority === 'chat' && task.conversation !== null && (task.kind === 'proposal' || !!decision.rights);

/** Can this question be answered in every one of these chats? An admin question was asked there or in the chat they are a thread of; a chat's own is answered only in it. */
export function answeredIn(dir: string, chats: string[]): (task: Task, decision: Decision) => boolean {
  const asked = askedIn(dir);
  return (task, decision) => chats.every(chat => decision.authority === 'admin' ? asked(task, decision).some(to => partOf(dir, to, chat)) && answerableIn(dir, chat, task, decision)
    : !chatBound(task, decision) || (task.conversation === chat && answerableIn(dir, chat, task, decision)));
}

/** Is a conversation this chat, or a public thread of it? */
export function partOf(dir: string, chat: string, conversation: string | null): boolean {
  if (conversation === null) return false;
  const { source, chat: id } = parseKey(conversation);
  const parent = cachedThreadParent(dir, source, id);
  return coversChat(chat, conversation) || (parent !== null && coversChat(chat, `${source}:${parent}`));
}

/**
 * The chat an admin question is asked in when the lab chose no place for these questions: the one it was requested in, when
 * someone there may answer. One already asked in another chat, or kept on the host, was not written for this one, so it never moves here.
 */
export function requestChat(dir: string, task: Task, entry?: BudgetEntry): string | null {
  const chat = requestedIn(task);
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  if (chat === null || (entry?.asked ? !entry.asked.some(key => partOf(dir, key, chat)) : entry?.told)) return null;
  const { source, chat: chatId } = parseKey(chat);
  const place = { source, conversation: chat, chatId, parent: cachedParentChat(dir, source, chatId) };
  const { rights, reaches } = pendingDecision(task)!;
  // The lab chose another chat for questions, but also who decides this one here. One it keeps on the host stays there.
  const namedHere = !!rights?.every(right => ruleFor(config, policy, place, right).source === 'chat') && questionChats(config, policy).length > 0;
  if (Object.hasOwn(policy.send, 'operator_question') && !namedHere) return null;
  if (askerDecides(dir, task)) return chat;
  // Nobody else reads a chat that is private with the person who asked.
  if (directPerson(dir, source, chatId) !== null || (source === 'discord' && cachedChat(dir, chatId)?.type === 1)) return null;
  return heldOn(config, policy, place, rights ?? [answerRight(task)], reaches) ? chat : null;
}

/**
 * The chat someone asked for a job in, where a yes to it counts too when the lab sends these questions to another chat:
 * whoever holds the right there could ask for the same job and get it. Never for a question the lab keeps on the host.
 */
export function jobRequestChat(dir: string, task: Task, decision: Decision): string | null {
  if (decision.rights?.length !== 1 || decision.rights[0] !== 'job:manage' || !/^\/hermitd:job(?:\s|$)/.test(decision.resume ?? '')) return null;
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  return Object.hasOwn(policy.send, 'operator_question') && questionChats(config, policy).length ? requestedIn(task) : null;
}

/** Whether its two sends are spent on chats where nobody may answer it any more. */
const spentInVain = (dir: string, task: Task, decision: Decision, delivered: number, asked: string[]): boolean =>
  delivered >= 2 && !asked.some(chat => answerableIn(dir, chat, task, decision));

/** Whether a question waits on the host: no chat it can still be asked in, or was asked in, has someone who may answer it. */
export function hostQuestions(dir: string, budget: Record<string, BudgetEntry>): (task: Task, decision: Decision) => boolean {
  const asked = askedIn(dir, budget);
  return (task, decision) => {
    // A chat's own proposal or settings question stays there while someone in it may decide.
    if (chatBound(task, decision)) return !answerableIn(dir, task.conversation!, task, decision);
    if (decision.authority !== 'admin') return false;
    const entry = budget[`${task.id}:${decision.generation}`];
    if (entry && spentInVain(dir, task, decision, entry.delivered, asked(task, decision))) return true;
    if (chosenChats(dir, task, decision).length) return false;
    // A send to its own chat that failed is tried again there.
    return !(entry?.asked || entry?.attempted_at) || !requestChat(dir, task, entry);
  };
}

/** Once, for an upgrade: gives back the two sends of each open question that went only to chats where nobody may answer it, so it is asked again once someone may. */
export function reaskUnanswerable(dir: string): { status: 'ok'; reset: number } {
  const lock = path.join(dir, 'state', 'decision-deliveries.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 2000)) throw new Error('decision_budget_busy');
  try {
    const inventory = pendingDecisions(dir);
    if (!inventory.ok) throw new Error('decision_inventory_unreadable');
    const budget = readDeliveryBudget(dir);
    const asked = askedIn(dir, budget);
    const rows = inventory.records.filter(({ task, decision, delivered }) => decision.authority === 'admin' && spentInVain(dir, task, decision, delivered, asked(task, decision)));
    for (const { task, decision } of rows) {
      const key = `${task.id}:${decision.generation}`;
      budget[key] = { ...budget[key], delivered: 0, attempted_at: null };
    }
    if (rows.length) writeFileAtomic(path.join(dir, 'state', 'decision-deliveries.json'), JSON.stringify(budget) + '\n');
    return { status: 'ok', reset: rows.length };
  } finally { releaseLock(lock); }
}

/** A record whose title is itself the admin question, not the work a person asked for. */
export const titleAsks = (task: Task): boolean => !isPerson(task.requester) || task.stall_status === null;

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
export type Readers = string[] | 'agent' | 'host';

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
 * question belongs to the chats that got it, and to those the lab lets read them (`search:everything`, `shared_chats`,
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
  const onHost = hostQuestions(dir, budget);
  const config = readSettledConfig(dir);
  const scopes: { reader: string; scope: Record<string, any> }[] = readers === 'agent' ? []
    : readers.map(reader => ({ reader, scope: recallScope(config, parseKey(reader).source, parseKey(reader).chat, dir) }));
  const got = (chats: string[]) => readers === 'agent' ? chats.length > 0
    : scopes.length > 0 && scopes.every(({ reader, scope }) => scope.all || chats.some(chat => partOf(dir, chat, reader) || audienceVisible(scope, chat)));
  const repairs = destinationsFor(config, accessPolicy(config), 'operator_question').chats.map(chat => chat.key);
  const repairShown = readers === 'agent' || got(repairs);
  return record => {
    const task = repairShown ? record : withoutRepair(record);
    const decision = adminQuestion(task);
    const replaced = past.get(task.id) ?? [];
    if (!decision && !replaced.length) return task;
    const here = decision ? asked(task, decision) : [];
    const shown = !decision || got(here) || (readers === 'agent' && pendingDecision(task) !== null && !onHost(task, decision));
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
  const repairs = destinationsFor(config, accessPolicy(config), 'operator_question').chats.length ? []
    : readTasks(dir).filter(task => task.status === 'open' && task.waiting_on === 'maintainer' && !pending.records.some(row => row.task.id === task.id))
      .map(task => ({ id: task.id, question: line(task.stall_next || task.title, 200), age_s: age_s(task), choices: ['close'] }));
  return [...repairs, ...pending.records.filter(row => row.host).map(({ task, decision }) => {
    return { id: task.id, question: line(isPerson(task.requester) && task.stall_status || task.title, 200), age_s: age_s(task),
      choices: decision.options?.slice(0, 5).map((option, i) => `${i + 1}: ${line(option, 40)}`) ?? (decision.form ? [] : ['yes', 'no']) };
  })].sort((a, b) => (b.age_s ?? 0) - (a.age_s ?? 0));
}
