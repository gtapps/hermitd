import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { conversationHistory, dbExists, enrichInbound, inboundRow, logMessage, NO_TRANSCRIPT, prune, rows, savedTranscript, searchLog } from '../scripts/lib/channel-log';
import { historyFor, markUnfinished } from '../scripts/lib/channel-recovery';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('conversation-history-');
afterAll(cleanup);

test('inbound enrichment preserves sender and body, is searchable and idempotent', () => {
  const dir = freshDir();
  const target = { source: 'custom', chat_id: 'chat', message_id: 'voice' };
  logMessage(dir, { ...target, direction: 'in', sender: 'Alice', sender_id: 'alice', text: '(attachment)' });
  logMessage(dir, { ...target, direction: 'out', text: 'outbound unchanged' });
  const input = { ...target, transcript: 'Buy kumquats tomorrow' };
  expect(enrichInbound(dir, input)).toEqual({ ok: true });
  expect(enrichInbound(dir, input)).toEqual({ ok: true, known: true });
  const found = searchLog(dir, ['kumquats']);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ ...target, sender: 'Alice', text: '(attachment)\n🎙️ Buy kumquats tomorrow', direction: 'in' });
  expect(rows(dir).rows[0].sender_id).toBe('alice');
  expect(rows(dir).rows[1].text).toBe('outbound unchanged');
  expect(searchLog(dir, ['attachment'])).toHaveLength(1);
});

test('a transcript is kept up to 64 KB, found by its last words, and read as history up to 8 KB', () => {
  const dir = freshDir();
  const target = { source: 'custom', chat_id: 'chat', message_id: 'voice' };
  const long = `${'word '.repeat(12_000)}kumquats`;
  logMessage(dir, { ...target, direction: 'in', text: `(attachment)${NO_TRANSCRIPT}` });
  expect(enrichInbound(dir, { ...target, transcript: long })).toEqual({ ok: true });
  expect(savedTranscript(inboundRow(dir, target))).toBe(long);
  expect(searchLog(dir, ['kumquats'])).toHaveLength(1);
  expect(searchLog(dir, ['transcript'])).toEqual([]);
  expect(conversationHistory(dir, 'custom', 'chat', { limit: 5 })[0].text).toHaveLength(8 * 1024);
  expect(enrichInbound(dir, { ...target, message_id: 'voice', transcript: 'x'.repeat(70_000) })).toEqual({ ok: true });
  expect(rows(dir).rows[0].text.length).toBe(`(attachment)\n🎙️ "${long}"\n🎙️ `.length + 64 * 1024);
});

test('a message delivered again keeps what was saved for it, also when one of its notes failed', () => {
  const dir = freshDir();
  const target = { source: 'custom', chat_id: 'chat', message_id: 'voice' };
  const row = { ...target, direction: 'in' as const, text: `(attachment)${NO_TRANSCRIPT.repeat(2)}` };
  logMessage(dir, row);
  expect(enrichInbound(dir, { ...target, transcript: 'first' })).toEqual({ ok: true });
  logMessage(dir, row);
  expect(enrichInbound(dir, { ...target, transcript: 'first' })).toEqual({ ok: true, known: true });
});

test('a row without a marker never answers for a second file, and equal text is saved once', () => {
  const dir = freshDir();
  const target = { source: 'custom', chat_id: 'chat', message_id: 'voice' };
  logMessage(dir, { ...target, direction: 'in', thread: 'T1', text: '(attachment)' });
  expect(enrichInbound(dir, { ...target, transcript: 'yes please' })).toEqual({ ok: true, thread: 'T1' });
  expect(savedTranscript(inboundRow(dir, target))).toBeNull();
  expect(enrichInbound(dir, { ...target, transcript: 'yes' })).toEqual({ ok: true, thread: 'T1' });
  expect(enrichInbound(dir, { ...target, transcript: 'yes please' })).toEqual({ ok: true, known: true, thread: 'T1' });
  expect(rows(dir).rows[0].text).toBe('(attachment)\n🎙️ yes please\n🎙️ yes');
});

test('enrichment with logging off or no row is a no-op and never creates a database', () => {
  const dir = freshDir();
  const input = { source: 'custom', chat_id: 'chat', message_id: 'voice', transcript: 'spoken' };
  expect(enrichInbound(dir, input)).toEqual({ ok: false });
  expect(dbExists(dir)).toBe(false);
  logMessage(dir, { ...input, direction: 'in', text: '(attachment)' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ knowledge: { channel_log_enabled: false } }));
  expect(enrichInbound(dir, input)).toEqual({ ok: false });
  expect(rows(dir).rows[0].text).toBe('(attachment)');
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  expect(enrichInbound(dir, { ...input, message_id: 'absent' })).toEqual({ ok: false });
});

test('history selects the newest rows across both directions in chronological order', () => {
  const dir = freshDir();
  const rows = [
    { ts: '2026-09-12T10:03:00Z', direction: 'out', sender: 'helper', text: 'result' },
    { ts: '2026-09-12T10:01:00Z', direction: 'in', sender: 'alice', text: 'task' },
    { ts: '2026-09-12T10:02:00Z', direction: 'out', sender: 'helper', text: 'working' },
    { ts: '2026-09-12T10:02:00Z', direction: 'in', sender: 'bob', text: 'steering' },
  ] as const;
  for (const row of rows) expect(logMessage(dir, { source: 'discord', chat_id: 'thread', ...row }).ok).toBe(true);
  logMessage(dir, { source: 'discord', chat_id: 'other', ...rows[0], text: 'another chat' });
  logMessage(dir, { source: 'telegram', chat_id: 'thread', ...rows[0], text: 'another source' });
  expect(conversationHistory(dir, 'discord', 'thread', { limit: 3 })).toEqual([rows[2], rows[3], rows[0]]);
  expect(conversationHistory(dir, 'discord', 'thread', { limit: 0 })).toEqual([]);
});

test('missing, disabled, and unreadable logs return an empty history', () => {
  const dir = freshDir();
  expect(conversationHistory(dir, 'discord', 'thread', { limit: 10 })).toEqual([]);
  expect(dbExists(dir)).toBe(false);
  logMessage(dir, { source: 'discord', chat_id: 'thread', direction: 'in', text: 'old message' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ knowledge: { channel_log_enabled: false } }));
  expect(conversationHistory(dir, 'discord', 'thread', { limit: 10 })).toEqual([]);
  const broken = freshDir();
  fs.mkdirSync(path.join(broken, 'state'));
  fs.writeFileSync(path.join(broken, 'state', 'channel-log.sqlite'), 'not a database');
  expect(conversationHistory(broken, 'discord', 'thread', { limit: 10 })).toEqual([]);
});


test('all message directions redact local sign-in callbacks and preserve other URLs', () => {
  const dir = freshDir();
  const ordinary = 'https://example.com/callback?code=public http://localhost:3000/health';
  for (const direction of ['in', 'out'] as const) {
    for (const callback of ['http://localhost:1234/callback?code=secret', '127.0.0.1/callback?state=private', 'HTTPS://LOCALHOST/callback?x=1&code=secret', 'http://localhost:1234?code=secret', 'http://[::1]:1234/callback?code=secret']) {
      expect(logMessage(dir, { source: 'custom', chat_id: 'home', direction, text: `before ${callback} after ${ordinary}` }).ok).toBe(true);
    }
  }
  const rows = conversationHistory(dir, 'custom', 'home', { limit: 10 });
  expect(rows).toHaveLength(10);
  for (const row of rows) expect(row.text).toBe(`before [sign-in callback omitted] after ${ordinary}`);
});

test('history filters since and threads while retaining unknown outbound threads', () => {
  const dir = freshDir();
  const base = { source: 'custom', chat_id: 'chat', sender_id: 'alice', text: 'message' };
  for (const row of [
    { direction: 'in', thread: 'one', ts: '2026-09-12T10:00:00Z' },
    { direction: 'in', thread: 'one', ts: '2026-09-12T10:01:00Z' },
    { direction: 'in', thread: 'two', ts: '2026-09-12T10:02:00Z' },
    { direction: 'in', ts: '2026-09-12T10:03:00Z' },
    { direction: 'out', ts: '2026-09-12T10:04:00Z' },
    { direction: 'out', thread: 'two', ts: '2026-09-12T10:05:00Z' },
  ] as const) expect(logMessage(dir, { ...base, ...row }).ok).toBe(true);
  const history = conversationHistory(dir, 'custom', 'chat', {
    limit: 10, since: '2026-09-12T10:01:00Z', thread: 'one', senderIds: ['alice'],
  });
  expect(history.map(row => row.ts)).toEqual(['2026-09-12T10:01:00Z', '2026-09-12T10:04:00Z']);
  expect(history[0].thread_unknown).toBeUndefined();
  expect(history[1].thread_unknown).toBe(true);
  expect(conversationHistory(dir, 'custom', 'chat', { limit: 10, since: '2026-09-12T10:04:00Z' })).toHaveLength(2);
  expect(conversationHistory(dir, 'custom', 'chat', { limit: 10, thread: 'one', senderIds: [] })).toHaveLength(1);
});


test('existing databases gain thread storage once across repeated writes', () => {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, 'state'));
  const file = path.join(dir, 'state', 'channel-log.sqlite');
  const db = new Database(file);
  db.run(`CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, source TEXT NOT NULL,
    chat_id TEXT NOT NULL, direction TEXT NOT NULL, sender TEXT, sender_id TEXT,
    message_id TEXT, text TEXT NOT NULL
  )`);
  db.close();
  for (let i = 0; i < 2; i++) {
    expect(logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'in', text: 'hello', thread: 'topic' }).ok).toBe(true);
  }
  expect(rows(dir).rows.map(row => row.thread)).toEqual(['topic', 'topic']);
  const migrated = new Database(file, { readonly: true });
  try {
    const columns = migrated.query('PRAGMA table_info(messages)').all() as { name: string }[];
    expect(columns.filter(column => column.name === 'thread')).toHaveLength(1);
  } finally { migrated.close(); }
});


describe('rows saved with an unchecked channel time', () => {
  const HOUR = 3600000;
  const now = Date.now();
  const iso = (ago: number) => new Date(now - ago).toISOString();
  // Rows an earlier version saved: its schema, no user_version, times as each channel sent them.
  function seed(times: string[]) {
    const dir = freshDir();
    for (let i = 0; i < times.length; i++) logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'in', text: `row${i}` });
    const db = new Database(path.join(dir, 'state', 'channel-log.sqlite'));
    times.forEach((ts, i) => db.query('UPDATE messages SET ts = ? WHERE id = ?').run(ts, i + 1));
    db.run('PRAGMA user_version = 0');
    db.close();
    return dir;
  }
  const saved = (dir: string) => Object.fromEntries(rows(dir).rows.map(row => [row.text, row.ts]));
  const mixed = [
    'Mon, 01 Jun 2020 00:00:00 GMT', iso(200 * 24 * HOUR),
    String((now - 3 * HOUR) / 1000), String(now - 3 * HOUR), iso(3 * HOUR),
    iso(HOUR).replace('Z', '+01:00'), iso(HOUR), '2099-01-01T00:00:00.000Z', 'just now',
  ];
  const repaired = {
    row2: iso(3 * HOUR), row3: iso(3 * HOUR), row4: iso(3 * HOUR),
    row5: iso(2 * HOUR), row6: iso(HOUR), row7: iso(HOUR), row8: iso(HOUR),
  };

  test('prune repairs before deleting, and a second run changes nothing', () => {
    const dir = seed(mixed);
    expect(prune(dir, 90)).toEqual({ ok: true, deleted: 2 });
    expect(saved(dir)).toEqual(repaired);
    expect(prune(dir, 90)).toEqual({ ok: true, deleted: 0 });
    expect(saved(dir)).toEqual(repaired);
    expect(searchLog(dir, ['row2'], { since: iso(4 * HOUR) })).toHaveLength(1);
    expect(searchLog(dir, ['row0'])).toEqual([]);
  });

  test('the first logged message repairs once, and prune still repairs rows added later', () => {
    const dir = seed(mixed);
    const log = () => logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'out', text: 'new' });
    expect(log().ok).toBe(true);
    expect(saved(dir)).toMatchObject({ row0: iso(200 * 24 * HOUR), row1: iso(200 * 24 * HOUR), ...repaired });
    expect(conversationHistory(dir, 'custom', 'chat', { limit: 1 })[0].text).toBe('new');

    logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'in', text: 'late', ts: '1786403590.06' });
    log();
    expect(saved(dir).late).toBe('1786403590.06');
    expect(prune(dir, 90)).toEqual({ ok: true, deleted: 2 });
    expect(saved(dir).late).toBe(saved(dir).new);
  });

  test('a failed repair never costs a message, and stops prune before it deletes', () => {
    const dir = seed(['1786403590.06']);
    const db = new Database(path.join(dir, 'state', 'channel-log.sqlite'));
    db.run("CREATE TRIGGER no_repair BEFORE UPDATE OF ts ON messages BEGIN SELECT RAISE(ABORT, 'refused'); END");
    db.close();
    expect(logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'in', text: 'new' }).ok).toBe(true);
    expect(prune(dir, 90)).toMatchObject({ ok: false, deleted: 0 });
    expect(rows(dir).rows).toHaveLength(2);
  });

  test('a turn left unfinished before the upgrade keeps its message before and after the repair', () => {
    for (const ts of [iso(HOUR).replace(/\.\d+Z/, 'Z'), iso(0).replace('Z', '+01:00'), iso(6 * HOUR).replace('Z', '-05:00'),
      iso(HOUR).slice(0, -1), new Date(now - HOUR).toUTCString(), '2099-01-01T00:00:00.000Z']) {
      const dir = seed([iso(2 * HOUR), ts]);
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: { custom: {} } }));
      markUnfinished(dir, 'custom:chat', ts);
      const found = () => historyFor(dir, 'custom:chat')?.rows.map(row => row.text);
      expect(found()).toContain('row1');
      expect(prune(dir, 90)).toEqual({ ok: true, deleted: 0 });
      expect(found()).toContain('row1');
    }
  });

  test('a message logged during a large repair is saved', async () => {
    const dir = seed(['just now']);
    const file = path.join(dir, 'state', 'channel-log.sqlite');
    const db = new Database(file);
    db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45000)
      INSERT INTO messages (ts, source, chat_id, direction, text) SELECT 'just now', 'custom', 'chat', 'in', 'bulk' FROM n`);
    const lib = path.join(import.meta.dir, '../scripts/lib/channel-log');
    const child = Bun.spawn([process.execPath, '-e', `console.log(JSON.stringify((await import(${JSON.stringify(lib)})).prune(${JSON.stringify(dir)}, 90)))`], { stdout: 'pipe' });
    // The first repaired row is visible while later batches are still to come.
    const bad = db.query("SELECT COUNT(*) AS n FROM messages WHERE ts = 'just now'");
    let left = 45001;
    while (left === 45001 && child.exitCode === null) { await Bun.sleep(1); left = (bad.get() as { n: number }).n; }
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(45001);
    expect(logMessage(dir, { source: 'custom', chat_id: 'chat', direction: 'in', text: 'meanwhile' }).ok).toBe(true);
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({ ok: true, deleted: 0 });
    expect((bad.get() as { n: number }).n).toBe(0);
    db.close();
  });

  test('rows with no valid neighbour take the current time', () => {
    const dir = seed(['1786403590.06', 'just now']);
    expect(prune(dir, 90)).toEqual({ ok: true, deleted: 0 });
    for (const ts of Object.values(saved(dir))) expect(Date.parse(ts)).toBeGreaterThanOrEqual(now);
  });
});
