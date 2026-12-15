// Suppress EPIPE errors (e.g. when stdout pipe closes early in tests)
process.stdout.on('error', () => {});

// PreToolUse hook (matcher "EnterWorktree") in the resident's launch overlay only.
// EnterWorktree moves the session's working folder and it stays there, so the
// resident's own chores in its launch folder stop working. Subagents are refused
// too: Claude Code says their EnterWorktree acts on the parent's working directory
// (probed on CC 2.1.347, where the deny was also binding with no retry). Helpers
// launch without the overlay; Agent worktree isolation is not an EnterWorktree call.

import { hermitDir } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { runHook } from './lib/hook-input';

const REASON =
  'This is the always-on agent session: entering a worktree moves its working folder away from the folder ' +
  'it was launched in, and its own chores stop working there. Do not retry EnterWorktree, and do not work ' +
  'around it with `git worktree add` and `cd`. For work that needs a worktree, start a helper with ' +
  '`/hermitd:spawn-session --worktree`, or use the Agent tool with `isolation: "worktree"`. ' +
  'The operator can allow this with the `worktree_gate: false` setting.';

function main(payload: any): void {
  if (payload?.tool_name !== 'EnterWorktree') return; // defensive; the matcher already scopes
  // Only the managed session carries the marker; a hand-launched `claude` in the folder is left alone.
  if (process.env.HERMIT_MANAGED !== '1') return;
  if (readSettledConfig(hermitDir()).worktree_gate === false) return;
  process.stderr.write(`${REASON}\n`);
  process.exit(2);
}

runHook(main);
