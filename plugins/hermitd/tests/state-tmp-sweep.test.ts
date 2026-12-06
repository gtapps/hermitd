import { expect, test } from 'bun:test';
import fs from 'node:fs';
import { runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

test('check and sweep match only old, empty regular temporary files', withDir(async (cwd) => {
  const old = hermit(cwd, 'state', 'old.tmp');
  const nonempty = hermit(cwd, 'state', 'nonempty.tmp');
  const fresh = hermit(cwd, 'state', 'fresh.tmp');
  const symlink = hermit(cwd, 'state', 'symlink.tmp');
  const unrelated = hermit(cwd, 'state', 'unrelated.json');
  const timestamp = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const file of [old, nonempty, fresh, unrelated]) fs.writeFileSync(file, file === nonempty ? 'data' : '');
  for (const file of [old, nonempty, unrelated]) fs.utimesSync(file, timestamp, timestamp);
  fs.symlinkSync(unrelated, symlink);

  const run = async (...flags: string[]) => {
    const result = await runScript('state-tmp-sweep.ts', { cwd, args: ['.hermit', ...flags] });
    expect(result.exitCode).toBe(0);
    return result.stdout.trim();
  };
  expect(JSON.parse(await run('--check'))).toEqual({ status: 'pending', count: 1 });
  expect(fs.existsSync(old)).toBe(true);
  expect(JSON.parse(await run())).toEqual({ status: 'done', removed: 1 });
  expect(fs.existsSync(old)).toBe(false);
  for (const file of [nonempty, fresh, symlink, unrelated]) expect(fs.existsSync(file)).toBe(true);
  expect(await run('--check')).toBe('OK');
}));
