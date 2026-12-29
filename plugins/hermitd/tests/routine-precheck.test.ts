// Contract tests for `routines.ts precheck` — consolidates a routine fire's
// pre-dispatch gate (pause-check) and the `started` stamp into one
// script call. Exercised as a subprocess (argv/stdout/exit-code/file writes), the same
// way tests/hermitd-pause.test.ts exercises hermitd-pause.ts (both resolve the hermit
// root via lib/cc-compat's hermitDir(), which fails open to a path resolved against
// the child process's cwd when no config.json is present — see setupWorkdir()).
//
// Usage: bun run test hermitd -- tests/routine-precheck.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { setPause } from '../scripts/lib/pause';
import { setPause as setFailurePause } from '../scripts/lib/routines/failure-pause';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const metricsPath = (dir: string) => hermit(dir, 'state', 'routine-metrics.jsonl');
const readMetricsRows = (dir: string) => {
  try {
    return fs.readFileSync(metricsPath(dir), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const wd: Workdir = setupWorkdir();
    try { await fn(wd.dir); } finally { wd.cleanup(); }
  };
}

const run = (id: string, dir: string) =>
  runScript('routines.ts', { args: ['precheck', id], cwd: dir });

describe('routine-precheck', () => {
  test('unpaused → PROCEED + one started row', withDir(async (dir) => {
    const r = await run('morning-brief', dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed"}');
    const rows = readMetricsRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'morning-brief', event: 'started', delivery: 'cron-create' });
    expect(typeof rows[0].ts).toBe('string');
  }));

  test('paused (operator) → SKIP + skipped-paused row', withDir(async (dir) => {
    setPause(hermit(dir), { reason: 'operator', by: 'test' });
    const r = await run('weekly-review', dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"skip","reason":"paused"}');
    const rows = readMetricsRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'weekly-review', event: 'skipped-paused' });
  }));

  for (const delivery of ['cron-create', 'monitor']) {
    test(`auto-paused after failures → SKIP auto_paused, no started row (${delivery})`, withDir(async (dir) => {
      const routine = { id: 'digest', skill: 'x', schedule: '0 9 * * *', enabled: true };
      fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [routine] }));
      setFailurePause(hermit(dir), routine, 3);
      const r = await runScript('routines.ts', { args: ['precheck', 'digest', delivery], cwd: dir });
      expect(r.stdout.trim()).toBe('{"status":"skip","reason":"auto_paused"}');
      expect(readMetricsRows(dir)).toEqual([expect.objectContaining({ event: 'skipped-auto-paused', delivery })]);
    }));
  }

  test('malformed runtime.json → fail-open PROCEED, no crash', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'state', 'runtime.json'), '{not valid json');
    const r = await run('daily-brief', dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed"}');
    const rows = readMetricsRows(dir);
    expect(rows[0]).toMatchObject({ routine_id: 'daily-brief', event: 'started' });
  }));

  test('missing routine id → fail-open PROCEED, no metrics row written', withDir(async (dir) => {
    const r = await runScript('routines.ts', { args: ['precheck', ], cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed"}');
    expect(readMetricsRows(dir)).toHaveLength(0);
  }));

  test('subdir with a config.json ancestor resolves to the project root', withDir(async (dir) => {
    // Mirrors the log-routine-event.sh "subdir resolves to ancestor" case: hermitDir()'s
    // walk-up branch requires config.json to exist (setupWorkdir() doesn't seed one, so
    // the root-cwd cases above rely on the fail-open branch instead — see file header).
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [{ id: 'nested-routine', schedule: '0 9 * * *', skill: 'x:y' }] }));
    fs.mkdirSync(path.join(dir, 'app', 'sub'), { recursive: true });
    const r = await runScript('routines.ts', {
      args: ['precheck', 'nested-routine'],
      cwd: path.join(dir, 'app', 'sub'),
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"x:y"}');
    const rows = readMetricsRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'nested-routine', event: 'started' });
  }));

  test('row schema is exactly (ts, routine_id, event, delivery)', withDir(async (dir) => {
    await run('schema-check', dir);
    const rows = readMetricsRows(dir);
    expect(Object.keys(rows[0]).sort()).toEqual(['delivery', 'event', 'routine_id', 'ts']);
  }));

  test('explicit delivery arg "monitor" serializes delivery: monitor', withDir(async (dir) => {
    const r = await runScript('routines.ts', { args: ['precheck', 'test-routine', 'monitor'], cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed"}');
    const rows = readMetricsRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'test-routine', event: 'started', delivery: 'monitor' });
  }));

  test('proceed carries the routine skill and its set dispatch fields', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [
      { id: 'heavy', schedule: '0 9 * * *', skill: 'my-plugin:thing', enabled: true, model: 'haiku', effort: 'low', reflect_after: true, chat: 'discord:555', thread: 'per-run' },
      { id: 'plain', schedule: '0 9 * * *', skill: 'my-plugin:other', enabled: true, model: null },
    ] }));
    const heavy = await runScript('routines.ts', { args: ['precheck', 'heavy', 'monitor'], cwd: dir });
    expect(JSON.parse(heavy.stdout)).toEqual({ status: 'proceed', skill: 'my-plugin:thing', model: 'haiku', effort: 'low', reflect_after: true, chat: 'discord:555', thread: 'per-run' });
    const plain = await runScript('routines.ts', { args: ['precheck', 'plain', 'monitor'], cwd: dir });
    expect(JSON.parse(plain.stdout)).toEqual({ status: 'proceed', skill: 'my-plugin:other' });
  }));

  test('an id gone from config skips as unknown_id with no row and drops its dispatch', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [{ id: 'kept', schedule: '0 9 * * *', skill: 'x:y' }] }));
    markDispatched(hermit(dir), { routine_id: 'old-report', skill: 'x:z', mark: '2026-11-14T10:00:00Z', delivery: 'monitor' });
    const r = await runScript('routines.ts', { args: ['precheck', 'old-report', 'monitor'], cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"skip","reason":"unknown_id"}');
    expect(readMetricsRows(dir)).toHaveLength(0);
    expect(readUnfinished(hermit(dir))).toEqual({});
  }));

  test('a readable config without a routines array skips as unknown_id', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ agent_name: 'x' }));
    markDispatched(hermit(dir), { routine_id: 'old-report', skill: 'x:z', mark: '2026-11-14T10:00:00Z', delivery: 'monitor' });
    const r = await runScript('routines.ts', { args: ['precheck', 'old-report', 'monitor'], cwd: dir });
    expect(r.stdout.trim()).toBe('{"status":"skip","reason":"unknown_id"}');
    expect(readMetricsRows(dir)).toHaveLength(0);
  }));

  for (const delivery of ['monitor', 'cron-create']) {
    test(`a removed routine without a pending dispatch still skips quietly (${delivery})`, withDir(async (dir) => {
      fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [] }));
      // The monitor leaves its row; a fallback prompt fires with no record at all.
      if (delivery === 'monitor') fs.writeFileSync(metricsPath(dir), JSON.stringify({ ts: '2026-11-14T10:00:00Z', routine_id: 'old-report', event: 'dispatched', delivery }) + '\n');
      const r = await runScript('routines.ts', { args: ['precheck', 'old-report', delivery], cwd: dir });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toBe('{"status":"skip","reason":"unknown_id"}');
    }));
  }

  test('an id that was never a routine is an error, also after rows the session wrote under that name', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [{ id: 'stock-check', schedule: '0 9 * * *', skill: 'x:y', enabled: true }] }));
    fs.writeFileSync(metricsPath(dir), [['started', 'monitor'], ['fired', 'monitor'], ['dispatched', 'cron-create']].map(([event, delivery]) => JSON.stringify({ ts: '2026-11-14T10:00:00Z', routine_id: '.hermit', event, delivery }) + '\n').join(''));
    const r = await runScript('routines.ts', { args: ['precheck', '.hermit', 'stock-check', 'monitor'], cwd: dir });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout).error).toStartWith('unknown_routine:.hermit ');
    expect(readMetricsRows(dir)).toHaveLength(3);
  }));

  test('unreadable config.json → fail-open PROCEED without dispatch fields', withDir(async (dir) => {
    fs.writeFileSync(hermit(dir, 'config.json'), '{not valid json');
    const r = await runScript('routines.ts', { args: ['precheck', 'any-routine', 'monitor'], cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('{"status":"proceed"}');
    expect(readMetricsRows(dir)[0]).toMatchObject({ routine_id: 'any-routine', event: 'started' });
  }));

  test('no delivery arg defaults to delivery: cron-create (unchanged)', withDir(async (dir) => {
    const r = await run('legacy-routine', dir);
    expect(r.exitCode).toBe(0);
    const rows = readMetricsRows(dir);
    expect(rows[0]).toMatchObject({ event: 'started', delivery: 'cron-create' });
    expect(Object.keys(rows[0]).sort()).toEqual(['delivery', 'event', 'routine_id', 'ts']);
  }));
});

// CronCreate fallback has no `due`, so this verb is the wake gate's only chance
// to run there. The wake is already paid for by the time it does: behavior
// parity with monitor mode, not cost parity.
describe('routine-precheck — wake gate in fallback delivery', () => {
  const writeGatedConfig = (dir: string, precheck: string) =>
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({
      timezone: 'UTC',
      routines: [{ id: 'gated', schedule: '0 9 * * *', skill: 'my-plugin:thing', enabled: true, precheck }],
    }));
  const writeGate = (dir: string, body: string): string => {
    const rel = path.join('tools', 'gate.sh');
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body, { mode: 0o755 });
    pinFixtureScript(dir, rel);
    return rel;
  };

  test('SKIP short-circuits before the started stamp', withDir(async (dir) => {
    writeGatedConfig(dir, writeGate(dir, '#!/usr/bin/env bash\necho SKIP\n'));
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir });
    expect(r.stdout.trim()).toBe('{"status":"skip","reason":"gate_skip"}');
    const rows = readMetricsRows(dir);
    // No `started`: a fire that never opened must not read as abandoned later.
    expect(rows.map((x: any) => x.event)).toEqual(['skipped-precheck']);
  }));

  test('WAKE proceeds and opens the attempt', withDir(async (dir) => {
    writeGatedConfig(dir, writeGate(dir, '#!/usr/bin/env bash\necho WAKE\n'));
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir });
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"my-plugin:thing"}');
    expect(readMetricsRows(dir).map((x: any) => x.event)).toEqual(['started']);
  }));

  test('a failing gate proceeds and records why', withDir(async (dir) => {
    writeGatedConfig(dir, writeGate(dir, '#!/usr/bin/env bash\nexit 2\n'));
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir });
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"my-plugin:thing"}');
    const rows = readMetricsRows(dir);
    expect(rows.map((x: any) => x.event)).toEqual(['precheck-error', 'started']);
    expect(rows[0].detail).toBe('exit:2');
  }));

  test('SKIP on a fallback retry consumes the occurrence', withDir(async (dir) => {
    writeGatedConfig(dir, writeGate(dir, '#!/usr/bin/env bash\necho SKIP\n'));
    const mark = '2026-11-14T09:00:00.000Z';
    markDispatched(hermit(dir), { routine_id: 'gated', skill: 'my-plugin:thing', mark, dispatched_at: new Date().toISOString(), delivery: 'cron-create' });
    stampInterrupted(hermit(dir), 'unclean');
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', '--retry', mark, '--delivery', 'cron-create'], cwd: dir });
    expect(JSON.parse(r.stdout).status).toBe('skip');
    expect(readUnfinished(hermit(dir))).toEqual({});
  }));

  test('monitor delivery does not re-run the gate — due already decided', withDir(async (dir) => {
    writeGatedConfig(dir, writeGate(dir, [
      '#!/usr/bin/env bash',
      'echo ran >> "$HERMIT_DIR/state/gate-calls.txt"',
      'echo SKIP',
      '',
    ].join('\n')));
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'monitor'], cwd: dir });
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"my-plugin:thing"}');
    expect(fs.existsSync(hermit(dir, 'state', 'gate-calls.txt'))).toBe(false);
  }));
});

import { markDispatched, readUnfinished, stampInterrupted } from '../scripts/lib/routines/unfinished';
import { readRunRecord, writeRunRecord } from '../scripts/lib/routines/run-record';
import { pinFixtureScript } from './helpers/script-pins';

const retryRoutine = { retry_after_crash: true, id: 'retry-me', skill: 'test:run', schedule: '* * * * *', enabled: true, expect_artifact: 'raw/retry.md' };
function retryFixture(dir: string) {
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', routines: [retryRoutine] }));
  fs.writeFileSync(hermit(dir, 'state/runtime.json'), JSON.stringify({ cc_session_id: 'resident' }));
  fs.writeFileSync(hermit(dir, 'state/routine-schedule.json'), JSON.stringify({ 'retry-me': { last_consumed_mark: '2026-11-14T10:00:00Z' } }));
  markDispatched(hermit(dir), { routine_id: 'retry-me', skill: 'test:run', mark: '2026-11-14T10:00:00Z', dispatched_at: new Date().toISOString(), delivery: 'monitor' });
}
const retryRun = (dir: string) => runScript('routines.ts', { cwd: dir,
  args: ['precheck', 'retry-me', '--retry', '2026-11-14T10:00:00Z', '--delivery', 'monitor'] });

test('monitor dispatch proceeds to started; retry preserves its baseline and finish clears it', withDir(async dir => {
  retryFixture(dir);
  await runScript('routines.ts', { cwd: dir, args: ['precheck', 'retry-me', 'monitor'] });
  const original = readRunRecord(hermit(dir), 'retry-me');
  expect(Object.values(readUnfinished(hermit(dir)))[0]).toMatchObject({ state: 'started', session_id: 'resident', skill: 'test:run' });
  fs.mkdirSync(hermit(dir, 'raw'), { recursive: true });
  fs.writeFileSync(hermit(dir, 'raw/retry.md'), 'written before crash');
  stampInterrupted(hermit(dir), 'unclean');
  expect((await retryRun(dir)).exitCode).toBe(0);
  expect(readRunRecord(hermit(dir), 'retry-me')).toEqual(original);
  expect(readMetricsRows(dir).at(-1).detail).toBe('retry');
  expect(Object.values(readUnfinished(hermit(dir)))[0].attempts).toBe(1);
  const result = await runScript('routines.ts', { cwd: dir, args: ['finish', 'retry-me'] });
  expect(JSON.parse(result.stdout).status).toBe('fired');
  expect(readUnfinished(hermit(dir))).toEqual({});
}));

for (const change of ['outcome', 'path']) test(`retry re-captures a baseline with ${change}`, withDir(async dir => {
  retryFixture(dir);
  stampInterrupted(hermit(dir), 'unclean');
  writeRunRecord(hermit(dir), 'retry-me', { started_ts: 'old', resolved_path: change === 'path' ? 'raw/other.md' : 'raw/retry.md',
    baseline: null, ...(change === 'outcome' ? { outcome: 'fired' } : {}) });
  await retryRun(dir);
  expect(readRunRecord(hermit(dir), 'retry-me')).toMatchObject({ resolved_path: 'raw/retry.md' });
  expect(readRunRecord(hermit(dir), 'retry-me')?.started_ts).not.toBe('old');
}));

test('a stale retry cannot turn into a manual run', withDir(async dir => {
  retryFixture(dir);
  expect(JSON.parse((await retryRun(dir)).stdout).status).toBe('skip');
  stampInterrupted(hermit(dir), 'unclean');
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ routines: [{ ...retryRoutine, skill: 'test:changed' }] }));
  expect(JSON.parse((await retryRun(dir)).stdout).status).toBe('skip');
  expect(Object.values(readUnfinished(hermit(dir)))[0]).toMatchObject({ state: 'interrupted', attempts: 0 });
}));

test('paused retry remains interrupted; fallback creates its latest schedule occurrence', withDir(async dir => {
  retryFixture(dir);
  stampInterrupted(hermit(dir), 'unclean');
  setPause(hermit(dir), { reason: 'operator', by: 'test' });
  expect(JSON.parse((await retryRun(dir)).stdout).status).toBe('skip');
  expect(Object.values(readUnfinished(hermit(dir)))[0]).toMatchObject({ state: 'interrupted', attempts: 0 });
}));

test('fallback proceed creates an occurrence using latest schedule fire', withDir(async dir => {
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', routines: [retryRoutine] }));
  await run('retry-me', dir);
  const entry = Object.values(readUnfinished(hermit(dir)))[0];
  expect(entry).toMatchObject({ state: 'started', delivery: 'cron-create', skill: 'test:run' });
  expect(new Date(entry.mark).getUTCSeconds()).toBe(0);
}));

test('eligible retry emits an already-sent digest; forged retry emits none', withDir(async dir => {
  retryFixture(dir);
  expect(JSON.parse((await retryRun(dir)).stdout).retry).toBeUndefined();
  stampInterrupted(hermit(dir), 'unclean');
  const output = JSON.parse((await retryRun(dir)).stdout);
  expect(output.retry).toMatchObject({ cause: 'unclean', already_sent: [] });
  expect(output.retry.log_note).toContain('no live sender');
  const cli = await runScript('routines.ts', { cwd: dir, args: ['recover', '--context', 'retry-me'] });
  expect(JSON.parse(cli.stdout).retry).toMatchObject({ cause: 'unclean', already_sent: [] });
}));

import { abortStartedRoutines, reconcileRoutines } from '../scripts/lib/routines/recover';
import { logMessage } from '../scripts/lib/channel-log';
for (const delivery of ['monitor', 'cron-create']) test(`an update spends one ${delivery} retry and preserves its history`, withDir(async dir => {
  retryFixture(dir);
  const root = hermit(dir);
  fs.writeFileSync(hermit(dir, 'state/runtime.json'), JSON.stringify({ cc_session_id: 'current' }));
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', channels: { custom: { default_chat_id: 'home' } },
    routines: [{ ...retryRoutine, chat: 'custom:owned' }] }));
  const precheck = (args: string[]) => runScript('routines.ts', { cwd: dir, args: ['precheck', 'retry-me', ...args] });
  await precheck([delivery]);
  const entry = Object.values(readUnfinished(root)).find(e => e.state === 'started')!;
  const end = Date.parse(entry.started_at!);
  logMessage(root, { source: 'custom', chat_id: 'owned', direction: 'out', ts: entry.started_at!, text: 'First part' });
  stampInterrupted(root, 'update', 'current');
  const retry = await precheck(['--retry', entry.mark, '--delivery', delivery]);
  expect(JSON.parse(retry.stdout).retry).toMatchObject({ cause: 'update', already_sent: ['First part'] });
  abortStartedRoutines(root, 'current', end);
  stampInterrupted(root, 'update', 'current');
  expect(reconcileRoutines(root, Date.now()).entries.map(e => e.purpose)).toEqual([`routine-lost:retry-me@${entry.mark}`]);
}));

for (const state of ['awaiting', 'interrupted', 'lost'] as const) test(`finish after clear settles ${state} but leaves a queued dispatch`, withDir(async dir => {
  retryFixture(dir);
  const root = hermit(dir);
  const { withUnfinished } = await import('../scripts/lib/routines/unfinished');
  withUnfinished(root, store => {
    const entry = Object.values(store)[0];
    store['retry-me@earlier'] = { ...entry, state, session_id: 'before-clear', cause: 'api' };
  });
  const result = await runScript('routines.ts', { cwd: dir, args: ['finish', 'retry-me'] });
  expect(result.exitCode).toBe(0);
  expect(Object.values(readUnfinished(root)).map(e => e.state)).toEqual(['dispatched']);
}));
