// Where the agent's own messages go once the lab has routes: each kind to its chats or the host, nothing to a
// chat that was not chosen, and nothing out of a private chat.
//
// Usage: bun run test hermitd -- tests/delivery.test.ts   (from the repo root)

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { markAsked } from './helpers/tasks';
import { setupWorkdir } from './helpers/workdir';
import { accessPolicy, freshAccessRecord, may } from '../scripts/lib/access';
import { audienceVisible, briefVisibility, recallScope, rowAudience } from '../scripts/lib/channel-auth';
import { logMessage, rows } from '../scripts/lib/channel-log';
import { sendOperatorNotice, type OperatorNotice } from '../scripts/lib/channel-send';
import { deliveryDue, pendingDecisions, recordDecisionAttempts, tasksFor, taskView, waitingOnHost } from '../scripts/lib/decisions';
import { briefDigest, briefView } from '../scripts/lib/brief-digest';
import { costLogPath } from '../scripts/lib/cc-compat';
import { loadMessages } from '../scripts/lib/messages';
import { loadDashboardState } from '../scripts/lib/dashboard';
import { search } from '../scripts/lib/search';
import { composeStatusReply } from '../scripts/lib/prompt-stages/channel-status-responder';
import { projectStatus } from '../scripts/lib/hermit-status';
import { decodeTask, encodeTask, mutateTask, readTasks } from '../scripts/lib/tasks';

const wd = setupWorkdir();
const dir = path.join(wd.dir, '.hermit');
const sent: [chat: string, text: string][] = [];
const refuse = new Set<string>();
const server = Bun.serve({ port: 0, async fetch(req) {
  const [, , chat] = new URL(req.url).pathname.split('/');
  if (req.method === 'GET') return Response.json(CHATS[chat] ?? {}, { status: CHATS[chat] ? 200 : 404 });
  sent.push([chat, (await req.json() as any).content]);
  return Response.json({ code: refuse.has(chat) ? 10003 : 0 }, { status: refuse.has(chat) ? 404 : 200 });
} });
/** C1 home, C8 finance, C9 lab, T1 a public thread of the team chat C5, T9 a public thread of the lab chat. D1 is the admin's own chat, D2 another person's, D3 a group. */
const CHATS: Record<string, object> = { C1: { type: 0 }, C5: { type: 0 }, C8: { type: 0 }, C9: { type: 0 }, T1: { type: 11, parent_id: 'C5' }, T9: { type: 11, parent_id: 'C9' },
  D4: { type: 11, recipients: [{ id: '100200' }] }, D1: { type: 1, recipients: [{ id: '100200' }] }, D2: { type: 1, recipients: [{ id: 'someone' }] }, D3: { type: 3, recipients: [{ id: '100200' }, { id: 'someone' }] } };
const previous = process.env.HERMIT_DISCORD_API_URL;
process.env.HERMIT_DISCORD_API_URL = `http://127.0.0.1:${server.port}`;
afterAll(() => {
  if (previous === undefined) delete process.env.HERMIT_DISCORD_API_URL; else process.env.HERMIT_DISCORD_API_URL = previous;
  server.stop(true); wd.cleanup();
});

const routes = { home: { to: 'discord:C1' }, finance: { to: 'discord:C8' }, lab: { to: 'discord:C9', private: true } };
function lab(extra: any = {}): any {
  const token = path.join(wd.dir, 'discord');
  fs.mkdirSync(token, { recursive: true });
  fs.writeFileSync(path.join(token, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
  const { discord, record, ...top } = extra;
  const config = { routes, ...top, chat_commands: { $access: { ...freshAccessRecord(), ...record } }, channels: { discord: { enabled: true, operators: ['BOSS'], state_dir: token, ...discord }, ...top.channels } };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  return config;
}
const notice = async (value: OperatorNotice) => { sent.length = 0; const out = await sendOperatorNotice(dir, value); return { out, sent: [...sent].sort() }; };
const findings = () => { try { return fs.readFileSync(path.join(dir, 'state/watchdog-events.jsonl'), 'utf8'); } catch { return ''; } };
const task = (conversation?: string, extra = {}) => (mutateTask(dir, 'open', undefined, { requester: 'agent', title: 'Quarry work', done: 'Done', ...(conversation && { conversation }), ...extra }, '') as { id: string }).id;

beforeEach(() => {
  for (const name of ['tasks', 'compiled', 'state']) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const name of ['tasks', 'compiled', 'state']) fs.mkdirSync(path.join(dir, name));
  refuse.clear();
});

describe('each kind goes where the lab sends it', () => {
  test.serial('with no send rules, briefings go home and everything else stays on the host', async () => {
    lab();
    expect((await notice({ client: 'NEWS' })).sent).toEqual([['C1', 'NEWS']]);
    for (const kind of ['technical', 'spend', 'operator_question', 'maintenance', 'deploys']) {
      const { out, sent } = await notice({ client: `text ${kind}`, kind });
      expect(sent, kind).toEqual([]);
      expect(out.client ?? out.maintainer, kind).toMatchObject({ ok: true, route: 'findings', delivered: true });
      expect(findings()).toContain(`text ${kind}`);
    }
  });

  test.serial('a kind reaches each of its chats once, and two parts for one chat are one message', async () => {
    lab({ send: { spend: ['finance', 'lab', 'money'], briefing: ['home', 'finance'], deploys: ['finance'] }, routes: { ...routes, money: { to: 'discord:C8' } } });
    expect((await notice({ client: 'NEWS', maintainer: { text: '$5' }, kind: 'spend' })).sent).toEqual([['C1', 'NEWS'], ['C8', 'NEWS\n\n$5'], ['C9', '$5']]);
    expect((await notice({ client: 'v2 is out', kind: 'deploys' })).sent).toEqual([['C8', 'v2 is out']]);
  });

  test.serial('a broken list, a route to nowhere and a chat that refuses never move the text to another chat', async () => {
    lab({ send: { spend: ['finance', 'typo'] } });
    expect((await notice({ maintainer: { text: '$5' }, kind: 'spend' })).sent).toEqual([]);

    lab({ send: { spend: ['finance', 'lab'] } });
    refuse.add('C8');
    const { out, sent } = await notice({ maintainer: { text: '$6' }, kind: 'spend' });
    expect(sent).toEqual([['C8', '$6'], ['C9', '$6']]);
    expect(out.maintainer).toMatchObject({ delivered: false, partial: true, receipts: [{ route: 'finance', ok: false }, { route: 'lab', ok: true }] });
    expect(findings()).toContain('$6');

    lab({ send: { spend: ['old'] }, routes: { ...routes, old: { to: 'slack:C7' } }, channels: { slack: { enabled: false } } });
    const off = await notice({ maintainer: { text: '$7' }, kind: 'spend' });
    expect(off.sent).toEqual([]);
    expect(off.out.maintainer).toMatchObject({ delivered: false, route: 'findings' });
  });

  test.serial('two chats without a send path are both handed to the caller', async () => {
    lab({ send: { briefing: ['a', 'b', 'home'] }, routes: { ...routes, a: { to: 'slack:C1' }, b: { to: 'slack:C2' } }, channels: { slack: { enabled: true } } });
    const { out, sent } = await notice({ client: 'NEWS', relay: true });
    expect(sent).toEqual([['C1', 'NEWS']]);
    expect(out.relay).toEqual({ channel: 'slack', chat_id: 'C1', also: [{ channel: 'slack', chat_id: 'C2' }] });
    expect(out.client).toMatchObject({ ok: true });
  });
});

test.serial('who may ask for spending and where spending is sent are separate choices', async () => {
  const person = (user: string) => ({ source: 'discord', conversation: 'discord:C1', chatId: 'C1', parent: { status: 'none' as const }, user, verified: user, alone: true });
  const people = { groups: { finance: ['discord:FIN'] } };
  for (const granted of [false, true]) for (const routed of [false, true]) {
    const config = lab({ ...people, ...(granted && { grants: { see_costs: ['operators', 'finance'] } }), ...(routed && { send: { spend: ['finance'] } }) });
    // FIN is not a reader of C8, and everyone in C8 reads what arrives there.
    expect(may(config, accessPolicy(config), person('FIN'), 'see_costs').allowed).toBe(granted);
    expect(may(config, accessPolicy(config), person('READER'), 'see_costs').allowed).toBe(false);
    expect((await notice({ maintainer: { text: '$5' }, kind: 'spend' })).sent).toEqual(routed ? [['C8', '$5']] : []);
  }
});

describe('operating questions', () => {
  const ask = (conversation: string | undefined, extra = {}) => {
    const id = task(conversation, { 'waiting-on': 'admin', decision: '{"purpose":"input","authority":"admin","generation":1,"closes_on":["no"],"resume":"Change it"}', ...extra });
    return { id, decision: { task: id, generation: 1 } };
  };
  const delivered = (id: string) => { const all = pendingDecisions(dir); return all.ok && all.records.find(row => row.task.id === id)?.delivered; };

  const asked = ([, text]: [string, string]) => text === 'May I?';

  test.serial('they go to their route, count there, and stay on the host without one', async () => {
    lab({ send: { operator_question: ['lab'] } });
    const one = ask('discord:C5');
    expect((await notice({ client: 'May I?', decision: one.decision })).sent.filter(asked)).toEqual([['C9', 'May I?']]);
    expect(delivered(one.id)).toBe(1);
    lab();
    const two = ask(undefined);
    expect((await notice({ client: 'May I?', task: two.id })).sent).toEqual([]);
    expect((await notice({ client: 'May I?', decision: two.decision })).sent).toEqual([]);
    expect(delivered(two.id)).toBe(0);
  });

  test.serial('a settings question the old home chat could not see stays on the host until the lab picks a route', async () => {
    const hold = { source: 'discord', home: 'C1', shared: ['discord:C8'], channel_wide: false };
    const send = { operator_question: ['home'] };
    for (const [record, chat, goes] of [[{ settings_hold: hold }, 'C5', false], [{ settings_hold: hold }, 'C8', true], [{ settings_hold: { ...hold, channel_wide: true } }, 'C5', true], [{}, 'C5', true]] as const) {
      lab({ send, record });
      const { decision, id } = ask(`discord:${chat}`, { 'dedupe-key': `settings:${chat}${JSON.stringify(record).length}` });
      expect((await notice({ client: 'May I?', decision })).sent.filter(asked)).toEqual(goes ? [['C1', 'May I?']] : []);
      expect((await notice({ client: 'May I?', task: id })).sent.filter(asked)).toEqual(goes ? [['C1', 'May I?']] : []);
    }
    const old = ask('discord:C5');
    lab({ send, record: { held_questions: [`${old.id}:1`] } });
    expect((await notice({ client: 'May I?', decision: old.decision })).sent.filter(asked)).toEqual([]);
  });

  test.serial('the chat it came up in hears once that an answer is awaited, in its language, never what was asked', async () => {
    lab({ language: 'pt', send: { operator_question: ['finance'] } });
    const { id } = ask('discord:C5');
    const value: OperatorNotice = { maintainer: { text: 'Raise the cap to 90?', fallback: 'primary' }, client: 'Raise the cap?', task: id };
    const first = (await notice(value)).sent;
    expect(first.map(([chat]) => chat)).toEqual(['C5', 'C8']);
    expect(first[0][1]).not.toContain('cap');
    expect(first[0][1]).toBe(loadMessages(dir, 'pt').t('question_waiting'));
    expect(first[1][1]).toBe('Raise the cap to 90?');
    expect((await notice(value)).sent.map(([chat]) => chat)).toEqual(['C8']);
    // Asked where it came up, the question itself is there.
    lab({ send: { operator_question: ['home'] } });
    expect((await notice({ client: 'May I?', task: ask('discord:C1').id })).sent).toEqual([['C1', 'May I?']]);
    // On the host alone it is still awaited, and still not told.
    lab();
    expect((await notice({ client: 'May I?', task: ask('discord:C5').id })).sent.map(([chat, text]) => [chat, text.includes('May I')])).toEqual([['C5', false]]);
  });

  test.serial('a question no chat gets wakes nobody and is named only on the host, until a route is picked', async () => {
    const config = lab({ dashboard_detail: 'full' });
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
    const { id } = ask('discord:C5', { title: 'Open the vault?' });
    const row = () => { const all = pendingDecisions(dir); if (!all.ok) throw new Error('unreadable'); return all.records.find(record => record.task.id === id)!; };
    expect(row()).toMatchObject({ host: true, delivered: 0 });
    expect(deliveryDue(row(), Date.now())).toBe(false);
    expect(waitingOnHost(dir)).toMatchObject([{ id, question: 'Open the vault?', choices: ['yes', 'no'] }]);

    const env = { AGENT_DIR: dir, EVAL_HERMIT_RESIDENT: '1' };
    const start = (script: string, source: string) => runScript(script, { cwd: wd.dir, env, stdin: JSON.stringify({ session_id: 's1', source }) });
    for (const source of ['startup', 'resume', 'clear', 'compact']) {
      const [host, shared] = [await start('host-questions.ts', source), await start('startup-context.ts', source)];
      const out = JSON.parse(host.stdout);
      expect(Object.keys(out)).toEqual(['systemMessage']);
      expect(out.systemMessage).toContain('Open the vault?');
      expect(out.systemMessage).toContain(id);
      expect(shared.exitCode).toBe(0);
      expect(shared.stdout, source).not.toContain('vault');
    }
    const digest = await runScript('brief-digest.ts', { cwd: wd.dir, env, args: [dir, 'morning', '--agent'] });
    const seen = [JSON.stringify(loadDashboardState(dir)), digest.stdout, (await runScript('generate-summary.ts', { cwd: wd.dir, env, stdin: '{}' })).stdout,
      ...fs.readdirSync(path.join(dir, 'state')).map(name => fs.readFileSync(path.join(dir, 'state', name), 'utf8'))];
    for (const text of seen) expect(text).not.toContain('vault');

    // A route picked later asks the waiting question; what was already spent stays spent.
    recordDecisionAttempts(dir, [`${id}:1`], Date.now() - 48 * 3600000, true);
    lab({ ...config, send: { operator_question: ['finance'] } });
    expect(row()).toMatchObject({ host: false, delivered: 1 });
    expect(deliveryDue(row(), Date.now())).toBe(true);
    expect(waitingOnHost(dir)).toEqual([]);
    expect((await start('host-questions.ts', 'startup')).stdout).toBe('');
    expect((await notice({ client: 'Open the vault?', decision: { task: id, generation: 1 } })).sent.map(([chat]) => chat)).toEqual(['C5', 'C8']);
    expect(row().delivered).toBe(2);
    expect((await notice({ client: 'Open the vault?', decision: { task: id, generation: 1 } })).sent).toEqual([]);
  });

  test.serial('two sends of one question at once cost two deliveries, and each question keeps its own count', async () => {
    lab({ send: { operator_question: ['finance'] } });
    const [one, two] = [ask('discord:C8'), ask('discord:C8')];
    await Promise.all([notice({ client: 'One?', decision: one.decision }), notice({ client: 'Two?', decision: two.decision }), notice({ client: 'One?', decision: one.decision })]);
    const counts = [delivered(one.id), delivered(two.id)] as number[];
    const asked = await (async () => { sent.length = 0; for (const { decision } of [one, two]) for (let i = 0; i < 3; i++) await sendOperatorNotice(dir, { client: 'Again?', decision }); return sent.length; })();
    // Whatever landed at first, no question is ever asked more than twice.
    expect(asked).toBe(4 - counts[0] - counts[1]);
    expect([delivered(one.id), delivered(two.id)]).toEqual([2, 2]);
  });

  test.serial('work a person asked for keeps its place in shared context, only its question waits on the host', async () => {
    lab();
    const id = task('discord:C5', { requester: 'discord:u1', title: 'Quarry report' });
    mutateTask(dir, 'block', id, { 'waiting-on': 'admin', 'status-line': 'Waiting', next: 'Send it', decision: '{"purpose":"input","authority":"admin","generation":1}' }, '');
    const shared = await runScript('startup-context.ts', { cwd: wd.dir, env: { AGENT_DIR: dir, EVAL_HERMIT_RESIDENT: '1' }, stdin: JSON.stringify({ session_id: 's2', source: 'clear' }) });
    expect(shared.stdout).toContain('Quarry report');
    expect(waitingOnHost(dir).map(row => row.id)).toEqual([id]);
  });
});

describe('what a question may show, and where it is answered', () => {
  const ask = (conversation: string | undefined, extra = {}) => task(conversation, { 'waiting-on': 'admin', title: 'Open the vault?',
    decision: '{"purpose":"input","authority":"admin","generation":1}', ...extra });
  const reply = (chat: string, id?: string) => mutateTask(dir, 'answer', id, { chat, user: 'BOSS', reply: 'yes' }, '') as any;
  const known = () => fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));

  test.serial('a bare reply answers only in a chat the question was asked in', async () => {
    lab({ send: { operator_question: ['finance'] } });
    known();
    const id = ask('discord:C5');
    for (const chat of ['discord:C1', 'discord:C5', 'discord:C9']) expect(reply(chat), chat).toEqual({ status: 'none', reason: 'no_pending' });
    // Nor in the chosen chat before the question landed there, by its id or not; a refused send changes nothing.
    refuse.add('C8');
    await notice({ client: 'May I?', task: id });
    refuse.delete('C8');
    expect(reply('discord:C8')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(reply('discord:C8', id)).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
    // Asked there, then routed elsewhere: the answer still belongs where the question is.
    await notice({ client: 'May I?', task: id });
    lab({ send: { operator_question: ['home'] } });
    expect(reply('discord:C1')).toEqual({ status: 'none', reason: 'no_pending' });
    expect(reply('discord:C8')).toMatchObject({ status: 'match', id });
    // On the host alone, no chat's "yes" is about it.
    lab();
    const held = ask('discord:C1');
    expect(reply('discord:C1')).toEqual({ status: 'none', reason: 'no_pending' });
    // Nor does naming it there help: it is answered where it was asked, or on the host.
    expect(reply('discord:C1', held)).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
    expect(mutateTask(dir, 'answer', held, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'match', id: held });
  });

  test.serial('the words of an admin question reach only the chat it is asked in, whatever parts the sender used', async () => {
    lab({ send: { operator_question: ['finance'], technical: ['home'] } });
    for (const value of [{ client: 'VAULT', maintainer: { text: 'DETAIL' } }, { client: 'VAULT', maintainer: { text: 'DETAIL', fallback: 'findings' as const } }, { client: 'VAULT' }, { maintainer: { text: 'VAULT' } }]) {
      const { sent } = await notice({ ...value, task: ask('discord:C5') });
      expect(sent.filter(([, text]) => /VAULT|DETAIL/.test(text)).map(([chat]) => chat), JSON.stringify(value)).toEqual(['C8']);
    }
  });

  test.serial('a question kept on the host is in no search, with or without a person behind the work', async () => {
    lab({ dashboard_detail: 'full' });
    known();
    ask('discord:C5');
    ask('discord:C5', { requester: 'discord:u1' });
    const named = task('discord:C5', { requester: 'discord:u1', title: 'Vault report' });
    expect(search(dir, 'vault', { type: 'task' }).map(hit => path.basename(hit.path, '.md'))).toEqual([named]);
    mutateTask(dir, 'block', named, { 'waiting-on': 'admin', 'status-line': 'Which key opens it?', next: 'Send it', decision: '{"purpose":"input","authority":"admin","generation":1}' }, '');
    // The host reads the question, not only the name of the work, and a page shows the work without it.
    expect(waitingOnHost(dir).find(row => row.id === named)?.question).toBe('Which key opens it?');
    const page = loadDashboardState(dir);
    expect(page.tasks.map(row => row.title)).toEqual(['Vault report']);
    expect(JSON.stringify(page)).not.toContain('Which key');
  });

  test.serial('sensitive question text stays out of the log', async () => {
    lab({ send: { operator_question: ['finance'] } });
    const id = ask('discord:C8');
    expect((await notice({ client: 'x', maintainer: { text: 'SECRET?', sensitive: true }, decision: { task: id, generation: 1 } })).sent.map(([chat]) => chat)).toEqual(['C8']);
    expect(rows(dir).rows).toEqual([]);
  });

  test.serial('a send that reached one of its chats is a delivery, one that reached none is not, and none goes past two', async () => {
    lab({ send: { operator_question: ['home', 'finance'] } });
    const id = ask('discord:C8');
    const count = () => { const all = pendingDecisions(dir); return all.ok && all.records.find(row => row.task.id === id)?.delivered; };
    refuse.add('C1').add('C8');
    await notice({ client: 'May I?', task: id });
    expect(count()).toBe(0);
    refuse.delete('C8');
    await notice({ client: 'May I?', task: id });
    expect(count()).toBe(1);
    await notice({ client: 'May I?', decision: { task: id, generation: 1 } });
    expect(count()).toBe(2);
    expect((await notice({ client: 'May I?', maintainer: { text: 'DETAIL' }, task: id })).sent).toEqual([]);
  });

  test.serial('a requester is asked at most twice, and the technical part still goes out', async () => {
    lab({ send: { technical: ['lab'] } });
    known();
    const id = task('discord:C5', { requester: 'discord:MEM', 'waiting-on': 'requester', decision: '{"purpose":"input","authority":"requester","generation":1}' });
    for (let i = 0; i < 2; i++) expect((await notice({ client: 'Which colour?', task: id })).sent).toEqual([['C5', 'Which colour?']]);
    const third = await notice({ client: 'Which colour?', maintainer: { text: 'DETAIL' }, task: id });
    expect(third.sent).toEqual([['C9', 'DETAIL']]);
    expect(third.out.client).toMatchObject({ ok: false, error: 'decision_budget_spent' });
  });

  test.serial('a later question on a record never inherits the asks of the one before', async () => {
    lab({ send: { operator_question: ['finance'] } });
    known();
    const id = ask('discord:C5');
    await notice({ client: 'May I?', task: id });
    expect(reply('discord:C8')).toMatchObject({ status: 'match', id });
    mutateTask(dir, 'block', id, { 'result-stdin': true, 'waiting-on': 'requester' }, 'Opened');
    mutateTask(dir, 'block', id, { 'status-line': 'Close it again?', next: 'Close', 'waiting-on': 'admin', option: ['Yes', 'No'] }, '');
    expect(reply('discord:C8')).toEqual({ status: 'none', reason: 'no_pending' });
    expect((await notice({ client: 'Close it?', task: id })).sent).toEqual([['C5', loadMessages(dir, 'en').t('question_waiting')], ['C8', 'Close it?']]);
  });

  test.serial('a chat that was not asked sees the question in no brief, page or search, before and after the answer', async () => {
    const config = lab({ send: { operator_question: ['finance'] } });
    known();
    const id = ask('discord:C5');
    await notice({ client: 'May I?', task: id });
    const named = async (chat: string) => JSON.stringify(await briefDigest(dir, 'morning', new Date(), { chat })).includes('vault');
    const at = async () => [await named('discord:C1'), await named('discord:C5'), tasksFor(dir, ['discord:C8']).length !== 1, search(dir, 'vault', { type: 'task', chat: 'discord:C1' }).length, JSON.stringify(loadDashboardState(dir)).includes('vault')];
    expect(await at()).toEqual([false, false, false, 0, false]);
    expect(config.dashboard_detail).not.toBe('full');
    expect(reply('discord:C8')).toMatchObject({ status: 'match', id });
    expect(await at()).toEqual([false, false, false, 0, false]);
  });

  test.serial('a question answered on the host stays out of every chat', async () => {
    lab({ dashboard_detail: 'full' });
    known();
    const id = ask('discord:C5');
    expect(mutateTask(dir, 'answer', id, { local: true, reply: 'yes' }, '')).toMatchObject({ status: 'match', id });
    expect(search(dir, 'vault', { type: 'task' })).toEqual([]);
    expect(JSON.stringify(loadDashboardState(dir))).not.toContain('vault');
    expect(JSON.stringify(await briefDigest(dir, 'morning', new Date(), { agent: true }))).not.toContain('vault');
  });

  test.serial('an approver question marked sensitive stays out of the log', async () => {
    lab();
    const id = task('discord:C5', { 'waiting-on': 'admin' });
    const file = path.join(dir, 'tasks', `${id}.md`);
    fs.writeFileSync(file, encodeTask({ ...decodeTask(fs.readFileSync(file, 'utf8')), decision: '{"purpose":"input","authority":"approver","generation":1}' }));
    expect((await notice({ client: 'x', maintainer: { text: 'SECRET?', sensitive: true }, decision: { task: id, generation: 1 } })).sent).toEqual([['C5', 'SECRET?']]);
    expect(rows(dir).rows.map(row => row.text).join(' ')).not.toContain('SECRET');
  });

  test.serial('three task sends at once, from three processes, ask it at most twice', async () => {
    lab({ send: { operator_question: ['finance'] } });
    const id = ask('discord:C8');
    sent.length = 0;
    await Promise.all([1, 2, 3].map(() => runScript('channel-send.ts', { cwd: wd.dir, env: { AGENT_DIR: dir }, args: [dir, '--notice', '--task', id], stdin: JSON.stringify({ client: 'May I?' }) })));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThanOrEqual(2);
    for (let i = 0; i < 3; i++) await sendOperatorNotice(dir, { client: 'May I?', task: id });
    expect(sent).toHaveLength(2);
  });

  test.serial('two asks at once give the chat one waiting line', async () => {
    lab({ send: { operator_question: ['finance'] } });
    const id = ask('discord:C5');
    sent.length = 0;
    await Promise.all([1, 2].map(() => sendOperatorNotice(dir, { client: 'May I?', task: id })));
    expect(sent.filter(([chat]) => chat === 'C5')).toHaveLength(1);
  });
});

test.serial('a brief that goes to several chats shows what every one of them may see', async () => {
  const config = lab({ send: { briefing: ['finance', 'home'] }, routes: { ...routes, desk: { to: 'discord:C8', private: true } }, routines: [{ id: 'brief', schedule: '0 8 * * *' }, { id: 'desk', schedule: '0 8 * * *', chat: 'discord:C8' }] });
  fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
  const [desk, home] = [task('discord:C8'), task('discord:C1')];
  const records = [{ id: desk, audience: 'discord:C8' }, { id: home, audience: 'discord:C1' }];
  const ids = async (routine: string) => (await briefView(dir, config, { routine }, records)).visible.map(row => row.id);
  expect(await ids('brief')).not.toContain(desk);
  expect(await ids('desk')).toContain(desk);
});

describe('a home chat that is one admin\'s own, before the host converts the settings', () => {
  const old = (channel: string, chat: string, extra = {}, top = {}) => {
    const state_dir = path.join(wd.dir, 'discord');
    fs.mkdirSync(state_dir, { recursive: true });
    fs.writeFileSync(path.join(state_dir, '.env'), 'DISCORD_BOT_TOKEN=test-token\nTELEGRAM_BOT_TOKEN=test-token\n');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: { [channel]: { enabled: true, operators: ['100200'], default_chat_id: chat, state_dir, ...extra } }, ...top }));
  };
  const open = (extra = {}) => task(undefined, { 'waiting-on': 'admin', title: 'Open the vault?', decision: '{"purpose":"input","authority":"admin","generation":1}', ...extra });

  test.serial('admin questions stay there when the channel proves whose chat it is, and on the host when it does not', async () => {
    for (const [chat, goes] of [['D1', true], ['D2', false], ['D3', false], ['D4', false], ['C1', false], ['GONE', false]] as const) {
      fs.rmSync(path.join(dir, 'state/channel-chats.json'), { force: true });
      old('discord', chat);
      const id = open();
      expect((await notice({ client: 'May I?', decision: { task: id, generation: 1 } })).sent, chat).toEqual(goes ? [[chat, 'May I?']] : []);
      expect(waitingOnHost(dir).some(row => row.id === id), chat).toBe(!goes);
      expect((mutateTask(dir, 'answer', id, { chat: `discord:${chat}`, user: '100200', reply: 'yes' }, '') as any).status, chat).toBe(goes ? 'match' : 'refused');
    }
    // A chat stored before anyone asked who it is with is looked up again.
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: { D1: { type: 1 } } } }));
    old('discord', 'D1');
    expect((await notice({ client: 'May I?', decision: { task: open(), generation: 1 } })).sent).toEqual([['D1', 'May I?']]);
  });

  test.serial('Telegram proves it by the id alone; a channel that cannot say keeps it on the host', () => {
    for (const [channel, chat, goes] of [['telegram', '100200', true], ['telegram', '-100200', false], ['telegram', '300', false], ['someother', '100200', false], ['someother', '42', false]] as const) {
      old(channel, chat, chat === '42' ? { operators: ['42'] } : {});
      const id = open();
      expect(waitingOnHost(dir).some(row => row.id === id), `${channel} ${chat}`).toBe(!goes);
    }
    // A settings question that chat could not see before stays on the host.
    old('telegram', '100200', {}, { operator_profile: 'non-technical' });
    const [settings, other] = [open({ conversation: 'telegram:-5', 'dedupe-key': 'settings:x' }), open({ conversation: 'telegram:-5' })];
    expect(waitingOnHost(dir).map(row => row.id)).toContain(settings);
    expect(waitingOnHost(dir).map(row => row.id)).not.toContain(other);
  });
});

describe('spending and upkeep', () => {
  test.serial('figures and upkeep follow their own kinds, and the page follows none of them', async () => {
    lab();
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
    const costs = costLogPath(dir);
    fs.mkdirSync(path.dirname(costs), { recursive: true });
    fs.writeFileSync(costs, JSON.stringify({ timestamp: new Date(Date.now() - 86400000).toISOString(), session_id: 's', source: 'other', model: 'sonnet', bucket: 'tasks', task_id: task('discord:C1'), total_tokens: 10, estimated_cost_usd: 1.5 }) + '\n');
    for (const [send, spend, upkeep] of [[{ spend: ['finance'] }, 'C8', undefined], [{ maintenance: ['home'] }, undefined, 'C1'], [{}, undefined, undefined]] as const) {
      for (const detail of ['full', 'summary'] as const) {
        lab({ send, dashboard_detail: detail });
        expect((await notice({ kind: 'spend', maintainer: { text: '$4.20 today' } })).sent).toEqual(spend ? [[spend, '$4.20 today']] : []);
        expect((await notice({ kind: 'maintenance', client: 'Checked over' })).sent).toEqual(upkeep ? [[upkeep, 'Checked over']] : []);
        const page = loadDashboardState(dir);
        expect(page.detail).toBe(detail);
        // A page the lab made itself reads the same data, so a summary carries no figure.
        expect([page.today_cost_usd, page.today_tokens]).toEqual(detail === 'full' ? [0, 0] : [null, null]);
        expect(page.tasks.map(row => row.cost)).toEqual([detail === 'full' ? 1.5 : 0]);
      }
    }
    fs.rmSync(costs);
  });
});

describe('a private chat', () => {
  test.serial('its work never leaves it, and other routes to the same chat do not open it', async () => {
    lab({ send: { technical: ['finance', 'also'], operator_question: ['finance'] }, routes: { ...routes, also: { to: 'discord:C9' } } });
    for (const chat of ['discord:C9', 'discord:T9']) {
      const { sent } = await notice({ client: 'PLAIN', maintainer: { text: 'DETAIL' }, task: task(chat) });
      expect(sent).toEqual(chat === 'discord:C9' ? [['C9', 'PLAIN\n\nDETAIL']] : [['C9', 'DETAIL'], ['T9', 'PLAIN']]);
    }
    expect((await notice({ client: 'PLAIN', maintainer: { text: 'DETAIL' }, task: task('discord:C5') })).sent).toEqual([['C5', 'PLAIN'], ['C8', 'DETAIL'], ['C9', 'DETAIL']]);
    // Nor does a line written about it elsewhere, such as a helper's note for whoever keeps the agent.
    expect((await notice({ maintainer: { text: 'DETAIL' }, kind: 'operator_question', origin: 'discord:T9' })).sent).toEqual([]);
    expect((await notice({ maintainer: { text: 'DETAIL' }, kind: 'operator_question', origin: 'discord:C5' })).sent).toEqual([['C8', 'DETAIL']]);
    // A private thread that is gone does not hand its text to the open chat around it.
    lab({ routes: { ...routes, desk: { to: 'discord:T1', private: true } } });
    refuse.add('T1');
    expect((await notice({ client: 'PLAIN', task: task('discord:T1') })).sent.filter(([, text]) => text.includes('PLAIN'))).toEqual([['T1', 'PLAIN']]);
  });

  test.serial('search, briefs and pages elsewhere leave it out, whatever is shared', async () => {
    const wide = { chat_grants: { 'discord:C5': { recall_all: ['members'] } }, dashboard_detail: 'full', discord: { isolate_chats: false, shared_chats: ['C9'] } };
    const config = lab(wide);
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
    for (const [chat_id, text] of [['C9', 'quarry lab'], ['T9', 'quarry lab thread'], ['C5', 'quarry team'], ['UNSEEN', 'quarry unknown']]) logMessage(dir, { source: 'discord', chat_id, direction: 'in', text });
    const found = (chat?: string) => search(dir, 'quarry', { type: 'channel', ...(chat && { chat }) }).map(hit => hit.text).sort();
    expect(found()).toEqual(['quarry team']);
    for (const chat of ['discord:C5', 'discord:C1']) expect(found(chat), chat).toEqual(['quarry team']);
    expect(found('discord:C9')).toEqual(['quarry lab', 'quarry lab thread', 'quarry team']);
    expect(rowAudience(config, 'discord', 'C9', dir)).toBe('discord:C9');
    expect(rowAudience(lab({ ...wide, discord: { shared_chats: ['T9', 'C5'] } }), 'discord', 'T9', dir)).toBe('discord:T9');
    expect(rowAudience(lab({ ...wide, discord: { shared_chats: ['T9', 'C5'] } }), 'discord', 'C5', dir)).toBe('shared');
    lab(wide);
    expect(audienceVisible(recallScope(config, 'discord', 'C5', dir), 'discord:T9')).toBe(false);

    const [inside, outside] = [task('discord:T9'), task('discord:T1')];
    const records = [{ id: inside, audience: 'discord:T9' }, { id: outside, audience: 'discord:T1' }];
    expect((await briefVisibility(dir, config, 'discord:C1', records)).visible.map(row => row.id)).toEqual([outside]);
    expect((await briefVisibility(dir, config, 'discord:C9', records)).visible.map(row => row.id)).toContain(inside);
    const page = loadDashboardState(dir);
    expect(page.tasks.map((row: any) => path.basename(row.source_path, '.md'))).toEqual([outside]);
    expect(page.by_person.flatMap(person => person.promised.map(row => row.id))).toEqual([outside]);
  });

  test.serial('a chat id with its own colons is private too', () => {
    const room = 'matrix:!lab:example.org';
    lab({ routes: { ...routes, desk: { to: room, private: true } }, dashboard_detail: 'full', channels: { matrix: { enabled: true } } });
    logMessage(dir, { source: 'matrix', chat_id: '!lab:example.org', direction: 'in', text: 'quarry room' });
    expect(search(dir, 'quarry')).toEqual([]);
    expect(search(dir, 'quarry', { chat: 'discord:C5' })).toEqual([]);
    expect(search(dir, 'quarry', { chat: room })).toHaveLength(1);
  });

  test.serial('the weekly page counts its closed work without naming it', async () => {
    lab();
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
    for (const [chat, title] of [['discord:C9', 'Lab secret'], ['discord:C5', 'Team work']]) {
      const id = task(chat, { title });
      mutateTask(dir, 'close', id, { local: true, by: 'confirmed', actor: 'operator', 'reason-stdin': true }, 'Done');
    }
    const r = await runScript('weekly-review.ts', { args: [dir], cwd: wd.dir, env: { AGENT_DIR: dir } });
    const text = fs.readFileSync(JSON.parse(r.stdout).path, 'utf8');
    expect(text).toContain('2 tasks closed');
    expect(text).toContain('Team work');
    expect(text).not.toContain('Lab secret');
  });

  test.serial('sensitive text is kept out of the log and leaves only its plain part there', async () => {
    lab({ send: { technical: ['home'] } });
    await notice({ client: 'PLAIN', maintainer: { text: 'SECRET', sensitive: true } });
    expect(sent).toEqual([['C1', 'PLAIN\n\nSECRET']]);
    expect(rows(dir).rows.map(row => row.text)).toEqual(['PLAIN']);
  });
});

// Two records hold an admin question: one that is only the question (SECRETQ), and work a member asked for in C5 that is
// blocked on one (SECRETW). Every surface is read by each kind of reader in every state the question can be in.
describe('every surface shows a question only where it was asked', () => {
  const STATES = ['waiting', 'answered', 'cancelled', 'closed', 'replaced'] as const;
  const ASKED = { 'the asking chat': 'C5', 'another chat': 'C8', 'the host alone': null } as const;
  const READERS = { 'the asking chat': 'C5', 'the chat of the question': 'C8', 'an unrelated chat': 'C7', 'a private chat': 'D1', 'no home chat': null } as const;
  const configFor = (asked: string | null, home: string | null, extra = {}) => lab({ ...extra,
    routes: { ...(home && { home: { to: `discord:${home}` } }), ...(asked && { ops: { to: `discord:${asked}` } }) },
    ...(asked && { send: { operator_question: ['ops'] } }) });

  function seed(asked: string | null, state: typeof STATES[number]): void {
    configFor(asked, null);
    const act = (verb: string, id: string, flags: Record<string, unknown>, input = '') => mutateTask(dir, verb, id, flags as any, input);
    const question = task('discord:C5', { title: 'SECRETQ first question?', done: 'SECRETQ answered', 'waiting-on': 'admin', decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['SECRETQ-A', 'SECRETQ-B'] }) });
    const work = task('discord:C5', { requester: 'discord:MEM', title: 'Repaint the harbour sign', done: 'Repainted' });
    act('block', work, { 'status-line': 'SECRETW which vault pays?', next: 'SECRETW wait', 'waiting-on': 'admin', option: ['SECRETW-A', 'SECRETW-B'], 'waiting-label': 'SECRETW label' });
    if (asked) markAsked(dir, `discord:${asked}`);
    if (state === 'waiting') return;
    for (const [id, word] of [[question, 'SECRETQ'], [work, 'SECRETW']]) {
      if (state === 'cancelled') { act('cancel', id, { local: true, actor: 'operator' }, `${word} dropped`); continue; }
      expect(act('answer', id, { local: true, reply: `${word}-A` })).toMatchObject({ status: 'match' });
      if (state === 'closed') act('close', id, { local: true, by: 'confirmed', actor: 'operator' }, `${word}-A it is`);
      if (state === 'replaced') act('block', id, { 'result-stdin': true, 'waiting-on': 'requester' }, 'Painted blue');
    }
  }

  async function surfaces(reader: string | null, home: string | null): Promise<Record<string, string>> {
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    const chat = `discord:${reader}`;
    const weekly = async () => {
      const out = await runScript('weekly-review.ts', { cwd: wd.dir, env: { AGENT_DIR: dir }, args: [dir] });
      expect(out.exitCode, out.stderr).toBe(0);
      const result = JSON.parse(out.stdout);
      const page = fs.readFileSync(result.path, 'utf8');
      fs.rmSync(result.path);
      return { page, client: JSON.stringify(result.client) };
    };
    const { page, client } = await weekly();
    return { dashboard: JSON.stringify(loadDashboardState(dir)), weekly_page: page, ...(home && { weekly_summary: client }), ...(reader && {
      brief: JSON.stringify([await briefDigest(dir, 'morning', new Date(), { chat }), await briefDigest(dir, 'evening', new Date(), { chat })]),
      search: JSON.stringify(['SECRETQ', 'SECRETW', 'harbour'].map(word => search(dir, word, { chat }))),
      status: composeStatusReply(dir, config, { chatKey: chat, senderKey: 'discord:BOSS', primary: true }) + composeStatusReply(dir, config, { chatKey: chat, senderKey: 'discord:MEM' }),
      task_list: (await runScript('task.ts', { cwd: wd.dir, env: { AGENT_DIR: dir }, args: ['list', dir, '--all', '--with-decisions', '--chat', chat, '--user', 'BOSS'] })).stdout,
    }) };
  }

  for (const [askedName, asked] of Object.entries(ASKED)) for (const state of STATES) {
    test.serial(`asked in ${askedName}, ${state}`, async () => {
      seed(asked, state);
      for (const [readerName, reader] of Object.entries(READERS)) {
        configFor(asked, reader);
        for (const [surface, text] of Object.entries(await surfaces(reader, reader))) {
          const where = `${surface} read by ${readerName}`;
          // The page is the lab's own: chats find it only through `recall_all`.
          if (surface === 'weekly_page') { if (state === 'closed') expect(text, where).toContain('SECRETQ first question?'); continue; }
          if (reader === null || reader !== asked) expect(text.match(/.{0,60}SECRET.{0,40}/)?.[0] ?? null, where).toBeNull();
          if (reader === 'C5' && ['brief', 'search', 'task_list'].includes(surface)) expect(text, where).toContain('Repaint the harbour sign');
        }
        if (reader === 'C5' && asked === 'C5') {
          const { brief, search: found, task_list } = await surfaces(reader, reader);
          for (const text of [brief, found, task_list]) expect(text).toContain('SECRETQ first question?');
          if (state === 'waiting') expect(brief).toContain('SECRETW-B');
        }
      }
      // The lab's full page and the agent's own session name what some chat was asked, never what the host alone has.
      configFor(asked, 'C1', { dashboard_detail: 'full' });
      const own = [JSON.stringify(loadDashboardState(dir)), JSON.stringify(search(dir, 'SECRETQ'))];
      expect(own.map(text => text.includes('SECRETQ'))).toEqual([asked !== null, asked !== null]);
      const host = JSON.stringify(projectStatus(wd.dir, false, true));
      expect(host.includes('SECRETQ') && host.includes('SECRETW')).toBe(asked === null && state === 'waiting');
    });
  }

  test.serial('a later question asked in another chat does not show that chat the first one\'s title', () => {
    lab({ routes: { ops: { to: 'discord:C8' } }, send: { operator_question: ['ops'] } });
    const id = task('discord:C5', { title: 'SECRETQ first question?', done: 'SECRETQ answered', 'waiting-on': 'admin', decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['A', 'B'] }) });
    markAsked(dir, 'discord:C8');
    mutateTask(dir, 'answer', id, { local: true, reply: 'A' }, '');
    lab({ routes: { ops: { to: 'discord:C5' } }, send: { operator_question: ['ops'] }, dashboard_detail: 'full' });
    for (const line of ['Which colour?', 'Which size?']) {
      mutateTask(dir, 'block', id, { 'status-line': line, next: 'Pick', 'waiting-on': 'admin', option: ['X', 'Y'] }, '');
      markAsked(dir, 'discord:C5');
      expect(taskView(dir, ['discord:C5'])(readTasks(dir)[0]!)).toMatchObject({ title: line });
      expect(JSON.stringify(search(dir, 'SECRETQ', { chat: 'discord:C5' }))).toBe('[]');
      expect(JSON.stringify(loadDashboardState(dir))).toContain('SECRETQ first question?'); // the lab's full page
      lab({ routes: { ops: { to: 'discord:C5' }, home: { to: 'discord:C5' } }, send: { operator_question: ['ops'] }, dashboard_detail: 'summary' });
      const page = JSON.stringify(loadDashboardState(dir));
      expect(page).toContain(line);
      expect(page).not.toContain('SECRETQ');
      lab({ routes: { ops: { to: 'discord:C5' } }, send: { operator_question: ['ops'] }, dashboard_detail: 'full' });
    }
    expect(taskView(dir, ['discord:C8'])(readTasks(dir)[0]!)).toMatchObject({ title: 'SECRETQ first question?' });
  });

  test.serial('the maintainer\'s next step stays out of the requesting chat, during the wait and after it', async () => {
    configFor('C8', 'C5', { dashboard_detail: 'summary' });
    const id = task('discord:C5', { requester: 'discord:MEM', title: 'Repaint the harbour sign', done: 'Repainted' });
    mutateTask(dir, 'block', id, { 'status-line': 'Waiting on a repair', next: 'SECRETNEXT', 'waiting-on': 'maintainer' }, '');
    const check = async () => {
      for (const [surface, text] of Object.entries(await surfaces('C5', 'C5'))) expect(text, surface).not.toContain('SECRETNEXT');
      expect(search(dir, 'SECRETNEXT', { chat: 'discord:C5' })).toEqual([]);
      expect(taskView(dir, ['discord:C8'])(readTasks(dir)[0]!)!.body).toContain('SECRETNEXT');
      expect(taskView(dir, 'agent')(readTasks(dir)[0]!)!.body).toContain('SECRETNEXT');
    };
    await check();
    expect(JSON.stringify(search(dir, 'repair', { chat: 'discord:C5' }))).toContain('Waiting on a repair');
    mutateTask(dir, 'block', id, { 'result-stdin': true, 'waiting-on': 'requester' }, 'Painted blue');
    await check();
    // A record from before this wording waits with the plain form.
    mutateTask(dir, 'block', id, { 'status-line': 'Waiting again', next: 'SECRETNEXT', 'waiting-on': 'maintainer' }, '');
    const file = path.join(dir, 'tasks', `${id}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('; next (maintainer): ', '; next: '));
    expect(taskView(dir, ['discord:C5'])(readTasks(dir)[0]!)!.body).not.toMatch(/Waiting again; next/);
  });

  // `recall_all` and sharing a chat do what they say: they include admin questions. Only a private chat stays out.
  test.serial('a chat that may recall everything finds everything, admin questions included', async () => {
    const all = { chat_grants: { 'discord:C5': { recall_all: ['members'] } } };
    for (const asked of ['C8', null]) for (const state of STATES) {
      for (const name of ['tasks', 'compiled', 'state']) { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); fs.mkdirSync(path.join(dir, name)); }
      seed(asked, state);
      configFor(asked, 'C5', all);
      const found = (word: string, chat = 'discord:C5') => JSON.stringify(search(dir, word, { chat }));
      expect(found('SECRETQ'), `${asked} ${state}`).toContain('SECRETQ first question?');
      expect(found('SECRETW'), `${asked} ${state}`).toContain('SECRETW which vault pays?');
      if (state === 'waiting') expect((await surfaces('C5', 'C5')).brief).toContain('SECRETQ first question?');
      if (state === 'closed') {
        await runScript('weekly-review.ts', { cwd: wd.dir, env: { AGENT_DIR: dir }, args: [dir] });
        expect(found('SECRETQ')).toContain('review-weekly-');
        expect(found('SECRETQ', 'discord:C7')).toBe('[]');
      }
    }
    // A repair only the maintainer can make, and the question as it was sent.
    const id = task('discord:C7', { requester: 'discord:MEM', title: 'Sign', done: 'd' });
    mutateTask(dir, 'block', id, { 'status-line': 'Repair', next: 'SECRETNEXT', 'waiting-on': 'maintainer' }, '');
    logMessage(dir, { source: 'discord', chat_id: 'C8', direction: 'out', text: 'SECRETLOG ok?' });
    for (const word of ['SECRETNEXT', 'SECRETLOG']) expect(search(dir, word, { chat: 'discord:C5' })).toHaveLength(1);
  });

  test.serial('a shared chat shares its questions, and a private one never does', async () => {
    seed('C8', 'waiting');
    configFor('C8', 'C1', { discord: { shared_chats: ['C8'] } });
    logMessage(dir, { source: 'discord', chat_id: 'C8', direction: 'out', text: 'SECRETQ as it was sent' });
    expect(JSON.stringify(search(dir, 'SECRETQ', { chat: 'discord:C5' }))).toMatch(/SECRETQ first question\?.*SECRETQ as it was sent|SECRETQ as it was sent.*SECRETQ first question\?/);
    lab({ routes: { ops: { to: 'discord:C8', private: true } }, send: { operator_question: ['ops'] }, chat_grants: { 'discord:C5': { recall_all: ['members'] } }, discord: { shared_chats: ['C8'] } });
    fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: CHATS } }));
    expect(search(dir, 'SECRETQ', { chat: 'discord:C5' })).toEqual([]);
    fs.rmSync(path.join(dir, 'state/decision-deliveries.json')); // not sent yet
    expect(search(dir, 'SECRETQ', { chat: 'discord:C5' })).toEqual([]);
    for (const row of readTasks(dir)) mutateTask(dir, 'cancel', row.id, { local: true, actor: 'operator' }, 'dropped');
    expect(search(dir, 'SECRETQ', { chat: 'discord:C5' })).toEqual([]);
  });
});
