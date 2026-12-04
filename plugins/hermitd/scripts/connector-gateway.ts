#!/usr/bin/env bun
/**
 * The connector's trusted server. It runs outside the agent's reach (its own Docker
 * service, or a host tmux session) and owns everything the agent must not rewrite:
 * sign-in, pairing, the per-person cap and the message record.
 *
 *   bun connector-gateway.ts <store>
 *
 * Two listeners. Public TCP (the operator's tunnel points here): OAuth discovery,
 * registration, authorize, token, and `/mcp` with the two tools a person's AI app calls.
 * Unix socket `<store>/bridge/connector.sock` (the agent's channel dials it):
 * `GET /events`, `POST /files`, `POST /replies`, `GET /status`. The public listener serves
 * none of the socket routes; it serves each delivered file at `/files/<token>` until the link expires.
 *
 * Self-contained: Bun built-ins only, because the host lifecycle copies this file
 * into the store and runs the copy.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Database } from 'bun:sqlite';

// OAuth callbacks of the AI apps that may add the connector, as each vendor documents them:
// Claude https://www.claude.com/docs/connectors/building/authentication, ChatGPT
// https://developers.openai.com/apps-sdk/build/auth, Grok https://docs.x.com/x-ads-api/mcp,
// Gemini https://developers.google.com/connected-apps/mcp/oauth. Only these receive a code.
const CALLBACKS = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^https:\/\/chatgpt\.com\/connector_platform_oauth_redirect$/,
  /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]+$/,
  /^https:\/\/grok\.com\/connectors-oauth-exchange-code\/$/,
  /^https:\/\/oauth-redirect\.googleusercontent\.com\/[ar]\/[A-Za-z0-9][A-Za-z0-9._~-]*$/,
];
const isAppCallback = (uri: unknown): uri is string => typeof uri === 'string' && CALLBACKS.some(re => re.test(uri));
const CIMD_HOSTS = new Set(['claude.ai', 'chatgpt.com', 'grok.com', 'oauth-redirect.googleusercontent.com']);
const CIMD_TIMEOUT_MS = 5_000;
const MAX_CIMD_BYTES = 64 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0, O, 1, I, L
const CODE_LENGTH = 8;
const CODE_TTL_S = 600;
const MAX_OPEN_CODES = 20;
const AUTH_CODE_TTL_S = 300;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 86400;
const ORPHAN_CLIENT_TTL_S = 3600;
const PUBLIC_LIMIT_PER_MINUTE = 60;
const POLL_HOLD_S = 25;
const CONNECTED_GRACE_S = 10;
const SETTLE_MS = 1500;
const MAX_TEXT = 8000;
const MAX_WAIT_S = 200;
const AUDIT_TTL_S = 30 * 86400;
const MAX_FILES = 10;
const MAX_OPTIONS = 10;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_GRANT_FILE_BYTES = 250 * 1024 * 1024;
const FILE_LINK_TTL_S = 86400;
const ORPHAN_FILE_TTL_S = 3600;

const NOTHING_YET = 'Nothing from the agent yet. Call agent_replies to check again.';
const OFFLINE = 'The agent is offline; your message is held and will reach it when it is back.';
const DECLINED_CHOICE = 'The person declined to choose an option.';
const CAP_REFUSAL = 'Refused: the hourly message limit for this person is reached. Try again later.';
const UNCERTAIN = 'The agent restarted before answering and may not have received your message.';

const MCP_VERSION = '2026-07-28';
const MCP_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const MCP_TASKS = 'io.modelcontextprotocol/tasks';
const TASK_WAIT_S = 30 * 60;
const TASK_RETENTION_S = 60 * 60;
const TASK_POLL_MS = 3000;
const OPEN_TASK = "status IN ('working', 'input_required')";
const MCP_CAPABILITIES = { tools: {} };
const MCP_SERVER_INFO = { name: 'hermitd-connector', version: '1' };
const MCP_COMPLETE = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': MCP_SERVER_INFO } };
const MCP_CACHE = { ttlMs: 0, cacheScope: 'public' };

type Config = { port: number; public_url: string; wait_seconds: number; rate_per_hour: number };
type FileLink = { name: string; url: string; expires_at: number };
type Reply = { id: number; text: string; reply_to: string | null; created_at: number; files: FileLink[]; options: string[] | null };
type Question = { key: string; message: string; options: string[] };
type Task = {
  id: string;
  grant_id: string;
  status: 'working' | 'input_required' | 'completed' | 'cancelled';
  created_at: number;
  updated_at: number;
  result: string | null;
  question: string | null;
};
type Waiter = { resolve: (replies: Reply[] | null) => void; settle?: Timer };
export type GatewayOptions = { now?: () => number; fetch?: typeof fetch; port?: number; hostname?: string; pollHoldSeconds?: number; settleMs?: number };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = () => b64url(randomBytes(32));
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const toolText = (text: string, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
type ToolResult = ReturnType<typeof toolText>;

function headerMatches(header: string | null, expected: unknown): boolean {
  if (header === null || typeof expected !== 'string') return false;
  if (header.startsWith('=?base64?') && header.endsWith('?=')) {
    try { header = Buffer.from(atob(header.slice(9, -2)), 'latin1').toString('utf8'); }
    catch { return false; }
  }
  return header === expected;
}

function pairingCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  return [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function page(title: string, body: string, refresh?: string): Response {
  const meta = refresh ? `<meta http-equiv="refresh" content="3;url=${escapeHtml(refresh)}">` : '';
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${meta}<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}code{font-size:2rem;letter-spacing:.2em}</style></head>
<body>${body}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

function schema(db: Database): void {
  db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, redirect_uri TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, code TEXT NOT NULL, client_id TEXT NOT NULL, challenge TEXT NOT NULL,
  state TEXT, created_at INTEGER NOT NULL, grant_id TEXT);
CREATE TABLE IF NOT EXISTS auth_codes (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, client_id TEXT NOT NULL, challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, label TEXT NOT NULL, client_id TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL, client_id TEXT NOT NULL, kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, grant_id TEXT NOT NULL, text TEXT, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, reported INTEGER NOT NULL DEFAULT 0, sent_at INTEGER);
CREATE TABLE IF NOT EXISTS replies (id INTEGER PRIMARY KEY AUTOINCREMENT, grant_id TEXT NOT NULL, text TEXT, reply_to TEXT,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, options TEXT);
CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, reply_id INTEGER, name TEXT NOT NULL, type TEXT NOT NULL,
  size INTEGER NOT NULL, created_at INTEGER NOT NULL, link_hash TEXT UNIQUE, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result TEXT, question TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_open_grant ON tasks (grant_id) WHERE ${OPEN_TASK};
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT);
CREATE INDEX IF NOT EXISTS events_grant ON events (grant_id, created_at);
CREATE INDEX IF NOT EXISTS replies_grant ON replies (grant_id, status);
CREATE INDEX IF NOT EXISTS files_grant ON files (grant_id, reply_id);`);
  db.transaction(() => {
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(events)').all();
    if (!columns.some(column => column.name === 'sent_at')) db.exec('ALTER TABLE events ADD COLUMN sent_at INTEGER');
    const replyColumns = db.query<{ name: string }, []>('PRAGMA table_info(replies)').all();
    if (!replyColumns.some(column => column.name === 'options')) db.exec('ALTER TABLE replies ADD COLUMN options TEXT');
  }).immediate();
}

export function startGateway(store: string, options: GatewayOptions = {}) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const pollHold = options.pollHoldSeconds ?? POLL_HOLD_S;
  const settleMs = options.settleMs ?? SETTLE_MS;
  const config: Config = JSON.parse(fs.readFileSync(path.join(store, 'sidecar/connector.json'), 'utf8'));
  const issuer = config.public_url.replace(/\/+$/, '');
  const resource = `${issuer}/mcp`;
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource`;
  const waitDefault = Math.min(config.wait_seconds, MAX_WAIT_S);
  const dataDir = path.join(store, 'data');
  const adminDir = path.join(dataDir, 'admin');
  const filesDir = path.join(dataDir, 'files');
  const sock = path.join(store, 'bridge/connector.sock');
  fs.mkdirSync(adminDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });

  const db = new Database(path.join(dataDir, 'connector.db'), { create: true });
  schema(db);
  const audit = (kind: string, ref: string | null = null) => db.run('INSERT INTO audit (ts, kind, ref) VALUES (?, ?, ?)', [now(), kind, ref]);

  // ---- channel connection and waiting callers --------------------------------
  let openPolls = 0;
  let lastPollEnd = 0;
  const connected = () => openPolls > 0 || now() - lastPollEnd < CONNECTED_GRACE_S;
  let wakePoll: (() => void)[] = [];
  const waiters = new Map<string, Waiter>();
  const taskSettles = new Map<string, Timer>();

  const grantLabel = (id: string) => (db.query('SELECT label FROM grants WHERE id = ?').get(id) as { label: string } | null)?.label ?? id;
  const liveGrant = (id: string) => !!db.query('SELECT 1 FROM grants WHERE id = ? AND revoked_at IS NULL').get(id);

  /** Hand over the queued replies, minting each attached file's link now, so its lifetime starts at delivery. */
  function takeReplies(grant: string): Reply[] {
    const rows = db.query("SELECT id, text, reply_to, created_at, options FROM replies WHERE grant_id = ? AND status = 'queued' ORDER BY id").all(grant) as (Omit<Reply, 'options'> & { options: string | null })[];
    db.transaction(() => { for (const row of rows) {
      db.run("UPDATE replies SET status = 'delivered', text = NULL, options = NULL WHERE id = ?", [row.id]);
      const files = db.query('SELECT id, name FROM files WHERE reply_id = ? ORDER BY rowid').all(row.id) as { id: string; name: string }[];
      row.files = files.map(file => {
        const link = token();
        const expires = now() + FILE_LINK_TTL_S;
        db.run('UPDATE files SET link_hash = ?, expires_at = ? WHERE id = ?', [sha(link), expires, file.id]);
        return { name: file.name, url: `${issuer}/files/${link}`, expires_at: expires };
      });
    } })();
    return rows.map(row => ({ ...row, options: row.options === null ? null : JSON.parse(row.options) }));
  }

  /** Delete the matching file rows and their bytes. */
  function removeFiles(where: string, params: (string | number)[]): void {
    const ids = db.query(`DELETE FROM files WHERE ${where} RETURNING id`).all(...params) as { id: string }[];
    for (const { id } of ids) fs.rmSync(path.join(filesDir, id), { force: true });
  }

  /** Report each uncertain event of this grant once, then forget its text. */
  function takeUncertain(grant: string): number {
    const rows = db.query("SELECT id FROM events WHERE grant_id = ? AND status = 'uncertain' AND reported = 0").all(grant) as { id: number }[];
    for (const row of rows) db.run('UPDATE events SET reported = 1, text = NULL WHERE id = ?', [row.id]);
    return rows.length;
  }

  function render(grant: string, replies: Reply[] | null): string {
    const lines: string[] = [];
    if (takeUncertain(grant)) lines.push(UNCERTAIN);
    if (replies?.length) {
      for (const r of replies) {
        const at = new Date(r.created_at * 1000).toISOString();
        const files = r.files.map(f => `\nFile: ${f.name} ${f.url} (link works until ${new Date(f.expires_at * 1000).toISOString()})`);
        const choices = r.options?.map(option => `\n- ${option}`).join('') ?? '';
        lines.push(`[${at}]${r.reply_to ? ` (in reply to ${r.reply_to})` : ''} ${r.text}${choices}${files.join('')}`);
      }
    } else lines.push(NOTHING_YET);
    return lines.join('\n\n');
  }

  const openTask = (grant: string) => db.query<Task, [string]>(
    `SELECT * FROM tasks WHERE grant_id = ? AND ${OPEN_TASK}`).get(grant);

  function clearTaskSettle(grant: string): void {
    clearTimeout(taskSettles.get(grant));
    taskSettles.delete(grant);
  }

  function finishTask(task: Task, result: ToolResult | null): void {
    clearTaskSettle(task.grant_id);
    db.run('UPDATE tasks SET status = ?, updated_at = ?, result = ?, question = NULL WHERE id = ?',
      [result ? 'completed' : 'cancelled', now(), result ? JSON.stringify(result) : null, task.id]);
  }

  function expireTask(task: Task): boolean {
    if (task.status !== 'working' || task.updated_at + TASK_WAIT_S > now() || taskSettles.has(task.grant_id)) return false;
    db.transaction(() => finishTask(task, toolText(render(task.grant_id, null))))();
    return true;
  }

  function settleTask(grant: string): void {
    taskSettles.delete(grant);
    db.transaction(() => {
      const task = openTask(grant);
      if (!task) return;
      const replies = takeReplies(grant);
      if (!replies.length) return;
      const rendered = render(grant, replies);
      const previous = task.result ? (JSON.parse(task.result) as ToolResult).content[0].text : '';
      const result = toolText(previous ? `${previous}\n\n${rendered}` : rendered);
      const question = task.question ? JSON.parse(task.question) as Question : null;
      const options = question ? replies.at(-1)?.options : replies.findLast(reply => reply.options)?.options;
      if (!options) {
        finishTask(task, result);
        return;
      }
      const message = replies.map(reply => reply.text).join('\n\n');
      const next: Question = { key: token(), message: question ? `${question.message}\n\n${message}` : message, options };
      db.run("UPDATE tasks SET status = 'input_required', updated_at = ?, result = ?, question = ? WHERE id = ?",
        [now(), JSON.stringify(result), JSON.stringify(next), task.id]);
    })();
  }

  function armTaskSettle(grant: string): void {
    clearTaskSettle(grant);
    taskSettles.set(grant, setTimeout(() => settleTask(grant), settleMs));
  }

  function startTask(grant: string): object {
    waiters.get(grant)?.resolve(null);
    const time = now();
    const task: Task = { id: token(), grant_id: grant, status: 'working', created_at: time, updated_at: time, result: null, question: null };
    db.run('INSERT INTO tasks (id, grant_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [task.id, grant, task.status, time, time]);
    if (db.query("SELECT 1 FROM replies WHERE grant_id = ? AND status = 'queued'").get(grant)) armTaskSettle(grant);
    return { ...taskView(task), resultType: 'task' };
  }

  function taskView(task: Task): object {
    const date = (seconds: number) => new Date(seconds * 1000).toISOString();
    const question = task.question ? JSON.parse(task.question) as Question : null;
    return {
      taskId: task.id, status: task.status,
      createdAt: date(task.created_at), lastUpdatedAt: date(task.updated_at),
      ttlMs: question ? null : (TASK_RETENTION_S + task.updated_at - task.created_at) * 1000,
      pollIntervalMs: TASK_POLL_MS,
      ...(task.status === 'working' && !connected() ? { statusMessage: OFFLINE } : {}),
      ...(task.status === 'completed' && task.result ? { result: JSON.parse(task.result) } : {}),
      ...(question ? { inputRequests: { [question.key]: {
        method: 'elicitation/create',
        params: {
          mode: 'form', message: question.message,
          requestedSchema: {
            type: 'object', properties: { answer: { type: 'string', enum: question.options } }, required: ['answer'],
          },
        },
      } } } : {}),
    };
  }

  function getTask(grant: string, id: unknown): Task | null {
    if (typeof id !== 'string') return null;
    const find = db.query<Task, [string, string]>('SELECT * FROM tasks WHERE id = ? AND grant_id = ?');
    const task = find.get(id, grant);
    return task && expireTask(task) ? find.get(id, grant) : task;
  }

  /** (Re)start the quiet window after which a waiter collects what has arrived. */
  function armSettle(grant: string, waiter: Waiter): void {
    clearTimeout(waiter.settle);
    waiter.settle = setTimeout(() => waiter.resolve(takeReplies(grant)), settleMs);
  }

  /**
   * One waiter per grant: a newer call takes over and the older returns "nothing yet".
   * A caller that hangs up stops waiting, so its replies stay queued for the next call.
   */
  function waitForReplies(grant: string, seconds: number, signal: AbortSignal): Promise<Reply[] | null> {
    const queued = db.query("SELECT 1 FROM replies WHERE grant_id = ? AND status = 'queued'").get(grant);
    waiters.get(grant)?.resolve(null);
    return new Promise(resolve => {
      const waiter: Waiter = { resolve: value => { clearTimeout(timer); clearTimeout(waiter.settle); if (waiters.get(grant) === waiter) waiters.delete(grant); resolve(value); } };
      const timer = setTimeout(() => waiter.resolve(takeReplies(grant)), seconds * 1000);
      waiters.set(grant, waiter);
      if (queued) armSettle(grant, waiter);
      if (signal.aborted) waiter.resolve(null);
      else signal.addEventListener('abort', () => waiter.resolve(null), { once: true });
    });
  }

  /** Wait, then render; a caller that hung up gets nothing, so no notice is spent on it. */
  async function collect(grant: string, seconds: number, signal: AbortSignal): Promise<object> {
    const replies = await waitForReplies(grant, seconds, signal);
    return toolText(signal.aborted ? NOTHING_YET : render(grant, replies));
  }

  function notifyReply(grant: string): boolean {
    const waiter = waiters.get(grant);
    if (waiter) {
      armSettle(grant, waiter);
      return true;
    }
    const task = openTask(grant);
    if (!task || expireTask(task)) return false;
    armTaskSettle(task.grant_id);
    return true;
  }

  // ---- public rate limit ----------------------------------------------------
  let windowStart = 0;
  let windowCount = 0;
  function publicLimited(): boolean {
    const t = now();
    if (t - windowStart >= 60) { windowStart = t; windowCount = 0; }
    return ++windowCount > PUBLIC_LIMIT_PER_MINUTE;
  }

  // ---- OAuth ---------------------------------------------------------------
  function authServerMetadata() {
    return {
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`, client_id_metadata_document_supported: true, response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'], authorization_response_iss_parameter_supported: true,
    };
  }

  async function register(req: Request): Promise<Response> {
    let body: any;
    try { body = await req.json(); } catch { return json({ error: 'invalid_client_metadata' }, 400); }
    const uris = body?.redirect_uris;
    if (!Array.isArray(uris) || new Set(uris).size !== 1 || !isAppCallback(uris[0])) {
      return json({ error: 'invalid_redirect_uri', error_description: 'Register exactly one callback of a supported AI app.' }, 400);
    }
    const callback: string = uris[0];
    const id = `cl-${b64url(randomBytes(12))}`;
    db.run('INSERT INTO clients (id, redirect_uri, created_at) VALUES (?, ?, ?)', [id, callback, now()]);
    audit('client_registered', id);
    return json({ client_id: id, client_id_issued_at: now(), redirect_uris: [callback], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, 201);
  }

  const clientCallback = (id: string) =>
    (db.query('SELECT redirect_uri FROM clients WHERE id = ?').get(id) as { redirect_uri: string } | null)?.redirect_uri;

  async function acceptsClientDocument(url: URL, clientId: string, callback: unknown): Promise<boolean> {
    if (url.protocol !== 'https:' || !CIMD_HOSTS.has(url.host) || url.username || url.password || !isAppCallback(callback)) {
      return false;
    }

    try {
      const fetchDocument = options.fetch ?? fetch;
      const res = await fetchDocument(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(CIMD_TIMEOUT_MS) });
      if (!res.ok) {
        await res.body?.cancel();
        return false;
      }
      if (!res.body) return false;
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Leaving the loop early cancels the stream. Count bytes before retaining each chunk.
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > MAX_CIMD_BYTES) return false;
        chunks.push(chunk);
      }
      const document = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      return document?.client_id === clientId && Array.isArray(document.redirect_uris) && document.redirect_uris.includes(callback);
    } catch {
      return false;
    }
  }

  function hasPairingCapacity(): boolean {
    const open = (db.query('SELECT COUNT(*) AS n FROM requests WHERE grant_id IS NULL AND created_at > ?').get(now() - CODE_TTL_S) as { n: number }).n;
    return open < MAX_OPEN_CODES;
  }

  async function authorize(params: URLSearchParams): Promise<Response> {
    const requestId = params.get('request');
    if (requestId) return authorizeStatus(requestId);
    const clientId = params.get('client_id') ?? '';
    const callback = params.get('redirect_uri');
    const unknownClient = () => page('Sign-in refused', '<p>Unknown client. Add the connector again from your app.</p>');
    const clientUrl = URL.parse(clientId);
    if (!clientUrl) {
      const registeredCallback = clientCallback(clientId);
      if (!registeredCallback) return unknownClient();
      if (callback !== registeredCallback) return page('Sign-in refused', '<p>Unexpected callback address.</p>');
    }
    const challenge = params.get('code_challenge');
    if (params.get('response_type') !== 'code' || params.get('code_challenge_method') !== 'S256' || !challenge) {
      return page('Sign-in refused', '<p>This sign-in needs an S256 code challenge.</p>');
    }
    const tooManySignIns = () => page('Try again later', '<p>Too many sign-ins are waiting. Try again later.</p>');
    if (!hasPairingCapacity()) return tooManySignIns();
    if (clientUrl) {
      if (!await acceptsClientDocument(clientUrl, clientId, callback)) return unknownClient();
      if (!hasPairingCapacity()) return tooManySignIns();
      db.run(`INSERT INTO clients (id, redirect_uri, created_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET redirect_uri = excluded.redirect_uri, created_at = excluded.created_at`, [clientId, callback, now()]);
    }
    const id = token();
    const code = pairingCode();
    db.run('INSERT INTO requests (id, code, client_id, challenge, state, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [id, code, clientId, challenge, params.get('state'), now()]);
    audit('pairing_requested', clientId);
    return waitingPage(id, code);
  }

  function waitingPage(id: string, code: string): Response {
    return page('Pairing code', `<h1>Pairing code</h1><p><code>${escapeHtml(code)}</code></p>
<p>Give this code to the agent's operator. This page continues by itself once they approve it. The code is valid for 10 minutes.</p>`,
    `/authorize?request=${encodeURIComponent(id)}`);
  }

  function authorizeStatus(id: string): Response {
    const row = db.query('SELECT * FROM requests WHERE id = ?').get(id) as any;
    if (!row) return page('Sign-in expired', '<p>This sign-in has ended. Add the connector again from your app.</p>');
    if (!row.grant_id) {
      if (now() - row.created_at >= CODE_TTL_S) {
        db.run('DELETE FROM requests WHERE id = ?', [id]);
        return page('Sign-in expired', '<p>The pairing code expired. Add the connector again from your app.</p>');
      }
      return waitingPage(id, row.code);
    }
    const callback = clientCallback(row.client_id);
    if (!callback) return page('Sign-in expired', '<p>This sign-in has ended. Add the connector again from your app.</p>');
    const code = token();
    db.run('INSERT INTO auth_codes (hash, grant_id, client_id, challenge, expires_at) VALUES (?, ?, ?, ?, ?)',
      [sha(code), row.grant_id, row.client_id, row.challenge, now() + AUTH_CODE_TTL_S]);
    db.run('DELETE FROM requests WHERE id = ?', [id]);
    const target = new URL(callback);
    target.searchParams.set('code', code);
    if (row.state) target.searchParams.set('state', row.state);
    target.searchParams.set('iss', issuer);
    return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store' } });
  }

  function issueTokens(grant: string, client: string) {
    const access = token();
    const refresh = token();
    for (const [value, kind, ttl] of [[access, 'access', ACCESS_TTL_S], [refresh, 'refresh', REFRESH_TTL_S]] as const) {
      db.run('INSERT INTO tokens (hash, grant_id, client_id, kind, expires_at) VALUES (?, ?, ?, ?, ?)', [sha(value), grant, client, kind, now() + ttl]);
    }
    return json({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh });
  }

  async function tokenEndpoint(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const invalid = () => json({ error: 'invalid_grant' }, 400);
    const client = form.get('client_id') ?? '';
    if (form.get('grant_type') === 'authorization_code') {
      const row = db.query('SELECT * FROM auth_codes WHERE hash = ?').get(sha(form.get('code') ?? '')) as any;
      if (!row || row.used || row.expires_at <= now() || row.client_id !== client) return invalid();
      const callback = clientCallback(client);
      if (!callback || (form.get('redirect_uri') && form.get('redirect_uri') !== callback)) return invalid();
      const verifier = form.get('code_verifier') ?? '';
      if (b64url(createHash('sha256').update(verifier).digest()) !== row.challenge) return invalid();
      db.run('UPDATE auth_codes SET used = 1 WHERE hash = ?', [row.hash]);
      if (!liveGrant(row.grant_id)) return invalid();
      audit('signed_in', row.grant_id);
      return issueTokens(row.grant_id, client);
    }
    if (form.get('grant_type') === 'refresh_token') {
      const row = db.query("SELECT * FROM tokens WHERE hash = ? AND kind = 'refresh'").get(sha(form.get('refresh_token') ?? '')) as any;
      if (!row || row.used || row.expires_at <= now() || row.client_id !== client || !liveGrant(row.grant_id)) return invalid();
      db.run('UPDATE tokens SET used = 1 WHERE hash = ?', [row.hash]);
      return issueTokens(row.grant_id, client);
    }
    return json({ error: 'unsupported_grant_type' }, 400);
  }

  function bearerGrant(req: Request): string | null {
    const header = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) return null;
    const row = db.query("SELECT grant_id FROM tokens WHERE hash = ? AND kind = 'access' AND expires_at > ?").get(sha(match[1]), now()) as { grant_id: string } | null;
    return row && liveGrant(row.grant_id) ? row.grant_id : null;
  }

  // ---- MCP -----------------------------------------------------------------
  const TOOLS = [
    {
      name: 'agent_message',
      description: 'Send a message to the agent in this person\'s own chat with it. The result is the agent\'s new messages in that chat, which may not answer this message yet. They may include file links. Relay them as written, links included, and never answer for the agent. If nothing arrived yet, call agent_replies later.',
      inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'The message, as the person said it.' } }, required: ['text'] },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: 'agent_replies',
      description: 'Check for the agent\'s new messages in this person\'s chat, waiting briefly. They may include file links. Relay them as written, links included, and never answer for the agent.',
      inputSchema: { type: 'object', properties: { wait_seconds: { type: 'number', description: `How long to wait, at most ${MAX_WAIT_S}.` } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
  ];

  function queueMessage(grant: string, text: string): boolean {
    const hour = (db.query('SELECT COUNT(*) AS n FROM events WHERE grant_id = ? AND created_at > ?').get(grant, now() - 3600) as { n: number }).n;
    if (hour >= config.rate_per_hour) return false;
    db.run("INSERT INTO events (grant_id, text, status, created_at) VALUES (?, ?, 'pending', ?)", [grant, text, now()]);
    audit('message', grant);
    for (const wake of wakePoll.splice(0)) wake();
    return true;
  }

  function updateTask(grant: string, id: unknown, responses: unknown): void {
    if (typeof id !== 'string' || !responses || typeof responses !== 'object') return;
    const task = openTask(grant);
    if (!task || task.id !== id || !task.question || !task.result) return;
    const question = JSON.parse(task.question) as Question;
    if (Object.keys(responses).length !== 1 || !Object.hasOwn(responses, question.key)) return;
    const response = (responses as Record<string, { action?: unknown; content?: { answer?: unknown } }>)[question.key];
    if (response?.action === 'cancel') {
      finishTask(task, JSON.parse(task.result));
      return;
    }
    const answer = response?.content?.answer;
    let text: string;
    if (response?.action === 'decline') text = DECLINED_CHOICE;
    else if (response?.action === 'accept' && typeof answer === 'string' && question.options.includes(answer)) text = answer;
    else return;
    db.transaction(() => {
      if (!queueMessage(grant, text)) {
        finishTask(task, toolText(CAP_REFUSAL, true));
        return;
      }
      db.run("UPDATE tasks SET status = 'working', updated_at = ?, result = NULL, question = NULL WHERE id = ?", [now(), id]);
    })();
  }

  async function agentMessage(grant: string, text: unknown, signal: AbortSignal, background: boolean): Promise<object> {
    if (typeof text !== 'string' || !text.trim()) return toolText('Refused: the message is empty.', true);
    if (text.length > MAX_TEXT) return toolText(`Refused: the message is over ${MAX_TEXT} characters.`, true);
    if (/<\/?channel/i.test(text)) return toolText('Refused: the message contains channel markup.', true);
    if (!queueMessage(grant, text)) return toolText(CAP_REFUSAL, true);
    const task = openTask(grant);
    if (task) finishTask(task, toolText('The conversation continued in your newer message.'));
    if (background) return startTask(grant);
    if (!connected()) return toolText(OFFLINE);
    return collect(grant, waitDefault, signal);
  }

  async function agentReplies(grant: string, wait: unknown, signal: AbortSignal): Promise<object> {
    const task = openTask(grant);
    if (task && !expireTask(task)) return toolText('The reply will arrive on the running background task.');
    const seconds = typeof wait === 'number' && Number.isFinite(wait) ? Math.max(0, Math.min(MAX_WAIT_S, wait)) : waitDefault;
    return collect(grant, seconds, signal);
  }

  async function mcp(req: Request, server: any): Promise<Response> {
    const grant = bearerGrant(req);
    if (!grant) return json({ error: 'invalid_token' }, 401, { 'www-authenticate': `Bearer resource_metadata="${metadataUrl}"` });
    if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    let msg: any;
    try { msg = await req.json(); } catch { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
    if (msg?.id === undefined || msg?.id === null) return new Response(null, { status: 202 });
    const meta = msg.params?._meta;
    const modern = meta != null && Object.hasOwn(meta, MCP_VERSION_KEY);
    const error = (error: object, status = 200) => json({ jsonrpc: '2.0', id: msg.id, error }, status);
    if (modern) {
      const requested = meta[MCP_VERSION_KEY];
      if (requested !== MCP_VERSION) {
        return error({ code: -32022, message: 'Unsupported protocol version', data: { supported: [MCP_VERSION], requested } }, 400);
      }
      if (!headerMatches(req.headers.get('MCP-Protocol-Version'), requested)
        || !headerMatches(req.headers.get('Mcp-Method'), msg.method)
        || (msg.method === 'tools/call' && !headerMatches(req.headers.get('Mcp-Name'), msg.params?.name))) {
        return error({ code: -32020, message: 'Header mismatch' }, 400);
      }
    }
    const reply = (result: object) => json({ jsonrpc: '2.0', id: msg.id, result: modern ? { ...MCP_COMPLETE, ...result } : result });
    switch (msg.method) {
      case 'server/discover':
        if (!modern) break;
        return reply({
          supportedVersions: [MCP_VERSION, '2025-11-25', '2025-06-18'],
          capabilities: { ...MCP_CAPABILITIES, extensions: { [MCP_TASKS]: {} } }, ...MCP_CACHE,
        });
      case 'initialize':
        if (modern) break;
        return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: MCP_CAPABILITIES, serverInfo: MCP_SERVER_INFO });
      case 'ping':
        if (modern) break;
        return reply({});
      case 'tools/list': return reply(modern ? { tools: TOOLS, ...MCP_CACHE } : { tools: TOOLS });
      case 'tools/call': {
        const args = msg.params?.arguments ?? {};
        const name = msg.params?.name;
        if (name === 'agent_message') {
          server.timeout(req, waitDefault + 10);
          const extensions = meta?.['io.modelcontextprotocol/clientCapabilities']?.extensions;
          const background = modern && extensions != null && Object.hasOwn(extensions, MCP_TASKS);
          return reply(await agentMessage(grant, args.text, req.signal, background));
        }
        if (name === 'agent_replies') { server.timeout(req, MAX_WAIT_S + 10); return reply(await agentReplies(grant, args.wait_seconds, req.signal)); }
        return error({ code: -32602, message: 'Unknown tool' });
      }
      case 'tasks/get':
      case 'tasks/cancel': {
        if (!modern) break;
        const task = getTask(grant, msg.params?.taskId);
        if (!task) return error({ code: -32602, message: 'Unknown task' });
        if (msg.method === 'tasks/get') return reply(taskView(task));
        if (task.status === 'working' || task.status === 'input_required') finishTask(task, null);
        return reply({});
      }
      case 'tasks/update':
        if (!modern) break;
        updateTask(grant, msg.params?.taskId, msg.params?.inputResponses);
        return reply({});
    }
    return error({ code: -32601, message: 'Method not found' }, modern ? 404 : 200);
  }

  function download(link: string, method: string): Response {
    const row = db.query(`SELECT files.* FROM files JOIN grants ON grants.id = files.grant_id
      WHERE files.link_hash = ? AND files.expires_at > ? AND grants.revoked_at IS NULL`).get(sha(link), now()) as any;
    if (!row) return new Response('Not found', { status: 404 });
    if (method === 'GET') audit('file_download', row.grant_id);
    return new Response(method === 'HEAD' ? null : Bun.file(path.join(filesDir, row.id)), {
      headers: {
        'content-type': row.type, 'content-length': String(row.size),
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox',
        'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer',
      },
    });
  }

  async function publicFetch(req: Request, server: any): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
      return json({ resource, authorization_servers: [issuer], bearer_methods_supported: ['header'] });
    }
    if (req.method === 'GET' && p === '/.well-known/oauth-authorization-server') return json(authServerMetadata());
    if (p === '/register' && req.method === 'POST') return publicLimited() ? json({ error: 'rate_limited' }, 429) : register(req);
    if (p === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      const params = req.method === 'GET' ? url.searchParams : new URLSearchParams(await req.text());
      // The waiting page's own refresh creates nothing, so only new sign-ins count.
      if (!params.get('request') && publicLimited()) return new Response('Too many requests. Try again later.', { status: 429 });
      return authorize(params);
    }
    if (p === '/token' && req.method === 'POST') return tokenEndpoint(req);
    // No publicLimited() here: that budget is shared with sign-in, and a 256-bit token cannot be guessed.
    if (p.startsWith('/files/') && (req.method === 'GET' || req.method === 'HEAD')) return download(p.slice('/files/'.length), req.method);
    if (p === '/mcp') return mcp(req, server);
    return new Response('Not found', { status: 404 });
  }

  // ---- agent socket ---------------------------------------------------------
  function markInstance(instance: string): void {
    const last = (db.query("SELECT value FROM meta WHERE key = 'instance'").get() as { value: string } | null)?.value;
    if (last === instance) return;
    if (last !== undefined) db.run("UPDATE events SET status = 'uncertain' WHERE status = 'sent'");
    db.run("INSERT INTO meta (key, value) VALUES ('instance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [instance]);
  }

  function pending(after: number) {
    return db.query("SELECT id, grant_id, text, created_at FROM events WHERE status = 'pending' AND id > ? ORDER BY id").all(after) as any[];
  }

  async function events(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const after = Number(url.searchParams.get('after') ?? 0) || 0;
    const instance = url.searchParams.get('instance');
    if (!instance) return json({ error: 'instance_required' }, 400);
    markInstance(instance);
    openPolls++;
    try {
      let rows = pending(after);
      if (!rows.length) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, pollHold * 1000);
          function done() { clearTimeout(timer); wakePoll = wakePoll.filter(w => w !== done); resolve(); }
          wakePoll.push(done);
          req.signal.addEventListener('abort', done);
        });
        if (req.signal.aborted) return new Response(null, { status: 499 });
        rows = pending(after);
      }
      const out = db.transaction(() => rows.map(row => {
        db.run("UPDATE events SET status = 'sent', sent_at = ? WHERE id = ?", [now(), row.id]);
        return { id: row.id, chat_id: `c-${row.grant_id}`, message_id: `e-${row.id}`, user_id: row.grant_id,
          user: grantLabel(row.grant_id), ts: new Date(row.created_at * 1000).toISOString(), via: 'claude_app', text: row.text };
      }))();
      return json({ events: out });
    } finally { openPolls--; lastPollEnd = now(); }
  }

  const chatGrant = (chat: unknown) => typeof chat === 'string' && chat.startsWith('c-') && liveGrant(chat.slice(2)) ? chat.slice(2) : '';

  /** Store one file for a later reply; its bytes live under a random id, never the person's file name. */
  async function upload(req: Request): Promise<Response> {
    const grant = chatGrant(req.headers.get('x-chat-id'));
    if (!grant) return json({ error: 'unknown_chat' }, 404);
    let name = req.headers.get('x-file-name') ?? '';
    try { name = decodeURIComponent(name); } catch {}
    name = Array.from(name.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f]/g, '')).slice(0, 128).join('') || 'file';
    const declared = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const type = /^[\w.+-]+\/[\w.+-]+$/.test(declared) ? declared : 'application/octet-stream';
    const id = randomBytes(16).toString('hex');
    const file = path.join(filesDir, id);
    let size: number;
    try { size = await Bun.write(file, new Response(req.body)); } catch { fs.rmSync(file, { force: true }); return json({ error: 'upload_failed' }, 400); }
    const used = (db.query('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE grant_id = ? AND (expires_at IS NULL OR expires_at > ?)').get(grant, now()) as { n: number }).n;
    const refusal = size > MAX_FILE_BYTES ? json({ error: 'file_too_large' }, 413)
      : used + size > MAX_GRANT_FILE_BYTES ? json({ error: 'storage_full' }, 507) : null;
    if (refusal) { fs.rmSync(file, { force: true }); return refusal; }
    db.run('INSERT INTO files (id, grant_id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)', [id, grant, name, type, size, now()]);
    return json({ file_id: id });
  }

  async function replies(req: Request): Promise<Response> {
    let body: any;
    try { body = await req.json(); } catch { return json({ error: 'invalid_body' }, 400); }
    const grant = chatGrant(body?.chat_id);
    if (!grant) return json({ error: 'unknown_chat' }, 404);
    if (typeof body.text !== 'string' || !body.text) return json({ error: 'empty_text' }, 400);
    const options: unknown = body.options;
    if (options !== undefined && (!Array.isArray(options) || !options.length || options.length > MAX_OPTIONS
      || new Set(options).size !== options.length
      || !options.every(option => typeof option === 'string' && option.trim() && option.length <= MAX_TEXT && !/<\/?channel/i.test(option)))) {
      return json({ error: 'invalid_options' }, 400);
    }
    const files = body.files ?? [];
    if (!Array.isArray(files) || !files.every(f => typeof f === 'string')) return json({ error: 'invalid_files' }, 400);
    if (files.length > MAX_FILES) return json({ error: 'too_many_files' }, 400);
    const queued = db.transaction(() => {
      const { lastInsertRowid } = db.run("INSERT INTO replies (grant_id, text, reply_to, status, created_at, options) VALUES (?, ?, ?, 'queued', ?, ?)",
        [grant, body.text, typeof body.reply_to === 'string' ? body.reply_to : null, now(), options === undefined ? null : JSON.stringify(options)]);
      for (const id of new Set(files as string[])) {
        if (!db.run('UPDATE files SET reply_id = ? WHERE id = ? AND grant_id = ? AND reply_id IS NULL', [lastInsertRowid, id, grant]).changes) throw new Error('unknown_file');
      }
    });
    try { queued(); } catch { return json({ error: 'unknown_file' }, 400); }
    db.run("UPDATE events SET status = 'answered', text = NULL WHERE grant_id = ? AND status = 'sent'", [grant]);
    audit('reply', grant);
    return json({ status: notifyReply(grant) ? 'sent' : 'queued' });
  }

  function status(): Response {
    const grants = (db.query('SELECT COUNT(*) AS n FROM grants WHERE revoked_at IS NULL').get() as { n: number }).n;
    const { unanswered, oldest } = db.query<{ unanswered: number; oldest: number | null }, []>(`
      SELECT COUNT(*) AS unanswered, MIN(events.sent_at) AS oldest
      FROM grants JOIN events ON events.grant_id = grants.id
      WHERE grants.revoked_at IS NULL AND events.status = 'sent'
    `).get()!;
    return json({
      ok: true,
      port: publicServer.port,
      channel: connected() ? 'polling' : 'absent',
      unanswered,
      oldest_unanswered_at: oldest === null ? null : new Date(oldest * 1000).toISOString(),
      grants,
    });
  }

  function socketFetch(req: Request): Promise<Response> | Response {
    const p = new URL(req.url).pathname;
    if (req.method === 'GET' && p === '/events') return events(req);
    if (req.method === 'POST' && p === '/files') return upload(req);
    if (req.method === 'POST' && p === '/replies') return replies(req);
    if (req.method === 'GET' && p === '/status') return status();
    return new Response('Not found', { status: 404 });
  }

  // ---- admin handshake and housekeeping --------------------------------------
  function applyAdmin(request: any): object {
    if (request?.kind === 'pair') {
      const code = String(request.code ?? '').toUpperCase();
      const row = db.query('SELECT * FROM requests WHERE code = ? AND grant_id IS NULL AND created_at > ?').get(code, now() - CODE_TTL_S) as any;
      if (!row) return { status: 'refused', reason: 'unknown_code' };
      const count = (db.query('SELECT COUNT(*) AS n FROM grants').get() as { n: number }).n;
      const id = `g${b64url(randomBytes(6)).replace(/[-_]/g, 'x')}`;
      const label = typeof request.name === 'string' && request.name.trim() ? request.name.trim().slice(0, 64) : `person-${count + 1}`;
      db.run('INSERT INTO grants (id, label, client_id, created_at) VALUES (?, ?, ?, ?)', [id, label, row.client_id, now()]);
      db.run('UPDATE requests SET grant_id = ? WHERE id = ?', [id, row.id]);
      audit('paired', id);
      return { status: 'paired', id, label, requested_seconds_ago: now() - row.created_at };
    }
    if (request?.kind === 'list') {
      return { grants: db.query('SELECT id, label, created_at FROM grants WHERE revoked_at IS NULL ORDER BY created_at').all() };
    }
    if (request?.kind === 'revoke') {
      const id = String(request.id ?? '');
      if (!liveGrant(id)) return { status: 'refused', reason: 'unknown_grant' };
      db.run('UPDATE grants SET revoked_at = ? WHERE id = ?', [now(), id]);
      db.run('DELETE FROM tokens WHERE grant_id = ?', [id]);
      db.run('DELETE FROM tasks WHERE grant_id = ?', [id]);
      clearTaskSettle(id);
      removeFiles('grant_id = ?', [id]);
      waiters.get(id)?.resolve(null);
      audit('revoked', id);
      return { status: 'revoked', id };
    }
    return { status: 'refused', reason: 'unknown_request' };
  }

  function drainAdmin(): void {
    let names: string[];
    try { names = fs.readdirSync(adminDir).filter(n => n.endsWith('.request.json')); } catch { return; }
    for (const name of names) {
      const file = path.join(adminDir, name);
      let result: object;
      try { result = applyAdmin(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { result = { status: 'refused', reason: 'unreadable_request' }; }
      const out = path.join(adminDir, name.replace('.request.json', '.result.json'));
      fs.writeFileSync(`${out}.tmp`, JSON.stringify(result), { mode: 0o600 });
      fs.renameSync(`${out}.tmp`, out);
      fs.rmSync(file, { force: true });
    }
  }

  function sweep(): void {
    const t = now();
    for (const task of db.query<Task, [number]>("SELECT * FROM tasks WHERE status = 'working' AND updated_at <= ?").all(t - TASK_WAIT_S)) {
      expireTask(task);
    }
    db.run("DELETE FROM tasks WHERE status IN ('completed', 'cancelled') AND updated_at <= ?", [t - TASK_RETENTION_S]);
    db.run('DELETE FROM clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM grants) AND id NOT IN (SELECT client_id FROM requests)', [t - ORPHAN_CLIENT_TTL_S]);
    // An approved request whose page never came back to collect its code is gone after twice the TTL.
    db.run('DELETE FROM requests WHERE created_at < ? AND (grant_id IS NULL OR created_at < ?)', [t - CODE_TTL_S, t - 2 * CODE_TTL_S]);
    db.run('DELETE FROM auth_codes WHERE expires_at < ?', [t]);
    db.run('DELETE FROM tokens WHERE expires_at < ? OR used = 1', [t]);
    db.run('DELETE FROM audit WHERE ts < ?', [t - AUDIT_TTL_S]);
    db.run('DELETE FROM events WHERE text IS NULL AND created_at < ?', [t - AUDIT_TTL_S]);
    db.run("DELETE FROM replies WHERE status = 'delivered' AND created_at < ?", [t - AUDIT_TTL_S]);
    removeFiles('expires_at <= ? OR (reply_id IS NULL AND created_at < ?) OR grant_id IN (SELECT id FROM grants WHERE revoked_at IS NOT NULL)', [t, t - ORPHAN_FILE_TTL_S]);
    try {
      for (const name of fs.readdirSync(adminDir)) {
        const file = path.join(adminDir, name);
        if (name.endsWith('.result.json') && fs.statSync(file).mtimeMs < Date.now() - 3600_000) fs.rmSync(file, { force: true });
      }
    } catch {}
  }

  fs.rmSync(sock, { force: true });
  const publicServer = Bun.serve({ hostname: options.hostname ?? '127.0.0.1', port: options.port ?? config.port, fetch: publicFetch });
  // The agent socket is private, so its idle timeout covers the long poll server-wide: on Bun
  // 1.4.2 a per-request `server.timeout` (even 0) did not hold a 25 s request on a Unix socket
  // listener, while `idleTimeout` did. Bun's types omit `idleTimeout` for `unix`, hence the cast.
  const socketServer = Bun.serve({ unix: sock, idleTimeout: pollHold + 10, maxRequestBodySize: MAX_FILE_BYTES + 64 * 1024, fetch: socketFetch } as unknown as Parameters<typeof Bun.serve>[0]);
  const adminTimer = setInterval(drainAdmin, 500);
  const sweepTimer = setInterval(sweep, 60_000);
  drainAdmin();
  for (const { grant_id } of db.query<{ grant_id: string }, []>(`SELECT grant_id FROM tasks WHERE ${OPEN_TASK} AND EXISTS
    (SELECT 1 FROM replies WHERE grant_id = tasks.grant_id AND status = 'queued')`).all()) {
    armTaskSettle(grant_id);
  }

  return {
    port: publicServer.port,
    socket: sock,
    sweep,
    drainAdmin,
    stop() {
      clearInterval(adminTimer);
      clearInterval(sweepTimer);
      for (const grant of taskSettles.keys()) clearTaskSettle(grant);
      for (const waiter of [...waiters.values()]) waiter.resolve(null);
      for (const wake of wakePoll.splice(0)) wake();
      publicServer.stop(true);
      socketServer.stop(true);
      // Released callers still render their answer; close the database after they have.
      setTimeout(() => db.close(), 0);
    },
  };
}

if (import.meta.main) {
  const store = process.argv[2];
  if (!store) { console.error('usage: connector-gateway.ts <store>'); process.exit(1); }
  const gateway = startGateway(path.resolve(store), { hostname: process.env.CONNECTOR_HOSTNAME || undefined });
  console.error(`[connector] listening on port ${gateway.port}, socket ${gateway.socket}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { gateway.stop(); process.exit(0); });
}
