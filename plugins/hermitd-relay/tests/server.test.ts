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

// Tests that release a port and rely on it staying free run serially.

// A fake `claude` answers the relay's menu lookup, so no test reaches the real binary.
// FAKE_CLAUDE_MODE picks garbled output or a failure; FAKE_CLAUDE_LOG records each call.
const FAKE_BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-bin-'));
cleanup.push(() => fs.rmSync(FAKE_BIN, { recursive: true, force: true }));
fs.writeFileSync(path.join(FAKE_BIN, 'claude'), `#!/bin/sh
IFS= read -r input
[ -n "$FAKE_CLAUDE_LOG" ] && printf '%s|%s|%s\\n' "$PWD" "$*" "$input" >> "$FAKE_CLAUDE_LOG"
case "$FAKE_CLAUDE_MODE" in
  fail) echo '{"type":"control_response","response":{"subtype":"success","request_id":"menu","response":{"commands":[{"name":"recall","description":"Late"}]}}}'; exit 1 ;;
  error) echo '{"type":"control_response","response":{"subtype":"error","request_id":"menu","response":{"commands":[{"name":"recall","description":"Error"}]}}}'; exit 0 ;;
  other) echo '{"type":"control_response","response":{"subtype":"success","request_id":"other","response":{"commands":[{"name":"recall","description":"Other"}]}}}'; exit 0 ;;
  garbled) echo '{"type":"control_response","response":{"request_id":"menu","response":{"commands":"none"}}}'; exit 0 ;;
esac
echo '{"type":"system","subtype":"hook_started"}'
echo '{"type":"control_response","response":{"subtype":"success","request_id":"menu","response":{"commands":[{"name":"recall","description":"Search the past","source":"plugin"},{"name":"issues","description":"Shadowed"},{"name":"compact","description":"Built in","builtin":true},{"name":7}]}}}'
`, { mode: 0o755 });

interface FakeFeeder {
  url: string;
  calls: { route: string; auth: string | null; body: any }[];
  push: (ev: object) => void;
  status: { body: object; polls: number };
}

function fakeFeeder(permissionAnswer?: object, late?: () => Response | Promise<Response>, sendAnswer?: object, plan = false): FakeFeeder {
  const pending: object[] = [];
  const calls: FakeFeeder['calls'] = [];
  const status = { body: { ok: true, kind: 'fake' } as object, polls: 0 };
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
      if (route === 'GET /status') { status.polls++; return Response.json(status.body); }
      if (route === 'POST /describe') return Response.json({ ok: true });
      if (route === 'POST /permission') return Response.json(permissionAnswer ?? {});
      if (((route === 'POST /send' && body.late) || route === 'POST /publish') && late) return late();
      if (route === 'POST /send') return Response.json(sendAnswer ?? { ok: true, message_id: 'm-1' });
      if (route === 'POST /edit' || route === 'POST /react' || route === 'POST /plan' && plan) return Response.json({ ok: true });
      if (route === 'GET /attachment') return new Response('PNGDATA');
      return new Response(null, { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, calls, push: (ev) => pending.push(ev), status };
}

/** Resolves once the relay has gone through its status checks at least twice more. */
async function statusChecked(f: FakeFeeder) {
  const target = f.status.polls + 3;
  for (let i = 0; i < 500 && f.status.polls < target; i++) await Bun.sleep(20);
  expect(f.status.polls).toBeGreaterThanOrEqual(target);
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
  const proc = Bun.spawn(['/bin/sh', '-c', `"${process.execPath}" "${SERVER}"; :`, 'claude', '--channels', 'plugin:hermitd-relay@hermitd'], { stdin: 'pipe', stdout: 'pipe', stderr, env: { PATH: `${FAKE_BIN}:${process.env.PATH ?? ''}`, HOME: os.tmpdir(), ...env } });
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
    expect(r.result.instructions).toMatch(/conversation_messages="true".*send_message.*background results.*new prompt/);
    expect(r.result.instructions).toContain('Never bypass a refused reply with send_message');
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
    // native:a is listed too, so only native mode keeps its typed answer out.
    const cfg = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ ...cfg, permission_chats: ['chat:room:perm', 'native:a'] }));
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

  test('a sender the access script adds or removes counts without a restart', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    const access = async (...args: string[]) => {
      const proc = Bun.spawn([process.execPath, path.join(path.dirname(SERVER), 'access.ts'), ...args],
        { env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: state }, stdout: 'ignore', stderr: 'ignore' });
      expect(await proc.exited).toBe(0);
    };
    const say = (user_id: string, text: string) => f.push({ chat_id: 'chat:home', message_id: text, user_id, text });
    const heard = (text: string) => c.next((m) => m.params?.content === text);
    say('@bob:x', 'too early');
    say('@alice:x', 'first');
    await heard('first');
    await access('add', 'chat:home', '@bob:x');
    say('@bob:x', 'let in');
    await heard('let in');
    await access('remove', 'chat:home', '@bob:x');
    say('@bob:x', 'too late');
    say('@alice:x', 'last');
    await heard('last');
    expect(c.lines.flatMap((m) => m.params?.content ?? [])).toEqual(['first', 'let in', 'last']);
  });

  test('a permission answer counts only in a permission chat, threads included', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    f.push({ chat_id: 'chat:home', message_id: 'e1', user_id: '@alice:x', text: 'yes abcde' });
    f.push({ chat_id: 'chat:room:perm', thread_id: 't1', message_id: 'e2', user_id: '@alice:x', text: 'no abcde' });
    const p = await c.next((m) => m.method === 'notifications/claude/channel/permission');
    expect(p.params).toEqual({ request_id: 'abcde', behavior: 'deny' });
    const chat = c.lines.filter((m) => m.method === 'notifications/claude/channel');
    expect(chat.map((m) => [m.params.meta.message_id, m.params.content])).toEqual([['e1', 'yes abcde']]);
  });

  test('without a permission chat no text is a permission answer', async () => {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const cfg = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
    delete cfg.permission_chats;
    fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify(cfg));
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    f.push({ chat_id: 'chat:home', message_id: 'e1', user_id: '@alice:x', text: 'yes abcde' });
    await c.next((m) => m.params?.content === 'yes abcde');
    expect(c.lines.some((m) => m.method === 'notifications/claude/channel/permission')).toBe(false);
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

  test('update_plan passes the list on and names a feeder without one', async () => {
    const shows = fakeFeeder(undefined, undefined, undefined, true);
    const cannot = fakeFeeder();
    const { state, project } = setup([{ url: shows.url, prefixes: ['acp:'] }, { url: cannot.url, prefixes: ['matrix:'] }]);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
    await c.init();
    const items = [{ text: 'Search', status: 'in_progress' }];
    expect(await c.call('update_plan', { chat_id: 'acp:s1', items })).toBe('updated');
    expect(shows.calls).toMatchObject([{ route: 'POST /plan', body: { chat_id: 'acp:s1', items } }]);
    expect(await c.call('update_plan', { chat_id: 'matrix:room:x', items })).toBe('update_plan failed: not_supported. Do not call it again for this chat.');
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

  test.serial('reply distinguishes a rejected send from a refused connection', async () => {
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

  test('a permission chat its feeder does not claim alerts once, and again only after it was claimed', async () => {
    const f = fakeFeeder();
    f.status.body = { ok: true, claiming: ['chat:room:PERM'] };
    const { state, project, alerts } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const count = () => (fs.existsSync(alerts) ? fs.readFileSync(alerts, 'utf8') : '').match(/in the chat chat:room:perm will not count/g)?.length ?? 0;
    const reach = async (n: number) => { for (let i = 0; i < 250 && count() < n; i++) await Bun.sleep(20); };
    // The first delivery fails, so the next poll has to send the alert again. The others take
    // longer than the poll interval, which must not send a second one meanwhile.
    const runner = path.join(project, '.hermit', 'bin', 'hermitd-run');
    const failed = path.join(path.dirname(state), 'failed-once');
    fs.appendFileSync(runner, `[ -e "${failed}" ] || { touch "${failed}"; exit 1; }\nsleep 0.3\n`);
    // A runner that cannot start must not end the relay either.
    fs.chmodSync(runner, 0o644);
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, RELAY_STATUS_INTERVAL_MS: '100' });
    await c.init();
    await statusChecked(f);
    fs.chmodSync(runner, 0o755);
    await reach(2);
    await statusChecked(f);
    expect(count()).toBe(2);
    f.status.body = { ok: true, claiming: ['chat:room:perm'] };
    await statusChecked(f);
    expect(count()).toBe(2);
    f.status.body = { ok: true, claiming: [] };
    await reach(3);
    expect(count()).toBe(3);
  });

  test('a failing self-check holds back the permission chat alert until it passes', async () => {
    const f = fakeFeeder();
    f.status.body = { ok: false, claiming: [] };
    const { state, project, alerts } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const log = () => (fs.existsSync(alerts) ? fs.readFileSync(alerts, 'utf8') : '');
    await channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, RELAY_STATUS_INTERVAL_MS: '100' }).init();
    await statusChecked(f);
    expect(log()).toContain('failed its self-check');
    expect(log()).not.toContain('will not count');
    f.status.body = { ok: true, claiming: [] };
    await statusChecked(f);
    expect(log().match(/in the chat chat:room:perm will not count/g)).toHaveLength(1);
  });

  test('a permission chat raises no alert without proof that answers are lost', async () => {
    const start = async (claiming: unknown, extra: object = {}, url?: string) => {
      const f = fakeFeeder();
      f.status.body = { ok: true, claiming };
      // Checked after the first feeder on every poll, so its count proves the first was checked.
      const last = fakeFeeder();
      const { state, project, alerts } = setup([{ url: url ?? f.url, prefixes: ['chat:'], ...extra }, { url: last.url, prefixes: ['other:'] }]);
      await channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, RELAY_STATUS_INTERVAL_MS: '100' }).init();
      await statusChecked(last);
      return alerts;
    };
    const notServed = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 404 }) });
    cleanup.push(() => notServed.stop(true));
    const alerts = await Promise.all([
      start(['chat:room:perm']),
      start(undefined),
      start([], { native_permission_user: '@alice:x' }),
      start([], {}, 'http://127.0.0.1:1'),
      start([], {}, `http://127.0.0.1:${notServed.port}`),
    ]);
    expect(alerts.filter((a) => fs.existsSync(a))).toEqual([]);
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
  // chat:A is a permission chat: an answer there must not count as contact.
  const cfg = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(state, 'config.json'), JSON.stringify({ ...cfg, permission_chats: ['chat:A'] }));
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
  f.push({ ...ev, message_id: 'a5', conversation_messages: true });
  await resumed.next(m => m.params?.meta?.message_id === 'a5');
  const sends = () => f.calls.filter(c => c.route === 'POST /send').map(c => c.body);
  expect(sends()).toEqual([{ ...reply, late: true, contact_id: 'a5' }]);
  const update = { chat_id: ev.chat_id, delivery_id: 'update', text: 'background' };
  expect(JSON.parse(await resumed.call('send_message', update)).status).toBe('pending');
  wait = false;
  f.push({ ...ev, message_id: 'a6', conversation_messages: true });
  await resumed.next(m => m.params?.meta?.message_id === 'a6');
  expect(f.calls.filter(c => c.body?.contact_id === 'a6').map(c => c.route)).toEqual(['POST /send', 'POST /publish']);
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

test('describe checks admission, caches the menu, adds skills and answers failures with no commands', async () => {
  const f = fakeFeeder();
  const { state, project, alerts } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const claudeLog = path.join(state, 'claude.log');
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, FAKE_CLAUDE_LOG: claudeLog });
  await c.init();
  f.push({ type: 'describe', chat_id: 'chat:private', user_id: '@mallory:x' });
  for (const chat_id of ['chat:a', 'chat:a', 'chat:fail']) f.push({ type: 'describe', chat_id, user_id: '@alice:x' });
  f.push({ chat_id: 'chat:a', message_id: 'end', user_id: '@alice:x', text: 'ready' });
  await c.next(m => m.params?.content === 'ready');
  const posted = () => f.calls.filter(c => c.route === 'POST /describe').map(c => c.body);
  for (let i = 0; i < 250 && posted().length < 3; i++) await Bun.sleep(20);
  // Commands first; a skill never shadows a command, and built-ins and malformed entries are dropped.
  const menu = { chat_id: 'chat:a', commands: [{ name: 'issues', description: 'Issues' },
    { name: 'recall', description: 'Search the past', kind: 'skill' }] };
  expect(posted().sort((a, b) => a.chat_id.localeCompare(b.chat_id)))
    .toEqual([menu, menu, { chat_id: 'chat:fail', commands: [] }]);
  expect(fs.readFileSync(alerts, 'utf8').trim().split('\n')).toHaveLength(2);
  // One shared lookup for every chat, none for the refused sender,
  // run in the project with no MCP servers or hooks, sending one initialize request.
  const calls = fs.readFileSync(claudeLog, 'utf8').trim().split('\n').map(l => l.split('|'));
  expect(calls).toHaveLength(1);
  expect(fs.realpathSync(calls[0][0])).toBe(fs.realpathSync(project));
  expect(calls[0][1]).toBe('-p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --settings {"disableAllHooks":true}');
  expect(JSON.parse(calls[0][2])).toEqual({ type: 'control_request', request_id: 'menu', request: { subtype: 'initialize' } });
  expect(c.lines.filter(m => m.method === 'notifications/claude/channel')).toHaveLength(1);
});

test('a failed, garbled or missing skill lookup leaves the chat commands and is retried', async () => {
  const nobin = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-nobin-'));
  cleanup.push(() => fs.rmSync(nobin, { recursive: true, force: true }));
  const cases: Record<string, string>[] = [{ FAKE_CLAUDE_MODE: 'fail' }, { FAKE_CLAUDE_MODE: 'error' },
    { FAKE_CLAUDE_MODE: 'other' }, { FAKE_CLAUDE_MODE: 'garbled' }, { PATH: nobin }];
  for (const env of cases) {
    const f = fakeFeeder();
    const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
    const claudeLog = path.join(state, 'claude.log');
    const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project, FAKE_CLAUDE_LOG: claudeLog, ...env });
    await c.init();
    const posted = () => f.calls.filter(c => c.route === 'POST /describe').map(c => c.body);
    for (const n of [1, 2]) {
      // A binary that appears after a failed spawn is used on the next ask.
      if (n === 2 && env.PATH) fs.copyFileSync(path.join(FAKE_BIN, 'claude'), path.join(nobin, 'claude'));
      f.push({ type: 'describe', chat_id: 'chat:a', user_id: '@alice:x' });
      for (let i = 0; i < 250 && posted().length < n; i++) await Bun.sleep(20);
    }
    const menu = { chat_id: 'chat:a', commands: [{ name: 'issues', description: 'Issues' }] };
    const recovered = { chat_id: 'chat:a', commands: [...menu.commands, { name: 'recall', description: 'Search the past', kind: 'skill' }] };
    expect(posted()).toEqual([menu, env.PATH ? recovered : menu]);
    // Neither the chat menu nor the skill list kept the failure: the second ask looked again.
    const calls = fs.readFileSync(claudeLog, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(env.PATH ? 1 : 2);
    // Every lookup, including the recovered one, received the initialize request.
    for (const call of calls) expect(JSON.parse(call.split('|')[2]).request).toEqual({ subtype: 'initialize' });
    await c.close();
  }
});

test.serial('a deferred reply and an independent background result leave the follow-up open', async () => {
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
  const job = await prompt(4, 'start background work');
  const followUp = await prompt(5, 'follow up');
  const update = { chat_id: job.chat_id, delivery_id: 'job:result', text: 'job complete' };
  expect(JSON.parse(await c.call('send_message', update))).toEqual({ status: 'sent' });
  const result = { ...first, text: 'verified' };
  expect(await c.call('reply', result)).toBe('sent');
  expect(await c.call('reply', result)).toBe('sent');
  const idle = () => fetch(url + '/idle', { method: 'POST', headers: { authorization: `Bearer ${SECRET}` }, body: '{}' }).then(r => r.json());
  expect(await Promise.all([idle(), idle()])).toEqual([{ ok: true, ended: 0 }, { ok: true, ended: 0 }]);
  expect(await c.call('reply', { ...followUp, text: 'answer', final: true })).toContain('sent');
  await c.close();
  await proc.stdin.end();
  const updates = (await output).trim().split('\n').map(line => JSON.parse(line).params?.update)
    .filter(u => u?.sessionUpdate === 'agent_message_chunk');
  expect(updates.map(u => u.content.text.trim())).toEqual(['progress', 'checking', 'job complete', 'verified', 'answer']);
  expect(updates[2].messageId).toStartWith('publication-');
  expect(updates[3].messageId).toBe(`result-${first.reply_to}`);
});

test('independent messages survive prompt cancellation and restart with stable receipts', async () => {
  let response: object = { ok: false, error: 'wait' };
  const f = fakeFeeder(undefined, () => Response.json(response));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  let c = channel(env);
  await c.init();
  const chat_id = 'chat:original';
  const prompt = async (message_id: string, chat = chat_id) => {
    f.push({ chat_id: chat, message_id, text: 'request', user_id: '@alice:x', deferred: true, conversation_messages: true });
    await c.next(m => m.params?.meta?.message_id === message_id && m.params.meta.conversation_messages === 'true');
  };
  const send = async (delivery_id: string, text = 'same', extra = {}) =>
    JSON.parse(await c.call('send_message', { chat_id, delivery_id, text, ...extra }));
  const withdraw = async (delivery_id: string) => JSON.parse(await c.call('withdraw_message', { chat_id, delivery_id }));
  const sent = () => f.calls.filter(r => r.route === 'POST /publish').map(r => r.body);
  expect((await send('first')).status).toBe('refused');
  await prompt('a');
  f.push({ type: 'closed', chat_id, message_id: 'a', outcome: 'cancelled' });
  await prompt('b');
  expect(await c.call('reply', { chat_id, reply_to: 'a', text: 'stale' })).toContain('cancelled');
  expect((await send('first', 'same', { reply_to: 'a' })).status).toBe('refused');
  expect(await send('first')).toEqual({ status: 'pending' });
  expect(await send('first', 'changed')).toMatchObject({ reason: 'message_conflict' });
  expect(await send('second')).toEqual({ status: 'pending' });
  expect(await send('withdraw')).toEqual({ status: 'pending' });
  expect(await withdraw('withdraw')).toEqual({ status: 'withdrawn' });
  expect(await withdraw('future')).toEqual({ status: 'withdrawn' });
  expect(sent().map(r => r.contact_id)).toEqual(['b', 'b', 'b']);
  expect(sent()[0]).not.toHaveProperty('reply_to');
  await c.close();
  c = channel(env);
  await c.init();
  response = { ok: true, via: 'gateway_send' };
  expect(await send('idle')).toEqual({ status: 'sent', via: 'gateway_send' });
  expect(await send('idle')).toEqual({ status: 'sent', via: 'gateway_send' });
  expect(await send('withdraw')).toEqual({ status: 'withdrawn' });
  expect(await send('future')).toEqual({ status: 'withdrawn' });
  await prompt('c', 'chat:elsewhere');
  expect(sent()).toHaveLength(4);
  await prompt('d');
  expect(sent().slice(4).map(r => r.contact_id)).toEqual(['d', 'd']);
  expect(sent().slice(4).map(r => r.delivery_id)).toEqual(sent().slice(0, 2).map(r => r.delivery_id));
  expect(new Set(sent().map(r => r.delivery_id)).size).toBe(4);
  expect(await withdraw('first')).toEqual({ status: 'sent' });
  response = { ok: false, error: 'uncertain' };
  expect(await send('lost')).toEqual({ status: 'uncertain' });
  response = { ok: true };
  await prompt('e');
  expect(await send('lost')).toEqual({ status: 'uncertain' });
  expect(sent()).toHaveLength(7);
  await c.close();
}, 20000);

test('a failed or uncertain message does not block later independent updates', async () => {
  const outcomes = ['wait', 'wait', 'wait', 'invalid_publication', 'uncertain'];
  const f = fakeFeeder(undefined, () => {
    const error = outcomes.shift();
    return Response.json(error ? { ok: false, error } : { ok: true });
  });
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const chat_id = 'chat:updates';
  const prompt = async (message_id: string) => {
    f.push({ chat_id, message_id, text: 'request', user_id: '@alice:x', deferred: true, conversation_messages: true });
    await c.next(m => m.params?.meta?.message_id === message_id);
  };
  const send = async (delivery_id: string) =>
    JSON.parse(await c.call('send_message', { chat_id, delivery_id, text: delivery_id })).status;
  await prompt('start');
  for (const id of ['one', 'two', 'three']) expect(await send(id)).toBe('pending');
  await prompt('resume');
  expect(await send('three')).toBe('sent');
  expect(await send('two')).toBe('uncertain');
  expect(await send('one')).toBe('failed');
  await prompt('again');
  expect(f.calls.filter(r => r.route === 'POST /publish')).toHaveLength(6);
  await c.close();
});

test('a background send after closure can outlast the foreground deadline', async () => {
  const finished = Promise.withResolvers<void>();
  let attempts = 0;
  const f = fakeFeeder(undefined, async () => {
    if (++attempts === 1) return Response.json({ ok: false, error: 'wait' });
    await Bun.sleep(3300);
    finished.resolve();
    return Response.json({ ok: true });
  });
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const chat_id = 'chat:slow';
  f.push({ chat_id, message_id: 'start', text: 'request', user_id: '@alice:x', deferred: true, conversation_messages: true });
  await c.next(m => m.params?.meta?.message_id === 'start');
  const send = async () => JSON.parse(await c.call('send_message', { chat_id, delivery_id: 'one', text: 'update' })).status;
  expect(await send()).toBe('pending');
  f.push({ type: 'closed', chat_id, message_id: 'start', outcome: 'cancelled' });
  await finished.promise;
  let status = await send();
  for (let i = 0; i < 20 && status === 'uncertain'; i++) {
    await Bun.sleep(25);
    status = await send();
  }
  expect(status).toBe('sent');
  expect(attempts).toBe(2);
  await c.close();
}, 15000);

test('withdrawal during a refused write prevents a later retry', async () => {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Response>();
  const f = fakeFeeder(undefined, () => { started.resolve(); return result.promise; });
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const args = { chat_id: 'chat:one', delivery_id: 'event' };
  f.push({ chat_id: args.chat_id, message_id: 'start', user_id: '@alice:x', deferred: true, conversation_messages: true });
  await c.next(m => m.params?.meta?.message_id === 'start');
  const pending = c.call('send_message', { ...args, text: 'update' });
  await started.promise;
  expect(JSON.parse(await c.call('send_message', { ...args, text: 'update' })).status).toBe('uncertain');
  expect(JSON.parse(await c.call('withdraw_message', args)).status).toBe('uncertain');
  result.resolve(Response.json({ ok: false, error: 'wait' }));
  expect(JSON.parse(await pending).status).toBe('withdrawn');
  expect(JSON.parse(await c.call('send_message', { ...args, text: 'update' })).status).toBe('withdrawn');
  expect(f.calls.filter(r => r.route === 'POST /publish')).toHaveLength(1);
  await c.close();
});

test('independent messages refuse unnegotiated, ambiguous and deauthorized conversations', async () => {
  const one = fakeFeeder(undefined, () => Response.json({ ok: false, error: 'wait' }));
  const two = fakeFeeder();
  const { state, project } = setup([one, two].map(f => ({ url: f.url, prefixes: ['chat:'] })));
  const env = { RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project };
  let c = channel(env);
  await c.init();
  const send = async (chat_id: string) => JSON.parse(await c.call('send_message', { chat_id, delivery_id: 'one', text: 'update' }));
  const contact = async (f: FakeFeeder, chat_id: string, message_id: string, conversation_messages = true) => {
    f.push({ chat_id, message_id, user_id: '@alice:x', deferred: true, conversation_messages });
    await c.next(m => m.params?.meta?.message_id === message_id);
  };
  await contact(one, 'chat:legacy', 'legacy', false);
  expect((await send('chat:legacy')).status).toBe('refused');
  await contact(one, 'chat:both', 'one');
  expect((await send('chat:both')).status).toBe('pending');
  await contact(two, 'chat:both', 'two');
  await contact(one, 'chat:both', 'again');
  expect((await send('chat:both')).status).toBe('refused');
  await contact(one, 'chat:private', 'private');
  await c.close();
  const file = path.join(state, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const restart = async () => {
    fs.writeFileSync(file, JSON.stringify(config));
    c = channel(env);
    await c.init();
  };
  config.allowed_users = ['@other:x'];
  await restart();
  expect((await send('chat:private')).reason).toBe('sender_disallowed');
  await c.close();
  config.allowed_users = ['@alice:x'];
  config.feeders[0].allowed_users = [];
  await restart();
  expect((await send('chat:private')).reason).toBe('sender_disallowed');
  await c.close();
  config.allowed_users = ['@other:x'];
  config.feeders[0].allowed_users = ['@alice:x'];
  await restart();
  const receipt = await c.call('withdraw_message', { chat_id: 'chat:private', delivery_id: 'one' });
  expect(JSON.parse(receipt)).toEqual({ status: 'withdrawn' });
  expect([...one.calls, ...two.calls].filter(r => r.route === 'POST /publish')).toHaveLength(1);
  await c.close();
});

test('a script answers a closed prompt late, and never through another route', async () => {
  let wait = false;
  const f = fakeFeeder(undefined, () => Response.json(wait ? { ok: false, error: 'wait' } : { ok: true }));
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  const ev = { chat_id: 'chat:A', user_id: '@alice:x', deferred: true, text: 'request' };
  for (const [message_id, outcome] of [['a1', 'ended'], ['a2', 'ended'], ['a3', 'cancelled']]) {
    f.push({ ...ev, message_id });
    f.push({ type: 'closed', chat_id: ev.chat_id, message_id, outcome });
  }
  f.push({ ...ev, chat_id: 'chat:B', message_id: 'b1' });
  await c.next(m => m.params?.meta?.message_id === 'b1');
  f.calls.length = 0;
  const send = (reply_to: string) => Bun.spawn([process.execPath, '--no-install', path.resolve(SERVER, '../send.ts')], {
    stdin: new TextEncoder().encode('not finished'), stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: ev.chat_id, HERMIT_REPLY_TO: reply_to, HERMIT_LATE: '1' },
  }).exited;
  const late = (reply_to: string) => ({ chat_id: ev.chat_id, reply_to, text: 'not finished', late: true });
  expect(await send('a1')).toBe(0);
  // Kept for the next message in that chat.
  wait = true;
  expect(await send('a2')).toBe(0);
  expect(await send('a3')).toBe(1);
  expect(f.calls.map(call => call.body)).toEqual([late('a1'), late('a2')]);
  // A chat without late delivery gets it as an ordinary reply.
  expect(await send('unknown')).toBe(0);
  expect(f.calls.at(-1)!.body).toEqual({ chat_id: ev.chat_id, reply_to: 'unknown', text: 'not finished' });
  await c.close();
});

test('a late script answer waits until the relay has recorded that the prompt closed', async () => {
  const f = fakeFeeder(undefined, () => Response.json({ ok: true }), { ok: false, error: 'stale_reply' });
  const { state, project } = setup([{ url: f.url, prefixes: ['chat:'] }]);
  const c = channel({ RELAY_STATE_DIR: state, CLAUDE_PROJECT_DIR: project });
  await c.init();
  f.push({ chat_id: 'chat:A', user_id: '@alice:x', deferred: true, text: 'request', message_id: 'a1' });
  await c.next(m => m.params?.meta?.message_id === 'a1');
  const sent = Bun.spawn([process.execPath, '--no-install', path.resolve(SERVER, '../send.ts')], {
    stdin: new TextEncoder().encode('not finished'), stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: state, HERMIT_CHAT_ID: 'chat:A', HERMIT_REPLY_TO: 'a1', HERMIT_LATE: '1' },
  }).exited;
  for (let i = 0; i < 200 && !f.calls.some(call => call.route === 'POST /send'); i++) await Bun.sleep(20);
  f.push({ type: 'closed', chat_id: 'chat:A', message_id: 'a1', outcome: 'ended' });
  expect(await sent).toBe(0);
  expect(f.calls.at(-1)!.body).toEqual({ chat_id: 'chat:A', reply_to: 'a1', text: 'not finished', late: true });
  await c.close();
});
