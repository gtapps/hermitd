// T3 Code sends session/cancel and then the new prompt when someone writes during an answer, and
// session/close when they press Stop. The real adapter and relay run behind a scripted client.

import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const SECRET = 'replaced-secret-0123456789';
const WAIT_MS = 2500; // REPLACE_MS in the adapter.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-replaced-'));
const cleanup: (() => void)[] = [];
afterAll(() => { for (const c of cleanup) c(); fs.rmSync(dir, { recursive: true, force: true }); });
fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
// Node picks the port, so parallel fixtures cannot claim it first.
fs.writeFileSync(path.join(dir, 'port.cjs'), `
require('node:diagnostics_channel').tracingChannel('net.server.listen').subscribe({
  asyncEnd({ server }) { console.log(JSON.stringify({ boundPort: server.address().port })); }
});
`);

async function until<T>(find: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (let t = 0; t < 8000; t += 20) { const found = await find(); if (found) return found; await Bun.sleep(20); }
  throw new Error(`timed out waiting for ${what}`);
}

function lines(stream: ReadableStream<Uint8Array>) {
  const seen: any[] = [];
  (async () => {
    let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      buf += decoder.decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { seen.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    }
  })();
  return seen;
}

async function chat({ client = 't3-code', version = 2, relay = true, args = [] as string[] } = {}) {
  const state = fs.mkdtempSync(path.join(dir, 'state-'));
  const secret = path.join(state, 'secret');
  fs.writeFileSync(secret, SECRET);
  const proc = Bun.spawn(['node', '--require', path.join(dir, 'port.cjs'), path.join(ROOT, 'acp/hermit-acp.mjs'),
    `--secret-file=${secret}`, '--port=0', `--media-dir=${state}/media`, ...args], { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore',
    env: { ...process.env, HERMITD_RELAY_TEST_CLOSURE_EXPIRY_MS: '300' } });
  cleanup.push(() => proc.kill());
  const out = lines(proc.stdout);
  const url = `http://127.0.0.1:${(await until(() => out.find(m => m.boundPort), 'port')).boundPort}`;
  const allow = (...allowed_users: string[]) => fs.writeFileSync(path.join(state, 'config.json'),
    JSON.stringify({ feeders: [{ url, prefixes: ['acp:'], secret_file: 'secret' }], allowed_users }));
  allow('acp');
  let id = 0;
  const write = (method: string, params: object) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    proc.stdin.flush();
    return id;
  };
  const call = async (method: string, params: object) => { const n = write(method, params); return until(() => out.find(m => m.id === n), method); };
  await call('initialize', { protocolVersion: version, ...(version === 2 ? { info: { name: client } } : { clientInfo: { name: client } }) });
  const { sessionId } = (await call('session/new', { cwd: dir })).result;

  let relayProc: ReturnType<typeof spawnRelay> | undefined;
  let received: any[] = [];
  const spawnRelay = () => Bun.spawn(['/bin/sh', '-c', `"${process.execPath}" "${ROOT}/server.ts"; :`, 'claude', '--channels', 'plugin:hermitd-relay@hermitd'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { PATH: `${dir}:${process.env.PATH ?? ''}`, HOME: state, RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: state } });
  const tell = (m: object) => { relayProc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); relayProc!.stdin.flush(); };
  const startRelay = async () => {
    relayProc = spawnRelay();
    const started = relayProc;
    cleanup.push(() => started.kill());
    received = lines(started.stdout);
    tell({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    tell({ method: 'notifications/initialized' });
    await until(() => received.find(m => m.id === 0), 'relay');
  };
  const stopRelay = async () => { await relayProc!.stdin.end(); await relayProc!.exited; };
  if (relay) await startRelay();

  const origins: Record<string, { chat_id: string; reply_to: string }> = {};
  const send = (text: string) => { write('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }); };
  const cancel = () => { write('session/cancel', { sessionId }); };
  /** Sends a message and waits until the agent has it. */
  const ask = async (text: string) => {
    send(text);
    const { meta } = (await until(() => received.find(m => m.params?.content === text), text)).params;
    origins[text] = { chat_id: meta.chat_id, reply_to: meta.message_id };
  };
  /** Writes during the open turn, as T3 Code does. */
  const followUp = async (text: string, gap = 60) => { cancel(); await Bun.sleep(gap); await ask(text); };
  const reply = async (to: string, text: string, extra: object = {}) => {
    const n = ++id;
    tell({ id: n, method: 'tools/call', params: { name: 'reply', arguments: { ...origins[to], text, ...extra } } });
    return (await until(() => received.find(m => m.id === n), 'reply')).result.content[0].text as string;
  };
  /** Until the relay records a stop, an answer is saved as pending. The stop then withdraws it. */
  const refused = (to: string) => until(async () => (await reply(to, 'after Stop')).includes('send failed: cancelled'), 'refusal');
  const script = (to: string, text: string) => Bun.spawn([process.execPath, path.join(ROOT, 'send.ts')], { stdin: new Blob([text]), stdout: 'ignore', stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', HOME: state, CHANNEL_STATE_DIR: state, HERMIT_LATE: '1', HERMIT_CHAT_ID: origins[to].chat_id, HERMIT_REPLY_TO: origins[to].reply_to } }).exited;
  const poll = async (headers: Record<string, string>) => {
    const res = await fetch(`${url}/events?wait=0`, { headers: { authorization: `Bearer ${SECRET}`, ...headers } });
    return (await res.json() as any).events.filter((e: any) => e.type !== 'describe').map((e: any) => e.outcome ?? e.text);
  };
  const shown = () => out.filter(m => m.params?.update?.sessionUpdate === 'agent_message_chunk').map(m => m.params.update.content.text.trim());
  const turn = () => out.filter(m => m.params?.update?.state).at(-1).params.update.state;
  return { ask, send, cancel, followUp, reply, refused, script, poll, shown, turn, call, sessionId, startRelay, stopRelay, allow,
    agentGot: () => received.flatMap(m => m.params?.content ?? []) as string[] };
}

const both = { 'X-Relay-Lifecycle': '1', 'X-Relay-Messages': '1' };

test('an earlier answer arrives once, quoted, and leaves the newer message open', async () => {
  const c = await chat();
  await c.ask('<t3_code_instructions>x</t3_code_instructions>\n<user_request>\nSummarise the report\nplease\n</user_request>');
  const [first] = c.agentGot();
  await c.followUp('What time is the call?');
  expect(await c.reply(first, 'The summary')).toBe('sent');
  expect(await c.reply(first, 'The summary')).toBe('sent');
  expect(await c.reply(first, 'One more detail', { final: true })).toBe('sent');
  expect(c.turn()).toBe('running');
  expect(await c.reply('What time is the call?', 'At three', { final: true })).toContain('sent');
  expect(c.shown()).toEqual(['> Summarise the report\n\nThe summary', '> Summarise the report\n\nOne more detail', 'At three']);
});

test('several messages in a row all get their answer, in the order the agent finishes', async () => {
  const c = await chat();
  await c.ask('A');
  await c.followUp('B');
  await c.followUp('C');
  await c.reply('B', 'answer B');
  await c.reply('C', 'answer C', { final: true });
  await until(() => c.turn() === 'idle', 'idle');
  expect(await c.reply('A', 'answer A')).toBe('sent');
  expect(c.shown()).toEqual(['> B\n\nanswer B', 'answer C', '> A\n\nanswer A']);
});

test('an answer written between the cancel and the new message needs no resend', async () => {
  const c = await chat();
  await c.ask('A');
  c.cancel();
  await until(() => c.turn() === 'idle', 'cancel');
  const pending = [c.reply('A', 'answer'), c.reply('A', 'last words', { final: true })];
  await Bun.sleep(WAIT_MS - 1000);
  await c.ask('B');
  expect(await Promise.all(pending)).toEqual(['sent', 'sent']);
  expect(c.shown().sort()).toEqual(['> A\n\nanswer', '> A\n\nlast words']);
});

test('a new message after the wait does not bring the earlier answer back', async () => {
  const c = await chat();
  await c.ask('A');
  await c.followUp('B');
  c.cancel();
  await Bun.sleep(WAIT_MS + 500);
  await c.ask('C');
  expect(await c.reply('A', 'late')).toContain('send failed: cancelled');
  expect(await c.reply('B', 'late')).toContain('send failed: cancelled');
  await c.reply('C', 'answer C');
  expect(c.shown()).toEqual(['answer C']);
});

test('Stop cancels the open message and every one it replaced', async () => {
  const c = await chat();
  await c.ask('A');
  await c.followUp('B');
  await c.followUp('C');
  await c.reply('A', 'before Stop');
  await c.call('session/close', { sessionId: c.sessionId });
  for (const text of ['A', 'B', 'C']) await c.refused(text);
  expect(c.shown()).toEqual(['> A\n\nbefore Stop']);
});

test('Stop before follow-up pickup drops B and cancels A', async () => {
  const c = await chat({ relay: false });
  c.send('A');
  await c.call('session/list', {});
  expect(await c.poll(both)).toEqual(['A']);
  c.cancel();
  c.send('B');
  await c.call('session/close', { sessionId: c.sessionId });
  expect(await c.poll(both)).toEqual(['cancelled']);
});

test('Stop after follow-up pickup blocks answers to A and B', async () => {
  const c = await chat();
  await c.ask('A');
  c.cancel();
  await c.ask('B');
  await c.call('session/close', { sessionId: c.sessionId });
  await c.refused('A');
  await c.refused('B');
  expect(c.shown()).toEqual([]);
});

test('an answer waiting after a relay restart arrives later, unless Stop comes first', async () => {
  for (const stop of [false, true]) {
    const c = await chat();
    await c.ask('A');
    await c.followUp('B');
    // The closure of A is recorded before the relay goes away.
    expect(await c.reply('A', 'progress')).toBe('sent');
    await c.stopRelay();
    await c.startRelay();
    expect(await c.reply('A', 'answer')).toStartWith('pending');
    if (stop) {
      // Stop also counts while the sender may not write.
      c.allow('someone-else');
      await c.call('session/close', { sessionId: c.sessionId });
      await c.refused('A');
      c.allow('acp');
      await c.call('session/resume', { sessionId: c.sessionId, cwd: dir });
    } else await c.reply('B', 'answer B', { final: true });
    await c.ask('D');
    await Bun.sleep(200);
    expect(c.shown()).toEqual(['> A\n\nprogress', ...(stop ? [] : ['answer B', '> A\n\nanswer'])]);
  }
});

test('Stop reaches a relay that was away for longer than other outcomes are kept', async () => {
  const c = await chat();
  await c.ask('A');
  await c.followUp('B');
  expect(await c.reply('A', 'progress')).toBe('sent');
  await c.stopRelay();
  await c.call('session/close', { sessionId: c.sessionId });
  await Bun.sleep(600);
  await c.call('session/resume', { sessionId: c.sessionId, cwd: dir });
  // A script can still send while the relay is away.
  expect(await c.script('A', 'script answer')).toBe(0);
  await c.startRelay();
  await c.ask('C');
  await Bun.sleep(200);
  await c.refused('A');
  expect(c.shown()).toEqual(['> A\n\nprogress']);
});

test('an answer at the size limit arrives without its quote', async () => {
  const c = await chat();
  await c.ask('A');
  await c.followUp('B');
  const text = 'x'.repeat(65536);
  expect(await c.reply('A', text)).toBe('sent');
  expect(c.shown()).toEqual([text]);
});

test('an unanswered newer message that times out does not cancel the earlier one', async () => {
  const c = await chat({ args: ['--turn-timeout-s=1'] });
  await c.ask('A');
  await c.followUp('B');
  await until(() => c.turn() === 'idle', 'timeout');
  expect(await c.reply('B', 'late')).toMatch(/^send failed/);
  expect(await c.reply('A', 'answer')).toBe('sent');
});

test('messages the relay has not read yet reach the agent as one, and Stop drops them', async () => {
  for (const [texts, stop, expected] of [
    [['A', 'B', 'C'], false, ['A\n\nB\n\nC']], [['A', 'B'], true, []], [['!clear', 'B'], false, ['B']],
    [['Look at this path', '/tmp/foo.txt'], false, ['Look at this path\n\n/tmp/foo.txt']],
  ] as [string[], boolean, string[]][]) {
    const c = await chat({ relay: false });
    for (const [i, text] of texts.entries()) { if (i) c.cancel(); c.send(text); }
    if (stop) await c.call('session/close', { sessionId: c.sessionId });
    else await c.call('session/list', {});
    expect(await c.poll(both)).toEqual(expected);
  }
});

test('other clients, ACP v1 and relays without independent messages keep refusing', async () => {
  for (const options of [{ client: 'other' }, { version: 1 }]) {
    const c = await chat(options);
    await c.ask('A');
    await c.followUp('B');
    expect(await c.reply('A', 'late')).toContain('send failed: cancelled');
    expect(c.shown()).toEqual([]);
  }
  const c = await chat({ relay: false });
  const lifecycle = { 'X-Relay-Lifecycle': '1' };
  c.send('A');
  await c.call('session/list', {});
  expect(await c.poll(lifecycle)).toEqual(['A']);
  c.cancel();
  c.send('B');
  await c.call('session/list', {});
  expect(await c.poll(lifecycle)).toEqual(['cancelled', 'B']);
});
