// Moving an agent from the old access settings to the lab's own (`lib/access-migrate.ts`): what each typical setup
// keeps, what it loses and lists, and the two rules no setup may break.
//
// Usage: bun run test hermitd -- access-upgrade.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, accessProblems, followPrimary, heldRoutes, may, routesFor, routeTarget, type ParentChat, type Sender } from '../scripts/lib/access';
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

const OPERATOR = 'pause stop resume clear model decide grants_manage see_costs technical_detail';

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
    expect(report(ONE_OPERATOR, '7')).toEqual({ recall_all: ['telegram:7'], not_carried: [{ setting: 'chat_commands.permission-mode' }, { setting: 'send.agent_login' }] });
    // A home the channel cannot prove to be the operator's own may have other readers.
    expect(sends(upgraded(ONE_OPERATOR)).operator_question).toBe('host');
    expect(sends(upgraded(ONE_OPERATOR, '8')).operator_question).toBe('host');
  });

  test('a client home with a lab chat: briefings at home, everything technical in the lab chat', () => {
    const now = upgraded(CLIENT);
    expect(sends(now)).toEqual({ briefing: 'discord:100', technical: 'discord:300', spend: 'discord:300', operator_question: 'discord:300', maintenance: 'discord:100', agent_login: 'host' });
    expect(now.routes).toEqual({ home: { to: 'discord:100' }, lab: { to: 'discord:300', private: true } });
    expect(now.approval_chat).toBe('discord:300');
    expect(allowed(now, at('discord:300', 'LAB'), OPERATOR)).toEqual(OPERATOR.split(' ').filter(action => action !== 'see_costs'));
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
    expect(allowed(now, at('discord:100', 'C1'), `${OPERATOR} command:deploy`)).toEqual(['pause', 'resume']);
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
      expect(allowed(config, at('connector:x', 'FIRST'), `status work ${OPERATOR}`)).toEqual(['status', 'work']);
    }
    expect(report(listed).not_carried).toContainEqual({ setting: 'channels.connector.members_only', value: true });
  });
});

describe('what each old setting becomes', () => {
  test('a home chat that could search everything still can, and a client\'s home chat still cannot', () => {
    const group = { channels: { discord: { operators: ['U1'], default_chat_id: '100' } } };
    expect(upgraded(group).chat_grants).toEqual({ 'discord:100': { recall_all: ['members'] } });
    expect(can(upgraded(group), at('discord:100', 'ANYONE'), 'recall_all')).toBe(true);
    const now = upgraded(CLIENT);
    expect([can(now, at('discord:100', 'C1'), 'recall_all'), can(now, at('discord:300', 'LAB'), 'recall_all')]).toEqual([false, true]);
    expect(report(CLIENT).recall_all).toEqual(['discord:300']);
  });

  test('command lists become grants, and a chat\'s own rule stays in that chat', () => {
    const old = { channels: { discord: { operators: ['U1'], default_chat_id: '100' } }, chat_commands: {
      clear: { allow: ['operators', 'user:discord:U2'] }, model: { allow: [] }, deploy: { script: 'd.ts', allow: ['operators', 'chat:discord:400'] }, status: { allow: ['nonsense'] } } };
    const now = upgraded(old);
    expect(now.grants).toEqual({ clear: ['operators', 'discord:U2'], model: [], 'command:deploy': ['operators'], status: [] });
    expect(now.chat_grants['discord:400']).toEqual({ 'command:deploy': ['members'] });
    expect(now.chat_commands).toEqual({ clear: {}, model: {}, deploy: { script: 'd.ts' }, status: {}, $access: 1 });
    expect(report(old).not_carried).toContainEqual({ setting: 'chat_commands.status.allow', value: 'nonsense' });
    // A command opened to one Discord channel also works in its public threads, never in a private one.
    const thread = (status: 'public' | 'private') => at('discord:200', 'U9', { status, key: 'discord:400' });
    expect([can(now, thread('public'), 'command:deploy'), can(now, thread('private'), 'command:deploy')]).toEqual([true, false]);
  });

  test('offers in the home chat stay with the people who decided them', () => {
    const now = upgraded({ channels: { discord: { operators: ['U1'], allowed_users: ['U1', 'U2', 'U3'], default_chat_id: '100', proposal_deciders: ['U2'] } } });
    expect(['U1', 'U2', 'U3'].map(user => can(now, at('discord:100', user), 'offer_chat'))).toEqual([true, true, false]);
  });

  test('a lab chat shared with other chats stays shared, and a chat id no route can hold is listed', () => {
    const old = { channels: { discord: { operators: ['U1'], default_chat_id: 'a b', maintainer_channel_id: '300', shared_chats: ['300'] } } };
    expect(upgraded(old).routes).toEqual({ lab: { to: 'discord:300' } });
    expect(report(old).not_carried[0]).toEqual({ setting: 'channels.discord.default_chat_id', value: 'a b' });
  });

  test('a thread shared out of a private lab chat is no longer shared, and the converted config is valid', () => {
    const old = { channels: { slack: { operators: ['U1'], maintainer_channel_id: 'C', shared_chats: ['C~123', 'D'] } } };
    const now = upgraded(old);
    expect(now.channels.slack.shared_chats).toEqual(['D']);
    expect(now.routes.lab).toEqual({ to: 'slack:C', private: true });
    expect(accessProblems(now).errors).toEqual([]);
    expect(report(old).not_carried[0]).toEqual({ setting: 'channels.slack.shared_chats', value: 'C~123' });
  });

  test('other pins wait under their own names and take over only when the chosen channel is off', () => {
    const two: any = { channels: { primary: 'telegram', discord: { allowed_users: ['U1'], default_chat_id: '100', maintainer_channel_id: '300' }, telegram: { allowed_users: ['U1'], default_chat_id: 'T1' } } };
    expect(upgraded(two).routes).toEqual({ home: { to: 'telegram:T1' }, home_discord: { to: 'discord:100' }, lab: { to: 'discord:300', private: true } });
    const off = upgraded(two);
    off.channels.telegram.enabled = false;
    expect(sends(off).briefing).toBe('discord:100');
    delete off.routes.home_discord;
    expect(sends(off).briefing).toBe('host');
  });

  test('channels whose names differ only by case keep their own pins', () => {
    const channels: any = { slack: { default_chat_id: 'A' }, Team: { default_chat_id: 'B' }, team: { default_chat_id: 'C' } };
    const { routes } = upgraded({ channels });
    expect(Object.values<any>(routes).map(route => route.to)).toEqual(['slack:A', 'Team:B', 'team:C']);
    expect(routes.home_team).toEqual({ to: 'team:C' });
    const now = { channels: { ...channels, slack: { ...channels.slack, enabled: false } }, routes, chat_commands: { $access: 1 } };
    expect(sends(now).briefing).toBe('Team:B');
    expect(sends({ ...now, channels: { ...now.channels, Team: { enabled: false } } }).briefing).toBe('team:C');
  });

  test('a chat or user id is read the way its channel writes it', () => {
    const matrix = { channels: { primary: 'matrix', matrix: { default_chat_id: '!h:example.org', maintainer_channel_id: '!room:example.org', operators: ['@ana:example.org'] }, slack: { maintainer_channel_id: 'C1' } } };
    expect(sends(upgraded(matrix))).toMatchObject({ briefing: 'matrix:!h:example.org', technical: 'matrix:!room:example.org', spend: 'matrix:!room:example.org' });
    const { routes, chat_grants } = upgraded(matrix);
    const now: any = { channels: { primary: 'matrix', matrix: { operators: ['@ana:example.org'] }, slack: {} }, routes, chat_grants, send: { technical: ['lab'] }, approval_chat: 'matrix:!room:example.org', chat_commands: { $access: 1 } };
    expect(accessProblems(now)).toEqual({ errors: [], warnings: [] });
    expect(sends(now).technical).toBe('matrix:!room:example.org');
    expect(accessPolicy(now).approval_chat).toBe('matrix:!room:example.org');
    const far = 'x'.repeat(256); // the old settings had no length limit either
    expect(sends({ ...now, routes: { home: { to: `matrix:${far}` } } }).briefing).toBe(`matrix:${far}`);
    // The old lists never matched an id with a colon in it, and had no length limit.
    const long = 'a'.repeat(129);
    const listed = { channels: { matrix: {} }, chat_commands: { clear: { allow: ['user:matrix:@ana:example.org', `user:matrix:${long}`] } } };
    const run = (user: string) => may(upgraded(listed), accessPolicy(upgraded(listed)), { source: 'matrix', conversation: 'matrix:C', chatId: 'C', parent: { status: 'none' }, user, verified: user, alone: true }, 'clear').allowed;
    expect([run('@ana:example.org'), run(long)]).toEqual([false, true]);
  });

  test('a channel named like another channel\'s hashed pin keeps its own', () => {
    const channels: any = { primary: 'slack', slack: { default_chat_id: 'A' }, Team: { default_chat_id: 'B' }, 'team-5985039f106d': { default_chat_id: 'C' } };
    expect(Object.values<any>(upgraded({ channels }).routes).map(route => route.to)).toEqual(['slack:A', 'Team:B', 'team-5985039f106d:C']);
  });

  test('picking another primary channel moves home and lab to its own chats', () => {
    const channels: any = { primary: 'slack', slack: { default_chat_id: 'A' }, telegram: { default_chat_id: 'T' } };
    const before: any = { channels, routes: { home: { to: 'slack:A' }, home_telegram: { to: 'telegram:T' }, lab: { to: 'slack:L', private: true } }, chat_commands: { $access: 1 } };
    const after = { ...before, channels: { ...channels, primary: 'telegram' } };
    expect(followPrimary(before, after).routes).toEqual({ home: { to: 'telegram:T' }, home_telegram: { to: 'telegram:T' }, home_slack: { to: 'slack:A' }, lab: before.routes.lab });
    // Back again: each channel gets its own chat back.
    expect(sends(followPrimary(followPrimary(before, after), { ...followPrimary(before, after), channels })).briefing).toBe('slack:A');
    expect(sends(followPrimary(before, after)).briefing).toBe('telegram:T');
    // A route the lab named for something else is never taken for a pin, and a message sent to a pin by name stays there.
    const other = { ...after, routes: { ...before.routes, lab_telegram_2: { to: 'telegram:X' } } };
    expect(followPrimary({ ...before, routes: other.routes }, other).routes.lab).toEqual(before.routes.lab);
    const named = { ...after, routes: { ...before.routes, home_slack: { to: 'slack:S' } }, send: { spend: ['home_slack'], technical: ['home_telegram'] } };
    // A name the lab already uses is never overwritten: the home chat stays where it was, and the report says so.
    const unrelated = { ...after, routes: { ...before.routes, home_slack: { to: 'telegram:X' } } };
    const mentioned = { ...after, send: { spend: ['home_slack'] } };
    for (const config of [named, unrelated, mentioned]) {
      expect(followPrimary({ ...config, channels }, config)).toBe(config);
      expect(sends(config).briefing).toBe('slack:A');
      expect(heldRoutes(config, accessPolicy(config))).toEqual([{ route: 'home', to: 'slack:A', primary: 'telegram', taken: 'home_slack' }]);
    }
    expect(heldRoutes(followPrimary(before, after), accessPolicy(followPrimary(before, after)))).toEqual([]);
    // A home the same write picks stands, a primary that is off takes nothing over, and no other write moves a route.
    const chosen = { ...after, routes: { ...before.routes, home: { to: 'slack:Z' } } };
    expect(followPrimary(before, chosen)).toBe(chosen);
    const off = { ...after, channels: { ...after.channels, telegram: { default_chat_id: 'T', enabled: false } } };
    expect(followPrimary(before, off)).toBe(off);
    expect(followPrimary(after, { ...after, timezone: 'UTC' }).routes).toEqual(before.routes);
  });
});

describe('the two rules', () => {
  test('settings under the new names from before the upgrade give nothing and are listed', () => {
    const planted = { ...CLIENT, groups: { friends: ['discord:STRANGER'] }, grants: { pause: ['members'] }, chat_grants: { 'discord:400': { grants_manage: ['members'] } },
      routes: { home: { to: 'discord:400' } }, send: { technical: ['home'] }, approval_chat: 'discord:400', dashboard_detail: 'full', skill_actions: { 'x.ts': 'x' } };
    const converted: any = structuredClone(planted);
    convertAccess(converted, () => null);
    expect(converted).toEqual(upgraded(CLIENT));
    expect(names(planted).slice(0, 8)).toEqual(['groups', 'grants', 'chat_grants', 'routes', 'send', 'approval_chat', 'dashboard_detail', 'skill_actions']);
  });

  test('until the upgrade runs, members keep their defaults and everything else is the host\'s', () => {
    for (const mark of [undefined, null, 0, 2, { version: 1 }]) {
      const config = { ...upgraded(CLIENT), chat_commands: { ...(mark === undefined ? {} : { $access: mark }) } };
      expect(allowed(config, at('discord:300', 'LAB'), `status work ${OPERATOR}`)).toEqual(['status', 'work']);
      expect(may(config, accessPolicy(config), 'host', 'grants_manage').allowed).toBe(true);
      expect(new Set(Object.values(sends(config)))).toEqual(new Set(['host']));
      expect(accessPolicy(config).approval_chat).toBeNull();
    }
    expect(allowed(CLIENT, at('discord:300', 'LAB'), `status ${OPERATOR}`)).toEqual(['status']);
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
