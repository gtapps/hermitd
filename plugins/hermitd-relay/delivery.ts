// Only authorized, lifecycle-aware prompt events can create origins. Keep
// transport receipts here so a stopped feeder need not share our filesystem.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Feeder, type RelayConfig, feederFetch, stateDir } from './lib';

const stores = new WeakMap<Feeder, Database>();
const contacts = new Map<string, { origin: string; user?: string }>();
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const scope = (f: Feeder, chat: string) => hash(JSON.stringify([f.url, f.secret, chat]));

const file = (f: Feeder) => path.join(stateDir(), `deferred-${scope(f, '')}.sqlite`);

function store(f: Feeder): Database {
  const db = stores.get(f);
  if (db) return db;
  fs.closeSync(fs.openSync(file(f), 'a', 0o600));
  const d = new Database(file(f));
  try {
    d.exec(`PRAGMA busy_timeout = 1000;
    CREATE TABLE IF NOT EXISTS replies (
      scope TEXT NOT NULL, origin TEXT NOT NULL, state TEXT NOT NULL,
      digest TEXT, body TEXT, created INTEGER DEFAULT (unixepoch()),
      PRIMARY KEY(scope, origin)
    );
    CREATE INDEX IF NOT EXISTS by_origin ON replies(origin);
    CREATE INDEX IF NOT EXISTS backlog ON replies(scope, state);
    CREATE TABLE IF NOT EXISTS assignments (
      binding TEXT PRIMARY KEY, scope TEXT NOT NULL, chat TEXT NOT NULL, user TEXT NOT NULL,
      origin TEXT NOT NULL, fingerprint TEXT NOT NULL, task TEXT UNIQUE, ack TEXT, UNIQUE(scope, origin)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      scope TEXT NOT NULL, delivery_id TEXT NOT NULL, binding TEXT NOT NULL,
      digest TEXT NOT NULL, body TEXT, state TEXT NOT NULL, via TEXT,
      result_at TEXT, checked REAL DEFAULT 0, PRIMARY KEY(scope, delivery_id), UNIQUE(binding, result_at)
    );
    CREATE INDEX IF NOT EXISTS waiting ON outbox(scope, state);
    DELETE FROM replies WHERE state NOT IN ('pending', 'uncertain') AND created < unixepoch('now', '-30 days')`);
  } catch (error) {
    d.close();
    throw error;
  }
  stores.set(f, d);
  return d;
}

export function closeOrigin(f: Feeder, chat: string, origin: string, ended: boolean) {
  const key = scope(f, chat);
  const current = contacts.get(key);
  if (current?.origin === origin) contacts.delete(key);
  store(f).run("UPDATE replies SET state = ? WHERE scope = ? AND origin = ? AND state = 'open'",
    [ended ? 'ended' : 'cancelled', key, origin]);
  // An offer can be refused just before the contact closes. Recheck saved
  // items once on that transition, without delaying the closure receipt.
  if (current?.origin === origin && current.user)
    void drainTasks(f, chat, current.user, 16, performance.now() + 3000).catch(() => {});
}

interface Held { origin: string; body: string; delivery_id?: string }

async function offer(f: Feeder, chat: string, key: string, contact: string | undefined, item: Held, timeout = contact ? 3000 : 120000) {
  const d = store(f);
  // Only a definitive refusal before emission permits automatic retry.
  const table = item.delivery_id ? 'outbox' : 'replies';
  const where = item.delivery_id ? 'scope = ? AND delivery_id = ?' : 'scope = ? AND origin = ?';
  const id = item.delivery_id ?? item.origin;
  const claim = d.run(`UPDATE ${table} SET state = 'uncertain' WHERE ${where} AND state = 'pending'`, [key, id]);
  if (!claim.changes) return 'uncertain';
  let state = 'uncertain';
  let via: string | undefined;
  try {
    const response = await feederFetch(f, 'POST', item.delivery_id ? '/publish' : '/send', {
      delivery_id: item.delivery_id,
      chat_id: chat, reply_to: item.origin, contact_id: contact, late: true, text: item.body,
    }, timeout);
    const r: any = await response.json();
    if (!contact && typeof r.via === 'string' && /^[a-z_]{1,32}$/.test(r.via)) via = r.via;
    if (r.ok === true) state = 'sent';
    else if (r.ok === false && !(item.delivery_id && r.error === 'uncertain'))
      state = r.error === 'wait' ? 'pending' : 'failed';
  } catch (e: any) {
    // Failures before a connection opens are definitive refusals.
    if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(e?.code)) state = 'pending';
  }
  try {
    d.run(`UPDATE ${table} SET state = ?, body = CASE WHEN ? = 'sent' THEN NULL ELSE body END
      ${item.delivery_id ? ', via = ?' : ''} WHERE ${where}`,
      [state, state, ...(item.delivery_id ? [state === 'sent' && via ? via : null] : []), key, id]);
  } catch { return 'uncertain'; }
  return !item.delivery_id && state === 'sent' && via ? `sent (via: ${via})` : state;
}

export async function contact(f: Feeder, chat: string, origin: string, user: string | undefined, allowed: Set<string>) {
  const key = scope(f, chat);
  // Ordinary replies to the active prompt need no durable state. The feeder
  // still checks the exact target at send time.
  contacts.set(key, { origin, user });
  const d = store(f);
  if (!d.run("INSERT OR IGNORE INTO replies(scope, origin, state) VALUES (?, ?, 'open')", [key, origin]).changes) return;
  const pending = d.query<Held, [string]>("SELECT origin, body FROM replies WHERE scope = ? AND state = 'pending' ORDER BY rowid LIMIT 16").all(key);
  const deadline = performance.now() + 3000;
  if (user && allowed.has(user) && pending.length < 16)
    await drainTasks(f, chat, user, 16 - pending.length, deadline);
  for (const item of pending) {
    const remaining = Math.ceil(deadline - performance.now());
    // Leave the next result pending rather than claim it with a nearly expired timeout.
    if (remaining < 500 || await offer(f, chat, key, origin, item, remaining) !== 'sent') break;
  }
}

// A receipt ends delivery. Only a known open origin can request closure.
// For untracked messages, send normally without a lifecycle flag.
export async function deferredReply(f: Feeder, a: { chat_id: string; reply_to?: string; final?: boolean; text: string; files?: string[]; thread_id?: string }) {
  if (!a.reply_to || (!stores.has(f) && !fs.existsSync(file(f)))) return;
  const key = scope(f, a.chat_id);
  const invalidFinal = a.final && (a.thread_id != null || a.files?.length);
  const foreground = invalidFinal ? 'send failed: invalid_final' : a.final ? { final: true } : undefined;
  if (contacts.get(key)?.origin === a.reply_to) return foreground;
  const d = store(f);
  const row = d.query<{ state: string; digest: string | null }, [string, string]>(
    'SELECT state, digest FROM replies WHERE scope = ? AND origin = ?').get(key, a.reply_to);
  if (!row) {
    if (d.query('SELECT 1 FROM replies WHERE origin = ?').get(a.reply_to)) return 'send failed: wrong_destination';
    return;
  }
  // After restart the feeder still checks the exact target before streaming.
  if (row.state === 'open') return foreground;
  if (d.query('SELECT 1 FROM assignments WHERE scope = ? AND origin = ?').get(key, a.reply_to))
    return 'send failed: accepted_task. Use publish_task for this assignment.';
  if (row.state === 'cancelled') return 'send failed: cancelled';
  if (a.final) return invalidFinal ? 'send failed: invalid_final' : 'send failed: inactive_final';
  if (a.files?.length || a.thread_id || !validText(a.text)) {
    return 'send failed: invalid_late_reply';
  }
  const digest = hash(a.text);
  if (row.digest) return row.digest === digest ? row.state : 'send failed: result_conflict';
  const saved = d.run("UPDATE replies SET body = ?, digest = ?, state = 'pending' WHERE scope = ? AND origin = ? AND state = 'ended'",
    [a.text, digest, key, a.reply_to]);
  if (!saved.changes) return 'send failed: result_conflict';
  const item = { origin: a.reply_to, body: a.text };
  const first = contacts.get(key)?.origin;
  const state = await offer(f, a.chat_id, key, first, item);
  // A prompt that arrived during a contactless offer skipped this result while it was claimed.
  const current = contacts.get(key)?.origin;
  return state === 'pending' && !first && current ? offer(f, a.chat_id, key, current, item) : state;
}

interface Assignment {
  binding: string; scope: string; chat: string; user: string; origin: string;
  fingerprint: string; task: string | null; ack: string | null;
}

const refused = (reason: string) => ({ status: 'refused', reason });
const validText = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && Buffer.byteLength(s) <= 65536;

async function channelTask({ binding, chat, user, origin }: Pick<Assignment, 'binding' | 'chat' | 'user' | 'origin'>,
  request: object, timeout = 10000) {
  const project = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const dir = path.join(project, '.hermit');
  try {
    const proc = Bun.spawn([path.join(dir, 'bin', 'hermitd-run'), 'task', 'channel', dir], {
      cwd: project, timeout, killSignal: 'SIGKILL', stderr: 'ignore', stdout: 'pipe',
      stdin: new Blob([JSON.stringify({ plugin: 'hermitd-relay', binding, chat, user, origin, ...request })]),
    });
    const text = await new Response(proc.stdout).text();
    if (await proc.exited === 0) return JSON.parse(text);
  } catch { /* Missing runner, unsupported core or timeout. Never fall back to another route. */ }
  return refused('task_unavailable');
}

export async function acceptTask(f: Feeder, allowed: Set<string>, a: {
  chat_id: string; reply_to: string; text: string; title: string; done: string; due?: string; approver?: string;
}) {
  const { chat_id: chat, reply_to: origin, text, title, done, due, approver } = a;
  if (![chat, origin, text, title, done].every(validText) || [due, approver].some(v => v !== undefined && !validText(v))) return refused('invalid_assignment');
  const key = scope(f, chat);
  const d = store(f);
  const binding = hash(JSON.stringify([key, origin]));
  const fingerprint = hash(JSON.stringify([title, done, text, due, approver]));
  const lookup = () => d.query<Assignment, [string]>('SELECT * FROM assignments WHERE binding = ?').get(binding);
  let row = lookup();
  if (!row) {
    const current = contacts.get(key);
    if (!current?.user || current.origin !== origin || !allowed.has(current.user)) return refused('inactive_prompt');
    // The feeder arbitrates Stop vs acceptance while the exact prompt is still live.
    const response: any = await (await feederFetch(f, 'POST', '/accept', { chat_id: chat, reply_to: origin, binding })).json();
    if (response.ok !== true || response.binding !== binding) return refused('inactive_prompt');
    d.run('INSERT OR IGNORE INTO assignments(binding, scope, chat, user, origin, fingerprint) VALUES (?, ?, ?, ?, ?, ?)',
      [binding, key, chat, current.user, origin, fingerprint]);
    row = lookup();
  }
  if (!row || row.fingerprint !== fingerprint || !allowed.has(row.user)) return refused('assignment_conflict');
  const task = await channelTask(row, row.task ? { id: row.task } : { title, done, due, approver });
  if (typeof task.id !== 'string' || (row.task ? task.id !== row.task || task.status !== 'open' : typeof task.created !== 'boolean'))
    return refused(task.status ?? 'task_unavailable');

  // Claim the acknowledgment before writing. Retrying acceptance can recover
  // the task after either process restarts, but never repeats ambiguous output.
  if (d.run("UPDATE assignments SET task = ?, ack = 'uncertain' WHERE binding = ? AND task IS NULL", [task.id, binding]).changes) {
    let ack = 'uncertain';
    try {
      const r: any = await (await feederFetch(f, 'POST', '/send', { chat_id: chat, reply_to: origin, text, final: true })).json();
      if (r.ok === true) ack = 'sent';
      else if (r.ok === false) ack = 'failed';
    } catch { /* The assignment survives an interrupted acknowledgment. */ }
    d.run('UPDATE assignments SET ack = ? WHERE binding = ?', [ack, binding]);
  }
  return { status: 'accepted', id: task.id, ack: lookup()?.ack, created: task.created ?? false };
}

function revoke(d: Database, binding: string) {
  d.run("UPDATE outbox SET state = 'cancelled', body = NULL WHERE binding = ? AND state = 'pending'", [binding]);
}

export async function publishTask(config: RelayConfig, a: { id: string; result_rev?: number; event_id?: string; text?: string }) {
  const { id, result_rev, event_id } = a;
  const milestone = event_id !== undefined;
  if (!validText(id)) return refused('invalid_publication');
  if (milestone) {
    if (!validText(event_id) || !validText(a.text) || result_rev !== undefined) return refused('invalid_publication');
  } else if (result_rev === undefined || !Number.isSafeInteger(result_rev) || result_rev < 1 || a.text !== undefined) {
    return refused('invalid_publication');
  }
  // Resolve by task only. A caller cannot supply a new destination on retry.
  const matches = config.feeders.flatMap(f => {
    if (!fs.existsSync(file(f))) return [];
    const row = store(f).query<Assignment, [string]>('SELECT * FROM assignments WHERE task = ?').get(id);
    return row ? [{ f, row }] : [];
  });
  if (matches.length !== 1) return refused('unknown_assignment');
  const [{ f, row }] = matches;
  const { binding, chat, scope: key, origin } = row;
  if (key !== scope(f, chat) || !(f.allowedUsers ?? config.allowedUsers).has(row.user)) return refused('wrong_destination');
  const d = store(f);
  const task = await channelTask(row, { id, result_rev });
  if (task.status === 'cancelled') {
    revoke(d, binding);
    return refused('cancelled');
  }
  if (task.id !== id || !['open', 'closed'].includes(task.status)) return refused('task_unavailable');
  const delivery_id = hash(JSON.stringify([binding, id, milestone ? 'event' : 'result', event_id ?? result_rev]));
  // Changing a completion check advances the approval revision without
  // recording a new outcome. Recover its original receipt, even if uncertain.
  const recorded = milestone ? null : task.result_at ?? null;
  const receipt = () => d.query<{ digest: string; state: string; via: string | null }, [string, string, string, string | null]>(
    'SELECT digest, state, via FROM outbox WHERE scope = ? AND (delivery_id = ? OR (binding = ? AND result_at = ?))')
    .get(key, delivery_id, binding, recorded);
  const body = milestone ? a.text : task.result;
  let saved = receipt();
  if (!saved) {
    if (!validText(body) || (milestone ? task.status !== 'open' : !validText(recorded))) return refused('invalid_result');
    d.run("INSERT INTO outbox(scope, delivery_id, binding, digest, body, result_at, state) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
      [key, delivery_id, binding, hash(body), body, recorded]);
    await deliver(f, row, { origin, body, delivery_id });
    saved = receipt()!;
  } else if (body !== undefined && saved.digest !== hash(body)) return refused('result_conflict');
  return { status: saved.state, ...(saved.via ? { via: saved.via } : {}) };
}

async function drainTasks(f: Feeder, chat: string, user: string, limit: number, deadline: number) {
  const d = store(f);
  const key = scope(f, chat);
  const items = d.query<Assignment & Held, [string, string, number]>(`SELECT a.*, o.body, o.delivery_id FROM outbox o
    JOIN assignments a ON a.binding = o.binding AND a.scope = o.scope
    WHERE o.scope = ? AND a.user = ? AND o.state = 'pending' ORDER BY o.checked, o.rowid LIMIT ?`).all(key, user, limit);
  for (const item of items) {
    if (item.chat !== chat || performance.now() + 500 > deadline) break;
    const status = await deliver(f, item, item, deadline);
    if (status !== 'sent' && status !== 'cancelled' && status !== 'unavailable') break;
  }
}

async function deliver(f: Feeder, row: Assignment, item: Held, deadline?: number) {
  const { scope: key, chat, task: id, user } = row;
  // An arriving contact skips in-flight rows. On a definitive wait, allow
  // one more claim if the contact changed during the offer.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (deadline || attempt) {
      const check = await channelTask(row, { id }, deadline ? Math.ceil(deadline - performance.now()) : undefined);
      if (check.status === 'cancelled') {
        revoke(store(f), row.binding);
        return 'cancelled';
      }
      if (!id || check.id !== id || !['open', 'closed'].includes(check.status)) {
        // Rotate unavailable records behind unexamined items, even across
        // batches. Missing authority never permits a send or drops a body.
        store(f).run("UPDATE outbox SET checked = unixepoch('subsec') WHERE scope = ? AND delivery_id = ? AND state = 'pending'",
          [key, item.delivery_id!]);
        return 'unavailable';
      }
    }
    const current = contacts.get(key);
    if (current && current.user !== user) return 'pending';
    const budget = deadline ? Math.ceil(deadline - performance.now()) : undefined;
    if (budget !== undefined && budget < 500) return 'pending';
    const status = await offer(f, chat, key, current?.origin, item, budget);
    if (status !== 'pending' || current === contacts.get(key)) return status;
    if (deadline && performance.now() + 500 > deadline) break;
  }
  return 'pending';
}
