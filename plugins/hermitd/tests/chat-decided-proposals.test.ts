// A proposal whose tag `tasks.chat_decided_proposals` lists is offered and decided in one chat;
// every other proposal, and every renewed consent, stays the admin's on the admin route.
import { markAsked } from './helpers/tasks';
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
import { checkChatAccess, resolvePaths } from '../scripts/doctor-check';
import { applyEdit } from '../scripts/settings-edit';
import { upgraded } from './helpers/access';

const HOME = 'telegram:-10012345';
const MAINTAINER = '-999';

function setup(telegram: object = {}, top: object = {}): Workdir & { hermit: string; put: (config: object) => void } {
  const wd = setupWorkdir();
  const hermit = path.join(wd.dir, '.hermit');
  const tokens = path.join(wd.dir, '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(tokens, { recursive: true });
  fs.writeFileSync(path.join(tokens, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  fs.mkdirSync(path.join(hermit, 'tasks'), { recursive: true });
  const put = (config: object) => fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(upgraded(config)));
  put({ operator_profile: 'non-technical', ...top, channels: { telegram: {
    enabled: true, default_chat_id: '-10012345', maintainer_channel_id: MAINTAINER, allowed_users: ['owner', 'staff'],
    state_dir: '.claude.local/channels/telegram', ...telegram,
  } } });
  return { ...wd, hermit, put };
}

const OFFER = '/hermitd:make-me-proactive apply';
const proposal = (resume: string | null, decidedIn?: string, title = 'Remind about the workshop seats') => [
  `Title: ${title}`,
  'Tags: ["make-me-proactive"]',
  ...(resume ? [`Resume: ${resume}`] : []),
  ...(decidedIn ? [`Decided-In: ${decidedIn}`] : []),
  '---',
  '## Proposed Solution',
  'A later reminder.',
  '',
].join('\n');

const read = (dir: string, id: string) => decodeTask(fs.readFileSync(path.join(dir, 'tasks', id + '.md'), 'utf8'));
const decision = (dir: string, id: string) => JSON.parse(read(dir, id).decision!);
const answer = (dir: string, chat: string, user: string, id?: string) => mutateTask(dir, 'answer', id, { chat, user, reply: 'yes' }, '') as any;
const send = (wd: { hermit: string }, url: string, payload: object) => runPinnedScript('channel-send.ts', wd.hermit, [wd.hermit, '--notice'], {
  stdin: JSON.stringify(payload), env: { HERMIT_TELEGRAM_API_URL: url },
});
const notice = (wd: { hermit: string }, url: string, id: string, generation = 1) =>
  send(wd, url, { client: 'Shall I remind you?', decision: { task: id, generation } });
const delivered = (dir: string) => {
  const pending = pendingDecisions(dir);
  return pending.ok ? pending.records.map(row => row.delivered) : null;
};

describe('opening a chat-decided proposal', () => {
  test('a listed apply procedure with Decided-In: home is decided in the home chat', () => {
    const wd = setup();
    try {
      const out = verbCreate(wd.hermit, proposal(OFFER, 'home'));
      expect(out.warnings).toBeUndefined();
      expect(out.decided_in).toBe(HOME);
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: HOME, waiting_on: 'chat', kind: 'proposal' });
      expect(decision(wd.hermit, out.id)).toMatchObject({ purpose: 'consent', authority: 'chat', generation: 1, resume: OFFER });
    } finally { wd.cleanup(); }
  });

  test('the maintainer chat may decide an offer asked for there', () => {
    const wd = setup({ operators: ['owner'] });
    try {
      const out = verbCreate(wd.hermit, proposal(OFFER, `telegram:${MAINTAINER}`));
      expect(out.warnings).toBeUndefined();
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: `telegram:${MAINTAINER}`, waiting_on: 'chat' });
    } finally { wd.cleanup(); }
  });

  for (const [name, key] of [['a member chat', 'telegram:-100777'], ['a thread of the home chat', `${HOME}~7`]] as const) {
    test(`an offer asked for in ${name} is rebound to the home chat`, () => {
      const wd = setup();
      try {
        const out = verbCreate(wd.hermit, proposal(OFFER, key));
        expect(out).toMatchObject({ decided_in: HOME, warnings: ['decided_in_rebound_home'] });
        expect(read(wd.hermit, out.id)).toMatchObject({ conversation: HOME, waiting_on: 'chat' });
      } finally { wd.cleanup(); }
    });
  }

  describe('an offer nobody asked for (Source: auto-detected)', () => {
    const CONSOLE = `telegram:${MAINTAINER}`;
    const scheduled = (decidedIn?: string, routine?: string) => ['Source: auto-detected', ...(routine ? [`Routine: ${routine}`] : []), proposal(OFFER, decidedIn)].join('\n');
    const routines = (chat?: string) => ({ routines: [{ id: 'offers', skill: 'hermitd:make-me-proactive', schedule: '0 10 15 * *', enabled: true, ...(chat ? { chat } : {}) }] });
    const NO_HOME = { default_chat_id: undefined, operators: ['owner'] };
    const LED = { operators: ['owner'] };

    for (const [name, telegram, top, header, decided, warnings] of [
      ['naming the maintainer chat goes home', {}, {}, scheduled(CONSOLE), HOME, ['decided_in_unasked']],
      ['of an unbound routine naming the maintainer chat goes home', {}, routines(), scheduled(CONSOLE, 'offers'), HOME, ['decided_in_unasked']],
      ['of an unknown routine goes home', {}, routines(CONSOLE), scheduled('home', 'other'), HOME, undefined],
      ['of a routine bound to the maintainer chat is asked there', LED, routines(CONSOLE), scheduled('home', 'offers'), CONSOLE, ['decided_in_unasked']],
      ['of a routine bound to the maintainer chat and naming it is asked there', LED, routines(CONSOLE), scheduled(CONSOLE, 'offers'), CONSOLE, undefined],
      ['of a routine bound to a member chat goes home', {}, routines('telegram:-100777'), scheduled('home', 'offers'), HOME, undefined],
      ['of a routine bound to a thread of the maintainer chat goes home', {}, routines(`${CONSOLE}~7`), scheduled('home', 'offers'), HOME, undefined],
      ['with no home chat keeps the admin consent', NO_HOME, {}, scheduled('home'), null, ['decided_in_no_home_chat']],
      ['naming the maintainer chat with no home chat stays there', NO_HOME, {}, scheduled(CONSOLE), CONSOLE, undefined],
    ] as const) test(name, () => {
      const wd = setup(telegram, top);
      try {
        const out = verbCreate(wd.hermit, header);
        expect(out.decided_in).toBe(decided);
        expect(out.warnings).toEqual(warnings as any);
        expect(read(wd.hermit, out.id)).toMatchObject({ conversation: decided, waiting_on: decided ? 'chat' : 'admin' });
      } finally { wd.cleanup(); }
    });

    test("of a routine bound to another channel's old home chat is asked in the agent's one home chat", () => {
      const wd = setup();
      try {
        wd.put({ ...routines('discord:777'), channels: { primary: 'telegram', telegram: { enabled: true, default_chat_id: '-10012345' }, discord: { enabled: true, default_chat_id: '777' } } });
        expect(verbCreate(wd.hermit, scheduled('home', 'offers'))).toMatchObject({ decided_in: 'telegram:-10012345' });
      } finally { wd.cleanup(); }
    });

    test('with no Decided-In stays the admin consent', () => {
      const wd = setup({}, routines(CONSOLE));
      try {
        const out = verbCreate(wd.hermit, scheduled(undefined, 'offers'));
        expect(out).not.toHaveProperty('decided_in');
        expect(read(wd.hermit, out.id)).toMatchObject({ conversation: null, waiting_on: 'admin' });
      } finally { wd.cleanup(); }
    });

    test('a requested offer from the maintainer chat stays there, whatever routine it names', () => {
      const wd = setup({ operators: ['owner'] }, routines());
      try {
        const out = verbCreate(wd.hermit, ['Source: operator-request', 'Routine: offers', proposal(OFFER, CONSOLE)].join('\n'));
        expect(out.warnings).toBeUndefined();
        expect(out.decided_in).toBe(CONSOLE);
      } finally { wd.cleanup(); }
    });
  });

  for (const [name, resume, config] of [
    ['no Resume', null, {}],
    ['a Resume the list does not name', '/hermitd:proposal-create apply', {}],
    ['an emptied list', OFFER, { tasks: { chat_decided_proposals: [] } }],
  ] as const) test(`${name} stays the admin's consent with a warning`, () => {
    const wd = setup({}, config);
    try {
      const out = verbCreate(wd.hermit, proposal(resume, 'home'));
      expect(out).toMatchObject({ decided_in: null, warnings: ['decided_in_not_listed'] });
      expect(read(wd.hermit, out.id)).toMatchObject({ conversation: null, waiting_on: 'admin' });
      expect(decision(wd.hermit, out.id).authority).toBe('admin');
    } finally { wd.cleanup(); }
  });

  test('no home chat or a malformed key stays the admin consent', () => {
    const wd = setup();
    try {
      wd.put({ channels: {} });
      expect(verbCreate(wd.hermit, proposal(OFFER, 'home')).warnings).toEqual(['decided_in_no_home_chat']);
      expect(verbCreate(wd.hermit, proposal(OFFER, 'telegram:-100777', 'Other')).warnings).toEqual(['decided_in_rebound_home', 'decided_in_no_home_chat']);
      expect(verbCreate(wd.hermit, proposal(OFFER, 'not a key', 'Third')).warnings).toEqual(['decided_in_invalid']);
    } finally { wd.cleanup(); }
  });

  test('the task writer refuses a chat consent for an unlisted procedure, a scoped chat or no chat', () => {
    const wd = setup();
    try {
      const open = (resume: string | undefined, conversation?: string) => () => mutateTask(wd.hermit, 'open', undefined, {
        requester: 'agent', title: 'Widen', done: 'Widen', kind: 'proposal', tags: '["make-me-proactive"]',
        ...(conversation ? { conversation } : {}), 'waiting-on': 'chat',
        decision: JSON.stringify({ purpose: 'consent', authority: 'chat', generation: 1, ...(resume ? { resume } : {}) }),
      }, '');
      expect(open(undefined, HOME)).toThrow('invalid_decision');
      expect(open('/hermitd:proposal-create apply', HOME)).toThrow('invalid_decision');
      expect(open(OFFER, 'telegram:-100777')).toThrow('invalid_decision');
      expect(open(OFFER)).toThrow('invalid_decision');
      expect(open(OFFER, HOME)).not.toThrow();
    } finally { wd.cleanup(); }
  });

  test('the generic apply path leaves a chat yes to the owning procedure', () => {
    const apply = fs.readFileSync(path.resolve(import.meta.dir, '..', 'skills', 'proposal-create', 'apply.md'), 'utf8');
    expect(apply).toContain('A proposal whose consent decision has authority `chat` is applied only by its `decision.resume` procedure.');
  });
});

describe('answering and delivering', () => {
  test("the home chat's allowed sender consents and approved_rev is set; others cannot", () => {
    const wd = setup();
    try {
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
      expect(answer(wd.hermit, HOME, 'stranger', id)).toMatchObject({ status: 'refused', reason: 'not_decider' });
      expect(answer(wd.hermit, 'telegram:-100777', 'staff')).toEqual({ status: 'none', reason: 'no_pending' });
      expect(answer(wd.hermit, HOME, 'staff')).toMatchObject({ status: 'match', id, answer: 'yes' });
      expect(read(wd.hermit, id)).toMatchObject({ approved_rev: '0', approved_by: 'staff', waiting_on: null });
    } finally { wd.cleanup(); }
  });

  test('the ask goes to the home chat, while an admin proposal still goes to the maintainer chat', async () => {
    const stub = startHttpStub();
    const wd = setup({ operators: ['owner'] });
    try {
      const offer = verbCreate(wd.hermit, proposal(OFFER, 'home')).id;
      const admin = verbCreate(wd.hermit, proposal(null, undefined, 'Tidy the setup')).id;
      expect(JSON.parse((await notice(wd, stub.url, offer)).stdout).status).toBe('delivered');
      expect(JSON.parse((await notice(wd, stub.url, admin)).stdout).status).toBe('delivered');
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['-10012345', MAINTAINER]);
      expect(delivered(wd.hermit)).toEqual([1, 1]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a chat-decided ask carries only the client text to its chat', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
      const out = await send(wd, stub.url, { client: 'Shall I remind you?', maintainer: 'routine hermitd:later-check, cron 0 9 * * *', decision: { task: id, generation: 1 } });
      expect(JSON.parse(out.stdout).status).toBe('delivered');
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['-10012345', 'Shall I remind you?']]);
      expect(delivered(wd.hermit)).toEqual([1]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a chat-decided ask with only a maintainer text sends nothing and counts no delivery', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
      const out = JSON.parse((await send(wd, stub.url, { maintainer: 'routine hermitd:later-check', decision: { task: id, generation: 1 } })).stdout);
      expect(out).toMatchObject({ status: 'undelivered', result: { client: { error: 'decision_destination_missing' } } });
      expect(stub.requests).toHaveLength(0);
      expect(delivered(wd.hermit)).toEqual([0]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('an approval request with only a maintainer text still reaches the admin console', async () => {
    const stub = startHttpStub();
    const wd = setup();
    try {
      const { id } = mutateTask(wd.hermit, 'open', undefined, { requester: 'agent', title: 'Approval needed', done: 'Answer recorded',
        conversation: `telegram:${MAINTAINER}`, 'waiting-on': 'admin',
        decision: JSON.stringify({ purpose: 'input', authority: 'admin', rights: ['work:permission-prompt'], generation: 1, closes_on: ['no'] }) }, '') as { id: string };
      const out = await send(wd, stub.url, { maintainer: 'Run the gated step?', decision: { task: id, generation: 1 } });
      expect(JSON.parse(out.stdout).status).toBe('delivered');
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([[MAINTAINER, 'Run the gated step?']]);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a yes the apply step cannot use renews consent with the admin, asked in the maintainer chat', async () => {
    const stub = startHttpStub();
    const wd = setup({ operators: ['owner'] });
    try {
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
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
        telegram: { enabled: true, default_chat_id: '-10012345', state_dir: '.claude.local/channels/telegram' } } });
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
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
      const { id } = verbCreate(wd.hermit, proposal(OFFER, 'home'));
      expect(loadWaiting(wd.hermit, true)).toMatchObject([{ id, authority: 'chat', purpose: 'consent' }]);
      const brief = await briefDigest(wd.hermit, 'daily', new Date(), { chat: HOME });
      expect(brief.decisions_pending).toMatchObject([{ id, authority: 'chat', purpose: 'consent' }]);
    } finally { wd.cleanup(); }
  });
});

describe('proposal_deciders in the home chat', () => {
  const SETTING = { status: 'refused', reason: 'not_decider', open_to: ['named_people'] };
  const offer = (dir: string) => verbCreate(dir, proposal(OFFER, 'home')).id;

  test('a listed decider consents; another member hears who may; a stranger hears nothing more', () => {
    const wd = setup({ allowed_users: ['owner', 'staff', 'helper'], proposal_deciders: ['helper'] });
    try {
      const id = offer(wd.hermit);
      expect(answer(wd.hermit, HOME, 'staff', id)).toEqual(SETTING);
      expect(answer(wd.hermit, HOME, 'staff')).toEqual(SETTING);
      expect(answer(wd.hermit, HOME, 'stranger', id)).toEqual({ status: 'refused', reason: 'not_decider' });
      expect(answer(wd.hermit, HOME, 'helper', id)).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });

  test('the named admin consents unlisted: the first allowed user on a technical profile, or a listed operator', () => {
    const first = setup({ proposal_deciders: [] }, { operator_profile: 'technical' });
    try {
      const id = offer(first.hermit);
      expect(answer(first.hermit, HOME, 'staff', id)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
      expect(answer(first.hermit, HOME, 'owner', id)).toMatchObject({ status: 'match', id });
    } finally { first.cleanup(); }
    const listed = setup({ operators: ['staff'], proposal_deciders: [] });
    try {
      const id = offer(listed.hermit);
      expect(answer(listed.hermit, HOME, 'owner', id)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
      expect(answer(listed.hermit, HOME, 'staff', id)).toMatchObject({ status: 'match', id });
    } finally { listed.cleanup(); }
  });

  test('a reply with no id names who may even when another question waits first', () => {
    const wd = setup({ allowed_users: ['owner', 'staff', 'helper'], proposal_deciders: ['helper'] });
    try {
      mutateTask(wd.hermit, 'open', undefined, { requester: 'telegram:owner', conversation: HOME, title: 'Which venue?', done: 'Answered', 'waiting-on': 'requester',
        decision: JSON.stringify({ purpose: 'input', authority: 'requester', generation: 1 }) }, '');
      offer(wd.hermit);
      expect(answer(wd.hermit, HOME, 'staff')).toEqual(SETTING);
    } finally { wd.cleanup(); }
  });

  test('an offer goes to the admin when allowed_users does not admit its only listed decider', () => {
    const wd = setup({ proposal_deciders: ['outsider'] });
    try {
      const id = offer(wd.hermit);
      expect(read(wd.hermit, id)).toMatchObject({ conversation: null, waiting_on: 'admin' });
      expect(answer(wd.hermit, HOME, 'outsider', id)).toEqual({ status: 'none', reason: 'no_pending' });
    } finally { wd.cleanup(); }
  });

  test('on a technical home chat with no lists, every member consents until the key names deciders', () => {
    const open = setup({ allowed_users: undefined }, { operator_profile: 'technical' });
    try {
      const id = offer(open.hermit);
      expect(answer(open.hermit, HOME, 'anyone', id)).toMatchObject({ status: 'match', id });
    } finally { open.cleanup(); }
    const named = setup({ allowed_users: undefined, proposal_deciders: ['helper'] }, { operator_profile: 'technical' });
    try {
      const id = offer(named.hermit);
      expect(answer(named.hermit, HOME, 'anyone', id)).toEqual(SETTING);
      expect(answer(named.hermit, HOME, 'helper', id)).toMatchObject({ status: 'match', id });
    } finally { named.cleanup(); }
  });
  test('a home chat that is also the maintainer chat keeps the operators rule', () => {
    const wd = setup({ maintainer_channel_id: '-10012345', operators: ['owner'], proposal_deciders: ['staff'] });
    try {
      const id = offer(wd.hermit);
      expect(answer(wd.hermit, HOME, 'staff', id)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
      expect(answer(wd.hermit, HOME, 'owner', id)).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });
});

describe('who answers in the maintainer chat', () => {
  test('a member outside the operators list hears who decides; the operator answers', () => {
    const wd = setup({ operators: ['owner'] });
    try {
      const { id } = verbCreate(wd.hermit, proposal(null));
      const console = `telegram:${MAINTAINER}`;
      markAsked(wd.hermit, console);
      expect(answer(wd.hermit, console, 'staff')).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
      expect(answer(wd.hermit, console, 'staff', id)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['operators'] });
      expect(answer(wd.hermit, HOME, 'staff', id)).toEqual({ status: 'none', reason: 'no_pending' });
      expect(answer(wd.hermit, HOME, 'owner', id)).toEqual({ status: 'refused', reason: 'asked_elsewhere' });
      expect(answer(wd.hermit, console, 'owner')).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });

  test('an offer decided in the maintainer chat takes consent only from the listed operators', () => {
    const wd = setup({ operators: ['owner'], allowed_users: undefined });
    try {
      const console = `telegram:${MAINTAINER}`;
      const { id } = verbCreate(wd.hermit, proposal(OFFER, console));
      expect(read(wd.hermit, id).waiting_on).toBe('chat');
      expect(answer(wd.hermit, console, 'helper', id)).toMatchObject({ status: 'refused', reason: 'not_decider' });
      expect(answer(wd.hermit, console, 'owner', id)).toMatchObject({ status: 'match', id });
    } finally { wd.cleanup(); }
  });

  test('without a list, being in the maintainer chat decides nothing', () => {
    const wd = setup({ allowed_users: undefined });
    try {
      const { id } = verbCreate(wd.hermit, proposal(null));
      markAsked(wd.hermit, `telegram:${MAINTAINER}`);
      expect(answer(wd.hermit, `telegram:${MAINTAINER}`, 'anyone', id)).toEqual({ status: 'refused', reason: 'not_decider', open_to: ['host'] });
    } finally { wd.cleanup(); }
  });

  for (const [name, telegram, paired, status, detail] of [
    ['no list', { allowed_users: undefined }, ['a', 'b'], 'ok', 'as set'],
    ['paired outside operators', { operators: ['owner'], allowed_users: undefined }, ['owner', 'helper'], 'warn', '1 paired person'],
    ['all paired listed', { operators: ['owner', 'helper'], allowed_users: undefined }, ['owner', 'helper'], 'ok', 'as set'],
    ['empty operators', { operators: [] }, [], 'ok', 'as set'],
    ['first allowed user of a non-technical profile', {}, ['owner', 'staff'], 'ok', 'as set'],
  ] as const) test(`doctor chat-access: ${name}`, () => {
    const wd = setup(telegram);
    try {
      fs.writeFileSync(path.join(wd.dir, '.claude.local', 'channels', 'telegram', 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: paired, groups: {} }));
      const result = checkChatAccess(resolvePaths(wd.hermit, path.resolve(import.meta.dir, '..')));
      expect(result).toMatchObject({ id: 'chat-access', status });
      expect(result.detail).toContain(detail);
    } finally { wd.cleanup(); }
  });
});

describe('doctor chat-access: who can still approve', () => {
  const LEFT = 'so they can still approve tool use but the agent does not answer them: ';
  const check = (telegram: object, access: unknown, top: object = {}) => {
    const wd = setup(telegram);
    try {
      const config = path.join(wd.hermit, 'config.json');
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), ...top }));
      const file = path.join(wd.dir, '.claude.local', 'channels', 'telegram', 'access.json');
      if (access === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, typeof access === 'string' ? access : JSON.stringify({ dmPolicy: 'allowlist', allowFrom: access, groups: {} }));
      return checkChatAccess(resolvePaths(wd.hermit, path.resolve(import.meta.dir, '..')));
    } finally { wd.cleanup(); }
  };

  test('someone off allowed_users is named with the next step, apart from someone who only lacks the right', () => {
    const { status, detail } = check({ operators: ['owner'], allowed_users: ['owner', 'helper'] }, ['owner', 'helper', 'helper', 'gone', 'gone']);
    expect(status).toBe('warn');
    expect(detail).toContain(`${LEFT}telegram:gone; unpair them if they left, or add them back to allowed_users`);
    expect(detail).toContain("telegram: 1 paired person can approve tool use but cannot answer the agent's questions");
  });

  test('it does not take a chat where questions go', () => {
    expect(check({ operators: ['owner'], allowed_users: ['owner'], default_chat_id: undefined, maintainer_channel_id: undefined }, ['owner', 'gone']).detail).toContain(`${LEFT}telegram:gone`);
  });

  test('settings the upgrade has not moved, or marked wrong, do not hide them', () => {
    for (const mark of [{}, { $access: 2 }]) {
      const { status, detail } = check({ allowed_users: ['owner'] }, ['owner', 'gone'], { chat_commands: mark });
      expect(status).toBe('warn');
      expect(detail).toMatch(/^(?!paired).+; paired and not/);
      expect(detail).toContain(`${LEFT}telegram:gone;`);
    }
  });

  test('without a list everyone is let in, and an empty list lets nobody in', () => {
    expect(check({ operators: ['a'], allowed_users: undefined }, ['a', 'b']).detail).not.toContain(LEFT);
    expect(check({ operators: [], allowed_users: [] }, ['a', 'b']).detail).toContain(`${LEFT}telegram:a, telegram:b`);
  });

  test('a channel that is off or cannot be read is said to be unchecked', () => {
    const list = { operators: ['owner'], allowed_users: ['owner'] };
    const off = check({ ...list, enabled: false }, ['gone']);
    expect(off.detail).toContain('not checked who can approve tool use on telegram (off)');
    expect(off.detail).not.toContain('gone');
    for (const file of [null, '{']) expect(check(list, file).detail).toContain('not checked who can approve tool use on telegram (its access list cannot be read)');
    expect(check(list, ['owner']).detail).not.toContain('not checked');
  });
});

describe('tasks.chat_decided_proposals config', () => {
  test('defaults to the proactive offers, keeps an explicit empty list and drops the default', () => {
    expect(settleConfig({}).tasks.chat_decided_proposals).toEqual([OFFER]);
    expect(settleConfig({ tasks: { chat_decided_proposals: [] } }).tasks.chat_decided_proposals).toEqual([]);
    const written = { tasks: { chat_decided_proposals: [OFFER] } };
    expect(dropDefaults(written)).toContain('tasks.chat_decided_proposals');
    const emptied = { tasks: { chat_decided_proposals: [] } };
    expect(dropDefaults(emptied)).toEqual([]);
  });

  test('appending a tag keeps the shipped default', () => {
    const wd = setup();
    try {
      const config: any = {};
      applyEdit(config, 'append', ['tasks.chat_decided_proposals', '"/my-lab:offers apply"'], wd.hermit);
      expect(config.tasks.chat_decided_proposals).toEqual([OFFER, '/my-lab:offers apply']);
    } finally { wd.cleanup(); }
  });

  test('validation wants a list of strings', () => {
    expect(validate({ tasks: { chat_decided_proposals: OFFER } }).errors.join('\n')).toContain('tasks.chat_decided_proposals: expected array');
    expect(validate({ tasks: { chat_decided_proposals: [1] } }).errors.join('\n')).toContain('entries must be strings');
  });
});
