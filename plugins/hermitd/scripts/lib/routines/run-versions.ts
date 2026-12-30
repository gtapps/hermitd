// What a `started` row says about the code that ran. Every field is optional: a fact
// that cannot be read leaves its own field out and never holds up the run.

import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../cli';
import { sessionVersion } from '../session-registry';

const PLUGIN_ROOT = path.resolve(import.meta.dir, '..', '..', '..');
/** For all Git work of one start together. */
const GIT_BUDGET_MS = 2000;

export type RunVersions = {
  hermitd?: string;
  claude_code?: string;
  /** HEAD of the agent's folder, only when that folder is its own repository. */
  commit?: string;
  /** Files not saved in Git, untracked ones included. Absent when unknown. */
  dirty?: boolean;
  /** Equals `session.id` in Claude Code's telemetry. */
  session_id?: string;
};

function folderVersion(root: string): Pick<RunVersions, 'commit' | 'dirty'> {
  // Loaded only for a start: hooks that write no `started` row import event.ts too.
  const { git } = require('../backup') as typeof import('../backup');
  const deadline = performance.now() + GIT_BUDGET_MS;
  // `timeoutMs: 0` would mean no limit. These calls only read and hold no lock, so they can be
  // killed. A file watcher hook may start its own daemon, so it is off.
  const run = (args: string[]) => git(root, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    { timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())), killGroup: true });
  // Before the first commit this fails on HEAD and still prints the folder. `--` keeps a file
  // named HEAD from passing as the commit.
  const head = run(['rev-parse', '--show-toplevel', 'HEAD', '--']);
  const [top, commit] = head.stdout.trim().split('\n');
  if (!top) return {};
  try {
    if (fs.realpathSync(top) !== fs.realpathSync(root)) return {};
  } catch {
    return {};
  }
  // The repository's own settings can hide untracked files and changes in submodules.
  const status = run(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']);
  // Git also exits 0 when it could not read a folder, and only warns: no output is then no proof.
  const known = status.ok && (status.stdout !== '' || status.stderr === '');
  return { ...(head.ok ? { commit } : {}), ...(known ? { dirty: status.stdout !== '' } : {}) };
}

export function runVersions(hermitRoot: string): RunVersions {
  const hermitd = readJson(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'))?.version;
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  const claudeCode = sessionId ? sessionVersion(path.join(hermitRoot, 'state'), sessionId) : null;
  return {
    ...(typeof hermitd === 'string' ? { hermitd } : {}),
    ...(claudeCode ? { claude_code: claudeCode } : {}),
    ...folderVersion(path.dirname(path.resolve(hermitRoot))),
    ...(sessionId ? { session_id: sessionId } : {}),
  };
}
