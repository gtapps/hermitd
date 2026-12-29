import { Database } from 'bun:sqlite';
import { dbPath, logMessage, type LogInput } from '../../scripts/lib/channel-log';

// Exercise the writer once, then copy its stored text in one transaction. Each
// insert still runs the real indexing trigger. Keep the rows in time order.
export function seedInbound(dir: string, count: number, row: Pick<LogInput, 'source' | 'chat_id' | 'sender_id' | 'text'>, start = Date.now() - count + 1) {
  const result = logMessage(dir, { ...row, direction: 'in', ts: new Date(start).toISOString() });
  if (!result.ok) throw new Error(result.error);
  const db = new Database(dbPath(dir));
  try {
    const copy = db.prepare(`INSERT INTO messages (ts, source, chat_id, direction, sender_id, text)
      SELECT ?, source, chat_id, direction, sender_id, text FROM messages ORDER BY id DESC LIMIT 1`);
    db.transaction(() => {
      for (let i = 1; i < count; i++) copy.run(new Date(start + i).toISOString());
    })();
  } finally { db.close(); }
}
