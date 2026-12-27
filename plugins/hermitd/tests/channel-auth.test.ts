// Unit tests for scripts/lib/channel-auth.ts and its normalizeChannelSource
// dependency (scripts/lib/channel-envelope.ts) — the shared config-lookup gate
// behind pause-keyword.ts, channel-reply-reminder.ts, and
// channel-status-responder.ts. Pure exported helpers, tested in-process (not
// via runScript) per the repo convention (see tests/pause-lib.test.ts).
//
// Usage: bun run test hermitd -- tests/channel-auth.test.ts   (from the repo root)

import { upgraded } from './helpers/access';
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, ACTIONS, accessProblems, commandAction, may, routesFor, routeTarget, type Sender } from '../scripts/lib/access';
import { RESERVED_BANG_NAMES } from '../scripts/lib/harness-command';
import { setupWorkdir } from './helpers/workdir';
import { normalizeChannelSource, parseChannelEnvelope } from '../scripts/lib/channel-envelope';
import {
  isAllowedSender, recallScope, audienceVisible, briefVisibility,
} from '../scripts/lib/channel-auth';

const scopeWorkdir = setupWorkdir();
const scopeDir = path.join(scopeWorkdir.dir, '.hermit');
afterAll(() => scopeWorkdir.cleanup());

describe('normalizeChannelSource', () => {
  test('plugin-qualified source — returns the server name', () => {
    expect(normalizeChannelSource('plugin:discord:discord')).toBe('discord');
    expect(normalizeChannelSource('plugin:voice:voice')).toBe('voice');
  });

  test('bare source — passes through unchanged', () => {
    expect(normalizeChannelSource('discord')).toBe('discord');
  });

  test('non-plugin colon string — passes through unchanged', () => {
    expect(normalizeChannelSource('foo:bar')).toBe('foo:bar');
  });

  test('more than two segments after plugin: — NOT normalized (unrecognized shape)', () => {
    expect(normalizeChannelSource('plugin:a:b:c')).toBe('plugin:a:b:c');
  });

  test('empty string — passes through unchanged', () => {
    expect(normalizeChannelSource('')).toBe('');
  });
});

describe('isAllowedSender with plugin-qualified sources', () => {
  test('qualified source resolves to bare-keyed config allowlist', () => {
    const config = { channels: { discord: { allowed_users: ['U1'] } } };
    expect(isAllowedSender(config, 'plugin:discord:discord', 'U1')).toBe(true);
    expect(isAllowedSender(config, 'plugin:discord:discord', 'STRANGER')).toBe(false);
  });

  test('no allowlist configured, qualified source — accept-all fallback still applies', () => {
    const config = { channels: { discord: {} } };
    expect(isAllowedSender(config, 'plugin:discord:discord', 'ANYONE')).toBe(true);
  });

  test('qualified source, no matching config entry at all — accept-all fallback (absent allowlist)', () => {
    const config = { channels: {} };
    expect(isAllowedSender(config, 'plugin:discord:discord', 'ANYONE')).toBe(true);
  });
});

// Both predicate variants must agree once the reply stage has warmed the cache.
import { isPassiveChat, isPassiveChatSync, isSelfMentioned, isSelfMentionedSync } from '../scripts/lib/channel-auth';

test('passive predicates use listed ids and cached parents, with exact self-mentions', async () => {
  const wd = setupWorkdir();
  const dir = path.join(wd.dir, '.hermit');
  const config = { channels: {
    discord: { passive_chats: ['parent'], bot_user_id: '123' },
    telegram: { passive_chats: ['group'], bot_user_id: '123', bot_username: 'hermitbot' },
  } };
  try {
    expect(isPassiveChatSync(dir, config, 'discord', 'parent')).toBe(true);
    expect(isPassiveChatSync(dir, config, 'discord', 'thread')).toBe(false);
    fs.writeFileSync(path.join(dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: {
      chats: { thread: { parent_id: 'parent', guild_id: 'guild', type: 11, fetched_at: new Date().toISOString() },
        failed: { error: 403, fetched_at: new Date().toISOString() } },
      guilds: { guild: { role_ids: ['456'], fetched_at: new Date().toISOString() } },
    } }));
    for (const predicate of [isPassiveChatSync, isPassiveChat]) {
      expect(await predicate(dir, config, 'discord', 'parent')).toBe(true);
      expect(await predicate(dir, config, 'discord', 'thread')).toBe(true);
      expect(await predicate(dir, config, 'discord', 'failed')).toBe(false);
      expect(await predicate(dir, config, 'telegram', 'thread')).toBe(false);
      expect(await predicate(dir, { channels: { discord: { passive_chats: [] } } }, 'discord', 'thread')).toBe(false);
    }
    for (const predicate of [isSelfMentionedSync, isSelfMentioned]) {
      for (const body of ['hello <@123>', 'hello <@!123>', 'hello <@&456>']) {
        expect(await predicate(dir, config, 'discord', 'thread', body)).toBe(true);
      }
      for (const body of ['number 123 here', '<@1234>', '<@&789>', '@hermitbot']) {
        expect(await predicate(dir, config, 'discord', 'thread', body)).toBe(false);
      }
      for (const body of ['hello @HermitBot!', '@hermitbot', 'id 123.']) {
        expect(await predicate(dir, config, 'telegram', 'group', body)).toBe(true);
      }
      for (const body of ['@hermitbot_extra', '@hermitbotx', 'mail@hermitbot', 'id 1234']) {
        expect(await predicate(dir, config, 'telegram', 'group', body)).toBe(false);
      }
    }
  } finally { wd.cleanup(); }
});


describe('recallScope', () => {
  const own = { source: 'discord', chat_id: 'C1' };
  test('an upgraded lab chat and home chat read everything, a client\'s home chat what any chat may', () => {
    for (const operator_profile of ['technical', 'non-technical']) {
      const config = upgraded({ operator_profile, channels: { discord: { default_chat_id: 'C1', maintainer_channel_id: 'MAINT' } } });
      expect(recallScope(config, 'discord', 'MAINT', scopeDir)).toMatchObject({ all: true });
      const home = recallScope(config, 'discord', 'C1', scopeDir);
      if (operator_profile === 'technical') expect(home).toMatchObject({ all: true });
      else expect(home).toEqual({ own, shared: [] });
    }
    expect(recallScope({ channels: { discord: {} }, routes: { home: { to: 'discord:C1' } }, chat_commands: { $access: 1 } }, 'discord', 'C1', scopeDir)).toEqual({ own, shared: [] });
  });
  test('missing config or unknown key stays own-only despite shared chats elsewhere', () => {
    for (const config of [null, {}, { channels: { telegram: { shared_chats: ['T1'] } } }]) {
      expect(recallScope(config, 'discord', 'C1', scopeDir)).toEqual({ own, shared: [] });
    }
  });
  test('channel widening and shared pairs across channels', () => {
    const config = { channels: { discord: { isolate_chats: false, shared_chats: ['C2'] }, telegram: { shared_chats: ['T1'] } } };
    expect(recallScope(config, 'discord', 'C1', scopeDir)).toEqual({ own, channel: 'discord', shared: [
      { source: 'discord', chat_id: 'C2' }, { source: 'telegram', chat_id: 'T1' },
    ] });
  });
});

describe('audienceVisible', () => {
  test('an unscoped reader sees every page; a scoped one needs a label that names it', () => {
    for (const audience of [undefined, null, '', 'operator', 'Shared']) expect(audienceVisible(null, audience)).toBe(true);
    expect(audienceVisible(null, 'discord:C2')).toBe(true);
    expect(audienceVisible(undefined, 'discord:C2')).toBe(true);
    const scoped = recallScope({ channels: { discord: {} } }, 'discord', 'C1', scopeDir);
    for (const audience of [undefined, null, '', 'operator', 'Shared', ['shared']]) expect(audienceVisible(scoped, audience)).toBe(false);
    expect(audienceVisible(scoped, 'shared')).toBe(true);
  });

  test("C2's own scope cannot see discord:HOME", () => {
    const scope = recallScope({ channels: { discord: { default_chat_id: 'HOME' } } }, 'discord', 'C2', scopeDir);
    expect(audienceVisible(scope, 'discord:HOME')).toBe(false);
    expect(audienceVisible(scope, 'discord:C2')).toBe(true);
  });

  test('shared_chats grants the pair to another channel and removing it revokes', () => {
    const granted = recallScope(
      { channels: { discord: { shared_chats: ['C2'] }, acme: {} } },
      'acme', 'X', scopeDir,
    );
    expect(audienceVisible(granted, 'discord:C2')).toBe(true);
    const revoked = recallScope(
      { channels: { discord: { shared_chats: [] }, acme: {} } },
      'acme', 'X', scopeDir,
    );
    expect(audienceVisible(revoked, 'discord:C2')).toBe(false);
  });

  test('isolate_chats: false widens same-channel ids, not other channels', () => {
    const scope = recallScope(
      { channels: { discord: { isolate_chats: false } } },
      'discord', 'C1', scopeDir,
    );
    expect(audienceVisible(scope, 'discord:C2')).toBe(true);
    expect(audienceVisible(scope, 'telegram:C2')).toBe(false);
  });

  test('a malformed chat id stays hidden from a channel-wide reader', () => {
    const wide = recallScope({ channels: { slack: { isolate_chats: false } } }, 'slack', 'C1', scopeDir);
    expect(audienceVisible(wide, 'slack:C2')).toBe(true);
    expect(audienceVisible(wide, 'slack:bad chat')).toBe(false);
  });

  test('malformed audience strings are hidden', () => {
    const scope = recallScope({ channels: { discord: {} } }, 'discord', 'C1', scopeDir);
    expect(audienceVisible(scope, 'discord')).toBe(false);
    expect(audienceVisible(scope, ':C2')).toBe(false);
  });

  test('chat id with a colon round-trips through the first-colon split', () => {
    const scope = recallScope({ channels: { discord: {} } }, 'discord', 'C:1', scopeDir);
    expect(audienceVisible(scope, 'discord:C:1')).toBe(true);
  });
});


test('plugin mention markers match only an unambiguous attribute value', async () => {
  for (const [marker, attrs, expected] of [
    ['mentioned', 'mentioned="true"', true],
    ['event=mention', 'event="mention"', true],
    ['event=mention', 'event="message"', false],
    ['event=mention', 'event="mention" event="mention"', false],
    ['mentioned', 'mentioned="false"', false],
    ['mentioned', '', false],
  ] as const) {
    const config = { channels: { custom: { attributes: { mentioned: marker } } } };
    const envelope = parseChannelEnvelope(`<channel source="custom" chat_id="C1" ${attrs}>hello</channel>`)!;
    expect(isSelfMentionedSync('/unused', config, 'custom', 'C1', envelope.body, envelope)).toBe(expected);
    expect(await isSelfMentioned('/unused', config, 'custom', 'C1', envelope.body, envelope)).toBe(expected);
  }
});

for (const type of [10, 11, 12]) test(`thread type ${type} reads its parent's records`, () => {
  const wd = setupWorkdir();
  const dir = path.join(wd.dir, '.hermit');
  fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: {
    THREAD: { type, parent_id: 'PARENT', guild_id: 'guild', fetched_at: new Date().toISOString() },
    PARENT: { type: 0, parent_id: 'CATEGORY', guild_id: 'guild', fetched_at: new Date().toISOString() },
  } } }));
  try {
    const home = recallScope(upgraded({ operator_profile: 'non-technical', channels: { discord: { default_chat_id: 'PARENT' } } }), 'discord', 'THREAD', dir);
    expect(home).not.toHaveProperty('all');
    expect(home).toMatchObject({ own: { source: 'discord', chat_id: 'THREAD' }, shared: [{ source: 'discord', chat_id: 'PARENT' }] });
    expect(recallScope(upgraded({ channels: { discord: { maintainer_channel_id: 'PARENT' } } }), 'discord', 'THREAD', dir).all).toBe(type === 12 ? undefined : true); // a private thread takes no right from its parent
    const config = { channels: { discord: {} } };
    const scope = recallScope(config, 'discord', 'THREAD', dir);
    expect(audienceVisible(scope, 'discord:PARENT')).toBe(true);
    expect(audienceVisible(scope, 'discord:SIBLING')).toBe(false);
    const parentScope = recallScope(config, 'discord', 'PARENT', dir);
    expect(audienceVisible(parentScope, 'discord:THREAD')).toBe(false);
    expect(audienceVisible(parentScope, 'discord:CATEGORY')).toBe(false);
    expect(recallScope(config, 'discord', 'UNCACHED', dir)).toMatchObject({ shared: [] });
    expect(recallScope({ channels: { telegram: {} } }, 'telegram', 'THREAD', dir)).toMatchObject({ shared: [] });
  } finally { wd.cleanup(); }
});


test('brief visibility expands only the selected public children', async () => {
  const wd = setupWorkdir();
  const dir = path.join(wd.dir, '.hermit');
  fs.writeFileSync(path.join(dir, 'state/channel-chats.json'), JSON.stringify({ discord: { chats: {
    PARENT: { type: 0 }, A: { type: 11, parent_id: 'PARENT' },
    B: { type: 10, parent_id: 'PARENT' }, PRIVATE: { type: 12, parent_id: 'PARENT' },
  } } }));
  const records = ['PARENT', 'A', 'B', 'PRIVATE', 'PARENT~topic'].map(id => ({ id, audience: `discord:${id}` }));
  records.push({ id: 'operator', audience: 'operator' });
  const config = { channels: { discord: {} } };
  try {
    const parent = await briefVisibility(dir, config, 'discord:PARENT~topic', records);
    expect(parent.visible.map(row => row.id)).toEqual(['PARENT', 'A', 'B', 'PARENT~topic']);
    const thread = await briefVisibility(dir, config, 'discord:A', records);
    expect(thread.visible.map(row => row.id)).toEqual(['PARENT', 'A']);
    expect((await briefVisibility(dir, config, null, records)).visible).toEqual(records);
    expect((await briefVisibility(dir, config, null, records)).unresolved).toEqual([]);
  } finally { wd.cleanup(); }
});

describe('rowAudience', () => {
  test('string-coerces shared ids and defaults to the channel audience', async () => {
    const { rowAudience } = await import('../scripts/lib/channel-auth');
    const config = { channels: { telegram: { shared_chats: [42, '43'] } } };
    expect(rowAudience(config, 'telegram', '42')).toBe('shared');
    expect(rowAudience(config, 'telegram', 43)).toBe('shared');
    expect(rowAudience(config, 'telegram', 44)).toBe('telegram:44');
    expect(rowAudience({}, 'discord', '1')).toBe('discord:1');
  });
});

describe('may: the lab\'s own access rules', () => {
  const base = {
    channels: { slack: { allowed_users: ['U1', 'U2', 'U3', 'U4'], operators: ['U1'] }, discord: { allowed_users: ['U1', '456'], operators: [] }, line: { operators: [] } },
    groups: { support: ['slack:U2', 'discord:456', 'slack:GONE'], finance: ['slack:U3'] },
    grants: { 'agent:pause': ['operators', 'support'], 'session:model': ['support'], 'security:permission-mode': ['slack:U1'], 'agent:resume': [], 'command:deploy': ['support'] },
    chat_grants: { 'slack:C7': { 'access:admit': ['support'], 'agent:pause': ['slack:U4'], 'grants:manage': ['members'], 'agent:stop': ['members'] } },
    chat_commands: { deploy: {}, admit: {}, $access: 1 },
  };
  const at = (source: string, user: string | null, chat = 'C1', extra: Partial<Sender> = {}): Sender =>
    ({ source, user, verified: user, chatId: chat, conversation: `${source}:${chat}`, parent: { status: 'none' }, alone: true, ...extra });
  const check = (config: any, who: Sender | 'host', action: string, opts = {}) => may(config, accessPolicy(config), who, action, opts);
  const allowed = (config: any, who: Sender | 'host', action: string, opts = {}) => check(config, who, action, opts).allowed;

  test('groups, single people and channel operators each reach only what names them', () => {
    expect(['U1', 'U2', 'U3'].map(id => allowed(base, at('slack', id), 'agent:pause'))).toEqual([true, true, false]);
    expect(allowed(base, at('discord', '456'), 'agent:pause')).toBe(true);
    expect(allowed(base, at('discord', 'U1'), 'agent:pause')).toBe(false);
    expect(allowed(base, at('slack', 'U1'), 'security:permission-mode')).toBe(true);
    expect(allowed(base, at('discord', 'U1'), 'security:permission-mode')).toBe(false);
    expect(allowed(base, at('slack', 'U1'), 'session:model')).toBe(false);
    expect(allowed(base, at('slack', 'GONE'), 'agent:pause')).toBe(false);
  });

  test('an empty list closes an action in chat, and the host still may', () => {
    expect(check(base, at('slack', 'U1'), 'agent:resume')).toEqual({ allowed: false, source: 'agent', rule: 'grants.agent:resume', reason: 'not_granted', who: ['host'] });
    expect(allowed(base, 'host', 'agent:resume')).toBe(true);
  });

  test('a refusal names groups and never people', () => {
    expect(check(base, at('slack', 'U3'), 'agent:pause').who).toEqual(['operators', 'support']);
    expect(check(base, at('slack', 'U3'), 'security:permission-mode').who).toEqual(['named_people']);
  });

  test('a chat\'s list replaces the agent-wide one there, threads included, and nowhere else', () => {
    expect(allowed(base, at('slack', 'U4', 'C7'), 'agent:pause')).toBe(true);
    expect(allowed(base, at('slack', 'U1', 'C7'), 'agent:pause')).toBe(false);
    expect(allowed(base, at('slack', 'U2', 'C7', { conversation: 'slack:C7~9.1' }), 'access:admit')).toBe(true);
    expect(allowed(base, at('slack', 'U2'), 'access:admit')).toBe(false);
    const thread = structuredClone(base) as any;
    thread.chat_grants['slack:C7~9.1'] = { 'access:admit': [] };
    expect(allowed(thread, at('slack', 'U2', 'C7', { conversation: 'slack:C7~9.1' }), 'access:admit')).toBe(false);
    expect(allowed(thread, at('slack', 'U2', 'C7', { conversation: 'slack:C7~9.2' }), 'access:admit')).toBe(true);
  });

  test('a chat rule can give any right there, and take it away', () => {
    expect(allowed(base, at('slack', 'U2', 'C7'), 'grants:manage')).toBe(true);
    expect(allowed(base, at('slack', 'U2'), 'grants:manage')).toBe(false);
    const closed = structuredClone(base) as any;
    closed.chat_grants['slack:C7']['grants:manage'] = [];
    expect(allowed(closed, at('slack', 'U1', 'C7'), 'grants:manage')).toBe(false);
    expect(allowed(closed, at('slack', 'U1'), 'grants:manage')).toBe(true);
  });

  test('a public thread takes its parent\'s rule; a private or unresolved one only what narrows', () => {
    const config = { ...base, chat_grants: { 'discord:100': { 'agent:stop': ['members'], 'chat:status': [] } } };
    const thread = (parent: Sender['parent']) => at('discord', '456', '200', { parent });
    const verdicts = (parent: Sender['parent']) => [allowed(config, thread(parent), 'agent:stop'), allowed(config, thread(parent), 'chat:status')];
    expect(verdicts({ status: 'public', key: 'discord:100' })).toEqual([true, false]);
    expect(verdicts({ status: 'private', key: 'discord:100' })).toEqual([false, false]);
    expect(verdicts({ status: 'unresolved' })).toEqual([false, false]);
    expect(verdicts({ status: 'none' })).toEqual([false, true]);
  });

  test('a display name, a channel that names no operators and a joined turn hold no more than a member', () => {
    expect(allowed(base, at('slack', 'U1', 'C1', { verified: null }), 'agent:pause')).toBe(false);
    expect(allowed(base, at('slack', 'U1', 'C1', { verified: null }), 'chat:status')).toBe(true);
    expect(allowed(base, at('line', 'L1'), 'agent:pause')).toBe(false);
    expect(allowed(base, at('line', 'L1'), 'chat:status')).toBe(true);
    expect(check(base, at('slack', 'U1', 'C1', { alone: false }), 'agent:pause')).toMatchObject({ allowed: false, reason: 'not_alone' });
  });

  test('a list naming an unknown group closes that action alone', () => {
    const broken = { ...base, grants: { ...base.grants, 'agent:pause': ['operators', 'nobody_here'], 'agent:stop': 'members' }, chat_grants: { 'slack:C9': { 'session:model': ['ghosts'] } } };
    expect(check(broken, at('slack', 'U1'), 'agent:pause')).toMatchObject({ reason: 'not_granted', who: ['host'] });
    expect(check(broken, at('slack', 'U1'), 'agent:stop')).toMatchObject({ reason: 'not_granted', who: ['host'] });
    expect(allowed(broken, at('slack', 'U1'), 'session:compact')).toBe(true);
    expect(check(broken, at('slack', 'U2', 'C9'), 'session:model')).toMatchObject({ reason: 'not_granted', who: ['host'] });
    expect(allowed(broken, at('slack', 'U2'), 'session:model')).toBe(true);
  });

  test('a lab command never answers to the core action of the same name', () => {
    expect(commandAction('admit')).toBe('command:admit');
    expect(commandAction('checkup')).toBe('agent:doctor');
    const config = { ...base, grants: { 'command:admit': ['members'] } };
    expect(allowed(config, at('slack', 'U3'), 'command:admit')).toBe(true);
    expect(allowed(config, at('slack', 'U3'), 'access:admit')).toBe(false);
    expect(allowed(base, at('slack', 'U2'), 'command:deploy')).toBe(true);
    expect(check(base, at('slack', 'U1'), 'command:missing').reason).toBe('unknown_action');
    expect(check(base, at('slack', 'U1'), 'made_up').reason).toBe('unknown_action');
    for (const name of RESERVED_BANG_NAMES) expect(ACTIONS.has(commandAction(name))).toBe(true);
  });

  test('a helper\'s own model and restart stay with members until a rule names them', () => {
    expect(allowed(base, at('slack', 'U3'), 'session:effort', { local: true })).toBe(true);
    expect(allowed(base, at('slack', 'U3'), 'session:effort')).toBe(false);
    expect(allowed(base, at('slack', 'U3'), 'session:model', { local: true })).toBe(false);
    expect(allowed(base, at('slack', 'U3'), 'session:compact', { local: true })).toBe(false);
  });

  test('who may ask and where the agent sends are separate settings', () => {
    const grant = { 'detail:costs': ['operators', 'finance'] };
    const route = { routes: { finance: { to: 'slack:C8' } }, send: { spend: ['finance'] } };
    for (const [grants, delivery] of [[{}, {}], [grant, {}], [{}, route], [grant, route]] as const) {
      const config: any = { ...base, chat_grants: {}, grants, ...delivery };
      expect(allowed(config, at('slack', 'U3'), 'detail:costs')).toBe('detail:costs' in grants);
      // Someone who only reads the finance chat still may not ask, and a granted person outside it may.
      expect(allowed(config, at('slack', 'U4', 'C8'), 'detail:costs')).toBe(false);
      expect(allowed(config, at('slack', 'U3', 'C1'), 'detail:costs')).toBe('detail:costs' in grants);
      const policy = accessPolicy(config);
      expect(routesFor(policy, 'spend').map(name => routeTarget(config, policy, name)?.to ?? 'host')).toEqual(['send' in delivery ? 'slack:C8' : 'host']);
    }
  });

  test('a bad route name keeps the whole message on the host', () => {
    const config: any = { ...base, routes: { lab: { to: 'slack:C9' }, line: { to: 'off:X' } }, send: { technical: ['lab', 'typo'], spend: ['line'], briefing: [], bot_news: ['lab'] } };
    const policy = accessPolicy(config);
    const to = (kind: string) => routesFor(policy, kind).map(name => routeTarget(config, policy, name)?.to ?? 'host');
    expect([to('technical'), to('spend'), to('briefing'), to('bot_news'), to('unknown_kind')]).toEqual([['host'], ['host'], ['host'], ['slack:C9'], ['host']]);
  });

  test('two scripts for one action, or a path outside the project, close it to chat', () => {
    const grants = { 'skill:refund': ['members'], 'skill:ok': ['members'], 'skill:out': ['members'] };
    const config: any = { ...base, grants, skill_actions: { 'scripts/a.ts': 'refund', 'scripts/b.ts': 'refund', 'c.ts': 'ok', '../d.ts': 'out' } };
    const actor = { source: 'slack', conversation: 'slack:C5', chatId: 'C5', parent: { status: 'none' as const }, user: 'U1', verified: 'U1', alone: true };
    expect(['skill:refund', 'skill:ok', 'skill:out'].map(action => may(config, accessPolicy(config), actor, action).allowed)).toEqual([false, true, false]);
  });

  test('the validator names each unusable entry', () => {
    const { errors, warnings } = accessProblems({
      channels: { slack: {} }, groups: { host: [], Support: [], ok: ['slack:U1', 'U2'], far: ['matrix:@a:b'] },
      grants: { 'agent:pause': ['nope'], fly: [], 'agent:stop': 'members', 'command:gone': ['members'], 'command:pause': [] }, chat_grants: { C7: {}, 'slack:C7': [] },
      routes: { host: { to: 'slack:C1' }, lab: { to: 'C9' }, x: { to: 'slack:C1', private: 'yes' } }, send: { spend: ['lab', 'gone'], technical: 'lab' },
      skill_actions: { '../x.ts': 'a', 'b.ts': 'refund', 'c.ts': 'refund' }, chat_commands: { $access: {} },
    });
    expect(errors.map(line => line.split(':')[0]).sort()).toEqual(['chat_commands.$access', 'chat_grants.C7', 'chat_grants.slack', 'grants.command', 'grants.fly', 'grants.agent', 'grants.agent',
      'groups.Support', 'groups.host', 'groups.ok', 'routes.host', 'routes.lab', 'routes.x', 'send.spend', 'send.technical', 'skill_actions.../x.ts', 'skill_actions.c.ts'].sort());
    expect(warnings).toEqual(['groups.far: channel "matrix" is not set up', 'grants.command:gone: no such command']);
    expect(accessProblems(base)).toEqual({ errors: [], warnings: [] });
  });

  test('a search of everything given to people instead of a chat is warned about', () => {
    const named = accessProblems({ channels: { slack: {} }, grants: { 'search:everything': ['slack:U1'] } });
    expect(named.errors).toEqual([]);
    expect(named.warnings.map(line => line.split(':')[0])).toEqual(['grants.search']);
    expect(accessProblems({ channels: { slack: {} }, chat_grants: { 'slack:C7': { 'search:everything': ['members'] } } })).toEqual({ errors: [], warnings: [] });
  });
});

describe('verifiedUserId', () => {
  const from = (source: string, attrs: string, config?: any) => parseChannelEnvelope(`<channel source="${source}" chat_id="1" ${attrs}>hi</channel>`, config)?.verifiedUserId;
  test('is the one user_id value, never the display name', () => {
    expect(from('discord', 'user="Ana" user_id="7"')).toBe('7');
    expect(from('discord', 'user="7"')).toBeNull();
    expect(from('discord', 'user="Ana" user_id="7" user_id="8"')).toBeNull();
    expect(from('acme', 'user="Ana" sender="7"', { channels: { acme: { attributes: { user_id: 'sender' } } } })).toBe('7');
  });
  test('the built-in iMessage plugin sends the handle as user; another plugin under that name does not get this', () => {
    expect(from('imessage', 'user="+351900"')).toBe('+351900');
    expect(from('imessage', 'user="+351900"', { channels: { imessage: { marketplace: 'acme' } } })).toBeNull();
  });
});
