import fs from 'node:fs';
import path from 'node:path';

/**
 * `hermitd-start` waits 3 s before it checks that the session it launched is still alive. Puts a `bun`
 * in `bin`, a folder first on a test's PATH, that cuts this one wait, so the shipped script needs no
 * setting for it. The wait then ends 0.5 s after the stub `claude` writes `settled`, a file in the
 * project folder, and after 3 s at most. The stub writes it once its launch is on record or it is about
 * to die, so a busy machine cannot let a start return too early. Every start resolves `bun` from PATH,
 * the watchdog's included. If the wait in the script changes, the tests keep the new one and get slower.
 */
export function shortStartWait(bin: string, settled: string): void {
  const preload = path.join(bin, 'short-start-wait.js');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const { setTimeout } = globalThis;
const settled = require('node:path').resolve('${settled}');
fs.rmSync(settled, { force: true });
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== 3000) return setTimeout(fn, ms, ...args);
  const limit = Date.now() + 2500;
  const poll = () => setTimeout(...(fs.existsSync(settled) || Date.now() > limit ? [fn, 500, ...args] : [poll, 10]));
  return poll();
};
`);
  fs.writeFileSync(path.join(bin, 'bun'), `#!/bin/sh
case "$*" in */scripts/hermitd-start.ts*) exec '${process.execPath}' '--preload=${preload}' "$@";; esac
exec '${process.execPath}' "$@"
`, { mode: 0o755 });
}
