// Moving an agent from the old access settings to the lab's own (`lib/access-migrate.ts`): what each typical setup
// keeps, what it loses and lists, and the two rules no setup may break.
//
// Usage: bun run test hermitd -- access-upgrade.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, accessProblems, may, routesFor, routeTarget, type ParentChat, type Sender } from '../scripts/lib/access';
import { BACKUP_FILE, convertAccess, REPORT_FILE } from '../scripts/lib/access-migrate';
import { settleConfig } from '../scripts/lib/config-read';
import { validate } from '../scripts/validate-config';
import { upgraded } from './helpers/access';
import { freshDirFactory } from './helpers/workdir';

const SCRIPT = path.join(import.meta.dir, '../scripts/settings-edit.ts');
const { freshDir, cleanup } = freshDirFactory('access-upgrade-');
afterAll(cleanup);

const at = (key: string, user: string, parent: ParentChat = { status: 'none' }): Sender => {
  const [source, ...chat] = key.split(':');
  return { source, chatId: chat.join(':').split('~')[0], conversation: key, parent, user, verified: user, alone: true };
};
const can = (config: any, sender: Sender, action: string) => may(settleConfig(config), accessPolicy(settleConfig(config)), sender, action).allowed;
const allowed = (config: any, sender: Sender, actions: string) => actions.split(' ').filter(action => can(config, sender, action));

/** The chats each kind reaches, `host` for none. */
const sends = (raw: any) => {
  const config = settleConfig(raw);
  const policy = accessPolicy(config);
  return Object.fromEntries(['briefing', 'technical', 'spend', 'operator_question', 'maintenance', 'agent_login'].map(kind =>
    [kind, routesFor(policy, kind).map(name => routeTarget(config, policy, name)?.to ?? 'host').join(' ')]));
};
const report = (config: any, dmOf: string | null = null) => convertAccess(structuredClone(config), () => dmOf)!;
const names = (config: any) => report(config).not_carried.map(row => row.setting);

const OPERATOR = 'agent:pause agent:stop agent:resume session:clear session:model answer:questions grants:manage detail:costs detail:technical';

const ONE_OPERATOR = { channels: { telegram: { allowed_users: ['7'], default_chat_id: '7' } } };
const CLIENT = {
  operator_profile: 'non-technical',
  channels: { discord: { default_chat_id: '100', maintainer_channel_id: '300', operators: ['LAB'], allowed_users: ['LAB', 'C1'] } },
};
const MEMBERS = { channels: { connector: { members_only: true, default_chat_id: 'x', allowed_users: ['FIRST', 'OP'] }, telegram: { allowed_users: ['7'], default_chat_id: '7' } } };

describe('typical setups', () => {
  test('one operator in a direct chat keeps running the agent from it', () => {
    const now = upgraded(ONE_OPERATOR, '7');
    expect(now.channels.telegram).toEqual({ allowed_users: ['7'], operators: ['7'] });
    expect(allowed(now, at('telegram:7', '7'), OPERATOR)).toEqual(OPERATOR.split(' '));
    expect(sends(now)).toEqual({ briefing: 'telegram:7', technical: 'telegram:7', spend: 'telegram:7', operator_question: 'telegram:7', maintenance: 'telegram:7', agent_login: 'host' });
    expect(now.dashboard_detail).toBe('full');
    expect(report(ONE_OPERATOR, '7')).toEqual({ 'search:everything': ['telegram:7'], not_carried: [{ setting: 'chat_commands.permission-mode' }, { setting: 'send.agent_login' }] });
    // A home the channel cannot prove to be the operator's own may have other readers.
    expect(sends(upgraded(ONE_OPERATOR)).operator_question).toBe('host');
    expect(sends(upgraded(ONE_OPERATOR, '8')).operator_question).toBe('host');
  });

  test('a client home with a lab chat: briefings at home, everything technical in the lab chat', () => {
    const now = upgraded(CLIENT);
    expect(sends(now)).toEqual({ briefing: 'discord:100', technical: 'discord:300', spend: 'discord:300', operator_question: 'discord:300', maintenance: 'discord:100', agent_login: 'host' });
    expect(now.routes).toEqual({ home: { to: 'discord:100' }, lab: { to: 'discord:300' } });
    expect(now.approval_chat).toBe('discord:300');
    expect(allowed(now, at('discord:300', 'LAB'), OPERATOR)).toEqual(OPERATOR.split(' ').filter(action => action !== 'detail:costs'));
    expect(allowed(now, at('discord:100', 'C1'), OPERATOR)).toEqual([]);
    expect(now.dashboard_detail).toBeUndefined();
  });

  test('sign-in requests went to the home chat, so a separate lab chat does not start getting them', () => {
    expect(names(CLIENT)).toContain('send.agent_login');
    const one = { channels: { discord: { operators: ['LAB'], default_chat_id: '300', maintainer_channel_id: '300' } } };
    expect(sends(upgraded(one)).agent_login).toBe('discord:300');
    expect(names(one)).not.toContain('send.agent_login');
  });

  test('a client home nobody was named in keeps pause, stop and resume, and lists the rest', () => {
    const old = { operator_profile: 'non-technical', channels: { discord: { default_chat_id: '100' } }, chat_commands: { deploy: { script: 'deploy.ts' }, stop: { enabled: false } } };
    const now = upgraded(old);
    expect(allowed(now, at('discord:100', 'C1'), `${OPERATOR} command:deploy`)).toEqual(['agent:pause', 'agent:resume']);
    expect(allowed(now, at('discord:400', 'C1'), OPERATOR)).toEqual([]);
    expect(names(old)).toEqual(['channels.discord.operators', 'chat_commands.deploy', 'chat_commands.permission-mode', 'send.agent_login', 'send.operator_question']);
    // The first person on a client's list ran the agent only by being first.
    const first = { operator_profile: 'non-technical', channels: { discord: { allowed_users: ['C1'], default_chat_id: '100' } } };
    expect(upgraded(first).channels.discord.operators).toBeUndefined();
    expect(report(first).not_carried[0]).toEqual({ setting: 'channels.discord.operators', value: 'C1' });
  });

  test('on a members-only channel the listed operators run the agent now, and nobody else gains anything', () => {
    const now = upgraded(MEMBERS);
    expect(now.routes).toEqual({ home: { to: 'telegram:7' } });
    expect(now.channels.connector).toEqual({ allowed_users: ['FIRST', 'OP'] });
    expect(names(MEMBERS)).not.toContain('channels.connector.members_only');
    const listed = { channels: { ...MEMBERS.channels, connector: { ...MEMBERS.channels.connector, operators: ['OP'] } } };
    for (const [config, op] of [[now, []], [upgraded(listed), OPERATOR.split(' ')]] as const) {
      expect(allowed(config, at('connector:x', 'OP'), OPERATOR)).toEqual([...op]);
      expect(allowed(config, at('connector:x', 'FIRST'), `chat:status work:ask ${OPERATOR}`)).toEqual(['chat:status', 'work:ask']);
    }
    expect(report(listed).not_carried).toContainEqual({ setting: 'channels.connector.members_only', value: true });
  });
});

describe('what each old setting becomes', () => {
  test('a home chat that could search everything still can, and a client\'s home chat still cannot', () => {
    const group = { channels: { discord: { operators: ['U1'], default_chat_id: '100' } } };
    expect(upgraded(group).chat_grants).toEqual({ 'discord:100': { 'search:everything': ['members'] } });
    expect(can(upgraded(group), at('discord:100', 'ANYONE'), 'search:everything')).toBe(true);
    const now = upgraded(CLIENT);
    expect([can(now, at('discord:100', 'C1'), 'search:everything'), can(now, at('discord:300', 'LAB'), 'search:everything')]).toEqual([false, true]);
    expect(report(CLIENT)['search:everything']).toEqual(['discord:300']);
  });

  test('command lists become grants, and a chat\'s own rule stays in that chat', () => {
    const old = { channels: { discord: { operators: ['U1'], default_chat_id: '100' } }, chat_commands: {
      clear: { allow: ['operators', 'user:discord:U2'] }, model: { allow: [] }, deploy: { script: 'd.ts', allow: ['operators', 'chat:discord:400'] }, status: { allow: ['nonsense'] } } };
    const now = upgraded(old);
    expect(now.grants).toEqual({ 'session:clear': ['operators', 'discord:U2'], 'session:model': [], 'command:deploy': ['operators'], 'chat:status': [] });
    expect(now.chat_grants['discord:400']).toEqual({ 'command:deploy': ['members'] });
    expect(now.chat_commands).toEqual({ clear: {}, model: {}, deploy: { script: 'd.ts' }, status: {}, $access: 1 });
    expect(report(old).not_carried).toContainEqual({ setting: 'chat_commands.status.allow', value: 'nonsense' });
    // A command whose own name cannot be used no longer runs, so the lab hears it, with or without a list.
    expect(report({ ...old, chat_commands: { 'two words': { script: 'd.ts' } } }).not_carried).toContainEqual({ setting: 'chat_commands.two words.allow' });
    // A command opened to one Discord channel also works in its public threads, never in a private one.
    const thread = (status: 'public' | 'private') => at('discord:200', 'U9', { status, key: 'discord:400' });
    expect([can(now, thread('public'), 'command:deploy'), can(now, thread('private'), 'command:deploy')]).toEqual([true, false]);
  });

  test('offers in the home chat stay with the people who decided them', () => {
    const now = upgraded({ channels: { discord: { operators: ['U1'], allowed_users: ['U1', 'U2', 'U3'], default_chat_id: '100', proposal_deciders: ['U2'] } } });
    expect(['U1', 'U2', 'U3'].map(user => can(now, at('discord:100', user), 'answer:proposals'))).toEqual([true, true, false]);
  });

  test('a lab chat shared with other chats stays shared, and a chat id no route can hold is listed', () => {
    const number: any = { channels: { discord: { operators: ['U1'], default_chat_id: 100 } } };
    expect([upgraded(number).routes, upgraded(number).chat_grants]).toEqual([undefined, undefined]);
    expect(report(number).not_carried).toContainEqual({ setting: 'channels.discord.default_chat_id', value: 100 });
    const old = { channels: { discord: { operators: ['U1'], default_chat_id: 'a b', maintainer_channel_id: '300', shared_chats: ['300'] } } };
    expect(upgraded(old).routes).toEqual({ lab: { to: 'discord:300' } });
    expect(report(old).not_carried[0]).toEqual({ setting: 'channels.discord.default_chat_id', value: 'a b' });
  });

  test('chats shared with other chats stay shared, a thread of the lab chat included', () => {
    const now = upgraded({ channels: { slack: { operators: ['U1'], maintainer_channel_id: 'C', shared_chats: ['C~123', 'D'] } } });
    expect(now.channels.slack.shared_chats).toEqual(['C~123', 'D']);
    expect(accessProblems(now).errors).toEqual([]);
  });

  test('one home and one lab chat are kept, the primary channel\'s first, and the others are listed', () => {
    const two: any = { channels: { primary: 'telegram', discord: { allowed_users: ['U1'], default_chat_id: '100', maintainer_channel_id: '300' }, telegram: { allowed_users: ['U1'], default_chat_id: 'T1' } } };
    expect(upgraded(two).routes).toEqual({ home: { to: 'telegram:T1' }, lab: { to: 'discord:300' } });
    expect(report(two).not_carried).toContainEqual({ setting: 'channels.discord.default_chat_id', value: '100' });
    // With its channel off, or another one made primary, briefings wait on the host until the lab picks a chat.
    const now = upgraded(two);
    now.channels.primary = 'discord';
    expect(sends(now).briefing).toBe('telegram:T1');
    now.channels.telegram.enabled = false;
    expect(sends(now).briefing).toBe('host');
    // One whose channel is off already is kept for when it is on again. One nobody could write in was never sent to.
    expect(upgraded({ channels: { discord: { enabled: false, default_chat_id: '100' } } }).routes).toEqual({ home: { to: 'discord:100' } });
    const shut: any = { channels: { discord: { allowed_users: [], default_chat_id: '100' } } };
    expect(upgraded(shut).routes).toBeUndefined();
    expect(report(shut).not_carried).toContainEqual({ setting: 'channels.discord.default_chat_id', value: '100' });
  });

  test('a chat or user id is read the way its channel writes it', () => {
    const matrix = { channels: { primary: 'matrix', matrix: { default_chat_id: '!h:example.org', maintainer_channel_id: '!room:example.org', operators: ['@ana:example.org'] }, slack: { maintainer_channel_id: 'C1' } } };
    expect(sends(upgraded(matrix))).toMatchObject({ briefing: 'matrix:!h:example.org', technical: 'matrix:!room:example.org', spend: 'matrix:!room:example.org' });
    const { routes, chat_grants } = upgraded(matrix);
    const now: any = { channels: { primary: 'matrix', matrix: { operators: ['@ana:example.org'] }, slack: {} }, routes, chat_grants, send: { technical: ['lab'] }, chat_commands: { $access: 1 } };
    expect(accessProblems(now)).toEqual({ errors: [], warnings: [] });
    expect(sends(now).technical).toBe('matrix:!room:example.org');
    const far = 'x'.repeat(256); // the old settings had no length limit either
    expect(sends({ ...now, routes: { home: { to: `matrix:${far}` } } }).briefing).toBe(`matrix:${far}`);
    // The old lists never matched an id with a colon in it, and had no length limit.
    const long = 'a'.repeat(129);
    const listed = { channels: { matrix: {} }, chat_commands: { clear: { allow: ['user:matrix:@ana:example.org', `user:matrix:${long}`] } } };
    const run = (user: string) => may(upgraded(listed), accessPolicy(upgraded(listed)), { source: 'matrix', conversation: 'matrix:C', chatId: 'C', parent: { status: 'none' }, user, verified: user, alone: true }, 'session:clear').allowed;
    expect([run('@ana:example.org'), run(long)]).toEqual([false, true]);
  });

});

describe('the two rules', () => {
  test('settings under the new names from before the upgrade give nothing and are listed', () => {
    const planted = { ...CLIENT, groups: { friends: ['discord:STRANGER'] }, grants: { 'agent:pause': ['members'] }, chat_grants: { 'discord:400': { 'grants:manage': ['members'] } },
      routes: { home: { to: 'discord:400' } }, send: { technical: ['home'] }, approval_chat: 'discord:400', dashboard_detail: 'full', skill_actions: { 'x.ts': 'x' } };
    const converted: any = structuredClone(planted);
    convertAccess(converted, () => null);
    expect(converted).toEqual(upgraded(CLIENT));
    expect(names(planted).slice(0, 8)).toEqual(['groups', 'grants', 'chat_grants', 'routes', 'send', 'dashboard_detail', 'skill_actions', 'approval_chat']);
  });

  test('until the upgrade runs, members keep their defaults and everything else is the host\'s', () => {
    for (const mark of [undefined, null, 0, 2, { version: 1 }]) {
      const config = { ...upgraded(CLIENT), chat_commands: { ...(mark === undefined ? {} : { $access: mark }) } };
      expect(allowed(config, at('discord:300', 'LAB'), `chat:status work:ask ${OPERATOR}`)).toEqual(['chat:status', 'work:ask']);
      expect(may(config, accessPolicy(config), 'host', 'grants:manage').allowed).toBe(true);
      expect(new Set(Object.values(sends(config)))).toEqual(new Set(['host']));
    }
    expect(allowed(CLIENT, at('discord:300', 'LAB'), `chat:status ${OPERATOR}`)).toEqual(['chat:status']);
  });

  test('no converted config brings a new validation error', () => {
    for (const old of [ONE_OPERATOR, CLIENT, MEMBERS]) {
      const before = validate(old).errors;
      expect(validate(upgraded(old)).errors.filter(error => !before.includes(error))).toEqual([]);
    }
  });
});

describe('the upgrade step', () => {
  const run = async (dir: string, env: Record<string, string> = {}) => {
    const proc = Bun.spawn([process.execPath, SCRIPT, path.join(dir, '.hermit/config.json'), 'migrate', 'lab-access'], { cwd: dir, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
    const [out, code] = [await new Response(proc.stdout).text(), await proc.exited];
    return { out: out.trim(), code };
  };
  const project = (config: any) => {
    const dir = freshDir();
    fs.mkdirSync(path.join(dir, '.hermit'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hermit/config.json'), JSON.stringify(config));
    return { dir, read: (name: string) => fs.readFileSync(path.join(dir, '.hermit', name), 'utf8') };
  };

  test('keeps the old config, writes the list, and changes nothing the second time', async () => {
    const { dir, read } = project(CLIENT);
    expect((await run(dir)).code).toBe(0);
    expect(JSON.parse(read(BACKUP_FILE))).toEqual(CLIENT);
    expect(fs.statSync(path.join(dir, '.hermit', BACKUP_FILE)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(read(REPORT_FILE))).toEqual(report(CLIENT));
    const after = [read('config.json'), read(BACKUP_FILE), read(REPORT_FILE)];
    expect(JSON.parse(after[0])).toEqual(upgraded(CLIENT));
    expect((await run(dir)).code).toBe(0);
    expect([read('config.json'), read(BACKUP_FILE), read(REPORT_FILE)]).toEqual(after);
  });

  test('asks Discord whose private chat the home chat is', async () => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ id: '100', type: 1, recipients: [{ id: 'U1' }] }) });
    try {
      const { dir, read } = project({ channels: { discord: { allowed_users: ['U1'], default_chat_id: '100', state_dir: '.claude.local/channels/discord' } } });
      fs.mkdirSync(path.join(dir, '.claude.local/channels/discord'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude.local/channels/discord/.env'), 'DISCORD_BOT_TOKEN=fake\n');
      await run(dir, { HERMIT_DISCORD_API_URL: `http://127.0.0.1:${server.port}` });
      expect(JSON.parse(read('config.json')).send.operator_question).toEqual(['home']);
    } finally { server.stop(true); }
  });

  test('a config whose command settings are still a list is left alone', async () => {
    const { dir, read } = project({ ...CLIENT, chat_commands: [] });
    expect(JSON.parse((await run(dir)).out).error).toContain('chat_commands_not_migrated');
    expect(JSON.parse(read('config.json')).operator_profile).toBe('non-technical');
  });
});
