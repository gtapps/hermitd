// The connector's trusted server over real HTTP: sign-in (discovery, registration,
// pairing, tokens) on the public listener, and the message record on the agent socket.
//
// Usage: bun run test hermitd -- tests/connector-gateway.test.ts   (from the repo root)

import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { startGateway } from '../scripts/connector-gateway';
import { ISOLATED_BUN } from '../scripts/lib/isolated-bun';
import { checkConnector } from '../scripts/doctor-check';
import { adminRequest, socketPath, writeConfig } from '../scripts/lib/connector';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const CLAUDE_CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';

const PUBLIC = 'https://agent.example.com';
const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

type Gateway = ReturnType<typeof startGateway>;
const cleanups: (() => void)[] = [];
afterAll(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup(overrides: Partial<{ wait_seconds: number; rate_per_hour: number; event_hosts: string[] }> = {}, seed?: (db: Database) => void, fetchDocument?: typeof fetch,
  timing: { pollHoldSeconds?: number; cimdTimeoutMs?: number } = {}) {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-gw-'));
  writeConfig(store, { port: 0, public_url: PUBLIC, wait_seconds: 2, rate_per_hour: 60, ...overrides });
  if (seed) {
    using db = new Database(path.join(store, 'data/connector.db'), { create: true });
    seed(db);
  }
  const clock = { t: 1_800_000_000 };
  const start = () => startGateway(store, { now: () => clock.t, fetch: fetchDocument, port: 0, pollHoldSeconds: 1, settleMs: 20, ...timing });
  let gw = start();
  cleanups.push(() => { gw.stop(); fs.rmSync(store, { recursive: true, force: true }); });
  const http = (p: string, init?: RequestInit) => fetch(`http://127.0.0.1:${gw.port}` + p, { redirect: 'manual', ...init });
  const sock = (p: string, init?: RequestInit) => fetch(`http://connector${p}`, { unix: socketPath(store), ...init });
  return {
    store, get gw() { return gw; }, clock, http, sock,
    restart: () => { gw.stop(); gw = start(); },
  };
}

type Env = ReturnType<typeof setup>;

async function register(env: Env, callback = CALLBACK): Promise<string> {
  const res = await env.http('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [callback], client_name: 'App' }) });
  expect(res.status).toBe(201);
  return (await res.json() as any).client_id;
}

async function startSignIn(env: Env, client: string, callback = CALLBACK) {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: callback, code_challenge: challenge, code_challenge_method: 'S256', state: 'st' });
  const html = await (await env.http(`/authorize?${q}`)).text();
  const code = /<code>([A-Z0-9]+)<\/code>/.exec(html)?.[1];
  const request = /url=\/authorize\?request=([^"]+)"/.exec(html)?.[1];
  return { verifier, code, request: request && decodeURIComponent(request), html };
}

/** Full sign-in for one person: returns their grant id and tokens. */
async function pair(env: Env, name: string, callback = CALLBACK, clientId?: string) {
  const client = clientId ?? await register(env, callback);
  const { verifier, code, request } = await startSignIn(env, client, callback);
  // adminRequest publishes synchronously before waiting. Process this fixture's
  // request now so pairing does not depend on the periodic admin timer.
  const pairing = adminRequest(env.store, { kind: 'pair', code, name });
  env.gw.drainAdmin();
  const paired: any = await pairing;
  expect(paired.status).toBe('paired');
  const done = await env.http(`/authorize?request=${encodeURIComponent(request!)}`);
  expect(done.status).toBe(302);
  const location = new URL(done.headers.get('location')!);
  expect(location.origin + location.pathname).toBe(callback);
  expect(location.searchParams.get('state')).toBe('st');
  const tok = await env.http('/token', { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', code: location.searchParams.get('code')!, redirect_uri: callback, client_id: client, code_verifier: verifier }) });
  expect(tok.status).toBe(200);
  const tokens = await tok.json() as any;
  return { grant: paired.id as string, client, access: tokens.access_token as string, refresh: tokens.refresh_token as string };
}

let rpcId = 0;
const MODERN_VERSION = '2026-07-28';
const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';

function modernRequest(env: Env, access: string, method: string, params: Record<string, unknown> = {},
  options: { version?: unknown; tasks?: boolean; notification?: boolean; headers?: Record<string, string | null> } = {}) {
  const headers = new Headers({ authorization: `Bearer ${access}`, 'content-type': 'application/json',
    'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method });
  if (typeof params.name === 'string') headers.set('Mcp-Name', params.name);
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return env.http('/mcp', { method: 'POST', headers, body: JSON.stringify({
    jsonrpc: '2.0', id: options.notification ? undefined : ++rpcId, method,
    params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': options.version ?? MODERN_VERSION,
      ...(options.tasks ? { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS_EXTENSION]: {} } } } : {}),
    } },
  }) });
}

async function call(env: Env, access: string, name: string, args: object = {}) {
  const res = await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }) });
  const body = await res.json() as any;
  return body.result.content[0].text as string;
}

const poll = async (env: Env, instance: string, after = 0) =>
  (await (await env.sock(`/events?after=${after}&instance=${instance}`)).json() as any).events as any[];
const reply = async (env: Env, grant: string, text: string, reply_to?: string, options?: string[]) =>
  (await (await env.sock('/replies', { method: 'POST', body: JSON.stringify({ chat_id: `c-${grant}`, text, reply_to, options }) })).json() as any).status;
const status = async (env: Env) => (await env.sock('/status')).json();

async function dispatchMessage(env: Env, kind: 'excluded' | 'passive' | 'allowed', socket = socketPath(env.store)) {
  const { grant, access } = await pair(env, 'Ana');
  const dir = path.join(env.store, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const connector = {
    allowed_users: kind === 'excluded' ? ['another'] : [grant],
    passive_chats: kind === 'passive' ? [`c-${grant}`] : [],
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: { connector } }));
  await call(env, access, 'agent_message', { text: 'Olá' });
  const [event] = await poll(env, 'one');
  const prompt = `<channel source="plugin:hermitd-connector:connector" chat_id="${event.chat_id}" message_id="${event.message_id}" user_id="${grant}">Olá</channel>`;
  const child = Bun.spawn([process.execPath, ...ISOLATED_BUN, path.resolve(import.meta.dir, '../scripts/user-prompt-pipeline.ts')], {
    cwd: env.store, env: { ...process.env, AGENT_DIR: dir, HERMIT_CONNECTOR_SOCKET: socket },
    stdin: new Blob([JSON.stringify({ prompt })]), stdout: 'pipe',
  });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return { access, output };
}

test('a missing marker socket preserves the silent prompt decision', async () => {
  const env = setup({ wait_seconds: 0 });
  const { output } = await dispatchMessage(env, 'passive', path.join(env.store, 'missing.sock'));
  expect(JSON.parse(output).decision).toBe('block');
  expect(await status(env)).toMatchObject({ unanswered: 1 });
});

test('only the exact dispatched message in the matching chat can be ignored', async () => {
  const env = setup({ wait_seconds: 0 });
  const ana = await pair(env, 'Ana');
  const other = await pair(env, 'Other');
  for (const text of ['first', 'second']) await call(env, ana.access, 'agent_message', { text });
  const [, second] = await poll(env, 'one');
  const ignore = (grant: string) => env.sock('/ignored', {
    method: 'POST', body: JSON.stringify({ chat_id: `c-${grant}`, message_id: second.message_id }),
  });
  await ignore(other.grant);
  expect(await status(env)).toMatchObject({ unanswered: 2 });
  await ignore(ana.grant);
  await ignore(ana.grant);
  expect(await status(env)).toMatchObject({ unanswered: 1 });
  using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
  expect(db.query('SELECT status, text FROM events ORDER BY id').all()).toEqual([
    { status: 'sent', text: 'first' }, { status: 'ignored', text: null },
  ]);
});

// A detached marker can arrive after the hook exits. Observe the same window
// for allowed messages so a stray marker cannot race the warning assertion.
async function observeMarker(env: Env) {
  const deadline = Date.now() + 2000;
  while ((await status(env) as any).unanswered && Date.now() < deadline) await Bun.sleep(10);
}

test.each(['excluded', 'passive'] as const)('doctor ignores a deliberately silent %s connector message', async kind => {
  const env = setup({ wait_seconds: 0 });
  const { access, output } = await dispatchMessage(env, kind);
  expect(output).toContain(kind === 'excluded' ? 'not admitted' : 'passive chat');
  await observeMarker(env);
  expect(await status(env)).toMatchObject({ unanswered: 0, oldest_unanswered_at: null });
  expect((await checkConnector(undefined, socketPath(env.store), () => (env.clock.t + 601) * 1000)).status).toBe('ok');
  const before = await call(env, access, 'agent_replies', { wait_seconds: 0 });
  expect(before).toContain('Nothing from the agent yet');
  await poll(env, 'two');
  expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toBe(before);
});

test('doctor warns after ten minutes for a genuinely unanswered connector message', async () => {
  const env = setup({ wait_seconds: 0 });
  const { output } = await dispatchMessage(env, 'allowed');
  expect(output).toContain('channel reply reminder');
  await observeMarker(env);
  const result = await checkConnector(undefined, socketPath(env.store), () => (env.clock.t + 601) * 1000);
  expect(result.status).toBe('warn');
  expect(result.detail).toContain('stuck agent');
});

test('agent_replies renders stored choices and the gateway rejects invalid options', async () => {
  const env = setup();
  const { grant, access } = await pair(env, 'Ana');
  for (const options of [null, 'A', [], [''], ['  '], [1], Array(11).fill('A')]) {
    const res = await env.sock('/replies', { method: 'POST', body: JSON.stringify({ chat_id: `c-${grant}`, text: 'Bad', options }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_options' });
  }
  expect(await reply(env, grant, 'Which?', undefined, ['Sim', 'Não'])).toBe('queued');
  {
    using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
    expect(db.query('SELECT options FROM replies').all()).toEqual([{ options: '["Sim","Não"]' }]);
  }
  expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toEndWith('Which?\n- Sim\n- Não');
});

describe('status', () => {
  test('reports the bound port and tracks recent polling', async () => {
    const env = setup();
    expect(await status(env)).toEqual({
      ok: true, port: env.gw.port, channel: 'absent', unanswered: 0, oldest_unanswered_at: null, grants: 0,
    });
    await poll(env, 'i1');
    expect(await status(env)).toMatchObject({ channel: 'polling' });
    env.clock.t += 11;
    expect(await status(env)).toMatchObject({ channel: 'absent' });
  });

  test('starts age at dispatch and clears it on reply', async () => {
    const env = setup();
    const { access, grant } = await pair(env, 'Ana');
    expect(await call(env, access, 'agent_message', { text: 'hello' })).toContain('offline');
    expect(await status(env)).toMatchObject({ unanswered: 0, oldest_unanswered_at: null });
    env.clock.t += 601;
    expect(await poll(env, 'i1')).toHaveLength(1);
    expect(await status(env)).toMatchObject({
      unanswered: 1, oldest_unanswered_at: new Date(env.clock.t * 1000).toISOString(),
    });
    await reply(env, grant, 'hi');
    expect(await status(env)).toMatchObject({ unanswered: 0, oldest_unanswered_at: null });
  });

  test('scopes answered marks to reply_to and older messages of the same person', async () => {
    const env = setup({ wait_seconds: 0 });
    const { access, grant } = await pair(env, 'Ana');
    await call(env, access, 'agent_message', { text: 'first' });
    env.clock.t += 10;
    const [e1] = await poll(env, 'i1');
    const t1 = env.clock.t;
    await call(env, access, 'agent_message', { text: 'second' });
    env.clock.t += 60;
    const [e2] = await poll(env, 'i1');
    const t2 = env.clock.t;
    expect(await status(env)).toMatchObject({
      unanswered: 2, oldest_unanswered_at: new Date(t1 * 1000).toISOString(),
    });

    expect(await reply(env, grant, 'answering first', e1.message_id)).toBe('queued');
    expect(await status(env)).toMatchObject({
      unanswered: 1, oldest_unanswered_at: new Date(t2 * 1000).toISOString(),
    });
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('answering first');
    {
      using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
      expect(db.query('SELECT id, status, text FROM events ORDER BY id').all()).toEqual([
        { id: e1.id, status: 'answered', text: null },
        { id: e2.id, status: 'sent', text: 'second' },
      ]);
    }

    await call(env, access, 'agent_message', { text: 'third' });
    env.clock.t += 60;
    const [e3] = await poll(env, 'i1');
    expect(await status(env)).toMatchObject({
      unanswered: 2, oldest_unanswered_at: new Date(t2 * 1000).toISOString(),
    });

    expect(await reply(env, grant, 'answering through third', e3.message_id)).toBe('queued');
    expect(await status(env)).toMatchObject({ unanswered: 0, oldest_unanswered_at: null });
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('answering through third');

    await call(env, access, 'agent_message', { text: 'fourth' });
    await call(env, access, 'agent_message', { text: 'fifth' });
    expect(await poll(env, 'i1')).toHaveLength(2);
    expect(await status(env)).toMatchObject({ unanswered: 2 });
    expect(await reply(env, grant, 'clearing all')).toBe('queued');
    expect(await status(env)).toMatchObject({ unanswered: 0, oldest_unanswered_at: null });
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('clearing all');
  });

  test('ignores invalid, stale, unknown, or other-person reply_to without dropping the reply', async () => {
    const env = setup();
    const ana = await pair(env, 'Ana');
    const bo = await pair(env, 'Bo');
    await call(env, ana.access, 'agent_message', { text: 'ana 1' });
    await call(env, ana.access, 'agent_message', { text: 'ana 2' });
    await call(env, bo.access, 'agent_message', { text: 'bo 1' });
    const dispatched = await poll(env, 'i1');
    const [ana1] = dispatched.filter(e => e.user_id === ana.grant);
    const [bo1] = dispatched.filter(e => e.user_id === bo.grant);
    expect(await status(env)).toMatchObject({ unanswered: 3 });

    const sentByGrant = () => {
      using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
      const rows = db.query<{ grant_id: string; n: number }, []>(
        "SELECT grant_id, COUNT(*) AS n FROM events WHERE status = 'sent' GROUP BY grant_id",
      ).all();
      return Object.fromEntries(rows.map(r => [r.grant_id, r.n]));
    };

    for (const bad of ['', 'bad', 'E-1', `${ana1.message_id} `, 'e-999999', bo1.message_id]) {
      expect(await reply(env, ana.grant, `reply:${bad}`, bad)).toBe('queued');
      expect(await status(env)).toMatchObject({ unanswered: 3 });
      expect(sentByGrant()).toEqual({ [ana.grant]: 2, [bo.grant]: 1 });
    }

    expect(await reply(env, ana.grant, 'answer ana 1', ana1.message_id)).toBe('queued');
    expect(await status(env)).toMatchObject({ unanswered: 2 });
    expect(sentByGrant()).toEqual({ [ana.grant]: 1, [bo.grant]: 1 });

    // Reusing an already-answered target leaves remaining sent messages untouched.
    expect(await reply(env, ana.grant, 'duplicate ana 1', ana1.message_id)).toBe('queued');
    expect(await status(env)).toMatchObject({ unanswered: 2 });
    expect(sentByGrant()).toEqual({ [ana.grant]: 1, [bo.grant]: 1 });

    const queued = await call(env, ana.access, 'agent_replies', { wait_seconds: 0 });
    expect(queued).toContain('reply:bad');
    expect(queued).toContain(`reply:${bo1.message_id}`);
    expect(queued).toContain('duplicate ana 1');

    // A live waiter still receives status 'sent' even when reply_to matches nothing.
    const waiting = call(env, ana.access, 'agent_replies', { wait_seconds: 5 });
    await Bun.sleep(100);
    expect(await reply(env, ana.grant, 'live bad target', 'not-an-id')).toBe('sent');
    expect(await waiting).toContain('live bad target');
    expect(await status(env)).toMatchObject({ unanswered: 2 });
  });

  test('migrates legacy sent rows and excludes revoked grants and uncertain rows', async () => {
    const env = setup({}, (db) => {
      db.exec(`
        CREATE TABLE grants (id TEXT PRIMARY KEY, label TEXT NOT NULL, client_id TEXT NOT NULL,
          created_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, grant_id TEXT NOT NULL,
          text TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, reported INTEGER NOT NULL DEFAULT 0);
        INSERT INTO grants VALUES ('live', 'Ana', 'cl-1', 1, NULL), ('revoked', 'Bo', 'cl-2', 1, 2);
        INSERT INTO events (grant_id, status, created_at)
        VALUES ('live', 'sent', 1), ('revoked', 'sent', 1), ('live', 'uncertain', 1);
      `);
    });
    using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
    expect(db.query('PRAGMA table_info(events)').all()).toContainEqual(expect.objectContaining({ name: 'sent_at' }));
    expect(await status(env)).toMatchObject({ grants: 1, unanswered: 1, oldest_unanswered_at: null });
  });
});

describe('sign-in', () => {
  test('discovery documents name the resource and the issuer', async () => {
    const env = setup();
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const doc = await (await env.http(p)).json() as any;
      expect(doc.resource).toBe(`${PUBLIC}/mcp`);
      expect(doc.authorization_servers[0]).toBe(PUBLIC);
    }
    const as = await (await env.http('/.well-known/oauth-authorization-server')).json();
    expect(as).toMatchObject({ issuer: PUBLIC, token_endpoint: `${PUBLIC}/token`, registration_endpoint: `${PUBLIC}/register`, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true });
  });

  const APP_CALLBACKS = [CALLBACK, 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/cb_123',
    'https://grok.com/connectors-oauth-exchange-code/', 'https://oauth-redirect.googleusercontent.com/r/my-project'];

  test('registration accepts exactly one supported app callback', async () => {
    const env = setup();
    for (const uris of [['https://evil.example/cb'], ['http://127.0.0.1:3000/callback'], ['https://chatgpt.com/connector/oauth/x/../../evil'],
      ['https://claude.ai/api/mcp/auth_callback?next=https://evil.example'], ['https://chatgpt.com.evil.example/connector_platform_oauth_redirect'], ['https://oauth-redirect.googleusercontent.com/r/..'],
      [APP_CALLBACKS[0], APP_CALLBACKS[1]], []]) {
      expect((await env.http('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: uris }) })).status).toBe(400);
    }
    for (const callback of APP_CALLBACKS) expect(await register(env, callback)).toMatch(/^cl-/);
  });

  test('each app signs in through its own callback and no other', async () => {
    const env = setup();
    const other = APP_CALLBACKS[1];
    const { access } = await pair(env, 'Other app', other);
    expect(access).toBeTruthy();
    const client = await register(env, other);
    const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CALLBACK, code_challenge: 'x', code_challenge_method: 'S256' });
    expect(await (await env.http(`/authorize?${q}`)).text()).toContain('Unexpected callback address');
  });

  test('authorize refuses a request without an S256 challenge', async () => {
    const env = setup();
    const client = await register(env);
    const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CALLBACK, code_challenge: 'x', code_challenge_method: 'plain' });
    expect(await (await env.http(`/authorize?${q}`)).text()).toContain('S256');
  });

  test('a pairing code is 8 characters without lookalikes, expires after 10 minutes, and at most 20 are open', async () => {
    const env = setup();
    const client = await register(env);
    const first = await startSignIn(env, client);
    expect(first.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    env.clock.t += 601;
    expect(await adminRequest(env.store, { kind: 'pair', code: first.code })).toEqual({ status: 'refused', reason: 'unknown_code' });
    for (let i = 0; i < 20; i++) expect((await startSignIn(env, client)).code).toBeTruthy();
    expect((await startSignIn(env, client)).html).toContain('Try again later');
  });

  test('pair reports how long ago the code was requested', async () => {
    const env = setup();
    const { code } = await startSignIn(env, await register(env));
    env.clock.t += 42;
    expect(await adminRequest(env.store, { kind: 'pair', code, name: 'Ana' })).toMatchObject({ status: 'paired', label: 'Ana', requested_seconds_ago: 42 });
  });

  test('tokens: /mcp needs one, refresh rotates, reuse and revocation return invalid_grant', async () => {
    const env = setup();
    const noToken = await env.http('/mcp', { method: 'POST', body: '{}' });
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`);
    const p = await pair(env, 'Ana');
    const init = await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${p.access}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) });
    expect((await init.json() as any).result.protocolVersion).toBe('2025-06-18');
    const refresh = (token: string) => env.http('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: p.client }) });
    const rotated = await refresh(p.refresh);
    expect(rotated.status).toBe(200);
    const next = await rotated.json() as any;
    expect(next.refresh_token).not.toBe(p.refresh);
    expect(await (await refresh(p.refresh)).json() as any).toEqual({ error: 'invalid_grant' });
    expect(await adminRequest(env.store, { kind: 'revoke', id: p.grant })).toEqual({ status: 'revoked', id: p.grant });
    expect((await refresh(next.refresh_token)).status).toBe(400);
    expect((await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${next.access_token}` }, body: '{}' })).status).toBe(401);
  });

  test('register and authorize share a 60-a-minute limit; /token still answers', async () => {
    const env = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await env.http('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [CALLBACK] }) })).status);
    expect(statuses.filter(s => s === 201)).toHaveLength(60);
    expect(statuses.at(-1)).toBe(429);
    expect((await env.http('/authorize?client_id=x')).status).toBe(429);
    expect((await env.http('/token', { method: 'POST', body: 'grant_type=refresh_token&refresh_token=x' })).status).toBe(400);
    env.clock.t += 60;
    expect((await env.http('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [CALLBACK] }) })).status).toBe(201);
  });

  test('a registered client with no grant is gone after one hour', async () => {
    const env = setup();
    const client = await register(env);
    env.clock.t += 3601;
    env.gw.sweep();
    expect((await startSignIn(env, client)).html).toContain('Unknown client');
  });
});

describe('Client ID Metadata Documents', () => {
  function setupCimd(respond: (...args: Parameters<typeof fetch>) => Response | Promise<Response>) {
    const calls: string[] = [];
    const env = setup({}, undefined, Object.assign(async (...args: Parameters<typeof fetch>) => {
      calls.push(String(args[0]));
      return respond(...args);
    }, { preconnect: fetch.preconnect }), { cimdTimeoutMs: 300 });
    return { env, calls };
  }

  test.each([
    { client_id: CLAUDE_CLIENT_ID, redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' },
    { client_id: 'https://chatgpt.com/oauth/cb_123/client.json', redirect_uris: ['https://chatgpt.com/connector/oauth/cb_123'],
      token_endpoint_auth_method: 'private_key_jwt', jwks_uri: 'https://chatgpt.com/oauth/cb_123/jwks.json' },
  ])('pairs and refreshes with $client_id', async (document) => {
    const { env, calls } = setupCimd((_url, init) => {
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) });
      return Response.json(document);
    });
    const paired = await pair(env, 'Ana', document.redirect_uris[0], document.client_id);
    const refresh = (clientId: string) => env.http('/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: paired.refresh, client_id: clientId,
    }) });
    expect((await refresh('cl-unrelated')).status).toBe(400);
    const rotated = await refresh(document.client_id);
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ access_token: expect.any(String), refresh_token: expect.any(String) });
    expect(calls).toEqual([document.client_id]);
  });

  test('refuses other hosts, other schemes, invalid callbacks and missing S256 before fetching', async () => {
    const { env, calls } = setupCimd(() => Response.json({}));
    for (const [clientId, callback] of [
      ['https://example.com/client.json', CALLBACK], ['http://claude.ai/client.json', CALLBACK],
      [CLAUDE_CLIENT_ID, 'https://example.com/callback'],
    ]) {
      expect((await startSignIn(env, clientId, callback)).html).toContain('Sign-in refused');
    }
    const q = new URLSearchParams({ client_id: CLAUDE_CLIENT_ID, redirect_uri: CALLBACK, response_type: 'code' });
    expect(await (await env.http(`/authorize?${q}`)).text()).toContain('S256');
    for (let i = 0; i < 56; i++) expect((await env.http(`/authorize?${q}`)).status).toBe(200);
    q.set('code_challenge', 'x');
    q.set('code_challenge_method', 'S256');
    expect((await env.http(`/authorize?${q}`)).status).toBe(429);
    expect(calls).toEqual([]);
  });

  test.each([
    ['mismatched client id', () => Response.json({ client_id: `${CLAUDE_CLIENT_ID}/other`, redirect_uris: [CALLBACK] })],
    ['unlisted callback', () => Response.json({ client_id: CLAUDE_CLIENT_ID, redirect_uris: [] })],
    ['invalid JSON', () => new Response('{')],
    ['oversize body', () => new Response(JSON.stringify({ client_id: CLAUDE_CLIENT_ID, redirect_uris: [CALLBACK], ignored: 'x'.repeat(64 * 1024) }))],
    ['fetch error', () => { throw new Error('fetch failed'); }],
    ['redirect', () => Response.redirect('https://example.com/client.json')],
  ] as const)('refuses a document with %s', async (_label, respond) => {
    const { env, calls } = setupCimd(respond);
    expect((await startSignIn(env, CLAUDE_CLIENT_ID)).html).toContain('Sign-in refused');
    expect(calls).toEqual([CLAUDE_CLIENT_ID]);
  });

  test('refuses a timed-out fetch', async () => {
    const { env, calls } = setupCimd((_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    expect((await startSignIn(env, CLAUDE_CLIENT_ID)).html).toContain('Sign-in refused');
    expect(calls).toEqual([CLAUDE_CLIENT_ID]);
  });
});

describe('MCP protocol', () => {
  test('legacy defaults to 2025-06-18, echoes versions, answers ping, and falls back on discover', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    const send = async (method: string, params?: object) => {
      const res = await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      expect(res.status).toBe(200);
      return res.text();
    };
    const init = await send('initialize');
    expect(init).toBe('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{},"events":{}},"serverInfo":{"name":"hermitd-connector","version":"1"}}}');
    expect(await send('initialize', { protocolVersion: '2025-11-25' })).toBe(init.replace('2025-06-18', '2025-11-25'));
    expect(await send('ping')).toBe('{"jsonrpc":"2.0","id":1,"result":{}}');
    expect(await send('server/discover')).toBe('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}');
  });

  test('modern discovery, listing, and tools return complete results', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    const complete = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'hermitd-connector', version: '1' } } };
    const discover = await modernRequest(env, access, 'server/discover');
    expect(discover.status).toBe(200);
    const { result } = await discover.json() as any;
    expect(result).toEqual({ ...complete, supportedVersions: [MODERN_VERSION, '2025-11-25', '2025-06-18'],
      capabilities: { tools: {}, events: {}, extensions: { [TASKS_EXTENSION]: {}, 'io.modelcontextprotocol/events': {} } }, ttlMs: 0, cacheScope: 'public' });
    const list = await modernRequest(env, access, 'tools/list');
    expect(list.status).toBe(200);
    const { result: tools } = await list.json() as any;
    expect(tools).toMatchObject({ ...complete, ttlMs: 0, cacheScope: 'public' });
    expect(tools.tools.map((tool: { name: string }) => tool.name)).toEqual(['agent_message', 'agent_replies']);
    const message = await modernRequest(env, access, 'tools/call', { name: 'agent_message', arguments: { text: 'hello' } }, {
      headers: { 'Mcp-Name': `=?base64?${Buffer.from('agent_message').toString('base64')}?=` },
    });
    expect(message.status).toBe(200);
    expect((await message.json() as any).result).toEqual({ ...complete,
      content: [{ type: 'text', text: expect.stringContaining('offline') }] });
    const replies = await modernRequest(env, access, 'tools/call', { name: 'agent_replies', arguments: { wait_seconds: 0 } });
    expect(replies.status).toBe(200);
    expect((await replies.json() as any).result).toEqual({ ...complete,
      content: [{ type: 'text', text: expect.stringContaining('Nothing from the agent') }] });
  });

  test('modern requests reject unsupported versions and validate headers before dispatch', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    const unsupported = await modernRequest(env, access, 'server/discover', {}, { version: '2027-01-01' });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ error: {
      code: -32022, data: { supported: [MODERN_VERSION], requested: '2027-01-01' },
    } });
    for (const [header, invalid] of [
      ['MCP-Protocol-Version', '2025-11-25'], ['Mcp-Method', 'tools/list'], ['Mcp-Name', 'agent_replies'],
      ['Mcp-Name', '=?base64?%%%%?='],
    ]) {
      for (const value of [null, invalid]) {
        const res = await modernRequest(env, access, 'tools/call', { name: 'agent_message', arguments: { text: 'hello' } },
          { headers: { [header]: value } });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: { code: -32020 } });
      }
    }
    expect(await poll(env, 'i1')).toEqual([]);
  });

  test('modern unknown methods return 404 and notifications return 202', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    for (const method of ['ping', 'initialize', 'unknown']) {
      const res = await modernRequest(env, access, method);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: -32601 } });
    }
    const notification = await modernRequest(env, access, 'notifications/initialized', {}, { notification: true });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe('');
  });
});

async function messageTask(env: Env, access: string, text = 'Hello') {
  const res = await modernRequest(env, access, 'tools/call', { name: 'agent_message', arguments: { text } }, { tasks: true });
  expect(res.status).toBe(200);
  return (await res.json() as any).result;
}

async function taskRpc(env: Env, access: string, method: string, taskId: string, inputResponses?: Record<string, object>) {
  const res = await modernRequest(env, access, method, { taskId, inputResponses }, { tasks: true });
  expect(res.status).toBe(200);
  return await res.json() as any;
}

async function taskInState(env: Env, access: string, taskId: string, state: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { result } = await taskRpc(env, access, 'tasks/get', taskId);
    if (result?.status === state) return result;
    await Bun.sleep(10);
  }
  throw new Error(`Task did not reach ${state}`);
}

describe('background tasks', () => {
  test('an offline task takes the reply after reconnect, including a file link', async () => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const task = await messageTask(env, access);
    const timestamp = new Date(env.clock.t * 1000).toISOString();
    expect(typeof task.taskId).toBe('string');
    expect(task.statusMessage).toContain('offline');
    expect(task).toMatchObject({
      resultType: 'task', status: 'working', createdAt: timestamp, lastUpdatedAt: timestamp,
      ttlMs: 3600000, pollIntervalMs: 3000,
    });
    expect(await call(env, access, 'agent_replies', { wait_seconds: 200 })).toContain('the running background task');
    expect(await poll(env, 'channel')).toMatchObject([{ text: 'Hello' }]);
    const online = await taskRpc(env, access, 'tasks/get', task.taskId);
    expect(online).toMatchObject({ result: { status: 'working' } });
    expect(online.result.statusMessage).toBeUndefined();
    const upload = await env.sock('/files', { method: 'POST', headers: { 'x-chat-id': `c-${grant}`, 'x-file-name': 'note.txt' }, body: 'note' });
    const { file_id } = await upload.json() as any;
    const posted = await env.sock('/replies', { method: 'POST', body: JSON.stringify({ chat_id: `c-${grant}`, text: 'Here', files: [file_id] }) });
    expect(await posted.json()).toEqual({ status: 'sent' });
    const completed = await taskInState(env, access, task.taskId, 'completed');
    expect(completed.resultType).toBe('complete');
    expect(completed.result.content[0].text).toContain(`Here\nFile: note.txt ${PUBLIC}/files/`);
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('Nothing from the agent yet');
  });

  test('only accepted messages supersede an open task, including legacy messages', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    const first = await messageTask(env, access);
    expect(await messageTask(env, access, '')).toMatchObject({ resultType: 'complete', isError: true });
    expect((await taskRpc(env, access, 'tasks/get', first.taskId)).result.status).toBe('working');
    const second = await messageTask(env, access, 'Again');
    expect(second.taskId).not.toBe(first.taskId);
    expect((await taskRpc(env, access, 'tasks/get', first.taskId)).result).toMatchObject({
      status: 'completed', result: { content: [{ text: expect.stringContaining('continued in your newer message') }] },
    });
    expect(await call(env, access, 'agent_message', { text: 'Third' })).toContain('offline');
    expect((await taskRpc(env, access, 'tasks/get', second.taskId)).result).toMatchObject({
      status: 'completed', result: { content: [{ text: expect.stringContaining('continued in your newer message') }] },
    });
  });

  test('times out at 30 minutes and sweep deletes the result after one more hour', async () => {
    const env = setup();
    const { access, refresh, client } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    env.clock.t += 1799;
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result.status).toBe('working');
    env.clock.t++;
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result).toMatchObject({
      status: 'completed', result: { content: [{ text: expect.stringContaining('Nothing from the agent yet') }] },
    });
    env.clock.t += 1;
    const tokenRes = await env.http('/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: refresh, client_id: client,
    }) });
    const { access_token } = await tokenRes.json() as any;
    env.clock.t += 3598;
    env.gw.sweep();
    expect((await taskRpc(env, access_token, 'tasks/get', taskId)).result.status).toBe('completed');
    env.clock.t++;
    env.gw.sweep();
    expect((await taskRpc(env, access_token, 'tasks/get', taskId)).error.code).toBe(-32602);
  });

  test('tasks are grant scoped and cancelling sends no new message', async () => {
    const env = setup();
    const ana = await pair(env, 'Ana');
    const bob = await pair(env, 'Bob');
    const { taskId } = await messageTask(env, ana.access);
    expect((await taskRpc(env, bob.access, 'tasks/get', taskId)).error.code).toBe(-32602);
    expect((await taskRpc(env, bob.access, 'tasks/cancel', taskId)).error.code).toBe(-32602);
    expect((await taskRpc(env, ana.access, 'tasks/cancel', taskId)).result.resultType).toBe('complete');
    expect((await taskRpc(env, ana.access, 'tasks/get', taskId)).result.status).toBe('cancelled');
    expect(await poll(env, 'channel')).toMatchObject([{ text: 'Hello' }]);
    expect(await reply(env, ana.grant, 'Late')).toBe('queued');
    await adminRequest(env.store, { kind: 'revoke', id: ana.grant });
    using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
    expect(db.query('SELECT id FROM tasks').all()).toEqual([]);
  });

  test('legacy clients cannot call task methods', async () => {
    const env = setup();
    const { access } = await pair(env, 'Ana');
    for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
      const res = await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method }) });
      expect(res.status).toBe(200);
      expect((await res.json() as any).error.code).toBe(-32601);
    }
  });

  test('a task and its queued reply survive a gateway restart', async () => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    expect(await reply(env, grant, 'Survived')).toBe('sent');
    env.restart();
    const completed = await taskInState(env, access, taskId, 'completed');
    expect(completed.result.content[0].text).toContain('Survived');
    env.restart();
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result).toEqual(completed);
  });
});

describe('background task forms', () => {
  async function ask(env: Env, grant: string, access: string, taskId: string, text: string, options: string[]) {
    expect(await reply(env, grant, text, 'e-1', options)).toBe('sent');
    const form = await taskInState(env, access, taskId, 'input_required');
    return { form, key: Object.keys(form.inputRequests)[0] };
  }

  test('shows a single enum without timestamps, accepts only the current answer and restarts the wait', async () => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    const original = await poll(env, 'channel');
    env.clock.t += 1700;
    const { form, key } = await ask(env, grant, access, taskId, 'Pick a color', [' Azul ', 'Verde']);
    expect(form.ttlMs).toBe((1700 + 1800 + 3600) * 1000);
    expect(form.inputRequests).toEqual({ [key]: {
      method: 'elicitation/create',
      params: {
        mode: 'form', message: 'Pick a color',
        requestedSchema: { type: 'object', properties: { answer: { type: 'string', enum: [' Azul ', 'Verde'] } }, required: ['answer'] },
      },
    } });
    const accept = (answer: string, requestKey = key) => taskRpc(env, access, 'tasks/update', taskId, {
      [requestKey]: { action: 'accept', content: { answer } },
    });
    expect((await accept('Azul')).result.resultType).toBe('complete');
    expect((await accept(' Azul ', 'unknown')).result.resultType).toBe('complete');
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result).toEqual(form);

    env.restart();
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result).toEqual(form);
    expect((await accept(' Azul ')).result.resultType).toBe('complete');
    expect((await accept('Verde')).result.resultType).toBe('complete');
    const answers = await poll(env, 'channel', original[0].id);
    expect(answers).toMatchObject([{ text: ' Azul ', chat_id: `c-${grant}`, user: 'Ana' }]);
    env.clock.t += 1799;
    const { result: waiting } = await taskRpc(env, access, 'tasks/get', taskId);
    expect(waiting.status).toBe('working');
    expect(waiting.inputRequests).toBeUndefined();
    await reply(env, grant, 'Azul it is');
    const done = await taskInState(env, access, taskId, 'completed');
    expect(done.result.content[0].text).toEndWith('Azul it is');
  });

  test.each(['tasks/get', 'sweep'])('an unanswered form completes after 30 minutes via %s', async (expiry) => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    env.clock.t += 100;
    await ask(env, grant, access, taskId, 'Pick one', ['A', 'B']);
    env.clock.t += 1799;
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result.status).toBe('input_required');
    env.clock.t++;
    if (expiry === 'sweep') {
      env.gw.sweep();
      using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
      expect(db.query('SELECT status FROM tasks WHERE id = ?').get(taskId)).toEqual({ status: 'completed' });
    }
    const { result } = await taskRpc(env, access, 'tasks/get', taskId);
    expect(result.status).toBe('completed');
    expect(result.result.content[0].text).toEndWith('Pick one\n- A\n- B');
    expect(await reply(env, grant, 'A later reply')).toBe('queued');
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('A later reply');
  });

  test('a second question replaces the form and a plain reply completes with all the text', async () => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    const first = await ask(env, grant, access, taskId, 'First question', ['A']);
    expect(await reply(env, grant, 'Second question', undefined, ['B'])).toBe('sent');
    let replaced: any;
    for (let attempt = 0; attempt < 100; attempt++) {
      const { result } = await taskRpc(env, access, 'tasks/get', taskId);
      if (!result.inputRequests[first.key]) { replaced = result; break; }
      await Bun.sleep(10);
    }
    const secondKey = Object.keys(replaced.inputRequests)[0];
    expect(secondKey).not.toBe(first.key);
    expect(replaced.inputRequests[secondKey].params).toMatchObject({
      message: 'First question\n\nSecond question', requestedSchema: { properties: { answer: { enum: ['B'] } } },
    });
    await taskRpc(env, access, 'tasks/update', taskId, { [first.key]: { action: 'accept', content: { answer: 'A' } } });
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result).toEqual(replaced);
    expect(await reply(env, grant, 'Never mind')).toBe('sent');
    const done = await taskInState(env, access, taskId, 'completed');
    expect(done.result.content[0].text).toMatch(/First question\s+- A[\s\S]*Second question\s+- B[\s\S]*Never mind/);
    expect(done.inputRequests).toBeUndefined();
  });

  test('dismissing the form completes with the question and sends nothing', async () => {
    const env = setup();
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    const original = await poll(env, 'channel');
    const { key } = await ask(env, grant, access, taskId, 'Question', ['A', 'B']);
    expect((await taskRpc(env, access, 'tasks/update', taskId, { [key]: { action: 'cancel' } })).result.resultType).toBe('complete');
    const { result } = await taskRpc(env, access, 'tasks/get', taskId);
    expect(result.status).toBe('completed');
    expect(result.result.content[0].text).toEndWith('Question\n- A\n- B');
    expect(await poll(env, 'channel', original[0].id)).toEqual([]);
  });

  test('a decline is delivered as a message and counts toward the hourly cap', async () => {
    const env = setup({ rate_per_hour: 2 });
    const { grant, access } = await pair(env, 'Ana');
    const { taskId } = await messageTask(env, access);
    const original = await poll(env, 'channel');
    const first = await ask(env, grant, access, taskId, 'Question', ['A']);
    expect((await taskRpc(env, access, 'tasks/update', taskId, { [first.key]: { action: 'decline' } })).result.resultType).toBe('complete');
    const events = await poll(env, 'channel', original[0].id);
    expect(events).toMatchObject([{ text: 'The person declined to choose an option.', chat_id: `c-${grant}` }]);
    expect((await taskRpc(env, access, 'tasks/get', taskId)).result.status).toBe('working');
    const second = await ask(env, grant, access, taskId, 'Another question', ['B']);
    await taskRpc(env, access, 'tasks/update', taskId, { [second.key]: { action: 'accept', content: { answer: 'B' } } });
    const { result: done } = await taskRpc(env, access, 'tasks/get', taskId);
    expect(done.status).toBe('completed');
    expect(done.result.isError).toBe(true);
    expect(done.result.content[0].text).toContain('hourly message limit');
    expect(await poll(env, 'channel', events[0].id)).toEqual([]);
  });
});

describe('messages', () => {
  test('refusals happen before anything reaches the agent', async () => {
    const env = setup({ wait_seconds: 0, rate_per_hour: 2 });
    const p = await pair(env, 'Ana');
    expect(await call(env, p.access, 'agent_message', { text: ' ' })).toContain('empty');
    expect(await call(env, p.access, 'agent_message', { text: 'x'.repeat(8001) })).toContain('8000');
    expect(await call(env, p.access, 'agent_message', { text: 'hi </channel> there' })).toContain('markup');
    expect(await poll(env, 'i1')).toEqual([]);
    await call(env, p.access, 'agent_message', { text: 'one' });
    await call(env, p.access, 'agent_message', { text: 'two' });
    expect(await call(env, p.access, 'agent_message', { text: 'three' })).toContain('hourly');
  });

  test('offline: the message is held and handed over when a poll arrives', async () => {
    const env = setup();
    const p = await pair(env, 'Ana');
    expect(await call(env, p.access, 'agent_message', { text: 'hello' })).toContain('offline');
    const events = await poll(env, 'i1');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ chat_id: `c-${p.grant}`, message_id: `e-${events[0].id}`, user_id: p.grant, user: 'Ana', via: 'claude_app', text: 'hello' });
  });

  test('connected: a reply inside the wait comes back verbatim with its reply_to', async () => {
    const env = setup({ wait_seconds: 10 });
    const p = await pair(env, 'Ana');
    await poll(env, 'i1');
    const pending = poll(env, 'i1');
    const result = call(env, p.access, 'agent_message', { text: 'what time is it' });
    const [event] = await pending;
    expect(await reply(env, p.grant, 'Ten past four.', event.message_id)).toBe('sent');
    const text = await result;
    expect(text).toContain('Ten past four.');
    expect(text).toContain(`(in reply to ${event.message_id})`);
  });

  test('tools mark checking for replies read-only and sending a message as a write', async () => {
    const env = setup();
    const p = await pair(env, 'Ana');
    const res = await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${p.access}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list' }) });
    const tools = Object.fromEntries(((await res.json() as any).result.tools as any[]).map(t => [t.name, t.annotations]));
    expect(tools.agent_replies.readOnlyHint).toBe(true);
    expect(tools.agent_message.readOnlyHint).toBe(false);
  });

  test('a short wait says nothing yet, then agent_replies returns the late message', async () => {
    const env = setup({ wait_seconds: 0.2 }, undefined, undefined, { pollHoldSeconds: 0.2 });
    const p = await pair(env, 'Ana');
    await poll(env, 'i1');
    const pending = poll(env, 'i1');
    expect(await call(env, p.access, 'agent_message', { text: 'slow one' })).toContain('Nothing from the agent yet');
    await pending;
    expect(await reply(env, p.grant, 'Done.')).toBe('queued');
    expect(await call(env, p.access, 'agent_replies', { wait_seconds: 0.2 })).toContain('Done.');
  });

  test('a second grant never receives the first grant\'s messages', async () => {
    const env = setup({ wait_seconds: 0.2 }, undefined, undefined, { pollHoldSeconds: 0.2 });
    const a = await pair(env, 'Ana');
    const b = await pair(env, 'Bo');
    await poll(env, 'i1');
    await reply(env, a.grant, 'for Ana only');
    expect(await call(env, b.access, 'agent_replies', { wait_seconds: 0.2 })).not.toContain('for Ana only');
    expect(await call(env, a.access, 'agent_replies', { wait_seconds: 0.2 })).toContain('for Ana only');
  });

  test('a new channel instance turns an unanswered sent event uncertain, reported once', async () => {
    const env = setup({ wait_seconds: 0.2 }, undefined, undefined, { pollHoldSeconds: 0.2 });
    const p = await pair(env, 'Ana');
    await poll(env, 'i1');
    const pending = poll(env, 'i1');
    await call(env, p.access, 'agent_message', { text: 'are you there' });
    expect(await pending).toHaveLength(1);
    await poll(env, 'i1').then(() => {}); // same instance: stays sent
    expect(await call(env, p.access, 'agent_replies', { wait_seconds: 0 })).not.toContain('may not have received');
    await Promise.race([poll(env, 'i2'), Bun.sleep(50)]);
    expect(await call(env, p.access, 'agent_replies', { wait_seconds: 0 })).toContain('may not have received');
    expect(await call(env, p.access, 'agent_replies', { wait_seconds: 0 })).not.toContain('may not have received');
  }, 70000);

  test('a pending event is handed over after reconnect; a sent one is not', async () => {
    const env = setup({ wait_seconds: 1 });
    const p = await pair(env, 'Ana');
    await call(env, p.access, 'agent_message', { text: 'first' });
    expect((await poll(env, 'i1')).map(e => e.text)).toEqual(['first']);
    await call(env, p.access, 'agent_message', { text: 'second' });
    expect((await poll(env, 'i2')).map(e => e.text)).toEqual(['second']);
  });

  test('a second waiting call takes over and the first returns at once', async () => {
    const env = setup({ wait_seconds: 10 });
    const p = await pair(env, 'Ana');
    await poll(env, 'i1');
    const first = call(env, p.access, 'agent_replies', { wait_seconds: 10 });
    await Bun.sleep(100);
    const second = call(env, p.access, 'agent_replies', { wait_seconds: 10 });
    expect(await first).toContain('Nothing from the agent yet');
    await Bun.sleep(100);
    await reply(env, p.grant, 'to the newest call');
    expect(await second).toContain('to the newest call');
  });

  test('an empty poll held past Bun\'s 10 s default idle timeout still returns', async () => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-gw-'));
    writeConfig(store, { port: 0, public_url: PUBLIC, wait_seconds: 2, rate_per_hour: 60 });
    const gw = startGateway(store, { port: 0, pollHoldSeconds: 12 });
    try {
      const res = await fetch('http://connector/events?instance=i1', { unix: socketPath(store) });
      expect(await res.json()).toEqual({ events: [] });
    } finally { gw.stop(); fs.rmSync(store, { recursive: true, force: true }); }
  });

  test('the socket answers at a path longer than the platform socket address limit', async () => {
    // Real stores sit deep under the config dir, past sun_path (104 bytes on macOS, 108 on Linux).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-gw-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = path.join(root, 'x'.repeat(120));
    writeConfig(store, { port: 0, public_url: PUBLIC, wait_seconds: 2, rate_per_hour: 60 });
    const gw = startGateway(store, { port: 0 });
    try {
      expect(socketPath(store).length).toBeGreaterThan(108);
      const res = await fetch('http://connector/status', { unix: socketPath(store) });
      expect(res.status).toBe(200);
    } finally { gw.stop(); }
  });

  test('the public listener serves none of the socket routes', async () => {
    const env = setup();
    for (const p of ['/events?instance=x', '/status']) expect((await env.http(p)).status).toBe(404);
    expect((await env.http('/replies', { method: 'POST', body: '{}' })).status).toBe(404);
    expect(await status(env)).toMatchObject({ ok: true, grants: 0 });
  });
});

describe('files', () => {
  const upload = (env: Env, grant: string, body: string | Uint8Array, name = 'report.pdf', type = 'application/pdf') =>
    env.sock('/files', { method: 'POST', headers: { 'x-chat-id': `c-${grant}`, 'x-file-name': encodeURIComponent(name), 'content-type': type }, body });
  const fileId = async (res: Response) => { expect(res.status).toBe(200); return (await res.json() as any).file_id as string; };
  const replyWith = (env: Env, grant: string, files: string[]) =>
    env.sock('/replies', { method: 'POST', body: JSON.stringify({ chat_id: `c-${grant}`, text: 'Here you go.', files }) });
  const links = (text: string) => [...text.matchAll(/File: (.+) https:\/\/agent\.example\.com\/files\/(\S+) \(link works until ([^)]+)\)/g)]
    .map(m => ({ name: m[1], token: m[2], until: m[3] }));
  const stored = (env: Env) => fs.readdirSync(path.join(env.store, 'data/files'));

  test('an uploaded file reaches the person as a link that downloads the exact bytes', async () => {
    const env = setup();
    const p = await pair(env, 'Ana');
    const bytes = randomBytes(5000);
    const id = await fileId(await upload(env, p.grant, bytes, 'my report.pdf'));
    const second = await fileId(await upload(env, p.grant, 'png', 'chart.png', 'image/png'));
    expect(stored(env).sort()).toEqual([id, second].sort());
    expect((await replyWith(env, p.grant, [id, second])).status).toBe(200);
    const text = await call(env, p.access, 'agent_replies', { wait_seconds: 0 });
    expect(text).toContain('Here you go.');
    expect(links(text).map(l => l.name)).toEqual(['my report.pdf', 'chart.png']);
    const [link] = links(text);
    const res = await env.http(`/files/${link.token}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''my%20report.pdf");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    const head = await env.http(`/files/${link.token}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('5000');
    expect((await env.http(`/files/${link.token}`)).status).toBe(200); // reusable until expiry
    expect((await env.http(`/files/${b64url(randomBytes(32))}`)).status).toBe(404);
  });

  test('the link is minted on delivery and lasts 24 hours from then', async () => {
    const env = setup();
    const p = await pair(env, 'Ana');
    const id = await fileId(await upload(env, p.grant, 'x'));
    await replyWith(env, p.grant, [id]);
    {
      using db = new Database(path.join(env.store, 'data/connector.db'));
      expect(db.query('SELECT link_hash, expires_at FROM files').get()).toEqual({ link_hash: null, expires_at: null });
    }
    env.clock.t += 2 * 86400;
    const delivered = env.clock.t;
    const tok = await env.http('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: p.refresh, client_id: p.client }) });
    const access = (await tok.json() as any).access_token;
    const [link] = links(await call(env, access, 'agent_replies', { wait_seconds: 0 }));
    expect(link.until).toBe(new Date((delivered + 86400) * 1000).toISOString());
    env.clock.t = delivered + 86399;
    expect((await env.http(`/files/${link.token}`)).status).toBe(200);
    env.clock.t = delivered + 86400;
    expect((await env.http(`/files/${link.token}`)).status).toBe(404);
    env.gw.sweep();
    expect(stored(env)).toEqual([]);
  });

  test('revoke and the sweep of orphan uploads delete the files', async () => {
    const env = setup();
    const a = await pair(env, 'Ana');
    const b = await pair(env, 'Bo');
    const id = await fileId(await upload(env, a.grant, 'x'));
    await replyWith(env, a.grant, [id]);
    const [link] = links(await call(env, a.access, 'agent_replies', { wait_seconds: 0 }));
    await fileId(await upload(env, b.grant, 'orphan'));
    expect(stored(env)).toHaveLength(2);
    await adminRequest(env.store, { kind: 'revoke', id: a.grant });
    expect((await env.http(`/files/${link.token}`)).status).toBe(404);
    expect(stored(env)).toHaveLength(1);
    env.clock.t += 3601;
    env.gw.sweep();
    expect(stored(env)).toEqual([]);
  });

  test('refusals: oversize, storage full, another person\'s file, too many files, the public listener', async () => {
    const env = setup();
    const a = await pair(env, 'Ana');
    const b = await pair(env, 'Bo');
    const big = await upload(env, a.grant, new Uint8Array(25 * 1024 * 1024 + 1));
    expect(big.status).toBe(413);
    expect(stored(env)).toEqual([]);
    {
      using db = new Database(path.join(env.store, 'data/connector.db'));
      db.run("INSERT INTO files (id, grant_id, name, type, size, created_at) VALUES ('seed', ?, 'seed', 'text/plain', ?, ?)", [a.grant, 250 * 1024 * 1024, env.clock.t]);
    }
    const full = await upload(env, a.grant, 'x');
    expect(full.status).toBe(507);
    expect(await full.json()).toEqual({ error: 'storage_full' });
    const bobs = await fileId(await upload(env, b.grant, 'x'));
    const res = await replyWith(env, a.grant, [bobs]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'unknown_file' });
    expect((await replyWith(env, b.grant, Array(11).fill(bobs))).status).toBe(400);
    expect((await upload(env, 'gnope', 'x')).status).toBe(404);
    expect((await env.http('/files', { method: 'POST', body: 'x' })).status).toBe(404);
    // A refused reply queues nothing and leaves the file free for the next one.
    expect(await call(env, a.access, 'agent_replies', { wait_seconds: 0 })).toContain('Nothing from the agent yet');
    expect((await replyWith(env, b.grant, [bobs])).status).toBe(200);
  });
});

describe('events', () => {
  const HOOK = 'https://connectors.api.openai.com/webhook/mcp-events/abc';
  const SECRET = `whsec_${randomBytes(32).toString('base64')}`;
  type Hit = { url: string; headers: Headers; body: any };

  /** A fake AI app webhook: checks each Standard Webhooks signature, echoes challenges, answers as told. */
  function setupEvents(overrides: Parameters<typeof setup>[0] = {}) {
    const hits: Hit[] = [];
    const hook = { respond: (hit: Hit): Response | Promise<Response> =>
      hit.body.type === 'verification' ? Response.json({ challenge: hit.body.challenge }) : new Response(null, { status: 200 }) };
    const env = setup(overrides, undefined, Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const raw = String(init?.body);
      const signed = `${headers.get('webhook-id')}.${headers.get('webhook-timestamp')}.${raw}`;
      const signature = `v1,${createHmac('sha256', Buffer.from(SECRET.slice(6), 'base64')).update(signed).digest('base64')}`;
      const hit = { url: String(input), headers, body: JSON.parse(raw) };
      hits.push(hit);
      if (headers.get('webhook-signature') !== signature || init?.redirect !== 'error') return new Response(null, { status: 401 });
      return hook.respond(hit);
    }, { preconnect: fetch.preconnect }));
    return { env, hits, hook, deliveries: () => hits.filter(hit => hit.body.type !== 'verification') };
  }

  const rpc = async (env: Env, access: string, method: string, params: Record<string, unknown> = {}) =>
    await (await modernRequest(env, access, method, params)).json() as any;
  const legacyRpc = async (env: Env, access: string, method: string, params: Record<string, unknown> = {}) =>
    await (await env.http('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) })).json() as any;
  const subscribe = (env: Env, access: string, name: string, delivery: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    rpc(env, access, 'events/subscribe', { name, arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: SECRET, ...delivery }, cursor: null, ...extra });
  const rows = (env: Env, sql: string) => {
    using db = new Database(path.join(env.store, 'data/connector.db'), { readonly: true });
    return db.query(sql).all() as any[];
  };
  async function until(check: () => boolean) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await Bun.sleep(10);
    }
    throw new Error('condition not reached');
  }

  test('both handshakes advertise and list the three events', async () => {
    const { env } = setupEvents();
    const { access } = await pair(env, 'Ana');
    const legacy = await legacyRpc(env, access, 'events/list');
    expect(legacy.result.events.map((event: any) => event.name)).toEqual(['agent.replied', 'task.updated', 'task.input_required']);
    for (const event of legacy.result.events) {
      expect(event).toMatchObject({ delivery: ['webhook'], inputSchema: { type: 'object', additionalProperties: false }, payloadSchema: { type: 'object' } });
    }
    expect(legacy.result.events[1].payloadSchema.properties.status.enum).toEqual(['working', 'input_required', 'completed', 'failed', 'cancelled']);
    const modern = await rpc(env, access, 'events/list');
    expect(modern.result).toMatchObject({ resultType: 'complete', events: legacy.result.events, ttlMs: 0 });
  });

  test('subscribe refuses bad deliveries without calling out, and accepts an operator host', async () => {
    const { env, hits } = setupEvents({ event_hosts: ['hooks.example.com'] });
    const { access } = await pair(env, 'Ana');
    for (const [name, delivery, extra] of [
      ['agent.removed', {}, {}],
      ['agent.replied', {}, { arguments: { room: 'x' } }],
      ['agent.replied', {}, { arguments: null }],
      ['agent.replied', { mode: 'poll' }, {}],
      ['agent.replied', { url: 'http://connectors.api.openai.com/webhook/x' }, {}],
      ['agent.replied', { url: 'https://connectors.api.openai.com:8443/webhook/x' }, {}],
      ['agent.replied', { url: 'https://connectors.api.openai.com:443/webhook/x' }, {}],
      ['agent.replied', { url: 'https://evil.example.com/webhook/x' }, {}],
      ['agent.replied', { url: 'https://user@connectors.api.openai.com/webhook/x' }, {}],
      ['agent.replied', { secret: SECRET.slice(6) }, {}],
      ['agent.replied', { secret: 'whsec_c2hvcnQ=' }, {}],
    ] as const) {
      expect((await subscribe(env, access, name, delivery, extra)).error).toMatchObject({ code: -32602 });
    }
    expect(hits).toEqual([]);
    expect((await subscribe(env, access, 'agent.replied', { url: 'https://hooks.example.com/in' })).result).toMatchObject({ id: expect.any(String) });
    for (let i = 1; i < 5; i++) expect((await subscribe(env, access, 'task.updated', { url: `${HOOK}/${i}` })).result).toBeDefined();
    const count = hits.length;
    expect((await subscribe(env, access, 'task.updated', { url: `${HOOK}/6` })).error).toMatchObject({ code: -32602 });
    expect(hits.length).toBe(count);
    // Renewing an existing subscription is not a sixth one.
    expect((await subscribe(env, access, 'task.updated', { url: `${HOOK}/1` })).result).toBeDefined();
  });

  test('a failed or wrong challenge stores nothing; a good one is verified, renewable and removable', async () => {
    const { env, hits, hook } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    const respond = hook.respond;
    for (const [answer, reason] of [
      [() => Response.json({ challenge: 'wrong' }), 'challenge_failed'],
      [() => new Response('nope', { status: 500 }), 'challenge_failed'],
      [() => { throw Object.assign(new Error('slow'), { name: 'TimeoutError' }); }, 'timeout'],
    ] as const) {
      hook.respond = answer;
      expect((await subscribe(env, access, 'agent.replied')).error).toEqual({ code: -32015, message: 'Callback endpoint error', data: { reason } });
    }
    expect(rows(env, 'SELECT * FROM subscriptions')).toEqual([]);
    hook.respond = respond;
    hits.length = 0;
    const { result } = await subscribe(env, access, 'agent.replied');
    expect(result).toEqual({ id: expect.stringMatching(/^sub_/), refreshBefore: new Date((env.clock.t + 86400) * 1000).toISOString(),
      cursor: null, truncated: false, resultType: 'complete', _meta: expect.any(Object) });
    expect(hits[0].url).toBe(HOOK);
    expect(hits[0].body).toEqual({ type: 'verification', challenge: expect.any(String) });
    expect(hits[0].headers.get('x-mcp-subscription-id')).toBe(result.id);
    env.clock.t += 100;
    expect((await subscribe(env, access, 'agent.replied')).result.id).toBe(result.id);
    expect(rows(env, 'SELECT grant_id, refresh_before FROM subscriptions')).toEqual([{ grant_id: grant, refresh_before: env.clock.t + 86400 }]);
    expect((await rpc(env, access, 'events/unsubscribe', { id: result.id })).result).toMatchObject({ resultType: 'complete' });
    expect(rows(env, 'SELECT * FROM subscriptions')).toEqual([]);
    await subscribe(env, access, 'task.updated');
    await legacyRpc(env, access, 'events/unsubscribe', { name: 'task.updated', delivery: { url: HOOK } });
    expect(rows(env, 'SELECT * FROM subscriptions')).toEqual([]);
    expect(rows(env, "SELECT kind FROM audit WHERE kind IN ('subscribed', 'unsubscribed')").map(row => row.kind))
      .toEqual(['subscribed', 'subscribed', 'unsubscribed', 'subscribed', 'unsubscribed']);
  });

  test('an unawaited reply is pushed once after the settle window, then delivered', async () => {
    const { env, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    const { result } = await subscribe(env, access, 'agent.replied');
    expect(await reply(env, grant, 'Pick one', 'e-1', ['A', 'B'])).toBe('queued');
    await until(() => deliveries().length === 1);
    const [hit] = deliveries();
    expect(hit.headers.get('x-mcp-subscription-id')).toBe(result.id);
    expect(hit.headers.get('webhook-id')).toBe(hit.body.eventId);
    expect(hit.body).toEqual({ eventId: expect.any(String), name: 'agent.replied', timestamp: expect.any(String), cursor: null,
      data: { text: 'Pick one', replied_at: new Date(env.clock.t * 1000).toISOString(), in_reply_to: 'e-1', options: ['A', 'B'], files: [] } });
    await until(() => rows(env, 'SELECT status FROM replies')[0].status === 'delivered');
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('Nothing from the agent');
    env.gw.sweep();
    expect(deliveries().length).toBe(1);
  });

  test('a reply remains exclusive during a push and interrupted delivery recovers after restart', async () => {
    const { env, hook, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    await subscribe(env, access, 'agent.replied');
    const respond = hook.respond;
    const pending = Promise.withResolvers<Response>();
    hook.respond = () => pending.promise;
    expect(await reply(env, grant, 'Pending delivery')).toBe('queued');
    await until(() => deliveries().length === 1);
    expect(rows(env, 'SELECT status FROM replies')).toEqual([{ status: 'pushing' }]);
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('Nothing from the agent');

    env.restart();
    expect(rows(env, 'SELECT status FROM replies')).toEqual([{ status: 'queued' }]);
    pending.resolve(new Response(null, { status: 200 }));
    hook.respond = respond;
    env.gw.sweep();
    await until(() => rows(env, 'SELECT status FROM replies')[0].status === 'delivered');
    expect(deliveries().map(hit => hit.body.eventId)).toEqual([deliveries()[0].body.eventId, deliveries()[0].body.eventId]);
  });

  test('a waiting call takes the reply and nothing is pushed', async () => {
    const { env, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    await subscribe(env, access, 'agent.replied');
    await poll(env, 'channel');
    const waiting = call(env, access, 'agent_message', { text: 'Hello' });
    expect(await poll(env, 'channel')).toMatchObject([{ text: 'Hello' }]);
    expect(await reply(env, grant, 'Here')).toBe('sent');
    expect(await waiting).toContain('Here');
    env.gw.sweep();
    expect(deliveries()).toEqual([]);
  });

  test('a failed push keeps the reply for agent_replies and the sweep retries it; 410 drops the subscription', async () => {
    const { env, hook, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    await subscribe(env, access, 'agent.replied');
    const respond = hook.respond;
    hook.respond = () => new Response(null, { status: 503 });
    await reply(env, grant, 'First');
    await until(() => deliveries().length === 1);
    await until(() => rows(env, 'SELECT status FROM replies')[0].status === 'queued');
    hook.respond = respond;
    env.gw.sweep();
    await until(() => deliveries().length === 2 && rows(env, 'SELECT status FROM replies')[0].status === 'delivered');
    expect(deliveries()[1].body.eventId).toBe(deliveries()[0].body.eventId);
    hook.respond = () => new Response(null, { status: 410 });
    await reply(env, grant, 'Second');
    await until(() => deliveries().length === 3);
    await until(() => rows(env, 'SELECT * FROM subscriptions').length === 0);
    expect(await call(env, access, 'agent_replies', { wait_seconds: 0 })).toContain('Second');
    expect(rows(env, 'SELECT kind FROM audit WHERE kind LIKE \'event_%\'').map(row => row.kind)).toEqual(['event_failed', 'event_sent']);
  });

  test('a reply over 256 KiB is never pushed', async () => {
    const { env, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    await subscribe(env, access, 'agent.replied');
    await reply(env, grant, 'x'.repeat(300 * 1024));
    await reply(env, grant, 'Small');
    await until(() => rows(env, "SELECT status FROM replies WHERE text IS NULL").length === 1);
    expect(deliveries().map(hit => hit.body.data.text)).toEqual(['Small']);
    expect(rows(env, 'SELECT status FROM replies ORDER BY id')).toEqual([{ status: 'queued' }, { status: 'delivered' }]);
  });

  test('another person never receives this person\'s events', async () => {
    const { env, deliveries } = setupEvents();
    const ana = await pair(env, 'Ana');
    const bo = await pair(env, 'Bo');
    await subscribe(env, bo.access, 'agent.replied', { url: `${HOOK}/bo` });
    await subscribe(env, ana.access, 'agent.replied');
    await reply(env, ana.grant, 'For Ana');
    await until(() => deliveries().length === 1);
    await until(() => rows(env, "SELECT status FROM replies")[0].status === 'delivered');
    expect(deliveries().map(hit => hit.url)).toEqual([HOOK]);
  });

  test('task events: skipped without a subscription, refused for unknown chats or names, delivered and retried from the outbox', async () => {
    const { env, hook, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    const post = async (body: object) => {
      const res = await env.sock('/task-events', { method: 'POST', body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const data = { task_id: 'T-1', title: 'Report', status: 'working', updated_at: '2026-12-04T00:00:00.000Z', secret_field: 'x' };
    expect(await post({ chat_id: `c-${grant}`, name: 'task.updated', data })).toEqual({ status: 200, body: { status: 'skipped', reason: 'no_subscription' } });
    expect(await post({ chat_id: 'c-gnobody00', name: 'task.updated', data })).toEqual({ status: 404, body: { error: 'unknown_chat' } });
    expect(await post({ chat_id: `c-${grant}`, name: 'agent.replied', data })).toEqual({ status: 400, body: { error: 'invalid_event' } });
    await subscribe(env, access, 'task.updated');
    expect(await post({ chat_id: `c-${grant}`, name: 'task.updated', data })).toEqual({ status: 200, body: { status: 'queued' } });
    await until(() => deliveries().length === 1);
    expect(deliveries()[0].body).toMatchObject({ name: 'task.updated', data: { task_id: 'T-1', title: 'Report', status: 'working', updated_at: data.updated_at } });
    expect(deliveries()[0].body.data.secret_field).toBeUndefined();
    await until(() => rows(env, 'SELECT * FROM outbox').length === 0);
    hook.respond = () => new Response(null, { status: 500 });
    await post({ chat_id: `c-${grant}`, name: 'task.updated', data: { ...data, status: 'completed' } });
    await until(() => rows(env, "SELECT kind FROM audit WHERE kind = 'event_failed'").length === 1);
    expect(deliveries()).toHaveLength(2);
    expect(rows(env, 'SELECT name FROM outbox')).toEqual([{ name: 'task.updated' }]);
    hook.respond = () => new Response(null, { status: 200 });
    env.gw.sweep();
    await until(() => deliveries().length === 3 && rows(env, 'SELECT * FROM outbox').length === 0);
    hook.respond = () => new Response(null, { status: 500 });
    await post({ chat_id: `c-${grant}`, name: 'task.updated', data });
    await until(() => deliveries().length === 4);
    env.clock.t += 3601;
    env.gw.sweep();
    expect(rows(env, 'SELECT * FROM outbox')).toEqual([]);
  });

  test('task events older than the newest taken for that task are skipped', async () => {
    const { env, deliveries } = setupEvents();
    const { access, grant } = await pair(env, 'Ana');
    await subscribe(env, access, 'task.updated');
    const post = async (task_id: string, status: string, updated_at: string) => (await (await env.sock('/task-events', { method: 'POST',
      body: JSON.stringify({ chat_id: `c-${grant}`, name: 'task.updated', data: { task_id, title: 'Report', status, updated_at } }) })).json() as any);
    expect(await post('T-1', 'completed', '2026-12-04T00:00:01.000Z')).toEqual({ status: 'queued' });
    expect(await post('T-1', 'working', '2026-12-04T00:00:00.000Z')).toEqual({ status: 'skipped', reason: 'stale' });
    expect(await post('T-1', 'completed', '2026-12-04T00:00:01.000Z')).toEqual({ status: 'queued' });
    expect(await post('T-2', 'working', '2026-12-04T00:00:00.000Z')).toEqual({ status: 'queued' });
    expect(await post('T-1', 'working', 'not a date')).toEqual({ error: 'invalid_event' });
    await until(() => deliveries().length === 3);
    expect(deliveries().map(hit => `${hit.body.data.task_id}:${hit.body.data.status}`)).toEqual(['T-1:completed', 'T-1:completed', 'T-2:working']);
    env.clock.t += 3601;
    env.gw.sweep();
    expect(rows(env, 'SELECT * FROM task_marks')).toEqual([]);
  });

  test('revoke and expiry delete subscriptions and the outbox', async () => {
    const { env, hook } = setupEvents();
    const ana = await pair(env, 'Ana');
    const bo = await pair(env, 'Bo');
    await subscribe(env, ana.access, 'task.updated');
    await subscribe(env, bo.access, 'task.updated');
    hook.respond = () => new Response(null, { status: 500 });
    await env.sock('/task-events', { method: 'POST', body: JSON.stringify({ chat_id: `c-${ana.grant}`, name: 'task.updated',
      data: { task_id: 'T-1', title: 'x', status: 'working', updated_at: '2026-12-04T00:00:00.000Z' } }) });
    expect((await adminRequest(env.store, { kind: 'revoke', id: ana.grant }) as any).status).toBe('revoked');
    expect(rows(env, 'SELECT grant_id FROM subscriptions')).toEqual([{ grant_id: bo.grant }]);
    expect(rows(env, 'SELECT * FROM outbox')).toEqual([]);
    env.clock.t += 86400;
    env.gw.sweep();
    expect(rows(env, 'SELECT * FROM subscriptions')).toEqual([]);
  });
});

test('the server imports only Bun built-ins, because the store runs a lone copy of it', async () => {
  const source = (await Bun.file(path.join(import.meta.dir, '../scripts/connector-gateway.ts')).text()).replace(/^#!.*\n/, '');
  const imports = new Bun.Transpiler({ loader: 'ts' }).scanImports(source).map(i => i.path);
  expect(imports.filter(p => !p.startsWith('node:') && !p.startsWith('bun:'))).toEqual([]);
});

test('the server serves both listeners with code generation from strings disallowed, as its sidecar runs it', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-gw-'));
  writeConfig(store, { port: 0, public_url: PUBLIC, wait_seconds: 2, rate_per_hour: 60 });
  const flag = '--disallow-code-generation-from-strings';
  const child = Bun.spawn([process.execPath, flag, path.join(import.meta.dir, '../scripts/connector-gateway.ts'), store], { stdout: 'ignore', stderr: 'pipe' });
  try {
    const reader = child.stderr.getReader();
    let log = '';
    while (!/listening on port \d+/.test(log)) {
      const { value, done } = await reader.read();
      if (done) throw new Error('gateway exited: ' + log);
      log += new TextDecoder().decode(value);
    }
    const port = /listening on port (\d+)/.exec(log)![1];
    const as = await (await fetch(`http://127.0.0.1:${port}/.well-known/oauth-authorization-server`)).json() as any;
    expect(as.issuer).toBe(PUBLIC);
    expect((await fetch('http://connector/status', { unix: socketPath(store) })).status).toBe(200);
  } finally {
    child.kill();
    await child.exited;
    fs.rmSync(store, { recursive: true, force: true });
  }
  const refused = Bun.spawnSync([process.execPath, flag, '-e', 'try { new Function("return 1"); } catch (e) { console.log(e.name); }']);
  expect(refused.stdout.toString().trim()).toBe('EvalError');
});
