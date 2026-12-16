// A proposal whose tag `tasks.chat_decided_proposals` lists is offered and decided in one chat;
// every other proposal, and every renewed consent, stays the admin's on the admin route.
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { runPinnedScript } from './helpers/run';
import { startHttpStub } from './helpers/http-stub';
import { verbCreate } from '../scripts/proposal';
import { decodeTask, mutateTask } from '../scripts/lib/tasks';
import { pendingDecisions } from '../scripts/lib/decisions';
import { loadWaiting } from '../scripts/lib/dashboard';
import { briefDigest } from '../scripts/lib/brief-digest';
import { settleConfig, dropDefaults } from '../scripts/lib/config-read';
import { validate } from '../scripts/validate-config';
import { checkMaintainerDeciders, resolvePaths } from '../scripts/doctor-check';
import { applyEdit } from '../scripts/settings-edit';

const HOME = 'telegram:12345';
const MAINTAINER = '999';

function setup(telegram: object = {}, top: object = {}): Workdir & { hermit: string; put: (config: object) => void } {
  const wd = setupWorkdir();
  const hermit = path.join(wd.dir, '.hermit');
  const tokens = path.join(wd.dir, '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(tokens, { recursive: true });
  fs.writeFileSync(path.join(tokens, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  fs.mkdirSync(path.join(hermit, 'tasks'), { recursive: true });
  const put = (config: object) => fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
  put({ operator_profile: 'non-technical', ...top, channels: { telegram: {
    enabled: true, default_chat_id: '12345', maintainer_channel_id: MAINTAINER, allowed_users: ['owner', 'staff'],
    state_dir: '.claude.local/channels/telegram', ...telegram,
  } } });
  return { ...wd, hermit, put };
}

const proposal = (tags: string[], decidedIn?: string) => [
  'Title: Remind about the workshop seats',
  `Tags: ${JSON.stringify(tags)}`,
  'Resume: /hermitd:make-me-proactive apply',
  ...(decidedIn ? [`Decided-In: ${decidedIn}`] : []),
  '---',
  '## Proposed Solution',
  'A later reminder.',
  '',
].join('\n');

const read = (dir: string, id: string) => decodeTask(fs.readFileSync(path.join(dir, 'tasks', id + '.md'), 'utf8'));
const decision = (dir: string, id: string) => JSON.parse(read(dir, id).decision!);
const answer = (dir: string, chat: string, user: string, id?: string) => mutateTask(dir, 'answer', id, { chat, user, reply: 'yes' }, '') as any;
const notice = (wd: { hermit: string }, url: string, id: string, generation = 1) => runPinnedScript('channel-send.ts', wd.hermit, [wd.hermit, '--notice'], {
  stdin: JSON.stringify({ client: 'Shall I remind you?', decision: { task: id, generation } }),
  env: { HERMIT_TELEGRAM_API_URL: url },
});
const delivered = (dir: string) => {
  const pending = pendingDecisions(dir);
  return pending.ok ? pending.records.map(row => row.delivered) : null;
};

describe('opening a chat-decided proposal', () => {
  test('a listed tag with Decided-In: home is decided in the home chat', () => {
    const wd = setup();
    try {
      const out = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home'));
      expect(out.warnings).toBeUndefined();
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: HOME, waiting_on: 'chat', kind: 'proposal' });
      expect(decision(wd.hermit, out.id)).toMatchObject({ purpose: 'consent', authority: 'chat', generation: 1 });
    } finally { wd.cleanup(); }
  });

  test('the asking chat key binds the offer to that chat', () => {
    const wd = setup();
    try {
      const out = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'telegram:-100777'));
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: 'telegram:-100777', waiting_on: 'chat' });
    } finally { wd.cleanup(); }
  });

  for (const [name, tags, config, warning] of [
    ['an unlisted tag', ['improvement'], {}, 'decided_in_not_listed'],
    ['an emptied list', ['make-me-proactive'], { tasks: { chat_decided_proposals: [] } }, 'decided_in_not_listed'],
  ] as const) test(`${name} stays the admin's consent with a warning`, () => {
    const wd = setup({}, config);
    try {
      const out = verbCreate(wd.hermit, proposal([...tags], 'home'));
      expect(out.warnings).toEqual([warning]);
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: null, waiting_on: 'admin' });
      expect(decision(wd.hermit, out.id).authority).toBe('admin');
    } finally { wd.cleanup(); }
  });

  test('no home chat or a malformed key stays the admin consent', () => {
    const wd = setup();
    try {
      wd.put({ channels: {} });
      expect(verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home')).warnings).toEqual(['decided_in_no_home_chat']);
      const bad = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'not a key').replace('workshop', 'other'));
      expect(bad.warnings).toEqual(['decided_in_invalid']);
    } finally { wd.cleanup(); }
  });

  test('the task writer refuses a chat consent the config does not list, or one with no chat', () => {
    const wd = setup();
    try {
      const open = (tags: string[], conversation?: string) => () => mutateTask(wd.hermit, 'open', undefined, {
        requester: 'agent', title: 'Widen', done: 'Widen', kind: 'proposal', tags: JSON.stringify(tags),
        ...(conversation ? { conversation } : {}), 'waiting-on': 'chat',
        decision: JSON.stringify({ purpose: 'consent', authority: 'chat', generation: 1 }),
      }, '');
      expect(open(['improvement'], HOME)).toThrow('invalid_decision');
      expect(open(['make-me-proactive'])).toThrow('invalid_decision');
    } finally { wd.cleanup(); }
  });
});

describe('answering and delivering', () => {
  test("the home chat's allowed sender consents and approved_rev is set; others cannot", () => {
    const wd = setup();
    try {
      const { id } = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home'));
      expect(answer(wd.hermit, HOME, 'stranger', id)).toMatchObject({ status: 'refused', reason: 'not_decider' });
      expect(answer(wd.hermit, 'telegram:-100777', 'staff')).toEqual({ status: 'none', reason: 'no_pending' });
      expect(answer(wd.hermit, HOME, 'staff')).toMatchObject({ status: 'match', id, answer: 'yes' });
      expect(read(wd.hermit, id)).toMatchObject({ approved_rev: '0', approved_by: 'staff', waiting_on: null });
    } finally { wd.cleanup(); }
  });

  test('the ask goes to the home chat, while an admin proposal still goes to the maintainer chat', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      const offer = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home')).id;
      const admin = verbCreate(wd.hermit, proposal(['improvement']).replace('workshop', 'setup')).id;
      expect(JSON.parse((await notice(wd, stub.url, offer)).stdout).status).toBe('delivered');
      expect(JSON.parse((await notice(wd, stub.url, admin)).stdout).status).toBe('delivered');
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345', MAINTAINER]);
      expect(delivered(wd.hermit)).toEqual([1, 1]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a yes the apply step cannot use renews consent with the admin, asked in the maintainer chat', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      const { id } = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home'));
      expect(answer(wd.hermit, HOME, 'staff')).toMatchObject({ status: 'match' });
      mutateTask(wd.hermit, 'block', id, {
        decision: JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 2 }), 'waiting-on': 'admin',
        'status-line': 'The routine write was denied', next: 'A new yes retries it',
      }, '');
      expect(read(wd.hermit, id)).toMatchObject({ approved_rev: null, waiting_on: 'admin' });
      const renewed = decision(wd.hermit, id);
      expect(renewed).toMatchObject({ purpose: 'consent', authority: 'admin' });
      expect(answer(wd.hermit, HOME, 'staff', id)).toMatchObject({ status: 'refused', reason: 'not_decider' });
      expect(JSON.parse((await notice(wd, stub.url, id, renewed.generation)).stdout).status).toBe('delivered');
      expect(stub.requests.map(q => q.body.chat_id)).toEqual([MAINTAINER]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a home chat with no send path hands the ask to the reply tool and spends a delivery', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      wd.put({ channels: { primary: 'custom', custom: { default_chat_id: 'C1' },
        telegram: { enabled: true, default_chat_id: '12345', state_dir: '.claude.local/channels/telegram' } } });
      const { id } = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home'));
      expect(read(wd.hermit, id).conversation).toBe('custom:C1');
      const out = JSON.parse((await notice(wd, stub.url, id)).stdout);
      expect(out).toMatchObject({ status: 'relay', relay: { channel: 'custom', chat_id: 'C1' } });
      expect(stub.requests).toHaveLength(0);
      expect(delivered(wd.hermit)).toEqual([1]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('the dashboard and the home chat brief list the offer as the chat to decide', async () => {
    const wd = setup({}, { timezone: 'UTC' });
    try {
      const { id } = verbCreate(wd.hermit, proposal(['make-me-proactive'], 'home'));
      expect(loadWaiting(wd.hermit, false)).toMatchObject([{ id, authority: 'chat', purpose: 'consent' }]);
      const brief = await briefDigest(wd.hermit, 'daily', new Date(), { chat: HOME });
      expect(brief.decisions_pending).toMatchObject([{ id, authority: 'chat', purpose: 'consent' }]);
    } finally { wd.cleanup(); }
  });
});

describe('who answers in the maintainer chat', () => {
  test('a member outside the operators list hears which list decides; the operator answers', () => {
    const wd = setup({ operators: ['owner'] });
    try {
      const { id } = verbCreate(wd.hermit, proposal(['improvement']));
      const console = `telegram:${MAINTAINER}`;
      expect(answer(wd.hermit, console, 'helper')).toEqual({ status: 'refused', reason: 'not_decider', setting: 'channels.telegram.operators' });
      expect(answer(wd.hermit, console, 'helper', id)).toEqual({ status: 'refused', reason: 'not_decider', setting: 'channels.telegram.operators' });
      // The home chat stays plain: no config names reach the operator's chat.
      expect(answer(wd.hermit, HOME, 'staff', id)).toEqual({ status: 'refused', reason: 'not_decider' });
      expect(answer(wd.hermit, console, 'owner')).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });

  test('without a list, everyone in the maintainer chat answers', () => {
    const wd = setup({ allowed_users: undefined });
    try {
      const { id } = verbCreate(wd.hermit, proposal(['improvement']));
      expect(answer(wd.hermit, `telegram:${MAINTAINER}`, 'anyone')).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });

  for (const [name, telegram, paired, status, detail] of [
    ['no list', { allowed_users: undefined }, ['a', 'b'], 'ok', 'match'],
    ['paired outside operators', { operators: ['owner'], allowed_users: undefined }, ['owner', 'helper'], 'warn', '1 paired person'],
    ['all paired listed', { operators: ['owner', 'helper'], allowed_users: undefined }, ['owner', 'helper'], 'ok', 'match'],
    ['empty operators', { operators: [] }, [], 'warn', 'names nobody'],
    ['first allowed user only', {}, ['owner', 'staff'], 'warn', '1 paired person'],
  ] as const) test(`doctor maintainer-deciders: ${name}`, () => {
    const wd = setup(telegram);
    try {
      fs.writeFileSync(path.join(wd.dir, '.claude.local', 'channels', 'telegram', 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: paired, groups: {} }));
      const result = checkMaintainerDeciders(resolvePaths(wd.hermit, path.resolve(import.meta.dir, '..')));
      expect(result).toMatchObject({ id: 'maintainer-deciders', status });
      expect(result.detail).toContain(detail);
    } finally { wd.cleanup(); }
  });
});

describe('tasks.chat_decided_proposals config', () => {
  test('defaults to the proactive offers, keeps an explicit empty list and drops the default', () => {
    expect(settleConfig({}).tasks.chat_decided_proposals).toEqual(['make-me-proactive']);
    expect(settleConfig({ tasks: { chat_decided_proposals: [] } }).tasks.chat_decided_proposals).toEqual([]);
    const written = { tasks: { chat_decided_proposals: ['make-me-proactive'] } };
    expect(dropDefaults(written)).toContain('tasks.chat_decided_proposals');
    const emptied = { tasks: { chat_decided_proposals: [] } };
    expect(dropDefaults(emptied)).toEqual([]);
  });

  test('appending a tag keeps the shipped default', () => {
    const wd = setup();
    try {
      const config: any = {};
      applyEdit(config, 'append', ['tasks.chat_decided_proposals', '"capability-brainstorm"'], wd.hermit);
      expect(config.tasks.chat_decided_proposals).toEqual(['make-me-proactive', 'capability-brainstorm']);
    } finally { wd.cleanup(); }
  });

  test('validation wants a list of strings', () => {
    expect(validate({ tasks: { chat_decided_proposals: 'make-me-proactive' } }).errors.join('\n')).toContain('tasks.chat_decided_proposals: expected array');
    expect(validate({ tasks: { chat_decided_proposals: [1] } }).errors.join('\n')).toContain('entries must be strings');
  });
});
