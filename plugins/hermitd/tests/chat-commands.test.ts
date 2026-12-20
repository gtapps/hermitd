import { expect, test } from 'bun:test';
import { EN, type MessageKey } from '../scripts/lib/messages';
import { chatCommandAccess, enabledAddedCommands } from '../scripts/lib/chat-commands';
import { RESERVED_BANG_NAMES } from '../scripts/lib/harness-command';

const config = { channels: { example: { allowed_users: ['owner', 'guest'] } } };
const member = { source: 'plugin:sample:example', sourceKey: 'example', userId: 'guest', conversationKey: 'example:room~thread' };
const operator = { ...member, userId: 'owner' };

test('all built-ins keep their default audience with an absent or empty map', () => {
  const operators = ['pause', 'stop', 'resume', 'snooze', 'cancel', 'release', 'model', 'effort', 'advisor', 'permission-mode', 'compact', 'clear', 'doctor', 'checkup', 'mcp', 'context', 'reload-plugins'];
  const members = ['status', 'scheduled', 'help', 'mute', 'unmute', 'restart'];
  expect(new Set([...operators, ...members])).toEqual(RESERVED_BANG_NAMES);
  for (const name of ['recap', 'usage']) expect(RESERVED_BANG_NAMES.has(name)).toBe(false);
  for (const settings of [config, { ...config, chat_commands: {} }]) {
    for (const name of [...operators, 'added']) {
      expect(chatCommandAccess(settings, name, operator)).toBe('run');
      expect(chatCommandAccess(settings, name, member)).toBe('not_allowed');
    }
    for (const name of members) expect(chatCommandAccess(settings, name, member)).toBe('run');
  }
});

test('allow items match admitted senders by role, chat or identity', () => {
  for (const [item, decision] of [
    ['operators', 'not_allowed'], ['members', 'run'], ['chat:example:room', 'run'],
    ['chat:example:room~other', 'not_allowed'], ['user:example:guest', 'run'],
    ['user:other:guest', 'not_allowed'],
  ] as const) {
    const settings = { ...config, chat_commands: { clear: { allow: [item] } } };
    expect(chatCommandAccess(settings, 'clear', member)).toBe(decision);
    expect(chatCommandAccess(settings, 'clear', operator)).toBe(item === 'operators' || item === 'members' || item === 'chat:example:room' ? 'run' : 'not_allowed');
    expect(chatCommandAccess(settings, 'clear', { ...member, userId: 'stranger' })).toBe('not_admitted');
  }
});

test('an added command left under a built-in name neither runs nor widens it', () => {
  for (const leftover of [{ script: 'bin/mcp', allow: ['members'] }, { session: 'helper', allow: ['members'] }]) {
    const settings = { ...config, chat_commands: { mcp: leftover, context: leftover } };
    for (const name of ['mcp', 'context']) {
      expect(chatCommandAccess(settings, name, member)).toBe('not_allowed');
      expect(chatCommandAccess(settings, name, operator)).toBe('run');
    }
  }
  expect(chatCommandAccess({ ...config, chat_commands: { mcp: { allow: ['members'] } } }, 'mcp', member)).toBe('run');
});

test('a pinned home controller retains access', () => {
  const settings = { operator_profile: 'non-technical', channels: { example: { default_chat_id: 'room' } }, chat_commands: {} };
  expect(chatCommandAccess(settings, 'pause', member)).toBe('run');
});

test('disabled and reserved entries do not appear among enabled added commands', () => {
  const settings = { ...config, chat_commands: {
    model: { enabled: false }, status: { allow: [] }, report: {}, hidden: { enabled: false }, 'reload-plugins': { allow: ['members'] },
  } };
  expect(chatCommandAccess(settings, 'model', operator)).toBe('off');
  expect(chatCommandAccess(settings, 'model', { ...member, userId: 'stranger' })).toBe('not_admitted');
  expect(chatCommandAccess(settings, 'status', operator)).toBe('not_allowed');
  expect(chatCommandAccess(settings, 'reload-plugins', member)).toBe('run');
  expect(chatCommandAccess({ ...config, chat_commands: { 'reload-plugins': { enabled: false } } }, 'reload-plugins', operator)).toBe('off');
  expect(enabledAddedCommands(settings)).toEqual([['report', {}]]);
});

test('every built-in has a localized command description', () => {
  for (const name of RESERVED_BANG_NAMES) expect(EN[`command_desc_${name}` as MessageKey]).toBeTruthy();
});
