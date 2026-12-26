import { isDeepStrictEqual } from 'node:util';
import { isPlainObject } from './config-read';
import type { ChannelEnvelope } from './channel-envelope';
import { ACCESS_RECORD, accessPolicy, accessRecord, commandAction, may, openToWords, readAccessRecord, type Sender } from './access';
import { parentChat } from './channel-chats';
import { conversationKey, isKey } from './conversation-key';
import { RESERVED_BANG_NAMES } from './harness-command';

export interface ChatCommandEntry {
  description?: string;
  enabled?: boolean;
  allow?: string[];
  session?: 'resident' | 'helper';
  script?: string;
}

export type ChatCommandAccess = 'run' | 'off' | 'not_allowed' | 'not_admitted';
/** `who`: the groups that may, for a refusal. Never a person. */
export type ChatCommandVerdict = { access: ChatCommandAccess; who: string[] };

type ChatCommandConfig = { chat_commands?: unknown; channels?: unknown } | null | undefined;

export function chatCommands(config: ChatCommandConfig): Record<string, ChatCommandEntry> {
  const commands = config?.chat_commands;
  if (!isPlainObject(commands)) return {};
  if (!Object.hasOwn(commands, ACCESS_RECORD)) return commands;
  const { [ACCESS_RECORD]: _record, ...entries } = commands;
  return entries;
}

/** The config with its commands replaced and the access record kept. */
export function withChatCommands<T extends object>(config: T, entries: Record<string, ChatCommandEntry>): T & { chat_commands: Record<string, unknown> } {
  const record = accessRecord(config);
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

/** The person who sent an inbound message, where, and the chat a thread there belongs to. */
export async function envelopeSender(dir: string, config: ChatCommandConfig, env: ChannelEnvelope): Promise<Sender> {
  return {
    source: env.sourceKey, conversation: conversationKey(env.sourceKey, env.chatId, env.thread), chatId: env.chatId,
    // A failure cached before this run is looked up again: an unknown parent can only take rights away.
    parent: await parentChat(dir, config, env.sourceKey, env.chatId, { retryError: performance.timeOrigin }),
    // Each channel message reaches the prompt hook on its own.
    user: env.userId, verified: env.verifiedUserId, alone: true,
  };
}

/** May this sender run `!name`? `local` is a command acting on the thread's own worker or helper. */
export function chatCommandAccess(config: ChatCommandConfig, name: string, sender: Sender, local = false): ChatCommandVerdict {
  const verdict = may(config, accessPolicy(config), sender, commandAction(name), { local });
  if (verdict.reason === 'not_admitted') return { access: 'not_admitted', who: [] };
  if (chatCommandEntry(config, name)?.enabled === false) return { access: 'off', who: [] };
  return { access: verdict.allowed ? 'run' : 'not_allowed', who: verdict.who };
}

export function enabledAddedCommands(config: ChatCommandConfig): [string, ChatCommandEntry][] {
  return Object.entries(chatCommands(config)).filter(([name, entry]) => entry && !RESERVED_BANG_NAMES.has(name) && entry.enabled !== false);
}

export function chatCommandRefusal(name: string, { access, who }: ChatCommandVerdict): string {
  const reason = access === 'off' ? 'it is off'
    : openToWords(who);
  return `[control] !${name} refused: ${reason}. Tell the sender in one line, in their language.\n`;
}

/**
 * The config as a write leaves it: a command removed or added in it takes no rule an earlier command of that name left,
 * and a rule that is gone takes the matching it was converted with along. `opened` is the chat this write opens a new command to.
 */
export function withoutStaleCommandRules(before: ChatCommandConfig, written: any, opened?: string): any {
  if (accessRecord(written) === undefined) return written;
  const after = withoutStaleMatches(before, written);
  const [was, now] = [chatCommands(before), chatCommands(after)];
  const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter(name => Object.hasOwn(was, name) !== Object.hasOwn(now, name));
  if (!changed.length) return after;
  const actions = new Set(changed.map(name => `command:${name}`));
  // A rule written together with a new command is that command's own.
  const keep = (rules: any, prior: any, chat?: string) => isPlainObject(rules) ? Object.fromEntries(Object.entries(rules).filter(([action, list]) =>
    !actions.has(action) || (Object.hasOwn(now, action.slice(8)) && (chat !== undefined && chat === opened || !isDeepStrictEqual(isPlainObject(prior) ? prior[action] : undefined, list))))) : rules;
  const old: any = before ?? {};
  return {
    ...after,
    ...(isPlainObject(after.grants) ? { grants: keep(after.grants, old.grants) } : {}),
    ...(isPlainObject(after.chat_grants) ? { chat_grants: Object.fromEntries(Object.entries(after.chat_grants)
      .map(([chat, rules]) => [chat, keep(rules, old.chat_grants?.[chat], chat)])) } : {}),
  };
}

/** A converted rule keeps its old matching only while it stands: one written later under the same name matches like any new rule. */
function withoutStaleMatches(before: ChatCommandConfig, after: any): any {
  const record = readAccessRecord(after);
  if (!record) return after;
  const [was, now] = [chatCommands(before), chatCommands(after)];
  const legacy_matches = record.legacy_matches.filter(({ chat, action }) => {
    const name = action.startsWith('command:') ? action.slice(8) : null;
    return Object.hasOwn(after.chat_grants?.[chat] ?? {}, action) && (name === null || Object.hasOwn(was, name) === Object.hasOwn(now, name));
  });
  return legacy_matches.length === record.legacy_matches.length ? after
    : { ...after, chat_commands: { ...after.chat_commands, [ACCESS_RECORD]: { ...record, legacy_matches } } };
}
