import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { briefDigest } from '../scripts/lib/brief-digest';
import { sendOperatorNotice } from '../scripts/lib/channel-send';
import { deliveryDue, pendingDecisions, readDeliveryBudget, reaskUnanswerable, recordDecisionAttempts, waitingOnHost } from '../scripts/lib/decisions';
import { mutateTask } from '../scripts/lib/tasks';
import { verbCreate } from '../scripts/proposal';
import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';

// `pigeon` is no channel core knows: its ids have no shape core reads, and only the agent's reply tool reaches it.
const HOME = 'pigeon:loft';
const LAB = 'pigeon:roof';
const DAY = 25 * 3600000;

let wd: Workdir;
let dir: string;
beforeEach(() => {
  wd = setupWorkdir();
  dir = path.join(wd.dir, '.hermit');
  for (const name of ['tasks', 'state']) fs.mkdirSync(path.join(dir, name), { recursive: true });
});
afterEach(() => wd.cleanup());

const configure = (operators?: string[], extra: any = {}) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
  routes: { home: { to: HOME }, lab: { to: LAB } }, send: { operator_question: ['lab'] }, chat_commands: { $access: 1 }, ...extra,
  channels: { pigeon: { enabled: true, ...(operators && { operators }) }, ...extra.channels },
}));
let keys = 0;
const ask = (title: string, decision: object = {}, flags: object = {}): string => (mutateTask(dir, 'open', undefined, {
  requester: 'agent', title, done: 'Answered', 'waiting-on': 'admin', 'dedupe-key': `q${keys++}`,
  decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, ...decision }), ...flags }, '') as { id: string }).id;
const row = (id: string) => {
  const all = pendingDecisions(dir);
  if (!all.ok) throw new Error('unreadable');
  const found = all.records.find(record => record.task.id === id)!;
  return { host: found.host, delivered: found.delivered, due: deliveryDue(found, Date.now() + DAY) };
};
const onHost = () => waitingOnHost(dir).map(question => question.id).sort();
/** The chats a send of this question hands to the reply tool. */
const send = async (id: string) => {
  const { relay } = await sendOperatorNotice(dir, { maintainer: { text: 'THE QUESTION', fallback: 'primary' }, task: id, relay: true });
  return relay ? [relay, ...relay.also ?? []].map(chat => `${chat.channel}:${chat.chat_id}`) : [];
};
const spend = (id: string, chat: string, times = 2) => { for (let i = 0; i < times; i++) recordDecisionAttempts(dir, [`${id}:1`], Date.now(), true, [chat]); };
const answer = (id: string, chat: string, user: string) => mutateTask(dir, 'answer', id, { chat, user, reply: 'yes' }, '') as any;
const brief = async (chat: string) => await briefDigest(dir, 'morning', new Date(), { chat });

describe('a question goes only where someone may answer it', () => {
  test.serial('with nobody named it waits on the host, and reaches the chat once someone is', async () => {
    configure();
    const id = ask('Raise the cap?');
    expect(await send(id)).toEqual([]);
    expect(row(id)).toEqual({ host: true, delivered: 0, due: false });
    expect(onHost()).toEqual([id]);
    for (const chat of [HOME, LAB]) expect(JSON.stringify(await brief(chat))).not.toContain('Raise the cap');
    configure(['wren']);
    expect(row(id)).toEqual({ host: false, delivered: 0, due: true });
    expect(await send(id)).toEqual([LAB]);
    expect(answer(id, LAB, 'wren')).toMatchObject({ status: 'match', id });
  });

  test.serial('each question goes by the right it takes, in each chosen chat', async () => {
    configure(['wren'], { send: { operator_question: ['home', 'lab'] }, chat_grants: { [HOME]: { 'answer:questions': [] } } });
    expect(await send(ask('Any'))).toEqual([LAB]);
    const mode = ask('Mode', { rights: ['security:permission-mode'] });
    expect(await send(mode)).toEqual([]);
    expect(onHost()).toEqual([mode]);
  });

  test.serial('a job is decided in the chat it was asked for in when the lab named who decides there', async () => {
    const lead = { groups: { leads: ['pigeon:lark'] }, chat_grants: { [HOME]: { 'job:manage': ['operators', 'leads'] } } };
    const job = () => ask('Give me this job?', { rights: ['job:manage'], reaches: [HOME] }, { requester: 'pigeon:robin', conversation: HOME });
    const sent = async (extra: any) => { configure(['wren'], extra); const id = job(); return { id, to: await send(id) }; };
    const named = await sent(lead);
    expect(named.to).toEqual([HOME]);
    expect(answer(named.id, HOME, 'robin')).toMatchObject({ status: 'refused', open_to: ['operators', 'leads'] });
    expect(answer(named.id, HOME, 'lark')).toMatchObject({ status: 'match' });
    expect((await sent({ send: undefined })).to).toEqual([HOME]);
    expect((await sent({})).to).toEqual([LAB]);
    // Any other right still follows the lab's own choice of chat.
    configure(['wren'], { chat_grants: { [HOME]: { 'settings:change': ['operators'] } } });
    expect(await send(ask('Change it?', { rights: ['settings:change'] }, { requester: 'pigeon:robin', conversation: HOME }))).toEqual([LAB]);
    // Questions the lab keeps on the host stay there.
    expect((await sent({ ...lead, send: { operator_question: ['host'] } })).to).toEqual([]);
  });

  test.serial('a yes to a job counts in the chat it was asked for in too, when the lab sends questions to another chat', async () => {
    const lead = { groups: { leads: ['pigeon:lark'] }, grants: { 'job:manage': ['operators', 'leads'] } };
    const job = (decision: object = {}, flags: object = {}) => ask('Give me this job?', { rights: ['job:manage'], reaches: [HOME], resume: '/hermitd:job create', ...decision }, { requester: 'pigeon:robin', conversation: HOME, ...flags });
    const elsewhere = { status: 'refused', reason: 'asked_elsewhere' };
    configure(['wren'], lead);
    for (const named of [true, false]) {
      const id = job();
      expect(await send(id)).toEqual([LAB]);
      spend(id, LAB, 1);
      expect(answer(id, HOME, 'robin')).toMatchObject({ status: 'refused', reason: 'not_decider', open_to: ['operators', 'leads'] });
      expect(answer(id, 'pigeon:attic', 'lark')).toEqual(elsewhere);
      expect(mutateTask(dir, 'answer', named ? id : undefined, { chat: HOME, user: 'lark', reply: 'yes' }, '')).toMatchObject({ status: 'match', id, resume: '/hermitd:job create' });
      // The other chat's yes comes too late.
      expect(answer(id, LAB, 'wren')).toMatchObject({ status: 'none', reason: 'no_pending' });
    }
    // Anything but a job someone there asked for is answered where it was asked.
    for (const [decision, flags] of [[{ rights: ['settings:change'] }, {}], [{ rights: ['job:manage', 'settings:change'] }, {}], [{ resume: '/hermitd:watch stop' }, {}], [{ resume: undefined }, {}], [{}, { requester: 'agent' }]] as const) {
      expect(answer(job(decision, flags), HOME, 'wren'), JSON.stringify([decision, flags])).toEqual(elsewhere);
    }
    // The host keeps its questions.
    configure(['wren'], { ...lead, send: { operator_question: ['host'] } });
    expect(answer(job(), HOME, 'lark')).toEqual(elsewhere);
  });

  test.serial('a channel that is off or lets nobody in is no place for it', async () => {
    for (const pigeon of [{ enabled: false }, { enabled: false, operators: ['wren'] }, { enabled: true, allowed_users: [], operators: ['wren'] }, { enabled: true, allowed_users: [] }]) {
      configure(undefined, { channels: { pigeon }, grants: { 'answer:questions': ['operators', 'members'] } });
      const id = ask('Q');
      expect(await send(id)).toEqual([]);
      expect(row(id).host).toBe(true);
    }
  });

  test.serial('a chat known to be private with one person counts only when that person may answer', () => {
    for (const [chat, host] of [['8', true], ['7', false], ['-100', false]] as const) {
      configure(undefined, { channels: { telegram: { enabled: true, operators: ['7'] } }, routes: { lab: { to: `telegram:${chat}` } } });
      expect(row(ask('Q')).host, chat).toBe(host);
    }
  });

  test.serial('a proposal its own chat may not decide goes to the admin, and stops going to that chat', async () => {
    const resume = '/acme:tidy apply';
    configure(undefined, { tasks: { chat_decided_proposals: [resume] }, chat_grants: { [LAB]: { 'answer:proposals': [] } } });
    const offer = (title: string, to: string) => verbCreate(dir, `Title: ${title}\nResume: ${resume}\nDecided-In: ${to}\n---\n## Proposed Solution\nx`) as any;
    expect(offer('Tidy the roof', LAB)).toMatchObject({ decided_in: null, warnings: ['decided_in_nobody_may'] });
    const { id, decided_in } = offer('Tidy the loft', HOME);
    expect(decided_in).toBe(HOME);
    expect(row(id).host).toBe(false);
    // The lab takes the right away while it waits.
    configure(undefined, { tasks: { chat_decided_proposals: [resume] }, grants: { 'answer:proposals': [] } });
    expect(row(id)).toMatchObject({ host: true, due: false });
    // Whichever way it is sent now, that chat does not get it.
    for (const by of [{ client: 'Tidy it?', task: id }, { client: 'Tidy it?', decision: { task: id, generation: 1 } }, { client: 'Tidy it?', kind: 'operator_question', task: id }, { maintainer: { text: 'Tidy it?', fallback: 'primary' as const }, task: id }]) {
      const out = await sendOperatorNotice(dir, { relay: true, ...by });
      expect(out.relay).toBeUndefined();
      expect(out.client).toMatchObject({ ok: true, route: 'findings' });
    }
    expect(row(id).delivered).toBe(0);
    expect(JSON.stringify(await brief(HOME))).not.toContain('Tidy the loft');
  });

  test.serial('a question one chat decides goes there, however the caller names the text', async () => {
    const resume = '/acme:tidy apply';
    configure(['wren'], { tasks: { chat_decided_proposals: [resume] }, chat_grants: { [LAB]: { 'answer:proposals-any': [], 'answer:proposals': [] } } });
    for (const part of [{ client: 'Tidy it?', kind: 'operator_question' }, { maintainer: { text: 'Tidy it?', fallback: 'primary' as const } }]) {
      const { id } = verbCreate(dir, `Title: Tidy ${keys++}\nResume: ${resume}\nDecided-In: ${HOME}\n---\n## Proposed Solution\nx`) as any;
      expect((await sendOperatorNotice(dir, { ...part, task: id, relay: true })).relay).toEqual({ channel: 'pigeon', chat_id: 'loft' });
      expect(row(id).delivered).toBe(1);
    }
  });

  test.serial('a request for someone with a right goes only where someone has it', async () => {
    const notice = (payload: object) => runScript('channel-send.ts', { cwd: wd.dir, args: [dir, '--notice'], env: { AGENT_DIR: dir }, stdin: JSON.stringify({ kind: 'operator_question', maintainer: 'Let Robin in?', ...payload }) });
    const right = 'access:allowed-users';
    configure(undefined, { channels: { crow: { enabled: true, operators: ['ash'] } } });
    expect(JSON.parse((await notice({ right })).stdout)).toMatchObject({ status: 'delivered', reason: 'host_only' });
    configure(['wren']);
    expect(JSON.parse((await notice({ right })).stdout).relay).toEqual({ channel: 'pigeon', chat_id: 'roof' });
    expect((await notice({ right: 'no:such' })).exitCode).toBe(1);
  });

  test.serial('one kept on the host never moves to the chat it came up in, even when a send breaks off', async () => {
    const asker = { requester: 'pigeon:robin', conversation: HOME };
    configure(['wren'], { send: { operator_question: ['host'] } });
    const id = ask('Raise the cap?', {}, asker);
    expect(await send(id)).toEqual([]);
    configure(['wren'], { send: {} });
    expect(await send(id)).toEqual([]);
    expect(onHost()).toEqual([id]);
    // With no place chosen from the start, that chat is where it goes.
    expect(await send(ask('Another?', {}, asker))).toEqual([HOME]);
  });

  test.serial('the heartbeat reminder reaches a channel only the reply tool can write to', async () => {
    configure(['wren']);
    const id = ask('Raise the cap?');
    const { relay } = await sendOperatorNotice(dir, { client: 'Raise the cap?', decision: { task: id, generation: 1 }, relay: true });
    expect(relay).toEqual({ channel: 'pigeon', chat_id: 'roof' });
    expect(row(id).delivered).toBe(1);
  });
});

describe('questions already asked where nobody may answer', () => {
  test.serial('one asked twice waits on the host, and one step gives its sends back', async () => {
    configure();
    const [twice, once] = [ask('Twice'), ask('Once')];
    spend(twice, LAB);
    spend(once, LAB, 1);
    expect(onHost()).toEqual([twice, once].sort());
    const before = readDeliveryBudget(dir)[`${once}:1`];
    const step = () => runScript('task.ts', { cwd: wd.dir, args: ['reask', '.hermit'] });
    expect(JSON.parse((await step()).stdout)).toEqual({ status: 'ok', reset: 1 });
    expect(JSON.parse((await step()).stdout)).toEqual({ status: 'ok', reset: 0 });
    expect(readDeliveryBudget(dir)).toMatchObject({ [`${twice}:1`]: { delivered: 0, attempted_at: null, asked: [LAB] }, [`${once}:1`]: before });
    expect(onHost()).toEqual([twice, once].sort());
    configure(['wren']);
    expect(row(twice)).toEqual({ host: false, delivered: 0, due: true });
    expect(answer(twice, LAB, 'wren')).toMatchObject({ status: 'match' });
  });

  test.serial('one that someone may still answer keeps its count, and unreadable records fail the step', async () => {
    configure(['wren']);
    const id = ask('Q');
    spend(id, LAB);
    expect(reaskUnanswerable(dir)).toEqual({ status: 'ok', reset: 0 });
    expect(row(id)).toEqual({ host: false, delivered: 2, due: false });
    fs.writeFileSync(path.join(dir, 'state/decision-deliveries.json'), '[]');
    expect((await runScript('task.ts', { cwd: wd.dir, args: ['reask', '.hermit'] })).exitCode).toBe(1);
  });

  test.serial('one whose chat lost the right is on the host, even when another chosen chat gained it', async () => {
    const chats = (chat: string) => configure(undefined, { send: { operator_question: ['home', 'lab'] }, chat_grants: { [chat]: { 'answer:questions': ['pigeon:wren'] } } });
    chats(HOME);
    const id = ask('Q');
    spend(id, HOME);
    chats(LAB);
    expect(onHost()).toEqual([id]);
    reaskUnanswerable(dir);
    expect(onHost()).toEqual([]);
    expect(await send(id)).toEqual([LAB]);
  });
});

describe('a brief lists only what its chat can answer', () => {
  test.serial('the chat asked lists the question; the home chat that may search everything does not', async () => {
    configure(['wren'], { chat_grants: { [HOME]: { 'search:everything': ['members'] } } });
    const id = ask('Raise the cap?');
    await send(id);
    expect((await brief(LAB)).decisions_pending.map(question => question.id)).toEqual([id]);
    expect(JSON.stringify(await brief(HOME))).not.toContain('Raise the cap');
  });

  test.serial('a proposal one chat decides is listed only there', async () => {
    const resume = '/acme:tidy apply';
    configure(['wren'], { tasks: { chat_decided_proposals: [resume] }, chat_grants: { [HOME]: { 'search:everything': ['members'] } } });
    const { id } = verbCreate(dir, `Title: Tidy the roof\nResume: ${resume}\nDecided-In: ${LAB}\n---\n## Proposed Solution\nx`) as any;
    expect((await brief(LAB)).decisions_pending.map(question => question.id)).toEqual([id]);
    expect(JSON.stringify(await brief(HOME))).not.toContain('Tidy the roof');
  });

  test.serial('one already asked stays in the brief of its chat after the lab removes the place', async () => {
    configure(['wren']);
    const id = ask('Raise the cap?');
    await send(id);
    configure(['wren'], { send: {} });
    expect((await brief(LAB)).decisions_pending.map(question => question.id)).toEqual([id]);
    expect(answer(id, LAB, 'wren')).toMatchObject({ status: 'match' });
  });

  test.serial('work a person asked for stays in their brief, without the question it raised', async () => {
    configure(['wren']);
    const { id } = mutateTask(dir, 'open', undefined, { requester: 'pigeon:robin', title: 'Nest report', done: 'Sent', conversation: HOME }, '') as { id: string };
    mutateTask(dir, 'block', id, { 'waiting-on': 'admin', 'status-line': 'May I publish it?', next: 'Publish', decision: '{"purpose":"input","authority":"admin","generation":1}' }, '');
    expect(await send(id)).toEqual([LAB]);
    const text = JSON.stringify(await brief(HOME));
    expect(text).toContain('Nest report');
    expect(text).not.toContain('May I publish');
    // The lab chat got the question but may not see that work, so its brief lists the question alone.
    const lab = await brief(LAB);
    expect(lab.decisions_pending).toMatchObject([{ id, title: 'May I publish it?', resume: null }]);
    expect(JSON.stringify(lab)).not.toContain('Nest report');
  });
});

test.serial('setup and the access command say when nobody may answer in the chosen chat', async () => {
  const preview = (proposal: object) => Bun.spawnSync([process.execPath, path.join(import.meta.dir, '../scripts/settings-edit.ts'), path.join(dir, 'config.json'), 'access-setup', 'preview'], { cwd: wd.dir, stdin: Buffer.from(JSON.stringify(proposal)) }).stdout.toString();
  configure([], { send: {} });
  expect(JSON.parse(preview({ send: { operator_question: ['lab'] } })).nobody_answers).toEqual([LAB]);
  expect(JSON.parse(preview({ send: { operator_question: ['lab'] }, grants: { 'answer:questions': ['pigeon:wren'] } }))).not.toHaveProperty('nobody_answers');
  configure(undefined, { send: {}, routes: { solo: { to: 'telegram:8' } }, channels: { telegram: { enabled: true, operators: ['7'] } } });
  expect(JSON.parse(preview({ send: { operator_question: ['solo'] } })).nobody_answers).toEqual(['telegram:8']);
  configure([], { send: {} });
  const show = async () => JSON.parse((await runScript('access.ts', { cwd: wd.dir, args: [dir, 'show', LAB, 'answer:questions'] })).stdout).someone_may;
  expect(await show()).toBe(false);
  configure(['wren']);
  expect(await show()).toBe(true);
});
