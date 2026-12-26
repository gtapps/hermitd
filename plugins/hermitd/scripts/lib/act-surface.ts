// Where a non-technical operator is sent when something has to be done outside
// their chat: the people who run the agent, when technical detail has a chat of its
// own, else the Claude app when Remote Control can reach the session. Technical installs, and any
// install the Claude app cannot reach, keep the default wording (null).
import { accessPolicy, destinationsFor } from './access';

type Json = any;

/** The startup-context line for this install, or null when the default wording applies.
 *  `claudeAppReachable` runs only when no such chat decides the answer first. */
export function actSurfaceLine(config: Json, claudeAppReachable: () => boolean): string | null {
  if (config?.operator_profile !== 'non-technical') return null;
  if (destinationsFor(config, accessPolicy(config), 'technical').chats.some(chat => chat.route !== 'home')) {
    // One line, so a capped compaction capsule keeps or drops the rule whole. It names no chat: every chat's
    // turns share this context.
    return 'act_surface: provider. Any "terminal or the Claude app" step is for the people who run this agent: '
      + 'say so, and send them the detail, updates and repairs included, as a maintainer-only notice.';
  }
  if (!claudeAppReachable()) return null;
  return 'act_surface: claude_app. '
    + 'For any "terminal or the Claude app" step, name only the Claude app; a step that names only a terminal keeps it.';
}
