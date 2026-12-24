import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { crashRestart, doRestart, tick } from '../scripts/hermitd-watchdog';
import { buildResidentPrompt } from '../scripts/lib/resident-prompt';
import { transcriptDirFor } from '../scripts/lib/cc-compat';
import { watchdogWorld } from './helpers/watchdog-world';
import { readJson } from './helpers/workdir';

// The restart action in process: the fake world's restart effects record each step
// and whether the lifecycle lock was held at that moment. The spawned-watchdog suite
// keeps one end-to-end restart and the staged-credential file contract.

type Fixture = ReturnType<typeof watchdogWorld>;

const RESIDENT = 'cc-resident-001';

/** Route the cascade's restart through the real restart action. */
function realRestart(f: Fixture): void {
  f.world.actions.restart = (...args) => doRestart(f.world, ...args);
}

const stateFile = (f: Fixture, name: string) => path.join(f.world.paths.stateDir, name);
const readState = (f: Fixture, name: string) => readJson(stateFile(f, name));
const events = (f: Fixture) => { try { return fs.readFileSync(stateFile(f, 'watchdog-events.jsonl'), 'utf8'); } catch { return ''; } };

async function inFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const f = watchdogWorld();
  try { await fn(f); } finally { f.cleanup(); }
}

test('a dead session restarts in order and commits the credential while the lock is held', () => inFixture(async (f) => {
  realRestart(f);
  f.signals.alive = false;
  await tick(f.world);

  expect(f.steps).toEqual([
    'runtime (locked)', 'capture (locked)', 'kill (locked)', 'verify (locked)', 'commit (locked)', 'start', 'notify',
  ]);
  const runtime = readState(f, 'runtime.json');
  expect(runtime.last_error).toBe('unclean_shutdown');
  expect(runtime.watchdog_restart_reason).toBe('dead-process');
  expect(runtime.planned_restart_at).toBeUndefined();
  expect(events(f)).toContain('dead-process, tree-verified');
  expect(fs.existsSync(stateFile(f, '.lifecycle.lock'))).toBe(false);
}));

test('a survivor after the kill aborts: no credential commit, no start, lock released before the notice', () => inFixture(async (f) => {
  f.effects.survivors = [4242, 4243];
  const runtime = readState(f, 'runtime.json');
  await doRestart(f.world, 'resident', 'upgrade', runtime, 'UTC');

  expect(f.steps).toEqual([
    'runtime (locked)', 'capture (locked)', 'kill (locked)', 'verify (locked)', 'runtime (locked)', 'notify',
  ]);
  expect(f.effects.startArgs).toEqual([]);
  expect(events(f)).toContain('survivors: 4242 4243');
  // The old process lives on, so a later death is not this planned restart.
  expect(readState(f, 'runtime.json').planned_restart_at).toBeUndefined();
  expect(f.notices).toEqual([expect.stringContaining('pgrep -af')]);
  // Same episode as the next tick's orphan verdict: that tick sends no second notice.
  expect(readState(f, 'watchdog-state.json').orphan_notified).toBe(true);
}));

test('a held lifecycle lock backs off before touching anything', () => inFixture(async (f) => {
  // A live, same-user holder other than this process (which would re-take its own lock).
  const holder = Bun.spawn(['sleep', '30']);
  try {
    fs.writeFileSync(stateFile(f, '.lifecycle.lock'), String(holder.pid));
    await doRestart(f.world, 'resident', 'dead-process', readState(f, 'runtime.json'), 'UTC');
    expect(f.steps).toEqual([]);
    expect(events(f)).toBe('');
    expect(readState(f, 'runtime.json').last_error).toBeUndefined();
    expect(fs.readFileSync(stateFile(f, '.lifecycle.lock'), 'utf8')).toBe(String(holder.pid));
  } finally {
    holder.kill();
  }
}));

test('an agent that moved to a terminal after the tick read its record is left alone', () => inFixture(async (f) => {
  const seen = { ...readState(f, 'runtime.json'), runtime_mode: 'tmux' };
  const now = { ...seen, runtime_mode: 'interactive', tmux_session: null };
  f.put('state/runtime.json', now);
  await doRestart(f.world, 'resident', 'dead-process', seen, 'UTC');
  expect(f.steps).toEqual([]);
  expect(readState(f, 'runtime.json')).toEqual(now);
  expect(fs.existsSync(stateFile(f, '.lifecycle.lock'))).toBe(false);
}));

test('a missing start binary still records the restart but announces nothing', () => inFixture(async (f) => {
  f.effects.startPresent = false;
  await doRestart(f.world, 'resident', 'dead-process', readState(f, 'runtime.json'), 'UTC');
  expect(f.steps.at(-1)).toBe('start');
  expect(f.notices).toEqual([]);
  expect(events(f)).toContain('dead-process, tree-verified');
}));

test('a start that keeps failing is announced once, said to have failed once, and announced again after a launch', () => inFixture(async (f) => {
  const launchedAt = (at: string | undefined) => fs.writeFileSync(stateFile(f, 'runtime.json'), JSON.stringify({ ...readState(f, 'runtime.json'), launched_at: at }));
  const restart = (requested = false) => doRestart(f.world, 'resident', requested ? 'manual' : 'dead-process', readState(f, 'runtime.json'), 'UTC', requested);
  const drain = () => f.notices.splice(0);
  for (const [i, first] of [undefined, '2026-12-24T03:00:00.000Z'].entries()) {
    launchedAt(first);
    if (i === 0) await restart();
    else await restart(true); // a requested restart that took a healthy agent down counts as the announcement
    expect(drain()).toEqual([expect.stringContaining('Attempting to restart')]);
    f.signals.sendFails = true;
    await restart();
    f.signals.sendFails = false;
    expect(drain()).toEqual([]);
    await restart(); // the notice that could not be sent is tried again
    expect(drain()).toEqual([expect.stringContaining('could not be started')]);
    await restart();
    await restart();
    expect(drain()).toEqual([]);
    // Every attempt still runs and is recorded.
    expect(f.effects.startArgs).toHaveLength(5 * (i + 1));
    // Somebody asking again always gets an answer.
    await restart(true);
    expect(drain()).toEqual([expect.stringContaining('a restart was requested')]);
    f.effects.startArgs.pop();
  }
  launchedAt('2026-12-24T04:00:00.000Z');
  await restart();
  expect(drain()).toEqual([expect.stringContaining('Attempting to restart')]);
}));

test('a launch that dies before its session begins is a failed start, not a recovery', () => inFixture(async (f) => {
  const crash = async (minute: number, session_pid: number | null) => {
    fs.writeFileSync(stateFile(f, 'runtime.json'), JSON.stringify({ ...readState(f, 'runtime.json'), launched_at: `2026-12-24T03:0${minute}:00.000Z`, session_pid }));
    await doRestart(f.world, 'resident', 'dead-process', readState(f, 'runtime.json'), 'UTC');
    return f.notices.splice(0);
  };
  const attempting = [expect.stringContaining('Attempting to restart')];
  expect(await crash(0, 4242)).toEqual(attempting);
  expect(await crash(1, null)).toEqual([expect.stringContaining('could not be started')]);
  expect(await crash(2, null)).toEqual([]);
  expect(await crash(3, null)).toEqual([]);
  expect(f.effects.startArgs).toHaveLength(4);
  // A session began, so its crash is a new episode.
  expect(await crash(4, 4243)).toEqual(attempting);
}));

// Watchdog-detected restarts (a dead session on a tick) and planned ones (requested,
// upgrade, rules) both resume. Detected ones obey the hourly loop guard; planned ones
// neither read nor set it and are capped on their own.
type Planned = { reason: string; requested: boolean };
const REQUESTED: Planned = { reason: 'manual', requested: true };
const scenarios: Record<string, { expected: string; planned?: Planned }> = {
  'default': { expected: 'resume' },
  'no-session-id': { expected: 'fresh: no-session-id' },
  'no-user-turn': { expected: 'fresh: no-user-turn' },
  'prompt-changed': { expected: 'fresh: prompt-changed' },
  'recent-restart': { expected: 'fresh: recent-restart' },
  'compact-off-large-context': { expected: 'resume' },
  'after-planned': { expected: 'resume' },
  'requested': { expected: 'resume', planned: REQUESTED },
  'requested-after-recent-restart': { expected: 'resume', planned: REQUESTED },
  'rules-after-recent-restart': { expected: 'resume', planned: { reason: 'rules', requested: false } },
  'upgrade-after-recent-restart': { expected: 'resume', planned: { reason: 'upgrade', requested: false } },
  'planned-loop': { expected: 'fresh: planned-loop', planned: REQUESTED },
  'account-changed': { expected: 'fresh: account-changed', planned: REQUESTED },
  'account-changed-detected': { expected: 'fresh: account-changed' },
};

for (const [scenario, { expected, planned }] of Object.entries(scenarios)) {
  test(`restart resume: ${scenario}`, () => inFixture(async (f) => {
    realRestart(f);
    const configDir = path.join(f.dir, 'claude-config');
    const transcripts = transcriptDirFor(f.dir, configDir);
    fs.mkdirSync(transcripts, { recursive: true });
    fs.writeFileSync(path.join(transcripts, `${RESIDENT}.jsonl`), scenario === 'no-user-turn' ? '\n' : '{"type":"user"}\n');
    fs.writeFileSync(stateFile(f, 'resident-system-prompt.md'), scenario === 'prompt-changed' ? 'old prompt' : buildResidentPrompt(f.dir));
    if (scenario === 'compact-off-large-context') {
      f.put('config.json', { ...readJson(path.join(f.world.paths.hermitRoot, 'config.json')), context_hygiene: { compact: { min_context_tokens: 100000, enabled: false } } });
      fs.writeFileSync(f.world.paths.costLog, JSON.stringify({ session_id: 'S-001', cc_session_id: RESIDENT, input_tokens: 400000, cache_write_tokens: 0, cache_read_tokens: 0 }) + '\n');
    }
    const runtime = { ...readState(f, 'runtime.json'), config_dir: configDir, cc_session_id: scenario === 'no-session-id' ? null : RESIDENT };
    f.put('state/runtime.json', runtime);
    const priorRestart = new Date(f.now - 5 * 60_000).toISOString();
    const stalePlanned = new Date(f.now - 2 * 3600_000).toISOString();
    const priorPlanned = scenario === 'planned-loop' ? [stalePlanned, ...Array(5).fill(priorRestart)]
      : scenario === 'after-planned' ? [priorRestart] : [];
    const recentDetected = scenario === 'recent-restart' || scenario.endsWith('-after-recent-restart');
    f.put('state/watchdog-state.json', {
      consecutive_stale: 2, last_pane_hash: 'abc',
      ...(recentDetected ? { last_restart_at: priorRestart } : {}),
      ...(priorPlanned.length ? { planned_restarts: priorPlanned } : {}),
    });

    f.effects.accountChanged = scenario.startsWith('account-changed');
    if (planned) {
      await doRestart(f.world, 'resident', planned.reason, runtime, 'UTC', planned.requested);
    } else {
      f.signals.alive = false;
      await tick(f.world);
    }

    const resumes = expected === 'resume';
    expect(f.effects.startArgs).toEqual([[...(resumes ? ['--resume', RESIDENT] : []), '--from-watchdog']]);
    expect(events(f)).toContain(resumes ? `resume ${RESIDENT}` : expected);
    // Every restart stamps its own guard without clobbering what the caller wrote.
    const ws = readState(f, 'watchdog-state.json');
    if (planned) {
      expect(ws.last_restart_at).toBe(recentDetected ? priorRestart : undefined);
      // Stamps older than the hour drop out of the cap window.
      expect(ws.planned_restarts).toHaveLength(scenario === 'planned-loop' ? 6 : 1);
      expect(ws.planned_restarts).not.toContain(stalePlanned);
    } else {
      expect(Date.parse(ws.last_restart_at)).toBeGreaterThan(Date.parse(priorRestart));
    }
    expect(ws.consecutive_stale).toBe(2);
    expect(ws.last_pane_hash).toBe('abc');
  }));
}

// The Docker entrypoint calls crash-restart once tmux is gone past its grace. Liveness
// is still fresh then, which a tick reads as a possible orphan.
function crashedResident(f: Fixture): void {
  f.put('state/runtime.json', { ...readState(f, 'runtime.json'), session_pid: 4242 });
  f.signals.alive = false;
  f.signals.age = 30;
}

test('crash-restart: fresh liveness with the resident claude gone restarts as a detected crash', () => inFixture(async (f) => {
  crashedResident(f);
  f.effects.alivePids = [5151]; // a helper session in the same folder does not count
  await crashRestart(f.world);
  expect(f.restarts).toEqual(['dead-process']);
  expect(f.notices).toEqual([]);
}));

test('crash-restart: the resident claude still alive keeps the orphan verdict', () => inFixture(async (f) => {
  crashedResident(f);
  f.effects.alivePids = [4242];
  await crashRestart(f.world);
  expect(f.restarts).toEqual([]);
  expect(f.notices).toEqual([expect.stringContaining('pgrep -af')]);
  expect(events(f)).toContain('liveness-fresh-no-tmux');
}));

test('crash-restart: a live session or a disabled watchdog does nothing', () => inFixture(async (f) => {
  await crashRestart(f.world);
  f.put('config.json', { watchdog: { enabled: false } });
  f.signals.alive = false;
  await crashRestart(f.world);
  expect(f.restarts).toEqual([]);
  expect(f.notices).toEqual([]);
}));
