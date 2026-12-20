// The relay channel as a real stdio process against a fake feeder.
//
// Usage: bun run test hermitd-relay   (from the repo root)

import { describe, test, expect, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.resolve(import.meta.dir, '../server.ts');
const SECRET = 'test-secret-0123456789';
const cleanup: (() => void)[] = [];
afterAll(() => { for (const c of cleanup) c(); });

interface FakeFeeder {
  url: string;
  calls: { route: string; auth: string | null; body: any }[];
  push: (ev: object) => void;
  status: { body: object };
}

function fakeFeeder(permissionAnswer?: object, late?: () => Response, sendAnswer?: object): FakeFeeder {
  const pending: object[] = [];
  const calls: FakeFeeder['calls'] = [];
  const status = { body: { ok: true, kind: 'fake' } as object };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');
      if (auth !== `Bearer ${SECRET}`) return new Response(null, { status: 401 });
      const route = `${req.method} ${url.pathname}`;
      const body: any = req.method === 'POST' ? await req.json() : null;
      if (route !== 'GET /events' && route !== 'GET /status') calls.push({ route, auth, body });
      if (route === 'GET /events') {
        for (let i = 0; i < 20 && !pending.length; i++) await Bun.sleep(25);
        return Response.json({ events: req.signal.aborted ? [] : pending.splice(0) });
      }
      if (route === 'GET /status') return Response.json(status.body);
      if (route === 'POST /describe') return Response.json({ ok: true });
      if (route === 'POST /permission') return Response.json(permissionAnswer ?? {});
      if (route === 'POST /accept') return Response.json({ ok: true, binding: body.binding });
      if ((route === 'POST /send' || route === 'POST /publish') && body.late && late) return late();
      if (route === 'POST /send') return Response.json(sendAnswer ?? { ok: true, message_id: 'm-1' });
      if (route === 'POST /edit' || route === 'POST /react') return Response.json({ ok: true });
      if (route === 'GET /attachment') return new Response('PNGDATA');
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls, push: (ev) => pending.push(ev), status };
}

function setup(feeders: { url: string; prefixes: string[]; native_permission_user?: string; allowed_users?: string[] }[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'secret'), SECRET);
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({
    feeders: feeders.map((f) => ({ ...f, secret_file: 'secret' })),
    allowed_users: ['@alice:x'],
    permission_chats: ['chat:room:perm'],
  }));
  const project = path.join(dir, 'project');
  const bin = path.join(project, '.hermit', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const alerts = path.join(dir, 'alerts.log');
  fs.writeFileSync(path.join(bin, 'hermitd-run'), `#!/bin/sh
if [ "$1" = chat-command-list ]; then
  echo "$@" >> "${alerts}"
  [ "$8" = chat:fail ] && exit 1
  echo '{"commands":[{"name":"issues","description":"Issues"}]}'
  exit 0
fi
echo "$@" >> "${alerts}"\ncat >> "${alerts}"\necho >> "${alerts}"\n`, { mode: 0o755 });
  return { state, project, alerts };
}

/**
 * Starts the server under a parent shell whose command line plays a `claude` launched with the
 * relay in its channel flag. The trailing `; :` keeps the shell alive as the parent.
 */
function channel(env: Record<string, string>, stderr: 'ignore' | ReturnType<typeof Bun.file> = 'ignore') {
  const proc = Bun.spawn(['sh', '-c', `"${process.execPath}" "${SERVER}"; :`, 'claude', '--channels', 'plugin:hermitd-relay@hermitd'], { stdin: 'pipe', stdout: 'pipe', stderr, env: { PATH: process.env.PATH ?? '', HOME: os.tmpdir(), ...env } });
  cleanup.push(() => proc.kill());
  const lines: any[] = [];
  (async () => {
    let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buf += decoder.decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    }
  })();
  const write = (m: object) => { (proc.stdin as any).write(JSON.stringify(m) + '\n'); (proc.stdin as any).flush(); };
  const next = async (match: (m: any) => boolean, ms = 5000) => {
    for (let t = 0; t < ms; t += 20) { const f = lines.find(match); if (f) return f; await Bun.sleep(20); }
    throw new Error('timed out waiting for a message');
  };
  let id = 0;
  const call = async (name: string, args: object) => {
    const rid = ++id;
    write({ jsonrpc: '2.0', id: rid, method: 'tools/call', params: { name, arguments: args } });
    return (await next((m) => m.id === rid)).result.content[0].text as string;
  };
  const init = async () => {
    write({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const r = await next((m) => m.id === 0);
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  };
  return { write, next, call, init, lines, close: async () => { await proc.stdin.end(); await proc.exited; } };
}

describe('relay channel', () => {
  test('declares the channel and permission capabilities', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    const r = await c.init();
    expect(r.result.capabilities.experimental).toEqual({ 'claude/channel': {}, 'claude/channel/permission': {} });
  });

  test('emits events from allowed senders only, with thread and attachments', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    f.push({ chat_id: 'chat:room:a', message_id: 'e1', user_id: '@mallory:x', user: 'mallory', text: 'let me in' });
    f.push({ chat_id: 'chat:room:a', message_id: 'e2', user_id: '@alice:x', user: 'alice', text: 'hi', thread_id: 't1', attachments: [{ id: 'att1', name: 'a.png' }] });
    const ev = await c.next((m) => m.method === 'notifications/claude/channel');
    expect(ev.params.content).toBe('hi');
    expect(ev.params.meta).toMatchObject({ chat_id: 'chat:room:a', message_id: 'e2', user_id: '@alice:x', user: 'alice', thread_id: 't1', attachment_ids: '0.att1' });
    await Bun.sleep(200);
    expect(c.lines.filter((m) => m.method === 'notifications/claude/channel')).toHaveLength(1);
    const file = await c.call('download_attachment', { attachment_id: '0.att1' });
    expect(fs.readFileSync(file, 'utf8')).toBe('PNGDATA');
  });

  test('native permissions require an allowed sender and a matching structured decision', async () => {
    const native = fakeFeeder({ request_id: 'abcde', behavior: 'deny' });
    const blocked = fakeFeeder();
    const text = fakeFeeder();
    const { state, project } = setup([
      { url: native.url, prefixes: ['native:'], native_permission_user: '@alice:x' },
      { url: blocked.url, prefixes: ['blocked:'], native_permission_user: '@alice:x', allowed_users: [] },
      { url: text.url, prefixes: ['chat:'] },
    ]);
    const warnings = Bun.file(path.join(state, 'warnings.log'));
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project }, warnings);
    await c.init();
    const params = { request_id: 'abcde', tool_name: 'Read', description: 'inspect', input_preview: 'file' };
    const method = 'notifications/claude/channel/permission';
    c.write({ jsonrpc: '2.0', method: method + '_request', params });
    expect((await c.next(m => m.method === method)).params).toEqual({ request_id: 'abcde', behavior: 'deny' });
    expect(native.calls[0]).toMatchObject({ route: 'POST /permission', body: { ...params, user_id: '@alice:x' } });
    c.write({ jsonrpc: '2.0', method: method + '_request', params: { ...params, request_id: 'fghij' } });
    native.push({ chat_id: 'native:a', message_id: '1', user_id: '@alice:x', text: 'yes fghij' });
    await c.next(m => m.params?.content === 'yes fghij');
    await Bun.sleep(100);
    expect(await warnings.text()).toContain('feeders[1].native_permission_user is missing from allowed_users');
    expect(blocked.calls).toHaveLength(0);
    expect(native.calls).toHaveLength(2);
    expect(text.calls.map(call => call.route)).toEqual(['POST /send', 'POST /send']);
    expect(c.lines.filter(m => m.method === method)).toHaveLength(1);
  });

  test('a permission reply from an allowed sender becomes a permission notification', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    c.write({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: { request_id: 'abcde', tool_name: 'Bash', description: 'run ls', input_preview: '{"command":"ls"}' } });
    for (let i = 0; i < 100 && !f.calls.some((x) => x.route === 'POST /send'); i++) await Bun.sleep(20);
    expect(f.calls.find((x) => x.route === 'POST /send')?.body).toMatchObject({ chat_id: 'chat:room:perm' });
    expect(f.calls.find((x) => x.route === 'POST /send')?.body.text).toContain('yes abcde / no abcde');
    f.push({ chat_id: 'chat:room:perm', message_id: 'e3', user_id: '@mallory:x', text: 'yes abcde' });
    f.push({ chat_id: 'chat:room:perm', message_id: 'e4', user_id: '@alice:x', text: 'YES ABCDE' });
    const p = await c.next((m) => m.method === 'notifications/claude/channel/permission');
    expect(p.params).toEqual({ request_id: 'abcde', behavior: 'allow' });
    await Bun.sleep(200);
    expect(c.lines.filter((m) => m.method === 'notifications/claude/channel/permission')).toHaveLength(1);
  });

  test('tools route by chat_id prefix and pass the secret', async () => {
    const a = fakeFeeder();
    const b = fakeFeeder();
    const { state, project } = setup([{ url: a.url, prefixes: ['matrix:'] }, { url: b.url, prefixes: ['acp:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    expect(await c.call('reply', { chat_id: 'acp:s1', text: 'to acp' })).toBe('sent (message_id: m-1)');
    expect(await c.call('edit_message', { chat_id: 'matrix:room:x', message_id: 'm-1', text: 'edited' })).toBe('edited');
    expect(await c.call('react', { chat_id: 'matrix:room:x', message_id: 'm-1', emoji: '👍' })).toBe('reacted');
    expect(b.calls.map((x) => x.route)).toEqual(['POST /send']);
    expect(a.calls.map((x) => x.route)).toEqual(['POST /edit', 'POST /react']);
    expect(await c.call('reply', { chat_id: 'irc:#x', text: 'nowhere' })).toBe('no feeder for chat_id irc:#x');
  });

  test('a direct feeder receives a targeted acknowledgment without lifecycle flags', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['matrix:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    const chat_id = 'matrix:room:x';
    f.push({ chat_id, message_id: 'direct', user_id: '@alice:x', text: 'request' });
    await c.next(m => m.params?.meta?.message_id === 'direct');
    const ack = { chat_id, reply_to: 'direct', text: 'checking' };
    expect(await c.call('reply', { ...ack, final: true })).toContain('sent');
    const threaded = { ...ack, thread_id: 't-root' };
    expect(await c.call('reply', { ...threaded, final: true })).toContain('sent');
    const file = path.join(project, 'result.txt');
    fs.writeFileSync(file, 'ok');
    expect(await c.call('reply', { ...threaded, text: '', files: [file], final: true })).toContain('sent');
    expect(f.calls.map(call => call.body)).toEqual([
      { ...ack, files: [] },
      { ...threaded, files: [] },
      { ...threaded, text: '', files: [{ name: 'result.txt', data_b64: 'b2s=' }] },
    ]);
    await c.close();
  });

  test('reply distinguishes a rejected send from a refused connection', async () => {
    const feeder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ ok: false, error: 'declined' }) });
    cleanup.push(() => feeder.stop(true));
    const { state, project } = setup([{ url: `http://127.0.0.1:${feeder.port}`, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    const reply = async (id: number) => {
      c.write({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'reply', arguments: { chat_id: 'chat:x', text: 'late' } } });
      return (await c.next((m) => m.id === id)).result;
    };
    expect((await reply(11)).content[0].text).toBe('send failed: declined');
    await feeder.stop(true);
    const refused = await reply(12);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('ECONNREFUSED');
    expect(JSON.parse(await c.call('relay_status', {}))[0].reachable).toBe(false);
  });

  test('a failed feeder self-check alerts the operator once, through the core verb', async () => {
    const f = fakeFeeder();
    f.status.body = { ok: false, kind: 'openclaw', checks: { gateway_client: false } };
    const { state, project, alerts } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, RELAY_STATUS_INTERVAL_MS: '100' });
    await c.init();
    for (let i = 0; i < 100 && !fs.existsSync(alerts); i++) await Bun.sleep(20);
    await Bun.sleep(400);
    const log = fs.readFileSync(alerts, 'utf8');
    expect(log).toContain(`channel-send ${path.join(project, '.hermit')} --tier maintainer -`);
    expect(log).toContain('failed its self-check');
    expect(log.match(/failed its self-check/g)).toHaveLength(1);
    const status = JSON.parse(await c.call('relay_status', {}));
    expect(status[0]).toMatchObject({ reachable: true, ok: false });
  });

  test('per-feeder senders, configured permission words, and feeder secrets never sent', async () => {
    const a = fakeFeeder();
    const b = fakeFeeder();
    const { state, project } = setup([{ url: a.url, prefixes: ['matrix:'] }, { url: b.url, prefixes: ['tg:'] }]);
    const cfg = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
    cfg.feeders[1].allowed_users = ['42'];
    cfg.permission_words = { allow: ['sim'], deny: ['não'] };
    cfg.permission_chats = ['tg:7'];
    // The secret lives outside the state folder, as a mounted file would.
    const outside = path.join(path.dirname(state), 'mounted.secret');
    fs.renameSync(path.join(state, 'secret'), outside);
    for (const f of cfg.feeders) f.secret_file = outside;
    const alias = path.join(path.dirname(state), 'alias');
    fs.symlinkSync(outside, alias);
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify(cfg));
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    a.push({ chat_id: 'matrix:room:a', message_id: 'e1', user_id: '42', text: 'same id, other platform' });
    b.push({ chat_id: 'tg:7', message_id: 'e2', user_id: '@alice:x', text: 'global user, scoped feeder' });
    b.push({ chat_id: 'tg:7', message_id: 'e3', user_id: '42', text: 'NÃO abcde' });
    const p = await c.next((m) => m.method === 'notifications/claude/channel/permission');
    expect(p.params).toEqual({ request_id: 'abcde', behavior: 'deny' });
    await Bun.sleep(200);
    expect(c.lines.filter((m) => m.method === 'notifications/claude/channel')).toHaveLength(0);
    c.write({ jsonrpc: '2.0', method: 'notifications/claude/channel/permission_request', params: { request_id: 'fghij', tool_name: 'Bash', description: 'x', input_preview: '{}' } });
    for (let i = 0; i < 100 && !b.calls.some((x) => x.route === 'POST /send'); i++) await Bun.sleep(20);
    expect(b.calls.find((x) => x.route === 'POST /send')?.body.text).toContain('sim fghij / não fghij');
    expect(await c.call('reply', { chat_id: 'matrix:room:a', text: 'x', files: [alias] })).toContain('refusing to send');
  });

  test('without a config it stays idle and says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-empty-'));
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const c = channel({ RELAY_STATE_DIR: dir, CLAUDE_PROJECT_DIR: dir });
    await c.init();
    expect(await c.call('reply', { chat_id: 'x:y', text: 'hi' })).toContain('relay not configured');
  });
});

test('one reply tool holds a closed result across restart and flushes only on authorized contact', async () => {
  let wait = true;
  const f = fakeFeeder(undefined, () => Response.json(wait ? { ok: false, error: 'wait' } : { ok: true }));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  const c = channel(env);
  await c.init();
  c.write({ jsonrpc: '2.0', id: 100, method: 'tools/list' });
  const tools = (await c.next(m => m.id === 100)).result.tools;
  expect(tools.map((t: any) => t.name)).not.toContain('submit_result');
  const replyTool = tools.find((t: any) => t.name === 'reply');
  const { description } = replyTool;
  expect(replyTool.inputSchema.properties.final).toEqual({ type: 'boolean' });
  expect(description.length).toBeLessThan(240);
  expect(description).toContain('inbound message_id');
  expect(description).not.toMatch(/stale_reply|pending|uncertain/);
  const ev = { chat_id: 'chat:A', user_id: '@alice:x', deferred: true, text: 'request' };
  f.push({ ...ev, message_id: 'a1' });
  f.push({ type: 'closed', chat_id: ev.chat_id, message_id: 'a1', outcome: 'ended' });
  f.push({ ...ev, message_id: 'a2' });
  f.push({ type: 'closed', chat_id: ev.chat_id, message_id: 'a2', outcome: 'cancelled' });
  f.push({ ...ev, chat_id: 'chat:B', message_id: 'b1' });
  await c.next(m => m.params?.meta?.message_id === 'b1');
  const reply = { chat_id: ev.chat_id, reply_to: 'a1', text: 'verified' };
  expect(await c.call('reply', { ...reply, chat_id: 'chat:B' })).toContain('wrong_destination');
  expect(await c.call('reply', { ...reply, reply_to: 'a2' })).toMatch(/cancelled.*not saved.*cannot deliver/);
  expect(await c.call('reply', { ...reply, text: 'checking', final: true })).toMatch(/inactive_final.*Do not retry.*actual result/);
  for (const invalid of [{ final: 1 }, { reply_to: '' }, { files: ['/missing'] }, { text: ' ' }, { thread_id: 'thread' }]) {
    expect(await c.call('reply', { ...reply, final: true, ...invalid })).toContain('invalid_final');
  }
  expect(await c.call('reply', reply)).toMatch(/^pending.*saved.*next message.*Do not resend/);
  expect(await c.call('reply', reply)).toMatch(/^pending.*saved.*next message.*Do not resend/);
  expect(await c.call('reply', { ...reply, text: 'changed' })).toBe('send failed: result_conflict. That message already has its one result, so this text was not saved.');
  expect(f.calls.splice(0).map(call => call.body)).toEqual([{ ...reply, late: true }]);
  await c.close();
  const file = path.join(state, fs.readdirSync(state).find(name => name.endsWith('.sqlite'))!);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const old = new Database(file);
  old.run("UPDATE replies SET created = unixepoch('now', '-31 days')");
  old.close();
  const resumed = channel(env);
  await resumed.init();
  f.push({ ...ev, message_id: 'a3', user_id: 'blocked' });
  f.push({ ...ev, message_id: 'a4', text: 'yes abcde' });
  f.push({ ...ev, message_id: 'b2', chat_id: 'chat:B' });
  f.push({ ...ev, message_id: 'a5' });
  await resumed.next(m => m.params?.meta?.message_id === 'a5');
  const sends = () => f.calls.filter(c => c.route === 'POST /send').map(c => c.body);
  expect(sends()).toEqual([{ ...reply, late: true, contact_id: 'a5' }]);
  wait = false;
  f.push({ ...ev, message_id: 'a6' });
  await resumed.next(m => m.params?.meta?.message_id === 'a6');
  expect(await resumed.call('reply', reply)).toBe('sent');
  expect(sends()).toHaveLength(2);
  expect(sends()[1].contact_id).toBe('a6');
  await resumed.close();
  const reopened = new Database(file);
  expect(reopened.query("SELECT origin FROM replies WHERE origin IN ('a1','a2')").values()).toEqual([['a1']]);
  reopened.close();
});

test('a late send with a lost receipt stays uncertain across contacts', async () => {
  const f = fakeFeeder(undefined, () => new Response('broken'));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const chat_id = 'chat:A';
  const event = { chat_id, user_id: '@alice:x', deferred: true, text: 'hello' };
  f.push({ ...event, message_id: 'aa' });
  f.push({ type: 'closed', chat_id, message_id: 'aa', outcome: 'ended' });
  f.push({ ...event, message_id: 'bb' });
  await c.next(m => m.params?.meta?.message_id === 'bb');
  const result = { chat_id, reply_to: 'aa', text: 'done' };
  expect(await c.call('reply', result)).toMatch(/^uncertain.*could not be confirmed.*Do not resend/);
  f.push({ ...event, message_id: 'cc' });
  await c.next(m => m.params?.meta?.message_id === 'cc');
  expect(await c.call('reply', result)).toMatch(/^uncertain.*could not be confirmed.*Do not resend/);
  expect(f.calls).toHaveLength(1);
  await c.close();
});

test('a corrupt deferred store cannot block the active prompt or reroute older replies', async () => {
  const f = fakeFeeder();
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  const chat_id = 'chat:A';
  const event = { chat_id, user_id: '@alice:x', deferred: true, text: 'request' };
  const first = channel(env);
  await first.init();
  f.push({ ...event, message_id: 'old' });
  await first.next(m => m.params?.meta?.message_id === 'old');
  await first.close();
  const file = path.join(state, fs.readdirSync(state).find(name => name.endsWith('.sqlite'))!);
  fs.writeFileSync(file, 'invalid database');
  const current = channel(env);
  await current.init();
  f.push({ ...event, message_id: 'now' });
  await current.next(m => m.params?.meta?.message_id === 'now');
  expect(await current.call('reply', { chat_id, reply_to: 'now', text: 'answer' })).toContain('sent');
  expect(await current.call('reply', { chat_id, reply_to: 'old', text: 'late' })).not.toContain('sent');
  expect(f.calls.map(c => c.body.reply_to)).toEqual(['now']);
  await current.close();
});

test('malformed closure IDs do not poison subsequent polls', async () => {
  const f = fakeFeeder();
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const event = { chat_id: 'chat:A', user_id: '@alice:x', text: 'request' };
  for (const message_id of ['x'.repeat(20000), '\ud800']) {
    f.push({ type: 'closed', chat_id: event.chat_id, message_id, outcome: 'ended' });
  }
  f.push({ ...event, message_id: 'first' });
  await c.next(m => m.params?.meta?.message_id === 'first');
  f.push({ ...event, message_id: 'next' });
  await c.next(m => m.params?.meta?.message_id === 'next');
  await c.close();
});

test('a definitively failed late result still refuses different text as a conflict', async () => {
  const f = fakeFeeder(undefined, () => Response.json({ ok: false, error: 'declined' }));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const ev = { chat_id: 'chat:A', user_id: '@alice:x', deferred: true, text: 'request' };
  f.push({ ...ev, message_id: 'a1' });
  f.push({ type: 'closed', chat_id: ev.chat_id, message_id: 'a1', outcome: 'ended' });
  f.push({ ...ev, chat_id: 'chat:B', message_id: 'b1' });
  await c.next(m => m.params?.meta?.message_id === 'b1');
  const reply = { chat_id: ev.chat_id, reply_to: 'a1', text: 'verified' };
  expect(await c.call('reply', reply)).toBe('failed');
  expect(await c.call('reply', { ...reply, text: 'changed' })).toMatch(/^send failed: result_conflict.*not saved/);
  await c.close();
});

test('a late send without contact echoes only safe route tokens and never flushes again', async () => {
  for (const via of ['gateway_send', 'unsafe text', 'a'.repeat(33)]) {
    const f = fakeFeeder(undefined, () => Response.json({ ok: true, via }));
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    const ev = { chat_id: 'chat:A', user_id: '@alice:x', deferred: true, text: 'request' };
    f.push({ ...ev, message_id: 'a1' });
    f.push({ type: 'closed', chat_id: ev.chat_id, message_id: 'a1', outcome: 'ended' });
    f.push({ ...ev, chat_id: 'chat:B', message_id: 'b1' });
    await c.next(m => m.params?.meta?.message_id === 'b1');
    const reply = { chat_id: ev.chat_id, reply_to: 'a1', text: 'verified' };
    expect(await c.call('reply', reply)).toBe(via === 'gateway_send' ? 'sent (via: gateway_send)' : 'sent');
    expect(await c.call('reply', { ...reply, text: 'changed' })).toMatch(/^send failed: result_conflict.*not saved/);
    f.push({ ...ev, message_id: 'a2' });
    await c.next(m => m.params?.meta?.message_id === 'a2');
    expect(f.calls.map(call => call.body)).toEqual([{ ...reply, late: true }]);
    await c.close();
  }
});

test('stale replies advise one targeted retry', async () => {
  const f = fakeFeeder(undefined, undefined, { ok: false, error: 'stale_reply' });
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  expect(await c.call('reply', { chat_id: 'chat:A', reply_to: 'old', text: 'result' }))
    .toMatch(/^send failed: stale_reply.*no longer open.*once more.*same text and reply_to.*stop/);
  await c.close();
});

test('describe checks admission, caches the menu and answers failures with no commands', async () => {
  const f = fakeFeeder();
  const { state, project, alerts } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  f.push({ type: 'describe', chat_id: 'chat:private', user_id: '@mallory:x' });
  for (const chat_id of ['chat:a', 'chat:a', 'chat:fail']) f.push({ type: 'describe', chat_id, user_id: '@alice:x' });
  f.push({ chat_id: 'chat:a', message_id: 'end', user_id: '@alice:x', text: 'ready' });
  await c.next(m => m.params?.content === 'ready');
  const posted = () => f.calls.filter(c => c.route === 'POST /describe').map(c => c.body);
  for (let i = 0; i < 250 && posted().length < 3; i++) await Bun.sleep(20);
  const menu = { chat_id: 'chat:a', commands: [{ name: 'issues', description: 'Issues' }] };
  expect(posted().sort((a, b) => a.chat_id.localeCompare(b.chat_id)))
    .toEqual([menu, menu, { chat_id: 'chat:fail', commands: [] }]);
  expect(fs.readFileSync(alerts, 'utf8').trim().split('\n')).toHaveLength(2);
  expect(c.lines.filter(m => m.method === 'notifications/claude/channel')).toHaveLength(1);
});

test('a final MCP acknowledgement permits one distinct result during a new unanswered prompt', async () => {
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${reservation.port}`;
  const port = reservation.port;
  await reservation.stop(true);
  const { state, project } = setup([{ url, prefixes: ['acp:'], allowed_users: ['acp'] }]);
  const proc = Bun.spawn(['node', path.resolve(import.meta.dir, '../acp/hermit-acp.mjs'),
    `--port=${port}`, `--secret-file=${state}/secret`], { stdin: 'pipe', stdout: 'pipe' });
  cleanup.push(() => proc.kill());
  const write = (id: number, method: string, params: object) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    proc.stdin.flush();
  };
  const output = new Response(proc.stdout).text();
  let c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const sessionId = 'example';
  write(1, 'initialize', { protocolVersion: 2 });
  write(2, 'session/load', { sessionId, cwd: project });
  const prompt = async (id: number, text: string) => {
    write(id, 'session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    const { meta } = (await c.next(m => m.params?.content === text)).params;
    return { chat_id: meta.chat_id, reply_to: meta.message_id };
  };
  const first = await prompt(3, 'begin');
  for (const invalid of [{ thread_id: 't-root' }, { files: ['/missing'] }, { text: '' }]) {
    expect(await c.call('reply', { ...first, text: 'checking', final: true, ...invalid })).toContain('invalid_final');
  }
  expect(await c.call('reply', { ...first, text: 'progress', final: false })).toContain('sent');
  // The adapter and its prompt survive a relay restart.
  await c.close();
  c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  expect(await c.call('reply', { ...first, text: 'checking', final: true })).toContain('sent');
  const second = await prompt(4, 'follow up');
  const result = { ...first, text: 'verified' };
  expect(await c.call('reply', result)).toBe('sent');
  expect(await c.call('reply', result)).toBe('sent');
  const idle = () => fetch(url + '/idle', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: '{}' }).then(r => r.json());
  expect(await Promise.all([idle(), idle()])).toEqual([{ ok: true, ended: 0 }, { ok: true, ended: 0 }]);
  expect(await c.call('reply', { ...second, text: 'answer', final: true })).toContain('sent');
  await c.close();
  await proc.stdin.end();
  const updates = (await output).trim().split('\n').map(line => JSON.parse(line).params?.update)
    .filter(u => u?.sessionUpdate === 'agent_message_chunk');
  expect(updates.map(u => u.content.text.trim())).toEqual(['progress', 'checking', 'verified', 'answer']);
  expect(updates[2].messageId).toBe(`result-${first.reply_to}`);
});

test('accepted work survives interruption, restart and offline delivery without consuming the next prompt', async () => {
  let mode = 'wait';
  const f = fakeFeeder(undefined, () => mode === 'lost' ? new Response('broken') :
    Response.json(mode === 'wait' ? { ok: false, error: 'wait' } : { ok: true }));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  const runner = path.join(project, '.hermit/bin/hermitd-run');
  const task = path.join(project, 'snapshot');
  fs.writeFileSync(runner, '#!/bin/sh\ncat >/dev/null\ncat snapshot\n', { mode: 0o755 });
  const id = 'T-20261220-120000';
  const snapshot = (obj: object) => fs.writeFileSync(task, JSON.stringify(obj));
  snapshot({ id, created: true, status: 'open' });
  let c = channel(env);
  await c.init();
  const chat_id = 'chat:original';
  const prompt = async (message_id: string, chat = chat_id) => {
    f.push({ chat_id: chat, message_id, text: 'request', user_id: '@alice:x', deferred: true, task_delivery: true });
    await c.next(m => m.params?.meta?.message_id === message_id && m.params.meta.task_delivery === 'true');
  };
  const close = (message_id: string) => f.push({ type: 'closed', chat_id, message_id, outcome: 'cancelled' });
  const accept = { chat_id, reply_to: 'a', title: 'Review', done: 'Verified', text: 'On it' };
  const publish = async (args: object) => JSON.parse(await c.call('publish_task', { id, ...args }));
  const sent = () => f.calls.filter(r => r.route === 'POST /publish').map(r => r.body);
  await prompt('a');
  expect(JSON.parse(await c.call('accept_task', { ...accept, reply_to: 'stale' })).status).toBe('refused');
  expect(JSON.parse(await c.call('accept_task', accept))).toMatchObject({ status: 'accepted', id, ack: 'sent' });
  close('a');
  await prompt('b');
  expect(JSON.parse(await c.call('accept_task', accept))).toMatchObject({ status: 'accepted', id });
  expect(f.calls.filter(r => r.route === 'POST /send')).toHaveLength(1);
  const outcome = { id, status: 'open', result_rev: 1, result: 'final', result_at: '2026-12-20T12:01:00Z' };
  snapshot(outcome);
  const milestone = { event_id: 'run-1', text: 'checked' };
  expect(await publish(milestone)).toEqual({ status: 'pending' });
  expect(await publish({ ...milestone, text: 'change' })).toMatchObject({ reason: 'result_conflict' });
  expect(await publish({ result_rev: 1 })).toEqual({ status: 'pending' });
  expect(sent().map(r => r.contact_id)).toEqual(['b', 'b']);
  await c.close();
  c = channel(env);
  await c.init();
  mode = 'ok';
  await prompt('c', 'chat:elsewhere');
  expect(sent()).toHaveLength(2);
  await prompt('d');
  expect(sent().slice(2).map(r => [r.text, r.contact_id])).toEqual([['checked', 'd'], ['final', 'd']]);
  expect(new Set(sent().map(r => r.delivery_id)).size).toBe(2);
  expect(await publish({ result_rev: 1 })).toEqual({ status: 'sent' });
  snapshot({ ...outcome, result_rev: 2 });
  expect(await publish({ result_rev: 2 })).toEqual({ status: 'sent' });
  expect(sent()).toHaveLength(4);
  mode = 'lost';
  const ambiguous = { ...milestone, event_id: 'run-2' };
  expect(await publish(ambiguous)).toEqual({ status: 'uncertain' });
  mode = 'wait';
  expect(await publish({ ...milestone, event_id: 'run-3' })).toEqual({ status: 'pending' });
  mode = 'ok';
  await prompt('e');
  expect(await publish(ambiguous)).toEqual({ status: 'uncertain' });
  expect(sent()).toHaveLength(7);
  const repeated = { ...outcome, result_rev: 3, result_at: '2026-12-20T12:02:00Z' };
  mode = 'lost';
  snapshot(repeated);
  expect(await publish({ result_rev: 3 })).toEqual({ status: 'uncertain' });
  mode = 'ok';
  snapshot({ ...repeated, result_rev: 4 });
  expect(await publish({ result_rev: 4 })).toEqual({ status: 'uncertain' });
  expect(sent()).toHaveLength(8);
  mode = 'wait';
  expect(await publish({ ...milestone, event_id: 'run-4' })).toEqual({ status: 'pending' });
  snapshot({ status: 'cancelled' });
  mode = 'ok';
  await prompt('f');
  expect(await publish({ result_rev: 1 })).toMatchObject({ reason: 'cancelled' });
  expect(sent()).toHaveLength(9);
  await c.close();
}, 20000);

test('two assignments finish in reverse order, recovering registration and a wait at closure', async () => {
  let wait = false;
  const f = fakeFeeder(undefined, () => Response.json(wait ? { ok: false, error: 'wait' } : { ok: true }));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  const runner = path.join(project, '.hermit/bin/hermitd-run');
  const snapshot = (data: object) => fs.writeFileSync(runner, '#!/bin/sh\ncat >/dev/null\necho \'' + JSON.stringify(data) + '\'\n');
  let c = channel(env);
  await c.init();
  const accept = (n: number) => ({ chat_id: 'chat:' + n, reply_to: 'prompt-' + n, title: 'Review', done: 'Verified', text: 'Accepted' });
  const task = (n: number) => ({ id: 'T-20261220-12000' + n, status: 'open' });
  for (const n of [1, 2]) {
    const { chat_id, reply_to } = accept(n);
    f.push({ chat_id, message_id: reply_to, user_id: '@alice:x', deferred: true, task_delivery: true });
    await c.next(m => m.params?.meta?.message_id === reply_to);
    if (n === 1) {
      snapshot({ status: 'refused' });
      expect(JSON.parse(await c.call('accept_task', accept(n))).status).toBe('refused');
      await c.close();
      c = channel(env);
      await c.init();
    }
    snapshot({ ...task(n), created: n === 2 });
    expect(JSON.parse(await c.call('accept_task', accept(n)))).toMatchObject({ status: 'accepted', id: task(n).id });
  }
  expect(f.calls.filter(r => r.route === 'POST /accept')).toHaveLength(2);
  const event = { event_id: 'setup', text: 'Monitoring unavailable' };
  const publish = async (n: number, extra = {}) => JSON.parse(await c.call('publish_task', { id: task(n).id, ...event, ...extra }));
  const sent = () => f.calls.filter(r => r.route === 'POST /publish').map(r => r.body);
  expect((await publish(2, { chat_id: 'chat:1' })).status).toBe('refused');
  wait = true;
  expect((await publish(2)).status).toBe('pending');
  wait = false;
  f.push({ type: 'closed', chat_id: 'chat:2', message_id: 'prompt-2', outcome: 'cancelled' });
  for (let i = 0; i < 100 && sent().length < 2; i++) await Bun.sleep(25);
  expect((await publish(2)).status).toBe('sent');
  snapshot(task(1));
  expect((await publish(1)).status).toBe('sent');
  expect(sent().map(r => [r.chat_id, r.contact_id])).toEqual([['chat:2', 'prompt-2'], ['chat:2', undefined], ['chat:1', undefined]]);
  expect(new Set(sent().map(r => r.delivery_id)).size).toBe(2);
  await c.close();
}, 20000);

test('a missing task cannot block another publication, and out-route receipts survive retries', async () => {
  let response: object = { ok: false, error: 'wait' };
  const f = fakeFeeder(undefined, () => Response.json(response));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  const runner = path.join(project, '.hermit/bin/hermitd-run');
  const id = (n: number) => 'T-20261220-12000' + n;
  const available = (n: number) => fs.writeFileSync(runner,
    `#!/bin/sh\ncat >/dev/null\necho '{"id":"${id(n)}","created":true,"status":"open"}'\n`);
  const chat_id = 'chat:one';
  let c = channel(env);
  await c.init();
  const prompt = async (message_id: string) => {
    f.push({ chat_id, message_id, user_id: '@alice:x', deferred: true, task_delivery: true });
    await c.next(m => m.params?.meta?.message_id === message_id);
  };
  for (const n of [1, 2]) {
    available(n);
    const reply_to = 'p' + n;
    await prompt(reply_to);
    const args = { chat_id, reply_to, title: 'Review', done: 'Verified', text: 'Accepted' };
    expect(JSON.parse(await c.call('accept_task', args)).id).toBe(id(n));
  }
  const publish = async (n: number, event_id: string) =>
    JSON.parse(await c.call('publish_task', { id: id(n), event_id, text: event_id }));
  for (const n of [1, 2]) {
    available(n);
    expect(await publish(n, 'pending-' + n)).toEqual({ status: 'pending' });
  }
  response = { ok: true };
  await prompt('followup');
  expect(await publish(2, 'pending-2')).toEqual({ status: 'sent' });
  await c.close();
  c = channel(env);
  await c.init();
  response = { ok: true, via: 'gateway_send' };
  const routed = { status: 'sent', via: 'gateway_send' };
  expect(await publish(2, 'via')).toEqual(routed);
  expect(await publish(2, 'via')).toEqual(routed);
  response = { ok: false, error: 'uncertain' };
  expect(await publish(2, 'timeout')).toEqual({ status: 'uncertain' });
  available(1);
  response = { ok: true };
  await prompt('return');
  expect(f.calls.filter(r => r.route === 'POST /publish').map(r => r.body.text))
    .toEqual(['pending-1', 'pending-2', 'pending-2', 'via', 'timeout', 'pending-1']);
  await c.close();
}, 20000);
