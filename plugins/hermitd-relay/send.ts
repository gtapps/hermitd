// Send script for core's script-owned notices (watchdog, spend, reminders, the relay's own
// self-check alert). Core runs this file from the installed plugin (`"send_script":
// "plugin:send.ts"`) with the text on stdin and HERMIT_CHAT_ID, HERMIT_THREAD_ID and
// CHANNEL_STATE_DIR in the environment (plugins/hermitd/docs/channel-plugins.md). Exit 0
// only when the feeder accepted the send.

import { deferredReply } from './delivery';
import { feederByPrefix, feederFetch, loadConfig } from './lib';

const chatId = process.env.HERMIT_CHAT_ID ?? '';
const text = await Bun.stdin.text();
let exit = 1;
try {
  // The delivery store is found through the same folder.
  if (process.env.CHANNEL_STATE_DIR) process.env.RELAY_STATE_DIR = process.env.CHANNEL_STATE_DIR;
  const config = loadConfig();
  const feeder = config && feederByPrefix(config, chatId);
  if (!chatId || !feeder) throw new Error(config ? `no_feeder:${chatId}` : 'not_configured');
  const thread = process.env.HERMIT_THREAD_ID;
  const reply_to = process.env.HERMIT_REPLY_TO;
  const wake = process.env.RELAY_WAKE_TOKEN || undefined;
  const seconds = Number(process.env.RELAY_WAKE_WAIT_S ?? 4);
  const wait = Number.isFinite(seconds) ? Math.min(8, Math.max(1, seconds)) : 4;
  const deadline = performance.now() + wait * 1000;
  const body = {
    chat_id: chatId, text, ...(thread ? { thread_id: thread } : {}),
    ...(!reply_to && !wake && { notice: true }),
    reply_to, ...(process.env.HERMIT_FINAL === '1' ? { final: true } : {}), wake,
  };
  for (;;) {
    // The prompt it answers is over, so the relay's late delivery decides. A chat without one gets it as an ordinary reply.
    const late = process.env.HERMIT_LATE === '1' ? await deferredReply(config, feeder, { chat_id: chatId, text, reply_to, thread_id: thread }) : undefined;
    if (typeof late === 'string') {
      if (late !== 'pending' && !late.startsWith('sent')) throw new Error(late);
      break;
    }
    let failure: string;
    try {
      const timeout = wake ? Math.max(1, Math.floor(deadline - performance.now())) : 30000;
      const r: any = await (await feederFetch(feeder, 'POST', '/send', body, timeout)).json();
      if (r.ok) break;
      failure = `send_failed:${r.error}`;
      if (r.error === 'no_open_turn_and_no_out_route') exit = 75;
      // The feeder closed the prompt and the relay has not recorded that yet.
      if (r.error === 'stale_reply' && process.env.HERMIT_LATE === '1' && performance.now() < deadline) { await Bun.sleep(100); continue; }
      if (!wake || r.error !== 'no_wake_turn') throw new Error(failure);
    } catch (error) {
      // A wake attempt cut short by the wait's deadline counts as no turn yet.
      const waitEnded = wake && (error as Error).name === 'TimeoutError';
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' && !waitEnded) throw error;
      failure = String(error);
    }
    const remaining = deadline - performance.now();
    if (wake && remaining > 0) await Bun.sleep(Math.min(250, Math.ceil(remaining)));
    if (!wake || performance.now() >= deadline) {
      exit = 75;
      throw new Error(failure);
    }
  }
} catch (e) {
  console.error(JSON.stringify({ error: String((e as Error)?.message ?? e) }));
  process.exit(exit);
}
