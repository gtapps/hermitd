import { isPlainObject } from './config-read';
import type { ChannelEnvelope } from './channel-envelope';
import { atLeast, isAllowedSender, senderRole } from './channel-auth';
import { conversationKey, coversChat, isKey, parseKey } from './conversation-key';
import { RESERVED_BANG_NAMES } from './harness-command';
import { CONVERSATION_COMMANDS, STATUS_COMMANDS } from './prompt-stages/command-names';

export interface ChatCommandEntry {
  description?: string;
  enabled?: boolean;
  allow?: string[];
  session?: 'resident' | 'helper';
  script?: string;
}

interface Sender {
  source: string;
  sourceKey: string;
  userId: string | null;
  conversationKey: string;
  /** The raw chat id, which may itself hold a `~` that parseKey would read as a thread. */
  chatId?: string;
}

export type ChatCommandAccess = 'run' | 'off' | 'not_allowed' | 'not_admitted';

const MEMBER_DEFAULTS = new Set([...CONVERSATION_COMMANDS, ...STATUS_COMMANDS.map(command => command.slice(1))]);

type ChatCommandConfig = { chat_commands?: unknown; channels?: unknown } | null | undefined;

/** The host's conversion record, kept in this protected map. `$` cannot start a command name. */
export const ACCESS_RECORD = '$access';

export function accessRecord(config: ChatCommandConfig): unknown {
  const commands = config?.chat_commands;
  return isPlainObject(commands) && Object.hasOwn(commands, ACCESS_RECORD) ? commands[ACCESS_RECORD] : undefined;
}

export function chatCommands(config: ChatCommandConfig): Record<string, ChatCommandEntry> {
  const commands = config?.chat_commands;
  if (!isPlainObject(commands)) return {};
  if (!Object.hasOwn(commands, ACCESS_RECORD)) return commands;
  const { [ACCESS_RECORD]: _record, ...entries } = commands;
  return entries;
}

/** The config with its commands replaced and the access record kept. */
export function withChatCommands<T extends object>(config: T, entries: Record<string, ChatCommandEntry>): T & { chat_commands: Record<string, unknown> } {
  const record = accessRecord(config as ChatCommandConfig);
  return { ...config, chat_commands: { ...entries, ...(record === undefined ? {} : { [ACCESS_RECORD]: record }) } };
}

export function chatCommandEntry(config: ChatCommandConfig, name: string): ChatCommandEntry | undefined {
  const entries = chatCommands(config);
  return Object.hasOwn(entries, name) ? entries[name] : undefined;
}

export function isChatCommandAllow(item: unknown): item is string {
  if (typeof item !== 'string') return false;
  if (item === 'operators' || item === 'members') return true;
  if (item.startsWith('chat:')) return isKey(item.slice(5));
  return /^user:[\w-]+:[^\s:<>]+$/.test(item);
}

export function chatCommandAccess(config: ChatCommandConfig, name: string, sender: Sender, defaultAllow?: string[]): ChatCommandAccess {
  const { source, sourceKey, userId, conversationKey } = sender;
  if (!isAllowedSender(config, source, userId)) return 'not_admitted';
  const entry = chatCommandEntry(config, name);
  if (entry?.enabled === false) return 'off';
  const allow = entry?.allow ?? defaultAllow ?? [MEMBER_DEFAULTS.has(name) ? 'members' : 'operators'];
  if (!Array.isArray(allow)) return 'not_allowed';
  const permitted = allow.some(item => {
    if (!isChatCommandAllow(item)) return false;
    if (item === 'members') return true;
    if (item === 'operators') return atLeast(senderRole(config, source, userId, sender.chatId ?? parseKey(conversationKey).chat), 'controller');
    if (item.startsWith('chat:')) return coversChat(item.slice(5), conversationKey);
    return userId !== null && item === `user:${sourceKey}:${userId}`;
  });
  return permitted ? 'run' : 'not_allowed';
}

export function enabledAddedCommands(config: ChatCommandConfig): [string, ChatCommandEntry][] {
  return Object.entries(chatCommands(config)).filter(([name, entry]) => entry && !RESERVED_BANG_NAMES.has(name) && entry.enabled !== false);
}

export function envelopeCommandAccess(config: ChatCommandConfig, name: string, env: ChannelEnvelope, defaultAllow?: string[]): ChatCommandAccess {
  return chatCommandAccess(config, name, { ...env, conversationKey: conversationKey(env.sourceKey, env.chatId, env.thread) }, defaultAllow);
}

export function chatCommandRefusal(name: string, access: 'off' | 'not_allowed'): string {
  const reason = access === 'off' ? 'it is off' : 'it is not open to this sender';
  return `[control] !${name} refused: ${reason}. Tell the sender in one line.\n`;
}
