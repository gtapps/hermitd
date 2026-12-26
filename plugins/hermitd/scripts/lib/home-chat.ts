import { homeRoute } from './access';
/** The home chat used for unattended operator contact. */
export const homeChatKey = (config: unknown): string | null => homeRoute(config)?.to ?? null;
