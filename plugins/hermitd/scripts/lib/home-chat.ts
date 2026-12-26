import { accessPolicy, destinationsFor, homeRoute } from './access';
import { isKey } from './conversation-key';

/** The home chat used for unattended operator contact. */
export const homeChatKey = (config: unknown): string | null => homeRoute(config)?.to ?? null;
/** Every chat a briefing with no chat of its own goes to, the home chat first when it is one. Empty when the host keeps it. */
export function briefingChats(config: any): string[] {
  const home = homeChatKey(config);
  return destinationsFor(config, accessPolicy(config), 'briefing').chats.map(chat => chat.key).sort((a, b) => Number(b === home) - Number(a === home));
}

/** The `chat` of entry `id` in `entries` as a send target, or null when it has none. */
export function ownedTarget(entries: any, id: string | undefined): { id: string; chat_id: string } | null {
  if (!id || !Array.isArray(entries)) return null;
  const chat = entries.find((e: any) => e?.id === id)?.chat;
  if (!isKey(chat)) return null;
  const at = chat.indexOf(':');
  return { id: chat.slice(0, at), chat_id: chat.slice(at + 1) };
}
