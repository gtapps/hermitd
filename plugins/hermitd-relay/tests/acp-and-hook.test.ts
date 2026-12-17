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

const bridgeCalls: any[] = [];
const bridge = Bun.serve({ port: 0, async fetch(req) {
  if (req.headers.get('authorization') !== `Bearer ${SECRET}`) return new Response(null, { status: 401 });
  bridgeCalls.push({ route: new URL(req.url).pathname, body: await req.json() });
  return Response.json({ ok: true, message_id: '$via-gateway' });
} });
cleanup.push(() => bridge.stop(true));

async function freePort() {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const p = s.port;
  s.stop(true);
  return p;
}

async function startAdapter(extra: string[] = [], bindPort?: number, shortRetry = false) {
  const port = bindPort ?? await freePort();
  const proc = Bun.spawn(['node', path.join(ROOT, 'acp/hermit-acp.mjs'), `--secret-file=${secretFile}`, `--port=${port}`, `--media-dir=${path.join(dir, 'media')}`, ...extra],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HERMITD_RELAY_TEST_BIND_ATTEMPTS: shortRetry ? '2' : undefined } });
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
  const api = async (method: string, route: string, body?: object) => {
    for (let i = 0; i < 100; i++) {
      try {
        return await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { authorization: `Bearer ${SECRET}` }, body: body ? JSON.stringify(body) : undefined });
      } catch { await Bun.sleep(20); }
    }
    throw new Error('adapter API never came up');
  };
  write({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: 1 } });
  await next((m) => m.id === 0);
  const close = async () => {
    await proc.stdin.end();
    return proc.exited;
  };
  return { write, next, api, lines, port, close, proc, drained };
}

async function adapter(extra: string[] = []) {
  const a = await startAdapter(extra);
  a.write({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir, mcpServers: [] } });
  const sid = (await a.next((m) => m.id === 1)).result.sessionId as string;
  return { ...a, sid };
}

describe('ACP adapter', () => {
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

  test('a short probe releases the port before the queued turn starts timing out', async () => {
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

  test('session/load after restart continues the original chat', async () => {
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
    expect(await late.exited).toBe(1);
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

  test('with an out-route, messages outside a turn and files go through the bridge', async () => {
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
    expect(await (await a.api('GET', '/status')).json() as any).toMatchObject({ ok: true, kind: 'acp', out_route: true });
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
    expect(got).toEqual([{ chat_id: 'matrix:room:!a', text: 'watchdog: restarted', thread_id: 't1' }]);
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
