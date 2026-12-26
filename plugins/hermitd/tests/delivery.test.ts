// Where the agent's own messages go once the lab has routes: each kind to its chats or the host, nothing to a
// chat that was not chosen, and nothing out of a private chat.
//
// Usage: bun run test hermitd -- tests/delivery.test.ts   (from the repo root)

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { accessPolicy, freshAccessRecord, may } from '../scripts/lib/access';
import { audienceVisible, briefVisibility, recallScope, rowAudience } from '../scripts/lib/channel-auth';
import { logMessage, rows } from '../scripts/lib/channel-log';
import { sendOperatorNotice, type OperatorNotice } from '../scripts/lib/channel-send';
import { pendingDecisions } from '../scripts/lib/decisions';
import { loadDashboardState } from '../scripts/lib/dashboard';
import { search } from '../scripts/lib/search';
import { mutateTask } from '../scripts/lib/tasks';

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
/** C1 home, C8 finance, C9 lab, T1 a public thread of the team chat C5, T9 a public thread of the lab chat. */
const CHATS: Record<string, object> = { C1: { type: 0 }, C5: { type: 0 }, C8: { type: 0 }, C9: { type: 0 }, T1: { type: 11, parent_id: 'C5' }, T9: { type: 11, parent_id: 'C9' } };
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

  test.serial('they go to their route, count there, and stay on the host without one', async () => {
    lab({ send: { operator_question: ['lab'] } });
    const one = ask('discord:C5');
    expect((await notice({ client: 'May I?', decision: one.decision })).sent).toEqual([['C9', 'May I?']]);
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
      expect((await notice({ client: 'May I?', decision })).sent).toEqual(goes ? [['C1', 'May I?']] : []);
      expect((await notice({ client: 'May I?', task: id })).sent).toEqual(goes ? [['C1', 'May I?']] : []);
    }
    const old = ask('discord:C5');
    lab({ send, record: { held_questions: [`${old.id}:1`] } });
    expect((await notice({ client: 'May I?', decision: old.decision })).sent).toEqual([]);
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
    expect(rowAudience(config, 'discord', 'C9')).toBe('discord:C9');
    expect(audienceVisible(recallScope(config, 'discord', 'C5', dir), 'discord:T9')).toBe(false);

    const [inside, outside] = [task('discord:T9'), task('discord:T1')];
    const records = [{ id: inside, audience: 'discord:T9' }, { id: outside, audience: 'discord:T1' }];
    expect((await briefVisibility(dir, config, 'discord:C1', records)).visible.map(row => row.id)).toEqual([outside]);
    expect((await briefVisibility(dir, config, 'discord:C9', records)).visible.map(row => row.id)).toContain(inside);
    const page = loadDashboardState(dir);
    expect(page.tasks.map((row: any) => path.basename(row.source_path, '.md'))).toEqual([outside]);
    expect(page.by_person.flatMap(person => person.promised.map(row => row.id))).toEqual([outside]);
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
