// A tool's own sign-in tools hand the link to the model, so a chat turn uses scripts/mcp-login.ts instead.
import { runHook } from './lib/hook-input';
import { originMay, turnConversation } from './lib/turn-origin';

const NOBODY = 'Tell whoever runs the agent that the tool needs a sign-in, through .hermit/bin/hermitd-run channel-send .hermit --notice with JSON {"kind":"operator_question","maintainer":<which tool, and that they can ask you for the sign-in in chat>} on stdin. Count it as sent only if status is delivered.';
const SCRIPT = 'This tool would show you the link. Run `.hermit/bin/hermitd-run mcp-login <server> --chat <key> --user <user_id> --reply-to <message_id>` for the person who asked instead: it sends them the link and takes the address they paste. Never ask for, show or repeat either.';

export function main(payload: any): void {
  const turn = turnConversation(payload);
  // A wake has no sender and no person at the keyboard, so it proves nothing about authority, and neither does a turn it joined.
  // A fire, a watch event or a hand-back reads as its chat, but no sender wrote this turn: still a wake.
  const wake = turn.kind !== 'unknown' && (!turn.proven || (turn.kind === 'channel' && turn.wake === true));
  const origin = wake ? { kind: 'unknown' as const } : turn;
  if (origin.kind === 'terminal') return;
  deny(origin.kind === 'unknown' ? `Nothing here shows who asked to connect this account, so the sign-in did not start. ${NOBODY}`
    : originMay(origin, 'login:tools') ? SCRIPT : 'Only an admin may complete tool sign-in. Ask an admin to reconnect the tool.');
}

function deny(permissionDecisionReason: string): void {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }) + '\n');
}

// Oversize input cannot establish the sender's authority.
if (import.meta.main) runHook(main, () => deny(`This call is too large to show who asked for the sign-in, so it did not start. ${NOBODY}`));
