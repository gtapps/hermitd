// The agent's own Claude login: where it asks to be signed in, whose reply counts, and what the host shows
// while an expired login waits. The lab decides both through `send.agent_login` and the `agent_login` action.
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, destinationsFor, may } from './access';
import { cachedParentChat } from './channel-chats';
import { inboundSince, isLoggingEnabled } from './channel-log';
import { readSettledConfig } from './config-read';
import { conversationKey, coversChat, parseKey } from './conversation-key';
import { writeFileAtomic } from './md-write';

/** Kept from the moment a login is found expired until one works again. */
export type LoginNeeded = { since: string; waits_on: 'host' | 'chat'; home_told: boolean };

const file = (dir: string) => path.join(dir, 'state', 'login-needed.json');

export function readLoginNeeded(dir: string): LoginNeeded | null {
  try {
    const value = JSON.parse(fs.readFileSync(file(dir), 'utf8'));
    return typeof value?.since === 'string' && (value.waits_on === 'host' || value.waits_on === 'chat') ? value : null;
  } catch { return null; }
}

export function writeLoginNeeded(dir: string, value: LoginNeeded): void {
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  writeFileAtomic(file(dir), JSON.stringify(value) + '\n');
}

export const clearLoginNeeded = (dir: string): void => fs.rmSync(file(dir), { force: true });

/** The chats the lab chose for this request. None means the host, as does a channel whose messages are not kept: a reply there is never read. */
export function loginChats(dir: string): string[] {
  const config = readSettledConfig(dir);
  return destinationsFor(config, accessPolicy(config), 'agent_login').chats.map(chat => chat.key)
    .filter(key => isLoggingEnabled(config, parseKey(key).source));
}

/**
 * Messages since `sinceIso` that count: written in one of these chats by a sender the channel identifies, who may sign
 * the agent in as the settings stand now.
 */
export function loginReplies(dir: string, sinceIso: string, chats: string[]): { chat: string; text: string }[] {
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  return inboundSince(dir, sinceIso, 1000).flatMap(row => {
    const conversation = conversationKey(row.source, row.chat_id, row.thread);
    const chat = chats.find(key => coversChat(key, conversation));
    const id = row.verified_id;
    return chat && id && may(config, policy, { source: row.source, conversation, chatId: row.chat_id, user: row.sender_id, verified: id, alone: true,
      parent: cachedParentChat(dir, row.source, row.chat_id) }, 'agent_login').allowed ? [{ chat, text: row.text }] : [];
  });
}
