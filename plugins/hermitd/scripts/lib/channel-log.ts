/**
 * channel-log.ts — episodic channel-message log (bun:sqlite + FTS5).
 *
 * This is the ONLY module in the plugin that imports bun:sqlite — every other
 * search/state path stays Node-stdlib-only. Keep it that way: if a caller
 * needs sqlite, it goes through this file's exports, never a direct import.
 *
 * Storage: <hermitDir>/state/channel-log.sqlite (WAL). Created lazily on the
 * first logMessage() call — read paths (searchLog/rows/prune) never
 * create the file, so a hermit with no channel traffic never gets one.
 *
 * Schema:
 *   messages(id, ts, source, chat_id, direction, sender, sender_id, verified_id, message_id, text)
 *   messages_fts — external-content FTS5 index over messages.text, kept in
 *     sync by AFTER INSERT/DELETE triggers (external-content tables do not
 *     auto-sync).
 *
 * Every export catches internally and returns a result object — this module
 * must never throw into a fail-open hook or a CLI that needs a clean exit code.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { readSettledConfig } from './config-read';
import { channelEntry } from './channel-auth';
import { canonicalTime } from './channel-envelope';
import { clip, clipMiddle } from './sanitize';

type Json = any;

const MAX_TEXT_LEN = 8 * 1024;
const MAX_TRANSCRIPT_LEN = 64 * 1024;
/** Holds a voice note's place in its row until its transcript is saved, one per audio file. */
export const NO_TRANSCRIPT = '\n🎙️ (no transcript)';
const DEFAULT_CANDIDATE_LIMIT = 200;

/** `sender` of an outgoing row a script sent, which the model may never have seen. The model's own rows have none. */
export const NOTICE_SENDER = 'notice';

interface LogInput {
  source: string;
  chat_id: string;
  direction: 'in' | 'out';
  sender?: string | null;
  sender_id?: string | null;
  /** The id the channel vouches for: `sender_id` can be a display name on a channel that sends no id. */
  verified_id?: string | null;
  message_id?: string | null;
  thread?: string | null;
  text: string;
  ts?: string; // ISO; defaults to now
}

interface ChannelRow {
  id: number;
  ts: string;
  source: string;
  chat_id: string;
  direction: string;
  sender: string | null;
  sender_id: string | null;
  verified_id?: string | null;
  message_id: string | null;
  thread?: string | null;
  thread_unknown?: true;
  text: string;
}

function dbPath(hermitDir: string): string {
  return path.join(hermitDir, 'state', 'channel-log.sqlite');
}

function dbExists(hermitDir: string): boolean {
  try {
    return fs.existsSync(dbPath(hermitDir));
  } catch {
    return false;
  }
}

// Busy-wait budgets. Capture runs inside hooks with their own enforced timeouts
// (user-prompt-pipeline.ts: 15s shared across all its stages, channel-hook.ts:
// 5s in hooks.json), and
// bun:sqlite blocks synchronously — so the hook path must fail fast rather than
// stall past its budget and get killed. The detached cleanup writers aren't
// timeout-bound, so they can wait out real contention.
const HOOK_BUSY_TIMEOUT_MS = 500;
const CLI_BUSY_TIMEOUT_MS = 5000;

/**
 * Open the channel-log DB with a busy_timeout so a concurrent writer waits for
 * the lock instead of immediately failing with SQLITE_BUSY and dropping a
 * capture. Defaults to the short hook budget; CLI write paths pass the longer
 * one explicitly.
 */
function openDb(hermitDir: string, opts?: { readonly?: boolean; busyTimeoutMs?: number }): Database {
  const db = new Database(dbPath(hermitDir), opts?.readonly ? { readonly: true } : undefined);
  db.run(`PRAGMA busy_timeout = ${opts?.busyTimeoutMs ?? HOOK_BUSY_TIMEOUT_MS}`);
  return db;
}

/** Writes a whole copy of the log to the new file `dest`, also while the agent writes to it. Throws when it cannot. */
export function copyLog(hermitDir: string, dest: string): void {
  const db = openDb(hermitDir, { busyTimeoutMs: CLI_BUSY_TIMEOUT_MS });
  try { db.run('VACUUM INTO ?', [dest]); } finally { db.close(); }
}

/**
 * Per-channel log_chats overrides the default-on knowledge.channel_log_enabled gate.
 * Shared by channel-hook.ts (outbound) and the channel-reply-reminder stage (inbound)
 * so the "only an explicit false disables capture" rule lives in one place.
 */
function isLoggingEnabled(config: Json, source?: string): boolean {
  const override = source ? channelEntry(config, source)?.log_chats : undefined;
  if (typeof override === 'boolean') return override;
  return config?.knowledge?.channel_log_enabled !== false;
}

function ensureSchema(db: Json): void {
  db.run('PRAGMA journal_mode = WAL');
  db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      source TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      sender TEXT,
      sender_id TEXT,
      verified_id TEXT,
      message_id TEXT,
      text TEXT NOT NULL
    )
  `);
  db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text, content='messages', content_rowid='id'
    )
  `);
  db.run(`
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
    END
  `);
  db.run(`
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END
  `);
  db.run('DROP INDEX IF EXISTS messages_consolidated_idx');
  db.run('CREATE INDEX IF NOT EXISTS messages_ts_idx ON messages(ts)');
  // Schema drift is handled only here (first precedent in the repo): a DB
  // created without sender_id gains the column on the next logMessage() call.
  const columns = db.query('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
  if (columns.some(c => c.name === 'consolidated_at')) {
    try { db.run('ALTER TABLE messages DROP COLUMN consolidated_at'); }
    catch (error: any) { if (!/no such column/i.test(error?.message || '')) throw error; }
  }
  if (!columns.some((c) => c.name === 'sender_id')) {
    try {
      db.run('ALTER TABLE messages ADD COLUMN sender_id TEXT');
    } catch (e: any) {
      // A concurrent writer added it between the check and the ALTER.
      if (!/duplicate column/i.test(e?.message || '')) throw e;
    }
  }
  for (const name of ['thread', 'verified_id'].filter(name => !columns.some(c => c.name === name))) {
    try { db.run(`ALTER TABLE messages ADD COLUMN ${name} TEXT`); }
    catch (error: any) { if (!/duplicate column/i.test(error?.message || '')) throw error; }
  }
  if (db.query('PRAGMA user_version').get().user_version < 1) {
    // A failed repair is retried on the next message and must not cost this one.
    try { repairTimes(db); } catch {}
  }
}

/**
 * Rows saved before channel times were checked can hold any text in `ts`. Rows are
 * inserted in order, so one without a usable time takes the next valid row's (an
 * inbound message is usually followed by its reply), else the previous one's, else now.
 */
function repairTimes(db: Database): void {
  // Read and compare before taking the write lock: a hook logging a message waits only briefly for it.
  const saved = (db.query('SELECT id, ts FROM messages ORDER BY id DESC').all() as { id: number; ts: string }[])
    .map(row => ({ ...row, valid: canonicalTime(row.ts) }));
  let time = saved.find(row => row.valid)?.valid ?? new Date().toISOString();
  const fixes: [string, number][] = [];
  for (const row of saved) {
    time = row.valid ?? time;
    if (row.ts !== time) fixes.push([time, row.id]);
  }
  const update = db.query('UPDATE messages SET ts = ? WHERE id = ?');
  // Short writes with gaps longer than SQLite's 100 ms retry, so a waiting hook gets its turn.
  for (let i = 0; i < fixes.length; i += 20000) {
    if (i) Bun.sleepSync(120);
    db.transaction(() => { for (const fix of fixes.slice(i, i + 20000)) update.run(...fix); }).immediate();
  }
  db.run('PRAGMA user_version = 1');
}

// Shared by every write path so stored text keeps one redaction and size cap.
function cleanText(text: string, cut = clip, max = MAX_TEXT_LEN): string {
  return cut(text.replace(/(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/\S*)?[?&](?:code|state)=\S*/gi, '[sign-in callback omitted]'), max);
}

/**
 * Insert one message. Creates the DB/schema on first call for this hermit.
 * An outgoing message with a `message_id` is stored once: the model may repeat a send to check its receipt.
 * Never throws — returns { ok:false, error } on any failure so fail-open
 * hooks can decide whether to surface a marker.
 */
function logMessage(hermitDir: string, input: LogInput): { ok: boolean; error?: string } {
  try {
    const stateDir = path.join(hermitDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    const db = openDb(hermitDir);
    try {
      ensureSchema(db);
      const text = cleanText(String(input.text ?? ''), input.direction === 'out' ? clipMiddle : clip);
      if (!text) return { ok: false, error: 'empty text' };

      const ts = input.ts || new Date().toISOString();
      db.query(
        `INSERT INTO messages (ts, source, chat_id, direction, sender, sender_id, message_id, text, thread, verified_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
         WHERE ?4 <> 'out' OR NOT EXISTS (
           SELECT 1 FROM messages WHERE direction = 'out' AND source = ?2 AND chat_id = ?3 AND message_id = ?7)`
      ).run(
        ts,
        String(input.source || ''),
        String(input.chat_id || ''),
        input.direction,
        input.sender ?? null,
        input.sender_id ?? null,
        input.message_id ?? null,
        text,
        input.thread ?? null,
        input.verified_id ?? null
      );
      return { ok: true };
    } finally {
      db.close();
    }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

type InboundRow = Pick<ChannelRow, 'id' | 'text' | 'sender_id' | 'thread'>;
type MessageRef = { source: string; chat_id: string; message_id: string };

/** A message delivered twice has two rows: the one with its transcript counts, so it is not handled again. */
const findInbound = (db: Database, ref: MessageRef) =>
  db.query("SELECT * FROM messages WHERE direction = 'in' AND source = ? AND chat_id = ? AND message_id = ? ORDER BY instr(text, ?) > 0, id DESC LIMIT 1")
    .get(ref.source, ref.chat_id, ref.message_id, NO_TRANSCRIPT) as InboundRow | null;

/** One received message as the log has it, null when it is not there or the log is off. */
export function inboundRow(hermitDir: string, ref: MessageRef): InboundRow | null {
  try {
    if (!isLoggingEnabled(readSettledConfig(hermitDir), ref.source) || !dbExists(hermitDir)) return null;
    const db = openDb(hermitDir, { readonly: true, busyTimeoutMs: CLI_BUSY_TIMEOUT_MS });
    try { return findInbound(db, ref); } finally { db.close(); }
  } catch { return null; }
}

/**
 * The saved transcript of a message with one voice note. Null while one is missing, and where the row does not say
 * which file a text belongs to: several notes, or a message that arrived with no marker (its text has no quotes).
 */
export function savedTranscript(row: InboundRow | null): string | null {
  const text = row && !row.text.includes(NO_TRANSCRIPT) ? /\n🎙️ "([\s\S]*)"$/.exec(row.text)?.[1] : null;
  return text && !text.includes('"\n🎙️ "') ? text : null;
}

/** Saves a transcript on its message's row. `known`: the row already had this text. */
export function enrichInbound(
  hermitDir: string,
  input: MessageRef & { transcript: string },
): { ok: boolean; known?: true; thread?: string } {
  try {
    if (!isLoggingEnabled(readSettledConfig(hermitDir), input.source) || !dbExists(hermitDir)) return { ok: false };
    const db = openDb(hermitDir, { busyTimeoutMs: CLI_BUSY_TIMEOUT_MS });
    try {
      return db.transaction(() => {
        const row = findInbound(db, input);
        if (!row) return { ok: false };
        const thread = row.thread ?? undefined;
        const words = cleanText(input.transcript, clip, MAX_TRANSCRIPT_LEN);
        if ([`\n🎙️ ${words}\n`, `\n🎙️ "${words}"\n`].some(line => `${row.text}\n`.includes(line))) return { ok: true, known: true as const, thread };
        const text = row.text.includes(NO_TRANSCRIPT) ? row.text.replace(NO_TRANSCRIPT, () => `\n🎙️ "${words}"`) : `${row.text}\n🎙️ ${words}`;
        db.query("INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', ?, ?)").run(row.id, row.text);
        db.query('UPDATE messages SET text = ? WHERE id = ?').run(text, row.id);
        db.query('INSERT INTO messages_fts(rowid, text) VALUES (?, ?)').run(row.id, text);
        return { ok: true, thread };
      }).immediate();
    } finally { db.close(); }
  } catch { return { ok: false }; }
}

/**
 * Build a quoted, OR-joined FTS5 MATCH expression from tokenized terms.
 * Unquoted hyphenated terms (e.g. `foo-bar`) throw "no such column: bar" in
 * FTS5's default query grammar — quoting each term sidesteps that. Space
 * separation in FTS5 MATCH means AND by default; explicit OR keeps this an
 * any-term match, matching the substring scoring the rest of search.ts uses.
 */
function buildMatchExpr(terms: string[]): string {
  return terms
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(' OR ');
}

/**
 * Full-text search over the channel log, up to `limit` index matches plus, for terms
 * beyond ASCII, up to `limit` scanned ones. Returns [] (not an error) when the
 * DB doesn't exist yet — this is the feature-detect path search.ts relies on.
 * @param {object} [opts] - { since?: ISO date string, type?: string, limit?: number, scope?: { own: {source, chat_id}, channel?: string, shared: {source, chat_id}[], all?: true } }
 */
function searchLog(hermitDir: string, terms: string[], opts?: Json): ChannelRow[] {
  const o = opts || {};
  if (o.scope && !o.scope.all && (!o.scope.own?.source || !o.scope.own?.chat_id)) return [];
  // A type filter that isn't 'channel' can never match rows from this source.
  if (o.type && o.type !== 'channel') return [];
  if (!terms || terms.length === 0) return [];
  if (!dbExists(hermitDir)) return [];

  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      // The index drops accent and vowel marks saved as separate characters, or splits the
      // word there, so "दिन" would match "दान". Words with such marks are left to the scan below.
      const matchExpr = buildMatchExpr(terms.filter((t) => !/\p{M}/u.test(t)));
      const limit = typeof o.limit === 'number' ? o.limit : DEFAULT_CANDIDATE_LIMIT;
      // Filter `since` in SQL, before LIMIT — filtering after the rank-ordered
      // limit would drop in-window rows ranked past the candidate cap on a busy
      // channel. ts is stored ISO-8601 UTC, so lexical `>=` is chronological.
      const sinceDate = o.since ? new Date(o.since) : null;
      const sinceIso = sinceDate && !Number.isNaN(sinceDate.getTime()) ? sinceDate.toISOString() : null;

      // Params mirror the SQL fragment's `since` branch — push in bind order.
      const params: (string | number)[] = [matchExpr];
      if (sinceIso) params.push(sinceIso);
      let scopeSql = '';
      if (o.scope && !o.scope.all) {
        const pairs = [o.scope.own, ...o.scope.shared];
        const clauses = pairs.map((pair) => {
          params.push(pair.source, pair.chat_id);
          return '(m.source = ? AND m.chat_id = ?)';
        });
        if (o.scope.channel) {
          clauses.push('m.source = ?');
          params.push(o.scope.channel);
        }
        scopeSql = ` AND (${clauses.join(' OR ')})`;
      }
      // `m.*`: a log no session has written since threads were added has no thread column.
      const columns = 'm.*';
      const filters = `${sinceIso ? ' AND m.ts >= ?' : ''}${scopeSql}`;
      // What the caller may not see is skipped before the limit counts it.
      const hidden: (row: ChannelRow) => boolean = o.hidden ?? (() => false);
      const found: ChannelRow[] = [];
      for (const row of matchExpr === '' ? [] : db
        .query(
          `SELECT ${columns}
           FROM messages_fts f JOIN messages m ON m.id = f.rowid
           WHERE messages_fts MATCH ?${filters}
           ORDER BY rank LIMIT ?`
        )
        .iterate(...params, o.hidden ? -1 : limit) as Iterable<ChannelRow>) {
        if (found.length >= limit) break;
        if (!hidden(row)) found.push(row);
      }

      // The index holds only whole space-separated words, so it misses words inside
      // Chinese, Japanese or Thai text and words with attached particles. Terms beyond
      // ASCII also scan the saved text, by the substring rule the file search uses.
      const scanTerms = terms.filter((t) => /[^\x00-\x7f]/.test(t));
      if (scanTerms.length === 0) return found;
      const seen = new Set(found.map((row) => row.id));
      const scan = db
        .query(`SELECT ${columns} FROM messages m WHERE 1${filters} ORDER BY m.id DESC`)
        .iterate(...params.slice(1)) as Iterable<ChannelRow>;
      let scanned = 0;
      for (const row of scan) {
        if (scanned >= limit) break;
        if (seen.has(row.id) || hidden(row)) continue;
        const lower = row.text.toLowerCase();
        if (!scanTerms.some((t) => lower.includes(t))) continue;
        found.push(row);
        scanned++;
      }
      return found;
    } finally {
      db.close();
    }
  } catch {
    // Malformed MATCH expression or transient sqlite error — recall must not
    // break file search over this.
    return [];
  }
}

/**
 * All channel rows, oldest first. Absent DB → { ok:true, rows:[] }
 * (nothing to do, not a failure). Real errors → { ok:false, error }.
 */
function rows(hermitDir: string, beforeTs?: string): { ok: boolean; rows: ChannelRow[]; error?: string } {
  if (!dbExists(hermitDir)) return { ok: true, rows: [] };
  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      const rows = beforeTs
        ? (db
            .query('SELECT * FROM messages WHERE ts < ? ORDER BY ts ASC')
            .all(beforeTs) as ChannelRow[])
        : (db
            .query('SELECT * FROM messages ORDER BY ts ASC')
            .all() as ChannelRow[]);
      return { ok: true, rows };
    } finally {
      db.close();
    }
  } catch (e: any) {
    return { ok: false, rows: [], error: e?.message || String(e) };
  }
}

/**
 * Inbound rows at or after `sinceIso`, oldest first. Absent DB → [].
 *
 * For flows polling for an operator reply, bounded by time and row count.
 */
function inboundSince(hermitDir: string, sinceIso: string, limit = 50): ChannelRow[] {
  if (!dbExists(hermitDir)) return [];
  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      return db
        .query(
          `SELECT * FROM messages WHERE direction = 'in' AND ts >= ? ORDER BY ts ASC LIMIT ?`
        )
        .all(sinceIso, limit) as ChannelRow[];
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/**
 * Inbound rows in one chat after both `notBeforeIso` and the newest outbound
 * row for that chat, filtered by sender_id in SQL before LIMIT. Newest `limit`
 * rows (default 8), returned oldest first. Absent DB or any query error → [].
 */
function unaddressedSince(
  hermitDir: string,
  source: string,
  chatId: string,
  opts: { notBeforeIso: string; senderIds: string[] | null; thread?: string | null; limit?: number },
): ChannelRow[] {
  if (!dbExists(hermitDir)) return [];
  if (opts.senderIds !== null && opts.senderIds.length === 0) return [];
  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      const limit = opts.limit ?? 8;
      const thread = opts.thread ?? null;
      const params: (string | number | null)[] = [source, chatId, thread, thread, opts.notBeforeIso, source, chatId, thread];
      let senderFilter = 'AND sender_id IS NOT NULL';
      if (opts.senderIds !== null) {
        senderFilter = `AND sender_id IN (${opts.senderIds.map(() => '?').join(',')})`;
        params.push(...opts.senderIds);
      }
      params.push(limit);
      const rows = db
        .query(
          `SELECT * FROM messages
           WHERE direction = 'in'
             AND source = ?
             AND chat_id = ?
             AND (thread IS ? OR (thread IS NULL AND message_id = ?))
             AND ts > ?
             AND ts > COALESCE(
               (SELECT MAX(ts) FROM messages WHERE direction = 'out' AND source = ? AND chat_id = ? AND thread IS ?),
               ''
             )
             ${senderFilter}
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        )
        .all(...params) as ChannelRow[];
      return rows.reverse();
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/**
 * Prune rows older than the retention cutoff, regardless of review history.
 * Dream evidence comes from transcripts, independently of channel-log retention.
 * Absent DB returns ok:true, deleted:0.
 */
function prune(hermitDir: string, retentionDays: number): { ok: boolean; deleted: number; error?: string } {
  if (!dbExists(hermitDir)) return { ok: true, deleted: 0 };
  try {
    const db = openDb(hermitDir, { busyTimeoutMs: CLI_BUSY_TIMEOUT_MS });
    try {
      // Every time, not once: a session still on an older version can add bad rows after the first repair.
      repairTimes(db);
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      // Count first: DELETE's .changes is inflated by the AFTER DELETE trigger's
      // own writes into the FTS5 shadow tables, so it isn't the real row count.
      const { n } = db
        .query('SELECT COUNT(*) AS n FROM messages WHERE ts < ?')
        .get(cutoff) as { n: number };
      db.query('DELETE FROM messages WHERE ts < ?').run(cutoff);
      return { ok: true, deleted: n };
    } finally {
      db.close();
    }
  } catch (e: any) {
    return { ok: false, deleted: 0, error: e?.message || String(e) };
  }
}

/**
 * Last per-chat rows in both directions, returned oldest first. `senderIds`
 * keeps only inbound rows from those senders, filtered in SQL before LIMIT.
 */
function conversationHistory(
  hermitDir: string,
  source: string,
  chatId: string,
  { limit, senderIds, since, thread }: { limit: number; senderIds?: string[] | null; since?: string; thread?: string | null },
): (Pick<ChannelRow, 'ts' | 'direction' | 'sender' | 'text'> & Partial<ChannelRow>)[] {
  try {
    if (!Number.isInteger(limit) || limit <= 0 || !dbExists(hermitDir) || !isLoggingEnabled(readSettledConfig(hermitDir), source)) return [];
    const db = openDb(hermitDir, { readonly: true });
    try {
      const senderFilter = senderIds ? `AND (direction = 'out' OR sender_id IN (${senderIds.map(() => '?').join(',')}))` : '';
      const params: (string | number)[] = [source, chatId, ...(senderIds ?? [])];
      let filters = '';
      if (since !== undefined) { filters += ' AND ts >= ?'; params.push(since); }
      // A null thread is the chat's top level: messages without the thread attribute.
      if (thread === null) filters += ' AND thread IS NULL';
      else if (thread !== undefined) {
        filters += " AND (thread = ? OR (direction = 'out' AND thread IS NULL))";
        params.push(thread);
      }
      const details = since !== undefined || thread !== undefined ? ', sender_id, message_id' : '';
      const unknown = typeof thread === 'string' ? ", CASE WHEN direction = 'out' AND thread IS NULL THEN 1 ELSE 0 END AS thread_unknown" : '';
      const rows = db.query(
        `SELECT ts, direction, sender, text${details}${unknown} FROM messages
         WHERE source = ? AND chat_id = ? ${senderFilter}${filters}
         ORDER BY ts DESC, id DESC LIMIT ?`
      ).all(...params, limit) as (Pick<ChannelRow, 'ts' | 'direction' | 'sender' | 'text'> & Partial<ChannelRow>)[];
      for (const row of rows) {
        if (row.thread_unknown) row.thread_unknown = true;
        else delete row.thread_unknown;
        row.text = clip(row.text, MAX_TEXT_LEN);
      }
      return rows.reverse();
    } finally { db.close(); }
  } catch { return []; }
}

/**
 * What one chat or thread last said, for a message that arrives after the context was reset: the newest
 * rows from people, from the model and from scripts, oldest first, at any age. Empty once the model has
 * answered a message that arrived after `resetAt`. A script's row is no such answer: `!status` is
 * received and answered without the model. Nor is a `send_message` row (it has a `message_id`), which
 * answers no prompt. A thread also gets the top-level message that started it.
 */
export function historyBeforeReset(
  hermitDir: string,
  source: string,
  chatId: string,
  { thread, resetAt, senderIds }: { thread: string | null; resetAt: string; senderIds: string[] | null },
): Pick<ChannelRow, 'ts' | 'direction' | 'sender' | 'text'>[] {
  if (!dbExists(hermitDir)) return [];
  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      const people = senderIds ? `AND sender_id IN (${senderIds.map(() => '?').join(',')})` : '';
      const ids = senderIds ?? [];
      const answered = db.query(
        `SELECT 1 FROM messages
         WHERE source = ? AND chat_id = ? AND thread IS ? AND direction = 'out' AND sender IS NULL AND message_id IS NULL AND id > (
           SELECT MIN(id) FROM messages
           WHERE source = ? AND chat_id = ? AND thread IS ? AND direction = 'in' AND ts >= ? ${people})
         LIMIT 1`
      ).get(source, chatId, thread, source, chatId, thread, resetAt, ...ids);
      if (answered) return [];
      const rows = db.query(
        `SELECT ts, direction, sender, text, thread FROM (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY direction, thread, direction = 'out' AND sender IS NOT NULL ORDER BY ts DESC, id DESC) AS newest
           FROM messages
           WHERE source = ? AND chat_id = ? AND (direction = 'out' OR (direction = 'in' ${people}))
             AND (thread IS ? OR (direction = 'in' AND thread IS NULL AND message_id = ?)))
         WHERE newest <= 4 ORDER BY ts, id`
      ).all(source, chatId, ...ids, thread, thread) as Pick<ChannelRow, 'ts' | 'direction' | 'sender' | 'text' | 'thread'>[];
      return rows.some(row => row.direction === 'out' || row.thread !== thread) ? rows : [];
    } finally { db.close(); }
  } catch { return []; }
}

export { logMessage, searchLog, rows, inboundSince, unaddressedSince, conversationHistory, prune, dbExists, dbPath, isLoggingEnabled };
export type { LogInput, ChannelRow };


export type ReviewRow = Pick<ChannelRow, 'id' | 'ts' | 'chat_id' | 'direction' | 'sender_id' | 'message_id' | 'text'>;
type ReviewHistory = { status: 'ok'; upper_id: number; chat_ids: string[]; rows: ReviewRow[] }
  | { status: 'no_db' | 'logging_off' } | { status: 'error'; error: string };

/** Row-id range reads for role review. Discovery and text reads are separately bounded. */
export function roleReviewHistory(
  hermitDir: string, source: string,
  opts: { cursor: number; upper?: number; since?: string; chatIds?: string[]; senderIds?: string[] | null },
): ReviewHistory {
  if (!isLoggingEnabled(readSettledConfig(hermitDir), source)) return { status: 'logging_off' };
  if (!dbExists(hermitDir)) return { status: 'no_db' };
  try {
    const db = openDb(hermitDir, { readonly: true });
    try {
      let upper_id = opts.upper ?? (db.query('SELECT COALESCE(MAX(id), 0) AS id FROM messages').get() as { id: number }).id;
      const params: (string | number)[] = [source, opts.cursor, upper_id];
      let where = 'source = ? AND id > ? AND id <= ?';
      if (opts.since) { where += ' AND ts >= ?'; params.push(opts.since); }
      if (opts.senderIds) {
        where += ` AND (direction = 'out' OR sender_id IN (${opts.senderIds.map(() => '?').join(',')}))`;
        params.push(...opts.senderIds);
      }
      if (!opts.chatIds) {
        const chats = db.query(`SELECT chat_id, MIN(id) AS first FROM messages WHERE ${where} GROUP BY chat_id ORDER BY first LIMIT 33`).all(...params) as { chat_id: string; first: number }[];
        // Past 32 chats, stop the range before the 33rd chat's first row so the next run reaches it.
        if (chats.length > 32) upper_id = chats.pop()!.first - 1;
        return { status: 'ok', upper_id, chat_ids: chats.map(row => row.chat_id), rows: [] };
      }
      if (!opts.chatIds.length) return { status: 'ok', upper_id, chat_ids: [], rows: [] };
      where += ` AND chat_id IN (${opts.chatIds.map(() => '?').join(',')})`;
      params.push(...opts.chatIds);
      const rows = db.query(`SELECT id, ts, chat_id, direction, sender_id, message_id, text FROM messages WHERE ${where} ORDER BY id LIMIT 1001`).all(...params) as ReviewRow[];
      return { status: 'ok', upper_id, chat_ids: opts.chatIds, rows };
    } finally { db.close(); }
  } catch { return { status: 'error', error: 'channel_log_read_failed' }; }
}
