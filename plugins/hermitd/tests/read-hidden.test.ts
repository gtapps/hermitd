import { expect, test } from 'bun:test';
import path from 'node:path';
import { SCRIPTS_DIR } from './helpers/run';
import { runTyped } from './helpers/terminal';

// Bun resets the terminal when it exits, so the mode is read while the process still runs.
test('a prompt that cannot be written leaves echo on', async () => {
  const script = `import { readHidden } from ${JSON.stringify(path.join(SCRIPTS_DIR, 'lib/cli.ts'))};
process.stderr.write = () => { throw new Error('write_failed'); };
const error = await readHidden('Value (not shown): ').catch(e => e.message);
console.log(JSON.stringify({ error, raw: process.stdin.isRaw }));`;
  expect(await runTyped(['-e', script], [], { cwd: '/', env: process.env })).toEqual({ code: 0, lines: ['{"error":"write_failed","raw":false}'] });
});
