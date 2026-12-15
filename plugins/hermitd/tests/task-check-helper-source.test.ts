import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { taskFixture } from './helpers/tasks';
import { runScript } from './helpers/run';
import { decodeTask, isRunnable, mutateTask, readTasks } from '../scripts/lib/tasks';
import { pendingQueue } from '../scripts/lib/heartbeat/queue';

type Fixture = ReturnType<typeof taskFixture>;

async function approvedProposal(f: Fixture) {
  const { id } = await f.open(['--kind', 'proposal', '--requester', 'agent', '--dedupe-key', 'proposal:example']);
  await f.ok('answer', [id, '--local', '--reply', 'yes']);
  return id;
}
const helperFor = async (f: Fixture, source: string, owner = 'helper:h1') =>
  (await f.open(['--dedupe-key', `helper:${source}`, '--owner', owner])).id as string;
const check = async (f: Fixture, id: string, now?: string) => {
  const result = await runScript('task-check.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, ...(now ? { HERMIT_NOW: now } : {}) }, args: [id] });
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
};

test('the first check on a helper record is copied to its source and keeps the approval', async () => {
  const f = taskFixture();
  try {
    const source = await approvedProposal(f);
    const helper = await helperFor(f, source);
    expect(await f.ok('note', [helper, '--check', 'printf merged'])).toMatchObject({ check_mirrored_to: source });
    const record = decodeTask(f.text(source));
    expect(record.check).toBe('printf merged');
    expect(record.approved_rev).not.toBeNull();
    expect(record.waiting_on).toBeNull();
    // Setting the same check again changes nothing on the source.
    expect(await f.ok('note', [helper, '--check', 'printf merged'])).not.toHaveProperty('check_mirrored_to');
  } finally { f.cleanup(); }
});

test('a check given when the helper record opens is copied too', async () => {
  const f = taskFixture();
  try {
    const { id: source } = await f.open();
    const opened = await f.open(['--dedupe-key', `helper:${source}`, '--owner', 'helper:h1', '--check', 'true']);
    expect(opened).toMatchObject({ check_mirrored_to: source });
    expect(decodeTask(f.text(source)).check).toBe('true');
  } finally { f.cleanup(); }
});

test('a source with its own check or a posted result is left alone', async () => {
  const f = taskFixture();
  try {
    const { id: checked } = await f.open(['--check', 'printf first']);
    const helper = await helperFor(f, checked);
    expect(await f.ok('note', [helper, '--check', 'printf second'])).toMatchObject({ source_check_differs: checked });
    expect(decodeTask(f.text(checked)).check).toBe('printf first');

    const { id: posted } = await f.open();
    await f.ok('block', [posted, '--result-stdin'], 'Draft for review');
    const rev = decodeTask(f.text(posted)).result_rev;
    const second = await helperFor(f, posted, 'helper:h2');
    expect(await f.ok('note', [second, '--check', 'true'])).not.toHaveProperty('check_mirrored_to');
    const record = decodeTask(f.text(posted));
    expect(record.check).toBeNull();
    expect(record.result_rev).toBe(rev);
  } finally { f.cleanup(); }
});

test('a passing helper check closes the approved proposal in the same run', async () => {
  const f = taskFixture();
  try {
    const source = await approvedProposal(f);
    const helper = await helperFor(f, source);
    await f.ok('note', [helper, '--check', 'printf merged']);
    const digest = await check(f, helper);
    expect(digest).toMatchObject({ id: helper, closed_by: 'check', title: expect.any(String), conversation: null });
    expect(digest.source).toMatchObject({ id: source, closed_by: 'check' });
    expect(decodeTask(f.text(source)).status).toBe('closed');
  } finally { f.cleanup(); }
});

test('a proposal still awaiting consent does not close through a copied check', async () => {
  const f = taskFixture();
  try {
    const { id: source } = await f.open(['--kind', 'proposal', '--requester', 'agent']);
    const helper = await helperFor(f, source);
    await f.ok('note', [helper, '--check', 'true']);
    const digest = await check(f, helper);
    expect(digest.closed_by).toBe('check');
    expect(digest.source).toEqual({ id: source, error: 'consent_required' });
    expect(decodeTask(f.text(source)).status).toBe('open');
  } finally { f.cleanup(); }
});

test('a source task is not queued work while its helper record is open', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', { tasks: { queue_nudge_minutes: 1 } });
    const { id: source } = await f.open();
    const later = Date.parse(decodeTask(f.text(source)).opened_at) + 5 * 60_000;
    expect(pendingQueue(f.dir, later)?.task_id).toBe(source);
    const helper = await helperFor(f, source);
    const records = readTasks(f.dir);
    expect(isRunnable(records.find(r => r.id === source)!, records)).toBe(false);
    expect(pendingQueue(f.dir, later)).toBeUndefined();
    expect((await f.ok('list', ['--id', source])).rows[0].listing).not.toContain('queued');
    await f.ok('cancel', [helper, '--actor', 'operator', '--reason', 'done elsewhere']);
    expect(pendingQueue(f.dir, later)?.task_id).toBe(source);
  } finally { f.cleanup(); }
});

test('a check failing on three days is reported once, and a replaced check starts over', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--check', 'printf "not merged"; exit 1']);
    const day = (n: number) => `2026-12-1${n}T09:05:00Z`;
    expect(await check(f, id, day(1))).not.toHaveProperty('failing');
    expect(await check(f, id, day(1))).not.toHaveProperty('failing');
    expect(await check(f, id, day(2))).not.toHaveProperty('failing');
    expect((await check(f, id, day(3))).failing).toMatchObject({ days: 3, exit: 1, reason: 'not merged', since: '2026-12-11', conversation: null });
    expect(await check(f, id, day(4))).not.toHaveProperty('failing');
    await f.ok('note', [id, '--check', 'printf still; exit 2']);
    for (const n of [5, 6]) expect(await check(f, id, day(n))).not.toHaveProperty('failing');
    expect((await check(f, id, day(7))).failing).toMatchObject({ exit: 2, reason: 'still' });
  } finally { f.cleanup(); }
});

test('a pass ends the failing episode', async () => {
  const f = taskFixture();
  try {
    const { id } = await f.open(['--check', 'test -e flag']);
    await f.ok('block', [id, '--result-stdin'], 'Approved, waiting');
    await f.ok('note', [id, '--clear-waiting', '--actor', 'operator']);
    for (const n of [1, 2]) await check(f, id, `2026-12-1${n}T09:00:00Z`);
    fs.writeFileSync(path.join(path.dirname(f.dir), 'flag'), '');
    expect(await check(f, id, '2026-12-13T09:00:00Z')).toMatchObject({ closed_by: 'check' });
    const failures = JSON.parse(fs.readFileSync(path.join(f.dir, 'state/check-failures.json'), 'utf8'));
    expect(failures).toEqual({});
  } finally { f.cleanup(); }
});

test('the daily gate wakes for an approved proposal with a check', async () => {
  const f = taskFixture();
  try {
    const due = async () => (await runScript('later.ts', { cwd: path.dirname(f.dir), args: ['due', f.dir] })).stdout.trim();
    const id = await approvedProposal(f);
    expect(await due()).toBe('SKIP');
    mutateTask(f.dir, 'note', id, { check: 'true', actor: 'hermit' }, '');
    expect(await due()).toBe('WAKE');
  } finally { f.cleanup(); }
});
