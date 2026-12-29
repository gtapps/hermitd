// `settings-edit access-setup`: groups, grants, routes and sends changed together, shown first and saved whole (Q6).
//
// Usage: bun run test hermitd -- tests/access-setup.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, destinationsFor, may } from '../scripts/lib/access';
import { checkChatAccess, resolvePaths } from '../scripts/doctor-check';
import { readSettledConfig } from '../scripts/lib/config-read';
import { decideSettingsGate } from '../scripts/settings-gate';
import { validate } from '../scripts/validate-config';
import { PLUGIN_ROOT, runPinnedScript, runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-access-setup-');
afterAll(cleanup);

const channels = { slack: { allowed_users: ['BOSS', 'FIN', 'MEM', 'U3'], operators: ['BOSS'] } };
const base = (extra: object = {}): any => ({ channels, routes: { home: { to: 'slack:HOME' } }, chat_commands: { $access: 1 }, ...extra });

function agent(config: any) {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  const file = path.join(hermit, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  const edit = async (args: string[], stdin?: string) => JSON.parse((await runPinnedScript('settings-edit.ts', hermit, [file, ...args], { stdin })).stdout || 'null');
  const setup = (proposal: unknown, ...args: string[]) => edit(['access-setup', ...args], typeof proposal === 'string' ? proposal : JSON.stringify(proposal));
  return { dir, hermit, file, edit, setup, bytes: () => fs.readFileSync(file, 'utf8'), config: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    apply: async (proposal: unknown, ...more: string[]) => setup(proposal, 'apply', (await setup(proposal, 'preview')).digest, ...more) };
}

const FINANCE = {
  groups: { finance: ['slack:U3'] }, grants: { 'detail:costs': ['operators', 'finance'] },
  routes: { finance: { to: 'slack:C8' } }, send: { spend: ['finance'] },
};

describe('access-setup', () => {
  test('preview shows the change and what everyone in the chat will see, and writes nothing', async () => {
    const a = agent(base());
    const before = a.bytes();
    const shown = await a.setup(FINANCE, 'preview');
    expect(shown).toMatchObject({
      changes: [
        { path: 'groups.finance', before: null, after: ['slack:U3'] }, { path: 'grants.detail:costs', before: null, after: ['operators', 'finance'] },
        { path: 'routes.finance', before: null, after: { to: 'slack:C8' } }, { path: 'send.spend', before: null, after: ['finance'] },
      ],
      new_messages: { 'slack:C8': ['spend'] },
      say: ['Everyone in the chosen chat will see what the agent sends there, whatever their grants.'],
    });
    expect(shown).not.toHaveProperty('reused');
    expect(a.bytes()).toBe(before);
    expect(await a.setup(FINANCE, 'apply', shown.digest)).toEqual({ saved: ['groups.finance', 'grants.detail:costs', 'routes.finance', 'send.spend'] });
    expect(a.config()).toEqual({ ...base(), groups: FINANCE.groups, grants: FINANCE.grants, routes: { ...base().routes, ...FINANCE.routes }, send: FINANCE.send });
    expect(await a.setup(FINANCE, 'preview')).toEqual({ status: 'unchanged' });
  });

  test('a whole area shows the rights it covers and those members would lose', async () => {
    const preview = (config: any, grants: object) => agent(config).setup({ grants }, 'preview');
    expect((await preview(base(), { 'answer:*': ['operators'] })).areas).toEqual({ 'answer:*': { covers: ['answer:proposals', 'answer:questions', 'answer:proposals-any'], members_lose: ['answer:proposals'] } });
    expect((await preview(base(), { 'answer:*': ['operators', 'members'] })).areas['answer:*']).not.toHaveProperty('members_lose');
    // Members have these three in their own task thread.
    expect((await preview(base(), { 'session:*': ['operators'] })).areas['session:*'].members_lose).toEqual(['session:clear', 'session:model', 'session:effort']);
    // One with a rule of its own is untouched, and one members did not have is no loss.
    expect((await preview(base({ grants: { 'answer:proposals': ['members'] } }), { 'answer:*': ['operators'] })).areas).toEqual({ 'answer:*': { covers: ['answer:questions', 'answer:proposals-any'] } });
    expect(await preview(base(), { 'agent:pause': ['members'] })).not.toHaveProperty('areas');
    expect(await preview(base(), { 'security:*': ['operators'] })).toMatchObject({ status: 'refused', reason: 'invalid_config' });
  });

  test('the chat for the agent\'s questions comes with a word about sign-in links', async () => {
    const shown = await agent(base()).setup({ send: { operator_question: ['home'] } }, 'preview');
    expect(shown.say).toHaveLength(3);
    expect(shown.say[1]).toContain('connects their own account');
  });

  test('choosing where approvals are answered says that a yes counts only there or on the host', async () => {
    const say = async (config: any, send: object) => (await agent(config).setup({ send }, 'preview')).say?.at(-1) ?? '';
    for (const place of ['home', 'host']) expect(await say(base(), { operator_question: [place] })).toContain('A yes in any other chat does not count');
    expect(await say(base(), { spend: ['home'] })).not.toContain('A yes');
    expect(await say(base({ send: { operator_question: ['host'] } }), { operator_question: null })).not.toContain('A yes');
  });

  // Who may ask about costs and which chat hears about them are separate settings.
  for (const [grant, route] of [[true, true], [true, false], [false, true], [false, false]]) {
    test(`Q6: grant=${grant} route=${route}`, async () => {
      const a = agent(base());
      const proposal = { ...(grant ? { groups: FINANCE.groups, grants: FINANCE.grants } : {}), ...(route ? { routes: FINANCE.routes, send: FINANCE.send } : {}) };
      if (grant || route) expect(await a.apply(proposal)).toHaveProperty('saved');
      const config = readSettledConfig(a.hermit);
      const policy = accessPolicy(config);
      const asks = (user: string, chat: string) => may(config, policy, { source: 'slack', conversation: `slack:${chat}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true }, 'detail:costs').allowed;
      expect(destinationsFor(config, policy, 'spend').chats.map(chat => chat.key)).toEqual(route ? ['slack:C8'] : []);
      // The person named may ask from anywhere, also outside the finance chat; a reader of that chat may not.
      expect([asks('U3', 'C1'), asks('MEM', 'C8'), asks('BOSS', 'C1')]).toEqual([grant, false, true]);
    });
  }

  test('one setting changed alone leaves the others as they were', async () => {
    const a = agent(base({ groups: FINANCE.groups, grants: { 'detail:costs': [] }, routes: { ...base().routes, ...FINANCE.routes }, send: FINANCE.send }));
    const before = a.config();
    await a.apply({ send: { spend: ['home'] } });
    expect(a.config()).toEqual({ ...before, send: { spend: ['home'] } });
    expect((await a.setup({ grants: { 'detail:costs': ['finance'] } }, 'preview'))).toMatchObject({
      changes: [{ path: 'grants.detail:costs', before: [], after: ['finance'] }], existing_groups: { finance: ['slack:U3'] } });
    await a.apply({ send: { spend: null } });
    expect(a.config().send).toEqual({});
  });

  test('a reused group or route is shown with everything that uses it, and needs its name confirmed', async () => {
    const a = agent(base({ groups: { finance: ['slack:FIN'] }, grants: { 'detail:costs': ['finance'] }, chat_grants: { 'slack:C1': { 'agent:pause': ['finance'] } },
      routes: { home: { to: 'slack:HOME' }, finance: { to: 'slack:C7' } }, send: { spend: ['finance'], reports: ['finance', 'host'] } }));
    const proposal = { groups: { finance: ['slack:U3'] }, routes: { finance: { to: 'slack:C8' }, home: { to: 'slack:C9' } } };
    const before = a.bytes();
    const shown = await a.setup(proposal, 'preview');
    expect(shown.reused).toEqual([
      { name: 'finance', kind: 'groups', before: ['slack:FIN'], after: ['slack:U3'], used_by: ['grants.detail:costs', 'chat_grants.slack:C1.agent:pause'] },
      { name: 'finance', kind: 'routes', before: { to: 'slack:C7' }, after: { to: 'slack:C8' }, used_by: ['send.spend', 'send.reports'] },
      { name: 'home', kind: 'routes', before: { to: 'slack:HOME' }, after: { to: 'slack:C9' }, used_by: ['send.briefing'] },
    ]);
    for (const args of [[], ['--reuse', 'finance'], ['--reuse', 'finance,home,other']]) {
      expect(await a.setup(proposal, 'apply', shown.digest, ...args)).toMatchObject({ status: 'refused', reason: 'reused_names_unconfirmed' });
    }
    expect(a.bytes()).toBe(before);
    expect(await a.setup(proposal, 'apply', shown.digest, '--reuse', 'finance,home')).toHaveProperty('saved');
  });

  test('anything that moved between the preview and the save, or cannot be read, saves nothing', async () => {
    const a = agent(base());
    const { digest } = await a.setup(FINANCE, 'preview');
    const before = a.bytes();
    expect(await a.setup({ ...FINANCE, send: { spend: ['home'] } }, 'apply', digest)).toEqual({ status: 'refused', reason: 'stale_proposal' });
    expect(await a.setup(FINANCE, 'apply', 'made-up')).toEqual({ status: 'refused', reason: 'stale_proposal' });
    for (const [text, error] of [['{', 'invalid_proposal'], ['[]', 'invalid_proposal'], ['{"allow":{}}', 'invalid_proposal'], ['{"groups":[]}', 'invalid_proposal'],
      ['{"grants":{"agent:pause":["operators"],"agent:pause":["members"]}}', 'a name appears twice']]) {
      expect((await a.setup(text, 'preview')).error).toContain(error);
    }
    expect(await a.setup({ grants: { 'detail:costs': ['nobody_by_this_name'] } }, 'preview')).toMatchObject({ status: 'refused', reason: 'invalid_config' });
    expect((await a.setup('', 'preview')).error).toBe('usage');
    expect((await a.edit(['access-setup', 'apply'], '{}')).error).toBe('usage');
    expect(a.bytes()).toBe(before);
    fs.writeFileSync(a.file, JSON.stringify({ ...a.config(), grants: { 'agent:pause': [] } }));
    const moved = a.bytes();
    expect(await a.setup(FINANCE, 'apply', digest)).toEqual({ status: 'refused', reason: 'stale_proposal' });
    expect(a.bytes()).toBe(moved);
  });

  test('text in a value never counts as a second name', async () => {
    expect((await agent(base()).setup('{"groups":{"finance":["slack:x\\":",":y"]}}', 'preview')).error ?? '').not.toContain('twice');
  });

  test('an agent the upgrade has not converted refuses it', async () => {
    for (const config of [{ channels }, base({ chat_commands: { $access: true } })]) {
      expect(await agent(config).setup(FINANCE, 'preview')).toMatchObject({ status: 'refused', reason: 'not_converted' });
    }
  });
});

describe('the settings gate reads the proposal', () => {
  function gate(config: any, user: string, command: string) {
    const a = agent(config);
    const transcript = path.join(a.dir, 'turn.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', origin: { kind: 'channel' }, message: { content: `<channel source="plugin:slack:slack" chat_id="C1" user_id="${user}">please</channel>` } }) + '\n');
    return decideSettingsGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: a.dir, permission_mode: 'default', transcript_path: transcript }, { dir: a.hermit });
  }
  const cli = '.hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup';
  const send = (proposal: unknown, verb = 'apply d1gest', tag = "'EOF'") => `${cli} ${verb} <<${tag}\n${JSON.stringify(proposal)}\nEOF`;
  const both = base({ grants: { 'grants:manage': ['slack:U3'], 'settings:routes': ['slack:FIN'] } });
  const access = { grants: { 'agent:pause': ['members'] } }, delivery = { send: { spend: ['home'] } };

  test('someone who holds both rights saves it at once', () => {
    expect(gate(base({ groups: FINANCE.groups }), 'BOSS', send(FINANCE))).toBeNull();
  });

  test('each half takes its own right, and both together take both', () => {
    expect(gate(both, 'U3', send(access))).toBeNull();
    expect(gate(both, 'U3', send(delivery))?.decision).toBe('deny');
    expect(gate(both, 'FIN', send(delivery))).toBeNull();
    for (const user of ['U3', 'FIN', 'MEM', 'BOSS']) expect(gate(both, user, send({ ...access, ...delivery }))?.decision).toBe('deny');
  });

  test('a removal takes the right too, and a proposal from elsewhere or one the shell can change is refused', () => {
    const pause = base({ grants: { 'agent:pause': [] } });
    expect(gate(pause, 'BOSS', send({ grants: { 'agent:pause': null } }))).toBeNull();
    expect(gate(pause, 'MEM', send({ grants: { 'agent:pause': null } }))?.reason).toContain('(grants:manage)');
    const proposal = JSON.stringify(access);
    for (const command of [`cat p.json | ${cli} apply d1gest`, `${cli} apply d1gest < p.json`, send(access, 'apply d1gest', 'EOF'),
      `${cli} apply d1gest 3<<'EOF'\n${proposal}\nEOF`, `echo x > y; ${send({ grants: { 'agent:pause': null } })}`]) {
      expect(gate(base(), 'BOSS', command)?.reason).toContain('could not be read from the command');
      expect(gate(base(), 'MEM', command)?.decision).toBe('deny');
    }
  });

  test('a preview changes nothing, so it only takes one of the rights', () => {
    expect(gate(both, 'U3', send(FINANCE, 'preview'))).toBeNull();
    expect(gate(both, 'FIN', send(FINANCE, 'preview'))).toBeNull();
    expect(gate(both, 'MEM', send(FINANCE, 'preview'))?.decision).toBe('deny');
  });

});

test('every preset in the setup guide is a proposal this agent can save', async () => {
  const text = fs.readFileSync(path.join(PLUGIN_ROOT, 'skills/hermit-settings/access.md'), 'utf8');
  const presets = [...text.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => match[1]);
  expect(presets.length).toBeGreaterThanOrEqual(4);
  for (const preset of presets) {
    const a = agent(base());
    expect(await a.apply(preset)).toHaveProperty('saved');
    expect(validate(a.config()).errors.filter(error => /^(?:groups|grants|routes|send)/.test(error))).toEqual([]);
  }
});

describe('a channel whose plugin declares its senders plain members', () => {
  function plugged(meta: object | null, config: any = base()) {
    const a = agent({ ...config, channels: { ...config.channels, app: { plugin: 'app-channel', marketplace: 'tools', operators: ['OP'] } } });
    const profile = path.join(a.dir, 'profile'), root = path.join(a.dir, 'plugin');
    for (const folder of [path.join(profile, 'plugins'), path.join(root, '.claude-plugin')]) fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(a.hermit, 'state/runtime.json'), JSON.stringify({ config_dir: profile }));
    fs.writeFileSync(path.join(profile, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'app-channel@tools': [{ scope: 'user', installPath: root }] } }));
    if (meta) fs.writeFileSync(path.join(root, '.claude-plugin/hermit-meta.json'), JSON.stringify(meta));
    return a;
  }
  const operator = (a: ReturnType<typeof agent>) => {
    const config = readSettledConfig(a.hermit);
    return may(config, accessPolicy(config), { source: 'app', conversation: 'app:1', chatId: '1', parent: { status: 'none' }, user: 'OP', verified: 'OP', alone: true }, 'agent:pause').allowed;
  };

  test('an old members_only declaration or setting decides nothing', async () => {
    const a = plugged({ channel: { members_only: true } });
    expect(operator(a)).toBe(true);
    // What the connector's older setup guide sends.
    expect((await a.edit(['channel-register', 'connector', '{"plugin":"hermitd-connector","marketplace":"hermitd","members_only":true,"docker_source":"gtapps/hermitd"}']).catch(() => null))).toBeNull();
    expect(a.config().channels.connector).toEqual({ plugin: 'hermitd-connector', marketplace: 'hermitd', enabled: true, state_dir: '.claude.local/channels/connector' });
    const old = a.config();
    old.channels.app.members_only = true;
    fs.writeFileSync(a.file, JSON.stringify(old));
    expect(operator(a)).toBe(true);
    expect(validate(old).errors.filter((error: string) => error.includes('members_only'))).toEqual([]);
  });
});

describe('doctor chat-access', () => {
  const check = (config: any) => checkChatAccess(resolvePaths(agent(config).hermit, PLUGIN_ROOT));
  test('nobody in chat and everything on the host is a setup, not a problem', () => {
    expect(check(base({ channels: { slack: { operators: [] } }, routes: {}, grants: { 'answer:questions': [], 'detail:costs': [] } })).status).toBe('ok');
  });
  for (const [name, config, detail] of [
    ['settings the upgrade has not moved', base({ chat_commands: {}, _hermit_versions: { hermitd: '1.0.0' } }), 'the upgrade has not moved the access settings yet'],
    ['a chat on a channel that is off', base({ channels: { ...channels, app: { enabled: false } }, routes: { ops: { to: 'app:1' } }, send: { spend: ['ops'] } }), 'spend messages cannot reach ops'],
    ['a named person the channel does not admit', base({ groups: { finance: ['slack:OUT'] } }), 'slack:OUT'],
  ] as const) test(`warns about ${name}`, () => {
    expect(check(config)).toMatchObject({ status: 'warn', detail: expect.stringContaining(detail) });
  });
});
