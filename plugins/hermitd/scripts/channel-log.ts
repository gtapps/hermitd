#!/usr/bin/env bun
// channel-log.ts: age retention over the episodic channel-message log, started by the watchdog.
// The limit always comes from the config, which the settings gate protects.
// Usage: bun channel-log.ts <hermit-state-dir> scheduled
// Prints {"deleted":N}; absent DB is a successful no-op.

import path from 'node:path';
import { appendJsonlLine } from './lib/append-jsonl';
import { version } from '../.claude-plugin/plugin.json';
import { chatRetentionDays } from './lib/config-read';
import { prune } from './lib/channel-log';
import { pinStateDirOrExit } from './lib/cc-compat';
import { emitJson, exitError } from './lib/cli';

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 2) exitError();

  // The state dir is not caller-chosen: an unvalidated root would let a call
  // delete rows in another project's channel log. See cc-compat.ts.
  const hermitDir = pinStateDirOrExit(args[0]);
  if (args[1] === 'scheduled') {
    const days = chatRetentionDays(hermitDir, version);
    if (days === null) emitJson({ deleted: 0 });
    const result = prune(hermitDir, days);
    if (!result.ok) {
      appendJsonlLine(path.join(hermitDir, 'state', 'watchdog-events.jsonl'), JSON.stringify({
        ts: new Date().toISOString(), action: 'chat-retention', reason: 'prune_failed',
      }));
      exitError(`prune_failed:${result.error}`);
    }
    emitJson({ deleted: result.deleted });
  }

  exitError();
}
