import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { run, CANCELLED_FILE } from '../scripts/lib/prompt-stages/cancel-note';

const workdirs: Workdir[] = [];
afterAll(() => workdirs.forEach(w => w.cleanup()));

function ctx(at: string | null) {
  const wd = setupWorkdir();
  workdirs.push(wd);
  const dir = path.join(wd.dir, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  if (at !== null) fs.writeFileSync(path.join(dir, 'state', CANCELLED_FILE), JSON.stringify({ at, by: 'op' }));
  return { dir } as any;
}

test('a recent cancel adds one do-not-resume note, then the marker is gone', () => {
  const c = ctx(new Date().toISOString());
  expect((run(c) as { context: string }).context).toContain('Do not resume or re-run it');
  expect(fs.existsSync(path.join(c.dir, 'state', CANCELLED_FILE))).toBe(false);
  expect(run(c)).toBeUndefined();
});

test('no marker or a stale one adds nothing', () => {
  expect(run(ctx(null))).toBeUndefined();
  const stale = ctx(new Date(Date.now() - 25 * 3600 * 1000).toISOString());
  expect(run(stale)).toBeUndefined();
  expect(fs.existsSync(path.join(stale.dir, 'state', CANCELLED_FILE))).toBe(false);
});
