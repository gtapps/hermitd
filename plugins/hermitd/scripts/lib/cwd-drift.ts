// Working-folder drift: the resident's Stop payload `cwd` against its launch root.
//
// A resident that enters a worktree (EnterWorktree, directly or through an operator
// skill) stays there, and guards that keep sessions inside their own checkout then
// block the chores it runs from its launch root. A hook cannot call ExitWorktree, so
// this only tells the operator: one notice per drift episode, re-armed once `cwd` is
// back at the launch root.
//
// Resident only. Helpers are guests (the SessionStart verdict), and task workers are
// subagents, which fire SubagentStop, never Stop. Off with `notices.cwd_drift: false`.

import fs from 'node:fs';
import path from 'node:path';
import { sessionId } from './cc-compat';
import { isGuest } from './guest-marker';
import { loadMessages } from './messages';
import { safe } from './sanitize';

type Json = any;

const statePath = (dir: string) => path.join(dir, 'state', 'cwd-drift.json');

function real(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/**
 * Advances the drift episode for this Stop and returns the notice text to send, or
 * null. `dir` is the resident's `.hermit/`, so its parent is the launch root.
 */
export function cwdDriftNotice(payload: Json, dir: string, config: () => Json, env: NodeJS.ProcessEnv): string | null {
  // Cheap gates first: this runs on every resident turn end.
  if (env.HERMIT_MANAGED !== '1') return null; // an attended session shows its own folder
  if (typeof payload?.cwd !== 'string' || !payload.cwd) return null;
  const file = statePath(dir);
  const root = path.dirname(dir);
  if (payload.cwd === root || real(payload.cwd) === real(root)) {
    if (fs.existsSync(file)) { try { fs.unlinkSync(file); } catch { /* already gone */ } }
    return null;
  }
  if (fs.existsSync(file)) return null; // this episode was already announced
  const settled = config();
  if (settled?.always_on !== true || settled.notices?.cwd_drift === false) return null;
  if (isGuest(path.join(dir, 'state'), sessionId(payload))) return null;
  // Claimed before the send: a failed send still counts, so a stuck resident is told once, not every turn.
  // A projected `.hermit/` has no `state/`, so this write fails there and nothing is sent.
  const cwd = real(payload.cwd);
  try { fs.writeFileSync(file, JSON.stringify({ cwd, at: new Date().toISOString() }) + '\n'); } catch { return null; }
  return loadMessages(dir, settled.language).t('cwd_drift', { cwd: safe(cwd), root: safe(real(root)) });
}
