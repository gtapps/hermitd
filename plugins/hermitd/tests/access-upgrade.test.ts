// Upgrading an agent to lab-defined access: every row of the oracle was captured from the role code
// before `lib/access.ts` existed, then frozen. The new decision may never allow what the old one
// refused, and what it takes away is written out per case.
//
// Usage: bun run test hermitd -- access-upgrade.test.ts   (from the repo root)

import { describe, expect, test } from 'bun:test';
import oracle from './fixtures/access-upgrade-oracle.json';
import { accessPolicy, accessProblems, followPrimary, freshAccessRecord, heldRoutes, may, routesFor, routeTarget, type ParentChat, type Sender } from '../scripts/lib/access';
import { settleConfig } from '../scripts/lib/config-read';

type Case = { config: any; allowed: { actors: string; actions: string }[]; sends: Record<string, string>; approval_chat: string; approval_locations: string[]; other_chat_seen_by_question_route: boolean };

const pub = (chat: string): ParentChat => ({ status: 'public', key: `discord:${chat}` });
const none: ParentChat = { status: 'none' };
const PLACES: Record<string, [source: string, chatId: string, thread: string | null, parent: ParentChat]> = {
  home: ['discord', '100', null, none], maintainer: ['discord', '300', null, none], other: ['discord', '400', null, none],
  home_thread: ['discord', '200', null, pub('100')], home_private_thread: ['discord', '201', null, { status: 'private', key: 'discord:100' }],
  home_encoded: ['discord', '100', '200', none], maintainer_thread: ['discord', '301', null, pub('300')], slack_same_id: ['slack', '100', null, none],
};

function sender(id: string): Sender {
  const [user, place] = id.split('@');
  const [source, chatId, thread, parent] = PLACES[place];
  const who = user === 'nobody' ? null : user;
  return { source, chatId, conversation: `${source}:${chatId}${thread ? `~${thread}` : ''}`, parent, user: who, verified: who, alone: true };
}

/** Every action the old code decided for these fixtures. */
const ACTIONS = [...new Set(Object.values(oracle).flatMap(row => (row as Case).allowed.flatMap(group => group.actions.split(' '))))];

const OPERATOR = 'pause stop resume snooze release cancel clear compact model effort advisor doctor mcp context reload-plugins permission-mode '
  + 'tool_signin_request see_costs status_detail scheduled_detail decide grants_manage channel_access routine_global agent_rules technical_detail';
/** Rights the old code read from a public thread's parent; the commands never did. */
const FROM_PARENT = 'decide grants_manage channel_access routine_global agent_rules technical_detail';
const without = (list: string, ...drop: string[]) => list.split(' ').filter(action => !drop.includes(action)).join(' ');
const HOME = /^[^@]+@home/;
const AT_HOME = /^[^@]+@home(_encoded)?$/;

/**
 * What each case takes away: actors, then actions. Switching the session's permission mode goes to nobody
 * unless a command rule named someone, and everyone at home no longer searches every chat.
 */
const MODE: [RegExp, string] = [/./, 'permission-mode'];
const HOME_RECALL: [RegExp, string] = [HOME, 'recall_all'];
const COSTS: [RegExp, string] = [/./, 'see_costs'];
const TAKEN: Record<keyof typeof oracle, [RegExp, string][]> = {
  A1_operators: [MODE, HOME_RECALL],
  A1_operators_empty: [MODE, HOME_RECALL],
  A1_operators_open: [MODE, HOME_RECALL],
  A2_technical_first: [MODE, HOME_RECALL],
  A2_empty_allowed: [MODE],
  A3_client_first: [[/^U1@(?!slack)/, OPERATOR], MODE, COSTS],
  A4_technical_home: [[AT_HOME, `${OPERATOR} command:deploy`], [/@home_thread/, FROM_PARENT], MODE, HOME_RECALL],
  A4_maintainer: [[AT_HOME, `${OPERATOR} command:deploy`], [/@maintainer$/, `${OPERATOR} command:deploy`], [/@(home|maintainer)_thread/, FROM_PARENT], MODE, HOME_RECALL],
  A5_client_home: [[AT_HOME, without(OPERATOR, 'pause', 'stop', 'resume')], MODE, COSTS],
  A5_client_home_is_maintainer: [[AT_HOME, `${OPERATOR} command:deploy`], [/@home_thread/, FROM_PARENT], [/@home_private_thread/, 'recall_all'], MODE, COSTS],
  A5_client_home_explicit: [[AT_HOME, without(OPERATOR, 'pause', 'stop', 'resume')], MODE, COSTS],
  A6_allows: [MODE, HOME_RECALL],
  A7_key_and_raw: [[AT_HOME, without(OPERATOR, 'pause', 'stop', 'resume', 'snooze', 'cancel')], MODE, COSTS],
  A8_deciders: [MODE, HOME_RECALL],
  A8_deciders_empty: [MODE, HOME_RECALL],
  A8_deciders_client: [[/^U1@(?!slack)/, `${OPERATOR} offer_chat`], MODE, COSTS],
  A8_deciders_maintainer: [MODE, [/@home_private_thread/, 'recall_all']],
  A9_members_only: [[/^U1@(?!slack)/, 'stop'], MODE],
  A9_members_only_open: [MODE, COSTS],
  A10_technical_home_recall: [MODE, HOME_RECALL],
  A11_permission_mode: [HOME_RECALL],
  Q1_primary_disabled: [[/./, ACTIONS.join(' ')]],
  Q1_primary_second: [MODE, HOME_RECALL],
  Q2_client_alone: [MODE, COSTS],
  Q4_no_home: [MODE],
};

const command = (row: Case, action: string) => row.config.chat_commands?.[action.replace(/^command:/, '')];

describe('who may do what', () => {
  for (const [name, value] of Object.entries(oracle)) {
    test(`${name}: nothing is gained and only the listed rights go`, () => {
      const row = value as unknown as Case;
      const config = settleConfig(row.config);
      const policy = accessPolicy(config);
      expect(policy.state).toBe('legacy');
      const taken = TAKEN[name as keyof typeof oracle];
      const wrong: string[] = [];
      for (const { actors, actions } of row.allowed) for (const id of actors.split(' ')) {
        const old = new Set(actions.split(' '));
        for (const action of ACTIONS) {
          if (action.startsWith('command:') && !command(row, action)) continue;
          // An offer is only ever asked in the home or maintainer chat itself.
          if (action === 'offer_chat' && !row.approval_locations.includes(sender(id).conversation)) continue;
          const now = command(row, action)?.enabled !== false && may(config, policy, sender(id), action).allowed;
          const expected = old.has(action) && !taken.some(([who, list]) => who.test(id) && list.split(' ').includes(action));
          if (now !== expected) wrong.push(`${id} ${action}: was ${old.has(action)}, expected ${expected}, now ${now}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  test('people the old channel did not admit stay out', () => {
    for (const value of Object.values(oracle)) {
      const row = value as unknown as Case;
      const config = settleConfig(row.config);
      const known = new Set(row.allowed.flatMap(group => group.actors.split(' ')));
      for (const user of ['U1', 'U2', 'STRANGER', 'nobody']) for (const place of Object.keys(PLACES)) {
        const id = `${user}@${place}`;
        if (!known.has(id) && row.config.channels[sender(id).source]) expect(may(config, accessPolicy(config), sender(id), 'help').reason).toBe('not_admitted');
      }
    }
  });
});

/** The chats each kind reaches, `host` for none. */
const sends = (raw: any, facts = {}) => {
  const config = settleConfig(raw);
  const policy = accessPolicy(config, facts);
  return Object.fromEntries(['briefing', 'technical', 'spend', 'operator_question', 'maintenance'].map(kind =>
    [kind, routesFor(policy, kind).map(name => routeTarget(config, policy, name)?.to ?? 'host').join(' ')]));
};

describe('where messages go', () => {
  for (const [name, value] of Object.entries(oracle)) {
    test(`${name}: each kind keeps its chat, except questions with no lab chat`, () => {
      const row = value as unknown as Case;
      const policy = accessPolicy(settleConfig(row.config));
      const lab = row.approval_chat !== 'host';
      expect(sends(row.config)).toEqual({ ...row.sends, operator_question: lab ? row.sends.operator_question : 'host' });
      expect(policy.approval_chat ?? 'host').toBe(row.approval_chat);
      expect(policy.record.approval_locations).toEqual(row.approval_locations);
      expect(policy.record.settings_hold !== null).toBe(!row.other_chat_seen_by_question_route);
      expect(policy.dashboard_detail).toBe(row.config.operator_profile === 'non-technical' ? 'summary' : 'full');
    });
  }

  test('questions stay in a home that is a named operator\'s own private chat', () => {
    const { config } = oracle.Q2_client_alone;
    expect(sends(config, { homeDmOwner: 'U1' }).operator_question).toBe('discord:100');
    expect(sends(config, { homeDmOwner: 'U2' }).operator_question).toBe('host');
    // A client's first contact was only the operator by position, which ends here.
    expect(sends(oracle.A3_client_first.config, { homeDmOwner: 'U1' }).operator_question).toBe('host');
    expect(accessPolicy(settleConfig(config)).record.settings_hold).toEqual({ source: 'discord', home: '100', shared: ['discord:400'], channel_wide: false });
  });

  test('other pins wait under their own names and take over only when the chosen channel is off', () => {
    const two = oracle.Q1_primary_second.config as any;
    expect(accessPolicy(settleConfig(two)).routes).toEqual({ home: { to: 'telegram:T1' }, home_discord: { to: 'discord:100' }, lab: { to: 'discord:300', private: true } });
    const off = structuredClone(two);
    off.chat_commands = { $access: freshAccessRecord() };
    off.routes = accessPolicy(settleConfig(two)).routes;
    off.channels.telegram.enabled = false;
    expect(sends(off).briefing).toBe('discord:100');
    delete off.routes.home_discord;
    expect(sends(off).briefing).toBe('host');
  });

  test('channels whose names differ only by case keep their own pins', () => {
    const channels: any = { slack: { default_chat_id: 'A' }, Team: { default_chat_id: 'B' }, team: { default_chat_id: 'C' } };
    const { routes } = accessPolicy(settleConfig({ channels }));
    expect(Object.values(routes).map(route => route.to)).toEqual(['slack:A', 'Team:B', 'team:C']);
    expect(routes.home_team).toEqual({ to: 'team:C' });
    const now = { channels: { ...channels, slack: { ...channels.slack, enabled: false } }, routes, chat_commands: { $access: freshAccessRecord() } };
    expect(sends(now).briefing).toBe('Team:B');
    expect(sends({ ...now, channels: { ...now.channels, Team: { enabled: false } } }).briefing).toBe('team:C');
  });

  test('a chat or user id is read the way its channel writes it', () => {
    const matrix = { channels: { primary: 'matrix', matrix: { default_chat_id: '!h:example.org', maintainer_channel_id: '!room:example.org', operators: ['@ana:example.org'] }, slack: { maintainer_channel_id: 'C1' } } };
    expect(sends(matrix)).toMatchObject({ briefing: 'matrix:!h:example.org', technical: 'matrix:!room:example.org', spend: 'matrix:!room:example.org' });
    const { routes, chat_grants } = accessPolicy(matrix);
    const now: any = { channels: { primary: 'matrix', matrix: { operators: ['@ana:example.org'] }, slack: {} }, routes, chat_grants, send: { technical: ['lab'] }, approval_chat: 'matrix:!room:example.org', chat_commands: { $access: freshAccessRecord() } };
    expect(accessProblems(now)).toEqual({ errors: [], warnings: [] });
    expect(sends(now).technical).toBe('matrix:!room:example.org');
    expect(accessPolicy(now).approval_chat).toBe('matrix:!room:example.org');
    const far = 'x'.repeat(256); // the old settings had no length limit either
    expect(sends({ ...now, routes: { home: { to: `matrix:${far}` } } }).briefing).toBe(`matrix:${far}`);
    // The old lists never matched an id with a colon in it, and had no length limit.
    const long = 'a'.repeat(129);
    const listed = { channels: { matrix: {} }, chat_commands: { clear: { allow: ['user:matrix:@ana:example.org', `user:matrix:${long}`] } } };
    const run = (user: string) => may(listed, accessPolicy(listed), { source: 'matrix', conversation: 'matrix:C', chatId: 'C', parent: { status: 'none' }, user, verified: user, alone: true }, 'clear').allowed;
    expect([run('@ana:example.org'), run(long)]).toEqual([false, true]);
  });

  test('a channel named like another channel\'s hashed pin keeps its own', () => {
    const channels: any = { primary: 'slack', slack: { default_chat_id: 'A' }, Team: { default_chat_id: 'B' }, 'team-5985039f106d': { default_chat_id: 'C' } };
    expect(Object.values(accessPolicy({ channels }).routes).map(route => route.to)).toEqual(['slack:A', 'Team:B', 'team-5985039f106d:C']);
  });

  test('picking another primary channel moves home and lab to its own chats', () => {
    const channels: any = { primary: 'slack', slack: { default_chat_id: 'A' }, telegram: { default_chat_id: 'T' } };
    const before: any = { channels, routes: { home: { to: 'slack:A' }, home_telegram: { to: 'telegram:T' }, lab: { to: 'slack:L', private: true } }, chat_commands: { $access: freshAccessRecord() } };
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

describe('a config the host has not converted', () => {
  const planted = {
    ...oracle.A1_operators.config, _hermit_versions: { hermitd: '99.0.0' },
    groups: { friends: ['discord:STRANGER'] }, grants: { pause: ['friends', 'members'], recall_all: ['members'] }, chat_grants: { 'discord:400': { grants_manage: ['members'] } },
    routes: { home: { to: 'discord:400' } }, send: { technical: ['home'] }, approval_chat: 'discord:400', dashboard_detail: 'full', skill_actions: { 'x.ts': 'x' },
  };

  test('new keys written before the conversion do nothing and are listed', () => {
    const before = accessPolicy(settleConfig(oracle.A1_operators.config));
    const after = accessPolicy(settleConfig(planted));
    expect({ ...after, record: { ...after.record, pending_keys: before.record.pending_keys } }).toEqual(before);
    expect(after.record.pending_keys).toEqual(['groups', 'grants', 'chat_grants', 'routes', 'send', 'approval_chat', 'dashboard_detail', 'skill_actions']);
  });

  test('a damaged record leaves members their defaults and everything else to the host', () => {
    const good = freshAccessRecord();
    for (const record of [null, 1, [], {}, { ...good, version: 2 }, { ...good, extra: 1 }, { ...good, pending_keys: ['channels'] },
      { ...good, legacy_matches: [{ chat: 'discord:1', action: 'pause', match: 'any' }] }, { ...good, approval_locations: ['nope'] }, { ...good, settings_hold: {} }]) {
      const config = settleConfig({ ...planted, chat_commands: { $access: record } });
      const policy = accessPolicy(config);
      expect(policy.state).toBe('damaged');
      expect(may(config, policy, sender('U2@home'), 'pause').reason).toBe('locked');
      expect(may(config, policy, sender('U1@home'), 'status').allowed).toBe(true);
      expect(may(config, policy, 'host', 'grants_manage').allowed).toBe(true);
      expect(new Set(Object.values(sends(config)))).toEqual(new Set(['host']));
      expect(policy.approval_chat).toBeNull();
    }
  });

  test('keys still waiting for the owner stay off after the conversion', () => {
    const config = settleConfig({ ...planted, chat_commands: { $access: { ...freshAccessRecord(), pending_keys: ['grants', 'groups', 'chat_grants'] } } });
    const policy = accessPolicy(config);
    expect(may(config, policy, sender('U1@home'), 'pause').allowed).toBe(false);
    expect(may(config, policy, sender('U2@home'), 'pause').allowed).toBe(true);
    expect(sends(config).technical).toBe('discord:400');
  });

  test('an old key written back closes what it closed and opens nothing', () => {
    const base = { ...oracle.A1_operators.config, grants: { pause: ['members'] } };
    const run = (extra: any, action: string, commands: any = {}) => {
      const config = settleConfig({ ...base, ...extra, chat_commands: { ...commands, $access: freshAccessRecord() } });
      return may(config, accessPolicy(config), sender('U2@home'), action);
    };
    expect(run({}, 'stop').allowed).toBe(true);
    expect(run({}, 'stop', { stop: { allow: [] } }).reason).toBe('locked');
    expect(run({}, 'pause', { stop: { allow: ['members'] } }).allowed).toBe(true);
    expect(run({}, 'see_costs').allowed).toBe(true);
    expect(run({ operator_profile: 'non-technical' }, 'see_costs').reason).toBe('locked');
    expect(run({ channels: { discord: { ...base.channels.discord, proposal_deciders: [] } } }, 'offer_chat').reason).toBe('locked');
  });
});
