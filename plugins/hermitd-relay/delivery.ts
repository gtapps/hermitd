// Only authorized, lifecycle-aware prompt events can create origins. Keep
// transport receipts here so a stopped feeder need not share our filesystem.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Feeder, feederFetch, stateDir } from './lib';

const stores = new WeakMap<Feeder, Database>();
const contacts = new Map<string, string>();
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
  if (contacts.get(key) === origin) contacts.delete(key);
  store(f).run("UPDATE replies SET state = ? WHERE scope = ? AND origin = ? AND state = 'open'",
    [ended ? 'ended' : 'cancelled', key, origin]);
}

interface Held { origin: string; body: string }

async function offer(f: Feeder, chat: string, key: string, contact: string | undefined, item: Held, timeout = contact ? 3000 : 120000) {
  const d = store(f);
  // Only a definitive refusal before emission permits automatic retry.
  const claim = d.run("UPDATE replies SET state = 'uncertain' WHERE scope = ? AND origin = ? AND state = 'pending'",
    [key, item.origin]);
  if (!claim.changes) return 'uncertain';
  let state = 'uncertain';
  let via: string | undefined;
  try {
    const response = await feederFetch(f, 'POST', '/send', {
      chat_id: chat, reply_to: item.origin, contact_id: contact, late: true, text: item.body,
    }, timeout);
    const r: any = await response.json();
    if (!contact && typeof r.via === 'string' && /^[a-z_]{1,32}$/.test(r.via)) via = r.via;
    if (r.ok === true) state = 'sent';
    else if (r.ok === false) state = r.error === 'wait' ? 'pending' : 'failed';
  } catch (e: any) {
    // Failures before a connection opens are definitive refusals.
    if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(e?.code)) state = 'pending';
  }
  try {
    d.run("UPDATE replies SET state = ?, body = CASE WHEN ? = 'sent' THEN NULL ELSE body END WHERE scope = ? AND origin = ?",
      [state, state, key, item.origin]);
  } catch { return 'uncertain'; }
  return state === 'sent' && via ? `sent (via: ${via})` : state;
}

export async function contact(f: Feeder, chat: string, origin: string) {
  const key = scope(f, chat);
  // Ordinary replies to the active prompt need no durable state. The feeder
  // still checks the exact target at send time.
  contacts.set(key, origin);
  const d = store(f);
  if (!d.run("INSERT OR IGNORE INTO replies(scope, origin, state) VALUES (?, ?, 'open')", [key, origin]).changes) return;
  const pending = d.query<Held, [string]>("SELECT origin, body FROM replies WHERE scope = ? AND state = 'pending' ORDER BY rowid LIMIT 16").all(key);
  const deadline = performance.now() + 3000;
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
  if (contacts.get(key) === a.reply_to) return foreground;
  const d = store(f);
  const row = d.query<{ state: string; digest: string | null }, [string, string]>(
    'SELECT state, digest FROM replies WHERE scope = ? AND origin = ?').get(key, a.reply_to);
  if (!row) {
    if (d.query('SELECT 1 FROM replies WHERE origin = ?').get(a.reply_to)) return 'send failed: wrong_destination';
    return;
  }
  // After restart the feeder still checks the exact target before streaming.
  if (row.state === 'open') return foreground;
  if (row.state === 'cancelled') return 'send failed: cancelled';
  if (a.final) return invalidFinal ? 'send failed: invalid_final' : 'send failed: inactive_final';
  if (a.files?.length || a.thread_id || typeof a.text !== 'string' || !a.text.trim() || Buffer.byteLength(a.text) > 65536) {
    return 'send failed: invalid_late_reply';
  }
  const digest = hash(a.text);
  if (row.digest) return row.digest === digest ? row.state : 'send failed: result_conflict';
  const saved = d.run("UPDATE replies SET body = ?, digest = ?, state = 'pending' WHERE scope = ? AND origin = ? AND state = 'ended'",
    [a.text, digest, key, a.reply_to]);
  if (!saved.changes) return 'send failed: result_conflict';
  const item = { origin: a.reply_to, body: a.text };
  const first = contacts.get(key);
  const state = await offer(f, a.chat_id, key, first, item);
  // A prompt that arrived during a contactless offer skipped this result while it was claimed.
  const current = contacts.get(key);
  return state === 'pending' && !first && current ? offer(f, a.chat_id, key, current, item) : state;
}
