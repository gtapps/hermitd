import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { APPROVAL_FAILURE } from '../mod/approval-messages';
import { transcriptDirFor } from '../scripts/lib/cc-compat';
import { MAX_HOOK_STDIN } from '../scripts/lib/hook-input';
import { permissionGate } from '../scripts/permission-gate';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('permission-gate-');
afterAll(cleanup);
const resident = { session_id: 'resident', tool_name: 'Bash' };
const MEMBER = '<channel source="custom" chat_id="group" user_id="member">run it</channel>';

// The gate reads its folder from the environment, and the tests in this file run at the same time in one process.
let last: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work);
  last = next.catch(() => {});
  return next;
}

function fixture(settings: object = {}, paired = ['admin']) {
  const cwd = freshDir();
  const dir = path.join(cwd, '.hermit');
  const state = path.join(dir, 'state');
  const channel = path.join(cwd, 'channel');
  const config = path.join(cwd, 'claude');
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(channel);
  fs.writeFileSync(path.join(channel, 'access.json'), JSON.stringify({ allowFrom: paired }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...upgraded({
    channels: { custom: { maintainer_channel_id: 'console', state_dir: channel, allowed_users: ['admin', 'member'] } } }), ...settings }));
  fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ cc_session_id: 'resident', config_dir: config }));
  const transcripts = transcriptDirFor(cwd, config);
  fs.mkdirSync(transcripts, { recursive: true });
  function turn(kind: string, content: string) {
    fs.writeFileSync(path.join(transcripts, 'resident.jsonl'), JSON.stringify({ type: 'user', origin: { kind }, message: { content } }));
  }
  async function call(input: string | object, env: Record<string, string> = {}) {
    const r = await runScript('permission-gate.ts', { cwd, env: { AGENT_DIR: dir, HERMIT_MANAGED: '1', CLAUDE_JOB_DIR: '', ...env },
      stdin: typeof input === 'string' ? input : JSON.stringify(input) });
    expect(r.exitCode).toBe(0);
    return r.stdout ? JSON.parse(r.stdout) : undefined;
  }
  /** The gate's answer in this process, with the time it waited first. */
  const gate = (input: object = resident) => oneAtATime(async () => {
    const before = { AGENT_DIR: process.env.AGENT_DIR, HERMIT_MANAGED: process.env.HERMIT_MANAGED, CLAUDE_JOB_DIR: process.env.CLAUDE_JOB_DIR };
    Object.assign(process.env, { AGENT_DIR: dir, HERMIT_MANAGED: '1' });
    delete process.env.CLAUDE_JOB_DIR;
    const waits: number[] = [];
    try {
      const out: any = await permissionGate(input, dir, async ms => { waits.push(ms); });
      return { waits, message: out?.hookSpecificOutput.decision.message as string | undefined };
    } finally {
      for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  return { cwd, dir, turn, call, gate };
}

const denied = (message: unknown) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } });

test('only the always-on session is gated', async () => {
  const f = fixture();
  f.turn('plugin', 'wake');
  expect(await f.call({ ...resident, session_id: 'guest' })).toBeUndefined();
  expect(await f.call(resident, { CLAUDE_JOB_DIR: '/jobs/x' })).toBeUndefined();
  expect(await f.call(resident, { HERMIT_MANAGED: '' })).toBeUndefined();
  expect(await f.call(resident)).toEqual(denied(expect.stringContaining('nobody who can answer one is here')));
});

test('a typed turn keeps its prompt, a subagent\'s too', async () => {
  const f = fixture();
  f.turn('human', 'typed');
  expect(await f.gate()).toEqual({ waits: [], message: undefined });
  expect(await f.gate({ ...resident, agent_id: 'child' })).toEqual({ waits: [], message: undefined });
});

test('a chat turn waits 60 seconds only when its sender may confirm and a channel can deliver the prompt', async () => {
  for (const [settings, paired, waits] of [
    [{}, ['admin'], [60_000]],
    [{ grants: { 'work:permission-prompt': ['custom:member'] } }, ['admin'], [60_000]],
    [{ grants: { 'work:permission-prompt': ['custom:admin'] } }, ['admin'], []],
    [{ grants: { 'work:permission-prompt': [] } }, ['admin'], []],
    [{}, [], []],
  ] as const) {
    const f = fixture(settings, [...paired]);
    f.turn('channel', MEMBER);
    const { waits: waited, message } = await f.gate();
    expect(waited).toEqual([...waits]);
    expect(message).toContain(waits.length ? 'nobody answered its permission prompt in time' : 'nobody who can answer one is here');
  }
});

test('a turn nobody started is refused at once, a subagent\'s prompt too', async () => {
  const f = fixture();
  for (const [kind, text] of [['plugin', 'wake'], ['task-notification', 'done'], ['peer', MEMBER]]) {
    f.turn(kind, text);
    for (const input of [resident, { ...resident, agent_id: 'child' }]) {
      const { waits, message } = await f.gate(input);
      expect([waits, message]).toEqual([[], expect.stringContaining('was not run')]);
    }
  }
});

test('a plugin that declares its own prompt relay counts as one that can deliver', async () => {
  const f = fixture({}, []);
  const root = path.join(f.cwd, 'plugin');
  const claude = path.join(f.cwd, 'claude');
  const meta = (channel: object) => fs.writeFileSync(path.join(root, '.claude-plugin/hermit-meta.json'), JSON.stringify({ channel }));
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'custom@claude-plugins-official': [{ scope: 'local', projectPath: f.cwd, installPath: root, version: '1.0.0' }] } }));
  f.turn('channel', MEMBER);
  meta({ permission_relay: true });
  expect((await f.gate()).waits).toEqual([60_000]);
  meta({ permission_relay: 'yes' });
  expect((await f.gate()).waits).toEqual([]);
});

test('input the gate cannot read is refused', async () => {
  const f = fixture();
  for (const input of ['{', JSON.stringify({ data: 'a'.repeat(MAX_HOOK_STDIN) })]) expect(await f.call(input)).toEqual(denied(APPROVAL_FAILURE));
});
