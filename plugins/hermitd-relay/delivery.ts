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
    CREATE TABLE IF NOT EXISTS conversations (
      scope TEXT NOT NULL, user TEXT NOT NULL, PRIMARY KEY(scope, user)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      scope TEXT NOT NULL, delivery_id TEXT NOT NULL, digest TEXT, body TEXT,
      state TEXT NOT NULL, via TEXT, withdrawn INTEGER DEFAULT 0, PRIMARY KEY(scope, delivery_id)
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

export function closeOrigin(config: RelayConfig, f: Feeder, chat: string, origin: string, outcome: string, quote?: string) {
  const key = scope(f, chat);
  const current = contacts.get(key);
  const closing = current?.origin === origin ? current : undefined;
  if (closing) contacts.delete(key);
  const state = outcome === 'ended' || outcome === 'replaced' ? outcome : 'cancelled';
  // A stop also ends a prompt that a newer message had replaced.
  const d = store(f);
  d.transaction(() => {
    const changed = d.run(`UPDATE replies SET state = ?, body = ? WHERE scope = ? AND origin = ?
      AND (state = 'open' OR (state = 'replaced' AND ? = 'cancelled'))`,
    [state, state === 'replaced' ? quote ?? null : null, key, origin, state]).changes;
    if (!changed || state !== 'cancelled') return;
    // Withdraw here, not through conversationMessage: a stop counts even if the sender may no longer write.
    const saved = d.query<{ digest: string | null }, [string, string]>('SELECT digest FROM replies WHERE scope = ? AND origin = ?').get(key, origin);
    const users = d.query<{ user: string }, [string]>('SELECT user FROM conversations WHERE scope = ?').all(key);
    for (const part of saved?.digest?.split(' ') ?? [])
      for (const { user } of users) withdrawMessage(d, key, messageKey(key, user, `${origin}:${part}`));
  })();
  // An offer can be refused just before the contact closes. Recheck saved
  // items once on that transition, without delaying the closure receipt.
  if (closing?.user)
    void drainMessages(config, f, chat, closing.user, 16).catch(() => {});
}

type Held = { body: string } & ({ origin: string; delivery_id?: never } | { delivery_id: string; origin?: never });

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
      chat_id: chat, reply_to: item.origin, contact_id: contact, late: item.delivery_id ? undefined : true, text: item.body,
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
    if (item.delivery_id) {
      // Withdrawal may race an in-flight offer. Only a definitive wait
      // releases the claim, and then the withdrawal wins over a retry.
      d.run(`UPDATE outbox SET state = CASE WHEN withdrawn AND ? = 'pending' THEN 'withdrawn' ELSE ? END,
        body = CASE WHEN ? = 'sent' OR (withdrawn AND ? = 'pending') THEN NULL ELSE body END,
        via = ? WHERE scope = ? AND delivery_id = ?`, [state, state, state, state, state === 'sent' ? via ?? null : null, key, id]);
    } else {
      d.run("UPDATE replies SET state = ?, body = CASE WHEN ? = 'sent' THEN NULL ELSE body END WHERE scope = ? AND origin = ?",
        [state, state, key, id]);
    }
  } catch { return 'uncertain'; }
  return !item.delivery_id && state === 'sent' && via ? `sent (via: ${via})` : state;
}

export async function contact(config: RelayConfig, f: Feeder, chat: string, origin: string, user?: string) {
  const key = scope(f, chat);
  // Ordinary replies to the active prompt need no durable state. The feeder
  // still checks the exact target at send time.
  contacts.set(key, { origin, user });
  const d = store(f);
  if (!d.run("INSERT OR IGNORE INTO replies(scope, origin, state) VALUES (?, ?, 'open')", [key, origin]).changes) return;
  const pending = d.query<Held, [string]>("SELECT origin, body FROM replies WHERE scope = ? AND state = 'pending' ORDER BY rowid LIMIT 16").all(key);
  const deadline = performance.now() + 3000;
  if (user) d.run('INSERT OR IGNORE INTO conversations(scope, user) VALUES (?, ?)', [key, user]);
  for (const item of pending) {
    const remaining = Math.ceil(deadline - performance.now());
    // Leave the next result pending rather than claim it with a nearly expired timeout.
    if (remaining < 500 || await offer(f, chat, key, origin, item, remaining) !== 'sent') break;
  }
  if (user && pending.length < 16)
    await drainMessages(config, f, chat, user, 16 - pending.length, deadline);
}

// A receipt ends delivery. Only a known open origin can request closure.
// For untracked messages, send normally without a lifecycle flag.
export async function deferredReply(config: RelayConfig, f: Feeder, a: { chat_id: string; reply_to?: string; final?: boolean; text: string; files?: string[]; thread_id?: string }) {
  if (!a.reply_to || (!stores.has(f) && !fs.existsSync(file(f)))) return;
  const key = scope(f, a.chat_id);
  const invalidFinal = a.final && (a.thread_id != null || a.files?.length);
  const foreground = invalidFinal ? 'send failed: invalid_final' : a.final ? { final: true } : undefined;
  if (contacts.get(key)?.origin === a.reply_to) return foreground;
  const d = store(f);
  const row = d.query<{ state: string; digest: string | null; body: string | null }, [string, string]>(
    'SELECT state, digest, body FROM replies WHERE scope = ? AND origin = ?').get(key, a.reply_to);
  if (!row) {
    if (d.query('SELECT 1 FROM replies WHERE origin = ?').get(a.reply_to)) return 'send failed: wrong_destination';
    return;
  }
  // After restart the feeder still checks the exact target before streaming.
  if (row.state === 'open') return foreground;
  if (row.state === 'cancelled') return 'send failed: cancelled';
  if (row.state === 'replaced') {
    if (a.files?.length || a.thread_id || !validText(a.text)) return 'send failed: invalid_late_reply';
    const part = hash(a.text);
    // Remember each answer, so a stop can withdraw one that is still waiting.
    if (!d.run("UPDATE replies SET digest = coalesce(digest || ' ', '') || ? WHERE scope = ? AND origin = ? AND state = 'replaced'", [part, key, a.reply_to]).changes)
      return 'send failed: cancelled';
    const quoted = `> ${row.body}\n\n${a.text}`;
    // The quote never pushes an answer over the size limit.
    const text = row.body && validText(quoted) ? quoted : a.text;
    const sent = await conversationMessage(config, { chat_id: a.chat_id, delivery_id: `${a.reply_to}:${part}`, text }, false);
    return 'reason' in sent ? `send failed: ${sent.reason}` : sent.via ? `${sent.status} (via: ${sent.via})` : sent.status;
  }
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

// The feeder refused a reply to a prompt this relay still holds open. Wait for its closure, which
// can take as long as the ACP adapter needs to tell a follow-up from a stop (REPLACE_MS).
export async function closedReply(config: RelayConfig, f: Feeder, a: Parameters<typeof deferredReply>[2]) {
  if (!stores.has(f) || !store(f).query('SELECT 1 FROM replies WHERE scope = ? AND origin = ?').get(scope(f, a.chat_id), a.reply_to ?? '')) return;
  for (let i = 0; i < 30; i++) {
    await Bun.sleep(100);
    const receipt = await deferredReply(config, f, a);
    if (typeof receipt === 'string') return receipt;
  }
}

const refused = (reason: string) => ({ status: 'refused', reason });
const validText = (s: unknown): s is string => typeof s === 'string' && !!s.trim() && Buffer.byteLength(s) <= 65536;

type Destination = { f: Feeder; key: string; user: string };

function destination(config: RelayConfig, chat: string): Destination | undefined {
  // Never guess from a prefix or the most recent prompt. Only a negotiated
  // inbound conversation can authorize independent delivery after restart.
  const matches = config.feeders.flatMap(f => {
    if (!fs.existsSync(file(f))) return [];
    const key = scope(f, chat);
    return store(f).query<{ user: string }, [string]>('SELECT user FROM conversations WHERE scope = ? LIMIT 2')
      .all(key).map(({ user }) => ({ f, key, user }));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const messageKey = (key: string, user: string, delivery_id: string) => hash(JSON.stringify([key, user, delivery_id]));

function withdrawMessage(d: Database, key: string, id: string) {
  d.run(`INSERT INTO outbox(scope, delivery_id, state, withdrawn) VALUES (?, ?, 'withdrawn', 1)
    ON CONFLICT(scope, delivery_id) DO UPDATE SET withdrawn = 1,
    body = CASE WHEN state = 'pending' THEN NULL ELSE body END,
    state = CASE WHEN state = 'pending' THEN 'withdrawn' ELSE state END`, [key, id]);
}

export async function conversationMessage(config: RelayConfig, a: { chat_id: string; delivery_id: string; text?: string }, withdraw: boolean) {
  const { chat_id: chat, delivery_id, text } = a;
  if (!validText(chat) || !validText(delivery_id) || (!withdraw && !validText(text))) return refused('invalid_message');
  const target = destination(config, chat);
  if (!target) return refused('unknown_or_ambiguous_chat');
  const { f, key, user } = target;
  if (!f.allowedUsers.has(user)) return refused('sender_disallowed');
  const d = store(f);
  const id = messageKey(key, user, delivery_id);
  let digest: string | undefined;
  if (withdraw) {
    withdrawMessage(d, key, id);
  } else if (validText(text)) {
    digest = hash(text);
    const saved = d.run("INSERT OR IGNORE INTO outbox(scope, delivery_id, digest, body, state) VALUES (?, ?, ?, ?, 'pending')",
      [key, id, digest, text]);
    if (saved.changes) await deliver(config, chat, target, { delivery_id: id, body: text });
  }
  const receipt = d.query<{ state: string; digest: string | null; via: string | null }, [string, string]>(
    'SELECT state, digest, via FROM outbox WHERE scope = ? AND delivery_id = ?').get(key, id)!;
  if (!withdraw && receipt.digest && receipt.digest !== digest) return refused('message_conflict');
  return { status: receipt.state, ...(receipt.via ? { via: receipt.via } : {}) };
}

async function drainMessages(config: RelayConfig, f: Feeder, chat: string, user: string, limit: number, deadline?: number) {
  const d = store(f);
  const key = scope(f, chat);
  const items = d.query<Held, [string, number]>(
    "SELECT delivery_id, body FROM outbox WHERE scope = ? AND state = 'pending' ORDER BY rowid LIMIT ?").all(key, limit);
  for (const item of items) {
    const target = destination(config, chat);
    if (target?.f !== f || target.user !== user) break;
    if (await deliver(config, chat, target, item, deadline) === 'pending') break;
  }
}

async function deliver(config: RelayConfig, chat: string, { f, key, user }: Destination, item: Held, deadline?: number) {
  // A contact transition skips in-flight rows. Reconsider a definitive
  // refusal once if the contact changed during the offer.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt && destination(config, chat)?.f !== f) return 'pending';
    const current = contacts.get(key);
    if (current && current.user !== user) return 'pending';
    const budget = deadline ? Math.ceil(deadline - performance.now()) : undefined;
    if (budget !== undefined && budget < 500) return 'pending';
    const status = await offer(f, chat, key, current?.origin, item, budget);
    if (status !== 'pending' || current === contacts.get(key)) return status;
  }
  return 'pending';
}
