// PreToolUse hook (matcher "^mcp__"): decides who may have the agent use a connected tool the lab named in `grants`.
// A tool no grant covers is nobody's to refuse here, so an agent without such a grant pays for one config read.
//
// Like settings-gate.ts it either prints nothing, which leaves the call to Claude Code, or denies and says who can ask.
// The hooks.json entry has no `onFailure: "block"`: a missing runtime or a timeout would then stop every connected tool,
// the agent's own reply tool included. So a failure inside the check closes only a tool that a grant covers.

import { toolGranted, toolGrants } from './lib/access';
import { isChannelTool } from './lib/channel-config';
import { runHook } from './lib/hook-input';
import { toolRefusal } from './lib/host-commands';
import { access, startCall, turnConversation } from './lib/turn-origin';

type Json = any;

/** Why this call may not run, or null when it may or when no grant covers its tool. `dir` replaces the resolved `.hermit/`. */
export function decideToolGrant(payload: Json, dir?: string): string | null {
  startCall(dir);
  const tool = payload?.tool_name;
  const { config, policy } = access();
  if (typeof tool !== 'string' || !toolGranted(policy, tool) || isChannelTool(config, tool)) return null;
  try {
    const turn = turnConversation(payload);
    const refused = toolRefusal(tool, payload, () => turn);
    if (!refused) return null;
    if (refused.reason) return refused.reason;
    // Only a call nobody asked for needs the question, so the large module loads only then.
    const { refusalText } = require('./settings-gate') as typeof import('./settings-gate');
    return refusalText(payload, refused, turn);
  } catch {
    return `The check of who may use \`${tool}\` failed, so it was not called. Say so in one line, in the language of whoever asked. If it keeps failing, the owner checks the installation on the host.`;
  }
}

function print(reason: string | null): void {
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }) + '\n');
}

if (import.meta.main) runHook(payload => print(decideToolGrant(payload)), () => {
  // Its tool cannot be read, so it counts as one of those the lab named.
  if (toolGrants(access().policy).length) print('This call is too large to show which tool it uses, so it was not made. Send less at once.');
});
