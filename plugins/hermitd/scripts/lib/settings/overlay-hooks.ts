import path from 'node:path';
import { hookArgs } from '../isolated-bun';

export function overlayHooks(pluginRoot: string) {
  const entry = (matcher: string, script: string, timeout: number) => ({
    matcher,
    hooks: [{
      type: 'command',
      command: 'bun',
      args: hookArgs(path.resolve(pluginRoot, 'scripts', script)),
      timeout,
    }],
  });
  return {
    PreToolUse: [
      entry('*', 'pause-gate.ts', 3),
      entry('AskUserQuestion', 'ask-gate.ts', 3),
      entry('EnterWorktree', 'worktree-gate.ts', 3),
    ],
    PermissionDenied: [entry('*', 'permission-denied-notify.ts', 12)],
    Notification: [entry('permission_prompt', 'prompt-waiting-notify.ts', 15)],
    PostToolUse: [entry('Edit|Write', 'component-privacy.ts', 5)],
  };
}
