// Where people in the home chat are sent when something has to be done outside their chat: to those who run
// the agent, when technical detail has a chat of its own. Everyone else keeps the default wording (null).
import { accessPolicy, destinationsFor } from './access';

type Json = any;

/** The startup-context line for this install, or null when the default wording applies. */
export function actSurfaceLine(config: Json): string | null {
  if (!destinationsFor(config, accessPolicy(config), 'technical').chats.some(chat => chat.route !== 'home')) return null;
  // One line, so a capped compaction capsule keeps or drops the rule whole. It names no chat: every chat's
  // turns share this context.
  return 'act_surface: provider. Any "terminal or the Claude app" step is for the people who run this agent: '
    + 'say so, and send them the detail, updates and repairs included, as a maintainer-only notice. When a refusal says to offer first, offer and wait for the yes.';
}
