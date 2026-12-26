// `settings-edit access-setup`: groups, grants, routes and sends changed together, shown first and saved whole (Q6).
//
// Usage: bun run test hermitd -- tests/access-setup.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, destinationsFor, freshAccessRecord, may } from '../scripts/lib/access';
import { checkChatAccess, resolvePaths } from '../scripts/doctor-check';
import { readSettledConfig } from '../scripts/lib/config-read';
import { decideSettingsGate } from '../scripts/settings-gate';
import { validate } from '../scripts/validate-config';
import { PLUGIN_ROOT, runPinnedScript, runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-access-setup-');
afterAll(cleanup);

const channels = { slack: { allowed_users: ['BOSS', 'FIN', 'MEM', 'U3'], operators: ['BOSS'] } };
const base = (extra: object = {}): any => ({ channels, routes: { home: { to: 'slack:HOME' } }, chat_commands: { $access: freshAccessRecord() }, ...extra });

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
  groups: { finance: ['slack:U3'] }, grants: { see_costs: ['operators', 'finance'] },
  routes: { finance: { to: 'slack:C8' } }, send: { spend: ['finance'] },
};

describe('access-setup', () => {
  test('preview shows the change and what everyone in the chat will see, and writes nothing', async () => {
    const a = agent(base());
    const before = a.bytes();
    const shown = await a.setup(FINANCE, 'preview');
    expect(shown).toMatchObject({
      changes: [
        { path: 'groups.finance', before: null, after: ['slack:U3'] }, { path: 'grants.see_costs', before: null, after: ['operators', 'finance'] },
        { path: 'routes.finance', before: null, after: { to: 'slack:C8' } }, { path: 'send.spend', before: null, after: ['finance'] },
      ],
      new_messages: { 'slack:C8': ['spend'] },
      say: ['Everyone in the chosen chat will see what the agent sends there, whatever their grants.'],
    });
    expect(shown).not.toHaveProperty('reused');
    expect(a.bytes()).toBe(before);
    expect(await a.setup(FINANCE, 'apply', shown.digest)).toEqual({ saved: ['groups.finance', 'grants.see_costs', 'routes.finance', 'send.spend'] });
    expect(a.config()).toEqual({ ...base(), groups: FINANCE.groups, grants: FINANCE.grants, routes: { ...base().routes, ...FINANCE.routes }, send: FINANCE.send });
    expect(await a.setup(FINANCE, 'preview')).toEqual({ status: 'unchanged' });
  });

  test('the chat for the agent\'s questions comes with a word about sign-in links', async () => {
    const shown = await agent(base()).setup({ send: { operator_question: ['home'] } }, 'preview');
    expect(shown.say).toHaveLength(2);
    expect(shown.say[1]).toContain('connects their own account');
  });

  // Who may ask about costs and which chat hears about them are separate settings.
  for (const [grant, route] of [[true, true], [true, false], [false, true], [false, false]]) {
    test(`Q6: grant=${grant} route=${route}`, async () => {
      const a = agent(base());
      const proposal = { ...(grant ? { groups: FINANCE.groups, grants: FINANCE.grants } : {}), ...(route ? { routes: FINANCE.routes, send: FINANCE.send } : {}) };
      if (grant || route) expect(await a.apply(proposal)).toHaveProperty('saved');
      const config = readSettledConfig(a.hermit);
      const policy = accessPolicy(config);
      const asks = (user: string, chat: string) => may(config, policy, { source: 'slack', conversation: `slack:${chat}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true }, 'see_costs').allowed;
      expect(destinationsFor(config, policy, 'spend').chats.map(chat => chat.key)).toEqual(route ? ['slack:C8'] : []);
      // The person named may ask from anywhere, also outside the finance chat; a reader of that chat may not.
      expect([asks('U3', 'C1'), asks('MEM', 'C8'), asks('BOSS', 'C1')]).toEqual([grant, false, true]);
    });
  }

  test('one setting changed alone leaves the others as they were', async () => {
    const a = agent(base({ groups: FINANCE.groups, grants: { see_costs: [] }, routes: { ...base().routes, ...FINANCE.routes }, send: FINANCE.send }));
    const before = a.config();
    await a.apply({ send: { spend: ['home'] } });
    expect(a.config()).toEqual({ ...before, send: { spend: ['home'] } });
    expect((await a.setup({ grants: { see_costs: ['finance'] } }, 'preview'))).toMatchObject({
      changes: [{ path: 'grants.see_costs', before: [], after: ['finance'] }], existing_groups: { finance: ['slack:U3'] } });
    await a.apply({ send: { spend: null } });
    expect(a.config().send).toEqual({});
  });

  test('a reused group or route is shown with everything that uses it, and needs its name confirmed', async () => {
    const a = agent(base({ groups: { finance: ['slack:FIN'] }, grants: { see_costs: ['finance'] }, chat_grants: { 'slack:C1': { pause: ['finance'] } },
      routes: { home: { to: 'slack:HOME' }, finance: { to: 'slack:C7' } }, send: { spend: ['finance'], reports: ['finance', 'host'] } }));
    const proposal = { groups: { finance: ['slack:U3'] }, routes: { finance: { to: 'slack:C8' }, home: { to: 'slack:C9' } } };
    const before = a.bytes();
    const shown = await a.setup(proposal, 'preview');
    expect(shown.reused).toEqual([
      { name: 'finance', kind: 'groups', before: ['slack:FIN'], after: ['slack:U3'], used_by: ['grants.see_costs', 'chat_grants.slack:C1.pause'] },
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
      ['{"grants":{"pause":["operators"],"pause":["members"]}}', 'a name appears twice']]) {
      expect((await a.setup(text, 'preview')).error).toContain(error);
    }
    expect(await a.setup({ grants: { see_costs: ['nobody_by_this_name'] } }, 'preview')).toMatchObject({ status: 'refused', reason: 'invalid_config' });
    expect((await a.setup('', 'preview')).error).toBe('usage');
    expect((await a.edit(['access-setup', 'apply'], '{}')).error).toBe('usage');
    expect(a.bytes()).toBe(before);
    fs.writeFileSync(a.file, JSON.stringify({ ...a.config(), grants: { pause: [] } }));
    const moved = a.bytes();
    expect(await a.setup(FINANCE, 'apply', digest)).toEqual({ status: 'refused', reason: 'stale_proposal' });
    expect(a.bytes()).toBe(moved);
  });

  test('a chat shared with every chat cannot be made private, whatever the route is called', async () => {
    const a = agent(base({ channels: { slack: { ...channels.slack, shared_chats: ['C8'] } } }));
    expect(await a.setup({ routes: { ops: { to: 'slack:C8', private: true } } }, 'preview')).toMatchObject({ status: 'refused', reason: 'invalid_config', errors: [expect.stringContaining('shared_chats')] });
    expect(await a.setup({ routes: { ops: { to: 'slack:C8' } } }, 'preview')).toHaveProperty('digest');
  });

  test('text in a value never counts as a second name', async () => {
    expect((await agent(base()).setup('{"groups":{"finance":["slack:x\\":",":y"]}}', 'preview')).error ?? '').not.toContain('twice');
  });

  test('an agent the upgrade has not converted, a damaged record and settings waiting for the owner refuse it', async () => {
    for (const [config, reason] of [[{ channels }, 'not_converted'], [base({ chat_commands: { $access: true } }), 'access_record_damaged'],
      [base({ chat_commands: { $access: { ...freshAccessRecord(), pending_keys: ['grants'] } } }), 'waiting_for_owner']] as const) {
      expect(await agent(config).setup(FINANCE, 'preview')).toMatchObject({ status: 'refused', reason });
    }
  });
});

describe('a choice the lab makes ends the exception the upgrade kept', () => {
  const hold = { source: 'slack', home: 'HOME', shared: [], channel_wide: false };
  const rows = [{ chat: 'slack:C1', action: 'pause', match: 'raw' as const }, { chat: 'slack:C1', action: 'stop', match: 'raw' as const }];
  const converted = () => base({ chat_grants: { 'slack:C1': { pause: ['members'], stop: ['members'] } }, send: { operator_question: ['home'] },
    chat_commands: { $access: { ...freshAccessRecord(), settings_hold: hold, legacy_matches: rows } } });
  const record = (a: ReturnType<typeof agent>) => a.config().chat_commands.$access;

  test('naming the same chat for questions again counts', async () => {
    const a = agent(converted());
    expect(await a.apply({ send: { operator_question: ['home'] } })).toEqual({ saved: [] });
    expect(record(a)).toEqual({ ...freshAccessRecord(), settings_hold: null, legacy_matches: rows });
    const b = agent(converted());
    await b.edit(['set', 'send.operator_question', '["home"]']).catch(() => null);
    expect(record(b).settings_hold).toBeNull();
  });

  test('a rule written anew drops only its own row, and any other change drops nothing', async () => {
    const a = agent(converted());
    await a.edit(['set', 'chat_grants.slack:C1.pause', '["operators"]']).catch(() => null);
    expect(record(a)).toEqual({ ...freshAccessRecord(), settings_hold: hold, legacy_matches: [rows[1]] });
    await a.edit(['set', 'agent_name', 'Aria']).catch(() => null);
    expect(record(a).settings_hold).toEqual(hold);
  });
});

describe('the settings gate reads the proposal', () => {
  function gate(config: any, user: string, command: string) {
    const a = agent(config);
    const transcript = path.join(a.dir, 'turn.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `<channel source="plugin:slack:slack" chat_id="C1" user_id="${user}">please</channel>` } }) + '\n');
    return decideSettingsGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: a.dir, permission_mode: 'default', transcript_path: transcript }, { dir: a.hermit });
  }
  const cli = '.hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup';
  const send = (proposal: unknown, verb = 'apply d1gest', tag = "'EOF'") => `${cli} ${verb} <<${tag}\n${JSON.stringify(proposal)}\nEOF`;
  const both = base({ grants: { grants_manage: ['slack:U3'], routes_manage: ['slack:FIN'] } });
  const access = { grants: { pause: ['members'] } }, delivery = { send: { spend: ['home'] } };

  test('the prompt shows every entry it changes, and none it leaves', () => {
    const asked = gate(base({ groups: FINANCE.groups }), 'BOSS', send(FINANCE));
    expect(asked?.decision).toBe('ask');
    expect(asked?.reason).toContain('grants.see_costs=["operators","finance"]');
    expect(asked?.reason).toContain('routes.finance={"to":"slack:C8"}');
    expect(asked?.reason).not.toContain('groups.finance');
  });

  test('each half takes its own right, and both together take both', () => {
    expect(gate(both, 'U3', send(access))?.decision).toBe('ask');
    expect(gate(both, 'U3', send(delivery))?.decision).toBe('deny');
    expect(gate(both, 'FIN', send(delivery))?.decision).toBe('ask');
    for (const user of ['U3', 'FIN', 'MEM', 'BOSS']) expect(gate(both, user, send({ ...access, ...delivery }))?.decision).toBe('deny');
  });

  test('a removal, a proposal from elsewhere and one the shell can change count as changes', () => {
    expect(gate(base({ grants: { pause: [] } }), 'BOSS', send({ grants: { pause: null } }))?.reason).toContain('grants.pause removed');
    const proposal = JSON.stringify(access);
    for (const command of [`cat p.json | ${cli} apply d1gest`, `${cli} apply d1gest < p.json`, send(access, 'apply d1gest', 'EOF'),
      `${cli} apply d1gest 3<<'EOF'\n${proposal}\nEOF`, `echo x > y; ${send({ grants: { pause: null } })}`]) {
      expect(gate(base(), 'BOSS', command)?.decision).toBe('ask');
      expect(gate(base(), 'MEM', command)?.decision).toBe('deny');
    }
  });

  test('a preview changes nothing, so it only takes one of the rights', () => {
    expect(gate(both, 'U3', send(FINANCE, 'preview'))).toBeNull();
    expect(gate(both, 'FIN', send(FINANCE, 'preview'))).toBeNull();
    expect(gate(both, 'MEM', send(FINANCE, 'preview'))?.decision).toBe('deny');
  });

  test('naming the question chat again asks too, since it ends the hold', () => {
    const config = base({ send: { operator_question: ['home'] } });
    expect(gate(config, 'MEM', send({ send: { operator_question: ['home'] } }))?.decision).toBe('deny');
    expect(gate(config, 'BOSS', send({ send: { operator_question: ['home'] } }))?.decision).toBe('ask');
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
    return may(config, accessPolicy(config), { source: 'app', conversation: 'app:1', chatId: '1', parent: { status: 'none' }, user: 'OP', verified: 'OP', alone: true }, 'pause').allowed;
  };

  test('the declaration alone holds, without being written, and its absence changes nothing', () => {
    const a = plugged({ channel: { members_only: true } });
    expect(operator(a)).toBe(false);
    expect(a.config().channels.app).not.toHaveProperty('members_only');
    for (const meta of [null, {}, { channel: { members_only: 'yes' } }]) expect(operator(plugged(meta))).toBe(true);
  });

  test('its first reply never becomes home', async () => {
    const a = plugged({ channel: { members_only: true } }, base({ routes: {} }));
    const before = a.bytes();
    const transcript = path.join(a.dir, 't.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: '<channel source="app" chat_id="1">hi</channel>' } }) + '\n');
    const result = await runScript('channel-hook.ts', { cwd: a.dir, env: { AGENT_DIR: a.hermit }, stdin: JSON.stringify({
      tool_name: 'mcp__app__reply', tool_input: { chat_id: '1', text: 'hello' }, transcript_path: transcript }) });
    expect(result.exitCode).toBe(0);
    expect(a.bytes()).toBe(before);
  });

  test('registering writes the setting, whether the plugin says so or the registration requires it', async () => {
    const a = plugged({ channel: { members_only: true } });
    await a.edit(['channel-register', 'app', '{"format":"passthrough"}']).catch(() => null);
    await a.edit(['channel-register', 'later', '{"plugin":"later-channel","requires":["members_only"]}']).catch(() => null);
    expect(a.config().channels.app.members_only).toBe(true);
    expect(a.config().channels.later).toEqual({ plugin: 'later-channel', enabled: true, members_only: true, state_dir: '.claude.local/channels/later' });
    expect(await a.edit(['channel-register', 'new', '{"requires":["teleport"]}'])).toEqual({ error: 'unsupported_capability:teleport' });
    expect(a.config().channels).not.toHaveProperty('new');
  });
});

describe('doctor chat-access', () => {
  const check = (config: any) => checkChatAccess(resolvePaths(agent(config).hermit, PLUGIN_ROOT));
  test('nobody in chat and everything on the host is a setup, not a problem', () => {
    expect(check(base({ channels: { slack: { operators: [] } }, routes: {}, grants: { decide: [], see_costs: [] } })).status).toBe('ok');
  });
  for (const [name, config, detail] of [
    ['a damaged record', base({ chat_commands: { $access: { version: 1 } } }), 'the access record in config.json is damaged'],
    ['a rule that cannot be read', base({ grants: { pause: ['gone'] } }), 'pause'],
    ['settings waiting for the owner', base({ chat_commands: { $access: { ...freshAccessRecord(), pending_keys: ['grants'] } } }), 'waiting for the owner'],
    ['a chat on a channel that is off', base({ channels: { ...channels, app: { enabled: false } }, routes: { ops: { to: 'app:1' } }, send: { spend: ['ops'] } }), 'spend messages cannot reach ops'],
    ['a named person the channel does not admit', base({ groups: { finance: ['slack:OUT'] } }), 'slack:OUT'],
  ] as const) test(`warns about ${name}`, () => {
    expect(check(config)).toMatchObject({ status: 'warn', detail: expect.stringContaining(detail) });
  });
});
