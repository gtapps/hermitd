// Contract tests for the routine wake gate — `routines[].precheck`, run by
// `routines.ts due` before it decides whether to wake the session.
//
// Driven through `due` as a subprocess rather than by importing runGate: the
// whole point of the gate is what it does to the emission, the cursor and the
// ledger, and those only exist at the process boundary.
//
// Usage: bun run test hermitd -- tests/routine-gate.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { killedMeanwhile, runScript, processRunning } from './helpers/run';
import { verdictLine } from '../scripts/doctor-check';
import { transcriptDirFor } from '../scripts/lib/cc-compat';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { validatePrecheckValue, validatePrecheckTimeout, resolveGate, resolveProjectScript } from '../scripts/lib/routines/gate';
import { pinFixtureScript } from './helpers/script-pins';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const schedulePath = (dir: string) => hermit(dir, 'state', 'routine-schedule.json');

const readRows = (dir: string) => {
  try {
    return fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const readSchedule = (dir: string): any => {
  try { return JSON.parse(fs.readFileSync(schedulePath(dir), 'utf-8')); } catch { return null; }
};
const writeSchedule = (dir: string, value: any) => fs.writeFileSync(schedulePath(dir), JSON.stringify(value));
const writeConfig = (dir: string, routines: any[]) =>
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', routines }));

/** A gate script at <project>/tools/<name>, executable, with the given body. */
function writeGate(dir: string, name: string, body: string): string {
  const rel = path.join('tools', name);
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, { mode: 0o755 });
  pinFixtureScript(dir, rel);
  return rel;
}

const ROUTINE = (overrides: any = {}) => ({
  id: 'gated', skill: 'my-plugin:thing', schedule: '0 9 * * *',
  enabled: true, ...overrides,
});

/** The cursor is one hour behind the fire, so every run below has a mark to consume. */
const PRIMED = { gated: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } };
const NOW = '2026-07-15T09:30:00Z';
const MARK = '2026-07-15T09:00:00.000Z';

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const wd: Workdir = setupWorkdir();
    try { await fn(wd.dir); } finally { wd.cleanup(); }
  };
}

const runDue = (dir: string, now = NOW, env: Record<string, string> = {}) =>
  runScript('routines.ts', { args: ['due', hermit(dir)], env: { HERMIT_NOW: now, ...env } });

describe('routine gate — verdicts', () => {
  test('expired occurrence does not execute its precheck', withDir(async (dir) => {
    const rel = writeGate(dir, 'late.sh', '#!/usr/bin/env bash\ntouch tools/gate-ran\necho WAKE\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);
    const result = await runDue(dir, '2026-07-15T10:01:00Z');
    expect(result.stdout).toBe('');
    expect(fs.existsSync(path.join(dir, 'tools', 'gate-ran'))).toBe(false);
    expect(readRows(dir).map((r) => r.event)).toEqual(['skipped-late']);
    expect(readSchedule(dir).gated.last_consumed_mark).toBe(MARK);
  }));

  test('an agent killed while the precheck runs keeps its routine for the next one', withDir(async (dir) => {
    const rel = writeGate(dir, 'slow.sh', '#!/usr/bin/env bash\ntouch tools/started\nwhile [ ! -e tools/go ]; do sleep 0.02; done\necho WAKE\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);
    const left = await killedMeanwhile(path.join(dir, 'tools/started'), path.join(dir, 'tools/go'), env => runDue(dir, NOW, env));
    expect(left.stdout).toBe('');
    expect(readSchedule(dir)).toEqual(PRIMED);
    expect((await runDue(dir, NOW, { MONITOR_CLAUDE_PID: String(process.pid) })).stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
  }));

  test('SKIP consumes the fire, stamps skipped-precheck, emits nothing', withDir(async (dir) => {
    const rel = writeGate(dir, 'skip.sh', '#!/usr/bin/env bash\necho SKIP\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('');
    expect(readSchedule(dir).gated.last_consumed_mark).toBe(MARK);
    const rows = readRows(dir);
    expect(rows.map((x) => x.event)).toEqual(['skipped-precheck']);
    expect(rows[0].delivery).toBe('monitor');
  }));

  test('WAKE emits the unchanged ROUTINE_DUE line and stamps nothing', withDir(async (dir) => {
    const rel = writeGate(dir, 'wake.sh', '#!/usr/bin/env bash\necho WAKE\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    const rows = readRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'gated', event: 'dispatched', delivery: 'monitor' });
    expect(readSchedule(dir).gated.last_consumed_mark).toBe(MARK);
  }));

  test('non-zero exit wakes anyway and records the exit code', withDir(async (dir) => {
    const rel = writeGate(dir, 'broken.sh', '#!/usr/bin/env bash\necho SKIP\nexit 3\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    // A failing CLI that happens to print SKIP must never be read as a skip.
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    const rows = readRows(dir);
    expect(rows.map((x) => x.event)).toEqual(['precheck-error', 'dispatched']);
    expect(rows[0].detail).toBe('exit:3');
  }));

  test('unparseable output wakes anyway with bad-verdict', withDir(async (dir) => {
    const rel = writeGate(dir, 'chatty.sh', '#!/usr/bin/env bash\necho "no new mail, nothing to do"\n');
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    expect(readRows(dir)[0].detail).toBe('bad-verdict');
  }));

  test('a gate that is not executable wakes anyway', withDir(async (dir) => {
    const rel = path.join('tools', 'plain.sh');
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), 'echo SKIP\n', { mode: 0o644 });
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    expect(readRows(dir)[0].detail).toBe('not-executable');
  }));

  test('a gate whose script is gone wakes anyway, recorded as missing', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ precheck: 'tools/gone.sh' })]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    expect(readRows(dir)[0].detail).toBe('missing');
  }));

  test('a path outside the project is refused, not run', withDir(async (dir) => {
    const outside = path.join(dir, '..', 'evil.sh');
    fs.writeFileSync(outside, '#!/usr/bin/env bash\necho SKIP\n', { mode: 0o755 });
    try {
      writeConfig(dir, [ROUTINE({ precheck: '../evil.sh' })]);
      writeSchedule(dir, PRIMED);

      const r = await runDue(dir);
      expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
      expect(readRows(dir)[0].detail).toBe('bad-config');
    } finally {
      fs.rmSync(outside, { force: true });
    }
  }));
});

describe('routine gate — timeout and process hygiene', () => {
  test('a hung gate is killed at precheck_timeout_s and wakes the routine', withDir(async (dir) => {
    const rel = writeGate(dir, 'hang.sh', '#!/usr/bin/env bash\nsleep 30\necho SKIP\n');
    writeConfig(dir, [ROUTINE({ precheck: rel, precheck_timeout_s: 1 })]);
    writeSchedule(dir, PRIMED);

    const started = Date.now();
    const r = await runDue(dir);
    const elapsed = Date.now() - started;

    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    expect(readRows(dir)[0].detail).toBe('timeout');
    // The point of the timeout: `due` returns on its own schedule, not the gate's.
    expect(elapsed).toBeLessThan(15000);
  }));

  test('a gate that backgrounds a child still returns immediately', withDir(async (dir) => {
    // stdout goes to a file rather than a pipe precisely so this cannot block:
    // the forked `sleep` inherits the descriptor and outlives the gate.
    const rel = writeGate(dir, 'forker.sh', '#!/usr/bin/env bash\nsleep 20 &\necho SKIP\nexit 0\n');
    writeConfig(dir, [ROUTINE({ precheck: rel, precheck_timeout_s: 5 })]);
    writeSchedule(dir, PRIMED);

    const started = Date.now();
    const r = await runDue(dir);
    const elapsed = Date.now() - started;

    expect(r.stdout.trim()).toBe('');
    expect(readRows(dir)[0].event).toBe('skipped-precheck');
    expect(elapsed).toBeLessThan(10000);
  }));

  for (const timeout of [false, true]) {
    test(`a gate leaves no background process after ${timeout ? 'timeout' : 'exit'}`, withDir(async (dir) => {
      const duration = 1000000 + process.pid * 2 + Number(timeout);
      // The child writes a marker once it runs; its $0 tag makes its argv unique.
      const child = `sh -c : > "$HERMIT_DIR/state/child-ready"; while :; do sleep 1; done child-${duration}`;
      const rel = writeGate(dir, 'child.sh', [
        '#!/usr/bin/env bash',
        `sh -c ': > "$HERMIT_DIR/state/child-ready"; while :; do sleep 1; done' child-${duration} &`,
        'until [ -e "$HERMIT_DIR/state/child-ready" ]; do sleep 0.01; done',
        'ps -o pid=,pgid= -p $$ > "$HERMIT_DIR/state/gate-group"',
        timeout ? 'sleep 30' : 'echo SKIP',
        '',
      ].join('\n'));
      // Only the timeout case needs the 1s bound; the exit case gets room for bash startup under load.
      writeConfig(dir, [ROUTINE({ precheck: rel, precheck_timeout_s: timeout ? 1 : 10 })]);
      writeSchedule(dir, PRIMED);
      const r = await runDue(dir);
      expect(r.exitCode).toBe(0);
      expect(readRows(dir)[0].detail ?? readRows(dir)[0].event).toBe(timeout ? 'timeout' : 'skipped-precheck');
      const [pid, pgid] = fs.readFileSync(hermit(dir, 'state', 'gate-group'), 'utf8').trim().split(/\s+/);
      expect(pgid).toBe(pid);
      expect(fs.existsSync(hermit(dir, 'state', 'child-ready'))).toBe(true);
      expect(processRunning(child)).toBe(false);
    }));
  }

  test('liveness is refreshed after a slow gate, not only at exit', withDir(async (dir) => {
    const rel = writeGate(dir, 'slow.sh', '#!/usr/bin/env bash\nsleep 1\necho SKIP\n');
    writeConfig(dir, [ROUTINE({ precheck: rel, precheck_timeout_s: 10 })]);
    writeSchedule(dir, PRIMED);

    await runDue(dir);
    const liveness = JSON.parse(fs.readFileSync(hermit(dir, 'state', 'routine-monitor-liveness.json'), 'utf-8'));
    expect(typeof liveness.last_peek_at).toBe('string');
    expect(Date.now() - Date.parse(liveness.last_peek_at)).toBeLessThan(60000);
  }));
});

describe('routine gate — environment', () => {
  test('gets HERMIT_DIR/ROUTINE_ID/ROUTINE_LAST_FIRED and none of the monitor secrets', withDir(async (dir) => {
    const rel = writeGate(dir, 'dump.sh', [
      '#!/usr/bin/env bash',
      'printf "%s|%s|%s|%s|%s|%s\\n" "$ROUTINE_ID" "$HERMIT_DIR" "$ROUTINE_LAST_FIRED" "${SENTINEL_SECRET:-unset}" "$CLAUDE_CONFIG_DIR" "$HERMIT_PLUGIN_ROOT" > "$HERMIT_DIR/state/gate-env.txt"',
      'echo SKIP',
      '',
    ].join('\n'));
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);
    fs.writeFileSync(
      hermit(dir, 'state', 'routine-metrics.jsonl'),
      JSON.stringify({ ts: '2026-07-14T09:00:03Z', routine_id: 'gated', event: 'fired', delivery: 'monitor' }) + '\n',
    );

    await runDue(dir, NOW, { SENTINEL_SECRET: 'leaked', CLAUDE_CONFIG_DIR: '/custom/claude', HERMIT_PLUGIN_ROOT: '/custom/core' });
    const [id, hermitDir, lastFired, secret, configDir, pluginRoot] =
      fs.readFileSync(hermit(dir, 'state', 'gate-env.txt'), 'utf-8').trim().split('|');
    expect(id).toBe('gated');
    expect(hermitDir).toBe(hermit(dir));
    expect(lastFired).toBe('2026-07-14T09:00:03Z');
    expect(secret).toBe('unset');
    expect(configDir).toBe('/custom/claude');
    expect(pluginRoot).toBe('/custom/core');
  }));

  test('ROUTINE_LAST_FIRED is empty on a routine that has never fired', withDir(async (dir) => {
    const rel = writeGate(dir, 'first.sh', [
      '#!/usr/bin/env bash',
      'printf "[%s]" "$ROUTINE_LAST_FIRED" > "$HERMIT_DIR/state/gate-env.txt"',
      'echo SKIP',
      '',
    ].join('\n'));
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);

    await runDue(dir);
    expect(fs.readFileSync(hermit(dir, 'state', 'gate-env.txt'), 'utf-8')).toBe('[]');
  }));
});

describe('routine gate — ordering against the other gates', () => {
  const counterGate = (dir: string) => writeGate(dir, 'count.sh', [
    '#!/usr/bin/env bash',
    'echo x >> "$HERMIT_DIR/state/gate-calls.txt"',
    'echo SKIP',
    '',
  ].join('\n'));
  const callCount = (dir: string) => {
    try {
      return fs.readFileSync(hermit(dir, 'state', 'gate-calls.txt'), 'utf-8').trim().split('\n').filter(Boolean).length;
    } catch {
      return 0;
    }
  };

  test('not run while an operator turn is open, and the fire is not consumed', withDir(async (dir) => {
    const rel = counterGate(dir);
    writeConfig(dir, [ROUTINE({ precheck: rel })]);
    writeSchedule(dir, PRIMED);
    fs.writeFileSync(hermit(dir, 'state', 'operator-turn-open.json'), JSON.stringify({ at: NOW }));

    const r = await runDue(dir, NOW);
    expect(r.stdout.trim()).toBe('');
    expect(callCount(dir)).toBe(0);
    // Deferred, not consumed: the gate must get its one run at the next poll.
    expect(readSchedule(dir).gated.last_consumed_mark).toBe('2026-07-15T08:00:00.000Z');
  }));

  test('two gated routines co-firing each run their own gate once', withDir(async (dir) => {
    const skip = writeGate(dir, 'one.sh', '#!/usr/bin/env bash\necho SKIP\n');
    const wake = writeGate(dir, 'two.sh', '#!/usr/bin/env bash\necho WAKE\n');
    writeConfig(dir, [
      ROUTINE({ id: 'quiet', precheck: skip }),
      ROUTINE({ id: 'noisy', precheck: wake }),
    ]);
    writeSchedule(dir, {
      quiet: { last_consumed_mark: '2026-07-15T08:00:00.000Z' },
      noisy: { last_consumed_mark: '2026-07-15T08:00:00.000Z' },
    });

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:noisy]');
    expect(readRows(dir).map((x) => `${x.routine_id}:${x.event}`)).toEqual(['quiet:skipped-precheck', 'noisy:dispatched']);
  }));

  test('an ungated routine never spawns anything and behaves exactly as before', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE()]);
    writeSchedule(dir, PRIMED);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:gated]');
    const rows = readRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'gated', event: 'dispatched', delivery: 'monitor' });
  }));
});

describe('routine gate — reflect provider', () => {
  // A fresh hermit has cadence phases due, so reflect-precheck answers run here.
  // That is the interesting half anyway: empty is just the skip path already
  // covered above, while run is the one that has to hand phases across the wake.
  test('run wakes the routine and parks the verdict under this fire mark', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'reflect', skill: 'hermitd:reflect', precheck: 'reflect' })]);
    writeSchedule(dir, { reflect: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } });

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:reflect]');
    expect(readRows(dir).map((x) => x.event)).toEqual(['dispatched']);

    const parked = JSON.parse(fs.readFileSync(hermit(dir, 'state', 'reflect-gate.json'), 'utf-8')).reflect;
    expect(parked.mark).toBe(MARK);
    expect(parked.reflect).toMatchObject({ status: 'run', phases: expect.any(Object) });
    // The parked mark is what `routines.ts precheck` matches against before
    // handing the phases to the skill, so it must equal the consumed cursor.
    expect(readSchedule(dir).reflect.last_consumed_mark).toBe(parked.mark);
  }));

  test('the awake precheck verb replays the parked phases instead of re-running reflect', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'reflect', skill: 'hermitd:reflect', precheck: 'reflect' })]);
    writeSchedule(dir, { reflect: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } });
    await runDue(dir);

    const r = await runScript('routines.ts', {
      args: ['precheck', 'reflect', 'monitor'],
      cwd: dir,
    });
    const verdict = JSON.parse(r.stdout);
    expect(verdict.status).toBe('proceed');
    expect(verdict.reflect).toMatchObject({ status: 'run', phases: expect.any(Object) });
  }));

  test('a stale parked verdict (different fire) is ignored, leaving a bare proceed', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'reflect', skill: 'hermitd:reflect', precheck: 'reflect' })]);
    writeSchedule(dir, { reflect: { last_consumed_mark: '2026-07-16T09:00:00.000Z' } });
    fs.writeFileSync(
      hermit(dir, 'state', 'reflect-gate.json'),
      JSON.stringify({ reflect: { mark: '2026-07-15T09:00:00.000Z', reflect: { status: 'run', phases: { compute: true } } } }),
    );

    const r = await runScript('routines.ts', {
      args: ['precheck', 'reflect', 'monitor'],
      cwd: dir,
    });
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"hermitd:reflect"}');
  }));

  test('another routine on the same mark cannot consume this one\'s phases', withDir(async (dir) => {
    // Nothing stops two routines from both declaring the builtin and coming due
    // in the same minute. Keyed by mark alone, the second write would clobber the
    // first and the mark check would still pass — one routine running on the
    // other's phases. Keyed by id, a routine with no parked verdict gets none.
    writeConfig(dir, [ROUTINE({ id: 'reflect', skill: 'hermitd:reflect', precheck: 'reflect' })]);
    writeSchedule(dir, { reflect: { last_consumed_mark: '2026-07-16T09:00:00.000Z' } });
    fs.writeFileSync(
      hermit(dir, 'state', 'reflect-gate.json'),
      JSON.stringify({ 'other-reflect': { mark: '2026-07-16T09:00:00.000Z', reflect: { status: 'run', phases: { compute: true } } } }),
    );

    const r = await runScript('routines.ts', {
      args: ['precheck', 'reflect', 'monitor'],
      cwd: dir,
    });
    expect(r.stdout.trim()).toBe('{"status":"proceed","skill":"hermitd:reflect"}');
  }));
});

describe('routine gate — doctor builtin', () => {
  const runDoctor = (dir: string, args: string[] = []) =>
    runScript('doctor-check.ts', { args: [hermit(dir), ...args] });

  // The fixture config (writeConfig's {timezone, routines}) is missing every
  // other required key, so checkConfig fails deterministically — guaranteeing
  // at least one unconfirmed finding on a hermit's first ever doctor run.
  test('an unconfirmed finding on a fresh hermit → WAKE', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    writeSchedule(dir, { doctor: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } });

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:doctor]');
    const rows = readRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ routine_id: 'doctor', event: 'dispatched', delivery: 'monitor' });
  }));

  test('everything owed already confirmed delivered → SKIP', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    writeSchedule(dir, { doctor: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } });

    // Seed the ledger the way the gate's own first run would, then confirm
    // delivery of everything owed — this fire's gate run must then see nothing new.
    const seeded = JSON.parse((await runDoctor(dir)).stdout);
    const owedIds = seeded.escalation.new.map((f: any) => f.id);
    expect(owedIds.length).toBeGreaterThan(0); // sanity: this fixture has something owed
    const marked = await runDoctor(dir, ['--mark-notified', ...owedIds]);
    expect(JSON.parse(marked.stdout).marked).toBe(true);

    const r = await runDue(dir);
    expect(r.stdout.trim()).toBe('');
    expect(readRows(dir).map((x: any) => x.event)).toEqual(['skipped-precheck']);
  }));

  // Only the model can look a tool up, so a gate that skipped would never find a renamed one.
  test('a granted connected tool always wakes it, and one not found is owed until it is found or announced', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    const file = path.join(hermit(dir), 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...config, chat_commands: { $access: 1 }, grants: { mcp__erp__pay: ['operators'], 'mcp__crm__*': ['operators'] },
      chat_grants: { 'discord:7': { mcp__ERP__Pay: ['members'] } } }));
    const owed = (r: any) => JSON.parse(r.stdout).escalation.new.map((f: any) => f.id);
    await runDoctor(dir, ['--mark-notified', ...owed(await runDoctor(dir))]);
    const gate = async () => (await runDoctor(dir, ['--gate'])).stdout.trim();
    expect(await gate()).toBe('WAKE');

    // A healthy week: everything was found, so nothing is owed and nobody is told.
    expect(owed(await runDoctor(dir, ['--tools-missing']))).toEqual([]);
    const missing = () => runDoctor(dir, ['--tools-missing', 'mcp__ERP__pay', 'mcp__other__x']);
    expect(owed(await missing())).toEqual(['tool-grant:mcp__erp__pay']);
    await runDoctor(dir, ['--mark-notified', 'tool-grant:mcp__erp__pay']);
    // Nor is it solved because the config could not be read for a moment.
    const saved = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{ broken');
    await runDoctor(dir, ['--gate']);
    fs.writeFileSync(file, saved);
    // The next gate looks nothing up, so it must not take the finding for solved.
    expect(await gate()).toBe('WAKE');
    expect(owed(await missing())).toEqual([]);
    // Dropping one of the two spellings leaves the same tool, already announced.
    const { mcp__erp__pay: _, ...grants } = JSON.parse(saved).grants;
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), grants }));
    expect(await gate()).toBe('WAKE');
    expect(owed(await missing())).toEqual([]);
    expect(JSON.parse((await runDoctor(dir, ['--tools-missing'])).stdout).escalation.resolved).toEqual(['tool-grant:mcp__erp__pay']);
    expect(owed(await missing())).toEqual(['tool-grant:mcp__erp__pay']);
  }));

  test('--gate prints a bare verdict, never the checks JSON', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    const r = await runDoctor(dir, ['--gate']);
    expect(['SKIP', 'WAKE']).toContain(r.stdout.trim());
  }));

  test('--verdict prints failing check ids on one line and exits 1', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    const r = await runDoctor(dir, ['--verdict']);
    expect(r.stdout).toMatch(/^FAIL [^\n]+\n$/);
    expect(r.stdout.trim().slice('FAIL '.length).split(', ')).toContain('config');
    expect(r.exitCode).toBe(1);
  }));

  test('verdictLine counts only failures', () => {
    const checks = [{ id: 'runtime', status: 'ok' }, { id: 'cost', status: 'warn' }];
    expect(verdictLine(checks)).toBe('OK');
    expect(verdictLine([...checks, { id: 'config', status: 'fail' }])).toBe('FAIL config');
    expect(verdictLine([...checks, { id: 'classifier-denials', status: 'fail' }])).toBe('OK');
    expect(verdictLine([...checks, { id: 'custom:payments', status: 'fail' }])).toBe('OK');
  });

  test('verdictLine leaves out failures that predate the upgrade', () => {
    const checks = [{ id: 'state', status: 'fail' }, { id: 'config', status: 'fail' }];
    expect(verdictLine(checks, (id) => id === 'state')).toBe('FAIL config');
    expect(verdictLine([checks[0]], (id) => id === 'state')).toBe('OK');
  });

  test('--verdict --since ignores a failure the ledger saw before the upgrade', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ id: 'doctor', precheck: 'doctor' })]);
    const before = (await runDoctor(dir, ['--verdict'])).stdout.trim();
    expect(before).toContain('config');
    const r = await runDoctor(dir, ['--verdict', '--since', new Date(Date.now() + 60_000).toISOString()]);
    expect(r.stdout.trim()).toBe('OK');
    expect(r.exitCode).toBe(0);
    const after = await runDoctor(dir, ['--verdict', '--since', new Date(Date.now() - 3_600_000).toISOString()]);
    expect(after.stdout.trim()).toContain('config');
    expect(after.exitCode).toBe(1);
  }));
});

describe('precheck validation (pure)', () => {
  test('accepts every builtin and project-relative paths', () => {
    expect(validatePrecheckValue('reflect')).toBeNull();
    expect(validatePrecheckValue('doctor')).toBeNull();
    expect(validatePrecheckValue('tools/gate.sh')).toBeNull();
  });

  test('rejects absolute paths, traversal, empties and non-strings', () => {
    expect(validatePrecheckValue('/usr/bin/true')).toContain('absolute');
    expect(validatePrecheckValue('../escape.sh')).toContain('..');
    expect(validatePrecheckValue('  ')).toContain('empty');
    expect(validatePrecheckValue(42 as any)).toContain('string');
  });

  test('timeout bounds', () => {
    expect(validatePrecheckTimeout(30)).toBeNull();
    expect(validatePrecheckTimeout(300)).toBeNull();
    expect(validatePrecheckTimeout(0)).toContain('between');
    expect(validatePrecheckTimeout(301)).toContain('between');
    expect(validatePrecheckTimeout(1.5)).toContain('integer');
  });

  test('resolveGate names each builtin without touching the filesystem', () => {
    expect(resolveGate('reflect', '/nonexistent')).toEqual({ kind: 'builtin', name: 'reflect' });
    expect(resolveGate('doctor', '/nonexistent')).toEqual({ kind: 'builtin', name: 'doctor' });
  });
});

test('later builtin skips an empty ledger and wakes once for a past-due claim', withDir(async dir => {
  expect(validatePrecheckValue('later')).toBeNull();
  writeConfig(dir, [ROUTINE({ id: 'hermitd:later-check', precheck: 'later' })]);
  const primed = { 'hermitd:later-check': { last_consumed_mark: '2026-07-15T08:00:00.000Z' } };
  writeSchedule(dir, primed);
  const empty = await runDue(dir);
  expect(empty.exitCode).toBe(0);
  expect(empty.stdout.trim()).toBe('');
  expect(readRows(dir).at(-1).event).toBe('skipped-precheck');
  fs.writeFileSync(hermit(dir, 'state', 'hypotheses.jsonl'), JSON.stringify({
    id: 'test-claim', claim: 'fix holds', cmd: 'true', due: '2026-07-14T09:00:00Z',
    origin: 'hermit', session: null, created_at: '2026-07-13T09:00:00Z', state: 'pending',
  }) + '\n');
  writeSchedule(dir, primed);
  const due = await runDue(dir);
  expect(due.exitCode).toBe(0);
  expect(due.stdout.trim()).toBe('ROUTINE_DUE [hermit-routine:hermitd:later-check]');
  expect((await runDue(dir)).stdout.trim()).toBe('');
}));


test('project scripts reject a symlink outside the project', withDir((dir) => {
  const outside = fs.mkdtempSync('/tmp/hermit-script-');
  try {
    const script = path.join(outside, 'send.sh');
    fs.writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(script, path.join(dir, 'send.sh'));
    expect(resolveProjectScript('send.sh', dir)).toEqual({ kind: 'invalid', detail: 'outside-project' });
    expect(resolveGate('send.sh', dir)).toEqual({ kind: 'invalid', detail: 'outside-project' });
  } finally {
    fs.rmSync(outside, { recursive: true });
  }
}));

describe('dream builtin', () => {
  /** The Git folder and settings files the memory lookup reads. */
  function seedProject(root: string, config: string) {
    fs.mkdirSync(path.join(root, '.git'));
    for (const file of [path.join(config, 'settings.json'), path.join(root, '.claude/settings.json'), path.join(root, '.claude/settings.local.json'), hermit(root, 'claude-settings.json')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{}');
    }
  }
  test('name resolves as a builtin', () => {
    expect(validatePrecheckValue('dream')).toBeNull();
    expect(resolveGate('dream', '/tmp')).toEqual({ kind: 'builtin', name: 'dream' });
  });
  test('heartbeat skips, recent operator waits, idle evidence wakes', withDir(async (root) => {
    const { dreamGate } = await import('../scripts/dream');
    const dir = hermit(root), config = path.join(root, 'cc');
    seedProject(root, config);
    const previous = process.env.CLAUDE_CONFIG_DIR;
    const previousName = process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    process.env.CLAUDE_CONFIG_DIR = config; delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
    try {
      const transcripts = transcriptDirFor(root); fs.mkdirSync(transcripts, { recursive: true });
      const now = Date.now();
      const input = (text: string) => fs.writeFileSync(path.join(transcripts, 'one.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(now - 1000).toISOString(), message: { content: text } }) + '\n');
      input('HEARTBEAT_EVALUATE'); expect(dreamGate(dir, now)).toBe('SKIP');
      input('durable fact');
      fs.writeFileSync(path.join(dir, 'state/last-operator-action.json'), JSON.stringify({ at: new Date(now - 3_600_000).toISOString() }));
      expect(dreamGate(dir, now)).toBe('WAIT');
      fs.writeFileSync(path.join(dir, 'state/last-operator-action.json'), JSON.stringify({ at: new Date(now - 3 * 3_600_000).toISOString() }));
      expect(dreamGate(dir, now)).toBe('WAKE');
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
      if (previousName === undefined) delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME; else process.env.CLAUDE_CODE_PROJECT_DIR_NAME = previousName;
    }
  }));

  /** A dream routine due at 01:00 with one transcript line; `active` sets how long ago someone wrote. */
  function dreamRoutine(root: string, text = 'durable fact', schedule = '0 1 * * *') {
    const config = path.join(root, 'cc'), transcripts = transcriptDirFor(root, config);
    seedProject(root, config);
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, 'one.jsonl'), JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - 1000).toISOString(), message: { content: text } }) + '\n');
    writeConfig(root, [ROUTINE({ schedule, precheck: 'dream' })]);
    writeSchedule(root, { gated: { last_consumed_mark: '2026-07-15T00:59:00.000Z' } });
    const env = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PROJECT_DIR_NAME: '' };
    return {
      env,
      active: (hoursAgo: number) => fs.writeFileSync(hermit(root, 'state', 'last-operator-action.json'),
        JSON.stringify({ at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString() })),
      due: async (now: string) => (await runDue(root, `${now}:00Z`, env)).stdout.trim(),
      /** As if every poll up to `at` had seen the routine waiting. */
      waitedUntil: (at: string) => writeSchedule(root, { gated: { ...readSchedule(root).gated, held_at: `${at}:00.000Z` } }),
    };
  }
  const WOKEN = 'ROUTINE_DUE [hermit-routine:gated]';

  test('late messages delay the run until the agent is quiet, then it runs once', withDir(async (root) => {
    const f = dreamRoutine(root);
    f.active(1);
    for (const at of ['01:00', '01:45', '02:30']) expect(await f.due(`2026-07-15T${at}`)).toBe('');
    expect(readRows(root)).toEqual([]);
    expect(readSchedule(root).gated).toEqual({ last_consumed_mark: '2026-07-15T00:59:00.000Z', held_at: '2026-07-15T02:30:00.000Z' });
    f.active(3);
    expect(await f.due('2026-07-15T03:00')).toBe(WOKEN);
    expect(await f.due('2026-07-15T03:01')).toBe('');
    expect(readRows(root).map(r => r.event)).toEqual(['dispatched']);
  }));

  for (const schedule of ['0 1 * * *', '0 1 * * 3', '0 1,7,13,19 * * *']) {
    test(`an agent that is never quiet runs it after 23 hours (${schedule})`, withDir(async (root) => {
      const f = dreamRoutine(root, undefined, schedule);
      f.active(0);
      expect(await f.due('2026-07-15T01:00')).toBe('');
      f.waitedUntil('2026-07-15T23:58');
      expect(await f.due('2026-07-15T23:59')).toBe('');
      expect(await f.due('2026-07-16T00:00')).toBe(WOKEN);
      expect(readRows(root).map(r => r.event)).toEqual(['dispatched']);
    }));
  }

  test('a cursor left behind by downtime does not use up the wait', withDir(async (root) => {
    const f = dreamRoutine(root);
    writeSchedule(root, { gated: { last_consumed_mark: '2026-07-14T01:10:00.000Z' } });
    f.active(0);
    expect(await f.due('2026-07-15T01:05')).toBe('');
    expect(await f.due('2026-07-15T01:06')).toBe('');
    expect(readRows(root)).toEqual([]);
  }));

  test('downtime past the lateness limit while waiting ends the night as skipped-late', withDir(async (root) => {
    const f = dreamRoutine(root);
    f.active(1);
    expect(await f.due('2026-07-15T01:00')).toBe('');
    f.active(3);
    expect(await f.due('2026-07-15T02:30')).toBe('');
    expect(readRows(root).map(r => r.event)).toEqual(['skipped-late']);
  }));

  test('a wait that ends with nothing to tidy skips', withDir(async (root) => {
    const f = dreamRoutine(root, 'HEARTBEAT_EVALUATE');
    f.active(1);
    expect(await f.due('2026-07-15T01:00')).toBe('');
    expect(readRows(root)).toEqual([]);
    f.active(3);
    expect(await f.due('2026-07-15T01:30')).toBe('');
    expect(readRows(root).map(r => r.event)).toEqual(['skipped-precheck']);
  }));

  test('fallback mode skips instead of waiting', withDir(async (root) => {
    const f = dreamRoutine(root);
    f.active(1);
    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: root, env: f.env });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skip', reason: 'gate_skip' });
    expect(readRows(root).map(row => row.event)).toEqual(['skipped-precheck']);
  }));

  test('an operator script cannot wait', withDir(async (dir) => {
    writeConfig(dir, [ROUTINE({ precheck: writeGate(dir, 'wait.sh', '#!/usr/bin/env bash\necho WAIT\n') })]);
    writeSchedule(dir, PRIMED);
    expect((await runDue(dir)).stdout.trim()).toBe(WOKEN);
    expect(readRows(dir).find(r => r.event === 'precheck-error').detail).toBe('bad-verdict');
  }));
});
