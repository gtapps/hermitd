import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A question's one notice goes through channel-send, which routes it to the admin and counts its delivery.
export function sendQuestion(dir: string, id: string, client: string): unknown {
  const sent = spawnSync(process.execPath, [path.join(import.meta.dir, '..', 'channel-send.ts'), dir, '--notice'], {
    input: JSON.stringify({ client, decision: { task: id, generation: 1 } }), encoding: 'utf8', timeout: 30000,
  });
  try { return JSON.parse((sent.stdout ?? '').trim().split('\n').pop()!); } catch { return { error: sent.error ? 'send_failed' : 'no_output' }; }
}
