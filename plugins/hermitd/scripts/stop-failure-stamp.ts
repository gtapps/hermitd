import { delegatedRunning, stampInterrupted } from './lib/routines/unfinished';
import { turnEnded } from './lib/turn-state';
// stop-failure-stamp.ts — StopFailure hook
//
// Claude Code fires StopFailure when a turn ends in an upstream failure instead
// of an assistant reply. The payload carries a typed `error` (the live key; the
// docs spell it `error_type`), so this is the one place the failure category is
// known rather than inferred from rendered error text.
//
// The hook only records. It writes state/stop-failure.json and stops there: the
// watchdog owns the notification, and stop-pipeline.ts deletes the stamp on the
// next healthy Stop. Guest sessions and subagents write nothing, the same residency
// gate every other state-writing hook applies — one hermit folder, one resident writer.
//
// Fail-open and side-effect-only: every path exits 0 with empty stdout.

import { writeFileAtomic } from './lib/md-write';
import fs from 'node:fs';
import path from 'node:path';
import { backgroundTaskList, hermitDir, sessionId } from './lib/cc-compat';
import { isGuest } from './lib/guest-marker';
import { runHook } from './lib/hook-input';
import { workerOwnsTask } from './lib/worker-owner';
import { localISOStamp } from './lib/time';
import { clip } from './lib/sanitize';

type Json = any;

// The message is a diagnostic aid for the classifier's usage-limit text match,
// not a transcript; CC's limit lines are far shorter than this.
const MESSAGE_MAX_LEN = 300;

async function main(payload: Json): Promise<void> {
  // Only a genuine StopFailure payload stamps, the same gate precompact-stamp.ts
  // applies: these scripts are reachable through the wildcarded `bun */scripts/*.ts*`
  // grant, and a hand-fed `{"error":"rate_limit"}` would otherwise push the watchdog
  // into notifying the operator about an outage that never happened.
  if (payload.hook_event_name !== 'StopFailure') return;
  // A subagent's StopFailure carries the parent's session_id plus its own agent_id
  // (probed on CC 2.1.323). It is neither the resident's turn ending nor its failure,
  // but a task worker that failed left its record without a result: hand it back.
  if (typeof payload.agent_id === 'string' && payload.agent_id) {
    if (workerOwnsTask(hermitDir(), payload.agent_id)) (await import('./lib/tasks')).handBackWorkerTasks(hermitDir(), payload.agent_id);
    return;
  }

  const stateDir = path.join(hermitDir(), 'state');
  if (isGuest(stateDir, sessionId(payload))) return;
  turnEnded(hermitDir(), { cause: 'stop-failure', session: sessionId(payload), backgroundTasks: backgroundTaskList(payload) });

  const stamp = {
    error: payload.error,
    session_id: sessionId(payload),
    at: localISOStamp(),
    last_assistant_message: typeof payload.last_assistant_message === 'string'
      ? clip(payload.last_assistant_message, MESSAGE_MAX_LEN)
      : null,
  };

  // tmp+rename so the watchdog never reads a half-written stamp. No mkdir: an
  // absent state/ is a worktree projection or a folder that was never hatched,
  // and creating it there is what lib/cc-compat.ts's projection check forbids.
  const file = path.join(stateDir, 'stop-failure.json');
  try {
    writeFileAtomic(file, JSON.stringify(stamp) + '\n', undefined, { temporary: `${file}.tmp` });
    const tasks = backgroundTaskList(payload);
    stampInterrupted(hermitDir(), 'api', sessionId(payload) ?? undefined, tasks ? delegatedRunning(tasks) : undefined);
  } catch { /* fail-open */ }
}

runHook(main);
