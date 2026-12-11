// Contract tests for `routines.ts resume`: lifts a routine's failure pause and
// resets its streak. Exercised as a subprocess, like tests/routine-finish.test.ts.
//
// Usage: bun run test hermitd -- tests/routine-resume.test.ts   (from the repo root)

import { test, expect } from 'bun:test';
import fs from 'node:fs';

import { runScript } from './helpers/run';
import { withDir, writeConfig, hermit } from './helpers/workdir';
import { setPause } from '../scripts/lib/routines/failure-pause';

const routine = { id: 'digest', skill: 'x', schedule: '0 9 * * *', enabled: true };
const pausePath = (dir: string) => hermit(dir, 'state', 'routine-paused.json');
const events = (dir: string) => fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8')
  .trim().split('\n').filter(Boolean).map(l => JSON.parse(l).event);
const routines = (dir: string, ...args: string[]) => runScript('routines.ts', { args, cwd: dir });

test('resume clears the pause, logs resumed, and the streak restarts', withDir(async (dir) => {
  writeConfig(dir, { routines: [routine] });
  for (let i = 0; i < 3; i++) {
    await routines(dir, 'log-event', 'digest', 'started');
    await routines(dir, 'finish', 'digest', '--failed');
  }
  expect(JSON.parse(fs.readFileSync(pausePath(dir), 'utf-8')).digest).toBeDefined();

  const r = await routines(dir, 'resume', 'digest');
  expect(r.exitCode).toBe(0);
  expect(r.stdout.trim()).toBe('OK');
  expect(JSON.parse(fs.readFileSync(pausePath(dir), 'utf-8'))).toEqual({});
  expect(events(dir).at(-1)).toBe('resumed');

  await routines(dir, 'log-event', 'digest', 'started');
  expect(JSON.parse((await routines(dir, 'finish', 'digest', '--failed')).stdout)).toMatchObject({ failures: 1 });
}));

test('resume on a routine that is not paused is a skip', withDir(async (dir) => {
  writeConfig(dir, { routines: [routine] });
  setPause(hermit(dir), { ...routine, id: 'other' }, 3);
  const r = await routines(dir, 'resume', 'digest');
  expect(r.exitCode).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ status: 'skipped', reason: 'not_paused' });
}));

test('resume takes an optional hermit dir before the id, like health', withDir(async (dir) => {
  writeConfig(dir, { routines: [routine] });
  setPause(hermit(dir), routine, 3);
  expect((await routines(dir, 'resume', '.hermit', 'digest')).stdout.trim()).toBe('OK');
  setPause(hermit(dir), routine, 3);
  expect((await routines(dir, 'resume', hermit(dir), 'digest')).stdout.trim()).toBe('OK');
  expect(JSON.parse(fs.readFileSync(pausePath(dir), 'utf-8'))).toEqual({});
}));

test('resume without an id is a usage error', withDir(async (dir) => {
  const r = await routines(dir, 'resume');
  expect(r.exitCode).toBe(1);
}));
