// Tool sign-in authority and delivery instructions, resolved at the tool boundary.
import { runHook } from './lib/hook-input';
import { originMay, turnConversation } from './lib/turn-origin';

const INSTRUCTION = 'Do not show the sign-in link: a callback pasted in chat cannot finish this sign-in. Tell the asker an admin must reconnect the tool from the agent\'s terminal. Notify the admin through .hermit/bin/hermitd-run channel-send .hermit --notice with JSON {"kind":"operator_question","maintainer":<request to reconnect the tool with /mcp at the agent\'s terminal, without the link>} on stdin. Count it as sent only if status is delivered. Make the reply reflect the send result.';

export function main(payload: any): void {
  const turn = turnConversation(payload);
  // A wake has no sender and no person at the keyboard, so it proves nothing about authority, and neither does a turn it joined.
  // A fire, a watch event or a hand-back reads as its chat, but no sender wrote this turn: still a wake.
  const wake = turn.kind !== 'unknown' && (!turn.proven || (turn.kind === 'channel' && turn.wake === true));
  const origin = wake ? { kind: 'unknown' as const } : turn;
  if (payload.hook_event_name === 'PreToolUse') {
    if (origin.kind === 'terminal' || (origin.kind === 'channel' && originMay(origin, 'login:tools'))) return;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: origin.kind === 'channel'
        ? 'Only an admin may complete tool sign-in. Ask an admin to reconnect the tool.'
        : `Nothing here shows who asked to connect this account, so the sign-in did not start. ${INSTRUCTION}`,
    } }) + '\n');
    return;
  }
  if (payload.hook_event_name !== 'PostToolUse' || origin.kind === 'terminal') return;
  // A session with a channel refuses a callback pasted into the conversation, so only /mcp at the terminal can finish.
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PostToolUse', additionalContext: INSTRUCTION,
  } }) + '\n');
}

if (import.meta.main) runHook(main, () => {
  // Oversize input cannot establish either the event or the sender's authority.
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny',
    permissionDecisionReason: `This call is too large to show who asked for the sign-in, so it did not start. ${INSTRUCTION}`,
  } }) + '\n');
});
