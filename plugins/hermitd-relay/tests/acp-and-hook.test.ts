// The ACP adapter as a real stdio process (the side acpx talks to) plus its HTTP feeder
// side, and the Stop hook that ends its turns.

import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const SECRET = 'acp-secret-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-acp-'));
const secretFile = path.join(dir, 'secret');
fs.writeFileSync(secretFile, SECRET);
const cleanup: (() => void)[] = [];
afterAll(() => { for (const c of cleanup) c(); fs.rmSync(dir, { recursive: true, force: true }); });

// Tests that send to this shared bridge, count its calls or rebind a released port run serially.
const bridgeCalls: any[] = [];
const bridge = Bun.serve({ port: 0, async fetch(req) {
  if (req.headers.get('authorization') !== `Bearer ${SECRET}`) return new Response(null, { status: 401 });
  bridgeCalls.push({ route: new URL(req.url).pathname, body: await req.json() });
  return Response.json({ ok: true, message_id: '$via-gateway' });
} });
cleanup.push(() => bridge.stop(true));

// Let Node bind its own port. Releasing a reservation before spawning the
// adapter lets a parallel fixture claim it and answer our requests.
const reportPort = path.join(dir, 'report-port.cjs');
fs.writeFileSync(reportPort, `
require('node:diagnostics_channel').tracingChannel('net.server.listen').subscribe({
  asyncEnd({ server }) { console.log(JSON.stringify({ boundPort: server.address().port })); }
});
`);

async function startAdapter(extra: string[] = [], bindPort?: number, shortRetry = false, protocolVersion = 1, menuWaitMs?: string, keepAliveMs?: string) {
  const preload = bindPort === undefined ? ['--require', reportPort] : [];
  const proc = Bun.spawn(['node', ...preload, path.join(ROOT, 'acp/hermit-acp.mjs'), `--secret-file=${secretFile}`, `--port=${bindPort ?? 0}`, `--media-dir=${path.join(dir, 'media')}`, ...extra],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HERMITD_RELAY_TEST_BIND_ATTEMPTS: shortRetry ? '2' : undefined, HERMITD_RELAY_TEST_MENU_WAIT_MS: menuWaitMs, HERMITD_RELAY_TEST_KEEP_ALIVE_MS: keepAliveMs } });
  cleanup.push(() => proc.kill());
  const lines: any[] = [];
  const drained = (async () => {
    let buf = '';
    const d = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buf += d.decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    }
  })();
  const write = (m: object) => { (proc.stdin as any).write(JSON.stringify(m) + '\n'); (proc.stdin as any).flush(); };
  const next = async (match: (m: any) => boolean) => {
    for (let t = 0; t < 5000; t += 20) { const f = lines.find(match); if (f) return f; await Bun.sleep(20); }
    throw new Error('timed out');
  };
  const port: number = bindPort ?? (await next(m => m.boundPort)).boundPort;
  if (bindPort === undefined) lines.shift(); // The port report precedes the first ACP request.
  const api = async (method: string, route: string, body?: object) => {
    for (let i = 0; i < 100; i++) {
      try {
        return await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { authorization: `Bearer ${SECRET}` }, body: body ? JSON.stringify(body) : undefined });
      } catch { await Bun.sleep(20); }
    }
    throw new Error('adapter API never came up');
  };
  write({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion } });
  await next((m) => m.id === 0);
  const close = async () => {
    await proc.stdin.end();
    return proc.exited;
  };
  return { write, next, api, lines, port, close, proc, drained };
}

async function adapter(extra: string[] = [], version = 1, menuWaitMs?: string, keepAliveMs?: string) {
  const a = await startAdapter(extra, undefined, false, version, menuWaitMs, keepAliveMs);
  a.write({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir, mcpServers: [] } });
  const sid = (await a.next((m) => m.id === 1)).result.sessionId as string;
  return { ...a, sid };
}

describe('ACP adapter', () => {
  // Based on the example in #1999, not a live capture.
  const wrap = (request: string) => `<t3_code_instructions>…</t3_code_instructions>\n<user_request>\n${request}\n</user_request>\n<runtime_info>…</runtime_info>`;
  const option = '--command-envelope=t3_code_instructions,@user_request,runtime_info';

  async function inbound(a: Awaited<ReturnType<typeof adapter>>, ...texts: string[]) {
    const prompt = texts.map(text => ({ type: 'text', text }));
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt } });
    const { events } = await (await a.api('GET', '/events?wait=2')).json() as any;
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
    return events[0].text;
  }

  test.serial('invalid envelope settings fail before creating media storage', () => {
    const media = path.join(dir, 'invalid-media');
    for (const spec of ['request', '@a,@b', '@a,a', '@a.*', '@a+b,a', '@a++b', '@a+@b']) {
      const result = Bun.spawnSync(['node', path.join(ROOT, 'acp/hermit-acp.mjs'), `--secret-file=${secretFile}`, `--media-dir=${media}`, `--command-envelope=${spec}`]);
      expect(result.stderr.toString()).toContain('Invalid --command-envelope');
      expect(fs.existsSync(media)).toBe(false);
    }
  });

  test('only a configured envelope exposes a command from its marked field', async () => {
    expect(await inbound(await adapter(), wrap('!clear'))).toBe(wrap('!clear'));
    const a = await adapter([option]);
    expect(await inbound(a, wrap('!clear'))).toBe('!clear');
    expect(await inbound(a, wrap('!compact résumé 日本語'))).toBe('!compact résumé 日本語');
    const custom = await adapter(['--command-envelope=@input,context']);
    expect(await inbound(custom, '<input>!report</input><context>!clear</context>')).toBe('!report');
  });

  test('a configured two-block prompt allows context placeholders but rejects ambiguous input', async () => {
    // Sanitized structure observed with T3 Code 0.1.16.
    const layout = '--command-envelope=t3_code_instructions,@user_request+runtime_info,pull_request_linking';
    const a = await adapter([layout]);
    const first = '<t3_code_instructions>Run <cmd> or <cmd></t3_code_instructions>\n<user_request>\n!clear\n</user_request>';
    const last = '<runtime_info>…</runtime_info>\n<pull_request_linking>head <SHA>, checks <state></pull_request_linking>';
    expect(await inbound(a, first, last)).toBe('!clear');
    const notice = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
    const viaTool = first.replace('!clear', `${notice}\n\n!clear`);
    expect(await inbound(a, viaTool, last)).toBe(viaTool + '\n' + last);
    const trusted = await adapter([layout, `--command-preamble=${notice}`]);
    expect(await inbound(trusted, viaTool, last)).toBe('!clear');
    for (const request of [`  ${notice}\n!clear`, `${notice} \n!clear`, `${notice} !clear`, `${notice}\nmore\n!clear`, `${notice}\n!approve abcde`, 'Other\n!clear']) {
      const prompt = first.replace('!clear', request);
      expect(await inbound(trusted, prompt, last)).toBe(prompt + '\n' + last);
    }
    for (const blocks of [
      [first], [first, last, ''], [last, first], [first + '\n' + last],
      [first, last.replace('<SHA>', '<user_request>!pause</user_request>')],
      [first.replace('<cmd>', '<user_request extra>'), last],
      [first.replace('!clear', '!approve abcde'), last],
      [first.replace('!clear', '!clear<cmd>'), last],
      [first, last.replace('</runtime_info>', '')],
    ]) expect(await inbound(a, ...blocks)).toBe(blocks.join('\n'));
  });

  test('ordinary, ambiguous and permission-like prompts keep their original text', async () => {
    const a = await adapter([option]);
    for (const text of [
      '!clear', wrap('Olá'), wrap('yes abcde'), wrap('!custom abcde'), wrap('!model haiku'), wrap('!clear\nmore'),
      wrap('hello').replace('…', '!pause'),
      wrap('!clear') + ' extra', wrap('!clear').replace('</runtime_info>', ''),
      wrap('!clear</user_request><user_request>!pause'), wrap('<quoted>!clear</quoted>'),
    ]) expect(await inbound(a, text)).toBe(text);
    expect(await inbound(a, wrap('!clear'), '')).toBe(wrap('!clear') + '\n');
  });

  test('persistent bind conflict fails without completing an unserved prompt', async () => {
    const a = await startAdapter(['--turn-timeout-s=0.1'], bridge.port, true);
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'busy', prompt: [] } });
    // A later response on the same input stream proves the prompt was processed.
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/new', params: {} });
    await a.next((m) => m.id === 3);
    expect(await a.proc.exited).toBe(1);
    await a.drained;
    const diagnostic = await new Response(a.proc.stderr).text();
    expect(diagnostic).toContain('EADDRINUSE');
    expect(diagnostic).toContain(String(bridge.port));
    expect(a.lines.filter((m) => m.id === 2 || m.method === 'session/update')).toEqual([]);
  });

  test.serial('a short probe releases the port before the queued turn starts timing out', async () => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    cleanup.push(() => probe.stop(true));
    const a = await startAdapter(['--turn-timeout-s=0.5'], probe.port);
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'probe', prompt: [] } });
    // A later response on the same input stream proves the prompt was processed.
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/new', params: {} });
    await a.next((m) => m.id === 3);
    await probe.stop(true);
    const { events } = await (await a.api('GET', '/events?wait=1')).json() as any;
    expect(events).toHaveLength(1);
    expect(events[0].chat_id).toBe('acp:probe');
    expect(a.lines.some((m) => m.id === 2)).toBe(false);
    expect((await a.next((m) => m.id === 2)).result).toEqual({ stopReason: 'end_turn' });
  });

  test.serial('session/load after restart continues the original chat', async () => {
    const first = await adapter();
    const sessionId = first.sid;
    const chat_id = `acp:${sessionId}`;
    const turn = async (a: Awaited<ReturnType<typeof startAdapter>>, id: number, text: string) => {
      a.write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
      const { events } = await (await a.api('GET', '/events?wait=2')).json() as any;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ chat_id, text });
      await a.api('POST', '/send', { chat_id, text: 'reply' });
      const chunk = await a.next((m) => m.method === 'session/update');
      expect(chunk.params).toMatchObject({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'reply\n\n' } } });
      await a.api('POST', '/idle', {});
      expect((await a.next((m) => m.id === id)).result).toEqual({ stopReason: 'end_turn' });
    };

    await turn(first, 2, 'before restart');
    expect(await first.close()).toBe(0);
    const state = path.join(dir, 'offline');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'secret'), SECRET);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
      feeders: [{ prefixes: ['acp:'], url: `http://127.0.0.1:${first.port}`, secret_file: 'secret' }],
    }));
    const late = Bun.spawn([process.execPath, '--no-install', path.join(ROOT, 'send.ts')], {
      stdin: new TextEncoder().encode('late'), stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: chat_id },
    });
    expect(await late.exited).toBe(75);
    const failure = JSON.parse(await new Response(late.stderr).text());
    expect(failure.error).toContain('ECONNREFUSED');

    const resumed = await startAdapter([], first.port);
    resumed.write({ jsonrpc: '2.0', id: 'load-1', method: 'session/load', params: { sessionId, cwd: dir, mcpServers: [] } });
    expect(await resumed.next((m) => m.id === 'load-1')).toEqual({ jsonrpc: '2.0', id: 'load-1', result: {} });
    await turn(resumed, 3, 'after restart');
    expect(await (await resumed.api('GET', '/events?wait=0')).json()).toEqual({ events: [] });
    expect(await resumed.close()).toBe(0);
    await resumed.drained;
    expect(resumed.lines.filter((m) => m.method === 'session/update')).toHaveLength(1);
    expect(resumed.lines.filter((m) => m.id === 3)).toHaveLength(1);
  });

  test('a prompt becomes an event, a reply streams back, and /idle ends the turn', async () => {
    const a = await adapter();
    expect((await a.next((m) => m.id === 0)).result).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: 'what is 2+2' }, { type: 'image', mimeType: 'image/png', data: Buffer.from('IMG').toString('base64') }] } });
    const { events } = await (await a.api('GET', '/events?wait=2')).json() as any;
    expect(events[0]).toMatchObject({ chat_id: `acp:${a.sid}`, user_id: 'acp', text: 'what is 2+2' });
    expect(await (await a.api('GET', `/attachment?id=${events[0].attachments[0].id}`)).text()).toBe('IMG');
    expect(await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, reply_to: 'older', text: 'late' })).json())
      .toEqual({ ok: false, error: 'stale_reply' });
    expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 0 });
    expect(await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: '4' })).json() as any).toMatchObject({ ok: true });
    const chunk = await a.next((m) => m.method === 'session/update');
    expect(chunk.params.update).toMatchObject({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '4\n\n' } });
    expect(a.lines.some((m) => m.id === 2)).toBe(false);
    expect(await (await a.api('POST', '/idle', {})).json() as any).toEqual({ ok: true, ended: 1 });
    expect((await a.next((m) => m.id === 2)).result).toEqual({ stopReason: 'end_turn' });
  });

  test('/idle leaves a turn open until the agent has replied in it', async () => {
    const a = await adapter();
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: 'hi' }] } });
    await (await a.api('GET', '/events?wait=2')).json();
    expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 0 });
    expect(a.lines.some((m) => m.id === 3)).toBe(false);
    await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: 'hello' });
    expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 1 });
  });

  test('a prompt cancelled before the relay picks it up is never delivered', async () => {
    const a = await adapter();
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: 'never mind' }] } });
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
    expect((await a.next((m) => m.id === 4)).result).toEqual({ stopReason: 'cancelled' });
    expect((await (await a.api('GET', '/events?wait=1')).json() as any).events).toEqual([]);
  });

  test('without an out-route, a message outside a turn is refused', async () => {
    const a = await adapter();
    expect(await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: 'later' })).json() as any).toEqual({ ok: false, error: 'no_open_turn_and_no_out_route' });
  });

  test('v2 delivers idle results only in a connected session and keeps newer prompts open', async () => {
    const a = await adapter([], 2);
    const sessionId = a.sid;
    const chat_id = `acp:${sessionId}`;
    const send = async (args: object) => (await a.api('POST', '/send', { chat_id, ...args })).json() as Promise<any>;
    const poll = async (ack = '') => {
      const res = await fetch(`http://127.0.0.1:${a.port}/events?wait=0`, {
        headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Lifecycle': '1', 'X-Relay-Closed': ack },
      });
      return (await res.json() as any).events;
    };
    const prompt = [{ type: 'text', text: 'hello' }];
    const call = (id: number, method: string) => {
      a.write({ jsonrpc: '2.0', id, method, params: { sessionId, prompt, cwd: dir } });
      return a.next(m => m.id === id);
    };
    const updates = () => a.lines.filter(m => m.method === 'session/update').map(m => m.params.update);
    expect(a.lines[0].result.protocolVersion).toBe(2);
    const first = (await call(2, 'session/prompt')).result.messageId;
    expect(await poll()).toMatchObject([{ message_id: first, deferred: true }]);
    expect(updates()).toMatchObject([{ sessionUpdate: 'user_message', messageId: first, content: prompt }, { state: 'running' }]);
    await send({ text: 'checking', reply_to: first, final: true });
    expect(await poll()).toMatchObject([{ outcome: 'ended' }]);
    await poll(first);
    const late = { reply_to: first, late: true, text: 'done' };
    for (const other of [{ chat_id: 'acp:other' }, { contact_id: first }, { thread_id: 't' }, { files: [{}] }])
      expect(await send({ ...late, ...other })).toMatchObject({ error: 'wait' });
    expect(await send(late)).toMatchObject({ ok: true });
    await a.next(m => m.params?.update?.messageId === `result-${first}`);
    await call(3, 'session/list');
    expect(updates().slice(3)).toMatchObject([
      { state: 'idle' }, { state: 'running' }, { sessionUpdate: 'agent_message_chunk', content: { text: 'done\n\n' } },
      { state: 'idle', stopReason: 'end_turn' },
    ]);
    const second = (await call(4, 'session/prompt')).result.messageId;
    await poll();
    expect(await send({ ...late, reply_to: 'older', contact_id: second })).toMatchObject({ ok: true });
    expect(await (await a.api('POST', '/idle')).json()).toMatchObject({ ended: 0 });
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await call(5, 'session/close');
    expect(updates().slice(-3)).toMatchObject([{ state: 'running' }, { messageId: 'result-older' }, { stopReason: 'cancelled' }]);
    expect(await send(late)).toMatchObject({ error: 'wait' });
    await call(6, 'session/resume');
    expect(await send({ ...late, reply_to: 'another' })).toMatchObject({ ok: true });
    await a.close();
  });

  test('v2 retries return the original message ID only within the same active session', async () => {
    const a = await adapter([], 2);
    const submit = async (id: number, sessionId: string) => {
      const params = { sessionId, idempotencyKey: 'private-key', prompt: [{ type: 'text', text: 'once' }] };
      a.write({ jsonrpc: '2.0', id, method: 'session/prompt', params });
      return (await a.next(m => m.id === id)).result.messageId;
    };
    const first = await submit(2, a.sid);
    expect(await submit(3, a.sid)).toBe(first);
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/new', params: { cwd: path.join(dir, 'other') } });
    const other = (await a.next(m => m.id === 4)).result.sessionId;
    expect(await submit(5, other)).not.toBe(first);
    a.write({ jsonrpc: '2.0', id: 6, method: 'session/list', params: { cwd: dir } });
    expect((await a.next(m => m.id === 6)).result.sessions).toEqual([{ sessionId: a.sid, cwd: dir }]);
    expect(JSON.stringify(a.lines)).not.toContain('private-key');
    expect(a.lines.filter(m => m.params?.update?.sessionUpdate === 'user_message')).toHaveLength(2);
    expect(await (await a.api('GET', '/events?wait=0')).json()).toMatchObject({
      events: [{ message_id: first }, { chat_id: `acp:${other}` }],
    });
    await a.close();
  });

  test('v2 resume synchronizes before responding and resource links stay data', async () => {
    const a = await adapter([], 2);
    const sessionId = a.sid;
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId, cwd: dir, replayFrom: { type: 'start' } } });
    await a.next(m => m.id === 2);
    expect(a.lines.slice(-3)).toMatchObject([
      { params: { update: { sessionUpdate: 'replay_complete' } } },
      { params: { update: { state: 'idle' } } }, { id: 2 },
    ]);
    await a.api('POST', '/describe', { chat_id: `acp:${sessionId}`, commands: [{ name: 'status', description: 'Status' }] });
    const invalid = [{ type: 'resource_link', name: 'missing URI' }];
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: invalid } });
    expect((await a.next(m => m.id === 4)).error.code).toBe(-32602);
    const prompt = [{ type: 'resource_link', name: 'link', uri: '/status' }];
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt } });
    expect(await (await a.api('GET', '/events?wait=2')).json()).toMatchObject({ events: [{ text: '</status>' }] });
    await a.close();
  });

  test('v2 rejects missing session IDs before registering a session', async () => {
    const a = await adapter([], 2);
    for (const [id, method] of ['session/load', 'session/resume'].entries()) {
      a.write({ jsonrpc: '2.0', id: id + 2, method, params: { cwd: dir } });
      expect((await a.next(m => m.id === id + 2)).error.code).toBe(-32602);
    }
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/list', params: {} });
    expect((await a.next(m => m.id === 4)).result.sessions).toEqual([{ sessionId: a.sid, cwd: dir }]);
    await a.close();
  });

  test('v2 rejects invalid keys and accepts a racing wake without cancelling real work', async () => {
    const a = await adapter([], 3);
    const sessionId = a.sid;
    const chat_id = `acp:${sessionId}`;
    expect(a.lines[0].result.protocolVersion).toBe(2);
    const submit = async (id: number, text: string, idempotencyKey?: string) => {
      const params = { sessionId, idempotencyKey, prompt: [{ type: 'text', text }] };
      a.write({ jsonrpc: '2.0', id, method: 'session/prompt', params });
      return a.next(m => m.id === id);
    };
    expect((await submit(2, 'invalid', '')).error.code).toBe(-32602);
    expect((await submit(3, 'invalid', 'a'.repeat(256))).error.code).toBe(-32602);
    const reply_to = (await submit(4, 'real', 'a'.repeat(255))).result.messageId;
    const text = '!relay-wake abcdefgh';
    expect((await submit(5, text, 'wake')).result.messageId).toBeDefined();
    expect(await (await a.api('GET', '/events?wait=0')).json()).toMatchObject({ events: [{ message_id: reply_to }] });
    const send = async (args: object) => (await a.api('POST', '/send', { chat_id, text: 'answer', ...args })).json();
    expect(await send({ wake: 'abcdefgh' })).toMatchObject({ ok: true });
    expect(await send({ wake: 'abcdefgh' })).toMatchObject({ error: 'no_wake_turn' });
    expect(await (await a.api('POST', '/idle')).json()).toMatchObject({ ended: 0 });
    expect(await send({ reply_to, final: true })).toMatchObject({ ok: true });
    expect((await submit(6, text, 'new-wake')).result.messageId).toBeDefined();
    expect(await send({ wake: 'abcdefgh' })).toMatchObject({ ok: true });
    await a.close();
    expect(a.lines.filter(m => m.params?.update?.stopReason === 'end_turn')).toHaveLength(2);
  });

  for (const wakeFirst of [true, false]) {
    test(`v2 preserves an unclaimed notice when the operator prompt arrives ${wakeFirst ? 'second' : 'first'}`, async () => {
      const a = await adapter([], 2);
      const sessionId = a.sid;
      const chat_id = `acp:${sessionId}`;
      const wake = 'abcdefgh';
      const notice = `!relay-wake ${wake}`;
      const texts = wakeFirst ? [notice, 'real'] : ['real', notice];
      for (const [i, text] of texts.entries()) {
        a.write({ jsonrpc: '2.0', id: i + 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
      }
      await a.next(m => m.id === 3);
      const { events } = await (await a.api('GET', '/events?wait=0')).json() as any;
      expect(events).toMatchObject([{ text: 'real' }]);
      const send = async (args: object) => (await a.api('POST', '/send', { chat_id, ...args })).json();
      const answer = { reply_to: events[0].message_id, text: 'answer', final: true };
      if (!wakeFirst) {
        expect(await send(answer)).toMatchObject({ ok: true });
        expect(await send({ late: true, reply_to: 'older', text: 'result' })).toMatchObject({ ok: true });
      }
      expect(await send({ wake, text: 'notice' })).toMatchObject({ ok: true });
      expect(await send({ wake, text: 'duplicate' })).toMatchObject({ error: 'no_wake_turn' });
      if (wakeFirst) expect(await send(answer)).toMatchObject({ ok: true });
      await a.close();
      const updates = a.lines.flatMap(m => m.params?.update ?? []);
      expect(updates.flatMap(u => u.state ?? [])).toEqual(['running', 'idle']);
      expect(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text.trim()))
        .toEqual(wakeFirst ? ['notice', 'answer'] : ['answer', 'result', 'notice']);
    });
  }

  test('v2 cancellation withdraws a racing notice with the active prompt', async () => {
    const a = await adapter([], 2);
    const sessionId = a.sid;
    for (const [i, text] of ['real', '!relay-wake abcdefgh'].entries()) {
      a.write({ jsonrpc: '2.0', id: i + 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text }] } });
    }
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    await a.next(m => m.params?.update?.stopReason === 'cancelled');
    expect(await (await a.api('POST', '/send', { chat_id: `acp:${sessionId}`, wake: 'abcdefgh', text: 'late' })).json())
      .toMatchObject({ error: 'no_wake_turn' });
    await a.close();
    expect(a.lines.flatMap(m => m.params?.update?.state ?? [])).toEqual(['running', 'idle']);
  });

  test('v2 routes consecutive results by session while another prompt times out', async () => {
    const a = await adapter(['--turn-timeout-s=0.5'], 2);
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const sessionId = (await a.next(m => m.id === 2)).result.sessionId;
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] } });
    await a.next(m => m.id === 3);
    for (const reply_to of ['one', 'two']) {
      const result = await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, reply_to, late: true, text: reply_to });
      expect(await result.json()).toMatchObject({ ok: true });
    }
    await a.next(m => m.params?.sessionId === sessionId && m.params.update.state === 'idle');
    expect(a.lines.filter(m => m.params?.update?.sessionUpdate === 'agent_message_chunk').map(m => m.params))
      .toMatchObject(['one', 'two'].map(id => ({ sessionId: a.sid, update: { messageId: `result-${id}` } })));
    await a.close();
  });

  const keepAlives = (a: { lines: any[] }, sessionId: string) =>
    a.lines.filter(m => m.params?.sessionId === sessionId && m.params.update?.sessionUpdate === 'session_info_update');

  test('v2 keeps idle sessions active without reporting background work', async () => {
    const a = await adapter([], 2, undefined, '40,60000');
    await a.next(m => m.params?.update?.sessionUpdate === 'session_info_update');
    expect(keepAlives(a, a.sid)[0].params).toEqual({ sessionId: a.sid, update: { sessionUpdate: 'session_info_update' } });
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const other = (await a.next(m => m.id === 2)).result.sessionId;
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: 'hi' }] } });
    await a.next(m => m.id === 3);
    const open = keepAlives(a, a.sid).length;
    const idle = keepAlives(a, other).length;
    for (let i = 0; i < 250 && keepAlives(a, other).length < idle + 3; i++) await Bun.sleep(20);
    expect(keepAlives(a, other).length).toBeGreaterThanOrEqual(idle + 3);
    expect(keepAlives(a, a.sid)).toHaveLength(open);
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/close', params: { sessionId: other } });
    await a.next(m => m.id === 4);
    const closed = keepAlives(a, other).length;
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
    for (let i = 0; i < 250 && keepAlives(a, a.sid).length < open + 3; i++) await Bun.sleep(20);
    expect(keepAlives(a, a.sid).length).toBeGreaterThanOrEqual(open + 3);
    expect(keepAlives(a, other)).toHaveLength(closed);
    for (const m of a.lines) if (m.params?.update) expect(m.params.update).not.toHaveProperty('background');
    await a.close();
  });

  test('an unclaimed notice pauses the keep-alive and a resumed session gets it again', async () => {
    const a = await adapter([], 2, undefined, '40,60000');
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: dir } });
    const other = (await a.next(m => m.id === 2)).result.sessionId;
    const more = async (sessionId: string) => {
      const target = keepAlives(a, sessionId).length + 3;
      for (let i = 0; i < 250 && keepAlives(a, sessionId).length < target; i++) await Bun.sleep(20);
      expect(keepAlives(a, sessionId).length).toBeGreaterThanOrEqual(target);
    };
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: '!relay-wake abcdefgh' }] } });
    await a.next(m => m.id === 3);
    const waiting = keepAlives(a, a.sid).length;
    await more(other);
    expect(keepAlives(a, a.sid)).toHaveLength(waiting);
    a.write({ jsonrpc: '2.0', id: 4, method: 'session/close', params: { sessionId: a.sid } });
    a.write({ jsonrpc: '2.0', id: 5, method: 'session/resume', params: { sessionId: a.sid, cwd: dir } });
    await a.next(m => m.id === 5);
    await more(a.sid);
    await a.close();
  });

  test('the keep-alive stops at its limit and a late result restarts it', async () => {
    const a = await adapter([], 2, undefined, '100,2000');
    await a.next(m => m.params?.update?.sessionUpdate === 'session_info_update');
    await Bun.sleep(2500);
    const stopped = keepAlives(a, a.sid).length;
    await Bun.sleep(400);
    expect(keepAlives(a, a.sid)).toHaveLength(stopped);
    const late = { chat_id: `acp:${a.sid}`, reply_to: 'old', late: true, text: 'done' };
    expect(await (await a.api('POST', '/send', late)).json()).toMatchObject({ ok: true });
    for (let i = 0; i < 250 && keepAlives(a, a.sid).length === stopped; i++) await Bun.sleep(20);
    expect(keepAlives(a, a.sid).length).toBeGreaterThan(stopped);
    await a.close();
  });

  test('v1, hold and out-route send no keep-alive', async () => {
    await Promise.all([['auto', 1], ['hold', 2], ['out-route', 2]].map(async ([mode, version]) => {
      const a = await adapter([`--late-results=${mode}`, '--out-route=matrix:bound'], Number(version), undefined, '20,60000');
      await Bun.sleep(300);
      expect(keepAlives(a, a.sid)).toEqual([]);
      await a.close();
    }));
  });

  const items = [{ text: 'Waits for you: merge it?', status: 'pending' }, { text: 'Search', status: 'in_progress' }];
  const entries = [{ content: 'Waits for you: merge it?', priority: 'medium', status: 'pending' }, { content: 'Search', priority: 'medium', status: 'in_progress' }];
  const planUpdate = (e: object[]) => ({ sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'tasks', entries: e } });
  const prompt = [{ type: 'text', text: 'hi' }];
  const sendPlan = async (a: Awaited<ReturnType<typeof adapter>>, list: unknown = items, chat_id = `acp:${a.sid}`) =>
    (await a.api('POST', '/plan', { chat_id, items: list })).json();

  test('v2 replaces one task list, during and between prompts', async () => {
    const a = await adapter([], 2);
    const updates = () => a.lines.filter(m => m.method === 'session/update').map(m => m.params.update);
    expect(await sendPlan(a)).toEqual({ ok: true });
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt } });
    await a.next(m => m.id === 2);
    // Between prompts the list arrives alone, without a state change.
    expect(updates()[0]).toEqual(planUpdate(entries));
    expect(updates()[1].sessionUpdate).toBe('user_message');
    expect(await sendPlan(a, [])).toEqual({ ok: true });
    await a.next(m => m.params?.update.plan?.entries.length === 0);
    expect(updates().at(-1)).toEqual(planUpdate([]));
    // The open prompt still waits for its answer.
    expect(await (await a.api('POST', '/idle')).json()).toMatchObject({ ended: 0 });
    expect(await (await a.api('GET', '/status')).json()).toMatchObject({ open_turns: 1 });
    expect(await sendPlan(a, items, 'acp:gone')).toEqual({ ok: false, error: 'inactive_session' });
    for (const bad of [null, [{ text: ' ', status: 'pending' }], [{ text: 'x', status: 'done' }]])
      expect(await sendPlan(a, bad)).toEqual({ ok: false, error: 'invalid_plan' });
    a.write({ jsonrpc: '2.0', id: 3, method: 'session/close', params: { sessionId: a.sid } });
    await a.next(m => m.id === 3);
    expect(await sendPlan(a)).toEqual({ ok: false, error: 'inactive_session' });
    await a.close();
  });

  test('a task list needs an open prompt only on v1', async () => {
    const a = await adapter();
    expect(await sendPlan(a)).toEqual({ ok: false, error: 'no_open_turn' });
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt } });
    await (await a.api('GET', '/events?wait=2')).json();
    expect(await sendPlan(a)).toEqual({ ok: true });
    expect((await a.next(m => m.params?.update?.sessionUpdate === 'plan')).params.update).toEqual({ sessionUpdate: 'plan', entries });
    await a.close();
    const held = await adapter(['--late-results=hold'], 2);
    expect(await sendPlan(held)).toEqual({ ok: true });
    await held.close();
  });

  test('a task list leaves a wake turn open for its notice', async () => {
    for (const version of [1, 2]) {
      const a = await adapter([], version);
      a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: '!relay-wake abcdefgh' }] } });
      if (version === 2) await a.next(m => m.id === 2);
      expect(await sendPlan(a)).toEqual({ ok: true });
      expect(await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: 'notice', wake: 'abcdefgh' })).json()).toMatchObject({ ok: true });
      await a.close();
    }
  });

  test.serial('v2 respects explicit hold and out-route choices', async () => {
    for (const mode of ['hold', 'out-route']) {
      const a = await adapter([`--late-results=${mode}`, '--out-route=matrix:bound', `--bridge-url=http://127.0.0.1:${bridge.port}`], 2);
      const result = await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, reply_to: 'old', late: true, text: 'done' })).json();
      expect(result).toMatchObject(mode === 'hold' ? { error: 'wait' } : { via: 'gateway_send' });
      await a.close();
      expect(a.lines.some(m => m.method === 'session/update')).toBe(false);
    }
  });

  test.serial('late results use only an explicitly declared route and wait if it is down', async () => {
    const route = '--out-route=matrix:room:!bound';
    const url = `--bridge-url=http://127.0.0.1:${bridge.port}`;
    const before = bridgeCalls.length;
    const send = async (a: Awaited<ReturnType<typeof adapter>>) => {
      return (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, reply_to: 'old', late: true, text: 'result' })).json();
    };
    const wait = { ok: false, error: 'wait' };
    expect(await send(await adapter([route, url]))).toEqual(wait);
    const enabled = [route, '--late-results=out-route'];
    // Keep the bridge port reserved until the adapter has bound its own.
    const down = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const offline = await adapter([...enabled, `--bridge-url=http://127.0.0.1:${down.port}`]);
    await down.stop(true);
    expect(await send(offline)).toEqual(wait);
    expect(await send(await adapter([...enabled, url]))).toMatchObject({ ok: true, via: 'gateway_send' });
    expect(bridgeCalls.slice(before)).toEqual([{ route: '/send', body: { chat_id: 'matrix:room:!bound', text: 'result' } }]);
  });

  test('only direct bridge authentication refusal permits retry after an HTTP response', async () => {
    let response = new Response(null, { status: 401 });
    const gateway = Bun.serve({ port: 0, fetch: () => response });
    cleanup.push(() => gateway.stop(true));
    const a = await adapter(['--out-route=matrix:bound', '--late-results=out-route', `--bridge-url=http://127.0.0.1:${gateway.port}`], 2);
    const item = { chat_id: `acp:${a.sid}`, delivery_id: 'a'.repeat(64), text: 'result' };
    expect(await (await a.api('POST', '/publish', item)).json()).toEqual({ ok: false, error: 'wait' });
    response = Response.json({ ok: false, error: 'bridge_http_401' });
    expect(await (await a.api('POST', '/publish', item)).json()).toEqual({ ok: false, error: 'uncertain' });
    response = Response.json({ ok: false, error: 'gateway timeout' });
    expect(await (await a.api('POST', '/publish', item)).json()).toEqual({ ok: false, error: 'uncertain' });
    await a.close();
  });

  test.serial('with an out-route, messages outside a turn and files go through the bridge', async () => {
    const a = await adapter([`--out-route=matrix:room:!bound`, `--bridge-url=http://127.0.0.1:${bridge.port}`]);
    const chat_id = `acp:${a.sid}`;
    a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: a.sid, prompt: [] } });
    await a.api('GET', '/events?wait=2');
    await a.api('POST', '/send', { chat_id, text: 'reply' });
    await a.api('POST', '/idle');
    await a.next((m) => m.id === 2);
    const before = bridgeCalls.length;
    await a.api('POST', '/send', { chat_id, text: 'late' });
    expect(bridgeCalls.slice(before)).toEqual([{ route: '/send', body: { chat_id: 'matrix:room:!bound', text: 'late' } }]);
    const r = await (await a.api('POST', '/send', { chat_id, text: 'done later', files: [{ name: 'a.png', data_b64: 'AA==' }] })).json() as any;
    expect(r).toMatchObject({ ok: true, message_id: '$via-gateway', via: 'gateway_send' });
    expect(bridgeCalls.at(-1)).toMatchObject({ route: '/send', body: { chat_id: 'matrix:room:!bound', text: 'done later' } });
    expect(await (await a.api('GET', '/status')).json() as any).toMatchObject({ ok: true, kind: 'acp', senders: 'front_end', out_route: true });
  });

  test('refuses calls without the secret', async () => {
    const a = await adapter();
    const res = await fetch(`http://127.0.0.1:${a.port}/status`);
    expect(res.status).toBe(401);
  });
});

describe('send script', () => {
  test('posts stdin to the feeder of the chat with the thread, and fails loudly without one', async () => {
    const got: any[] = [];
    const s = Bun.serve({ port: 0, async fetch(req) { got.push(await req.json()); return Response.json({ ok: true, message_id: 'x' }); } });
    cleanup.push(() => s.stop(true));
    const state = path.join(dir, 'send-state');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'secret'), SECRET);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ feeders: [{ prefixes: ['matrix:'], url: `http://127.0.0.1:${s.port}`, secret_file: 'secret' }] }));
    const send = (chat: string) => {
      const p = Bun.spawn([process.execPath, '--no-install', path.join(ROOT, 'send.ts')], { stdin: new TextEncoder().encode('watchdog: restarted'), stderr: 'pipe', env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: chat, HERMIT_THREAD_ID: 't1' } });
      return p.exited;
    };
    expect(await send('matrix:room:!a')).toBe(0);
    expect(got).toEqual([{ chat_id: 'matrix:room:!a', text: 'watchdog: restarted', thread_id: 't1', notice: true }]);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ feeders: [{ prefixes: ['matrix:'], url: `http://127.0.0.1:${s.port}`, secret_file: 'secret' }, { prefixes: ['acp:'], url: 'http://127.0.0.1:1', secret_file: 'secret' }] }));
    expect(await send('irc:#x')).toBe(1);
  });
});

describe('turn-end hook', () => {
  const hook = path.join(ROOT, 'hooks/turn-end.ts');
  const run = (stateDir: string, input = '{"hook_event_name":"Stop"}') =>
    Bun.spawnSync([process.execPath, '--no-install', hook], { stdin: new TextEncoder().encode(input), env: { PATH: process.env.PATH ?? '', RELAY_STATE_DIR: stateDir, HOME: dir } });

  test('posts /idle only to turn_end feeders', async () => {
    const hits: string[] = [];
    const mk = (name: string) => { const s = Bun.serve({ port: 0, fetch: (req) => { hits.push(`${name} ${new URL(req.url).pathname}`); return Response.json({ ok: true }); } }); cleanup.push(() => s.stop(true)); return s; };
    const acp = mk('acp');
    const oc = mk('openclaw');
    const state = path.join(dir, 'hook-state');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'secret'), SECRET);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ feeders: [
      { url: `http://127.0.0.1:${acp.port}`, secret_file: 'secret', turn_end: true },
      { url: `http://127.0.0.1:${oc.port}`, secret_file: 'secret' },
    ] }));
    // The parent shell's command line plays a `claude` launched with the relay as a channel.
    const asChannel = (channels: string) => Bun.spawn(['sh', '-c', `"${process.execPath}" --no-install "${hook}"; :`, 'claude', '--channels', channels],
      { stdin: new TextEncoder().encode('{"hook_event_name":"Stop"}'), env: { PATH: process.env.PATH ?? '', RELAY_STATE_DIR: state, HOME: dir } }).exited;
    expect(await asChannel('plugin:other@x')).toBe(0);
    expect(hits).toEqual([]);
    expect(await asChannel('plugin:hermitd-relay@hermitd')).toBe(0);
    expect(hits).toEqual(['acp /idle']);
  });

  test('is a no-op that exits 0 without a config or with garbage input', () => {
    expect(run(path.join(dir, 'none')).exitCode).toBe(0);
    expect(run(path.join(dir, 'none'), 'not json').exitCode).toBe(0);
  });
});

describe('native ACP permissions', () => {
  const body = { user_id: 'acp', request_id: 'abcde', tool_name: 'Read', description: 'inspect', input_preview: 'file' };
  const prompt = (sessionId: string, id = 2) => ({ jsonrpc: '2.0', method: 'session/prompt', id, params: { sessionId, prompt: [] } });
  const selected = (id: string, optionId: string) => ({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId } } });

  test('v2 reports the permission wait and resumes only the active turn', async () => {
    const a = await adapter([], 2);
    a.write(prompt(a.sid));
    await a.api('GET', '/events');
    const decision = a.api('POST', '/permission', body);
    const request = await a.next(m => m.method === 'session/request_permission');
    a.write(selected(request.id, 'allow'));
    expect(await (await decision).json()).toMatchObject({ behavior: 'allow' });
    await a.close();
    expect(a.lines.some(m => m.method === '$/cancel_request')).toBe(false);
    expect(a.lines.flatMap(m => m.params?.update?.state ?? [])).toEqual(['running', 'requires_action', 'running']);
  });

  test('v2 withdraws unanswered permission requests before idle and ignores late decisions', async () => {
    const a = await adapter([], 2);
    a.write(prompt(a.sid));
    await a.api('GET', '/events');
    const decision = a.api('POST', '/permission', body);
    const request = await a.next(m => m.method === 'session/request_permission');
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
    expect(await (await decision).json()).toEqual({});
    await a.next(m => m.params?.update?.state === 'idle');
    expect(a.lines.slice(-2)).toMatchObject([
      { method: '$/cancel_request', params: { requestId: request.id } },
      { params: { update: { stopReason: 'cancelled' } } },
    ]);
    a.write(selected(request.id, 'allow'));
    await a.close();
    expect(a.lines.filter(m => m.method === '$/cancel_request')).toHaveLength(1);
  });

  test('asks with a non-read kind and waits for a matching one-time decision', async () => {
    const a = await adapter(['--out-route=elsewhere']);
    const request = async () => (await a.api('POST', '/permission', body)).json();
    expect(await request()).toEqual({});
    a.write(prompt('second', 9));
    await a.api('GET', '/events');
    a.write(prompt(a.sid));
    await a.api('GET', '/events');
    expect(await request()).toEqual({});
    a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'second' } });
    await a.next(m => m.id === 9);
    a.write(prompt(a.sid));
    await a.api('GET', '/events');
    for (const behavior of ['allow', 'deny']) {
      const prior = a.lines.length;
      const response = request();
      const rpc = await a.next((m) => a.lines.indexOf(m) >= prior && m.method === 'session/request_permission');
      expect(rpc.params).toMatchObject({ sessionId: a.sid, toolCall: { kind: 'other', rawInput: { preview: 'file' } } });
      expect(rpc.params.options.map((o: any) => o.kind)).toEqual(['allow_once', 'reject_once']);
      a.write(selected('wrong', 'allow'));
      expect(await Promise.race([response, Bun.sleep(60).then(() => 'waiting')])).toBe('waiting');
      a.write(selected(rpc.id, behavior));
      a.write(selected(rpc.id, 'allow'));
      expect(await response).toEqual({ request_id: 'abcde', behavior });
    }
    await a.close();
  });

  for (const action of ['cancel', 'replace', 'idle', 'timeout', 'disconnect', 'invalid', 'cancelled', 'error']) {
    test(`${action} leaves the request unanswered`, async () => {
      const a = await adapter(action === 'timeout' ? ['--turn-timeout-s=0.5'] : []);
      a.write(prompt(a.sid));
      await a.api('GET', '/events');
      const response = fetch(`http://127.0.0.1:${a.port}/permission`, {
        method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: JSON.stringify(body),
      }).then(r => r.json()).catch(() => 'closed');
      const { id } = await a.next(m => m.method === 'session/request_permission');
      if (action === 'disconnect') {
        await a.close();
        expect(await response).toBe('closed');
        return;
      }
      if (action === 'cancel') a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
      if (action === 'replace') a.write(prompt(a.sid, 3));
      if (action === 'idle') {
        await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: 'ok' });
        await a.api('POST', '/idle');
      }
      if (action === 'invalid') a.write(selected(id, 'allow_always'));
      if (action === 'cancelled') a.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
      if (action === 'error') a.write({ ...selected(id, 'allow'), error: { code: -32601 } });
      expect(await response).toEqual({});
      a.write(selected(id, 'allow'));
      await a.close();
    });
  }
});

test.serial('confirmed closure, cancellation and distinct late output on an authorized contact', async () => {
  const a = await adapter(['--out-route=elsewhere', `--bridge-url=http://127.0.0.1:${bridge.port}`]);
  const chat_id = `acp:${a.sid}`;
  const poll = async (ack = '', wait = 2) => {
    const res = await fetch(`http://127.0.0.1:${a.port}/events?wait=${wait}`, {
      headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Lifecycle': '1', 'X-Relay-Closed': ack },
    });
    return (await res.json() as any).events;
  };
  const prompt = (id: number) => a.write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: a.sid, prompt: [] } });
  const send = async (args: object) => (await a.api('POST', '/send', { chat_id, ...args })).json() as Promise<any>;
  prompt(10);
  const [first] = await poll();
  expect(first.deferred).toBe(true);
  const final = { reply_to: first.message_id, text: 'done', final: true };
  for (const invalid of [{ reply_to: undefined }, { thread_id: 'thread' }, { files: [{}] }, { late: true }, { final: 'yes' }]) {
    expect(await send({ ...final, ...invalid })).toMatchObject({ error: 'invalid_final' });
  }
  expect(await send({ reply_to: first.message_id, text: 'checking' })).toMatchObject({ ok: true });
  expect(await poll('', 0)).toEqual([]);
  expect(await send(final)).toMatchObject({ ok: true });
  expect(await send(final)).toEqual({ ok: false, error: 'stale_reply' });
  const ended = [{ type: 'closed', chat_id, message_id: first.message_id, outcome: 'ended' }];
  expect(await poll()).toEqual(ended);
  expect(await poll()).toEqual(ended);
  expect(await poll(first.message_id, 0)).toEqual([]);
  await a.next(m => m.id === 10);
  const late = { reply_to: first.message_id, late: true, text: 'verified' };
  const before = bridgeCalls.length;
  expect(await send(late)).toEqual({ ok: false, error: 'wait' });
  expect(bridgeCalls.length).toBe(before);
  prompt(11);
  const [second] = await poll();
  expect(await send(final)).toEqual({ ok: false, error: 'stale_reply' });
  expect(bridgeCalls.length).toBe(before);
  expect(await poll('', 0)).toEqual([]);
  expect(a.lines.filter(m => m.method === 'session/update')).toHaveLength(2);
  prompt(12);
  const [closed, current] = await poll();
  expect(closed).toMatchObject({ outcome: 'cancelled', message_id: second.message_id });
  await poll(second.message_id, 0);
  expect(await send({ ...late, contact_id: second.message_id })).toMatchObject({ error: 'wait' });
  expect(await send({ ...late, contact_id: current.message_id })).toMatchObject({ ok: true });
  expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 0 });
  await send({ text: 'new answer' });
  a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: a.sid } });
  expect((await poll())[0]).toMatchObject({ outcome: 'cancelled', message_id: current.message_id });
  await poll(current.message_id, 0);
  await a.next(m => m.id === 12);
  const updates = a.lines.filter(m => m.method === 'session/update').map(m => m.params.update);
  expect(updates.map(u => u.content.text.trim())).toEqual(['checking', 'done', 'verified', 'new answer']);
  expect(updates.every(u => !!u.messageId)).toBe(true);
  expect(new Set(updates.map(u => u.messageId)).size).toBe(4);
  await a.close();
});

test('a timed out unanswered prompt cannot authorize a result when the poller disappears', async () => {
  const a = await adapter(['--turn-timeout-s=0.3']);
  const poll = async () => {
    const response = await fetch(`http://127.0.0.1:${a.port}/events?wait=2`, {
      headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Lifecycle': '1' },
    });
    return (await response.json() as any).events[0];
  };
  a.write({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: a.sid, prompt: [] } });
  const event = await poll();
  expect((await a.next(m => m.id === 20)).result.stopReason).toBe('end_turn');
  expect(await poll()).toMatchObject({ type: 'closed', message_id: event.message_id, outcome: 'cancelled' });
  await a.close();
});

for (const version of [1, 2]) for (const named of [true, false]) {
  test(`v${version} agent identity and fixed model option with name set: ${named}`, async () => {
    const a = await adapter(named ? ['--name=Test Agent'] : [], version);
    const info = (await a.next(m => m.id === 0)).result.agentInfo;
    expect(info.name).toBe('hermitd-relay-acp');
    expect(info.title).toBe(named ? 'Test Agent' : undefined);
    const identity = named ? { configOptions: [{
      [version === 2 ? 'configId' : 'id']: 'model', name: 'Agent', category: 'model', type: 'select',
      currentValue: 'agent', options: [{ value: 'agent', name: 'Test Agent' }],
    }] } : {};
    expect((await a.next(m => m.id === 1)).result).toEqual({ sessionId: a.sid, ...identity });
    for (const method of ['session/load', 'session/set_config_option', 'session/set_model']) {
      a.write({ jsonrpc: '2.0', id: method, method, params: { sessionId: a.sid, configId: 'model', value: 'agent' } });
      const response = await a.next(m => m.id === method);
      if (!named && method !== 'session/load') expect(response.error.code).toBe(-32601);
      else expect(response.result).toEqual(method === 'session/set_model' ? {} : identity);
    }
    await a.close();
    const b = await startAdapter(named ? ['--name=Test Agent'] : [], undefined, false, version);
    const params = { sessionId: a.sid, cwd: dir, replayFrom: { type: 'start' } };
    b.write({ jsonrpc: '2.0', id: 1, method: 'session/set_config_option', params: { ...params, configId: 'model', value: 'agent' } });
    if (version === 2) expect((await b.next(m => m.id === 1)).error.code).toBe(-32002);
    b.write({ jsonrpc: '2.0', id: 2, method: 'session/resume', params });
    const resume = await b.next(m => m.id === 2);
    if (version === 1) expect(resume.error.code).toBe(-32601);
    else {
      expect(resume.result).toEqual(identity);
      expect(b.lines.slice(-3)).toMatchObject([
        { params: { update: { sessionUpdate: 'replay_complete' } } },
        { params: { update: { state: 'idle' } } }, { id: 2 },
      ]);
      if (named) {
        const model = resume.result.configOptions.find((o: any) => o.configId === 'model');
        const value = model.options.find((o: any) => o.value === model.currentValue);
        expect(value.name).toBe('Test Agent');
      }
      b.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text: 'hello' }] } });
      const { messageId } = (await b.next(m => m.id === 3)).result;
      expect(await (await b.api('GET', '/events?wait=2')).json()).toMatchObject({ events: [{ message_id: messageId, text: 'hello' }] });
    }
    await b.close();
  });
}

test('menu discovery needs a supporting poll and translates only listed one-line commands', async () => {
  const a = await adapter();
  const poll = async () => (await (await fetch(`http://127.0.0.1:${a.port}/events?wait=0`, {
    headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Describe': '1' },
  })).json() as any).events;
  const chat_id = `acp:${a.sid}`;
  // The session opened before this first supporting poll is asked for now.
  expect(await poll()).toEqual([{ type: 'describe', chat_id, user_id: 'acp' }]);
  a.write({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: a.sid } });
  await a.next(m => m.id === 2);
  expect(await poll()).toEqual([{ type: 'describe', chat_id, user_id: 'acp' }]);
  const commands = [{ name: 'issues', description: 'Issues' }, { name: 'recall', description: 'Search', kind: 'skill' }];
  await a.api('POST', '/describe', { chat_id, commands });
  // The client gets standard entries; only chat commands become `!name`, skills stay typed text.
  expect((await a.next(m => m.method === 'session/update')).params).toEqual({
    sessionId: a.sid, update: { sessionUpdate: 'available_commands_update', availableCommands: [
      { name: 'issues', description: 'Issues' }, { name: 'recall', description: 'Search' }] },
  });
  let id = 3;
  for (const text of ['/issues open', '/recall last week', '/unknown x', '/issues open\nnext']) {
    a.write({ jsonrpc: '2.0', id: id++, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text }] } });
    const { events } = await (await a.api('GET', '/events?wait=2')).json() as any;
    expect(events[0].text).toBe(text === '/issues open' ? '!issues open' : text);
  }
  await a.close();
});

describe('a /name sent before the menu', () => {
  const start = async (text: string | undefined, version = 2, waitMs?: string) => {
    const a = await adapter([], version, waitMs);
    const chat_id = `acp:${a.sid}`;
    const poll = async (wait = 0, headers: Record<string, string> = { 'X-Relay-Describe': '1' }) => (await (await fetch(`http://127.0.0.1:${a.port}/events?wait=${wait}`, {
      headers: { authorization: `Bearer ${SECRET}`, ...headers },
    })).json() as any).events.map((e: any) => e.type ?? e.text);
    const describeMenu = (commands: object[]) => a.api('POST', '/describe', { chat_id, commands });
    let id = 10;
    const prompt = (text: string) => a.write({ jsonrpc: '2.0', id: id++, method: 'session/prompt', params: { sessionId: a.sid, prompt: [{ type: 'text', text }] } });
    // A later response on the same input stream proves earlier lines were processed.
    const settle = async () => { const sync = id++; a.write({ jsonrpc: '2.0', id: sync, method: 'authenticate' }); await a.next(m => m.id === sync); };
    if (text !== undefined) {
      prompt(text);
      await settle();
    }
    return { ...a, poll, describeMenu, prompt, settle };
  };
  const menu = [{ name: 'issues', description: 'Issues' }, { name: 'recall', description: 'Search', kind: 'skill' }];

  for (const version of [1, 2]) test(`v${version} waits for it, then runs as a command`, async () => {
    const a = await start('/issues open', version);
    expect(await a.poll()).toEqual(['describe']);
    expect(await a.poll()).toEqual([]);
    await a.describeMenu(menu);
    expect(await a.poll()).toEqual(['!issues open']);
    expect(await a.poll()).toEqual([]);
    await a.close();
  });

  for (const [version, method] of [[1, 'session/load'], [2, 'session/resume']] as const) test(`${method} waits for the refreshed menu`, async () => {
    const a = await start(undefined, version);
    expect(await a.poll()).toEqual(['describe']);
    await a.describeMenu([]);
    a.write({ jsonrpc: '2.0', id: 2, method, params: { sessionId: a.sid, cwd: dir, mcpServers: [] } });
    expect((await a.next(m => m.id === 2)).result).toBeDefined();
    a.prompt('/issues');
    await a.settle();
    expect(await a.poll()).toEqual(['describe']);
    await a.describeMenu(menu);
    expect(await a.poll()).toEqual(['!issues']);
    await a.close();
  });

  for (const version of [1, 2]) test(`v${version} script notices before and after pickup leave the question open`, async () => {
    const a = await start('question', version);
    const chat_id = `acp:${a.sid}`;
    const send = async (text: string, notice?: boolean) => {
      expect(await (await a.api('POST', '/send', { chat_id, text, notice })).json()).toMatchObject({ ok: true });
      await a.next(m => m.params?.update?.content?.text?.trim() === text);
    };
    const idle = async () => (await (await a.api('POST', '/idle', {})).json() as any).ended;
    await send('before', true);
    expect(await idle()).toBe(0);
    expect(await a.poll()).toContain('question');
    await send('after', true);
    expect(await idle()).toBe(0);
    await send('answer');
    expect(await idle()).toBe(1);
    await a.next(m => (m.result ?? m.params?.update)?.stopReason === 'end_turn');
    await a.close();
  });

  test('stays as typed when it is a skill, unknown or the menu is empty', async () => {
    for (const [text, commands] of [['/recall last week', menu], ['/unknown', menu], ['/issues', []]] as const) {
      const a = await start(text);
      expect(await a.poll()).toEqual(['describe']);
      await a.describeMenu([...commands]);
      expect(await a.poll()).toEqual([text]);
      await a.close();
    }
  });

  test('is delivered as typed after a limit counted from the first poll', async () => {
    const a = await start('/issues', 2, '700');
    await Bun.sleep(900);
    expect(await a.poll()).toEqual(['describe']);
    expect(await a.poll(5)).toEqual(['/issues']);
    await a.describeMenu(menu);
    expect(await a.poll()).toEqual([]);
    await a.close();
  });

  test('does not wait for a relay without menus, and other messages never wait', async () => {
    const old = await start('/issues');
    expect(await old.poll(0, {})).toEqual(['/issues']);
    await old.close();
    const a = await start('hello');
    expect((await a.poll()).sort()).toEqual(['describe', 'hello']);
    await a.close();
  });

  test('reaches a poll that was already open', async () => {
    for (const headers of [{}, { 'X-Relay-Describe': '1' }] as Record<string, string>[]) {
      const a = await start('hello', 2, '300');
      expect(await a.poll(0, headers)).toContain('hello');
      const open = a.poll(3, headers);
      await Bun.sleep(200);
      a.prompt('/issues');
      expect(await open).toEqual(['/issues']);
      await a.close();
    }
  });

  test('survives an unrelated message and the end of another turn', async () => {
    const a = await start('/issues');
    expect(await a.poll()).toEqual(['describe']);
    expect(await (await a.api('POST', '/send', { chat_id: `acp:${a.sid}`, text: 'notice' })).json()).toMatchObject({ ok: true });
    expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 0 });
    await a.describeMenu(menu);
    expect(await a.poll()).toEqual(['!issues']);
    // The command is with the agent now, but still has no answer of its own.
    expect(await (await a.api('POST', '/idle', {})).json()).toEqual({ ok: true, ended: 0 });
    await a.close();
  });

  test('ignores a poll whose relay has gone', async () => {
    const a = await start('hello');
    expect(await a.poll(0, {})).toEqual(['hello']);
    const gone = new AbortController();
    const dead = fetch(`http://127.0.0.1:${a.port}/events?wait=5`, { headers: { authorization: `Bearer ${SECRET}` }, signal: gone.signal }).catch(() => {});
    await Bun.sleep(200);
    gone.abort();
    await dead;
    await Bun.sleep(200);
    a.prompt('/issues');
    await a.settle();
    expect(await a.poll()).toEqual(['describe']);
    await a.describeMenu(menu);
    expect(await a.poll()).toEqual(['!issues']);
    await a.close();
  });

  test('is never delivered once cancelled, replaced or closed', async () => {
    for (const end of ['session/cancel', 'session/close', 'replace']) {
      const a = await start('/issues', 2, '300');
      expect(await a.poll()).toEqual(['describe']);
      if (end === 'replace') a.prompt('never mind');
      else a.write({ jsonrpc: '2.0', id: 5, method: end, params: { sessionId: a.sid } });
      await a.settle();
      await a.describeMenu(menu);
      await Bun.sleep(500);
      expect(await a.poll()).toEqual(end === 'replace' ? ['never mind'] : []);
      await a.close();
    }
  });
});

test('a session opened before the first lifecycle poll still gets its menu, and prompts in that batch survive', async () => {
  const a = await adapter();
  const poll = async () => {
    const res = await fetch(`http://127.0.0.1:${a.port}/events?wait=0`, {
      headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Describe': '1', 'X-Relay-Lifecycle': '1', 'X-Relay-Closed': '' },
    });
    expect(res.status).toBe(200);
    return (await res.json() as any).events;
  };
  a.write({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: a.sid } });
  await a.next(m => m.id === 2);
  a.write({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'other', prompt: [{ type: 'text', text: 'hello' }] } });
  await Bun.sleep(50);
  const events = await poll();
  expect(events.find((e: any) => e.type === 'describe')).toEqual({ type: 'describe', chat_id: `acp:${a.sid}`, user_id: 'acp' });
  expect(events.find((e: any) => e.chat_id === 'acp:other')?.text).toBe('hello');
  await a.close();
});

test('sender distinguishes idle from stale and retries only a pending wake', async () => {
  const state = fs.mkdtempSync(path.join(dir, 'wake-send-'));
  const got: any[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    got.push(await req.json());
    const error = ['no_open_turn_and_no_out_route', 'stale_reply', 'no_wake_turn'][got.length - 1];
    return Response.json({ ok: !error, error });
  } });
  try {
    fs.writeFileSync(path.join(state, 'secret'), SECRET);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
      feeders: [{ prefixes: ['chat:'], url: server.url.origin, secret_file: 'secret' }],
    }));
    const send = (env: Record<string, string>) => Bun.spawn([process.execPath, '--no-install', path.join(ROOT, 'send.ts')], {
      stdin: new Blob(['notice']), stderr: 'pipe',
      env: { PATH: process.env.PATH, CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: 'chat:one', ...env },
    }).exited;
    expect(await send({})).toBe(75);
    expect(await send({ HERMIT_REPLY_TO: 'old', HERMIT_FINAL: '1' })).toBe(1);
    expect(got[1]).toMatchObject({ reply_to: 'old', final: true });
    expect(await send({ RELAY_WAKE_TOKEN: 'abcdefgh' })).toBe(0);
    expect(got.slice(1).every(b => !('notice' in b))).toBe(true);
    expect(got.slice(2).map(b => b.wake)).toEqual(['abcdefgh', 'abcdefgh']);
  } finally { server.stop(true); }
});

test('a wake attempt cut off by the wait deadline exits 75', async () => {
  const state = fs.mkdtempSync(path.join(dir, 'wake-slow-'));
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    fs.writeFileSync(path.join(state, 'secret'), SECRET);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
      feeders: [{ prefixes: ['chat:'], url: server.url.origin, secret_file: 'secret' }],
    }));
    const started = performance.now();
    const code = await Bun.spawn([process.execPath, '--no-install', path.join(ROOT, 'send.ts')], {
      stdin: new Blob(['notice']), stderr: 'pipe',
      env: { PATH: process.env.PATH, CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: 'chat:one', RELAY_WAKE_TOKEN: 'abcdefgh', RELAY_WAKE_WAIT_S: '1' },
    }).exited;
    expect(code).toBe(75);
    expect(performance.now() - started).toBeLessThan(5000);
  } finally { server.stop(true); }
});

test('wake turns accept one matching notice and stay invisible to normal routing', async () => {
  const a = await adapter(['--command-envelope=@request', '--command-preamble=Automation']);
  const chat_id = `acp:${a.sid}`;
  const wake = 'token_123';
  a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: a.sid, prompt: [{ type: 'text', text: `<request>Automation\n!relay-wake ${wake}</request>` }],
  } });
  a.write({ jsonrpc: '2.0', id: 3, method: 'authenticate' });
  await a.next(m => m.id === 3);
  const post = async (route: string, body: object) => (await a.api('POST', route, body)).json();
  const send = (token?: string) => post('/send', { chat_id, text: 'notice', wake: token });
  expect(await (await a.api('GET', '/events?wait=0')).json()).toEqual({ events: [] });
  expect(await (await a.api('GET', '/status')).json()).toMatchObject({ open_turns: 0 });
  expect(await post('/permission', { user_id: 'acp', request_id: 'abcde' })).toEqual({});
  expect(await post('/idle', {})).toEqual({ ok: true, ended: 0 });
  expect(await send()).toMatchObject({ error: 'no_open_turn_and_no_out_route' });
  expect(await send('bad_token')).toEqual({ ok: false, error: 'no_wake_turn' });
  expect(await send(wake)).toMatchObject({ ok: true });
  expect((await a.next(m => m.id === 2)).result.stopReason).toBe('end_turn');
  expect(await send(wake)).toEqual({ ok: false, error: 'no_wake_turn' });
  expect(a.lines.filter(m => m.method === 'session/update')).toHaveLength(1);
  await a.close();
});

test('an unclaimed bare wake times out without an event', async () => {
  const a = await adapter(['--wake-timeout-s=0.1']);
  a.write({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {
    sessionId: a.sid, prompt: [{ type: 'text', text: '!relay-wake abcdefgh' }],
  } });
  expect((await a.next(m => m.id === 2)).result.stopReason).toBe('cancelled');
  expect(await (await a.api('GET', '/events?wait=0')).json()).toEqual({ events: [] });
  await a.close();
});

for (const version of [1, 2]) test(`v${version} delivers independent messages across cancellation without answering the next prompt`, async () => {
  const a = await adapter([], version);
  const sessionId = a.sid;
  const chat_id = 'acp:' + sessionId;
  const poll = async (id: number, closed = '') => {
    a.write({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [] } });
    const res = await fetch(`http://127.0.0.1:${a.port}/events?wait=2`, {
      headers: { authorization: `Bearer ${SECRET}`, 'X-Relay-Lifecycle': '1', 'X-Relay-Messages': '1', 'X-Relay-Closed': closed },
    });
    const { events } = await res.json() as any;
    return events.find((e: any) => e.conversation_messages).message_id;
  };
  const post = async (route: string, args: object) => (await a.api('POST', route, { chat_id, ...args })).json() as Promise<any>;
  const reply_to = await poll(2);
  a.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  await a.next(m => m.result?.stopReason === 'cancelled' || m.params?.update?.stopReason === 'cancelled');
  const item = { text: 'outcome', delivery_id: '1'.repeat(64) };
  expect(await post('/publish', { ...item, reply_to })).toMatchObject({ ok: false, error: 'invalid_publication' });
  expect((await post('/publish', item)).ok).toBe(version === 2);
  const contact_id = await poll(3, reply_to);
  for (const digit of ['2', '3']) expect(await post('/publish', { ...item, contact_id, delivery_id: digit.repeat(64) })).toMatchObject({ ok: true });
  expect(await post('/idle', {})).toMatchObject({ ended: 0 });
  await a.next(m => m.params?.update?.messageId === 'publication-' + '3'.repeat(64));
  const ids = a.lines.filter(m => m.params?.update?.sessionUpdate === 'agent_message_chunk').map(m => m.params.update.messageId);
  expect(new Set(ids).size).toBe(version === 2 ? 3 : 2);
  await a.close();
});
