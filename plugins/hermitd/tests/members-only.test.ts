// `channels.<key>.members_only: true` makes every sender on that channel a plain
// member: no control, operator, sign-in or unscoped-recall authority, no home
// pin, never the outbound channel. Admission still follows `allowed_users`.
//
// Usage: bun run test hermitd -- tests/members-only.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import { accessPolicy, destinationsFor, may } from '../scripts/lib/access';
import { isAllowedSender, recallScope } from '../scripts/lib/channel-auth';
import { seedHomeChat } from '../scripts/channel-hook';
import { validate } from '../scripts/validate-config';

const HOME = 'c-1';

const HOME_ROUTE = { routes: { home: { to: `connector:${HOME}` } } };

/** Everything a lab could give the channel's people, so only `members_only` can take it away. */
function config(entry: Record<string, unknown>, extra: object = {}): any {
  return {
    grants: { pause: ['operators', 'connector:u1'], decide: ['operators', 'connector:u1'] }, ...extra,
    chat_commands: { $access: 1 }, channels: { connector: { enabled: true, operators: ['u1'], ...entry } },
  };
}
const allowed = (c: any, action: string) => may(c, accessPolicy(c), {
  source: 'connector', conversation: `connector:${HOME}`, chatId: HOME, parent: { status: 'none' }, user: 'u1', verified: 'u1', alone: true,
}, action).allowed;

describe('members_only authority', () => {
  test('its people keep only what every member has by default, whatever a list names', () => {
    for (const action of ['pause', 'decide', 'agent_login']) {
      expect(allowed(config({}), action), action).toBe(true);
      expect(allowed(config({ members_only: true }), action), action).toBe(false);
    }
    expect(allowed(config({ members_only: true }), 'status')).toBe(true);
  });

  test('admission still follows allowed_users', () => {
    const on = config({ members_only: true, allowed_users: ['u1'] });
    expect(isAllowedSender(on, 'connector', 'u1')).toBe(true);
    expect(isAllowedSender(on, 'connector', 'u2')).toBe(false);
    expect(isAllowedSender(config({ members_only: true }), 'connector', 'anyone')).toBe(true);
  });

  test('recall stays scoped even with recall_all', () => {
    const grant = { chat_grants: { [`connector:${HOME}`]: { recall_all: ['members'] } } };
    expect(recallScope(config({}, grant), 'connector', HOME, '/nonexistent')).toHaveProperty('all', true);
    const scope = recallScope(config({ members_only: true }, grant), 'connector', HOME, '/nonexistent');
    expect(scope).not.toHaveProperty('all');
    expect(scope.own).toEqual({ source: 'connector', chat_id: HOME });
  });

  test('a non-boolean value removes nothing', () => {
    expect(allowed(config({ members_only: 'yes' }), 'pause')).toBe(true);
  });
});

describe('members_only routing', () => {
  test('a reply never pins a home', () => {
    const on = config({ members_only: true });
    expect(seedHomeChat(on, 'connector', HOME, true)).toBe(false);
    expect(on).not.toHaveProperty('routes');
  });

  test('never receives the briefing, even as the only route', () => {
    const to = (c: any) => destinationsFor(c, accessPolicy(c), 'briefing');
    expect(JSON.stringify(to(config({}, HOME_ROUTE)))).toContain(HOME);
    expect(JSON.stringify(to(config({ members_only: true }, HOME_ROUTE)))).not.toContain(HOME);
  });
});

describe('members_only validation', () => {
  test('a non-boolean value fails validation; a boolean passes', () => {
    const errors = (value: unknown) => validate({ channels: { connector: { members_only: value } } }).errors
      .filter((e: string) => e.includes('members_only'));
    expect(errors('yes')).toEqual(['channels.connector.members_only: must be a boolean']);
    expect(errors(true)).toEqual([]);
  });
});
