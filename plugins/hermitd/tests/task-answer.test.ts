import { updateTaskFixture } from './helpers/plugin-update';
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { closeAnsweredTask, decodeTask, mutateTask, isRunnable, type TaskFlags } from '../scripts/lib/tasks';
import { pendingDecisions } from '../scripts/lib/decisions';
import { verbCreate } from '../scripts/proposal';
import { runPinnedScript } from './helpers/run';
import { markAsked, taskFixture } from './helpers/tasks';
import { upgraded } from './helpers/access';

const chat = 'discord:home';
const consent = { purpose: 'consent', authority: 'admin', generation: 1 };
function fixture() {
  const f = taskFixture();
  f.put('config.json', upgraded({ channels: { discord: { operators: ['admin'], allowed_users: ['admin', 'member', 'requester'], default_chat_id: 'home', maintainer_channel_id: 'home' } } }));
  f.put('state/channel-chats.json', { discord: { chats: { team: { type: 0 } } } });
  const read = (id: string) => decodeTask(f.text(id));
  const open = (decision: Record<string, unknown> = consent, extra = {}) => mutateTask(f.dir, 'open', undefined, {
    requester: 'agent', title: 'Agent proposal', done: 'Verified', kind: 'proposal', conversation: chat,
    'waiting-on': 'admin', decision: JSON.stringify(decision), ...extra,
  }, '') as { id: string };
  const answer = (id: string | undefined, reply = 'yes', user = 'admin', extra = {}) => mutateTask(f.dir, 'answer', id, { chat, user, reply, ...extra }, '') as any;
  return { ...f, read, openRecord: open, answer };
}

test('admin consent refuses members, isolates chats, records consent and one metrics row', () => {
  const f = fixture(); try {
    const { id } = f.openRecord();
    const before = f.text(id);
    expect(f.answer(id, 'yes', 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(f.answer(id, 'yes', 'admin', { chat: 'discord:other' })).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
    expect(f.answer(id, 'unrelated')).toEqual({ status: 'none', reason: 'no_match' });
    expect(f.answer(id, 'yes', 'admin', { generation: '0' })).toEqual({ status: 'stale' });
    expect(f.text(id)).toBe(before);
    expect(f.answer(id)).toMatchObject({ status: 'match', id, answer: 'yes' });
    expect(f.read(id)).toMatchObject({ approved_rev: '0', approved_by: 'admin', approver: null, waiting_on: null });
    expect(isRunnable(f.read(id), [])).toBe(true);
    expect(f.answer(id)).toEqual({ status: 'none', reason: 'no_pending' });
  } finally { f.cleanup(); }
});

for (const authority of ['requester', 'chat', 'admin']) test(`${authority} input obeys its authority and no is an answer`, () => {
  const f = fixture(); try {
    const { id } = f.openRecord({ purpose: 'input', authority, generation: 1 }, { kind: false, requester: 'discord:requester' });
    const user = authority === 'requester' ? 'requester' : authority === 'chat' ? 'member' : 'admin';
    expect(f.answer(id, 'no', user)).toMatchObject({ status: 'match', answer: 'no' });
    expect(f.read(id)).toMatchObject({ status: 'open', waiting_on: null });
    expect(f.read(id).body).toContain(': no');
  } finally { f.cleanup(); }
});

for (const authority of ['requester', 'chat', 'admin']) test(`admin answers ${authority} input`, () => {
  const f = fixture(); try {
    const { id } = f.openRecord({ purpose: 'input', authority, generation: 1 }, { kind: false, requester: 'discord:requester' });
    expect(f.answer(id)).toMatchObject({ status: 'match' });
  } finally { f.cleanup(); }
});

test('with no place chosen, a question from a request and already sent with the reply tool is answered in its chat', () => {
  const f = fixture(); try {
    f.put('config.json', upgraded({ channels: { discord: { operators: ['admin'], allowed_users: ['admin', 'member'] } } }));
    const open = (extra = {}) => f.openRecord({ purpose: 'input', authority: 'admin', generation: 1 }, { kind: false, requester: 'discord:member', conversation: 'discord:team', asked: true, ...extra }).id;
    const id = open();
    expect(f.answer(id, 'yes', 'member', { chat: 'discord:team' })).toMatchObject({ status: 'refused', reason: 'not_decider' });
    expect(f.answer(undefined, 'yes', 'admin', { chat: 'discord:team' })).toMatchObject({ status: 'match', id });
    const own = open({ requester: 'agent' });
    expect(f.answer(own, 'yes', 'admin', { chat: 'discord:team' })).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
  } finally { f.cleanup(); }
});

test('dismiss cancels any open proposal as the operator and logs a decline only while consent was pending', () => {
  const f = fixture(); try {
    const metrics = () => { try { return fs.readFileSync(path.join(f.dir, 'state', 'proposal-metrics.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
    const { id } = f.openRecord();
    expect(() => mutateTask(f.dir, 'dismiss', id, {}, '')).toThrow('empty_reason');
    expect(() => mutateTask(f.dir, 'dismiss', id, { 'reason-stdin': true }, ' ')).toThrow('empty_reason');
    expect(mutateTask(f.dir, 'dismiss', id, { 'reason-stdin': true }, 'Shipped already')).toMatchObject({ id, closed_by: 'cancelled' });
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_actor: 'operator', closed_reason: 'Consent declined: Shipped already', waiting_on: null });
    expect(metrics().filter(e => e.proposal_id === id)).toMatchObject([{ type: 'responded', action: 'dismiss' }]);
    const accepted = f.openRecord(consent, { 'dedupe-key': 'accepted' }).id;
    expect(f.answer(accepted)).toMatchObject({ status: 'match' });
    expect(mutateTask(f.dir, 'dismiss', accepted, { 'reason-stdin': true }, 'Not needed now')).toMatchObject({ id: accepted, closed_by: 'cancelled' });
    expect(f.read(accepted)).toMatchObject({ status: 'closed', closed_actor: 'operator', closed_reason: 'Not needed now' });
    expect(metrics().filter(e => e.proposal_id === accepted).map(e => e.action)).toEqual(['accept']);
    const question = f.openRecord(consent, { kind: false, 'dedupe-key': 'question' }).id;
    expect(() => mutateTask(f.dir, 'dismiss', question, { 'reason-stdin': true }, 'No')).toThrow('not_proposal');
  } finally { f.cleanup(); }
});

test('consent no cancels with a reason and an unscoped admin decision is admin-only', () => {
  const f = fixture(); try {
    const { id } = f.openRecord(consent, { conversation: undefined });
    markAsked(f.dir, chat);
    expect(f.answer(id, 'no', 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(f.answer(id, 'no')).toMatchObject({ status: 'match' });
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'cancelled', closed_reason: 'Consent declined: no' });
  } finally { f.cleanup(); }
});

test('matching preserves all ambiguity reasons and supports numbers and labels', () => {
  const f = fixture(); try {
    const decision = { purpose: 'input', authority: 'chat', generation: 1, options: ['Alpha', 'Alpine', 'Beta'] };
    const { id } = f.openRecord(decision, { kind: false });
    for (const [reply, reason] of [['yes', 'options_require_choice'], ['10', 'number_out_of_range'], ['al', 'multiple_labels']]) expect(f.answer(id, reply)).toMatchObject({ status: 'ambiguous', reason });
    expect(f.answer(id, '2')).toMatchObject({ status: 'match', answer: 'Alpine' });
    const second = f.openRecord(decision, { kind: false });
    expect(f.answer(second.id, 'bet')).toMatchObject({ status: 'match', answer: 'Beta' });
    const labelled = f.openRecord({ ...decision, options: ['Yes', 'Later', 'Later today'] }, { kind: false });
    expect(f.answer(labelled.id, 'yes')).toMatchObject({ status: 'match', answer: 'Yes' });
    const prefixed = f.openRecord({ ...decision, options: ['Yes', 'Later', 'Later today'] }, { kind: false });
    expect(f.answer(prefixed.id, 'later')).toMatchObject({ status: 'match', answer: 'Later' });
    const price = f.openRecord(consent, { title: 'Watch supplier price' });
    const reminder = f.openRecord(consent, { title: 'Remind me about renewal' });
    expect(f.answer(undefined)).toEqual({ status: 'ambiguous', reason: 'multiple_pending', choices: [
      { id: price.id, title: 'Watch supplier price', options: ['yes', 'no'] },
      { id: reminder.id, title: 'Remind me about renewal', options: ['yes', 'no'] },
    ] });
  } finally { f.cleanup(); }
});

test('pending consent cannot be bypassed through clear-wait, check, close, cancel, or a result block', () => {
  const f = fixture(); try {
    const { id } = f.openRecord(consent, { check: 'true' });
    const before = f.text(id);
    for (const [verb, flags] of [
      ['note', { 'clear-waiting': true, chat, user: 'admin' }],
      ['check-result', { 'result-rev': '0', exit: '0', 'output-stdin': true }],
      ['close', { by: 'confirmed', actor: 'admin', 'reason-stdin': true, chat, user: 'admin' }],
      ['cancel', { actor: 'admin', 'reason-stdin': true, chat, user: 'admin' }],
      ['block', { 'result-stdin': true }],
    ] as const) expect(() => mutateTask(f.dir, verb, id, flags, 'Bypass')).toThrow('consent_required');
    expect(f.text(id)).toBe(before);
  } finally { f.cleanup(); }
});

test('a changed definition resets consent, and a passing executable check closes an approved proposal', () => {
  const f = fixture(); try {
    const { id } = f.openRecord(consent, { check: 'true' });
    f.answer(id);
    mutateTask(f.dir, 'note', id, { done: 'New outcome', actor: 'admin' }, '');
    expect(f.read(id)).toMatchObject({ approved_rev: null, waiting_on: 'admin' });
    expect(JSON.parse(f.read(id).decision!)).toMatchObject({ purpose: 'consent', generation: 2 });
    f.answer(id);
    mutateTask(f.dir, 'note', id, { check: 'true' }, '');
    expect(f.read(id).waiting_on).toBeNull();
    mutateTask(f.dir, 'check-result', id, { 'result-rev': String(f.read(id).result_rev), exit: '0', 'output-stdin': true }, 'Verified');
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'check' });
  } finally { f.cleanup(); }
});

test('unbound proposal resumes after consent renewal and closes by check without sender flags', async () => {
  const f = fixture(); try {
    const resume = '/hermitd:make-me-proactive apply';
    const { id } = verbCreate(f.dir, `Title: Watch supplier price\nResume: ${resume}\n---\nWatch the supplier price.`);
    const answer = () => { markAsked(f.dir, chat); return f.ok('answer', [id, '--chat', chat, '--user', 'admin', '--reply', 'yes']); };
    expect(f.read(id).conversation).toBeNull();
    expect(await answer()).toEqual({ status: 'match', id, answer: 'yes', generation: 1, resume });

    await f.ok('note', [id, '--done', 'Watch is present', '--actor', 'admin']);
    expect(f.read(id)).toMatchObject({ approved_rev: null, waiting_on: 'admin' });
    expect(await answer()).toEqual({ status: 'match', id, answer: 'yes', generation: 2, resume });

    await f.ok('block', [id, '--decision', JSON.stringify({ ...consent, generation: 3 }), '--waiting-on', 'admin', '--status-line', 'Write denied', '--next', 'A new yes retries it']);
    expect(f.read(id)).toMatchObject({ approved_rev: null, waiting_on: 'admin' });
    expect(await answer()).toEqual({ status: 'match', id, answer: 'yes', generation: 4, resume });

    await f.ok('note', [id, '--check', 'true']);
    expect(f.read(id)).toMatchObject({ approved_rev: '1', waiting_on: null, check: 'true' });
    expect(JSON.parse(f.read(id).decision!)).toMatchObject({ purpose: 'consent', resume });
    const result = await runPinnedScript('task-check.ts', f.dir, [id], { cwd: path.dirname(f.dir) });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id, closed_by: 'check' });
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'check' });
  } finally { f.cleanup(); }
});

for (const purpose of ['result', 'input', 'consent']) test(`a ${purpose} block chooses the right consent and wait`, () => {
  const f = fixture(); try {
    const { id } = f.openRecord(); f.answer(id);
    const flags: TaskFlags = purpose === 'result' ? { 'result-stdin': true } : { 'waiting-on': 'agent', 'status-line': 'Question', next: 'Reply', decision: JSON.stringify({ purpose, authority: 'admin', generation: 2 }) };
    mutateTask(f.dir, 'block', id, flags, 'Ready');
    expect(f.read(id).waiting_on).toBe('admin');
    expect(f.read(id).approved_rev).toBe(purpose === 'consent' ? null : '0');
    expect(JSON.parse(f.read(id).decision!).purpose).toBe(purpose);
    if (purpose === 'result') {
      expect(f.answer(id, 'yes', 'admin', { 'result-rev': '0' })).toEqual({ status: 'stale' });
      expect(f.answer(id)).toMatchObject({ status: 'match' });
      expect(f.read(id).status).toBe('closed');
    }
  } finally { f.cleanup(); }
});

test('block --option records the stall question as an input decision that an answer closes', async () => {
  const f = fixture(); try {
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'discord:requester', title: 'Reorder tea', done: 'Ordered', conversation: chat }, '') as { id: string };
    const stall = ['--waiting-on', 'requester', '--status-line', 'Which size?', '--next', 'Pick a size'];
    await f.ok('block', [id, ...stall, '--option', '100 g', '--option', '500 g']);
    expect(JSON.parse(f.read(id).decision!)).toEqual({ purpose: 'input', authority: 'requester', generation: 1, options: ['100 g', '500 g'] });
    expect(f.answer(id, '2', 'member')).toEqual({ status: 'refused', reason: 'not_decider' });
    expect(f.answer(id, '500 G', 'requester')).toMatchObject({ status: 'match', answer: '500 g' });
    expect(f.read(id).waiting_on).toBeNull();
    // A second question on the same record is a new generation with its own answer.
    await f.ok('block', [id, ...stall, '--option', 'yes', '--option', 'no']);
    expect(JSON.parse(f.read(id).decision!)).toMatchObject({ generation: 2, options: ['yes', 'no'] });
    expect(f.answer(id, '1', 'requester')).toMatchObject({ status: 'match', answer: 'yes', generation: 2 });
  } finally { f.cleanup(); }
});

test('a block --option decision takes its decider from the wait type, in any case, and refuses a name', () => {
  const f = fixture(); try {
    const authority = (requester: string, waitingOn: string) => {
      const { id } = mutateTask(f.dir, 'open', undefined, { requester, title: 'Task', done: 'Done', conversation: chat }, '') as { id: string };
      const digest = mutateTask(f.dir, 'block', id, { 'waiting-on': waitingOn, 'status-line': 'Which?', next: 'Pick', option: ['a', 'b'] }, '') as { authority: string };
      const recorded = JSON.parse(f.read(id).decision!).authority;
      // The block result names the decider it recorded.
      expect(digest.authority).toBe(recorded);
      return recorded;
    };
    expect(authority('discord:requester', 'admin')).toBe('admin');
    expect(authority('discord:requester', 'Maintainer')).toBe('admin');
    expect(authority('discord:requester', 'requester')).toBe('requester');
    expect(authority('discord:requester', 'discord:requester')).toBe('requester');
    expect(authority('discord:requester', 'chat')).toBe('chat');
    // The agent and a terminal requester have no chat identity to ask, so their requester is the admin.
    expect(authority('agent', 'requester')).toBe('admin');
    expect(authority('operator', 'requester')).toBe('admin');
    // A name, in any language, is not a type: it is refused instead of picking a decider.
    for (const name of ['operator', 'the operator', 'operador', 'sam']) expect(() => authority('discord:requester', name)).toThrow('invalid_waiting_on');
    // One member or the agent cannot pick between options.
    for (const wait of ['discord:other', 'agent']) expect(() => authority('discord:requester', wait)).toThrow('invalid_waiting_on');
    // A record with no chat has nowhere to ask its requester, so the admin decides, where that was asked.
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'discord:requester', title: 'Task', done: 'Done' }, '') as { id: string };
    mutateTask(f.dir, 'block', id, { 'waiting-on': 'requester', 'status-line': 'Which?', next: 'Pick', option: ['a', 'b'] }, '');
    expect(JSON.parse(f.read(id).decision!).authority).toBe('admin');
    markAsked(f.dir, chat);
    expect(f.answer(id, 'a')).toMatchObject({ status: 'match', answer: 'a' });
  } finally { f.cleanup(); }
});

test('a question that names rights is answered by someone who holds each of them, whoever else decides', () => {
  const f = fixture(); try {
    f.put('config.json', { chat_commands: { $access: 1 }, groups: { finance: ['discord:member'] },
      grants: { 'answer:questions': ['discord:requester'], 'settings:change': ['operators', 'finance'], 'settings:routes': ['operators'] },
      channels: { discord: { operators: ['admin'], allowed_users: ['admin', 'member', 'requester'] } } });
    const ask = (rights: string[] | undefined, authority = 'chat') => f.openRecord({ purpose: 'input', authority, ...(rights && { rights }), generation: 1 }, { kind: false, 'dedupe-key': JSON.stringify([rights, authority]) }).id;
    const one = ask(['settings:change']);
    // Deciding for the agent is not the right to change its settings.
    expect(f.answer(one, 'yes', 'requester')).toMatchObject({ status: 'refused', reason: 'not_decider' });
    expect(f.answer(one, 'yes', 'member')).toMatchObject({ status: 'match', id: one });
    const both = ask(['settings:change', 'settings:routes']);
    expect(f.answer(both, 'yes', 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(f.answer(both, 'yes', 'admin', { chat: 'discord:other' })).not.toMatchObject({ status: 'match' });
    expect(f.answer(both)).toMatchObject({ status: 'match', id: both });
    // A record from before the field keeps its decider.
    expect(f.answer(ask(undefined), 'yes', 'requester')).toMatchObject({ status: 'match' });
    // A host command is a right too, a lab's own included.
    const command = ask(['Bash(docker *)', 'Bash(terraform *)']);
    expect(f.answer(command, 'yes', 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(f.answer(command)).toMatchObject({ status: 'match', id: command });
    // A right nobody in chat holds leaves the answer to the host.
    const closed = ask(['security:permission-rules']);
    expect(f.answer(closed)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['host'] });
    expect(mutateTask(f.dir, 'answer', closed, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'match' });
  } finally { f.cleanup(); }
});

test('a question names one or two known rights, and only where a chat or the deciders answer it', () => {
  const f = fixture(); try {
    const ask = (rights: unknown, authority = 'admin') => () => f.openRecord({ purpose: 'input', authority, rights, generation: 1 }, { kind: false, requester: 'discord:requester' });
    for (const rights of [[], 'settings:change', ['anything'], ['Bash()'], ['settings:change', 'settings:routes', 'grants:manage']]) expect(ask(rights)).toThrow('invalid_decision');
    expect(ask(['settings:change'], 'requester')).toThrow('invalid_decision');
  } finally { f.cleanup(); }
});

// An admin decision on a task with a chat is asked on the admin route, so it is answered there too.
function teamAdminQuestion(f: ReturnType<typeof fixture>) {
  const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'discord:requester', title: 'Reorder tea', done: 'Ordered', conversation: 'discord:team' }, '') as { id: string };
  mutateTask(f.dir, 'block', id, { 'waiting-on': 'admin', 'status-line': 'Which size?', next: 'Pick a size', option: ['100 g', '500 g'] }, '');
  return id;
}
const answerFrom = (f: ReturnType<typeof fixture>, id: string | undefined, chatKey: string, user: string, threadConversation = false, senderParent: string | null = null) =>
  mutateTask(f.dir, 'answer', id, { chat: chatKey, user, reply: '500 g' }, '', threadConversation, senderParent) as any;

test('an admin decision on a team-chat task is answered from the chat it was asked in and refused to others there', () => {
  const f = fixture(); try {
    const id = teamAdminQuestion(f);
    // The chat is set for these questions, but this one never got there: a yes in it is about something else.
    expect(answerFrom(f, undefined, chat, 'admin')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(answerFrom(f, id, chat, 'admin')).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
    markAsked(f.dir, chat);
    expect(answerFrom(f, id, chat, 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(answerFrom(f, undefined, chat, 'member')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    // Not even in the chat it came up in, by its id: it is asked in one place, and that place hears the answer.
    expect(answerFrom(f, id, 'discord:team', 'admin')).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
    expect(answerFrom(f, undefined, 'discord:other', 'admin')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(answerFrom(f, id, 'discord:team', 'requester')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(answerFrom(f, undefined, chat, 'admin')).toMatchObject({ status: 'match', id, answer: '500 g' });
    expect(f.read(id).waiting_on).toBeNull();
    expect(f.read(id).body).toContain('500 g');
  } finally { f.cleanup(); }
});

test('being in the home or maintainer chat gives nobody the right to decide; a named operator has it', () => {
  const f = fixture(); try {
    for (const [profile, extra, where] of [['technical', { maintainer_channel_id: 'home' }, chat], ['non-technical', { maintainer_channel_id: 'ops' }, 'discord:ops']] as const) {
      const discord = { default_chat_id: 'home', ...extra };
      f.put('config.json', upgraded({ operator_profile: profile, channels: { discord } }));
      const id = teamAdminQuestion(f);
      markAsked(f.dir, where, [id]);
      for (const place of ['discord:team', where]) expect(answerFrom(f, id, place, 'admin')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['host'] });
      f.put('config.json', upgraded({ operator_profile: profile, channels: { discord: { ...discord, operators: ['admin'] } } }));
      expect(answerFrom(f, id, where, 'admin')).toMatchObject({ status: 'match', id });
    }
  } finally { f.cleanup(); }
});

test('an id-less answer from a thread of the home chat does not reach a team-chat admin decision', () => {
  const f = fixture(); try {
    const id = teamAdminQuestion(f);
    markAsked(f.dir, chat);
    expect(answerFrom(f, undefined, 'discord:th', 'admin', true, 'home')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(answerFrom(f, id, 'discord:th', 'admin', true, 'home')).toMatchObject({ status: 'match', id });
  } finally { f.cleanup(); }
});

test('block --option refuses a lone, empty or repeated label and a second decision source', () => {
  const f = fixture(); try {
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'discord:requester', title: 'Task', done: 'Done', conversation: chat }, '') as { id: string };
    const block = (flags: TaskFlags) => () => mutateTask(f.dir, 'block', id, { 'waiting-on': 'requester', 'status-line': 'Which?', next: 'Pick', ...flags }, 'Ready');
    for (const option of [['a'], ['a', ' '], ['A', 'a']]) expect(block({ option })).toThrow('invalid_options');
    expect(block({ option: ['a', 'b'], decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1 }) })).toThrow('option_with_decision');
    expect(block({ option: ['a', 'b'], 'result-stdin': true })).toThrow('option_with_decision');
    expect(f.read(id).decision).toBeNull();
  } finally { f.cleanup(); }
});

test('only the decider can answer a durable question after an update', async () => {
  const f = fixture(); try {
    const { id } = f.openRecord();
    const before = f.text(id);
    await updateTaskFixture(f.dir);
    expect(await f.ok('answer', [id, '--chat', chat, '--user', 'member', '--reply', 'yes'])).toMatchObject({ status: 'refused', reason: 'not_decider' });
    expect(f.text(id)).toBe(before);
    const result = await f.ok('answer', [id, '--chat', chat, '--user', 'admin', '--reply', 'yes']);
    expect(result).toMatchObject({ status: 'match', id });
    expect(f.read(id)).toMatchObject({ waiting_on: null, approved_by: 'admin' });
    expect(await f.ok('answer', [id, '--chat', chat, '--user', 'admin', '--reply', 'yes'])).toMatchObject({ status: 'none', reason: 'no_pending' });
  } finally { f.cleanup(); }
});

test('first executable check preserves consent; replacing or clearing a check resets it', () => {
  const f = fixture(); try {
    const first = f.openRecord(); f.answer(first.id);
    const approved = f.read(first.id).approved_rev;
    mutateTask(f.dir, 'note', first.id, { check: 'true' }, '');
    expect(f.read(first.id)).toMatchObject({ approved_rev: approved, approved_by: 'admin', waiting_on: null });
    expect(JSON.parse(f.read(first.id).decision!).generation).toBe(1);
    mutateTask(f.dir, 'check-result', first.id, { 'result-rev': String(f.read(first.id).result_rev), exit: '0', 'output-stdin': true }, 'Verified');
    expect(f.read(first.id).closed_by).toBe('check');
    for (const replacement of ['false', 'clear']) {
      const { id } = f.openRecord(); f.answer(id);
      mutateTask(f.dir, 'note', id, { check: 'true' }, '');
      mutateTask(f.dir, 'note', id, { check: replacement }, '');
      expect(f.read(id)).toMatchObject({ approved_rev: null, waiting_on: 'admin' });
      expect(JSON.parse(f.read(id).decision!).generation).toBe(2);
    }
  } finally { f.cleanup(); }
});

test('new decisions advance beyond answered generations and get a fresh delivery budget', () => {
  const f = fixture(); try {
    const { id } = f.openRecord();
    f.put('state/decision-deliveries.json', { [`${id}:1`]: 2 });
    f.answer(id);
    mutateTask(f.dir, 'block', id, { 'result-stdin': true }, 'Authored result');
    expect(JSON.parse(f.read(id).decision!).generation).toBe(2);
    const pending = pendingDecisions(f.dir);
    expect(pending.ok && pending.records.find(row => row.task.id === id)?.delivered).toBe(0);
    f.answer(id, 'no');
    const block = (purpose: string) => mutateTask(f.dir, 'block', id, { 'waiting-on': 'admin', 'status-line': 'Question', next: 'Reply',
      decision: JSON.stringify({ purpose, authority: 'admin', generation: 1 }) }, '');
    block('input');
    expect(JSON.parse(f.read(id).decision!).generation).toBe(3);
    f.answer(id);
    block('consent');
    expect(JSON.parse(f.read(id).decision!).generation).toBe(4);
    expect(f.read(id).approved_rev).toBeNull();
    expect(f.answer(id, 'yes', 'admin', { generation: '1' })).toEqual({ status: 'stale' });
  } finally { f.cleanup(); }
});

test('an answered agent question closes without a decider check, and a later question opens a new record', () => {
  const f = fixture(); try {
    const question = { requester: 'agent', title: 'Which mode?', done: 'Answer recorded', conversation: chat, 'waiting-on': 'admin', 'dedupe-key': 'question:watch-enable:w1',
      decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, resume: '/hermitd:watch enable w1 --answer {answer}' }) };
    const { id } = mutateTask(f.dir, 'open', undefined, question, '') as { id: string };
    expect(() => mutateTask(f.dir, 'close', id, { by: 'confirmed', actor: 'hermit', 'reason-stdin': true }, 'Done')).toThrow('not_decider');
    expect(f.answer(id)).toMatchObject({ status: 'match', resume: '/hermitd:watch enable w1 --answer {answer}' });
    mutateTask(f.dir, 'close', id, { by: 'confirmed', actor: 'hermit', 'reason-stdin': true }, 'Resumed');
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'confirmed' });
    const again = mutateTask(f.dir, 'open', undefined, question, '') as { id: string };
    expect(again.id).not.toBe(id);
  } finally { f.cleanup(); }
});

test('a question closing on its answer closes by the answerer and frees its dedupe key', () => {
  const f = fixture(); try {
    const question = (key: string, closes: string[], extra = {}) => ({ requester: 'agent', title: 'Approval needed', done: 'Answer recorded',
      conversation: chat, 'waiting-on': 'admin', 'dedupe-key': key, ...extra,
      decision: JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1, closes_on: closes, resume: 'Run exactly docker ps' }) });
    const work = mutateTask(f.dir, 'open', undefined, { requester: 'discord:member', title: 'List containers', done: 'Posted', conversation: chat }, '') as { id: string };
    const { id } = mutateTask(f.dir, 'open', undefined, question('approval:docker-ps', ['yes', 'no']), '') as { id: string };

    expect(f.answer(id, 'later')).toEqual({ status: 'none', reason: 'no_match' });
    expect(f.read(id).status).toBe('open');
    expect(f.answer(id, 'yes', 'member')).toMatchObject({ status: 'match', answer: 'yes', closed: true, resume: 'Run exactly docker ps' });
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'confirmed', closed_actor: 'member', closed_reason: 'Answered: yes', waiting_on: null });
    expect(f.read(work.id).status).toBe('open');

    const again = mutateTask(f.dir, 'open', undefined, question('approval:docker-ps', ['yes', 'no']), '') as { id: string };
    expect(again.id).not.toBe(id);
    expect(f.answer(again.id, 'no')).toMatchObject({ status: 'match', answer: 'no', closed: true });
    expect(f.read(again.id)).toMatchObject({ status: 'closed', closed_by: 'confirmed', closed_reason: 'Answered: no' });

    const partial = mutateTask(f.dir, 'open', undefined, { ...question('approval:window', ['Now']),
      decision: JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1, options: ['Now', 'Later'], closes_on: ['Now'] }) }, '') as { id: string };
    expect(f.answer(partial.id, 'later')).toMatchObject({ status: 'match', answer: 'Later', next: expect.any(String) });
    expect(f.read(partial.id).status).toBe('open');
    expect(f.answer(partial.id)).toEqual({ status: 'none', reason: 'no_pending' });
  } finally { f.cleanup(); }
});

test('closes_on is refused where closure belongs to evidence, a named approver or consent, and never fires once a check arrives', () => {
  const f = fixture(); try {
    const decision = (extra = {}) => JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1, closes_on: ['yes'], ...extra });
    const open = (extra: Record<string, unknown>) => mutateTask(f.dir, 'open', undefined, {
      requester: 'agent', title: 'Approval needed', done: 'Answer recorded', conversation: chat, 'waiting-on': 'admin', decision: decision(), ...extra }, '') as { id: string };
    expect(() => open({ check: 'true' })).toThrow('invalid_decision');
    expect(() => open({ approver: 'discord:admin' })).toThrow('invalid_decision');
    expect(() => open({ kind: 'proposal' })).toThrow('invalid_decision');
    expect(() => open({ decision: decision({ purpose: 'consent' }) })).toThrow('invalid_decision');
    expect(() => open({ decision: decision({ closes_on: ['maybe'] }) })).toThrow('invalid_decision');
    expect(() => open({ decision: decision({ options: ['Now', 'Later'] }) })).toThrow('invalid_decision');

    const approved = mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Ship it', done: 'Shipped', conversation: chat, approver: 'discord:admin' }, '') as { id: string };
    expect(() => mutateTask(f.dir, 'block', approved.id, { decision: decision(), 'waiting-on': 'chat', 'status-line': 'Approve?', next: 'Run it' }, '')).toThrow('invalid_decision');

    const { id } = open({});
    mutateTask(f.dir, 'note', id, { check: 'true' }, '');
    expect(f.answer(id)).toMatchObject({ status: 'match', answer: 'yes', next: expect.any(String) });
    expect(f.read(id).status).toBe('open');
  } finally { f.cleanup(); }
});

test('a plain wait clears without a decider, and a proposal may block on a non-decision wait that never names agent', () => {
  const f = fixture(); try {
    const plain = mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Browser work', done: 'Done' }, '') as { id: string };
    mutateTask(f.dir, 'block', plain.id, { 'waiting-on': 'agent', 'waiting-label': 'browser', 'status-line': 'Waiting for the browser', next: 'Resume' }, '');
    mutateTask(f.dir, 'note', plain.id, { 'clear-waiting': true }, '');
    expect(f.read(plain.id).waiting_on).toBeNull();
    const { id } = f.openRecord(); f.answer(id);
    expect(() => mutateTask(f.dir, 'block', id, { 'waiting-on': 'agent', 'status-line': 'Paused', next: 'Resume' }, '')).toThrow('invalid_waiting_on');
    mutateTask(f.dir, 'block', id, { 'waiting-on': 'admin', 'waiting-label': 'browser', 'status-line': 'Waiting for the browser', next: 'Resume' }, '');
    expect(f.read(id)).toMatchObject({ waiting_on: 'admin', waiting_label: 'browser', decision: null, approved_by: 'admin' });
    mutateTask(f.dir, 'note', id, { 'clear-waiting': true }, '');
    expect(f.read(id).waiting_on).toBeNull();
  } finally { f.cleanup(); }
});


test('a pending question refuses a clear-wait until it is answered', async () => {
  const f = fixture(); try {
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'discord:requester', title: 'Reorder tea', done: 'Ordered', conversation: chat }, '') as { id: string };
    mutateTask(f.dir, 'block', id, { 'waiting-on': 'discord:requester', 'status-line': 'Which size?', next: 'Pick a size', option: ['100 g', '500 g'] }, '');
    const before = f.text(id);
    expect(() => mutateTask(f.dir, 'note', id, { 'clear-waiting': true }, '')).toThrow('answer_required');
    expect(await f.ok('note', [id, '--clear-waiting'])).toEqual({ status: 'refused', reason: 'answer_required' });
    expect(f.text(id)).toBe(before);
    expect(f.answer(id, '500 g', 'requester')).toMatchObject({ status: 'match' });
    mutateTask(f.dir, 'note', id, { 'clear-waiting': true }, '');
    const admin = teamAdminQuestion(f);
    expect(() => mutateTask(f.dir, 'note', admin, { 'clear-waiting': true, chat, user: 'member' }, '')).toThrow('not_decider');
    expect(() => mutateTask(f.dir, 'note', admin, { 'clear-waiting': true, chat, user: 'admin' }, '')).toThrow('answer_required');
    expect(f.read(admin).waiting_on).toBe('admin');
  } finally { f.cleanup(); }
});

for (const conversation of [chat, undefined]) test('local answer acts as operator, conversation=' + conversation, () => {
  const f = fixture(); try {
    const { id } = f.openRecord(consent, { conversation });
    expect(mutateTask(f.dir, 'answer', id, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'match', id });
    expect(f.read(id)).toMatchObject({ approved_by: 'operator', approved_rev: '0', waiting_on: null });
  } finally { f.cleanup(); }
});

test('local answer handles chat authority, ambiguity, unknown ids and conflicting flags', async () => {
  const f = fixture(); try {
    const a = f.openRecord({ purpose: 'input', authority: 'chat', generation: 1 }, { kind: false });
    f.openRecord();
    expect(mutateTask(f.dir, 'answer', undefined, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'ambiguous', reason: 'multiple_pending' });
    expect(mutateTask(f.dir, 'answer', 'T-20000101-000000', { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'none', reason: 'no_match' });
    expect(mutateTask(f.dir, 'answer', a.id, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'match' });
    expect(f.read(a.id).body).toContain('operator: yes');
    const result = await f.run('answer', ['--local', '--chat', chat, '--reply', 'yes']);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'invalid_arguments' });
  } finally { f.cleanup(); }
});


test('id-less thread answers exclude null-conversation decisions but explicit ids can match', () => {
  const f = fixture(); try {
    const { id } = f.openRecord(consent, { conversation: undefined });
    markAsked(f.dir, chat);
    const flags = { chat: 'discord:home~9', user: 'admin', reply: 'yes' };
    expect(mutateTask(f.dir, 'answer', undefined, flags, '', true)).toEqual({ status: 'none', reason: 'no_pending' });
    expect(mutateTask(f.dir, 'answer', id, { ...flags, user: 'member' }, '', true)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    expect(mutateTask(f.dir, 'answer', id, flags, '', true)).toMatchObject({ status: 'match', id });
    mutateTask(f.dir, 'note', id, { check: 'true' }, '');
    mutateTask(f.dir, 'check-result', id, { 'result-rev': String(f.read(id).result_rev), exit: '0', 'output-stdin': true }, 'Merged');
    expect(f.read(id)).toMatchObject({ status: 'closed', closed_by: 'check', approved_by: 'admin' });
  } finally { f.cleanup(); }
});

test('a right given in one chat reaches its public threads and no other chat', () => {
  const f = fixture(); try {
    f.put('config.json', upgraded({ channels: { discord: {} }, routes: { home: { to: chat } }, send: { operator_question: ['home'] }, chat_grants: { 'discord:home': { 'answer:proposals-any': ['members'] } }, chat_commands: { $access: 1 } }));
    const { id } = f.openRecord(consent, { conversation: undefined });
    markAsked(f.dir, chat);
    expect(mutateTask(f.dir, 'answer', id, { chat: 'discord:th', user: 'admin', reply: 'yes' }, '', true, 'elsewhere')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(mutateTask(f.dir, 'answer', id, { chat: 'discord:th', user: 'admin', reply: 'yes' }, '', true, 'home')).toMatchObject({ status: 'match', id });
  } finally { f.cleanup(); }
});

test('a non-decider hears not_decider before missing consent; the agent hears consent_required', () => {
  const f = fixture(); try {
    const { id } = f.openRecord();
    const close = (extra: TaskFlags) => () => mutateTask(f.dir, 'close', id, { by: 'confirmed', actor: 'x', 'reason-stdin': true, ...extra }, 'Done');
    expect(close({ chat, user: 'member' })).toThrow('not_decider');
    expect(close({})).toThrow('consent_required');
    expect(close({ chat, user: 'admin' })).toThrow('consent_required');
  } finally { f.cleanup(); }
});

for (const [parent, verdict] of [['home', 'match'], ['other', 'none']] as const) test(`CLI: a thread whose parent is ${parent} answers as that chat`, async () => {
  const f = fixture(); try {
    f.put('config.json', upgraded({ channels: { discord: {} }, routes: { home: { to: chat } }, send: { operator_question: ['home'] }, chat_grants: { 'discord:home': { 'answer:proposals-any': ['members'] } }, chat_commands: { $access: 1 } }));
    f.put('state/channel-chats.json', { discord: { chats: { th: { type: 11, parent_id: parent, fetched_at: new Date().toISOString() } } } });
    const { id } = f.openRecord(consent, { conversation: undefined });
    markAsked(f.dir, chat);
    expect(await f.ok('answer', [id, '--chat', 'discord:th', '--user', 'someone', '--reply', 'yes'])).toMatchObject({ status: verdict });
  } finally { f.cleanup(); }
});

for (const key of ['slack:home~t1', 'discord:th']) test('CLI classifies id-less answer thread ' + key, async () => {
  const f = fixture(); try {
    f.put('config.json', upgraded({ channels: {
      discord: { operators: ['admin'] },
      slack: { operators: ['admin'], attributes: { thread_id: 'thread_ts' } },
    }, routes: { a: { to: 'slack:home' }, b: { to: 'discord:parent' } }, send: { operator_question: ['a', 'b'] }, chat_commands: { $access: 1 } }));
    f.put('state/channel-chats.json', { discord: { chats: { th: { type: 11, parent_id: 'parent', fetched_at: new Date().toISOString() } } } });
    const { id } = f.openRecord(consent, { conversation: undefined });
    markAsked(f.dir, key.startsWith('slack') ? 'slack:home' : 'discord:parent');
    expect(await f.ok('answer', ['--chat', key, '--user', 'admin', '--reply', 'yes'])).toEqual({ status: 'none', reason: 'no_pending' });
    expect(await f.ok('answer', [id, '--chat', key, '--user', 'admin', '--reply', 'yes'])).toMatchObject({ status: 'match', id });
  } finally { f.cleanup(); }
});


test('CLI protected close explains missing sender without changing named-sender refusals', async () => {
  const f = fixture(); try {
    const { id } = f.openRecord(); f.answer(id);
    expect(await f.ok('close', [id, '--by', 'confirmed', '--reason-stdin'], 'Done')).toEqual({ status: 'refused', reason: 'not_decider', needs: 'chat,user' });
    expect(await f.ok('close', [id, '--chat', chat, '--user', 'member', '--by', 'confirmed', '--reason-stdin'], 'Done')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
  } finally { f.cleanup(); }
});

test('sender close derives its actor and terminal close preserves consent', async () => {
  const f = fixture(); try {
    const { id } = f.openRecord();
    expect(await f.ok('close', [id, '--local', '--by', 'confirmed', '--reason-stdin'], 'Done')).toMatchObject({ reason: 'consent_required' });
    expect((await f.run('close', [id, '--local', '--chat', 'x'])).stdout).toContain('invalid_arguments');
    f.answer(id);
    expect(() => mutateTask(f.dir, 'close', id, { chat, user: 'admin', actor: 'other', by: 'confirmed', 'reason-stdin': true }, 'Done')).toThrow('conflicting_actor:discord:admin');
    await f.ok('close', [id, '--chat', chat, '--user', 'admin', '--by', 'confirmed', '--reason-stdin'], 'Done');
    expect(f.read(id).closed_actor).toBe('discord:admin');
    const local = f.openRecord().id; f.answer(local);
    expect(() => mutateTask(f.dir, 'close', local, { local: true, actor: 'other', by: 'confirmed', 'reason-stdin': true }, 'Done')).toThrow('conflicting_actor:operator');
    await f.ok('close', [local, '--local', '--by', 'confirmed', '--reason-stdin'], 'Done');
    expect(f.read(local).closed_actor).toBe('operator');
  } finally { f.cleanup(); }
});

test('decide resolves consent and ambiguity under the writer lock', () => {
  const f = fixture(); try {
    const a = f.openRecord().id;
    const b = f.openRecord().id;
    const before = f.text(a);
    expect(mutateTask(f.dir, 'decide', undefined, { token: 'yes' }, '')).toMatchObject({ status: 'ambiguous', reason: 'multiple_pending' });
    expect(f.text(a)).toBe(before);
    mutateTask(f.dir, 'decide', b, { token: 'cancel' }, '');
    expect(f.read(b).closed_reason).toBe('Consent declined: no');
    expect(mutateTask(f.dir, 'decide', undefined, { token: 'yes' }, '')).toMatchObject({ status: 'match', id: a });
    expect(f.read(a).approved_by).toBe('operator');
    mutateTask(f.dir, 'decide', a, { token: 'cancel' }, '');
    expect(f.read(a)).toMatchObject({ closed_actor: 'operator', closed_reason: 'cancelled by the operator' });
    const plain = f.openRecord(consent, { kind: false }).id;
    mutateTask(f.dir, 'decide', plain, { token: 'cancel' }, '');
    expect(f.read(plain).closed_reason).toBe('Consent declined: no');
  } finally { f.cleanup(); }
});

test('decide numbers select positions and input no preserves resume', () => {
  const f = fixture(); try {
    const id = f.openRecord({ purpose: 'input', authority: 'admin', generation: 1, options: ['2', 'Other'] }, { kind: false }).id;
    expect(mutateTask(f.dir, 'decide', id, { token: '3' }, '')).toMatchObject({ status: 'ambiguous', reason: 'number_out_of_range' });
    expect(mutateTask(f.dir, 'decide', id, { token: '2' }, '')).toMatchObject({ answer: 'Other' });
    const other = f.openRecord({ purpose: 'input', authority: 'admin', generation: 1, resume: '/hermitd:task' }, { kind: false }).id;
    expect(mutateTask(f.dir, 'decide', other, { token: 'no' }, '')).toMatchObject({ answer: 'no', resume: '/hermitd:task' });
  } finally { f.cleanup(); }
});

test('decide close uses current result and preserves consent and named approvers', () => {
  const f = fixture(); try {
    const id = f.openRecord().id;
    expect(() => mutateTask(f.dir, 'decide', id, { token: 'close' }, '')).toThrow('consent_required');
    f.answer(id);
    mutateTask(f.dir, 'block', id, { 'result-stdin': true }, 'Ready');
    expect(mutateTask(f.dir, 'decide', id, { token: 'close' }, '')).toMatchObject({ closed_by: 'confirmed' });
    expect(f.read(id)).toMatchObject({ closed_actor: 'operator', closed_reason: 'closed by the operator' });
    const named = f.openRecord({ purpose: 'input', authority: 'admin', generation: 1 }, { kind: false, approver: 'named' }).id;
    expect(() => mutateTask(f.dir, 'decide', named, { token: 'close' }, '')).toThrow('approver_required');
  } finally { f.cleanup(); }
});

test('decide CLI treats extra shell text as invalid data and empty args as usage', async () => {
  const f = fixture(); try {
    const id = f.openRecord().id;
    const before = f.text(id);
    for (const args of [[], [id, 'yes', '$(touch pwned)']]) {
      expect(await f.ok('decide', args)).toEqual({ status: 'refused', reason: 'usage', usage: '[<id>] yes|no|<n>|close|cancel' });
    }
    expect(f.text(id)).toBe(before);
    expect(fs.existsSync(path.join(path.dirname(f.dir), 'pwned'))).toBe(false);
  } finally { f.cleanup(); }
});

test('form content is validated before recording and only the admitted admin-chat sender can arm it', async () => {
  const f = fixture();
  try {
    const form = { type: 'object', properties: {
      name: { type: 'string', minLength: 2 },
      count: { type: 'integer', default: 1 },
    }, required: ['name'] };
    const decision = { purpose: 'input', authority: 'chat', generation: 1, form, resume: 'elicit:form-key' };
    const { id } = f.openRecord(decision, { kind: false, conversation: 'discord:maintainer' });
    const answer = (value: string, user = 'member', extra: string[] = []) =>
      f.ok('answer', [id, '--chat', 'discord:maintainer', '--user', user, '--content', value, ...extra]);
    const file = path.join(f.dir, 'state/elicitation-armed.json');
    const before = f.text(id);
    expect(await answer('{"name":"Sam"}', 'unknown')).toEqual({ status: 'refused', reason: 'not_decider' });
    expect(await answer('{"name":"Sam"}', 'member', ['--generation', '2'])).toEqual({ status: 'stale' });
    expect(await answer('{"name":"x"}')).toEqual({ status: 'invalid', field: 'name', reason: 'too_short' });
    expect(await answer('{')).toEqual({ status: 'invalid', field: '', reason: 'wrong_type' });
    expect(f.text(id)).toBe(before);
    expect(fs.existsSync(file)).toBe(false);
    expect(await answer('{"name":"Sam"}')).toMatchObject({
      status: 'match', answer: 'accept', content: { name: 'Sam', count: 1 },
      next: 'Retry the same MCP tool with the same arguments.',
    });
    const arms = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(arms)['form-key'].answer).toEqual({ name: 'Sam', count: 1 });
    expect(f.read(id).waiting_on).toBeNull();
    expect(await answer('{"name":"Other"}')).toMatchObject({ status: 'none' });
    expect(fs.readFileSync(file, 'utf8')).toBe(arms);
  } finally { f.cleanup(); }
});

test('quick form answers arm through answer and decide, including decline', async () => {
  const f = fixture();
  try {
    const base = { purpose: 'input', authority: 'chat', generation: 1 };
    const open = (key: string, field: unknown, options?: string[]) => f.openRecord({
      ...base, resume: 'elicit:' + key, options,
      form: { type: 'object', properties: { value: field } },
    }, { kind: false }).id;
    const bool = { type: 'boolean' };
    const decline = open('no', bool);
    expect(await f.ok('answer', [decline, '--local', '--reply', 'no'])).toMatchObject({ status: 'match', answer: 'decline' });
    const confirm = open('yes', bool);
    expect(await f.ok('decide', [confirm, 'yes'])).toMatchObject({ status: 'match', content: { value: true } });
    const select = open('select', { type: 'string', oneOf: [{ const: 'red', title: 'Bright Red' }] }, ['Bright Red', 'decline']);
    expect(await f.ok('decide', [select, '1'])).toMatchObject({ status: 'match', answer: 'Bright Red', content: { value: 'red' } });
    const text = open('text', { type: 'string' });
    expect(await f.ok('answer', [text, '--local', '--reply', 'decline'])).toMatchObject({ status: 'match', answer: 'decline' });
    const arms = JSON.parse(fs.readFileSync(path.join(f.dir, 'state/elicitation-armed.json'), 'utf8'));
    expect(arms).toMatchObject({
      no: { answer: 'decline' }, yes: { answer: { value: true } },
      select: { answer: { value: 'red' } }, text: { answer: 'decline' },
    });
    const conventional = f.openRecord(base, { kind: false }).id;
    expect(await f.ok('answer', [conventional, '--local', '--content', '{}'])).toEqual({ status: 'refused', reason: 'no_form' });
    expect(() => f.openRecord({ ...base, unexpected: true }, { kind: false })).toThrow('invalid_decision');
  } finally { f.cleanup(); }
});

// Older versions kept approval questions for the people paired on one chat's channel, under their own authority.
test('an old approver question reads as one for whoever may confirm, and is rewritten once', async () => {
  const f = taskFixture(); try {
    f.put('config.json', { ...upgraded({ channels: { custom: { operators: ['boss'], allowed_users: ['admin', 'member', 'boss'], maintainer_channel_id: 'console' } } }),
      grants: { 'work:permission-prompt': ['custom:admin'] } });
    const old = { purpose: 'input', authority: 'approver', generation: 1, closes_on: ['yes', 'no'], resume: 'Run exactly docker ps' };
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Approval needed', done: 'Answer recorded',
      conversation: 'custom:console', 'waiting-on': 'admin', asked: true, decision: JSON.stringify(old) }, '') as { id: string };
    expect(f.text(id)).toContain('approver\\"');
    const file = path.join(f.dir, 'tasks', `${id}.md`);
    const answer = (user: string) => mutateTask(f.dir, 'answer', id, { chat: 'custom:console', user, reply: 'yes' }, '') as any;
    expect(answer('member')).toMatchObject({ status: 'refused', reason: 'not_decider' });
    expect(await f.ok('migrate-approvers', [])).toEqual({ status: 'ok', migrated: 1 });
    const once = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(decodeTask(once).decision!)).toEqual({ ...old, authority: 'admin', rights: ['work:permission-prompt'] });
    expect(await f.ok('migrate-approvers', [])).toEqual({ status: 'ok', migrated: 0 });
    expect(fs.readFileSync(file, 'utf8')).toBe(once);
    for (const user of ['member', 'boss']) expect(answer(user)).toMatchObject({ status: 'refused', reason: 'not_decider' });
    expect(answer('admin')).toMatchObject({ status: 'match', answer: 'yes', resume: 'Run exactly docker ps' });
  } finally { f.cleanup(); }
});

test('an old approver question already sent is still answered in the chat it went to', async () => {
  const f = taskFixture(); try {
    f.put('config.json', { ...upgraded({ channels: { custom: { operators: ['admin'], allowed_users: ['admin'], maintainer_channel_id: 'elsewhere' } } }), grants: { 'work:permission-prompt': ['custom:admin'] } });
    const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Approval needed', done: 'Answer recorded', conversation: 'custom:console', 'waiting-on': 'admin',
      decision: JSON.stringify({ purpose: 'input', authority: 'approver', generation: 1, resume: 'Run it' }) }, '') as { id: string };
    f.put('state/decision-deliveries.json', { [`${id}:1`]: 1 });
    expect(await f.ok('migrate-approvers', [])).toEqual({ status: 'ok', migrated: 1 });
    expect(JSON.parse(fs.readFileSync(path.join(f.dir, 'state/decision-deliveries.json'), 'utf8'))[`${id}:1`]).toMatchObject({ delivered: 1, asked: ['custom:console'] });
    expect(mutateTask(f.dir, 'answer', id, { chat: 'custom:console', user: 'admin', reply: 'yes' }, '') as any).toMatchObject({ status: 'match', answer: 'yes' });
  } finally { f.cleanup(); }
});

test('an unknown decision authority is refused', () => {
  const f = fixture(); try {
    expect(() => mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Q', done: 'A', conversation: 'custom:console', 'waiting-on': 'admin',
      decision: JSON.stringify({ purpose: 'input', authority: 'owner', generation: 1 }) }, '')).toThrow('invalid_decision');
  } finally { f.cleanup(); }
});

test('an offline close cannot consume a replacement answer at the same result revision', () => {
  const f = fixture(); try {
    const decision = { purpose: 'input', authority: 'admin', generation: 1, options: ['A', 'B'] };
    const { id } = f.openRecord(decision, { kind: false });
    f.answer(id, 'A');
    const before = f.read(id);
    mutateTask(f.dir, 'block', id, { 'waiting-on': 'admin', 'status-line': 'Again', next: 'Choose',
      decision: JSON.stringify({ ...decision, generation: 2 }) }, '');
    expect(f.answer(id, 'B')).toMatchObject({ generation: 2 });
    expect(closeAnsweredTask(f.dir, before, 'Resolved')).toMatchObject({ status: 'refused' });
    expect(f.read(id)).toMatchObject({ status: 'open', result_rev: 0 });
    f.put('state/execution.json', { cc_session_id: 'active', state: 'in_flight', at: new Date().toISOString() });
    f.put('state/task-turn.json', { task_ids: [] });
    const binding = path.join(f.dir, 'state/task-turn.json');
    const saved = fs.readFileSync(binding, 'utf8');
    expect(closeAnsweredTask(f.dir, f.read(id), 'Resolved')).toEqual(expect.objectContaining({ closed_by: 'confirmed' }));
    expect(fs.readFileSync(binding, 'utf8')).toBe(saved);
    const other = f.openRecord(decision, { kind: false }).id;
    f.answer(other, 'A');
    f.put('state/task-turn.json', { task_ids: [] });
    mutateTask(f.dir, 'close', other, { by: 'confirmed', actor: 'hermit' }, 'Done');
    expect(JSON.parse(fs.readFileSync(binding, 'utf8')).task_ids).toEqual([other]);
  } finally { f.cleanup(); }
});

test('--asked counts only a pending question that reached its decider', () => {
  const f = fixture(); try {
    f.put('state/channel-chats.json', { discord: { chats: {
      thread: { type: 11, parent_id: 'home', guild_id: 'g', fetched_at: '2026-01-01T00:00:00Z' },
      private: { type: 12, parent_id: 'home', guild_id: 'g', fetched_at: '2026-01-01T00:00:00Z' },
    } } });
    const ask = (authority: string, conversation: string | undefined, extra = {}) => mutateTask(f.dir, 'open', undefined, {
      requester: 'agent', title: 'Question', done: 'Answered', ...(conversation === undefined ? {} : { conversation }),
      'waiting-on': authority, decision: JSON.stringify({ purpose: 'input', authority, generation: 1 }), asked: true, ...extra,
    }, '') as { id: string; asked: boolean };
    const delivered = (id: string) => { const p = pendingDecisions(f.dir); return p.ok && p.records.find(row => row.task.id === id)?.delivered; };
    for (const [authority, conversation, counted] of [
      ['admin', chat, true], ['admin', 'discord:thread', true], ['admin', 'discord:home~7', true],
      ['admin', 'discord:team', false], ['admin', 'discord:private', false], ['admin', 'telegram:home', false], ['admin', undefined, false],
      ['chat', undefined, false],
      ['chat', 'discord:team', true],
    ] as const) {
      const opened = ask(authority, conversation);
      expect([authority, conversation, opened.asked]).toEqual([authority, conversation, counted]);
      expect(delivered(opened.id)).toBe(Number(counted));
    }

    // A question already saved under its key keeps the count it has.
    const key = { 'dedupe-key': 'question:vendor:x' };
    const first = ask('admin', chat, key);
    expect(first).toMatchObject({ created: true, asked: true });
    expect(ask('admin', chat, key)).toMatchObject({ id: first.id, created: false, asked: false });
    expect(delivered(first.id)).toBe(1);

    // A wait with no question has nothing to count.
    expect(mutateTask(f.dir, 'block', first.id, { 'waiting-on': 'admin', 'status-line': 'Waiting', next: 'Reply', asked: true }, '')).toMatchObject({ asked: false });
  } finally { f.cleanup(); }
});

describe('what the lab\'s own rules let one person do with tasks', () => {
  const lab = (rules: object) => ({ channels: { discord: { operators: ['admin'] } }, groups: { leads: ['discord:lead'] }, routes: { home: { to: chat } }, send: { operator_question: ['home'] },
    chat_commands: { $access: 1 }, ...rules });
  const said = (run: () => unknown): any => { try { return run(); } catch (error: any) { return { refused: error.message, open_to: error.open_to }; } };

  test('starting work is refused where the lab closed it, and the refusal names the groups', () => {
    const f = fixture(); try {
      const open = (requester: string) => said(() => mutateTask(f.dir, 'open', undefined, { title: 'Report', done: 'Sent', requester, conversation: chat }, ''));
      f.put('config.json', upgraded(lab({ chat_grants: { [chat]: { 'work:ask': ['leads'] } } })));
      expect(open('discord:member')).toEqual({ refused: 'not_allowed', open_to: ['leads'] });
      expect(open('discord:lead')).toHaveProperty('id');
      // The agent's own work is not a person's request.
      expect(open('agent')).toHaveProperty('id');
    } finally { f.cleanup(); }
  });

  test('changing a task is refused the same way, and the record stays open', () => {
    const f = fixture(); try {
      f.put('config.json', upgraded(lab({ grants: { 'work:own-task': ['leads'] } })));
      const { id } = f.openRecord();
      for (const verb of ['note', 'cancel', 'close']) {
        expect(said(() => mutateTask(f.dir, verb, id, { chat, user: 'member', ...(verb === 'note' ? {} : { 'reason-stdin': true }), ...(verb === 'close' ? { by: 'confirmed' } : {}) }, 'x'))).toEqual({ refused: 'not_allowed', open_to: ['leads'] });
      }
      expect(f.read(id).status).toBe('open');
    } finally { f.cleanup(); }
  });

  test('a listing the lab closed says who may ask for it, and a protected change names who decides', async () => {
    const f = fixture(); try {
      f.put('config.json', upgraded(lab({ grants: { 'work:chat-task': ['leads'] } })));
      const { id } = f.openRecord();
      expect(await f.ok('list', ['--chat', chat, '--user', 'member'])).toEqual({ status: 'refused', reason: 'not_allowed', open_to: ['leads'] });
      expect(await f.ok('list', ['--chat', chat, '--user', 'lead'])).not.toHaveProperty('reason');
      expect(await f.ok('cancel', [id, '--chat', chat, '--user', 'member', '--reason-stdin'], 'No')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
    } finally { f.cleanup(); }
  });

  test('the first accepted answer settles a question; a second person\'s finds nothing to answer', () => {
    const f = fixture(); try {
      f.put('config.json', upgraded(lab({ grants: { 'answer:proposals-any': ['operators', 'leads'] } })));
      const { id } = f.openRecord();
      expect(mutateTask(f.dir, 'answer', id, { chat, user: 'member', reply: 'yes' }, '', true)).toMatchObject({ status: 'refused', open_to: ['operators', 'leads'] });
      expect(mutateTask(f.dir, 'answer', id, { chat, user: 'lead', reply: 'yes' }, '', true)).toMatchObject({ status: 'match', id });
      expect(mutateTask(f.dir, 'answer', id, { chat, user: 'admin', reply: 'no' }, '', true)).toMatchObject({ status: 'none' });
      expect(f.read(id).approved_by).toBe('lead');
    } finally { f.cleanup(); }
  });

  test('answering for the agent and accepting its offers are separate rights', () => {
    const f = fixture(); try {
      f.put('config.json', upgraded(lab({ grants: { 'answer:questions': ['leads'] } })));
      const { id } = f.openRecord();
      expect(mutateTask(f.dir, 'answer', id, { chat, user: 'lead', reply: 'yes' }, '', true)).toMatchObject({ status: 'refused', open_to: ['operators'] });
      expect(mutateTask(f.dir, 'answer', id, { chat, user: 'admin', reply: 'yes' }, '', true)).toMatchObject({ status: 'match' });
    } finally { f.cleanup(); }
  });
});
