import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { seedTask } from './helpers/tasks';
import { decodeDecision } from '../scripts/lib/tasks';
import { markGuest } from '../scripts/lib/guest-marker';
import { inboundSince } from '../scripts/lib/channel-log';
import { startHttpStub } from './helpers/http-stub';
import { appendEvent, current, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { resumeUpgrade } from '../scripts/lib/upgrade-resume';
import { costLogPath } from '../scripts/lib/cc-compat';
import { costIndexPath, readCostIndex } from '../scripts/lib/cost-log';
import {
  approvalReason, claim, enqueue, finalize, legReason, outcomeStatus, parseSkill, pendingPurpose, readOutcome, recover, recordLegs, validCommand,
  INFLIGHT_DIR, OUTCOMES_DIR, QUEUE_DIR, QUEUE_PROTOCOL, type QueueEntry, type QueueSource, type Unanswered,
} from '../scripts/lib/harness-mod';

const VERSION = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, '../.claude-plugin/plugin.json'), 'utf8')).version;
const workdirs: Workdir[] = [];
afterAll(() => workdirs.forEach(w => w.cleanup()));
function fixture(runtime: object = {}) {
  const wd = setupWorkdir();
  workdirs.push(wd);
  const dir = path.join(wd.dir, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC', channels: {
    telegram: { enabled: true, allowed_users: ['u1'], default_chat_id: '12345', bot_username: 'bot', bot_user_id: '777' },
  } })));
  setRuntime(dir, runtime);
  fs.writeFileSync(path.join(dir, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident', queue: QUEUE_PROTOCOL }));
  return { wd, dir };
}
function setRuntime(dir: string, extra: object = {}) {
  fs.writeFileSync(path.join(dir, 'state/runtime.json'), JSON.stringify({ version: 1, cc_session_id: 'resident', runtime_mode: 'interactive', ...extra }));
}
function envelope(body: string, user = 'u1') {
  return `<channel source="telegram" chat_id="12345" user="${user}" user_id="${user}">${body}</channel>`;
}
async function call(wd: Workdir, verb: string, payload = '', session = 'resident', env = {}) {
  const result = await runScript('harness-mod.ts', { cwd: wd.dir,
    env: { AGENT_DIR: path.join(wd.dir, '.hermit'), ...env }, args: [verb, session, payload] });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}
const listing = (dir: string, sub: string) => { try { return fs.readdirSync(path.join(dir, 'state', sub)); } catch { return []; } };
const sender = { source: 'telegram', conversation: 'telegram:12345', chatId: '12345', parent: { status: 'none' as const }, user: 'u1', verified: 'u1', alone: true };
const chat = (commands: { command: string; arg: string | null }[] = [{ command: '/effort', arg: 'low' }]) => ({ source: 'chat' as const, by: 'u1', sender, commands, reply_to: { source: 'telegram', chat_id: '12345' } });
function idleExecution(dir: string) {
  fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({
    state: 'idle', turn_id: 't', at: new Date(Date.now() - 120_000).toISOString(), source: 'heartbeat', cc_session_id: 'resident', reason: null,
  }));
}

// --- Queue library ---

test('per-command validation keeps each contract', () => {
  for (const command of [
    { command: '/advisor', arg: 'opus' }, { command: '/doctor', arg: null }, { command: '/compact', arg: null },
    { command: '/compact', arg: 'focus on unfinished work' }, { command: '/reload-plugins', arg: null },
    { command: '/hermitd:hermit-evolve', arg: 'unattended' }, { command: '/hermitd:heartbeat', arg: null },
    { command: '/mcp', arg: 'reconnect github' }, { command: '/mcp', arg: 'disable claude.ai Slack' }, { command: '/mcp', arg: 'enable x' },
  ]) expect(validCommand(command)).toBe(true);
  for (const command of [
    { command: '/advisor', arg: null }, { command: '/model', arg: 'a b' }, { command: '/clear', arg: 'x' },
    { command: '/permission-mode', arg: 'auto' }, { command: '/compact', arg: 'line\n/clear' },
    { command: '/hermitd:x', arg: 'a'.repeat(513) }, { command: '/rm', arg: null }, { command: '/hermitd:../x', arg: null },
    { command: '/mcp', arg: null }, { command: '/mcp', arg: 'reconnect' }, { command: '/mcp', arg: 'reconnect ' }, { command: '/mcp', arg: 'list x' },
    { command: '/mcp', arg: 'reconnect a\n/clear' }, { command: '/context', arg: null },
  ]) expect(validCommand(command)).toBe(false);
  const { dir } = fixture();
  expect(() => enqueue(dir, { source: 'chat', commands: [{ command: '/advisor', arg: null }] })).toThrow('invalid_command');
  for (const source of ['terminal', 'update', 'watchdog'] as const) {
    expect(() => enqueue(dir, { source, commands: [{ command: '/mcp', arg: 'disable plugin:telegram:telegram' }] })).toThrow('invalid_command');
  }
});

test('claims in FIFO order and a pause goes first', () => {
  const { dir } = fixture();
  const now = Date.now();
  const a = enqueue(dir, chat(), now);
  const b = enqueue(dir, chat([{ command: '/model', arg: 'sonnet' }]), now + 1);
  const p = enqueue(dir, { source: 'pause', commands: [] }, now + 2);
  const ids = [claim(dir, 'resident', VERSION)?.id, claim(dir, 'resident', VERSION)?.id, claim(dir, 'resident', VERSION)?.id];
  expect(ids).toEqual([p, a, b].map(r => (r as { id: string }).id));
  expect(claim(dir, 'resident', VERSION)).toBeNull();
  expect(listing(dir, INFLIGHT_DIR)).toHaveLength(3);
});

test('a cancel needs no command, goes first and is claimable mid-turn', () => {
  const { dir } = fixture();
  const now = Date.now();
  const a = enqueue(dir, chat(), now) as { id: string };
  const c = enqueue(dir, { source: 'cancel', by: 'u1', commands: [], reply_to: { source: 'telegram', chat_id: '12345' } }, now + 1) as { id: string };
  expect(claim(dir, 'resident', VERSION, { pauseOnly: true })?.id).toBe(c.id);
  expect(claim(dir, 'resident', VERSION, { pauseOnly: true })).toBeNull();
  expect(claim(dir, 'resident', VERSION)?.id).toBe(a.id);
  expect(() => enqueue(dir, { source: 'chat', commands: [] })).toThrow('invalid_command');
});

test('/keepalive is valid only without an argument and only from the watchdog', () => {
  const { dir } = fixture();
  const command = { command: '/keepalive', arg: null };
  const sources: QueueSource[] = ['chat', 'terminal', 'stop', 'update', 'pause', 'cancel', 'recovery'];
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ shutdown_skill: '/keepalive' })));
  expect(validCommand(command)).toBe(false);
  for (const source of sources) {
    expect(() => enqueue(dir, { source, commands: [command] })).toThrow('invalid_command');
  }
  expect(() => enqueue(dir, { source: 'watchdog', commands: [{ ...command, arg: 'ping' }] })).toThrow('invalid_command');
  expect(enqueue(dir, { source: 'watchdog', commands: [command] }).status).toBe('queued');
});

test('claim skips a keep-alive only after three minutes have elapsed', () => {
  const { dir } = fixture();
  idleExecution(dir);
  const now = Date.now();
  const request = { source: 'watchdog' as const, commands: [{ command: '/keepalive', arg: null }] };
  for (const age of [180001, 3600001]) {
    const { id } = enqueue(dir, request, now - age) as { id: string };
    expect(claim(dir, 'resident', VERSION, {}, now)).toBeNull();
    expect(readOutcome(dir, id)?.legs).toEqual([{ command: '/keepalive', status: 'skipped', text: 'stale' }]);
  }
  const { id } = enqueue(dir, request, now - 180000) as { id: string };
  expect(claim(dir, 'resident', VERSION, {}, now)?.id).toBe(id);
});

test('claim skips a keep-alive queued before a pause', () => {
  const { dir } = fixture();
  idleExecution(dir);
  const now = Date.now();
  const { id } = enqueue(dir, { source: 'watchdog', commands: [{ command: '/keepalive', arg: null }] }, now) as { id: string };
  fs.writeFileSync(path.join(dir, 'state/pause.json'), JSON.stringify({ paused: true, reason: 'operator' }));
  expect(claim(dir, 'resident', VERSION, {}, now)).toBeNull();
  expect(readOutcome(dir, id)?.legs).toEqual([{ command: '/keepalive', status: 'skipped', text: 'paused' }]);
});

test('pause-only claim leaves ordinary work queued', () => {
  const { dir } = fixture();
  enqueue(dir, chat());
  expect(claim(dir, 'resident', VERSION, { pauseOnly: true })).toBeNull();
  expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
});

test('concurrent enqueue and claim under the lock lose nothing and claim once', async () => {
  const { wd, dir } = fixture();
  const script = path.join(wd.dir, 'race.ts');
  fs.writeFileSync(script, `import { enqueue, claim } from ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/lib/harness-mod.ts'))};
const [dir, mode] = process.argv.slice(2);
if (mode === 'enqueue') enqueue(dir, { source: 'chat', sender: ${JSON.stringify(sender)}, commands: [{ command: '/effort', arg: 'low' }] });
else { const e = claim(dir, 'resident', 'v'); console.log(e ? e.id : ''); }
`);
  const run = (mode: string) => Bun.spawn(['bun', script, dir, mode], { stdout: 'pipe' });
  await Promise.all(Array.from({ length: 6 }, () => run('enqueue').exited));
  const claimers = Array.from({ length: 6 }, () => run('claim'));
  await Promise.all(claimers.map(p => p.exited));
  const claimed = (await Promise.all(claimers.map(p => new Response(p.stdout).text()))).map(s => s.trim()).filter(Boolean);
  expect(new Set(claimed).size).toBe(6);
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('session-bound requests from another session end unknown; chat survives', () => {
  const { dir } = fixture();
  const watchdog = enqueue(dir, { source: 'watchdog', purpose: 'watchdog-compact', commands: [{ command: '/compact', arg: null }] });
  const chatted = enqueue(dir, chat());
  expect(claim(dir, 'next', VERSION)?.id).toBe((chatted as { id: string }).id);
  const outcome = readOutcome(dir, (watchdog as { id: string }).id)!;
  expect(outcome.legs[0]).toMatchObject({ status: 'unknown', text: 'stale_session' });
});

test('session-bound requests from an earlier boot of the same session end unknown', () => {
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-1\n');
  const stop = enqueue(dir, { source: 'stop', purpose: 'stop', commands: [{ command: '/compact', arg: null }] }) as { id: string };
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-2\n');
  expect(claim(dir, 'resident', VERSION)).toBeNull();
  expect(readOutcome(dir, stop.id)!.legs[0]).toMatchObject({ status: 'unknown', text: 'stale_session' });
});

test('shutdown barrier admits only the stop request', () => {
  const { dir } = fixture();
  const chatted = enqueue(dir, chat()) as { id: string };
  setRuntime(dir, { shutdown_requested_at: new Date().toISOString() });
  expect(enqueue(dir, chat())).toEqual({ status: 'skipped', reason: 'shutdown' });
  const stop = enqueue(dir, { source: 'stop', purpose: 'stop', commands: [{ command: '/hermitd:session-close', arg: null }] }) as { id: string };
  expect(claim(dir, 'resident', VERSION)?.id).toBe(stop.id);
  expect(outcomeStatus(readOutcome(dir, chatted.id)!)).toBe('unknown');
  for (const state of [{ transition: 'restart' }, { shutdown_completed_at: 'now' }]) {
    enqueue(dir, { source: 'stop', purpose: `stop-${Object.keys(state)[0]}`, commands: [{ command: '/hermitd:session-close', arg: null }] });
    setRuntime(dir, state);
    expect(claim(dir, 'resident', VERSION)).toBeNull();
    setRuntime(dir);
  }
});

test('watchdog requests are revalidated at claim', () => {
  const { dir } = fixture();
  const first = enqueue(dir, { source: 'watchdog', purpose: 'monitor-rearm', commands: [{ command: '/hermitd:heartbeat', arg: 'start' }] }) as { id: string };
  expect(claim(dir, 'resident', VERSION)).toBeNull();
  expect(readOutcome(dir, first.id)!.legs[0]).toMatchObject({ status: 'skipped', text: 'execution-not-idle' });
  idleExecution(dir);
  const second = enqueue(dir, { source: 'watchdog', purpose: 'monitor-rearm', commands: [{ command: '/hermitd:heartbeat', arg: 'start' }] }) as { id: string };
  expect(claim(dir, 'resident', VERSION)?.id).toBe(second.id);
});

test('purpose dedupes within one session, not across sessions', () => {
  const { dir } = fixture();
  const request = { source: 'watchdog' as const, purpose: 'watchdog-clear', commands: [{ command: '/clear', arg: null }] };
  const a = enqueue(dir, request);
  expect(enqueue(dir, request)).toEqual(a);
  expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
  expect(enqueue(dir, { ...request, session_id: 'other' })).not.toEqual(a);
});

test('enqueue skips when the mod has not loaded for the resident session', () => {
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'old', queue: QUEUE_PROTOCOL }));
  expect(enqueue(dir, chat())).toEqual({ status: 'skipped', reason: 'mod_not_loaded' });
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('enqueue skips when the loaded mod predates the command queue', () => {
  const { dir } = fixture();
  fs.writeFileSync(path.join(dir, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident' }));
  expect(enqueue(dir, chat())).toEqual({ status: 'skipped', reason: 'mod_not_loaded' });
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('finalize is idempotent and an unknown attempt is never replayed', () => {
  const { dir } = fixture();
  const { id } = enqueue(dir, chat([{ command: '/model', arg: 'x' }, { command: '/effort', arg: 'low' }])) as { id: string };
  expect(claim(dir, 'resident', VERSION)?.id).toBe(id);
  const first = finalize(dir, id, { legs: [{ command: '/model', status: 'unknown', text: '' }] })!;
  const second = finalize(dir, id, { legs: [{ command: '/model', status: 'ok', text: '' }] })!;
  expect(second).toEqual(first);
  expect(outcomeStatus(first)).toBe('unknown');
  expect(listing(dir, INFLIGHT_DIR)).toEqual([]);
  expect(claim(dir, 'resident', VERSION)).toBeNull();
  expect(recover(dir, VERSION)).toBeNull();
});

test('expired requests and day-old outcomes are swept', () => {
  const { dir } = fixture();
  const old = enqueue(dir, chat(), Date.now() - 2 * 3600_000) as { id: string };
  expect(claim(dir, 'resident', VERSION)).toBeNull();
  expect(readOutcome(dir, old.id)!.legs[0]).toMatchObject({ status: 'skipped', text: 'expired' });
  const file = path.join(dir, 'state', OUTCOMES_DIR, `${old.id}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...readOutcome(dir, old.id), finished_at: new Date(Date.now() - 25 * 3600_000).toISOString() }));
  claim(dir, 'resident', VERSION);
  expect(fs.existsSync(file)).toBe(false);
});

// --- Recovery after a reload ---

function inflight(dir: string, entry: Partial<QueueEntry>) {
  const full = { id: 'r1', source: 'update', requested_at: new Date().toISOString(), session_id: 'resident', claimer_version: '0.0.1', ...entry } as QueueEntry;
  fs.mkdirSync(path.join(dir, 'state', INFLIGHT_DIR), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', INFLIGHT_DIR, `${full.requested_at}-${full.id}.json`), JSON.stringify(full));
}
const batch = [{ command: '/reload-plugins', arg: null }, { command: '/hermitd:hermit-evolve', arg: 'unattended' }];

test('recover continues a batch only when the new copy has the expected version', async () => {
  const { wd, dir } = fixture();
  inflight(dir, { commands: batch, expect_version: VERSION });
  const resumed = await call(wd, 'recover');
  expect(resumed).toMatchObject({ decision: 'run', id: 'r1', claimer_version: VERSION, legs: [{ command: '/reload-plugins', status: 'ok' }] });
  expect(listing(dir, INFLIGHT_DIR)).toHaveLength(1);
  // Recorded progress survives a second loss: the evolve leg was uncertain, so it ends unknown.
  expect(await call(wd, 'recover')).toEqual({ decision: 'pass' });
  expect(readOutcome(dir, 'r1')!.legs.map(l => l.status)).toEqual(['ok', 'unknown']);
});

for (const [label, entry] of [
  ['mismatched version', { commands: batch, expect_version: '9.9.9' }],
  ['same copy', { commands: batch, expect_version: VERSION, claimer_version: VERSION }],
  ['unrelated request', { commands: [{ command: '/compact', arg: null }, { command: '/effort', arg: 'low' }] }],
] as const) {
  test(`recover ends ${label} unknown and skips the dependent leg`, async () => {
    const { wd, dir } = fixture();
    inflight(dir, entry as Partial<QueueEntry>);
    expect(await call(wd, 'recover')).toEqual({ decision: 'pass' });
    expect(readOutcome(dir, 'r1')!.legs.map(l => [l.status, l.text])).toEqual([['unknown', 'worker_lost'], ['skipped', 'not run']]);
  });
}

test('leg progress lands on the in-flight entry', () => {
  const { dir } = fixture();
  const { id } = enqueue(dir, { source: 'update', commands: batch }) as { id: string };
  claim(dir, 'resident', VERSION);
  expect(recordLegs(dir, id, [{ command: '/reload-plugins', status: 'ok', text: 'Reloaded: 1 plugin' }])).toBe(true);
  const name = listing(dir, INFLIGHT_DIR)[0];
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'state', INFLIGHT_DIR, name), 'utf8')).legs).toHaveLength(1);
});

// --- Bridge ---

test('resident intake queues trusted commands and writes only audit state', async () => {
  const { wd, dir } = fixture();
  const before = fs.readFileSync(path.join(dir, 'state/runtime.json'), 'utf8');
  const result = await call(wd, 'intake', envelope('!model sonnet'));
  expect(result.decision).toBe('queued');
  const [name] = listing(dir, QUEUE_DIR);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'state', QUEUE_DIR, name), 'utf8'))).toMatchObject({
    id: result.id, source: 'chat', commands: [{ command: '/model', arg: 'sonnet' }], reply_to: { source: 'telegram', chat_id: '12345' },
  });
  expect(inboundSince(dir, '2000-01-01T00:00:00Z')).toHaveLength(1);
  expect(fs.existsSync(path.join(dir, 'state/last-operator-action.json'))).toBe(true);
  for (const file of ['pending-harness-command.json', 'harness-switch-verify.json', 'operator-turn-open.json']) {
    expect(fs.existsSync(path.join(dir, 'state', file))).toBe(false);
  }
  expect(fs.readFileSync(path.join(dir, 'state/runtime.json'), 'utf8')).toBe(before);
});

test('!cancel queues a cancel request; its finalize replies and marks the cancelled turn', async () => {
  const stub = startHttpStub();
  const { wd, dir } = fixture();
  try {
    const env = { HERMIT_TELEGRAM_API_URL: stub.url };
    fs.mkdirSync(path.join(wd.dir, '.claude.local', 'channels', 'telegram'), { recursive: true });
    fs.writeFileSync(path.join(wd.dir, '.claude.local', 'channels', 'telegram', '.env'), 'TELEGRAM_BOT_TOKEN=t\n');
    fs.writeFileSync(path.join(dir, 'state/channel-unfinished.json'), JSON.stringify({
      'telegram:12345': { since: new Date().toISOString(), attempts: 0, not_before: null, last_attempt_at: null },
    }));
    const result = await call(wd, 'intake', envelope('!cancel'), 'resident', env);
    expect(result.decision).toBe('queued');
    const [name] = listing(dir, QUEUE_DIR);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state', QUEUE_DIR, name), 'utf8'))).toMatchObject({ source: 'cancel', commands: [] });
    expect((await call(wd, 'intake', envelope('!cancel now'), 'resident', env)).decision).toBe('pass');
    expect(await call(wd, 'claim', 'pause', 'resident', env)).toMatchObject({ decision: 'run', id: result.id, source: 'cancel' });
    await call(wd, 'finalize', JSON.stringify({ id: result.id, legs: [{ command: 'turn.abort', status: 'ok', text: 'turn aborted' }] }), 'resident', env);
    expect(stub.requests.at(-1)?.body.text).toContain('Cancelled.');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state/cancelled.json'), 'utf8')).by).toBeDefined();
    expect(fs.existsSync(path.join(dir, 'state/channel-unfinished.json'))).toBe(false);

    fs.rmSync(path.join(dir, 'state/cancelled.json'));
    const idle = await call(wd, 'intake', envelope('!cancel'), 'resident', env);
    await call(wd, 'claim', 'pause', 'resident', env);
    await call(wd, 'finalize', JSON.stringify({ id: idle.id, legs: [{ command: 'turn.abort', status: 'ok', text: 'no turn' }] }), 'resident', env);
    expect(stub.requests.at(-1)?.body.text).toContain('Nothing was running');
    expect(fs.existsSync(path.join(dir, 'state/cancelled.json'))).toBe(false);

    const unrun = await call(wd, 'intake', envelope('!cancel'), 'resident', env);
    await call(wd, 'claim', 'pause', 'resident', env);
    await call(wd, 'finalize', JSON.stringify({ id: unrun.id, legs: [] }), 'resident', env);
    expect(stub.requests.at(-1)?.body.text).toContain('did not go through');
  } finally {
    stub.stop();
  }
});

test('intake refuses with a reply when the mod has not loaded for the session', async () => {
  const { wd, dir } = fixture();
  fs.rmSync(path.join(dir, 'state/harness-mod-loaded.json'));
  expect(await call(wd, 'intake', envelope('!clear'))).toMatchObject({ decision: 'refuse', reply_to: { source: 'telegram', chat_id: '12345' } });
});

for (const body of ['<@777> !clear', '!clear@bot', '!compact', '!advisor opus', '!effort low', '!doctor', '!checkup']) {
  test(`queues ${body}`, async () => {
    const { wd } = fixture();
    expect((await call(wd, 'intake', envelope(body))).decision).toBe('queued');
  });
}
test('queues !compact instructions as the /compact argument', async () => {
  const { wd, dir } = fixture();
  expect((await call(wd, 'intake', envelope('!compact keep the current task'))).decision).toBe('queued');
  const [entry] = queuedUpgrades(dir);
  expect(entry.commands).toEqual([{ command: '/compact', arg: 'keep the current task' }]);
});
for (const [body, user, session] of [['!clear@otherbot', 'u1', 'resident'], ['!clear', 'stranger', 'resident'], ['!clear', 'u1', 'other']]) {
  test(`passes without audit: ${body}, ${user}, ${session}`, async () => {
    const { wd, dir } = fixture();
    expect(await call(wd, 'intake', envelope(body, user), session)).toEqual({ decision: 'pass' });
    expect(fs.existsSync(path.join(dir, 'state/last-operator-action.json'))).toBe(false);
  });
}

test('guest session and every nonresident verb leave state untouched', async () => {
  const { wd, dir } = fixture();
  markGuest(path.join(dir, 'state'), 'guest');
  const before = fs.readdirSync(path.join(dir, 'state'));
  for (const verb of ['intake', 'loaded', 'claim', 'recover', 'leg', 'finalize']) {
    expect(await call(wd, verb, envelope('!clear'), 'guest')).toEqual({ decision: 'pass' });
  }
  expect(fs.readdirSync(path.join(dir, 'state'))).toEqual(before);
});

test('worker-owned thread passes before audit; resident-owned thread queues', async () => {
  for (const owner of ['worker:a1b2c3d4e5f6a7b8c', 'resident']) {
    const { wd, dir } = fixture();
    // A task thread: Telegram maps its topic attribute, so the record owns telegram:12345~7.
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    config.channels.telegram.attributes = { thread_id: 'message_thread_id' };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded(config)));
    expect(seedTask(dir, 'open', undefined, ['--title', 'Review result', '--done', 'Result verified', '--owner', owner, '--requester', 'telegram:u1', '--conversation', 'telegram:12345~7']).id).toMatch(/^T-/);
    const inThread = '<channel source="telegram" chat_id="12345" message_thread_id="7" user="u1" user_id="u1">!clear</channel>';
    expect((await call(wd, 'intake', inThread)).decision).toBe(owner === 'resident' ? 'queued' : 'pass');
    expect(fs.existsSync(path.join(dir, 'state/last-operator-action.json'))).toBe(owner === 'resident');
  }
});

test('loaded stamps the marker and names the state directory', async () => {
  const { wd, dir } = fixture();
  fs.rmSync(path.join(dir, 'state/harness-mod-loaded.json'));
  expect(await call(wd, 'loaded')).toEqual({ decision: 'ok', state: path.join(dir, 'state'), session_id: 'resident' });
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'state/harness-mod-loaded.json'), 'utf8'))).toEqual({
    session_id: 'resident', queue: QUEUE_PROTOCOL, version: VERSION, boot_id: null, root: fs.realpathSync(PLUGIN_ROOT),
  });
});

function startUpgradeFixture(config: object, runtime: object = { session_pid: 4242 }) {
  const { wd, dir } = fixture(runtime);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC', channels: {}, ...config })));
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const receipt = path.join(wd.dir, 'restart.receipt');
  fs.writeFileSync(path.join(dir, 'bin', 'hermitd-watchdog'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${receipt}"\n`, { mode: 0o700 });
  const restarts = async (count = 1) => {
    // The restart request is detached; give its stub a moment to write.
    const read = () => fs.existsSync(receipt) ? fs.readFileSync(receipt, 'utf8').trim().split('\n') : [];
    for (let i = 0; i < 100 && read().length < count; i++) await Bun.sleep(20);
    return read();
  };
  return { wd, dir, restarts };
}
const queuedUpgrades = (dir: string) => listing(dir, 'harness-queue').map(name => JSON.parse(fs.readFileSync(path.join(dir, 'state/harness-queue', name), 'utf8')));

function offlineUpgrade(notes = 1) {
  const fixture = startUpgradeFixture({ _hermit_versions: { hermitd: VERSION } });
  return { ...fixture, id: finalizeOffline(fixture.dir, notes) };
}

function finalizeOffline(dir: string, notes: number) {
  const { attempt_id: id } = mint(dir, { source: 'update', targets: [{ plugin: 'hermitd', from: '0.0.1', to: VERSION }] });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  for (let i = 0; i < notes; i++) appendEvent(dir, id, 'note', { text: `Check setting ${i}`, operator_action: true });
  appendEvent(dir, id, 'finalized');
  return id;
}

test('loaded queues unreported offline upgrade notes once', async () => {
  const { wd, dir, id } = offlineUpgrade();
  await call(wd, 'loaded');
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)).toHaveLength(1);
  expect(claim(dir, 'resident', VERSION)?.commands).toEqual([{ command: '/hermitd:hermit-evolve', arg: `report ${id}` }]);
});

test('a later offline upgrade does not displace outstanding notes', async () => {
  const { wd, dir, id } = offlineUpgrade();
  const latest = finalizeOffline(dir, 0);
  await call(wd, 'loaded');
  expect(claim(dir, 'resident', VERSION)?.purpose).toBe(`upgrade-report:${id}`);
  expect(current(dir)?.attempt_id).toBe(latest);
});

test('offline reports skip empty receipts and notes acknowledged before load or claim', async () => {
  for (const notes of [0, 1]) {
    const { wd, dir, id } = offlineUpgrade(notes);
    if (notes) appendEvent(dir, id, 'reported');
    await call(wd, 'loaded');
    expect(queuedUpgrades(dir)).toHaveLength(0);
  }
  const { wd, dir, id } = offlineUpgrade();
  await call(wd, 'loaded');
  appendEvent(dir, id, 'reported');
  expect(claim(dir, 'resident', VERSION)).toBeNull();
});

test('an interrupted offline report retries once across boots without running migration', async () => {
  const { wd, dir, id } = offlineUpgrade();
  for (const boot of ['first', 'second', 'third']) {
    fs.writeFileSync(path.join(dir, 'state/.boot-id'), boot);
    await call(wd, 'loaded');
    recover(dir, VERSION);
    const entry = claim(dir, 'resident', VERSION);
    if (boot === 'third') expect(entry).toBeNull();
    else expect(entry?.purpose).toBe(`upgrade-report:${id}`);
    await call(wd, 'loaded');
    expect(queuedUpgrades(dir)).toHaveLength(0);
  }
  expect(current(dir)?.state).toBe('finalized');
  expect(readReceipt(dir, id).filter(row => row.event === 'report_started')).toHaveLength(2);

  // A step finished later adds a note, which gets its own tries.
  appendEvent(dir, id, 'reported');
  appendEvent(dir, id, 'note', { text: 'late' });
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'fourth');
  await call(wd, 'loaded');
  recover(dir, VERSION);
  expect(claim(dir, 'resident', VERSION)?.purpose).toBe(`upgrade-report:${id}`);
});

test('an upgrade that finished but was not reported before its own restart is reported by the next starts, twice at most', async () => {
  const { wd, dir } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux' });
  const start = async (boot: string) => {
    fs.writeFileSync(path.join(dir, 'state/.boot-id'), boot);
    await call(wd, 'loaded');
    recover(dir, VERSION);
    return claim(dir, 'resident', VERSION);
  };
  const { attempt_id: id } = mint(dir, { source: 'update', targets: [{ plugin: 'hermitd', from: '0.0.1', to: VERSION }] });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  const run = await start('boot-1');
  expect(run?.commands).toEqual([{ command: '/hermitd:hermit-evolve', arg: `unattended ${id}` }]);
  appendEvent(dir, id, 'stage', { stage: 'evolve_started', state: 'migrating' });
  appendEvent(dir, id, 'note', { text: 'Tell the lab', maintainer_only: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC', channels: {}, _hermit_versions: { hermitd: VERSION } })));
  appendEvent(dir, id, 'finalized');
  // The restart it asked for keeps the attempt open, and comes before Step 10.
  expect(current(dir)?.state).toBe('migrating');
  finalize(dir, run!.id, { legs: [{ command: '/hermitd:hermit-evolve', status: 'ok', text: 'submitted' }] });
  for (const boot of ['boot-2', 'boot-3']) expect((await start(boot))?.commands, boot).toEqual([{ command: '/hermitd:hermit-evolve', arg: `report ${id}` }]);
  expect(await start('boot-4')).toBeNull();
});

test('offline report pages include every outstanding note and stop after acknowledgment', async () => {
  const { wd, dir, id } = offlineUpgrade(13);
  const page = async (offset: number) => {
    const result = await runScript('upgrade-attempt.ts', { cwd: wd.dir, env: { AGENT_DIR: dir },
      args: ['summary', id, '--pending-notes', String(offset)] });
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout);
  };
  const text = 'a'.repeat(1200) + ' then run the command';
  appendEvent(dir, id, 'note', { text, operator_action: true });
  const first = await page(0);
  expect(first.notes).toHaveLength(12);
  const last = await page(first.next);
  expect(last.next).toBeNull();
  expect(last.notes[0]).toMatchObject({ text: 'Check setting 12', operator_action: true });
  expect(last.notes.slice(1).map((part: { text: string }) => part.text).join('')).toBe(text);
  appendEvent(dir, id, 'reported');
  expect(await page(0)).toEqual({ notes: [], next: null });
});

test('loaded queues the upgrade once and a managed session requests a quiet restart', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux' });
  await call(wd, 'loaded');
  await call(wd, 'loaded');
  const queued = queuedUpgrades(dir);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ source: 'update', purpose: 'upgrade', expect_version: VERSION, commands: [{ command: '/hermitd:hermit-evolve', arg: 'unattended' }] });
  expect(await restarts()).toEqual([`restart requested --when-quiet --boot 4242 --expect hermitd=${VERSION}`]);
});

test('loaded joins the matching attempt and records the post-finalize boot only once', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux' });
  const bootFile = path.join(dir, 'state/.boot-id');
  fs.writeFileSync(bootFile, 'boot-1\n');
  const { attempt_id: id } = mint(dir, {
    source: 'update', targets: [{ plugin: 'hermitd', from: '0.0.1', to: VERSION }],
  });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)[0].commands).toEqual([{ command: '/hermitd:hermit-evolve', arg: `unattended ${id}` }]);
  expect(await restarts()).toEqual([`restart requested --when-quiet --boot 4242 --expect hermitd=${VERSION}`]);
  expect(current(dir)?.restart_requested_boot_id).toBe('boot-1');
  appendEvent(dir, id, 'stage', { stage: 'evolve_started', state: 'migrating' });
  appendEvent(dir, id, 'finalized');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ _hermit_versions: { hermitd: VERSION } })));
  setRuntime(dir, { cc_session_id: 'resumed', runtime_mode: 'tmux' });
  await call(wd, 'loaded', '', 'resumed');
  expect(current(dir)?.stages.second_restart).toBeUndefined();
  fs.writeFileSync(bootFile, 'boot-2\n');
  await call(wd, 'loaded', '', 'resumed');
  await call(wd, 'loaded', '', 'resumed');
  const stages = readReceipt(dir, id).filter(event => event.event === 'stage' && event.stage === 'second_restart');
  expect(stages).toHaveLength(1);
  expect(stages[0].boot_id).toBe('boot-2');
  expect(current(dir)?.state).toBe('finalized');
});

test('a partial runner queues one same-boot resume and refreshes the quiet restart request', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux' });
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-1\n');
  const { attempt_id: id } = mint(dir, {
    source: 'update', targets: [{ plugin: 'hermitd', from: '0.0.1', to: VERSION }],
  });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  await call(wd, 'loaded');
  const queued = claim(dir, 'resident', VERSION)!;
  finalize(dir, queued.id, { legs: [{ command: '/hermitd:hermit-evolve', status: 'ok', text: 'submitted' }] });
  appendEvent(dir, id, 'stage', { stage: 'evolve_started', state: 'migrating' });
  const resume = resumeUpgrade(dir, id, VERSION);
  expect(resume.status).toBe('queued');
  expect(resumeUpgrade(dir, id, VERSION)).toMatchObject({ status: 'skipped', reason: 'already_queued' });
  expect(queuedUpgrades(dir)).toHaveLength(1);
  expect(queuedUpgrades(dir)[0]).toMatchObject({ boot_id: 'boot-1', commands: [{ arg: `unattended ${id}` }] });
  expect(await restarts(2)).toEqual(Array(2).fill(`restart requested --when-quiet --boot 4242 --expect hermitd=${VERSION}`));
});

test('loaded applies no upgrade from a core copy the project does not pin', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-profile-'));
  try {
    const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux', config_dir: profile });
    // A sibling's dependency or a /plugin session loaded this copy; the project still pins another.
    fs.mkdirSync(path.join(profile, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
      'hermitd@hermitd': [{ scope: 'project', projectPath: wd.dir, installPath: path.join(profile, 'cache', '0.0.1'), version: '0.0.1' }],
    } }));
    await call(wd, 'loaded');
    expect(queuedUpgrades(dir)).toEqual([]);
    expect(await restarts()).toEqual([]);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

test('loaded queues no upgrade without a version gap', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: VERSION } }, { session_pid: 4242, runtime_mode: 'tmux' });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)).toEqual([]);
  expect(await restarts()).toEqual([]);
});

test('a session the operator launched directly gets the upgrade but no restart', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ always_on: false, _hermit_versions: { hermitd: '0.0.1' } });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)).toHaveLength(1);
  expect(await restarts()).toEqual([]);
});

function upgradeInflight(dir: string, entry: object) {
  fs.mkdirSync(path.join(dir, 'state/harness-inflight'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state/harness-inflight', 'old.json'), JSON.stringify({
    id: 'old', source: 'update', purpose: 'upgrade', session_id: 'resident', requested_at: new Date().toISOString(), ...entry,
  }));
}

test('an earlier boot\'s lost upgrade does not stop the boot from queuing its own', async () => {
  const { wd, dir } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } });
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-2\n');
  upgradeInflight(dir, { boot_id: 'boot-1', expect_version: VERSION, claimer_version: '0.0.1',
    commands: [{ command: '/hermitd:hermit-evolve', arg: 'unattended' }] });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)).toHaveLength(1);
});

test('a batch recover() resumes, or this boot\'s running upgrade, is not queued twice', async () => {
  for (const entry of [
    { boot_id: 'boot-1', expect_version: VERSION, claimer_version: '0.0.1', commands: batch },
    { boot_id: 'boot-2', expect_version: VERSION, claimer_version: VERSION, commands: [{ command: '/hermitd:hermit-evolve', arg: 'unattended' }] },
  ]) {
    const { wd, dir } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } });
    fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-2\n');
    upgradeInflight(dir, entry);
    await call(wd, 'loaded');
    expect(queuedUpgrades(dir)).toEqual([]);
  }
});

test('loaded leaves an already pending upgrade alone', async () => {
  const { wd, dir, restarts } = startUpgradeFixture({ _hermit_versions: { hermitd: '0.0.1' } }, { session_pid: 4242, runtime_mode: 'tmux' });
  enqueue(dir, { source: 'update', purpose: 'upgrade', expect_version: '9.9.9', commands: [{ command: '/reload-plugins', arg: null }] });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir).map(entry => entry.expect_version)).toEqual(['9.9.9']);
  expect(await restarts()).toEqual([]);
});

test('claim leaves the loaded marker alone', async () => {
  const { wd, dir } = fixture();
  const file = path.join(dir, 'state/harness-mod-loaded.json');
  fs.writeFileSync(file, JSON.stringify({ session_id: 'old', queue: QUEUE_PROTOCOL }));
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass' });
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ session_id: 'old', queue: QUEUE_PROTOCOL });
});

test('bridge claim returns the entry with the caller version', async () => {
  const { wd, dir } = fixture();
  const { id } = enqueue(dir, chat()) as { id: string };
  expect(await call(wd, 'claim', 'pause')).toEqual({ decision: 'pass' });
  expect(await call(wd, 'claim')).toMatchObject({ decision: 'run', id, claimer_version: VERSION });
});

test('bridge finalizes keep-alive spend once, without a resident turn', async () => {
  const { wd, dir } = fixture();
  idleExecution(dir);
  const log = costLogPath(dir);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, [
    { cc_session_id: 'resident', model: 'claude-sonnet-5-5' },
    { cc_session_id: 'resident', model: 'claude-opus-5-5', subagent: true },
    { cc_session_id: 'guest', model: 'claude-haiku-5-5', guest: true },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const command = '/keepalive';
  const request = { source: 'watchdog' as const, commands: [{ command, arg: null }] };
  const text = JSON.stringify({ answered: true, reason: null, usage: {
    input_tokens: 41, cache_read_input_tokens: 130700, cache_creation_input_tokens: 4, output_tokens: 4,
  } });
  const queue = async () => {
    const { id } = enqueue(dir, request) as { id: string };
    expect(await call(wd, 'claim')).toMatchObject({ decision: 'run', id });
    return id;
  };
  const id = await queue();
  const payload = JSON.stringify({ id, legs: [{ command, status: 'ok', text }] });
  await Promise.all([call(wd, 'finalize', payload), call(wd, 'finalize', payload)]);
  // A failed fork with usage is billed; one without usage and a skipped leg are not.
  const failedId = await queue();
  await call(wd, 'finalize', JSON.stringify({ id: failedId, legs: [{ command, status: 'failed', text }] }));
  for (const leg of [{ status: 'failed', text: 'nothing-to-fork' }, { status: 'skipped', text }]) {
    const id = await queue();
    await call(wd, 'finalize', JSON.stringify({ id, legs: [{ command, ...leg }] }));
  }
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows).toHaveLength(5);
  expect(rows[4]).toMatchObject({ keepalive_id: failedId, cache_read_tokens: 130700 });
  const row = rows[3];
  expect(row).toMatchObject({
    source: 'keepalive', bucket: 'duties', attribution: 'source', keepalive: true, keepalive_id: id,
    model: 'claude-sonnet-5-5', input_tokens: 41, cache_read_tokens: 130700, cache_write_tokens: 4, output_tokens: 4,
    total_tokens: 130749,
  });
  expect(row).not.toHaveProperty('cc_session_id');
  expect(row).not.toHaveProperty('observed_at');
  expect(row.estimated_cost_usd).toBeCloseTo(0.013202, 7);
  const index = readCostIndex(costIndexPath(dir));
  const total = { cost: row.estimated_cost_usd + rows[4].estimated_cost_usd, tokens: row.total_tokens + rows[4].total_tokens };
  expect(index.by_source.keepalive).toEqual(total);
  expect(Object.values(index.by_week)).toEqual([total]);
});

test('missing hermit directory is a no-op for all verbs', async () => {
  const { wd } = fixture();
  for (const verb of ['intake', 'loaded', 'claim', 'recover', 'finalize']) {
    expect(await call(wd, verb, '', 'resident', { AGENT_DIR: path.join(wd.dir, 'absent') })).toEqual({ decision: 'pass' });
  }
  expect(fs.existsSync(path.join(wd.dir, 'absent'))).toBe(false);
});

async function claimed(wd: Workdir, dir: string, commands: { command: string; arg: string | null }[] = [{ command: '/effort', arg: 'low' }]) {
  const { id } = enqueue(dir, chat(commands)) as { id: string };
  await call(wd, 'claim');
  return id;
}

test('failed and unknown outcomes write no state; ok clear leaves the reset to SessionStart', async () => {
  const { wd, dir } = fixture();
  const runtimePath = path.join(dir, 'state/runtime.json');
  const before = fs.readFileSync(runtimePath, 'utf8');
  for (const status of ['failed', 'unknown', 'ok']) {
    const id = await claimed(wd, dir, [{ command: status === 'ok' ? '/clear' : '/model', arg: status === 'ok' ? null : 'x' }]);
    expect(await call(wd, 'finalize', JSON.stringify({ id, legs: [{ command: status === 'ok' ? '/clear' : '/model', status, text: '' }] }), 'resident', { HERMIT_TELEGRAM_API_URL: 'http://127.0.0.1:9' })).toBeDefined();
    expect(fs.readFileSync(runtimePath, 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(dir, 'state/harness-switch-verify.json'))).toBe(false);
  }
});

for (const command of ['/model', '/effort']) {
  test(`${command} ok records observed completion`, async () => {
    const { wd, dir } = fixture();
    const id = await claimed(wd, dir, [{ command, arg: 'target' }]);
    await call(wd, 'finalize', JSON.stringify({ id, legs: [{ command, status: 'ok', text: 'Observed success' }] }), 'resident', { HERMIT_TELEGRAM_API_URL: 'http://127.0.0.1:9' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'state/harness-switch-verify.json'), 'utf8'))).toMatchObject({ command, arg: 'target', by: 'u1' });
    expect(outcomeStatus(readOutcome(dir, id)!)).toBe('ok');
  });
}

test('finalize sends the observed result once on Telegram', async () => {
  const { wd, dir } = fixture();
  const stub = startHttpStub();
  try {
    const channelDir = path.join(wd.dir, '.claude.local/channels/telegram');
    fs.mkdirSync(channelDir, { recursive: true });
    fs.writeFileSync(path.join(channelDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
    const id = await claimed(wd, dir, [{ command: '/advisor', arg: 'opus' }]);
    const result = await call(wd, 'finalize', JSON.stringify({ id, legs: [{ command: '/advisor', status: 'ok', text: 'Advisor set to Opus' }] }), 'resident', { HERMIT_TELEGRAM_API_URL: stub.url });
    expect(result.decision).toBe('ok');
    expect(stub.requests.length).toBe(1);
    expect(JSON.stringify(stub.requests[0])).toContain('Advisor set to Opus');
  } finally { stub.stop(); }
});

test('shutdown refusal and a failed reply return a relay outcome', async () => {
  const { wd, dir } = fixture({ shutdown_requested_at: new Date().toISOString() });
  const result = await call(wd, 'intake', envelope('!clear'));
  expect(result.decision).toBe('refuse');
  expect((await call(wd, 'finalize', JSON.stringify(result))).decision).toBe('send_failed');
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('intake refuses during a lifecycle transition', async () => {
  const { wd } = fixture({ transition: 'restart' });
  const result = await call(wd, 'intake', envelope('!clear'));
  expect(result.decision).toBe('refuse');
  expect(result.reply_to).toEqual({ source: 'telegram', chat_id: '12345' });
});

test('doctor relay writes the reply target and a failed start clears it', async () => {
  const { wd, dir } = fixture();
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), operator_profile: 'non-technical',
    channels: { telegram: { enabled: true, allowed_users: ['u1'], operators: ['u1'], default_chat_id: '12345' } } }));
  expect((await call(wd, 'intake', envelope('!doctor'))).decision).toBe('queued');
  const request = await call(wd, 'claim');
  expect(request).toMatchObject({ decision: 'run', commands: [{ command: '/doctor', arg: null }], reply_to: { source: 'telegram', chat_id: '12345' } });
  // The mod relays only the entry's id, source and commands.
  expect(await call(wd, 'relay', JSON.stringify({ id: request.id, source: request.source, commands: request.commands }))).toEqual({ decision: 'ok' });
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'state/pending-skill-relay.json'), 'utf8')))
    .toMatchObject({ command: '/doctor', arg: null, reply_to: { source: 'telegram', chat_id: '12345' } });
  await call(wd, 'finalize', JSON.stringify({ id: request.id, legs: [{ command: '/doctor', status: 'failed', text: 'no command' }] }), 'resident', { HERMIT_TELEGRAM_API_URL: 'http://127.0.0.1:9' });
  expect(fs.existsSync(path.join(dir, 'state/pending-skill-relay.json'))).toBe(false);
});

test('threaded harness requests preserve their reply target through finalize and shutdown', async () => {
  const { wd, dir } = fixture();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { custom: {
    allowed_users: ['U1'], send_script: 'send.sh', attributes: { thread_id: 'thread_ts' },
  } } })));
  fs.writeFileSync(path.join(wd.dir, 'send.sh'), '#!/bin/sh\ncat > reply.out\nprintf "%s" "$HERMIT_THREAD_ID" > thread.out\n', { mode: 0o755 });
  const prompt = '<channel source="custom" chat_id="C1" user_id="U1" thread_ts="T1">!model sonnet</channel>';
  expect((await call(wd, 'intake', prompt)).decision).toBe('queued');
  const request = await call(wd, 'claim');
  expect(request.reply_to).toEqual({ source: 'custom', chat_id: 'C1', thread: 'T1' });
  expect(await call(wd, 'finalize', JSON.stringify({ id: request.id, legs: [{ command: '/model', status: 'failed', text: 'no' }] }))).toEqual({ decision: 'ok' });
  expect(fs.readFileSync(path.join(wd.dir, 'thread.out'), 'utf8')).toBe('T1');
  setRuntime(dir, { shutdown_requested_at: new Date().toISOString() });
  const refused = await call(wd, 'intake', prompt);
  expect(refused.decision).toBe('refuse');
  expect(refused.reply_to).toEqual(request.reply_to);
});

// --- Configured shutdown skill ---

function withShutdownSkill(dir: string, skill: string) {
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(configPath, 'utf8')), shutdown_skill: skill }));
}

test('a stop request may carry an unnamespaced configured shutdown skill', () => {
  const { dir } = fixture();
  withShutdownSkill(dir, '/session-close now');
  expect(enqueue(dir, { source: 'stop', purpose: 'stop', commands: [parseSkill('/session-close now')] }).status).toBe('queued');
});

test('/exit stays rejected for terminal and update', () => {
  const { dir } = fixture();
  withShutdownSkill(dir, '/exit');
  for (const source of ['terminal', 'update'] as const) {
    expect(() => enqueue(dir, { source, commands: [{ command: '/exit', arg: null }] })).toThrow('invalid_command');
  }
});

test('a stop request differing from the configured shutdown skill is rejected', () => {
  const { dir } = fixture();
  withShutdownSkill(dir, '/session-close now');
  for (const command of [{ command: '/session-close', arg: null }, { command: '/exit', arg: null }, { command: '/session-close', arg: 'later' }]) {
    expect(() => enqueue(dir, { source: 'stop', purpose: 'stop', commands: [command] })).toThrow('invalid_command');
  }
  withShutdownSkill(dir, '/session-close \u0007');
  expect(() => enqueue(dir, { source: 'stop', purpose: 'stop', commands: [parseSkill('/session-close \u0007')] })).toThrow('invalid_command');
});

// --- Requests the queue settles without running ---

const replyTo = { source: 'telegram', chat_id: '12345' };

test('claim and recover return the settled requests that await a chat reply', () => {
  const { dir } = fixture();
  const expired = enqueue(dir, chat(), Date.now() - 2 * 3600_000) as { id: string };
  const stale = enqueue(dir, { source: 'watchdog', commands: [{ command: '/clear', arg: null }], session_id: 'old', reply_to: replyTo }) as { id: string };
  enqueue(dir, { source: 'watchdog', commands: [{ command: '/clear', arg: null }], session_id: 'old' });
  let unanswered: Unanswered[] = [];
  expect(claim(dir, 'resident', VERSION, { unanswered })).toBeNull();
  expect(unanswered.map(u => [u.entry.id, u.legs[0].text])).toEqual([[expired.id, 'expired'], [stale.id, 'stale_session']]);

  const stopped = enqueue(dir, chat()) as { id: string };
  setRuntime(dir, { shutdown_requested_at: new Date().toISOString() });
  unanswered = [];
  claim(dir, 'resident', VERSION, { unanswered });
  expect(unanswered.map(u => [u.entry.id, u.legs[0].text])).toEqual([[stopped.id, 'shutdown']]);

  inflight(dir, { commands: [{ command: '/effort', arg: 'low' }], reply_to: replyTo });
  unanswered = [];
  expect(recover(dir, VERSION, Date.now(), unanswered)).toBeNull();
  expect(unanswered.map(u => [u.entry.id, u.legs[0].text])).toEqual([['r1', 'worker_lost']]);
});

function customChannel(wd: Workdir, dir: string, script = '#!/bin/sh\ncat >> reply.out\necho >> reply.out\n') {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { custom: { allowed_users: ['U1'], send_script: 'send.sh' } } })));
  fs.writeFileSync(path.join(wd.dir, 'send.sh'), script, { mode: 0o755 });
  pinFixtureScript(wd.dir, 'send.sh', 'send');
}
const customChat = () => ({ ...chat(), reply_to: { source: 'custom', chat_id: 'C1' } });

test('bridge claim answers expired, stale-session and shutdown requests after the lock', async () => {
  const { wd, dir } = fixture();
  customChannel(wd, dir);
  enqueue(dir, customChat(), Date.now() - 2 * 3600_000);
  enqueue(dir, { source: 'watchdog', commands: [{ command: '/clear', arg: null }], session_id: 'old', reply_to: { source: 'custom', chat_id: 'C1' } });
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass' });
  enqueue(dir, customChat());
  setRuntime(dir, { shutdown_requested_at: new Date().toISOString() });
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass' });
  const replies = fs.readFileSync(path.join(wd.dir, 'reply.out'), 'utf8');
  expect(replies).toContain('/effort low: skipped (expired)');
  expect(replies).toContain('/clear: outcome unknown (stale_session)');
  expect(replies).toContain('/effort low: outcome unknown (shutdown)');
  expect(fs.existsSync(path.join(dir, 'state/.harness-queue.lock'))).toBe(false);
});

test('bridge recover answers a lost request, and a failed send returns a relay', async () => {
  const { wd, dir } = fixture();
  customChannel(wd, dir);
  inflight(dir, { commands: [{ command: '/effort', arg: 'low' }], reply_to: { source: 'custom', chat_id: 'C1' } });
  expect(await call(wd, 'recover')).toEqual({ decision: 'pass' });
  expect(fs.readFileSync(path.join(wd.dir, 'reply.out'), 'utf8')).toContain('/effort low: outcome unknown (worker_lost)');
  customChannel(wd, dir, '#!/bin/sh\nexit 1\n');
  enqueue(dir, customChat(), Date.now() - 2 * 3600_000);
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass', relays: [{ text: '/effort low: skipped (expired)', reply_to: { source: 'custom', chat_id: 'C1' } }] });
});

test('a stale final reply for an expired command returns one model relay with its original target', async () => {
  const { wd, dir } = fixture();
  // The sender exits 1 on stale_reply without retrying or dropping the target.
  customChannel(wd, dir, '#!/bin/sh\ncat >/dev/null\necho "$HERMIT_CHAT_ID:$HERMIT_REPLY_TO:$HERMIT_FINAL" >> attempts\nexit 1\n');
  const reply_to = { ...customChat().reply_to, message_id: 'old' };
  enqueue(dir, { ...customChat(), reply_to }, Date.now() - 2 * 3600_000);
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass', relays: [{ text: '/effort low: skipped (expired)', reply_to }] });
  expect(await call(wd, 'claim')).toEqual({ decision: 'pass' });
  expect(fs.readFileSync(path.join(wd.dir, 'attempts'), 'utf8')).toBe('C1:old:1\n');
});

test('leg reasons are snake_case tokens; the text stays the human detail', () => {
  expect(legReason({ command: '/x', status: 'skipped', text: 'not run' })).toBe('not_run');
  expect(legReason({ command: '/x', status: 'unknown', text: 'deadline reached' })).toBe('deadline');
  expect(legReason({ command: '/x', status: 'failed', text: 'Failed to reload' })).toBe('rejected');
  expect(legReason({ command: '/x', status: 'skipped', text: 'execution-not-idle' })).toBe('execution_not_idle');
  for (const token of ['expired', 'stale_session', 'shutdown', 'worker_lost']) expect(legReason({ command: '/x', status: 'unknown', text: token })).toBe(token);
});

test('upgrade purpose is pending while queued and in flight, until finalized', () => {
  const { dir } = fixture();
  expect(pendingPurpose(dir, 'upgrade')).toBeNull();
  const request = { source: 'terminal' as const, purpose: 'upgrade', commands: [{ command: '/reload-plugins', arg: null }] };
  const first = enqueue(dir, request) as { status: 'queued'; id: string };
  expect(pendingPurpose(dir, 'upgrade')?.id).toBe(first.id);
  expect(enqueue(dir, request)).toEqual(first);
  expect(claim(dir, 'resident', VERSION)?.id).toBe(first.id);
  expect(pendingPurpose(dir, 'upgrade')?.id).toBe(first.id);
  expect(enqueue(dir, request)).toEqual(first);
  finalize(dir, first.id, { legs: [{ command: '/reload-plugins', status: 'ok', text: 'reloaded' }] });
  expect(pendingPurpose(dir, 'upgrade')).toBeNull();
});

function queueRecovery(dir: string, now = Date.now()) {
  const { markUnfinished } = require('../scripts/lib/channel-recovery');
  markUnfinished(dir, 'telegram:12345', new Date(now).toISOString());
  return enqueue(dir, { source: 'recovery', purpose: 'channel-recover:telegram:12345', commands: [{ command: '/hermitd:channel-responder', arg: 'recover telegram:12345' }] }, now) as { id: string };
}

for (const scenario of ['paused', 'live', 'older', 'finished', 'session', 'logging-off', 'muted'] as const) {
  test(`recovery claim checks ${scenario}`, () => {
    const { dir } = fixture();
    const now = Date.now();
    const queued = queueRecovery(dir, now);
    if (scenario === 'paused') fs.writeFileSync(path.join(dir, 'state/pause.json'), JSON.stringify({ paused: true, reason: 'operator' }));
    if (scenario === 'live' || scenario === 'older') fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', cc_session_id: 'resident', at: new Date(now - 1000).toISOString() }));
    if (scenario === 'finished') fs.unlinkSync(path.join(dir, 'state/channel-unfinished.json'));
    if (scenario === 'logging-off') fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { telegram: { log_chats: false } } })));
    if (scenario === 'muted') {
      const { mutateTask } = require('../scripts/lib/tasks');
      mutateTask(dir, 'open', undefined, { owner: 'resident', requester: 'telegram:u1', conversation: 'telegram:12345', title: 'Work', done: 'Done', muted: 'true' }, '');
    }
    const result = claim(dir, scenario === 'session' ? 'next' : 'resident', VERSION,
      scenario === 'older' ? { lastTurnCompleteAt: now } : {}, now);
    if (scenario === 'older') {
      expect(result?.id).toBe(queued.id);
      const store = JSON.parse(fs.readFileSync(path.join(dir, 'state/channel-unfinished.json'), 'utf8'));
      expect(store['telegram:12345']).toMatchObject({ attempts: 1, last_attempt_at: new Date(now).toISOString() });
    } else {
      expect(result).toBeNull();
      if (scenario === 'paused' || scenario === 'live') expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
      else expect(readOutcome(dir, queued.id)?.legs[0]).toMatchObject({ status: scenario === 'session' ? 'unknown' : 'skipped', text: scenario === 'session' ? 'stale_session' : 'nothing_unfinished' });
    }
  });
}

test('shared reconcile bridge keeps its marker until every producer is done and dedupes requests', async () => {
  const { dir, wd } = fixture();
  queueRecovery(dir);
  const marker = path.join(dir, 'state/recovery-pending');
  fs.writeFileSync(marker, '');
  expect(await call(wd, 'reconcile')).toMatchObject({ decision: 'ok', pending: true });
  expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
  expect(fs.existsSync(marker)).toBe(true);
  fs.unlinkSync(path.join(dir, 'state/channel-unfinished.json'));
  expect(await call(wd, 'reconcile')).toMatchObject({ decision: 'ok', pending: false });
  expect(fs.existsSync(marker)).toBe(false);
});


test('recovery never treats a long-running in-flight turn as completed without a mod boundary', () => {
  const { dir } = fixture();
  const now = Date.now();
  queueRecovery(dir, now);
  const at = now - 2 * 3600000;
  fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', cc_session_id: 'resident', at: new Date(at).toISOString() }));
  expect(claim(dir, 'resident', VERSION, {}, now)).toBeNull();
  expect(claim(dir, 'resident', VERSION, { lastTurnCompleteAt: at - 1 }, now)).toBeNull();
  expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
  expect(claim(dir, 'resident', VERSION, { lastTurnCompleteAt: at + 1 }, now)?.source).toBe('recovery');
});

import { markStarted, readUnfinished, stampInterrupted, clearEntries } from '../scripts/lib/routines/unfinished';
import { pinFixtureScript } from './helpers/script-pins';
import { upgraded } from './helpers/access';
for (const scenario of ['ready', 'gone', 'live', 'paused', 'skill', 'disabled', 'unknown']) {
  test(`routine recovery claim checks ${scenario}`, () => {
    const { dir } = fixture();
    const now = Date.now();
    const mark = new Date(now - 1000).toISOString();
    const key = `r@${mark}`;
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: [{ id: 'r', skill: scenario === 'skill' ? 'changed' : 'test:run',
      enabled: scenario !== 'disabled' }] })));
    markStarted(dir, { routine_id: 'r', skill: 'test:run', mark, started_at: mark, delivery: 'monitor', session_id: 'old' });
    stampInterrupted(dir, 'unclean');
    if (scenario === 'gone') clearEntries(dir, () => true);
    if (scenario === 'paused') fs.writeFileSync(path.join(dir, 'state/pause.json'), JSON.stringify({ paused: true, reason: 'operator' }));
    if (scenario === 'live') fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', cc_session_id: 'resident', at: new Date(now).toISOString() }));
    const purpose = (scenario === 'unknown' ? 'unknown:' : 'routine-lost:') + key;
    const queued = enqueue(dir, { source: 'recovery', purpose, commands: [{ command: '/hermitd:hermit-routines', arg: `lost ${key} unclean` }] }, now) as { id: string };
    const result = claim(dir, 'resident', VERSION, {}, now);
    if (scenario === 'ready') {
      expect(result?.id).toBe(queued.id);
      expect(readUnfinished(dir)[key].state).toBe('unfinished');
    } else {
      expect(result).toBeNull();
      if (scenario === 'live' || scenario === 'paused') expect(listing(dir, QUEUE_DIR)).toHaveLength(1);
      else expect(readOutcome(dir, queued.id)?.legs[0]).toMatchObject({ status: 'skipped', text: 'nothing_unfinished' });
    }
  });
}


test('park refuses mismatched sessions and malformed events without falling through to pass', async () => {
  const { wd } = fixture();
  for (const [session, payload] of [['guest', '{"event":"check"}'], ['resident', '{bad'], ['resident', '{}']]) {
    expect(await call(wd, 'park', payload, session)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('approval check failed') });
  }
});

test('park shows a typed turn its prompt, gives a chat sender 60 seconds and refuses everything else', async () => {
  const { wd, dir } = fixture();
  const save = (channels: object, grants = {}) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...upgraded({ channels }), grants }));
  const custom = { state_dir: path.join(wd.dir, 'channel'), allowed_users: ['member'] };
  save({ custom });
  fs.mkdirSync(path.join(wd.dir, 'channel'), { recursive: true });
  const pair = (allowFrom: string[]) => fs.writeFileSync(path.join(wd.dir, 'channel/access.json'), JSON.stringify({ allowFrom }));
  pair(['admin']);
  const { transcriptDirFor } = await import('../scripts/lib/cc-compat');
  const configDir = path.join(wd.dir, 'claude');
  setRuntime(dir, { config_dir: configDir });
  const transcripts = transcriptDirFor(wd.dir, configDir);
  fs.mkdirSync(transcripts, { recursive: true });
  const park = async (text: string, origin: string, event = 'check') => {
    fs.writeFileSync(path.join(transcripts, 'resident.jsonl'), JSON.stringify({ type: 'user', origin: { kind: origin }, message: { content: text } }) + '\n');
    return call(wd, 'park', JSON.stringify({ event, tool: 'Bash' }));
  };
  const from = (user: string) => `<channel source="custom" chat_id="group" user_id="${user}">run it</channel>`;
  for (const [text, origin, check, prompt] of [
    ['typed', 'human', 'pass', 'pass'],
    [from('member'), 'channel', 'pass', 'decline'],
    [from('stranger'), 'channel', 'deny', 'deny'],
    [from('member'), 'peer', 'deny', 'deny'],
    ['wake', 'plugin', 'deny', 'deny'],
  ]) {
    expect((await park(text, origin)).decision).toBe(check);
    const reply = await park(text, origin, 'prompt');
    expect(reply.decision).toBe(prompt);
    if (prompt === 'decline') expect(reply.after_seconds).toBe(60);
  }
  save({ custom }, { 'work:permission-prompt': ['custom:admin'] });
  expect((await park(from('member'), 'channel')).decision).toBe('deny');
  save({ custom });
  pair([]);
  const { decision, reason } = await park(from('member'), 'channel');
  expect(decision).toBe('deny');
  expect(reason).toContain('no one can approve it from chat');
});

test('a refused step is saved as a question whose yes only starts it again, and only where Allow / Deny can arrive', () => {
  const saved = (text: string) => decodeDecision(/--decision '([^']+)'/.exec(text)![1]);
  const chat = approvalReason({ tool: 'Bash', chat: 'custom:group', tried: true, relay: true });
  expect(chat).toContain('nobody answered its permission prompt in time');
  expect(chat).toContain('offer once to save the request');
  expect(chat).toContain("--conversation 'custom:group'");
  expect(saved(chat)).toMatchObject({ purpose: 'input', authority: 'admin', rights: ['work:permission-prompt'], closes_on: ['no'] });
  const routine = approvalReason({ tool: 'Bash', chat: null, tried: false, relay: true });
  expect(routine).not.toContain('offer once');
  expect(routine).not.toContain('--conversation');
  expect(saved(routine)).toMatchObject({ authority: 'admin', rights: ['work:permission-prompt'] });
  for (const chat of ['custom:group', null]) {
    const nobody = approvalReason({ tool: 'Bash', chat, tried: false, relay: false });
    expect(nobody).not.toContain('task open');
    expect(nobody).toContain('Send one maintainer notice');
  }
  expect(approvalReason({ tool: 'AskUserQuestion', chat: null, tried: false, relay: true })).not.toContain('task open');
});

test('turn-end idles an interrupted resident turn and ignores other sessions', async () => {
  const { wd, dir } = fixture();
  const execution = () => JSON.parse(fs.readFileSync(path.join(dir, 'state/execution.json'), 'utf8'));
  const at = Date.now();
  fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', turn_id: 't', at: new Date(at - 1000).toISOString(), source: null, cc_session_id: 'resident', reason: null }));
  expect(await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }), 'guest')).toEqual({ decision: 'pass' });
  expect(execution().state).toBe('in_flight');
  expect(await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }))).toEqual({ decision: 'ok' });
  expect(execution()).toMatchObject({ state: 'idle', reason: 'aborted', turn_id: 't' });
});

test('turn-end clears the open operator turn only when it ends the turn', async () => {
  const { wd, dir } = fixture();
  const marker = path.join(dir, 'state/operator-turn-open.json');
  const at = Date.now();
  const stamp = (offset: number) => fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', turn_id: 't', at: new Date(at + offset).toISOString(), source: null, cc_session_id: 'resident', reason: null }));
  // The next prompt already stamped its turn: the late report changes nothing.
  stamp(50);
  fs.writeFileSync(marker, JSON.stringify({ at: new Date(at + 50).toISOString() }));
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(fs.existsSync(marker)).toBe(true);
  // The next prompt opened its marker after the turn-end check passed: the marker stays.
  stamp(-1000);
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(fs.existsSync(marker)).toBe(true);
  stamp(-1000);
  fs.writeFileSync(marker, JSON.stringify({ at: new Date(at - 1000).toISOString() }));
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(fs.existsSync(marker)).toBe(false);
});

test('turn-end restarts the quiet clock only when it closes an operator turn', async () => {
  const { wd, dir } = fixture();
  const lastAction = path.join(dir, 'state/last-operator-action.json');
  const at = Date.now();
  const stamp = () => fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', turn_id: 't', at: new Date(at - 1000).toISOString(), source: null, cc_session_id: 'resident', reason: null }));
  // An interrupted routine or heartbeat turn opened no marker: it is not operator activity.
  stamp();
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(fs.existsSync(lastAction)).toBe(false);
  stamp();
  fs.writeFileSync(path.join(dir, 'state/operator-turn-open.json'), JSON.stringify({ at: new Date(at - 1000).toISOString() }));
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(Date.parse(JSON.parse(fs.readFileSync(lastAction, 'utf8')).at)).toBe(at);
  // A prompt recorded after the interrupt (a chat command the mod took in) keeps its later stamp.
  stamp();
  fs.writeFileSync(path.join(dir, 'state/operator-turn-open.json'), JSON.stringify({ at: new Date(at - 1000).toISOString() }));
  fs.writeFileSync(lastAction, JSON.stringify({ at: new Date(at + 500).toISOString() }));
  await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
  expect(Date.parse(JSON.parse(fs.readFileSync(lastAction, 'utf8')).at)).toBe(at + 500);
});

test('chat command intake routes directly, enforces readiness and validates arguments', async () => {
  const { wd, dir } = fixture();
  const file = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.chat_commands = { issues: {} };
  fs.writeFileSync(file, JSON.stringify(upgraded(config)));
  const added = await call(wd, 'intake', envelope('!issues'));
  expect(added).toMatchObject({ decision: 'chat', command: '/issues', args: null });
  // Only a core-routed built-in carries the flag the mod exempts.
  expect(added.builtin).toBeUndefined();
  expect(await call(wd, 'intake', envelope('!issues hello'))).toMatchObject({ decision: 'chat', args: 'hello' });
  expect((await call(wd, 'intake', envelope(`!issues ${'x'.repeat(513)}`))).reason).toContain('512');
  expect((await call(wd, 'intake', envelope('!issues a\nb'))).reason).toContain('one line');
  expect((await call(wd, 'intake', envelope('!issues', 'stranger'))).decision).toBe('pass');
  fs.unlinkSync(path.join(dir, 'state/harness-mod-loaded.json'));
  expect((await call(wd, 'intake', envelope('!issues'))).reason).toContain('has not loaded');
  fs.writeFileSync(path.join(dir, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident', queue: QUEUE_PROTOCOL }));
  setRuntime(dir, { shutdown_requested_at: new Date().toISOString() });
  expect((await call(wd, 'intake', envelope('!issues'))).reason).toContain('shutting down');
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('!context replies on the resident text path and !reload-plugins queues', async () => {
  const { wd, dir } = fixture();
  expect(await call(wd, 'intake', envelope('!context'))).toEqual({ decision: 'chat', command: '/context', args: null, reply_to: { source: 'telegram', chat_id: '12345' }, builtin: true });
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
  expect((await call(wd, 'intake', envelope('!reload-plugins'))).decision).toBe('queued');
  expect(claim(dir, 'resident', VERSION)?.commands).toEqual([{ command: '/reload-plugins', arg: null }]);
});

test('!mcp queues a named action, answers usage otherwise and gates channel servers', async () => {
  const { wd, dir } = fixture();
  const file = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.channels.telegram.allowed_users = ['u1', 'u2'];
  config.channels.chat = { plugin: 'Discord', allowed_users: ['u1'] };
  config.channels.off = { enabled: false, allowed_users: ['u1'] };
  fs.writeFileSync(file, JSON.stringify(config));
  const intake = (body: string, user = 'u1') => call(wd, 'intake', envelope(body, user));
  for (const body of ['!mcp', '!mcp reconnect', '!mcp list github']) {
    expect(await intake(body)).toEqual({ decision: 'refuse', reason: expect.stringContaining('Usage: !mcp reconnect <server>'), reply_to: { source: 'telegram', chat_id: '12345' } });
  }
  for (const server of ['plugin:telegram:telegram', 'plugin:discord:discord']) {
    const refused = await intake(`!mcp disable ${server}`);
    expect(refused.decision).toBe('refuse');
    expect(refused.reason).toContain(`"${server}" carries a chat channel`);
  }
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
  // A member is refused by access before any usage text.
  expect((await intake('!mcp', 'u2')).decision).toBe('pass');
  const member = await runPromptPipelineText(dir, envelope('!mcp', 'u2'));
  expect(member).toContain('!mcp refused: it is open only to operators.');
  expect(member).not.toContain('Usage');
  for (const body of ['!mcp reconnect plugin:telegram:telegram', '!mcp enable plugin:telegram:telegram', '!mcp disable github',
    '!mcp disable plugin:off:off', '!mcp disable claude.ai Slack']) {
    expect((await intake(body)).decision).toBe('queued');
  }
  config.channel_mcp_gate = false;
  fs.writeFileSync(file, JSON.stringify(config));
  expect((await intake('!mcp disable plugin:telegram:telegram')).decision).toBe('queued');
  expect(fs.readdirSync(path.join(dir, 'state', QUEUE_DIR)).map(name => JSON.parse(fs.readFileSync(path.join(dir, 'state', QUEUE_DIR, name), 'utf8')).commands[0].arg).sort())
    .toEqual(['disable claude.ai Slack', 'disable github', 'disable plugin:off:off', 'disable plugin:telegram:telegram', 'enable plugin:telegram:telegram', 'reconnect plugin:telegram:telegram']);
});

async function runPromptPipelineText(dir: string, prompt: string): Promise<string> {
  const { runPromptPipeline } = await import('../scripts/user-prompt-pipeline');
  let out = '';
  await runPromptPipeline(JSON.stringify({ prompt, session_id: 'resident' }), false, { dir, write: (text: string) => { out += text; } });
  return out;
}

test('helper chat forwarding uses its own task handoff, cloud binding, or name', async () => {
  const { wd, dir } = fixture();
  const file = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.chat_commands = { issues: { session: 'helper' }, hidden: { session: 'helper', enabled: false } };
  config.channels.telegram.attributes = { thread_id: 'message_thread_id' };
  fs.writeFileSync(file, JSON.stringify(upgraded(config)));
  expect(seedTask(dir, 'open', undefined, ['--title', 'Review result', '--done', 'Result verified', '--owner', 'helper:review', '--requester', 'telegram:u1', '--conversation', 'telegram:12345~7']).id).toMatch(/^T-/);
  const { readTasks, encodeTask } = await import('../scripts/lib/tasks');
  const task = readTasks(dir)[0];
  const prompt = '<channel source="telegram" chat_id="12345" message_thread_id="7" user="u1" user_id="u1">!issues x</channel>';
  expect(await call(wd, 'intake', prompt)).toMatchObject({ decision: 'forward', to: 'review', helper: 'review', args: 'x' });
  task.body = task.body.replace('## Progress\n', '## Progress\n- Handed to helper review (12345678-aaaa-bbbb)\n');
  fs.writeFileSync(path.join(dir, 'tasks', `${task.id}.md`), encodeTask(task));
  expect(await call(wd, 'intake', prompt)).toMatchObject({ decision: 'forward', to: { sessionId: '12345678-aaaa-bbbb' } });
  fs.writeFileSync(path.join(dir, 'state/cloud-sessions.json'), JSON.stringify([{ task: task.id, helper: 'cloud-review' }]));
  expect(await call(wd, 'intake', prompt)).toMatchObject({ decision: 'forward', to: 'cloud-review' });
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('peer-name works for a guest and only the model fallback is bounded', async () => {
  const { wd, dir } = fixture({ peer_name: 'resident-name' });
  expect(await call(wd, 'peer-name', '', 'guest')).toEqual({ name: 'resident-name', commands: [] });
  const result = await call(wd, 'finalize', JSON.stringify({ reason: 'x'.repeat(5000), reply_to: { source: 'telegram', chat_id: '12345' } }));
  expect(result.decision).toBe('send_failed');
  expect(result.text).toBe('x'.repeat(4000) + '\nThe rest of this result was cut.');
  customChannel(wd, dir, '#!/bin/sh\ncat > reply.out\n');
  const reply_to = customChat().reply_to;
  for (const n of [10000, 17000]) {
    await call(wd, 'finalize', JSON.stringify({ reason: 'x'.repeat(n), reply_to }));
    expect(fs.readFileSync(path.join(wd.dir, 'reply.out'), 'utf8')).toBe(
      n === 10000 ? 'x'.repeat(n) : 'x'.repeat(16000) + '\nThe rest of this result was cut.');
  }
});

test('a sibling-only update queues its evolve run although the core stamp is current', async () => {
  const { wd, dir } = startUpgradeFixture({ _hermit_versions: { hermitd: VERSION } }, { session_pid: 4242, runtime_mode: 'tmux' });
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-1\n');
  const { attempt_id: id } = mint(dir, {
    source: 'update', targets: [{ plugin: 'hermitd', from: VERSION, to: VERSION }, { plugin: 'hermitd-feed', from: '1.0.0', to: '1.1.0' }],
  });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  await call(wd, 'loaded');
  expect(queuedUpgrades(dir)[0].commands).toEqual([{ command: '/hermitd:hermit-evolve', arg: `unattended ${id}` }]);
});

test('a member runs a script command only in the chat it is bound to', async () => {
  const { wd, dir } = fixture();
  const file = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.channels.telegram.allowed_users = ['u1', 'u2'];
  config.chat_commands = {
    issues: {},
    weather: { script: '.hermit/commands/weather', allow: ['operators', 'chat:telegram:12345'] },
    elsewhere: { script: '.hermit/commands/elsewhere', allow: ['operators', 'chat:telegram:999'] },
    unbound: { script: '.hermit/commands/unbound' },
  };
  fs.writeFileSync(file, JSON.stringify(upgraded(config)));
  expect(await call(wd, 'intake', envelope('!weather lisbon today', 'u2'))).toEqual({
    decision: 'script', name: 'weather', args: 'lisbon today', reply_to: { source: 'telegram', chat_id: '12345' },
  });
  for (const body of ['!elsewhere', '!unbound', '!issues']) expect((await call(wd, 'intake', envelope(body, 'u2'))).decision).not.toMatch(/^(script|chat)$/);
  expect((await call(wd, 'intake', envelope('!elsewhere'))).decision).toBe('script');
  expect(listing(dir, QUEUE_DIR)).toEqual([]);
});

test('queued chat commands retain the inbound message id through claim', async () => {
  const { wd, dir } = fixture();
  await call(wd, 'intake', envelope('!model sonnet').replace('<channel ', '<channel message_id="M1" '));
  expect(claim(dir, 'resident', VERSION)?.reply_to).toEqual({ source: 'telegram', chat_id: '12345', message_id: 'M1' });
});

test('finalize, recovery and script replies target the prompt', async () => {
  const { wd, dir } = fixture();
  customChannel(wd, dir, '#!/bin/sh\ncat >/dev/null\necho "$HERMIT_REPLY_TO:$HERMIT_FINAL" >> env.out\n');
  const reply_to = { ...customChat().reply_to, message_id: 'M1' };
  await call(wd, 'finalize', JSON.stringify({ reply_to, reason: 'done' }));
  enqueue(dir, { ...customChat(), reply_to }, Date.now() - 2 * 3600_000);
  await call(wd, 'claim');
  const file = path.join(dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.chat_commands = { weather: { script: 'weather.sh' } };
  fs.writeFileSync(file, JSON.stringify(upgraded(config)));
  fs.writeFileSync(path.join(wd.dir, 'weather.sh'), '#!/bin/sh\necho clear\n', { mode: 0o755 });
  const request = JSON.stringify({ name: 'weather', reply_to });
  await call(wd, 'command-run', request);
  pinFixtureScript(wd.dir, 'weather.sh', 'command');
  expect(await call(wd, 'command-run', request)).toEqual({ decision: 'ok', outcome: 'ran' });
  expect(fs.readFileSync(path.join(wd.dir, 'env.out'), 'utf8').trim().split('\n'))
    .toEqual(['M1:1', 'M1:1', 'M1:', 'M1:1', 'M1:1']);
});

test('partial delivery does not repeat the result through the model', async () => {
  const { wd } = fixture();
  const channelDir = path.join(wd.dir, '.claude.local/channels/telegram');
  fs.mkdirSync(channelDir, { recursive: true });
  fs.writeFileSync(path.join(channelDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  let calls = 0;
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: ++calls === 1 }, { status: calls === 1 ? 200 : 400 }) });
  try {
    expect(await call(wd, 'finalize', JSON.stringify({ reason: 'x'.repeat(10000), reply_to: chat().reply_to }),
      'resident', { HERMIT_TELEGRAM_API_URL: server.url.origin })).toEqual({ decision: 'ok' });
    expect(calls).toBe(2);
  } finally { server.stop(true); }
});

test('bridge payloads bound escaped Unicode results before spawning the sender', async () => {
  // The host runs the mod suite separately. Exercise its pure encoder here too.
  const { resultPayload } = await import(path.resolve(import.meta.dir, '../mod/register.ts'));
  const reply_to = customChat().reply_to;
  const reason = '😀"\n'.repeat(30000);
  const payload = resultPayload({ reply_to, reason });
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(100000);
  const bounded = JSON.parse(payload);
  expect(bounded.truncated).toBe(true);
  expect(reason.startsWith(bounded.reason)).toBe(true);
  expect(bounded.reason).not.toMatch(/[\uD800-\uDBFF]$/);
  const { wd, dir } = fixture();
  customChannel(wd, dir, '#!/bin/sh\ncat > reply.out\n');
  expect(await call(wd, 'finalize', payload)).toEqual({ decision: 'ok' });
  expect(fs.readFileSync(path.join(wd.dir, 'reply.out'), 'utf8')).toEndWith('The rest of this result was cut.');
});

import { stampUpdateInterruption } from '../scripts/lib/routines/unfinished';
for (const delivery of ['monitor', 'cron-create']) {
  for (const scenario of ['late Esc', 'new run', 'chat during run']) test(`${delivery}: update after ${scenario}`, async () => {
    const { wd, dir } = fixture();
    const at = Date.now() - 1000;
    const mark = new Date(at).toISOString();
    const later = new Date(at + 1).toISOString();
    const start = (time: string) => markStarted(dir, {
      routine_id: 'r', skill: 'test:run', session_id: 'resident', delivery, mark: time, started_at: time,
    });
    start(mark);
    const execution = { state: 'in_flight', cc_session_id: 'resident', at: later, source: 'channel:example' };
    const file = path.join(dir, 'state/execution.json');
    fs.writeFileSync(file, JSON.stringify(execution));
    if (scenario === 'new run') start(later);
    if (scenario !== 'chat during run') {
      await call(wd, 'turn-end', JSON.stringify({ at, reason: 'aborted' }));
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(execution);
      expect(readUnfinished(dir)[`r@${mark}`]).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'state/routine-metrics.jsonl'), 'utf8'))).toMatchObject({
        event: 'failed-interrupted', detail: 'aborted:-',
      });
    }
    stampUpdateInterruption(path.join(dir, 'state'));
    stampInterrupted(dir, 'planned');
    if (scenario === 'late Esc') expect(readUnfinished(dir)).toEqual({});
    else expect(Object.values(readUnfinished(dir))).toEqual([expect.objectContaining({
      mark: scenario === 'new run' ? later : mark, state: 'unfinished', cause: 'update',
    })]);
  });
}

test("only a mod whose code names the usage-limit menu is left to answer it", async () => {
  const { answersLimitMenu } = await import(path.resolve(import.meta.dir, '../mod/register.ts'));
  const $ = { process: { run: async (argv: string[]) => ({ exitCode: Bun.spawnSync(argv).exitCode }) } };
  const root = fixture().wd.dir;
  const answers = () => answersLimitMenu($, { root, uses: { events: ['command.run'] } });
  fs.writeFileSync(path.join(root, 'README.md'), 'Unlike rate-limit-options, this serves /issues.');
  fs.writeFileSync(path.join(root, 'register.ts'), "on('command.run', { command: 'issues' }, answer)");
  expect(await answers()).toBe(false);
  for (const file of ['menu.ts', 'menu.mjs', 'menu.jsx']) {
    fs.writeFileSync(path.join(root, file), "on('command.run', { command: 'rate-limit-options' }, answer)");
    expect(await answers()).toBe(true);
    fs.rmSync(path.join(root, file));
  }
});
