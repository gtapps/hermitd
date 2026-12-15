#!/usr/bin/env bun
// Read-only turn-origin verdict for PreToolUse hooks (domain plugins reach this
// via `.hermit/bin/hermitd-run turn-origin`). Reads a hook JSON payload on stdin
// and prints `{kind, primary, proven, wake, operator}` on stdout.

import { hermitDir } from './lib/cc-compat';
import { OVERSIZE, readHookInput } from './lib/hook-input';
import { resolveTurnOrigin, summarizeTurnOrigin } from './lib/turn-origin';

const UNKNOWN = { kind: 'unknown', primary: false, proven: false, wake: false, operator: false } as const;

async function main(): Promise<void> {
  const payload = await readHookInput();
  if (!payload || payload === OVERSIZE) {
    process.stdout.write(JSON.stringify(UNKNOWN) + '\n');
    return;
  }
  const dir = hermitDir();
  const origin = resolveTurnOrigin(payload, dir);
  process.stdout.write(JSON.stringify(summarizeTurnOrigin(origin)) + '\n');
}

if (import.meta.main) {
  main().catch(() => {
    process.stdout.write(JSON.stringify(UNKNOWN) + '\n');
  });
}
