// Folder-shared Discord chat metadata for passive capture. Best-effort atomic
// writes are last-writer-wins, like channel-health; a lost entry is fetched again.
import fs from 'node:fs';
import path from 'node:path';
import type { ParentChat } from './access';
import { readChannelToken } from './channel-token';
import { writeFileAtomic } from './md-write';
import { clip } from './sanitize';

type Json = any;
export interface Chat {
  parent_id: string | null;
  guild_id: string | null;
  type: number;
  /** The other person in a direct chat; null when Discord names no single one, absent when nobody asked yet. */
  person?: string | null;
  fetched_at: string;
}
export interface GuildRoles {
  role_ids: string[];
  fetched_at: string;
}
type CachedError = { error: number | 'network'; fetched_at: string };
type Entry = Chat | GuildRoles | CachedError;
type Bucket = 'chats' | 'guilds';

function readCache(hermitDir: string): Json {
  try {
    return JSON.parse(fs.readFileSync(path.join(hermitDir, 'state', 'channel-chats.json'), 'utf8'));
  } catch { return {}; }
}

const TTL_MS = 24 * 60 * 60 * 1000;
// Env-overridable so tests under parallel load can outlast the production bound.
const LOOKUP_TIMEOUT_MS = Number(process.env.HERMIT_DISCORD_LOOKUP_TIMEOUT_MS) || 2000;

// Errors expire so a failed lookup costs one request a day, and so do guild
// roles: a role granted to (or taken from) the bot after the first lookup would
// otherwise never be seen. Chat metadata (parent/guild/type) is immutable.
function cachedEntry(hermitDir: string, bucket: Bucket, id: string): Entry | null {
  const entry = readCache(hermitDir)?.discord?.[bucket]?.[id];
  if (!entry || typeof entry !== 'object') return null;
  const perishable = 'error' in entry || bucket === 'guilds';
  if (perishable && Date.now() - Date.parse(entry.fetched_at) >= TTL_MS) return null;
  return entry;
}

export function cachedChat(hermitDir: string, chatId: string): Chat | null {
  const entry = cachedEntry(hermitDir, 'chats', chatId);
  return entry && 'type' in entry ? entry as Chat : null;
}

/** The parent of a public Discord thread already looked up; `threadParent` without the lookup. */
export function cachedThreadParent(hermitDir: string, source: string, chatId: string): string | null {
  const chat = source === 'discord' ? cachedChat(hermitDir, chatId) : null;
  return chat?.type === 10 || chat?.type === 11 ? chat.parent_id : null;
}

export function cachedGuildRoles(hermitDir: string, guildId: string): GuildRoles | null {
  const entry = cachedEntry(hermitDir, 'guilds', guildId);
  return entry && 'role_ids' in entry ? entry as GuildRoles : null;
}

async function lookup(hermitDir: string, config: Json, bucket: Bucket, id: string, retryError: boolean | number = false, cacheResult = true): Promise<Entry | null> {
  try {
    const cached = cachedEntry(hermitDir, bucket, id);
    // A refusal (no access, no such chat) will not change by the next message; an outage or a rate limit can.
    const passing = !!cached && 'error' in cached && !(typeof cached.error === 'number' && cached.error < 500 && cached.error !== 429);
    const retry = typeof retryError === 'number' ? passing && Date.parse(cached?.fetched_at ?? '') < retryError : retryError;
    // A direct chat stored before its person was asked for is fetched once more.
    const unasked = !!cached && 'type' in cached && cached.type === 1 && cached.person === undefined;
    if (cached && !unasked && !('error' in cached && retry)) return 'error' in cached ? null : cached;
    let entry: Entry;
    const fetched_at = new Date().toISOString();
    try {
      const token = readChannelToken(hermitDir, 'discord', config?.channels?.discord);
      if (!token) throw new Error('missing token');
      const base = process.env.HERMIT_DISCORD_API_URL || 'https://discord.com/api/v10';
      const route = bucket === 'chats' ? `/channels/${id}` : `/guilds/${id}/members/${String(config?.channels?.discord?.bot_user_id)}`;
      const response = await fetch(`${base}${route}`, {
        headers: { Authorization: `Bot ${token}` }, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) entry = { error: response.status, fetched_at };
      else {
        const body = await response.json() as Json;
        entry = bucket === 'chats'
          ? { parent_id: body.parent_id ?? null, guild_id: body.guild_id ?? null, type: body.type,
            ...(body.type === 1 && { person: body.recipients?.length === 1 && typeof body.recipients[0].id === 'string' ? body.recipients[0].id : null }), fetched_at }
          : { role_ids: body.roles, fetched_at };
      }
    } catch { entry = { error: 'network', fetched_at }; }
    if (cacheResult) try {
      const all = readCache(hermitDir);
      all.discord ??= {};
      all.discord.chats ??= {};
      all.discord.guilds ??= {};
      all.discord[bucket][id] = entry;
      const file = path.join(hermitDir, 'state', 'channel-chats.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, JSON.stringify(all, null, 2) + '\n');
    } catch { /* advisory cache; failure does not discard the HTTP result */ }
    return 'error' in entry ? null : entry;
  } catch { return null; }
}

// `retryError` refetches past a cached failure. A task open asks for it, since a day-long
// cached timeout would otherwise refuse every task in that chat. A time (epoch ms) retries only
// passing failures recorded before it, so one hook run does not wait on the same dead lookup twice.
export async function lookupChat(hermitDir: string, config: Json, chatId: string, retryError: boolean | number = false, cacheResult = true): Promise<Chat | null> {
  return await lookup(hermitDir, config, 'chats', chatId, retryError, cacheResult) as Chat | null;
}

/**
 * The person a chat is private with, as far as the channel proves it. Discord names them on the chat, once looked up; a
 * Telegram private chat has its person's own, positive, id. Any other channel proves nothing, so its answer is null.
 */
export function directPerson(hermitDir: string, source: string, chatId: string): string | null {
  if (source === 'telegram') return /^[1-9]\d*$/.test(chatId) ? chatId : null;
  const chat = source === 'discord' ? cachedChat(hermitDir, chatId) : null;
  return chat?.type === 1 ? chat.person ?? null : null;
}

/** The private chat between this agent's bot and one person, or null when Discord will not open it. */
export async function openDiscordDm(hermitDir: string, config: Json, userId: string): Promise<string | null> {
  try {
    const token = readChannelToken(hermitDir, 'discord', config?.channels?.discord);
    if (!token) return null;
    const base = process.env.HERMIT_DISCORD_API_URL || 'https://discord.com/api/v10';
    const response = await fetch(`${base}/users/@me/channels`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}` },
      body: JSON.stringify({ recipient_id: userId }), signal: AbortSignal.timeout(10_000),
    });
    const chat = response.ok ? await response.json() as Json : null;
    return chat?.type === 1 && typeof chat.id === 'string' ? chat.id : null;
  } catch { return null; }
}

export type ThreadParent = { status: 'none' } | { status: 'public'; parent: string } | { status: 'unresolved' };

export async function threadParent(hermitDir: string, config: Json, source: string, chatId: string, retryError: boolean | number = true): Promise<ThreadParent> {
  if (source !== 'discord') return { status: 'none' };
  const chat = await lookupChat(hermitDir, config, chatId, retryError);
  if (!chat) return { status: 'unresolved' };
  if (chat.type !== 10 && chat.type !== 11) return { status: 'none' };
  return chat.parent_id ? { status: 'public', parent: chat.parent_id } : { status: 'unresolved' };
}

/** The chat a Discord thread belongs to and whether everyone there can read it; other channels put the thread in the key. */
export async function parentChat(hermitDir: string, config: Json, source: string, chatId: string,
  { retryError = false, cacheResult = true }: { retryError?: boolean | number; cacheResult?: boolean } = {}): Promise<ParentChat> {
  return source === 'discord' ? parentOf(await lookupChat(hermitDir, config, chatId, retryError, cacheResult)) : { status: 'none' };
}

/** `parentChat` from what earlier lookups stored, for a hook that cannot wait. */
export const cachedParentChat = (hermitDir: string, source: string, chatId: string): ParentChat =>
  source === 'discord' ? parentOf(cachedChat(hermitDir, chatId)) : { status: 'none' };

function parentOf(chat: Chat | null): ParentChat {
  if (!chat) return { status: 'unresolved' };
  if (!isThreadChannelType(chat)) return { status: 'none' };
  return chat.parent_id ? { status: chat.type === 12 ? 'private' : 'public', key: `discord:${chat.parent_id}` } : { status: 'unresolved' };
}

export async function lookupGuildRoles(hermitDir: string, config: Json, guildId: string): Promise<GuildRoles | null> {
  if (!config?.channels?.discord?.bot_user_id) return null;
  return await lookup(hermitDir, config, 'guilds', guildId) as GuildRoles | null;
}

// A guild text or announcement channel, where a task opens a native thread.
export function isGuildChannelType(chat: Pick<Chat, 'type'> | null | undefined): boolean {
  return chat?.type === 0 || chat?.type === 5;
}

// An announcement, public or private thread.
export function isThreadChannelType(chat: Pick<Chat, 'type'> | null | undefined): boolean {
  return chat?.type === 10 || chat?.type === 11 || chat?.type === 12;
}

export async function classifyChat(hermitDir: string, config: Json, sourceKey: string, chatId: string, envelopeThread: string | null | undefined): Promise<'thread' | 'shared'> {
  if (sourceKey !== 'discord') return envelopeThread != null ? 'thread' : 'shared';
  return isThreadChannelType(await lookupChat(hermitDir, config, chatId)) ? 'thread' : 'shared';
}

export async function needsThread(hermitDir: string, config: Json, source: string, chatId: string, cachedOnly = false): Promise<boolean> {
  if (source === 'discord') {
    return isGuildChannelType(cachedOnly ? cachedChat(hermitDir, chatId) : await lookupChat(hermitDir, config, chatId));
  }
  return Boolean(config?.channels?.[source]?.attributes?.thread_id);
}

// Unlike the cached lookups above this is a non-idempotent write, so it takes the
// same 10s budget channel-send.ts gives its POSTs rather than the 2s a cache miss
// can afford: a timeout here can leave a thread created in the operator's server
// that the caller has been told does not exist. The name is clamped to Discord's
// 1-100 character limit — an over-long title would otherwise 400 and read as
// "thread creation unsupported".
// A message holds at most one thread (the thread takes the message's id), so when
// a message carrying several assignments already has one (Discord code 160004) the
// thread opens standalone. That route requires a thread type, so it takes a public
// one: an announcement thread (10) in an announcement channel (5), otherwise 11.
export async function createThread(hermitDir: string, config: Json, chatId: string, messageId: string, name: string): Promise<string | null> {
  try {
    const token = readChannelToken(hermitDir, 'discord', config?.channels?.discord);
    if (!token) return null;
    const title = clip(name.trim(), 100);
    if (!title) return null;
    const base = process.env.HERMIT_DISCORD_API_URL || 'https://discord.com/api/v10';
    const post = async (route: string, payload: Json) => {
      const response = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      return { ok: response.ok, body: await response.json().catch(() => null) as Json };
    };
    let result = await post(`/channels/${chatId}/messages/${messageId}/threads`, { name: title });
    if (!result.ok && result.body?.code === 160004) {
      const type = (await lookupChat(hermitDir, config, chatId))?.type === 5 ? 10 : 11;
      result = await post(`/channels/${chatId}/threads`, { name: title, type });
    }
    return result.ok && typeof result.body?.id === 'string' ? result.body.id : null;
  } catch { return null; }
}
