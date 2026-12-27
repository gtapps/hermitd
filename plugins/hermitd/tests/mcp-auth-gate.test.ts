import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('hermit-auth-gate-');
afterAll(cleanup);

const typed = { kind: 'human' };

async function gate(event: string, prompt: string | null, entry: any = {}, origin: any = typed, joined: any = null, opener: any = {}) {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(hermit, { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(upgraded({ operator_profile: 'non-technical', channels: { custom: entry } })));
  const transcript = path.join(dir, 'turn.jsonl');
  if (prompt !== null) fs.writeFileSync(transcript, [{ type: 'user', origin: origin === typed && prompt.startsWith('<channel') ? { kind: 'channel' } : origin, ...opener, message: { content: prompt } }, ...(joined ? [joined] : [])].map(row => JSON.stringify(row)).join('\n') + '\n');
  const result = await runScript('mcp-auth-gate.ts', {
    cwd: dir, env: { AGENT_DIR: hermit },
    stdin: JSON.stringify({ hook_event_name: event, transcript_path: transcript, cwd: dir }),
  });
  expect(result.exitCode).toBe(0);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : null;
}
const channel = (user = 'a', chat = 'home') => `<channel source="custom" chat_id="${chat}" user_id="${user}">sign in</channel>`;

test('binding gate permits admins and terminal, denies members, refuses an unknown origin', async () => {
  expect(await gate('PreToolUse', channel(), { operators: ['a'], allowed_users: ['a', 'b'] })).toBeNull();
  // Neither being first on the list nor writing in the home chat makes anyone an admin of a non-technical agent.
  for (const entry of [{ allowed_users: ['a', 'b'] }, { default_chat_id: 'home' }]) expect((await gate('PreToolUse', channel(), entry)).permissionDecision).toBe('deny');
  expect((await gate('PreToolUse', channel('b'), { allowed_users: ['a', 'b'] })).permissionDecision).toBe('deny');
  expect(await gate('PreToolUse', 'sign in')).toBeNull();
  expect((await gate('PreToolUse', null)).permissionDecision).toBe('deny');
});

test('every chat or unproven origin gets the terminal-only reconnect instruction, never the link', async () => {
  for (const [entry, prompt] of [
    [{ allowed_users: ['a', 'b'], maintainer_channel_id: 'admin' }, channel()],
    [{ allowed_users: ['a', 'b'] }, channel()],
    [{ allowed_users: ['a', 'b'] }, channel('b')],
    [{}, null],
  ] as [any, string | null][]) {
    const text = (await gate('PostToolUse', prompt, entry)).additionalContext;
    for (const phrase of ['Do not show the sign-in link', 'cannot finish', 'admin must reconnect', "agent's terminal", '--notice', '/mcp', 'without the link', 'status is delivered', 'reflect the send result']) expect(text).toContain(phrase);
  }
  expect(await gate('PostToolUse', 'sign in')).toBeNull();
});

// Each pair is what Claude Code recorded for that wake, probed on 2.1.316. A scheduled prompt has no origin.
const WAKES: [any, string][] = [
  [{ kind: 'task-notification', producer: 'session-task' }, '<task-notification><event>go</event></task-notification>'],
  [{ kind: 'peer', from: 'x' }, 'Another Claude session sent a message:\n<cross-session-message>go</cross-session-message>'],
  [null, '[hermit-routine:digest] Run: go'],
  [{ kind: 'plugin', name: 'hermitd' }, 'The hermitd plugin sent a message: go'],
];

test('no wake can finish a sign-in without an approver, and none shows the link', async () => {
  for (const [origin, prompt] of WAKES) {
    expect((await gate('PreToolUse', prompt, {}, origin)).permissionDecision).toBe('deny');
    expect((await gate('PostToolUse', prompt, {}, origin)).additionalContext).toContain('Do not show the sign-in link');
  }
});

// Claude Code records a prompt queued during a turn as an attachment, not a new user entry.
const queued = (origin: any, prompt: string) => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', origin, prompt } });

test('a wake or member joining a turn takes away what the turn proved', async () => {
  const admins = { allowed_users: ['a', 'b'] };
  const member: [any, string] = [{ kind: 'channel', server: 'custom' }, channel('b')];
  for (const [origin, prompt] of [...WAKES, member]) {
    const wake = queued(origin, prompt);
    expect((await gate('PreToolUse', 'sign in', admins, typed, wake)).permissionDecision).toBe('deny');
    expect((await gate('PostToolUse', 'sign in', admins, typed, wake)).additionalContext).toContain('Do not show the sign-in link');
    expect((await gate('PreToolUse', channel(), admins, typed, wake)).permissionDecision).toBe('deny');
    expect((await gate('PostToolUse', channel(), admins, typed, wake)).additionalContext).toContain('Do not show the sign-in link');
  }
});

test('a background session proves nobody typed, whatever its launch prompt is stamped', async () => {
  const bg = { sessionKind: 'bg', promptSource: 'typed' };
  expect((await gate('PreToolUse', 'sign in', {}, typed, null, bg)).permissionDecision).toBe('deny');
  expect((await gate('PostToolUse', 'sign in', {}, typed, null, bg)).additionalContext).toContain('Do not show the sign-in link');
});

test('a person typing during the turn keeps it proven', async () => {
  const more = queued(typed, 'and the other tool');
  expect(await gate('PreToolUse', 'sign in', {}, typed, more)).toBeNull();
  expect(await gate('PostToolUse', 'sign in', {}, typed, more)).toBeNull();
  expect(await gate('PreToolUse', channel(), { operators: ['a'], allowed_users: ['a', 'b'] }, typed, more)).toBeNull();
});

test('a fire or hand-back read as its chat still cannot finish a sign-in', async () => {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(hermit, { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(upgraded({ operator_profile: 'non-technical',
    channels: { custom: { default_chat_id: 'home' } },
    routines: [{ id: 'digest', schedule: '0 9 * * *', skill: 'hermitd:brief', chat: 'custom:home', enabled: true }] })));
  const notice = (inner: string) => ({ type: 'user', origin: { kind: 'task-notification' }, message: { content: `<task-notification>\n${inner}\n</task-notification>` } });
  const turns: Record<string, any[]> = {
    fire: [notice('<event>ROUTINE_DUE [hermit-routine:digest]</event>')],
    'hand-back': [{ type: 'user', message: { content: channel('a', 'home') } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: 'launched' }] } },
      notice('<task-id>t1</task-id>\n<tool-use-id>toolu_A</tool-use-id>\n<status>completed</status>\n<result>done</result>')],
  };
  for (const [name, entries] of Object.entries(turns)) {
    const transcript = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(transcript, entries.map(row => JSON.stringify(row)).join('\n') + '\n');
    const result = await runScript('mcp-auth-gate.ts', { cwd: dir, env: { AGENT_DIR: hermit },
      stdin: JSON.stringify({ hook_event_name: 'PreToolUse', transcript_path: transcript, cwd: dir }) });
    expect(`${name}: ${JSON.parse(result.stdout).hookSpecificOutput.permissionDecision}`).toBe(`${name}: deny`);
  }
});
