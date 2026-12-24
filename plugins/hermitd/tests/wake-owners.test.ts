// The wake grammar the settings gate reads to judge a fire as its chat (lib/trigger-source.ts),
// and the completion hop it shares with cost-tracker (lib/cc-compat.ts dispatchIndex).
import { describe, test, expect } from 'bun:test';
import { wakeOwners, notificationKind } from '../scripts/lib/trigger-source';
import { dispatchIndex, turnPromptText } from '../scripts/lib/cc-compat';

const plugin = { type: 'user', origin: { kind: 'plugin', name: 'hermitd' } };
const command = (args: string) => `<command-message>hermitd:hermit-routines</command-message>\n<command-name>/hermitd:hermit-routines</command-name>\n<command-args>${args}</command-args>`;

describe('wakeOwners', () => {
  test('reads every fire shape, unclipped', () => {
    const long = `ns:${'x'.repeat(80)}`;
    expect(wakeOwners(`<task-notification>\n<event>ROUTINE_DUE [hermit-routine:a] [hermit-routine:b] [hermit-routine:a]</event>\n</task-notification>`))
      .toEqual({ routines: ['a', 'b'], watches: [] });
    expect(wakeOwners(`[hermit-routine:${long}] Run: x`)).toEqual({ routines: [long], watches: [] });
    expect(wakeOwners(command('run a --retry m --delivery monitor'), plugin)).toEqual({ routines: ['a'], watches: [] });
    expect(wakeOwners(command('lost a@m interrupted'), plugin)).toEqual({ routines: ['a'], watches: [] });
    expect(wakeOwners('<task-notification><event>WATCH_EVENT [hermit-watch:w] (d) up</event></task-notification>')).toEqual({ routines: [], watches: ['w'] });
    expect(wakeOwners('<task-notification><event>WATCH_MONITOR_ERROR: w exited</event></task-notification>')).toEqual({ routines: [], watches: ['w'] });
  });

  test('reads every watch line of a batch and nothing else', () => {
    const watches = (...lines: string[]) => wakeOwners(`<task-notification>\n<event>${lines.join('\n')}</event>\n</task-notification>`)?.watches;
    const up = (id: string) => `WATCH_EVENT [hermit-watch:${id}] (d) up`;
    expect(watches(up('a'), up('b'), up('a'))).toEqual(['a', 'b']);
    expect(watches(up('a'), 'WATCH_MONITOR_ERROR: b exit code 1')).toEqual(['a', 'b']);
    expect(watches('WATCH_MONITOR_ERROR: b exit code 1', up('a'))).toEqual(['b', 'a']);
    // Claude Code ends a batch it cut short with a line of its own.
    expect(watches(up('a'), up('a'), '...(truncated)')).toEqual(['a']);
    expect(watches('hello', up('a'))).toBeUndefined();
  });

  test('ignores what proves no fire', () => {
    expect(wakeOwners('<task-notification><event>HEARTBEAT_EVALUATE</event></task-notification>')).toBeNull();
    expect(wakeOwners(command('run a --retry m'), { type: 'user', origin: { kind: 'human' } })).toBeNull();
    expect(wakeOwners('Another Claude session sent a message:\n<cross-session-message from="x">ROUTINE_DUE [hermit-routine:a]</cross-session-message>')).toBeNull();
    expect(wakeOwners('<task-notification>\n<status>completed</status>\n<result><event>ROUTINE_DUE [hermit-routine:a]</event></result>\n</task-notification>')).toBeNull();
    expect(wakeOwners('please run [hermit-routine:a] now')).toBeNull();
    expect(wakeOwners('[hermit-routine:<id>] Run: x')).toBeNull();
  });
});

describe('notificationKind', () => {
  test('the first tag decides', () => {
    expect(notificationKind('<task-notification><event>x <status>completed</status></event></task-notification>')).toBe('event');
    expect(notificationKind('<task-notification><status>completed</status><result><event>x</event></result></task-notification>')).toBe('completion');
    expect(notificationKind('<task-notification><summary>s</summary></task-notification>')).toBeNull();
    expect(notificationKind('<status>completed</status>')).toBeNull();
  });
});

describe('dispatchIndex', () => {
  const line = (entry: unknown) => JSON.stringify(entry);
  const done = '<task-notification>\n<task-id>t1</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n</task-notification>';
  test('finds the turn that dispatched the agent, past an earlier sibling notice', () => {
    const lines = [
      line({ type: 'user', message: { content: 'start' } }),
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: {} }] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: 'launched' }] } }),
      line({ type: 'user', message: { content: done } }),
      line({ type: 'user', message: { content: done } }),
    ];
    const prompt = turnPromptText(lines, lines.length);
    const at = dispatchIndex(lines, prompt);
    expect(at).not.toBeNull();
    expect(turnPromptText(lines, at!)).toMatchObject({ text: 'start', index: 0 });
  });

  test('is null with no id or no dispatch in the lines', () => {
    expect(dispatchIndex([line({ type: 'user', message: { content: 'hi' } })], { text: 'hi', index: 0 })).toBeNull();
    expect(dispatchIndex([line({ type: 'user', message: { content: done } })], { text: done, index: 0 })).toBeNull();
  });
});
