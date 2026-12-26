import { accessPolicy, destinationsFor, homeRoute } from './access';
/** The home chat used for unattended operator contact. */
export const homeChatKey = (config: unknown): string | null => homeRoute(config)?.to ?? null;
/** Every chat a briefing with no chat of its own goes to, the home chat first when it is one. Empty when the host keeps it. */
export function briefingChats(config: any): string[] {
  const home = homeChatKey(config);
  return destinationsFor(config, accessPolicy(config), 'briefing').chats.map(chat => chat.key).sort((a, b) => Number(b === home) - Number(a === home));
}
