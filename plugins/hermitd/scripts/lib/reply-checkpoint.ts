// Channel-reply Stop checkpoint. A resident Stop on a turn whose opening
// prompt is a <channel> envelope, with no channel tool call this turn, holds
// once so the operator is not left with silence. Fail-open: any error returns null.
import { isAllowedSender } from './channel-auth';
import { classifyChat } from './channel-chats';
import { conversationKey } from './conversation-key';
import { parseChannelEnvelope } from './channel-envelope';
import { readConfigOrNull } from './config-read';
import { threadRecords } from './tasks';
import { readTurn, toolUseNames, toolUsesWithResults, transcriptPath } from './cc-compat';
import { readJson } from './cli';
import path from 'node:path';

type Json = any;

// Channel tools that only read, so calling one sends the operator nothing.
const READ_ONLY_TOOL_RE = /(download_attachment|fetch_messages)$/;

// `turn` lets a caller that already reads the turn share that read; null means no transcript.
export async function replyBlockReason(dir: string, payload: Json, turn = (): ReturnType<typeof readTurn> | null => {
  const tPath = transcriptPath(payload);
  return tPath ? readTurn(tPath) : null;
}): Promise<string | null> {
  try {
    const read = turn();
    if (!read) return null;

    const { lines, prompt } = read;
    if (!prompt.boundaryFound) return null;

    const config = readConfigOrNull(dir);
    const env = parseChannelEnvelope(prompt.text, config);
    if (!env) return null;

    if (!isAllowedSender(config, env.source, env.userId)) return null;
    const key = conversationKey(env.sourceKey, env.chatId, env.thread);
    // A worker-owned thread ends its turn on a SendMessage to the worker, so no
    // reply is owed there; a resident-owned thread still owes one like any chat.
    const owned = threadRecords(dir).filter(task => task.conversation === key && task.owner !== 'resident');
    // Only an owned record can exempt the turn, so a chat without one skips the lookup.
    const chatClass = owned.length ? await classifyChat(dir, config, env.sourceKey, env.chatId, env.thread) : null;
    if (chatClass === 'thread') return null;
    const entries: Json[] = [];

    for (let i = prompt.index + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      let entry: Json;
      try { entry = JSON.parse(line); } catch { continue; }
      if (chatClass === 'shared') entries.push(entry);
      if (toolUseNames(entry).some(t => t.name.includes(env.sourceKey) && !READ_ONLY_TOOL_RE.test(t.name))) return null;
    }

    if (chatClass === 'shared' && toolUsesWithResults(entries).some(call =>
      call.name === 'SendMessage' && call.isError === false && call.to !== null && owned.some(task => {
        const recipient = task.owner.slice(task.owner.indexOf(':') + 1);
        return task.owner.startsWith('worker:') ? call.to === recipient
          : call.to === recipient || call.to!.startsWith(`${recipient} [`);
      })
    )) return null;

    // The transcript read can miss a reply already sent; the reply hook's stamp cannot.
    const openedAt = JSON.parse(lines[prompt.index]).timestamp;
    // No stamp yet: the transcript verdict stands.
    const lastReplyAt: unknown = readJson(path.join(dir, 'state', 'channel-activity.json'))?.[env.sourceKey]?.last_reply_at;
    if (typeof openedAt === 'string' && typeof lastReplyAt === 'string' && lastReplyAt >= openedAt) return null;

    return `channel-responder reply is still owed. This turn opened on a ${env.sourceKey} message (chat_id=${env.chatId}) and nothing was sent through the channel reply tool, so the operator has seen nothing. Send the reply now, or end the turn if this message needs none.`;
  } catch {
    return null;
  }
}
