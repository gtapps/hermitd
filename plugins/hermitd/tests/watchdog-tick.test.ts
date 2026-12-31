import { expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logMessage, rows } from '../scripts/lib/channel-log';
import { version } from '../.claude-plugin/plugin.json';
import { tick } from '../scripts/hermitd-watchdog';
import { watchdogWorld } from './helpers/watchdog-world';
import { costLogPath, transcriptDirFor } from '../scripts/lib/cc-compat';
import type { LegStatus, QueueOutcome } from '../scripts/lib/harness-mod';

test('weekly chat cleanup waits for upgrade and a week, independent of backup and recovery', async () => {
  const f = watchdogWorld();
  try {
    const state = () => f.world.files.readJson(path.join(f.world.paths.stateDir, 'watchdog-state.json'));
    const config = (hermitd: string) => f.put('config.json', { _hermit_versions: { hermitd }, backup: { enabled: false }, watchdog: { enabled: false } });
    const root = f.world.paths.hermitRoot;
    expect(logMessage(root, { source: 'test', chat_id: 'a', direction: 'in', text: 'expired', ts: '2000-01-01T00:00:00.000Z' }).ok).toBe(true);
    expect(logMessage(root, { source: 'test', chat_id: 'a', direction: 'in', text: 'recent' }).ok).toBe(true);
    config('0.0.1');
    await tick(f.world);
    expect(state().last_chat_prune_at).toBeUndefined();
    config(version);
    await tick(f.world);
    expect(state().last_chat_prune_at).toBe(f.now);
    const due = f.now + 7 * 86400000;
    f.world.clock.nowMs = () => due - 1;
    await tick(f.world);
    expect(state().last_chat_prune_at).toBe(f.now);
    expect(rows(root).rows).toHaveLength(2);
    f.world.clock.nowMs = () => due;
    await tick(f.world);
    expect(state().last_chat_prune_at).toBe(due);
    const deadline = Date.now() + 10000;
    while (rows(root).rows.length === 2 && Date.now() < deadline) await Bun.sleep(20);
    expect(rows(root).rows.map(row => row.text)).toEqual(['recent']);
  } finally { f.cleanup(); }
});

/** The session is gone from tmux and a monitor wrote its file seconds ago. */
function withoutTmux(f: ReturnType<typeof watchdogWorld>, runtime: Record<string, unknown> = {}) {
  f.put('state/runtime.json', { runtime_mode: 'tmux', tmux_session: 'resident', cc_session_id: 'resident', env_auth: false, session_pid: 4242, ...runtime });
  f.signals.alive = false;
  f.signals.age = 10;
}

test('orphan across two ticks sends one notice and never restarts', async () => {
  const f = watchdogWorld();
  try {
    withoutTmux(f);
    f.effects.alivePids = [4242];
    await tick(f.world);
    await tick(f.world);
    expect(f.notices).toHaveLength(1);
    expect(f.restarts).toEqual([]);
  } finally { f.cleanup(); }
});

test('a live session in between lets the next orphan notify again', async () => {
  const f = watchdogWorld();
  try {
    withoutTmux(f);
    f.effects.alivePids = [4242];
    await tick(f.world);
    f.signals.alive = true;
    await tick(f.world);
    f.signals.alive = false;
    await tick(f.world);
    expect(f.notices).toHaveLength(2);
    for (const notice of f.notices) expect(notice).toContain('pgrep -af');
    expect(f.restarts).toEqual([]);
  } finally { f.cleanup(); }
});

test('a killed agent restarts at the next tick while its leftover monitors still write', async () => {
  const f = watchdogWorld();
  try {
    withoutTmux(f);
    f.effects.alivePids = [5151]; // a helper session in the same folder does not count
    await tick(f.world);
    expect(f.restarts).toEqual(['dead-process']);
    expect(f.notices).toEqual([]);
  } finally { f.cleanup(); }
});

for (const [name, runtime] of [
  ['a record without a pid', { session_pid: undefined }],
  ['a container agent seen from its host', { runtime_mode: 'docker' }],
] as const) {
  test(`${name} stays an orphan and never restarts`, async () => {
    const f = watchdogWorld();
    try {
      withoutTmux(f, runtime);
      await tick(f.world);
      expect(f.restarts).toEqual([]);
      expect(f.notices).toEqual([expect.stringContaining('pgrep -af')]);
    } finally { f.cleanup(); }
  });
}

test('dead session requests one restart', async () => {
  const f = watchdogWorld();
  try {
    f.signals.alive = false;
    await tick(f.world);
    expect(f.restarts).toEqual(['dead-process']);
  } finally { f.cleanup(); }
});

function staleHeartbeat(f: ReturnType<typeof watchdogWorld>) {
  const heartbeat = path.join(f.world.paths.stateDir, '.heartbeat');
  fs.writeFileSync(heartbeat, '');
  const old = new Date(f.now - 24 * 3600000);
  fs.utimesSync(heartbeat, old, old);
  f.put('state/heartbeat-monitor.runtime.json', { started_at: old.toISOString() });
  f.put('state/watchdog-state.json', {
    last_pane_hash: crypto.createHash('sha256').update(f.signals.pane).digest('hex'),
  });
}

test('heartbeat escalation stops the tick after the restart', async () => {
  const f = watchdogWorld();
  try {
    staleHeartbeat(f);
    await tick(f.world);
    expect(f.restarts).toEqual(['pane-frozen']);
    expect(f.signals.checks).toEqual([true]);
    expect(f.keys).toEqual([]);
  } finally { f.cleanup(); }
});

function authStamp(f: ReturnType<typeof watchdogWorld>, message: string, sessionId = 'resident') {
  f.put('state/stop-failure.json', {
    error: 'authentication_failed', session_id: sessionId, at: new Date(f.now).toISOString(), last_assistant_message: message,
  });
}

test('env-auth failure stops before heartbeat escalation', async () => {
  const f = watchdogWorld();
  try {
    f.put('state/runtime.json', { runtime_mode: 'tmux', tmux_session: 'resident', cc_session_id: 'resident', env_auth: true });
    authStamp(f, 'Invalid API key · Fix external API key');
    staleHeartbeat(f);
    await tick(f.world);
    expect(f.notices).toHaveLength(1);
    expect(f.restarts).toEqual([]);
    expect(f.keys).toEqual([]);
  } finally { f.cleanup(); }
});

for (const [waitingFor, notice] of [
  ['permission prompt', 'waiting for permission to continue'],
  ['input needed', 'technical intervention'],
  ['dialog open', 'technical intervention'],
]) {
  test(`registry waiting (${waitingFor}) suppresses heartbeat and monitor requests and sends its notice`, async () => {
    const f = watchdogWorld();
    try {
      // The pane itself is never read for this: an ordinary pane, a waiting session.
      f.world.registry.resident = () => ({
        pid: 1, kind: 'interactive', status: 'waiting', waitingFor, statusUpdatedAt: f.now - 60_000,
        cwd: '/', name: 'hermit', messagingSocketPath: '', procStart: '', pidDomain: '',
      });
      staleHeartbeat(f);
      f.put('state/heartbeat-monitor.runtime.json', { started_at: new Date(f.now - 24 * 3600000).toISOString() });
      await tick(f.world);
      expect(f.notices).toHaveLength(1);
      expect(f.notices[0]).toContain(notice);
      expect(f.notices[0]).not.toContain(waitingFor);
      expect(f.restarts).toEqual([]);
      expect(f.keys).toEqual([]);
    } finally { f.cleanup(); }
  });
}

for (const message of [
  'Please run /login · API Error: 401 OAuth access token is invalid.',
  'Login expired · Please run /login',
  'Invalid API key · Fix external API key',
]) {
  test(`an auth stamp for this session is a lapsed login: ${message}`, async () => {
    const f = watchdogWorld();
    try {
      const lapsed: boolean[] = [];
      f.world.actions.reauth = (_config, authLapsed) => { lapsed.push(authLapsed === true); return 'unreachable'; };
      authStamp(f, message);
      staleHeartbeat(f);
      await tick(f.world);
      expect(lapsed).toEqual([true]);
      expect(f.notices).toHaveLength(1);
      expect(f.restarts).toEqual([]);
      expect(f.keys).toEqual([]);
    } finally { f.cleanup(); }
  });
}

test('an auth stamp from another session is not a lapsed login', async () => {
  const f = watchdogWorld();
  try {
    const lapsed: boolean[] = [];
    f.world.actions.reauth = (_config, authLapsed) => { lapsed.push(authLapsed === true); return 'idle'; };
    authStamp(f, 'Login expired · Please run /login', 'earlier-session');
    f.signals.pane = 'Login expired · Please run /login';
    await tick(f.world);
    expect(lapsed).toEqual([false]);
    expect(f.notices).toEqual([]);
  } finally { f.cleanup(); }
});

test('a live session with stale monitor liveness re-arms at the safe boundary', async () => {
  const f = watchdogWorld();
  try {
    staleHeartbeat(f);
    const heartbeat = path.join(f.world.paths.stateDir, '.heartbeat');
    const now = new Date(f.now);
    fs.utimesSync(heartbeat, now, now);
    await tick(f.world);
    expect(f.restarts).toEqual([]);
    expect(f.keys).toEqual(['/hermitd:heartbeat start']);
  } finally { f.cleanup(); }
});

test('a skipped pause abort retries on the next tick without a second notice', async () => {
  const f = watchdogWorld();
  try {
    f.put('state/pause.json', { paused: true, paused_until: null, reason: 'operator', by: 'test', ts: '2026-02-02T00:00:00.000Z' });
    f.put('state/execution.json', { state: 'in_flight', cc_session_id: 'resident', at: new Date(f.now).toISOString() });
    const queued = f.world.harness.enqueue;
    let skip = true;
    f.world.harness.enqueue = request => request.source === 'pause' && skip ? { status: 'skipped', reason: 'mod_not_loaded' } : queued(request);
    await tick(f.world);
    expect(f.keys).not.toContain('pause');
    const notices = f.notices.length;
    expect(notices).toBeGreaterThan(0);
    skip = false;
    await tick(f.world);
    expect(f.keys.filter(k => k === 'pause')).toHaveLength(1);
    await tick(f.world);
    expect(f.keys.filter(k => k === 'pause')).toHaveLength(1);
    expect(f.notices).toHaveLength(notices);
  } finally { f.cleanup(); }
});

const MINUTE = 60_000;

function keepaliveWorld() {
  const f = watchdogWorld();
  const iso = (ms: number) => new Date(ms).toISOString();
  const config = (hygiene: object = {}) => f.put('config.json', {
    watchdog: { enabled: false },
    context_hygiene: { clear: { enabled: false }, compact: { enabled: false }, ...hygiene },
    backup: { enabled: false },
  });
  const runtime = (patch: object = {}) => f.put('state/runtime.json', {
    tmux_session: 'resident', cc_session_id: 'resident', runtime_mode: 'tmux', config_dir: path.join(f.dir, 'claude'), ...patch,
  });
  const log = costLogPath(f.world.paths.hermitRoot);
  f.world.paths.costLog = log;
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const row = (observedAt: number, patch: object = {}) => ({
    cc_session_id: 'resident', observed_at: iso(observedAt), cache_ttl: '1h', last_call_prompt_tokens: 120000, ...patch,
  });
  const costRows = (...rows: object[]) => fs.writeFileSync(log, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const clock = (at: number) => { f.world.clock = { nowMs: () => at }; };
  const state = () => f.world.files.readJson(path.join(f.world.paths.stateDir, 'watchdog-state.json'));
  const evalOutcome = () => state()?.last_hygiene_eval?.keep_alive?.outcome;
  const finish = (status: LegStatus, read: number, at: number) => {
    const id = state().harness_requests.keep_alive.id;
    const commands = [{ command: '/keepalive', arg: null }];
    const outcome: QueueOutcome = {
      id, source: 'watchdog', purpose: 'watchdog-keepalive', commands, finished_at: iso(at),
      legs: [{ command: '/keepalive', status, text: status === 'ok'
        ? JSON.stringify({ answered: true, reason: null, usage: { cache_read_input_tokens: read } }) : 'stale' }],
    };
    f.world.harness.outcome = request => request === id ? outcome : null;
  };
  config();
  runtime();
  costRows(row(f.now - 48 * MINUTE));
  return { ...f, iso, config, runtime, row, costRows, clock, state, evalOutcome, finish };
}

for (const [age, fires] of [[45 * MINUTE - 1, false], [45 * MINUTE, true], [52 * MINUTE, true], [52 * MINUTE + 1, false]] as const) {
  test(`keep-alive window at ${age} ms`, async () => {
    const f = keepaliveWorld();
    try {
      f.costRows(f.row(f.now - age));
      await tick(f.world);
      expect(f.keys).toEqual(fires ? ['/keepalive'] : []);
      expect(f.evalOutcome()).toBe(fires ? 'fired' : 'skip:outside-window');
    } finally { f.cleanup(); }
  });
}

const keepaliveSkips: Record<string, (f: ReturnType<typeof keepaliveWorld>) => void> = {
  disabled: f => f.config({ keep_alive: { enabled: false } }),
  'no-runtime': f => f.world.files.rm(path.join(f.world.paths.stateDir, 'runtime.json')),
  'no-session-id': f => f.runtime({ cc_session_id: '' }),
  'no-cost-entry': f => f.costRows(f.row(f.now - 48 * MINUTE, { guest: true })),
  'cache-ttl': f => f.costRows(f.row(f.now - 49 * MINUTE), f.row(f.now - 48 * MINUTE, { cache_ttl: '5m' })),
  'no-observed-at': f => f.costRows(f.row(f.now - 48 * MINUTE, { observed_at: undefined })),
  'stale-entry': f => f.runtime({ last_context_reset_at: f.iso(f.now - MINUTE) }),
  'aberrant-reading': f => f.costRows(f.row(f.now - 48 * MINUTE, { last_call_prompt_tokens: 100_000_000 })),
  'lifecycle:paused': f => f.put('state/operator-pause.json', { paused: true, reason: 'operator' }),
  'lifecycle:interactive': f => f.runtime({ runtime_mode: 'interactive' }),
  'lifecycle:transition': f => f.runtime({ transition: 'archiving' }),
  'lifecycle:shutdown-stamp': f => f.runtime({ shutdown_requested_at: f.iso(f.now) }),
  'lifecycle:no-tmux': f => { f.signals.alive = false; },
  'lifecycle:not-started': f => f.runtime({ session_pid: null }),
  'lifecycle:operator-recent': f => f.put('state/last-operator-action.json', { at: f.iso(f.now - MINUTE) }),
  'pending-question': f => {
    f.world.registry.resident = () => ({
      pid: 1, kind: 'interactive', status: 'waiting', statusUpdatedAt: f.now, cwd: '/',
      name: 'resident', messagingSocketPath: '', procStart: '', pidDomain: '',
    });
  },
  'boundary:execution-not-idle': f => f.put('state/execution.json', { state: 'in_flight', cc_session_id: 'resident' }),
  'stop-failure': f => f.put('state/stop-failure.json', { error: 'rate_limit' }),
  'effort-override': f => f.put('state/effort-override.json', { level: 'high' }),
  'lock-held': f => fs.writeFileSync(path.join(f.world.paths.stateDir, '.lifecycle.lock'), String(process.ppid)),
  'clear-due': f => {
    f.config({ clear: { enabled: true, quiet: '1h' } });
    f.put('state/last-operator-action.json', { at: f.iso(f.now - 45 * MINUTE) });
  },
  'usage-limit': f => {
    const directory = transcriptDirFor(f.dir, path.join(f.dir, 'claude'));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'resident.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: f.iso(f.now - 48 * MINUTE), isApiErrorMessage: true,
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit" }] },
    }));
  },
  'mod-not-loaded': f => { f.world.harness.enqueue = () => ({ status: 'skipped', reason: 'mod_not_loaded' }); },
};

for (const [reason, setup] of Object.entries(keepaliveSkips)) {
  test(`keep-alive skips ${reason}`, async () => {
    const f = keepaliveWorld();
    try {
      setup(f);
      await tick(f.world);
      expect(f.evalOutcome()).toBe(`skip:${reason}`);
      expect(f.keys).toEqual([]);
    } finally { f.cleanup(); }
  });
}

for (const kind of ['compact', 'clear', 'keep_alive']) {
  test(`keep-alive skips a pending ${kind} request`, async () => {
    const f = keepaliveWorld();
    try {
      f.put('state/watchdog-state.json', { harness_requests: { [kind]: { id: 'existing', at: f.iso(f.now) } } });
      await tick(f.world);
      expect(f.evalOutcome()).toBe('skip:request-pending');
      expect(f.keys).toEqual([]);
    } finally { f.cleanup(); }
  });
}

test('keep-alive uses the newest write TTL and reserves one request for the gap', async () => {
  const f = keepaliveWorld();
  try {
    f.costRows(
      f.row(f.now - 90 * MINUTE),
      f.row(f.now - 48 * MINUTE, { cache_ttl: undefined }),
      f.row(f.now - MINUTE, { cc_session_id: 'guest', cache_ttl: '5m', guest: true }),
    );
    const enqueue = f.world.harness.enqueue;
    f.world.harness.enqueue = request => {
      expect(request).toMatchObject({ source: 'watchdog', purpose: 'watchdog-keepalive', commands: [{ command: '/keepalive', arg: null }] });
      return enqueue(request);
    };
    await tick(f.world);
    f.put('state/watchdog-state.json', { ...f.state(), harness_requests: {} });
    await tick(f.world);
    expect(f.evalOutcome()).toBe('skip:already-queued');
    expect(f.keys).toEqual(['/keepalive']);
  } finally { f.cleanup(); }
});

test('a cache hit chains from its finish but does not extend the eight-hour idle budget', async () => {
  const f = keepaliveWorld();
  try {
    const lastOwn = f.now - 48 * MINUTE;
    await tick(f.world);
    let finish = f.now;
    for (let i = 0; i < 8; i++) {
      f.finish('ok', 60000, finish);
      f.clock(finish + 48 * MINUTE);
      await tick(f.world);
      expect(f.evalOutcome()).toBe('fired');
      finish += 48 * MINUTE;
    }
    f.finish('ok', 120000, finish);
    f.clock(lastOwn + 8 * 60 * MINUTE);
    await tick(f.world);
    expect(f.evalOutcome()).toBe('skip:idle-budget');
    expect(f.keys).toHaveLength(9);
  } finally { f.cleanup(); }
});

for (const status of ['failed', 'skipped'] as const) {
  test(`a ${status} keep-alive disarms until a new own turn`, async () => {
    const f = keepaliveWorld();
    try {
      await tick(f.world);
      f.finish(status, 0, f.now);
      await tick(f.world);
      expect(f.evalOutcome()).toBe('skip:failed');
      f.costRows(f.row(f.now));
      f.clock(f.now + 45 * MINUTE);
      await tick(f.world);
      expect(f.evalOutcome()).toBe('fired');
      expect(f.keys).toEqual(['/keepalive', '/keepalive']);
    } finally { f.cleanup(); }
  });
}

for (const boundary of ['reset', 'session'] as const) {
  test(`a cache miss disarms through new own turns until a context ${boundary}`, async () => {
    const f = keepaliveWorld();
    try {
      await tick(f.world);
      f.finish('ok', 59999, f.now);
      f.costRows(f.row(f.now));
      f.clock(f.now + 45 * MINUTE);
      await tick(f.world);
      expect(f.evalOutcome()).toBe('skip:cache-miss');
      if (boundary === 'reset') {
        f.runtime({ last_context_reset_at: f.iso(f.now - MINUTE) });
      } else {
        f.runtime({ cc_session_id: 'next' });
        f.put('state/execution.json', { state: 'idle', cc_session_id: 'next', at: f.iso(f.now - 120000) });
        f.costRows(f.row(f.now, { cc_session_id: 'next' }));
      }
      await tick(f.world);
      expect(f.evalOutcome()).toBe('fired');
      expect(f.keys).toEqual(['/keepalive', '/keepalive']);
    } finally { f.cleanup(); }
  });
}

test('a fired context compaction still stops the tick before keep-alive', async () => {
  const f = keepaliveWorld();
  try {
    f.config({ compact: { enabled: true, min_context_tokens: 100000 } });
    f.costRows(f.row(f.now - 48 * MINUTE, { last_call_prompt_tokens: 200000 }));
    await tick(f.world);
    expect(f.keys).toHaveLength(1);
    expect(f.keys[0]).toStartWith('/compact');
    expect(f.state().last_hygiene_eval.compact.outcome).toBe('fired');
    expect(f.evalOutcome()).toBeUndefined();
  } finally { f.cleanup(); }
});
