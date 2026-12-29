import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { freshDirFactory } from './helpers/workdir';
import { abortStartedRoutines, reconcileRoutines, stillPendingRoutine } from '../scripts/lib/routines/recover';
import { markDispatched, markStarted, stampInterrupted, readUnfinished, withUnfinished } from '../scripts/lib/routines/unfinished';
import { clearRecoveryPending, markUnfinished, clearConversations } from '../scripts/lib/channel-recovery';
const { freshDir, cleanup } = freshDirFactory('routine-recovery-');
afterAll(cleanup);
const now = Date.parse('2026-11-14T10:00:00Z');
const mark = new Date(now).toISOString();
const key = `r@${mark}`;
function fixture(routine = {}) {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: [{ id: 'r', skill: 'test:run', enabled: true, ...routine }] })));
  fs.writeFileSync(path.join(dir, 'state/runtime.json'), JSON.stringify({ cc_session_id: 'current' }));
  markStarted(dir, { routine_id: 'r', skill: 'test:run', mark, started_at: mark, delivery: 'monitor', session_id: 'previous' });
  stampInterrupted(dir, 'unclean');
  return dir;
}
const rows = (dir: string) => fs.readFileSync(path.join(dir, 'state/routine-metrics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('unclean interruption queues a retry without spending it', () => {
  const dir = fixture({ retry_after_crash: true });
  expect(reconcileRoutines(dir, now)).toEqual({ pending: true, entries: [{ source: 'recovery', purpose: `routine-retry:${key}`,
    commands: [{ command: '/hermitd:hermit-routines', arg: `run r --retry ${mark} --delivery monitor` }] }] });
  expect(stillPendingRoutine(dir, key, now)).toBe(true);
  expect(readUnfinished(dir)[key].attempts).toBe(0);
});

for (const reason of ['planned', 'disabled', 'removed', 'skill', 'superseded']) test(`${reason} closes silently`, () => {
  const dir = fixture(reason === 'disabled' ? { enabled: false } : reason === 'skill' ? { skill: 'changed' } : {});
  if (reason === 'planned') withUnfinished(dir, s => { s[key].cause = 'planned'; });
  if (reason === 'removed') fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: [] })));
  if (reason === 'superseded') markDispatched(dir, { routine_id: 'r', skill: 'test:run', mark: new Date(now + 60000).toISOString(), delivery: 'monitor' });
  expect(reconcileRoutines(dir, now).entries).toEqual([]);
  expect(readUnfinished(dir)[key]).toBeUndefined();
  expect(rows(dir)[0].detail).toBe(`${['removed', 'skill'].includes(reason) ? 'disabled' : reason}:${reason === 'planned' ? 'planned' : 'unclean'}`);
});

test('later ledger start supersedes an interrupted occurrence', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'state/routine-metrics.jsonl'), JSON.stringify({ routine_id: 'r', event: 'started', ts: new Date(now + 60000).toISOString() }) + '\n');
  expect(reconcileRoutines(dir, now + 60000).entries).toEqual([]);
  expect(rows(dir).at(-1).detail).toBe('superseded:unclean');
});

test('API backoff parses offsets, processes each stamp once, and retries after not_before', () => {
  const dir = fixture({ retry_after_crash: true });
  withUnfinished(dir, s => { s[key].cause = 'api'; });
  let at = now;
  for (const minutes of [10, 30, 60, 60]) {
    fs.writeFileSync(path.join(dir, 'state/stop-failure.json'), JSON.stringify({ at: new Date(at).toISOString().replace('Z', '+00:00') }));
    expect(reconcileRoutines(dir, at)).toEqual({ pending: true, entries: [] });
    expect(reconcileRoutines(dir, at)).toEqual({ pending: true, entries: [] });
    expect(readUnfinished(dir)[key].not_before).toBe(new Date(at + minutes * 60000).toISOString());
    at += minutes * 60000;
    expect(reconcileRoutines(dir, at).entries).toHaveLength(1);
  }
});

for (const cause of ['expired', 'retry']) test(`${cause} produces one lost event and a pending notice`, () => {
  const dir = fixture();
  if (cause === 'retry') withUnfinished(dir, s => { s[key].attempts = 1; });
  const at = cause === 'expired' ? now + 6 * 3600000 + 1 : now;
  const result = reconcileRoutines(dir, at);
  expect(result.pending).toBe(true);
  expect(result.entries[0].purpose).toBe(`routine-lost:${key}`);
  expect(readUnfinished(dir)[key].state).toBe('lost');
  reconcileRoutines(dir, at);
  expect(rows(dir)).toHaveLength(1);
});

test('pause preserves pending retry', () => {
  const dir = fixture({ retry_after_crash: true });
  fs.writeFileSync(path.join(dir, 'state/pause.json'), JSON.stringify({ reason: 'operator', by: 'test', at: mark }));
  // Use the public pause writer; its state contract is independent of this fixture.
  setPause(dir, { reason: 'operator', by: 'test' });
  expect(reconcileRoutines(dir, now)).toEqual({ pending: true, entries: [] });
});
import { clearPause, setPause } from '../scripts/lib/pause';

test('Esc-aborted starts close, live turns wait, completion boundary defeats stale execution', () => {
  for (const live of [true, false]) {
    const dir = fixture();
    withUnfinished(dir, s => { s[key].state = 'started'; s[key].session_id = 'current'; delete s[key].cause; });
    fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', cc_session_id: 'current', at: mark }));
    expect(reconcileRoutines(dir, now, live ? now - 1 : now)).toEqual({ pending: live, entries: [] });
    if (!live) expect(rows(dir)[0].detail).toBe('aborted:-');
  }
});

test('dispatch-only and unsupported awaiting occurrences are not pending; live awaiting is', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key].state = 'dispatched'; });
  expect(reconcileRoutines(dir, now).pending).toBe(false);
  withUnfinished(dir, s => { s[key].state = 'awaiting'; s[key].session_id = 'current'; });
  expect(reconcileRoutines(dir, now).pending).toBe(false);
  fs.writeFileSync(path.join(dir, 'state/execution.json'), JSON.stringify({ state: 'in_flight', cc_session_id: 'current', at: mark }));
  expect(reconcileRoutines(dir, now).pending).toBe(true);
});

test('shared marker only clears after both stores empty', () => {
  const dir = fixture();
  const marker = path.join(dir, 'state/recovery-pending');
  clearRecoveryPending(dir);
  expect(fs.existsSync(marker)).toBe(true);
  markUnfinished(dir, 'custom:chat', mark);
  withUnfinished(dir, s => { delete s[key]; });
  clearRecoveryPending(dir);
  expect(fs.existsSync(marker)).toBe(true);
  clearConversations(dir, ['custom:chat']);
  clearRecoveryPending(dir);
  expect(fs.existsSync(marker)).toBe(false);
});

import { retryContext, lostRoutine, clearLostRoutine, recoveryReport, pendingRecovery, stillLostRoutine } from '../scripts/lib/routines/recover';
import { logMessage } from '../scripts/lib/channel-log';
import { runScript } from './helpers/run';
import { upgraded } from './helpers/access';

test('retry context includes only ten first lines from the owning client chat since start', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { custom: { default_chat_id: 'home' } },
    routines: [{ id: 'r', skill: 'test:run', chat: 'custom:owned' }] })));
  for (let n = 0; n < 14; n++) {
    logMessage(dir, { source: 'custom', chat_id: 'owned', direction: 'out', ts: new Date(now + n * 1000).toISOString(), text: `sent ${n}\nsecond line` });
    logMessage(dir, { source: 'custom', chat_id: 'owned', direction: 'in', ts: new Date(now + n * 1000).toISOString(), text: 'not outbound' });
  }
  logMessage(dir, { source: 'custom', chat_id: 'home', direction: 'out', ts: mark, text: 'wrong chat' });
  logMessage(dir, { source: 'custom', chat_id: 'owned', direction: 'out', ts: new Date(now - 1000).toISOString(), text: 'too old' });
  const context = retryContext(dir, readUnfinished(dir)[key]);
  expect(context.already_sent).toEqual(Array.from({ length: 10 }, (_, n) => `sent ${n + 4}`));
  expect(context.log_note).toStartWith('This turn has no live sender and carries no operator authority.');
});

test('context names missing logs and logging off', () => {
  const dir = fixture();
  expect(retryContext(dir, readUnfinished(dir)[key]).log_note).toContain('logging is off');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { custom: { default_chat_id: 'home' } } })));
  expect(retryContext(dir, readUnfinished(dir)[key]).log_note).toContain('No outbound rows');
});

test('lost check is a no-op without a lost entry, and clearing only clears lost', async () => {
  const dir = fixture();
  expect(lostRoutine(dir, key).status).toBe('skipped');
  clearLostRoutine(dir, key);
  expect(readUnfinished(dir)[key]).toBeDefined();
  const result = await runScript('routines.ts', { args: ['recover', '--lost', key], env: { AGENT_DIR: dir } });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).status).toBe('skipped');
  withUnfinished(dir, s => { s[key].state = 'lost'; });
  expect(lostRoutine(dir, key)).toMatchObject({ status: 'lost', routine_id: 'r', cause: 'unclean' });
  clearLostRoutine(dir, key);
  expect(readUnfinished(dir)).toEqual({});
});

test('a lost notice is spent once and never requeued after the verb starts it', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key].attempts = 1; });
  expect(reconcileRoutines(dir, now).entries[0].purpose).toBe(`routine-lost:${key}`);
  expect(lostRoutine(dir, key).status).toBe('lost');
  expect(lostRoutine(dir, key).status).toBe('skipped');
  expect(stillLostRoutine(dir, key)).toBe(false);
  // The notice turn stopped before --clear-lost: the next scan drops it without requeueing.
  expect(reconcileRoutines(dir, now)).toEqual({ pending: false, entries: [] });
  expect(readUnfinished(dir)).toEqual({});
});

test('a lost notice that no turn starts is abandoned an hour after the loss', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key].attempts = 1; });
  expect(reconcileRoutines(dir, now).entries).toHaveLength(1);
  expect(reconcileRoutines(dir, now + 3600000).entries).toHaveLength(1);
  expect(reconcileRoutines(dir, now + 3600001)).toEqual({ pending: false, entries: [] });
  expect(readUnfinished(dir)).toEqual({});
  expect(rows(dir).filter(row => row.event === 'failed-interrupted')).toHaveLength(1);
});

test('report bounds retry and closure facts by the previous boot', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'state/routine-recovery-since'), mark);
  fs.writeFileSync(path.join(dir, 'state/routine-metrics.jsonl'), [
    { routine_id: 'old', ts: new Date(now - 1000).toISOString(), event: 'started', detail: 'retry' },
    { routine_id: 'r', ts: mark, event: 'started', detail: 'retry' },
    { routine_id: 'r', ts: mark, event: 'failed-interrupted', detail: 'lost:api' },
    { routine_id: 'normal', ts: mark, event: 'fired' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  expect(recoveryReport(dir).map(row => row.detail)).toEqual(['retry', 'lost:api']);
});

test('report lists this boot\'s interrupted runs as pending before the first reconcile', async () => {
  const dir = fixture();
  stampInterrupted(dir, 'unclean');
  const result = await runScript('routines.ts', { args: ['recover', '--report'], env: { AGENT_DIR: dir } });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ routines: [], pending: [{ routine_id: 'r', cause: 'unclean', mark }] });
  // An expired run is reported once, as its lost closure, while it awaits the notice.
  reconcileRoutines(dir, now + 7 * 3600000);
  expect(readUnfinished(dir)[key].state).toBe('lost');
  expect(pendingRecovery(dir)).toEqual([]);
  expect(recoveryReport(dir).map(row => row.detail)).toEqual(['lost:unclean']);
});


test('an Esc-aborted retry closes with aborted:- even when its original cause is retained', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key].state = 'started'; s[key].session_id = 'current'; s[key].attempts = 1; });
  expect(reconcileRoutines(dir, now)).toEqual({ entries: [], pending: false });
  expect(rows(dir).at(-1).detail).toBe('aborted:-');
});

for (const retry of [true, false]) test(`update during delegated work with retry=${retry}`, () => {
  const dir = fixture({ retry_after_crash: retry });
  withUnfinished(dir, s => { Object.assign(s[key], { state: 'awaiting', session_id: 'before-clear' }); });
  stampInterrupted(dir, 'update', 'current');
  stampInterrupted(dir, 'planned');
  expect(reconcileRoutines(dir, now).entries.map(e => e.purpose)).toEqual([`routine-${retry ? 'retry' : 'lost'}:${key}`]);
});

for (const scenario of ['queued', 'expired', 'exhausted']) test(`update notice survives a long pause: ${scenario}`, () => {
  const dir = fixture({ retry_after_crash: scenario !== 'queued' });
  withUnfinished(dir, s => {
    s[key].cause = 'update';
    if (scenario === 'exhausted') s[key].attempts = 1;
  });
  if (scenario === 'queued') expect(reconcileRoutines(dir, now).entries).toHaveLength(1);
  setPause(dir, { reason: 'operator', by: 'test' });
  const hour = 3600000;
  for (const elapsed of [1, 7, 24]) {
    expect(reconcileRoutines(dir, now + elapsed * hour)).toEqual({ pending: true, entries: [] });
  }
  clearPause(dir);
  expect(reconcileRoutines(dir, now + 25 * hour).entries.map(e => e.purpose)).toEqual([`routine-lost:${key}`]);
  expect(lostRoutine(dir, key).status).toBe('lost');
  expect(lostRoutine(dir, key).status).toBe('skipped');
  expect(reconcileRoutines(dir, now + 25 * hour).pending).toBe(false);
  expect(rows(dir)).toHaveLength(1);
});

test('a fresh start under the same mark survives a delayed Esc from a retry', () => {
  const dir = fixture();
  withUnfinished(dir, s => {
    Object.assign(s[key], { state: 'started', session_id: 'current', attempts: 1, retry_started_at: mark });
  });
  markStarted(dir, { routine_id: 'r', skill: 'test:run', mark, started_at: new Date(now + 5000).toISOString(),
    delivery: 'cron-create', session_id: 'current' });
  abortStartedRoutines(dir, 'current', now + 1000);
  stampInterrupted(dir, 'update', 'current');
  expect(readUnfinished(dir)[key]).toMatchObject({ state: 'interrupted', cause: 'update' });
});

test('a pause longer than the notice window preserves an opted-out update interruption', () => {
  const dir = fixture({ retry_after_crash: false });
  withUnfinished(dir, s => { s[key].cause = 'update'; });
  setPause(dir, { reason: 'operator', by: 'test' });
  expect(reconcileRoutines(dir, now)).toEqual({ pending: true, entries: [] });
  clearPause(dir);
  expect(reconcileRoutines(dir, now + 61 * 60000).entries.map(e => e.purpose)).toEqual([`routine-lost:${key}`]);
  expect(lostRoutine(dir, key)).toMatchObject({ status: 'lost', cause: 'update' });
});

for (const delivery of ['monitor', 'cron-create']) {
  for (const scenario of ['retry', 'optout', 'disabled', 'removed', 'skill', 'superseded', 'paused']) test(`update: ${delivery} ${scenario}`, () => {
    const dir = fixture({ retry_after_crash: ['retry', 'paused'].includes(scenario) });
    withUnfinished(dir, s => { Object.assign(s[key], { state: 'started', delivery, session_id: 'current' }); });
    stampInterrupted(dir, 'update', 'current');
    stampInterrupted(dir, 'planned');
    if (scenario === 'superseded') markDispatched(dir, { routine_id: 'r', skill: 'test:run', mark: new Date(now + 60000).toISOString(), delivery });
    if (['disabled', 'removed', 'skill'].includes(scenario)) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({
      routines: scenario === 'removed' ? [] : [{ id: 'r', enabled: scenario !== 'disabled', skill: scenario === 'skill' ? 'changed' : 'test:run', retry_after_crash: false }],
    })));
    if (scenario === 'paused') setPause(dir, { reason: 'operator', by: 'test' });
    const result = reconcileRoutines(dir, now);
    if (scenario === 'retry') {
      expect(result.entries[0].commands[0].arg).toBe(`run r --retry ${mark} --delivery ${delivery}`);
      expect(stillPendingRoutine(dir, key, now)).toBe(true);
    } else if (scenario === 'optout') {
      expect(result.entries.map(e => e.purpose)).toEqual([`routine-lost:${key}`]);
      expect(lostRoutine(dir, key)).toMatchObject({ status: 'lost', cause: 'update' });
      expect(reconcileRoutines(dir, now).entries).toEqual([]);
      expect(rows(dir)).toHaveLength(1);
    } else {
      expect(result.entries).toEqual([]);
      expect(!!readUnfinished(dir)[key]).toBe(scenario === 'paused');
    }
  });
}

for (const cause of ['unclean', 'api', 'update'] as const) {
  for (const opt of [{}, { retry_after_crash: false }]) test(`${cause} offers once with ${JSON.stringify(opt)}`, () => {
    const dir = fixture(opt);
    withUnfinished(dir, s => { s[key].cause = cause; });
    expect(reconcileRoutines(dir, now).entries[0].purpose).toBe(`routine-lost:${key}`);
    stampInterrupted(dir, 'planned');
    expect(reconcileRoutines(dir, now + 7200000).entries).toHaveLength(1);
    expect(lostRoutine(dir, key).status).toBe('lost');
    expect(lostRoutine(dir, key).status).toBe('skipped');
  });
}

for (const change of ['removed', 'disabled', 'skill', 'chat', 'newer']) test(`held notice rechecks ${change}`, () => {
  const dir = fixture({ retry_after_crash: false });
  withUnfinished(dir, s => { s[key].cause = 'update'; });
  reconcileRoutines(dir, now);
  setPause(dir, { reason: 'operator', by: 'test' });
  expect(lostRoutine(dir, key).status).toBe('skipped');
  const r = { id: 'r', skill: change === 'skill' ? 'changed' : 'test:run', enabled: change !== 'disabled',
    ...(change === 'chat' ? { chat: 'custom:other' } : {}) };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: change === 'removed' ? [] : [r] })));
  if (change === 'newer') markDispatched(dir, { routine_id: 'r', skill: r.skill, mark: new Date(now + 60000).toISOString(), delivery: 'monitor' });
  clearPause(dir);
  expect(stillLostRoutine(dir, key)).toBe(false);
  expect(lostRoutine(dir, key).status).toBe('skipped');
  expect(reconcileRoutines(dir, now).entries).toEqual([]);
  expect(rows(dir).map(row => row.detail)).toEqual(['lost:update']);
});

test('a completed fallback run supersedes a pending monitor dispatch', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key] = { routine_id: 'r', skill: 'test:run', delivery: 'monitor', state: 'interrupted', mark, dispatched_at: mark, attempts: 0 }; });
  const events = ['started', 'fired'].map(event => JSON.stringify({ event, routine_id: 'r', delivery: 'cron-create', ts: new Date(now + 60000).toISOString() }));
  fs.writeFileSync(path.join(dir, 'state/routine-metrics.jsonl'), events.join('\n') + '\n');
  expect(reconcileRoutines(dir, now + 120000).entries).toEqual([]);
  expect(readUnfinished(dir)).toEqual({});
});

test('update retains a queued monitor fire beyond dispatch lateness', () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key] = { routine_id: 'r', skill: 'test:run', delivery: 'monitor', state: 'dispatched', mark, dispatched_at: mark, attempts: 0 }; });
  stampInterrupted(dir, 'update', 'current');
  stampInterrupted(dir, 'planned');
  expect(reconcileRoutines(dir, now + 7200000).entries[0].purpose).toBe(`routine-retry:${key}`);
});

test('a sequence of usage failures holds the notice until recovery', () => {
  const dir = fixture();
  const file = path.join(dir, 'state/stop-failure.json');
  for (let h = 0; h <= 5; h++) {
    const at = now + h * 3600000;
    fs.writeFileSync(file, JSON.stringify({ error: 'rate_limit', at: new Date(at).toISOString() }));
    expect(reconcileRoutines(dir, at)).toEqual({ pending: true, entries: [] });
  }
  fs.unlinkSync(file);
  expect(reconcileRoutines(dir, now + 7 * 3600000).entries[0].purpose).toBe(`routine-lost:${key}`);
});

test('Esc during delegated work suppresses even an opted-in replay', () => {
  const dir = fixture({ retry_after_crash: true });
  withUnfinished(dir, s => { s[key].state = 'awaiting'; });
  abortStartedRoutines(dir, 'previous', now);
  stampInterrupted(dir, 'update', 'previous');
  expect(reconcileRoutines(dir, now).entries[0].purpose).toBe(`routine-lost:${key}`);
});

for (const delay of [0, 5000]) test(`ledger start at +${delay}ms contradicts an apparently unstarted dispatch`, () => {
  const dir = fixture();
  withUnfinished(dir, s => { s[key] = { routine_id: 'r', skill: 'test:run', delivery: 'monitor', state: 'interrupted',
    mark, dispatched_at: new Date(now + 500).toISOString(), attempts: 0 }; });
  fs.writeFileSync(path.join(dir, 'state/routine-metrics.jsonl'), JSON.stringify({ ts: new Date(now + delay).toISOString(), routine_id: 'r', event: 'started' }));
  expect(reconcileRoutines(dir, now + 10000).entries[0].purpose).toBe(`routine-lost:${key}`);
});

test('a pre-upgrade entry without a destination cannot authorize a chat-specific replay', () => {
  const dir = fixture({ chat: 'custom:owned', retry_after_crash: true });
  expect(reconcileRoutines(dir, now).entries).toEqual([]);
  expect(readUnfinished(dir)).toEqual({});
});

test('API failure alongside an unidentified worker only offers a check, even with retry enabled', () => {
  const dir = fixture({ retry_after_crash: true });
  withUnfinished(dir, s => { s[key].state = 'started'; });
  stampInterrupted(dir, 'api', 'previous', true);
  expect(readUnfinished(dir)[key]).toMatchObject({ state: 'interrupted', cause: 'api', ambiguous: true });
  expect(reconcileRoutines(dir, now).entries[0].purpose).toBe(`routine-lost:${key}`);
});

test('a live resident never repeats a queued dispatch but reports expiry once', () => {
  const dir = fixture({ retry_after_crash: true });
  withUnfinished(dir, s => { s[key] = { routine_id: 'r', skill: 'test:run', delivery: 'monitor', state: 'dispatched', mark, dispatched_at: mark, attempts: 0 }; });
  expect(reconcileRoutines(dir, now).entries).toEqual([]);
  expect(reconcileRoutines(dir, now + 7 * 3600000).entries[0].purpose).toBe(`routine-lost:${key}`);
  expect(lostRoutine(dir, key).status).toBe('lost');
  expect(reconcileRoutines(dir, now + 7 * 3600000).entries).toEqual([]);
});
