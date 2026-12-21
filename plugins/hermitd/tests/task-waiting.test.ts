// A record's wait is a type the scripts read, never a name; a worker that ended hands its record back.
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { taskFixture } from './helpers/tasks';
import { runScript } from './helpers/run';
import { decodeTask, encodeTask, handBackWorkerTasks, mutateTask, readTasks } from '../scripts/lib/tasks';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';

const read = (f: ReturnType<typeof taskFixture>, id: string) => decodeTask(f.text(id));

test('a stall takes a wait type and a label, and refuses a name with the types it accepts', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--conversation', 'discord:team']);
    const stall = ['--status-line', 'Stopped', '--next', 'Fix it'];
    const refused = await f.run('block', [id, '--waiting-on', 'the operator', ...stall]);
    expect(JSON.parse(refused.stdout).error).toStartWith('invalid_waiting_on:requester|admin|maintainer|chat|agent');
    await f.ok('block', [id, '--waiting-on', 'Admin', '--waiting-label', 'Sam', ...stall]);
    expect(read(f, id)).toMatchObject({ waiting_on: 'admin', waiting_label: 'Sam' });
    const row = (await f.ok('list', ['--all', '--id', id, '--json'])).rows[0];
    expect(row).toMatchObject({ waiting_on: 'admin', waiting_label: 'Sam', listing: ['waiting on admin (Sam)'] });
    // A new stall without a label drops the old one, and the requester's own id is the requester type.
    await f.ok('block', [id, '--waiting-on', 'discord:u1', ...stall]);
    expect(read(f, id)).toMatchObject({ waiting_on: 'requester', waiting_label: null });
    await f.ok('block', [id, '--waiting-on', 'discord:u9', ...stall]);
    expect(read(f, id).waiting_on).toBe('discord:u9');
  } finally { f.cleanup(); }
});

test('a result waits on a member approver, the admin for any other approver, and options need a wait', async () => {
  const f = taskFixture(); try {
    for (const [approver, waits] of [['discord:u2', 'discord:u2'], ['operator', 'admin']]) {
      const { id } = await f.open(['--approver', approver]);
      expect(await f.ok('block', [id, '--result-stdin'], 'Ready')).toMatchObject({ waiting_on: waits });
    }
    const { id } = await f.open(['--conversation', 'discord:team']);
    expect(JSON.parse((await f.run('block', [id, '--status-line', 'Which?', '--next', 'Pick', '--option', 'a', '--option', 'b'])).stdout)).toEqual({ error: 'missing_waiting_on' });
  } finally { f.cleanup(); }
});

test('migrate-waiting types every free-text wait once and keeps the text as its label', async () => {
  const f = taskFixture(); try {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await f.open(i === 5 ? ['--requester', 'agent'] : [])).id);
    // Waits written before the type: the old block stored whatever text the agent passed.
    const legacy = ['operator', 'discord:u1', 'Maintainer', 'sam', ids[0], 'agent'];
    for (const [i, id] of ids.entries()) {
      const record = read(f, id);
      record.waiting_on = legacy[i]; record.waiting_since = record.opened_at;
      fs.writeFileSync(path.join(f.dir, 'tasks', id + '.md'), encodeTask(record));
    }
    expect(await f.ok('migrate-waiting')).toEqual({ status: 'ok', migrated: 5 });
    expect(ids.map(id => [read(f, id).waiting_on, read(f, id).waiting_label])).toEqual([
      ['admin', null], ['requester', null], ['maintainer', null], ['admin', 'sam'], ['agent', ids[0]], ['agent', null],
    ]);
    expect(await f.ok('migrate-waiting')).toEqual({ status: 'ok', migrated: 0 });
  } finally { f.cleanup(); }
});

test('a worker that stops without a result hands its record back; other workers keep theirs', async () => {
  const f = taskFixture(); try {
    const ended = (await f.open(['--owner', 'worker:aaaa1111'])).id;
    const running = (await f.open(['--owner', 'worker:bbbb2222'])).id;
    const payload = (id: string) => JSON.stringify({ hook_event_name: 'SubagentStop', session_id: 's', agent_id: id });
    const r = await runScript('subagent-handback.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir }, stdin: payload('aaaa1111') });
    expect(r).toMatchObject({ exitCode: 0, stdout: '' });
    expect(read(f, ended)).toMatchObject({ owner: 'resident', last_worker: 'aaaa1111' });
    expect(f.text(ended)).toContain('Worker ended without a result');
    expect(read(f, running).owner).toBe('worker:bbbb2222');
    // A subagent that owns no record writes nothing.
    const before = f.text(running);
    await runScript('subagent-handback.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir }, stdin: payload('cccc3333') });
    expect(f.text(running)).toBe(before);
    // A new process runs no worker, so every remaining worker record comes back.
    expect(handBackWorkerTasks(f.dir)).toEqual([running]);
    expect(readTasks(f.dir).every(record => record.owner === 'resident')).toBe(true);
  } finally { f.cleanup(); }
});

test('a worker that already handed its record back by report is left alone', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', 'worker:aaaa1111']);
    mutateTask(f.dir, 'block', id, { 'status-line': 'Which?', next: 'Reply' }, '', false, null, { author: 'worker', autoClose: false, store() {} });
    const before = f.text(id);
    expect(handBackWorkerTasks(f.dir, 'aaaa1111')).toEqual([]);
    expect(f.text(id)).toBe(before);
  } finally { f.cleanup(); }
});

test('open and block refuse a requester, conversation or options of their own before the writer lock', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open();
    const lock = path.join(f.dir, 'state/tasks.lock');
    expect(acquireLock(lock)).toBe(true);
    const error = async (verb: string, args: string[]) => JSON.parse((await f.run(verb, args)).stdout).error;
    const stall = [id, '--waiting-on', 'admin', '--status-line', 'Stopped', '--next', 'Pick'];
    try {
      expect(await error('open', ['--title', 'T', '--done', 'D'])).toBe('missing_requester');
      expect(await error('open', ['--title', 'T', '--done', 'D', '--requester', 'discord:u1', '--conversation', 'not a key'])).toBe('invalid_conversation');
      expect(await error('block', [...stall, '--option', 'yes', '--option', 'Yes'])).toBe('invalid_options');
      expect(await error('block', [...stall, '--option', 'yes', '--option', 'no', '--decision', '{}'])).toBe('option_with_decision');
      expect(await error('block', [...stall, '--option', 'yes', '--option', 'no'])).toBe('lock_unavailable');
    } finally { releaseLock(lock); }
  } finally { f.cleanup(); }
});

test('explicit decision errors keep flag order for each verb before the writer lock', async () => {
  const f = taskFixture(); try {
    const key = ['--dedupe-key', 'repeat'];
    const { id } = await f.open(key);
    const open = ['--requester', 'agent', '--title', 'T', '--done', 'D'];
    const block = [id, '--status-line', 'Stopped', '--next', 'Pick'];
    const bad = ['--decision', '{}'];
    const wait = ['--waiting-on', 'unknown'];
    const error = async (verb: string, args: string[]) => JSON.parse((await f.run(verb, args)).stdout).error;
    expect(await error('open', [...open, ...key, ...bad])).toBe('invalid_decision');
    expect(await error('block', ['T-20000101-000000', ...bad])).toBe('invalid_decision');
    await f.ok('cancel', [id, '--actor', 'operator', '--reason', 'Done']);
    expect(await error('block', [...block, ...bad])).toBe('invalid_decision');

    const lock = path.join(f.dir, 'state/tasks.lock');
    expect(acquireLock(lock)).toBe(true);
    try {
      for (const [verb, args, expected] of [
        ['open', open, 'invalid_decision'],
        ['open', [...open, '--owner', 'unknown'], 'invalid_owner'],
        ['open', ['--requester', 'agent'], 'missing_title'],
        ['open', ['--requester', 'agent', '--title', 'T'], 'missing_done'],
        ['open', [...open, '--due', 'tomorrow'], 'invalid_due'],
        ['open', [...open, '--muted', 'maybe'], 'invalid_muted'],
        ['open', [...open, ...wait], 'invalid_decision'],
        ['block', block, 'invalid_decision'],
        ['block', [...block, ...wait], 'invalid_waiting_on:requester|admin|maintainer|chat|agent|<source>:<user_id> (a name goes in --waiting-label)'],
        ['block', [...block, '--option', 'A', '--option', 'B'], 'option_with_decision'],
      ] as const) {
        expect(await error(verb, [...args, ...bad])).toBe(expected);
      }
      expect(() => mutateTask(f.dir, 'block', id, { decision: 'nope' }, '')).toThrow(SyntaxError);
      const valid = JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1 });
      expect(await error('open', [...open, '--decision', valid])).toBe('lock_unavailable');
    } finally { releaseLock(lock); }
  } finally { f.cleanup(); }
});
