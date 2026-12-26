import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, channelChat, homeBlock, setHome } from './lib/access';
import { messageToolChannel, replyToolChannel } from './lib/channel-config';
import { safe } from './lib/sanitize';
import { hermitDir, transcriptPath, readTurn } from './lib/cc-compat';
import { readConfigRaw } from './lib/config-read';
import { withPluginTraits } from './lib/plugin-access';
import { auditConfigChange } from './lib/config-audit';
import { withConfigLock } from './lib/config-write';
import { writeFileAtomic } from './lib/md-write';
import { parseChannelEnvelope } from './lib/channel-envelope';
import { logMessage, isLoggingEnabled } from './lib/channel-log';
import { ensureLedgerFile } from './lib/append-jsonl';

type Json = any;

/**
 * PostToolUse hook for channel reply tools (Discord, Telegram, etc.).
 *
 * Runs after any channel MCP reply tool call. Handles:
 * - Episodic capture of the outbound reply text (PROP-010, best-effort — see
 *   scripts/lib/channel-log.ts). Runs before the "channel configured" gate
 *   below so replies on not-yet-configured channels are still captured.
 *   A plugin's `send_message` gets this step only.
 * - Saving the channel's home chat from chat_id in tool input (config.json) — but
 *   ONLY when the reply was sent during a turn that a matching inbound
 *   envelope actually opened (see isEligibleInboundReply). A proactive send
 *   (routine wake, heartbeat, scheduled brief) carries no inbound envelope at
 *   all, or one from a different chat, and must never be mistaken for the
 *   operator choosing a home.
 * - Updating last_reply_at timestamp (state/channel-activity.json)
 * - Appending an outbound-send event to state/channel-replies.jsonl. The ledger has no
 *   reader today: reflect's routine-ROI engagement join was removed because these rows
 *   record the hermit's own sends, so they cannot measure operator engagement.
 *
 * The config-persistence steps below only act once the channel is already
 * configured in config.json — episodic capture is the one exception.
 */

const HERMIT_DIR = hermitDir();
const CONFIG_PATH = path.join(HERMIT_DIR, 'config.json');
const ACTIVITY_PATH = path.join(HERMIT_DIR, 'state', 'channel-activity.json');
const REPLIES_PATH = path.join(HERMIT_DIR, 'state', 'channel-replies.jsonl');
const MAX_STDIN = 64 * 1024;

function readConfig(): Json | null {
  return readConfigRaw(HERMIT_DIR);
}

function seedHome(event: Json, toolName: string, input: Json): void {
  withConfigLock(HERMIT_DIR, () => {
    const config = readConfig();
    const channelKey = replyToolChannel(toolName, config);
    if (!channelKey || !config?.channels?.[channelKey]) return;
    const chatId = input[config.channels[channelKey].attributes?.chat_id ?? 'chat_id'];
    const before = structuredClone(config);
    // What the plugin itself declares counts here, and is not written to the file.
    if (homeBlock(withPluginTraits(HERMIT_DIR, config), channelKey, String(chatId)) === 'members_only') return;
    if (!seedHomeChat(config, channelKey, chatId, isEligibleInboundReply(event, channelKey, chatId, config))) return;
    writeFileAtomic(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
    auditConfigChange(HERMIT_DIR, before, config, 'channel-hook');
  });
}

export function seedHomeChat(config: Json, channelKey: string, chatId: Json, isInboundReply: boolean): boolean {
  if (!chatId) return false;
  // Channel plugins may deliver numeric IDs; config IDs are always strings.
  const id = String(chatId);
  const say = (text: string) => process.stderr.write(`[channel-hook] ${text}\n`);
  const block = homeBlock(config, channelKey, id);
  if (block === 'pinned' || block === 'members_only') return false;
  if (!isInboundReply) say(`${channelKey} home chat not saved: the reply to ${safe(id)} wasn't opened by a matching inbound message`);
  else if (block) say(`${channelKey} home chat not saved: ${safe(id)} (${block})`);
  else {
    setHome(config, channelKey, id);
    say(`${channelKey} home chat saved: ${safe(id)}`);
    return true;
  }
  return false;
}

function updateLastReplyAt(channelKey: string, ts: string): void {
  try {
    let activity: Json = {};
    try {
      activity = JSON.parse(fs.readFileSync(ACTIVITY_PATH, 'utf8'));
    } catch {}

    if (!activity[channelKey]) activity[channelKey] = {};
    activity[channelKey].last_reply_at = ts;

    fs.writeFileSync(ACTIVITY_PATH, JSON.stringify(activity, null, 2) + '\n');
  } catch {}
}

function appendReplyEvent(channelKey: string, ts: string): void {
  try {
    const entry = JSON.stringify({ ts, channel: channelKey, event: 'reply' });
    ensureLedgerFile(REPLIES_PATH);
    fs.appendFileSync(REPLIES_PATH, entry + '\n', 'utf8');
  } catch {}
}

// Was this reply sent during a turn that a matching inbound envelope actually
// opened? Reads a bounded tail of the transcript (cc-compat readTurn, which
// widens once when the turn started earlier), finds the boundary prompt that
// started the CURRENT turn, and requires that prompt to be a
// <channel> envelope from the SAME chat this reply is going to. A routine
// wake, heartbeat, or scheduled brief opens its turn on something else
// entirely (or nothing at all within the window) and is correctly ineligible.
export function isEligibleInboundReply(event: Json, channelKey: string, chatId: Json, config: Json = readConfig()): boolean {
  try {
    const tPath = transcriptPath(event);
    if (!tPath) return false;

    const { prompt } = readTurn(tPath);
    // No boundary in the window means "couldn't tell", not "wasn't inbound": still
    // fail closed, but say so, or a turn too large to read looks identical to a
    // proactive send in the log.
    if (!prompt.boundaryFound) {
      process.stderr.write(
        `[channel-hook] undetermined ${channelKey} home chat: ${safe(chatId)} found no turn boundary in the readable transcript tail\n`
      );
      return false;
    }

    const envelope = parseChannelEnvelope(prompt.text, config);
    if (!envelope) return false;

    return envelope.sourceKey === channelKey && envelope.chatId === String(chatId ?? '');
  } catch {
    return false;
  }
}

// A `send_message` receipt is one JSON text block. Any other shape counts as delivered.
function notDelivered(response: Json): boolean {
  try { return ['refused', 'withdrawn'].includes(JSON.parse(response[0].text).status); } catch { return false; }
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    raw += chunk;
    if (raw.length > MAX_STDIN) process.exit(0);
  });
  process.stdin.on('end', () => {
    try {
      const event = JSON.parse(raw);
      const toolName = event.tool_name || '';
      const input = event.tool_input || {};

      const config = readConfig();
      const messageChannel = messageToolChannel(toolName, config);
      const channelKey = messageChannel ?? replyToolChannel(toolName, config);
      if (!channelKey || (messageChannel && notDelivered(event.tool_response))) return;

      const chatId = input[config?.channels?.[channelKey]?.attributes?.chat_id ?? 'chat_id'];

      // Episodic capture (PROP-010) — deliberately before the "channel
      // configured" gate below, so replies on not-yet-configured channels
      // are still captured. Best-effort; never throws past this block.
      try {
        const text = input.text;
        if (isLoggingEnabled(config, channelKey) && typeof text === 'string' && text) {
          const threadAttribute = config?.channels?.[channelKey]?.attributes?.thread_id;
          const thread = threadAttribute ? input[threadAttribute] : null;
          const result = logMessage(HERMIT_DIR, {
            source: channelKey,
            chat_id: chatId != null ? String(chatId) : '',
            direction: 'out',
            thread: thread == null ? null : String(thread),
            message_id: messageChannel && typeof input.delivery_id === 'string' ? input.delivery_id : null,
            text,
          });
          if (!result.ok) {
            process.stderr.write(`[channel-log] outbound capture failed: ${result.error}\n`);
          }
        }
      } catch (e: any) {
        process.stderr.write(`[channel-log] outbound capture failed: ${e?.message || e}\n`);
      }

      if (messageChannel || !config || !config.channels || !config.channels[channelKey]) return;

      if (!channelChat(accessPolicy(config), 'home', channelKey)) seedHome(event, toolName, input);

      const ts = new Date().toISOString();
      updateLastReplyAt(channelKey, ts);
      appendReplyEvent(channelKey, ts);
    } catch (e) {
      // Silently ignore errors — don't block the agent
    }
  });
}

// Guard so importing this module (e.g. a unit test of seedHomeChat or
// isEligibleInboundReply) doesn't run the hook. Direct execution as a hook
// keeps import.meta.main true.
if (import.meta.main) main();
