// Send script for core's script-owned notices (watchdog, spend, reminders, the relay's own
// self-check alert). Core runs this file from the installed plugin (`"send_script":
// "plugin:send.ts"`) with the text on stdin and HERMIT_CHAT_ID, HERMIT_THREAD_ID and
// CHANNEL_STATE_DIR in the environment (plugins/hermitd/docs/channel-plugins.md). Exit 0
// only when the feeder accepted the send.

import { feederByPrefix, feederFetch, loadConfig } from './lib';

const chatId = process.env.HERMIT_CHAT_ID ?? '';
const text = await Bun.stdin.text();
try {
  const config = loadConfig(process.env.CHANNEL_STATE_DIR || undefined);
  const feeder = config && feederByPrefix(config, chatId);
  if (!chatId || !feeder) throw new Error(config ? `no_feeder:${chatId}` : 'not_configured');
  const thread = process.env.HERMIT_THREAD_ID;
  const reply_to = process.env.HERMIT_REPLY_TO;
  const body = {
    chat_id: chatId, text, ...(thread ? { thread_id: thread } : {}),
    reply_to, ...(process.env.HERMIT_FINAL === '1' ? { final: true } : {}),
  };
  const r: any = await (await feederFetch(feeder, 'POST', '/send', body)).json();
  if (!r.ok) throw new Error(`send_failed:${r.error}`);
} catch (e) {
  console.error(JSON.stringify({ error: String((e as Error)?.message ?? e) }));
  process.exit(1);
}
