import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { freshDirFactory } from './helpers/workdir';
import { abortStartedRoutines, claimLostRoutine, reconcileRoutines, lostRoutine, clearLostRoutine } from '../scripts/lib/routines/recover';
import { markDispatched, markStarted, stampInterrupted, readUnfinished, withUnfinished } from '../scripts/lib/routines/unfinished';
import { clearRecoveryPending, markUnfinished, clearConversations } from '../scripts/lib/channel-recovery';
import { clearPause, setPause } from '../scripts/lib/pause';
import { runScript } from './helpers/run';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('routine-recovery-');
afterAll(cleanup);
const now = Date.parse('2026-11-14T10:00:00Z');
const mark = new Date(now).toISOString();
const key = `r@${mark}`;
function fixture(routine = {}, cause: 'unclean' | 'planned' | 'update' | 'api' = 'unclean') {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: [{ id: 'r', skill: 'test:run', enabled: true, ...routine }] })));
  fs.writeFileSync(path.join(dir, 'state/runtime.json'), JSON.stringify({ cc_session_id: 'current' }));
  markStarted(dir, { routine_id: 'r', skill: 'test:run', mark, started_at: mark, delivery: 'monitor', session_id: 'previous' });
  stampInterrupted(dir, cause, 'previous');
  return dir;
}
test('recover --lost rechecks the current recipient even after preparing a notice', async () => {
  const dir = fixture();
  reconcileRoutines(dir, now);
  const read = async () => JSON.parse((await runScript('routines.ts', { args: ['recover', '--lost', key], env: { AGENT_DIR: dir } })).stdout);
  expect(await read()).toMatchObject({ status: 'lost', recipient: 'client' });
  const routine = { id: 'r', skill: 'test:run', on_interrupt: 'technical' };
  const save = (...routines: object[]) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines })));
  save(routine);
  expect(await read()).toMatchObject({ status: 'lost', recipient: 'maintainer' });
  save({ ...routine, on_interrupt: 'typo' });
  expect((await read()).status).toBe('skipped');
  save(routine, routine);
  expect((await read()).recipient).toBe('maintainer');
  const copy = { id: 'r', skill: 'test:run' };
  save(routine, { ...copy, enabled: false });
  expect((await read()).recipient).toBe('maintainer');
  save(routine, copy);
  expect((await read()).status).toBe('skipped');
  save({ ...copy, enabled: false, chat: 'discord:42' }, routine);
  expect((await read()).status).toBe('skipped');
  save({ ...routine, enabled: false });
  expect((await read()).status).toBe('skipped');
  save();
  expect((await read()).status).toBe('skipped');
});

const rows = (dir: string) => fs.readFileSync(path.join(dir, 'state/routine-metrics.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

for (const cause of ['planned', 'unclean', 'update', 'api'] as const) test(cause + ' keeps one notice until delivery, for three days', () => {
  const dir = fixture({ retry_after_crash: true }, cause);
  for (let day = 0; day < 3; day++) {
    stampInterrupted(dir, 'planned');
    expect(reconcileRoutines(dir, now + day * 86400000).entries).toEqual([{
      source: 'recovery', purpose: 'routine-lost:' + key,
      commands: [{ command: '/hermitd:hermit-routines', arg: 'lost ' + key + ' ' + cause }],
    }]);
    const at = now + day * 86400000;
    expect(claimLostRoutine(dir, key, at)).toBe(true);
    expect(lostRoutine(dir, key).status).toBe('lost');
    expect(reconcileRoutines(dir, at + 60000)).toEqual({ pending: true, entries: [] });
    expect(claimLostRoutine(dir, key, at + 60000)).toBe(false);
  }
  expect(rows(dir).map(row => row.detail)).toEqual(['lost:' + cause]);
  clearLostRoutine(dir, key);
  expect(lostRoutine(dir, key).status).toBe('skipped');
  expect(reconcileRoutines(dir, now)).toEqual({ pending: false, entries: [] });
});

test('a notice nobody acknowledges ends after three tries, and so does one whose routine is gone', () => {
  const dir = fixture();
  let turns = 0;
  for (let hour = 0; hour <= 60 * 24; hour++) {
    const at = now + hour * 3600000;
    if (hour % 24 === 0) stampInterrupted(dir, 'unclean');
    for (const entry of reconcileRoutines(dir, at).entries) if (claimLostRoutine(dir, entry.purpose!.slice('routine-lost:'.length), at)) turns++;
  }
  expect(turns).toBe(3);
  expect(readUnfinished(dir)).toEqual({});

  const gone = fixture();
  fs.writeFileSync(path.join(gone, 'config.json'), JSON.stringify(upgraded({ routines: [] })));
  expect(reconcileRoutines(gone, now)).toEqual({ pending: true, entries: [] });
  expect(reconcileRoutines(gone, now + 3 * 86400000)).toEqual({ pending: false, entries: [] });
});

for (const [saved, turns] of [[undefined, 3], [1, 1], [5, 5], [0, 3], [1.5, 3], ['5', 3], [null, 3]] as const) test(`routine_interrupt_notice_days ${JSON.stringify(saved)} gives ${turns} tries`, () => {
  const dir = fixture();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), routine_interrupt_notice_days: saved }));
  let tries = 0;
  for (let hour = 0; hour <= 10 * 24; hour++) {
    const at = now + hour * 3600000;
    for (const _ of reconcileRoutines(dir, at).entries) if (claimLostRoutine(dir, key, at)) tries++;
  }
  expect(tries).toBe(turns);
  expect(readUnfinished(dir)).toEqual({});
});

test('a new number of days applies at once to a notice that already waits', () => {
  const dir = fixture();
  const file = path.join(dir, 'config.json');
  const save = (days: number) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), routine_interrupt_notice_days: days }));
  reconcileRoutines(dir, now);
  save(5);
  expect(reconcileRoutines(dir, now + 4 * 86400000).entries).toHaveLength(1);
  save(2);
  expect(reconcileRoutines(dir, now + 4 * 86400000)).toEqual({ pending: false, entries: [] });
});

test('a notice held by a long pause still gets its three days', () => {
  const dir = fixture();
  setPause(dir, { reason: 'operator', by: 'test' });
  for (const day of [0, 5, 10]) expect(reconcileRoutines(dir, now + day * 86400000)).toEqual({ pending: true, entries: [] });
  clearPause(dir);
  expect(reconcileRoutines(dir, now + 10 * 86400000).entries).toHaveLength(1);
});

for (const state of ['interrupted', 'lost']) test(`an entry 1.5.0 left as ${state} is dropped, on a restart or without one`, () => {
  for (const restart of [true, false]) {
    const dir = fixture();
    withUnfinished(dir, store => { store[key].state = state as never; });
    if (restart) {
      stampInterrupted(dir, 'update');
      expect(readUnfinished(dir)).toEqual({});
    }
    expect(reconcileRoutines(dir, now)).toEqual({ pending: false, entries: [] });
    expect(rows(dir)).toHaveLength(1);
  }
});

test('a notice with no chat to reach keeps its text on the host, in the result the skill ends it on', async () => {
  const dir = fixture();
  const file = path.join(dir, 'config.json');
  // The lab's own chat is named but nothing can send there.
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), channels: { telegram: { enabled: true } }, routes: { lab: { to: 'telegram:9' } }, send: { technical: ['lab'] } }));
  const technical = await runScript('channel-send.ts', { args: [dir, '--notice', '--routine', 'r'], env: { AGENT_DIR: dir }, stdin: JSON.stringify({ maintainer: 'The nightly upkeep did not finish.', fallback: 'findings' }) });
  expect(JSON.parse(technical.stdout)).toMatchObject({ reason: 'no_reachable_channel', result: { maintainer: { ok: true, route: 'findings' } } });
  const { stdout } = await runScript('channel-send.ts', { args: [dir, '--notice', '--routine', 'r'], env: { AGENT_DIR: dir }, stdin: JSON.stringify({ kind: 'briefing', client: 'The nightly check did not finish.' }) });
  expect(JSON.parse(stdout)).toMatchObject({ reason: 'no_reachable_channel', result: { client: { undelivered_saved: true } } });
  expect(fs.readFileSync(path.join(dir, 'state/watchdog-events.jsonl'), 'utf8')).toContain('The nightly check did not finish.');
  const skill = fs.readFileSync(path.join(import.meta.dir, '../skills/hermit-routines/reference.md'), 'utf8');
  expect(skill).toContain('returns `reason: "no_reachable_channel"` and the text is kept on the host (`result.client.undelivered_saved: true`, or `result.maintainer` has `ok: true` and `route: "findings"`)');
});

test('a queued dispatch gets a notice even after a later fire and a long pause', () => {
  const dir = fixture();
  clearLostRoutine(dir, key);
  markDispatched(dir, { routine_id: 'r', skill: 'test:run', mark, delivery: 'monitor' });
  stampInterrupted(dir, 'update');
  setPause(dir, { reason: 'operator', by: 'test' });
  expect(reconcileRoutines(dir, now)).toEqual({ pending: true, entries: [] });
  markStarted(dir, { routine_id: 'r', skill: 'test:run', mark: new Date(now + 60000).toISOString(), delivery: 'monitor' });
  clearPause(dir);
  expect(reconcileRoutines(dir, now + 86400000).entries[0].purpose).toBe('routine-lost:' + key);
});

test('report retains interruption history after notice delivery', async () => {
  const dir = fixture();
  const report = async () => JSON.parse((await runScript('routines.ts', { args: ['recover', '--report'], env: { AGENT_DIR: dir } })).stdout);
  expect((await report()).pending).toEqual([{ routine_id: 'r', cause: 'unclean', mark }]);
  clearLostRoutine(dir, key);
  expect(await report()).toEqual({ pending: [], routines: [expect.objectContaining({ detail: 'lost:unclean' })] });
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

for (const change of ['removed', 'disabled', 'skill', 'chat']) test(`held notice rechecks ${change}`, () => {
  const dir = fixture();
  reconcileRoutines(dir, now);
  setPause(dir, { reason: 'operator', by: 'test' });
  expect(lostRoutine(dir, key).status).toBe('skipped');
  const r = { id: 'r', skill: change === 'skill' ? 'changed' : 'test:run', enabled: change !== 'disabled',
    ...(change === 'chat' ? { chat: 'custom:other' } : {}) };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ routines: change === 'removed' ? [] : [r] })));
  clearPause(dir);
  expect(lostRoutine(dir, key).status).toBe('skipped');
  expect(reconcileRoutines(dir, now).entries).toEqual([]);
  expect(rows(dir).map(row => row.detail)).toEqual(['lost:unclean']);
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

for (const end of ['api', 'Esc']) test(end + ' before precheck affects only the admitted monitor batch', async () => {
  const dir = fixture();
  clearLostRoutine(dir, key);
  for (const id of ['a', 'b', 'queued']) markDispatched(dir, { routine_id: id, skill: 'test:run', mark, delivery: 'monitor' });
  const prompt = '<task-notification><event>ROUTINE_DUE [hermit-routine:a] [hermit-routine:b]</event></task-notification>';
  const result = await runScript('user-prompt-pipeline.ts', { env: { AGENT_DIR: dir }, stdin: JSON.stringify({ session_id: 'current', prompt }) });
  expect(result.exitCode).toBe(0);
  if (end === 'api') stampInterrupted(dir, 'api', 'current');
  else abortStartedRoutines(dir, 'current', Date.now());
  const store = readUnfinished(dir);
  for (const id of ['a', 'b']) {
    if (end === 'api') expect(store[id + '@' + mark].state).toBe('unfinished');
    else expect(store[id + '@' + mark]).toBeUndefined();
  }
  expect(store['queued@' + mark].state).toBe('dispatched');
});

test('one restart reports only the latest queued mark, preserving other notices and starts', () => {
  const dir = fixture();
  const fire = (minutes: number) => ({ routine_id: 'r', skill: 'test:run', delivery: 'monitor',
    mark: new Date(now + minutes * 60000).toISOString() });
  markStarted(dir, fire(5));
  for (const minute of [10, 30, 20]) markDispatched(dir, fire(minute));
  stampInterrupted(dir, 'planned');
  expect(reconcileRoutines(dir, now).entries.map(e => e.purpose).sort()).toEqual(
    [0, 5, 30].map(m => 'routine-lost:r@' + fire(m).mark));
});
