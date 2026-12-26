import { expect, test } from 'bun:test';
import { EN, type MessageKey } from '../scripts/lib/messages';
import { freshAccessRecord, type Sender } from '../scripts/lib/access';
import { chatCommandAccess, chatCommandRefusal, enabledAddedCommands, withoutStaleCommandRules } from '../scripts/lib/chat-commands';
import { RESERVED_BANG_NAMES } from '../scripts/lib/harness-command';

const config = { channels: { example: { allowed_users: ['owner', 'guest'] } } };
const from = (user: string, chat = 'room', thread: string | null = 'thread'): Sender => ({
  source: 'example', conversation: `example:${chat}${thread ? `~${thread}` : ''}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true,
});
const member = from('guest');
const operator = from('owner');
const access = (settings: any, name: string, sender: Sender, local = false) => chatCommandAccess(settings, name, sender, local).access;
/** A converted config: the lab's own keys decide. */
const lab = (keys: any = {}, commands: any = {}) => ({
  channels: { example: { allowed_users: ['owner', 'guest'], operators: ['owner'] } }, ...keys, chat_commands: { ...commands, $access: freshAccessRecord() },
});

const OPERATORS = ['pause', 'stop', 'resume', 'snooze', 'cancel', 'release', 'model', 'effort', 'advisor', 'compact', 'clear', 'doctor', 'checkup', 'mcp', 'context', 'reload-plugins'];
const MEMBERS = ['status', 'scheduled', 'help', 'mute', 'unmute', 'restart'];

test('every built-in keeps its default audience, and switching the permission mode is nobody\'s until granted', () => {
  expect(new Set([...OPERATORS, ...MEMBERS, 'permission-mode'])).toEqual(RESERVED_BANG_NAMES);
  for (const settings of [config, { ...config, chat_commands: {} }, lab()]) {
    for (const name of OPERATORS) {
      expect(access(settings, name, operator)).toBe('run');
      expect(access(settings, name, member)).toBe('not_allowed');
    }
    for (const name of MEMBERS) expect(access(settings, name, member)).toBe('run');
    expect(access(settings, 'permission-mode', operator)).toBe('not_allowed');
  }
});

test('before the conversion each allow item still matches by role, chat or identity', () => {
  for (const [item, decision] of [
    ['operators', 'not_allowed'], ['members', 'run'], ['chat:example:room', 'run'],
    ['chat:example:room~other', 'not_allowed'], ['user:example:guest', 'run'],
    ['user:other:guest', 'not_allowed'],
  ] as const) {
    const settings = { ...config, chat_commands: { clear: { allow: [item] } } };
    expect(access(settings, 'clear', member)).toBe(decision);
    expect(access(settings, 'clear', operator)).toBe(item === 'operators' || item === 'members' || item === 'chat:example:room' ? 'run' : 'not_allowed');
    expect(access(settings, 'clear', from('stranger'))).toBe('not_admitted');
  }
});

test('a client\'s home keeps pause, stop and resume but no other control', () => {
  const settings = { operator_profile: 'non-technical', channels: { example: { default_chat_id: 'room' } }, chat_commands: {} };
  for (const name of ['pause', 'stop', 'resume']) expect(access(settings, name, member)).toBe('run');
  for (const name of ['clear', 'model', 'cancel']) expect(access(settings, name, member)).toBe('not_allowed');
});

test('the lab\'s grants decide each command alone, and a chat rule replaces them there', () => {
  const settings = lab({
    groups: { support: ['example:guest'] }, grants: { pause: ['support'], 'command:refund': ['support'], 'permission-mode': ['operators'] },
    chat_grants: { 'example:room': { pause: [] } },
  }, { refund: {} });
  expect(access(settings, 'refund', member)).toBe('run');
  expect(chatCommandAccess(settings, 'pause', from('guest', 'other'))).toEqual({ access: 'run', who: [] });
  expect(chatCommandAccess(settings, 'pause', from('owner', 'other'))).toEqual({ access: 'not_allowed', who: ['support'] });
  expect(chatCommandAccess(settings, 'pause', from('guest', 'room', null))).toEqual({ access: 'not_allowed', who: ['host'] });
  expect(access(settings, 'permission-mode', operator)).toBe('run');
  // A display name is never an identity, and an old allow list beside the record opens nothing.
  expect(access(settings, 'pause', { ...from('guest', 'other'), verified: null })).toBe('not_allowed');
  expect(access(lab({}, { clear: { allow: ['members'] } }), 'clear', operator)).toBe('not_allowed');
});

test('a thread\'s own worker takes clear, model and effort from any member unless a rule says otherwise', () => {
  for (const name of ['clear', 'model', 'effort']) {
    expect(access(lab(), name, member, true)).toBe('run');
    expect(access(lab({ grants: { [name]: ['operators'] } }), name, member, true)).toBe('not_allowed');
  }
  expect(access(lab(), 'compact', member, true)).toBe('not_allowed');
});

test('disabled and reserved entries do not appear among enabled added commands', () => {
  const settings = { ...config, chat_commands: {
    model: { enabled: false }, status: { allow: [] }, report: {}, hidden: { enabled: false }, 'reload-plugins': { allow: ['members'] },
  } };
  expect(access(settings, 'model', operator)).toBe('off');
  expect(access(settings, 'model', from('stranger'))).toBe('not_admitted');
  expect(access(settings, 'status', operator)).toBe('not_allowed');
  expect(access(settings, 'reload-plugins', member)).toBe('run');
  expect(access({ ...config, chat_commands: { 'reload-plugins': { enabled: false } } }, 'reload-plugins', operator)).toBe('off');
  expect(enabledAddedCommands(settings)).toEqual([['report', {}]]);
});

test('a refusal names groups or the host, never a person', () => {
  const line = (list: string[]) => chatCommandRefusal('pause', chatCommandAccess(lab({ groups: { support: [] }, grants: { pause: list } }), 'pause', member));
  expect(line(['operators', 'support'])).toContain('it is open only to operators, support');
  expect(line([])).toContain('only the owner can do it, on the host');
  expect(line(['example:owner'])).toContain('it is open only to people the lab named');
  expect(line(['example:owner', 'support'])).not.toContain('example:owner');
});

test('a removed command takes its rules with it, and one made again starts with none', () => {
  const rules = { grants: { 'command:refund': ['members'], refund: ['x'], pause: [] }, chat_grants: { 'example:room': { 'command:refund': ['members'], pause: ['members'] } } };
  const before = lab(rules, { refund: {}, other: {} });
  const after = withoutStaleCommandRules(before, { ...before, chat_commands: { other: {}, $access: freshAccessRecord() } });
  expect(after.grants).toEqual({ refund: ['x'], pause: [] });
  expect(after.chat_grants).toEqual({ 'example:room': { pause: ['members'] } });
  // A rule left behind by a hand edit does not open the new command; one written with it does.
  const stale = lab(rules, {});
  expect(withoutStaleCommandRules(stale, lab(rules, { refund: {} })).grants).toEqual({ refund: ['x'], pause: [] });
  expect(withoutStaleCommandRules(stale, lab({ grants: { 'command:refund': ['operators'] } }, { refund: {} })).grants).toEqual({ 'command:refund': ['operators'] });
  expect(withoutStaleCommandRules(before, { ...before, timezone: 'UTC' })).toEqual({ ...before, timezone: 'UTC' });
});

test('every built-in has a localized command description', () => {
  for (const name of RESERVED_BANG_NAMES) expect(EN[`command_desc_${name}` as MessageKey]).toBeTruthy();
});
