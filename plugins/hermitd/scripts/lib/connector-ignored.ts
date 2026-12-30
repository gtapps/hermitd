import { spawn } from 'node:child_process';
import type { ChannelEnvelope } from './channel-envelope';
import { ISOLATED_BUN } from './isolated-bun';

// Never hold the prompt hook open for the gateway, even when its socket stalls.
export function markIgnored(envelope: ChannelEnvelope): void {
  if (envelope.sourceKey !== 'connector' || !envelope.messageId || !process.env.HERMIT_CONNECTOR_SOCKET) return;
  try {
    const child = spawn(process.execPath, [...ISOLATED_BUN, import.meta.path, envelope.chatId, envelope.messageId],
      { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* Leave the message counted if the notifier cannot start. */ }
}

if (import.meta.main && process.env.HERMIT_CONNECTOR_SOCKET) {
  const [, , chat_id, message_id] = process.argv;
  try {
    const res = await fetch('http://connector/ignored', {
      unix: process.env.HERMIT_CONNECTOR_SOCKET, method: 'POST', signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ chat_id, message_id }),
    });
    await res.body?.cancel();
  } catch { /* Older or unavailable gateway. */ }
}
