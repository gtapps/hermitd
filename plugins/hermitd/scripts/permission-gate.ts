// PermissionRequest hook: a permission prompt never holds the always-on session when nobody can answer it.
// The mod refuses most of these before the dialog opens; this covers every prompt that opens anyway, a
// question or plan dialog included. Helpers have Claude Code's own setting for this, and a session a
// person opened keeps its prompts.

import { APPROVAL_FAILURE } from '../mod/approval-messages';
import { hermitDir, sessionId } from './lib/cc-compat';
import { OVERSIZE, readHookInput } from './lib/hook-input';
import { readRuntimeJson } from './lib/runtime';
import path from 'node:path';

function deny(message: string) {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message } } };
}

export async function permissionGate(input: any, dir: string, sleep: (ms: number) => Promise<void>) {
  if (process.env.HERMIT_MANAGED !== '1' || process.env.CLAUDE_JOB_DIR) return;
  try {
    if (input === OVERSIZE || !input || typeof input !== 'object' || Array.isArray(input)) return deny(APPROVAL_FAILURE);
    const id = sessionId(input);
    if (!id || readRuntimeJson(path.join(dir, 'state'))?.cc_session_id !== id) return;
    const { run } = await import('./harness-mod');
    const policy = await run('park', id, JSON.stringify({ event: 'prompt', tool: input.tool_name })) as { decision: string; reason?: string; after_seconds?: number };
    if (policy.decision === 'pass') return;
    if (policy.decision === 'decline') await sleep(policy.after_seconds! * 1000);
    return deny(policy.reason ?? APPROVAL_FAILURE);
  } catch {
    return deny(APPROVAL_FAILURE);
  }
}

if (import.meta.main) {
  const input = await readHookInput();
  const result = await permissionGate(input, hermitDir(), ms => Bun.sleep(ms));
  if (result) console.log(JSON.stringify(result));
}
