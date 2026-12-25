// Every duration setting has one format and one reader (lib/time.ts parseDuration): a value
// the validator accepts is followed as written, and one it refuses reads as the default.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { maybeContextCompact, standaloneClearEligibility, tick } from '../scripts/hermitd-watchdog';
import { validate } from '../scripts/validate-config';
import { TABLE, settleConfig, type Spec } from '../scripts/lib/config-read';
import { applyEdit } from '../scripts/settings-edit';
import { heartbeatInterval } from '../scripts/lib/heartbeat/monitor-cmd';
import { costLogPath } from '../scripts/lib/cc-compat';
import { parseDuration } from '../scripts/lib/time';
import { watchdogWorld } from './helpers/watchdog-world';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const READABLE: Array<[string, number]> = [
  ['30m', 30 * MINUTE], ['90s', 90_000], ['1.5h', 1.5 * HOUR], ['1.1h', 66 * MINUTE], ['7d', 7 * DAY],
  ['1 h', HOUR], ['2H', 2 * HOUR], ['0s', 0],
];
const UNREADABLE: unknown[] = ['soon', '900', '-5m', '1h30m', '1,5h', 900];

function durationPaths(rows: Record<string, Spec>, prefix = ''): string[] {
  return Object.entries(rows).flatMap(([key, spec]) => {
    if (spec.kind === 'shape') return durationPaths(spec.sub, `${prefix}${key}.`);
    return spec.kind === 'string' && spec.pattern === 'duration' ? [prefix + key] : [];
  });
}

function configAt(dotted: string, value: unknown): any {
  return dotted.split('.').reduceRight<unknown>((nested, key) => ({ [key]: nested }), value);
}

const refused = (dotted: string, value: unknown) =>
  validate(configAt(dotted, value)).errors.filter(error => error.startsWith(`${dotted}:`)).length > 0;

test('the settings table names every duration setting', () => {
  expect(durationPaths(TABLE).sort()).toEqual([
    'channel_recovery.max_age', 'context_hygiene.clear.max_age', 'context_hygiene.clear.quiet',
    'context_hygiene.compact.min_interval', 'context_hygiene.keep_alive.idle_budget',
    'heartbeat.clean_recheck_cooldown', 'heartbeat.every', 'heartbeat.stale_threshold',
    'heartbeat.waiting_timeout', 'watchdog.operator_grace', 'watchdog.wedge_floor',
  ]);
});

test('the reader takes each form at its length and falls back on the rest', () => {
  for (const [value, ms] of READABLE) expect([value, parseDuration(value, -1)]).toEqual([value, ms]);
  for (const value of UNREADABLE) expect([value, parseDuration(value, -1)]).toEqual([value, -1]);
});

for (const dotted of durationPaths(TABLE)) {
  test(`the validator accepts for ${dotted} exactly what the reader reads`, () => {
    for (const [value] of READABLE) expect([value, refused(dotted, value)]).toEqual([value, false]);
    for (const value of UNREADABLE) expect([value, refused(dotted, value)]).toEqual([value, true]);
  });
}

test('min_interval refuses null', () => {
  expect(refused('context_hygiene.compact.min_interval', null)).toBe(true);
});

/** Runs one watchdog tick and says whether it nudged. Ages are in ms; no operator age means no stamp. */
async function nudges(config: object, heartbeatAge: number, operatorAge?: number): Promise<boolean> {
  const f = watchdogWorld();
  try {
    f.put('config.json', { context_hygiene: { clear: { enabled: false }, compact: { enabled: false } }, backup: { enabled: false }, ...config });
    const heartbeat = path.join(f.world.paths.stateDir, '.heartbeat');
    fs.writeFileSync(heartbeat, '');
    const at = new Date(f.now - heartbeatAge);
    fs.utimesSync(heartbeat, at, at);
    if (operatorAge !== undefined) f.put('state/last-operator-action.json', { at: new Date(f.now - operatorAge).toISOString() });
    await tick(f.world);
    return f.keys.includes('nudge');
  } finally { f.cleanup(); }
}
const alwaysOn = { start: '00:00', end: '24:00' };

describe('each reader follows the setting, and its default when it cannot read it', () => {
  test('watchdog.operator_grace', async () => {
    const run = (operator_grace: unknown, operatorAge: number) => nudges(
      { watchdog: { enabled: true, operator_grace }, heartbeat: { active_hours: alwaysOn } }, 5 * HOUR, operatorAge);
    expect(await run('2H', HOUR)).toBe(false);
    expect(await run('2H', 3 * HOUR)).toBe(true);
    for (const value of ['soon', '900', undefined]) {
      expect(await run(value, 10 * MINUTE)).toBe(false);
      expect(await run(value, 20 * MINUTE)).toBe(true);
    }
    expect(await run('0s', MINUTE)).toBe(true);
  });

  test('watchdog.wedge_floor', async () => {
    const run = (wedge_floor: unknown, age: number) => nudges(
      { watchdog: { enabled: true, wedge_floor }, heartbeat: { active_hours: alwaysOn } }, age);
    expect(await run('6H', 5 * HOUR)).toBe(false);
    expect(await run('6H', 7 * HOUR)).toBe(true);
    for (const value of ['soon', '900', undefined]) {
      expect(await run(value, 3 * HOUR)).toBe(false);
      expect(await run(value, 5 * HOUR)).toBe(true);
    }
  });

  test('heartbeat.every, in the watchdog and in the poller', async () => {
    const run = (every: unknown, age: number) => nudges(
      { watchdog: { enabled: true, wedge_floor: '0s' }, heartbeat: { every, active_hours: alwaysOn } }, age);
    expect(await run('2 H', 3 * HOUR)).toBe(false);
    expect(await run('2 H', 5 * HOUR)).toBe(true);
    expect(heartbeatInterval({ heartbeat: { every: '1.5h' } })).toBe(5400);
    for (const value of ['soon', '900', undefined]) {
      expect(await run(value, 50 * MINUTE)).toBe(false);
      expect(await run(value, 70 * MINUTE)).toBe(true);
      expect(heartbeatInterval({ heartbeat: { every: value } })).toBe(1800);
    }
  });

  test('context_hygiene.compact.min_interval', () => {
    const run = (min_interval: unknown, sinceLast: number) => {
      const f = watchdogWorld();
      try {
        const iso = (age: number) => new Date(f.now - age).toISOString();
        f.put('state/watchdog-state.json', { last_compacted_at: iso(sinceLast) });
        fs.writeFileSync(f.world.paths.costLog, JSON.stringify({
          cc_session_id: 'resident', timestamp: iso(MINUTE), observed_at: iso(MINUTE), last_call_prompt_tokens: 300_000, max_prompt_tokens: 300_000,
        }) + '\n');
        return maybeContextCompact(settleConfig({ context_hygiene: { compact: { min_interval } } }), f.world);
      } finally { f.cleanup(); }
    };
    expect(run('2H', HOUR)).toBe('skip:interval-cooldown');
    expect(run('2H', 3 * HOUR)).toBe('fired');
    for (const value of ['soon', '900', null, undefined]) {
      expect(run(value, 3 * HOUR)).toBe('skip:interval-cooldown');
      expect(run(value, 5 * HOUR)).toBe('fired');
    }
  });

  test('a null that stops compaction or the keep-alive stops it after explicit-nulls too', async () => {
    const outcome = async (context_hygiene: any, kind: 'compact' | 'keep_alive') => {
      const f = watchdogWorld();
      try {
        const at = new Date(f.now - (kind === 'compact' ? MINUTE : 9 * HOUR)).toISOString();
        const log = costLogPath(f.world.paths.hermitRoot);
        f.world.paths.costLog = log;
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.writeFileSync(log, JSON.stringify({
          cc_session_id: 'resident', timestamp: at, observed_at: at, cache_ttl: '1h', last_call_prompt_tokens: 300_000, max_prompt_tokens: 300_000,
        }) + '\n');
        const config = { context_hygiene: { clear: { enabled: false }, ...context_hygiene }, backup: { enabled: false } };
        if (kind === 'compact') return maybeContextCompact(settleConfig(config), f.world);
        f.put('config.json', config);
        await tick(f.world);
        return f.world.files.readJson(path.join(f.world.paths.stateDir, 'watchdog-state.json'))?.last_hygiene_eval?.keep_alive?.outcome ?? null;
      } finally { f.cleanup(); }
    };
    const compactOff = { compact: { enabled: false } };
    expect(await outcome({}, 'compact')).toBe('fired');
    expect(await outcome(compactOff, 'keep_alive')).toBe('skip:idle-budget');
    for (const [saved, kind] of [
      [{ compact: { enabled: null } }, 'compact'], [{ compact: { min_context_tokens: null } }, 'compact'],
      [{ ...compactOff, keep_alive: { enabled: null } }, 'keep_alive'],
    ] as const) {
      const before = await outcome(saved, kind);
      const config: any = { context_hygiene: structuredClone(saved) };
      applyEdit(config, 'migrate', ['explicit-nulls'], '/nonexistent/.hermit');
      expect(JSON.stringify(config)).not.toContain('null');
      expect([before, await outcome(config.context_hygiene, kind)]).toEqual([
        kind === 'compact' ? null : 'skip:disabled', kind === 'compact' ? null : 'skip:disabled']);
    }
  });

  test('context_hygiene.clear.max_age and clear.quiet', () => {
    const reason = (clear: object, resetAge: number, operatorAge: number) => {
      const f = watchdogWorld();
      try {
        const iso = (age: number) => new Date(f.now - age).toISOString();
        const log = costLogPath(f.world.paths.hermitRoot);
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.writeFileSync(log, JSON.stringify({ cc_session_id: 'resident', max_prompt_tokens: 100_000 }) + '\n');
        const runtime = { runtime_mode: 'tmux', tmux_session: 'resident', cc_session_id: 'resident', last_context_reset_at: iso(resetAge) };
        f.put('state/runtime.json', runtime);
        f.put('state/last-operator-action.json', { at: iso(operatorAge) });
        return standaloneClearEligibility(settleConfig({ context_hygiene: { clear } }), runtime, 0, f.world).reason;
      } finally { f.cleanup(); }
    };
    expect(reason({ max_age: '7d' }, 30 * HOUR, 10 * MINUTE)).toBeNull();
    expect(reason({ max_age: '7d' }, 8 * DAY, 10 * MINUTE)).toBe('max-age');
    // A long max_age does not hold off the quiet rule.
    expect(reason({ max_age: '7d' }, 30 * HOUR, 2 * HOUR)).toBe('quiet');
    expect(reason({ quiet: '1d' }, 5 * HOUR, 2 * HOUR)).toBeNull();
    for (const value of ['soon', '900', undefined]) {
      expect(reason({ max_age: value }, 23 * HOUR, 10 * MINUTE)).toBeNull();
      expect(reason({ max_age: value }, 25 * HOUR, 10 * MINUTE)).toBe('max-age');
      expect(reason({ quiet: value }, 5 * HOUR, 50 * MINUTE)).toBeNull();
      expect(reason({ quiet: value }, 5 * HOUR, 70 * MINUTE)).toBe('quiet');
    }
  });

  test('context_hygiene.keep_alive.idle_budget', async () => {
    const outcome = async (idle_budget: unknown, idle: number) => {
      const f = watchdogWorld();
      try {
        f.put('config.json', { context_hygiene: { clear: { enabled: false }, compact: { enabled: false }, keep_alive: { idle_budget } }, backup: { enabled: false } });
        const log = costLogPath(f.world.paths.hermitRoot);
        f.world.paths.costLog = log;
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.writeFileSync(log, JSON.stringify({
          cc_session_id: 'resident', observed_at: new Date(f.now - idle).toISOString(), cache_ttl: '1h', last_call_prompt_tokens: 120_000,
        }) + '\n');
        await tick(f.world);
        return f.world.files.readJson(path.join(f.world.paths.stateDir, 'watchdog-state.json'))?.last_hygiene_eval?.keep_alive?.outcome;
      } finally { f.cleanup(); }
    };
    expect(await outcome('2H', 3 * HOUR)).toBe('skip:idle-budget');
    expect(await outcome('1d', 9 * HOUR)).toBe('skip:outside-window');
    for (const value of ['soon', '900', undefined]) {
      expect(await outcome(value, 7 * HOUR)).toBe('skip:outside-window');
      expect(await outcome(value, 9 * HOUR)).toBe('skip:idle-budget');
    }
  });
});
