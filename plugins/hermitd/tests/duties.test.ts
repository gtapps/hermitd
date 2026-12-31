import { it, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { taskFixture } from './helpers/tasks';
import { runScript } from './helpers/run';
import { normalizeItemKey } from '../scripts/lib/heartbeat-items';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';
import { pendingDecisions } from '../scripts/lib/decisions';
import { startHttpStub } from './helpers/http-stub';
import { upgraded } from './helpers/access';

it('derives routine last run and verdict without advancing suppressed replay', async () => { const f = taskFixture(); try { f.put('config.json', upgraded({ routines: [{ id: 'daily' }] })); fs.writeFileSync(path.join(f.dir, 'state/routine-metrics.jsonl'), JSON.stringify({ routine_id: 'daily', event: 'fired', ts: '2026-09-14T10:00:00Z' }) + '\n'); const r = await runScript('duties.ts', { args: ['list', f.dir, '--json'], env: { AGENT_DIR: f.dir } }); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout).rows).toContainEqual(expect.objectContaining({ name: 'routine:daily', last_run: '2026-09-14T10:00:00Z', last_verdict: 'fired' })); } finally { f.cleanup(); } });
for (const corrupt of [false, true]) it(`heartbeat derives verdict, ambiguous=${corrupt}`, async () => { const f = taskFixture(); try { fs.writeFileSync(path.join(f.dir, 'state/alert-state.json'), corrupt ? '{' : JSON.stringify({ alerts: {}, total_ticks: 1, last_clean_eval_at: '2026-09-14T10:00:00Z' })); const r = await runScript('duties.ts', { args: ['list', f.dir], env: { AGENT_DIR: f.dir } }); expect(r.exitCode).toBe(0); expect(JSON.parse(r.stdout).rows).toContainEqual(expect.objectContaining({ name: 'heartbeat', last_verdict: corrupt ? 'frozen' : 'ok' })); } finally { f.cleanup(); } });
it('watch record only updates its runtime entry', async () => { const f = taskFixture(); try { f.put('state/monitors.runtime.json', { monitors: [{ id: 'watch-1', started_at: '2026-09-14T10:00:00Z' }] }); const before = fs.readFileSync(path.join(f.dir, 'state/runtime.json'), 'utf8'); const r = await runScript('duties.ts', { args: ['record', f.dir, 'watch', 'watch-1', '--verdict', 'ok'], env: { AGENT_DIR: f.dir } }); expect(r.exitCode).toBe(0); expect(JSON.parse(fs.readFileSync(path.join(f.dir, 'state/monitors.runtime.json'), 'utf8')).monitors[0].last_verdict).toBe('ok'); expect(fs.readFileSync(path.join(f.dir, 'state/runtime.json'), 'utf8')).toBe(before); expect(fs.existsSync(path.join(f.dir, 'state/duties.json'))).toBe(false); } finally { f.cleanup(); } });
it('trailing act leaves the heartbeat item key stable', () => { expect(normalizeItemKey('Review deployed service health [act]')).toBe(normalizeItemKey('Review deployed service health')); });
it('sqlite checklist items keep separate keys', () => { expect(normalizeItemKey('- Run sqlite3 bills.db: any bill due? [act]')).not.toBe(normalizeItemKey('- Run sqlite3 reviews.db: any review stale?')); });
it('symbol differences keep separate checklist keys', () => { expect(normalizeItemKey('- review stale >7d')).not.toBe(normalizeItemKey('- review stale <7d')); });
it('note and list markers leave the heartbeat item key stable', () => { expect(normalizeItemKey('Check disk [note]')).toBe(normalizeItemKey('- Check disk')); expect(normalizeItemKey('- Check disk')).toBe(normalizeItemKey('- [ ] Check disk')); });
it('indented item keeps the heartbeat item key', () => { expect(normalizeItemKey('  - Check disk')).toBe(normalizeItemKey('- Check disk')); });
it('duties foreign root exits 1', async () => { const f = taskFixture(); try { const r = await runScript('duties.ts', { args: ['list', '/foreign'], env: { AGENT_DIR: f.dir } }); expect(r.exitCode).toBe(1); expect(JSON.parse(r.stdout)).toEqual({ error: `foreign_state_dir:${f.dir}` }); } finally { f.cleanup(); } });


it('omits metrics-only routines and retains configured routines without history', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', upgraded({ routines: [{ id: 'new' }] }));
    fs.writeFileSync(path.join(f.dir, 'state/routine-metrics.jsonl'), JSON.stringify({ routine_id: 'removed', event: 'fired', ts: '2026-09-14T10:00:00Z' }) + '\n');
    const r = await runScript('duties.ts', { args: ['list', f.dir, '--json'], env: { AGENT_DIR: f.dir } });
    expect(r.exitCode).toBe(0);
    const rows = JSON.parse(r.stdout).rows;
    expect(rows).not.toContainEqual(expect.objectContaining({ name: 'routine:removed' }));
    expect(rows).toContainEqual({ name: 'routine:new', last_run: null, last_verdict: null });
  } finally { f.cleanup(); }
});

it('summary prints requested and observed state as rows; a missing watch is a refusal', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', upgraded({ routines: [{ id: 'daily', enabled: true, schedule: '0 9 * * *' }] }));
    const r = await runScript('duties.ts', { args: ['summary', f.dir], env: { AGENT_DIR: f.dir } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).rows).toContainEqual({ name: 'routine:daily', enabled: true, schedule: '0 9 * * *', mode: null, pid: null, last_woke: null, last_event: null, health: null });
    const missing = await runScript('duties.ts', { args: ['record', f.dir, 'watch', 'gone', '--verdict', 'ok'], env: { AGENT_DIR: f.dir } });
    expect(missing.exitCode).toBe(0);
    expect(JSON.parse(missing.stdout)).toEqual({ status: 'refused', reason: 'watch_not_found' });
  } finally { f.cleanup(); }
});

it('config-watch duties have a separate writer file and list only enabled config watches', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', upgraded({ monitors: [{ id: 'configured', enabled: true }, { id: 'disabled', enabled: false }, { id: 'new', enabled: true }] }));
    f.put('state/monitors.runtime.json', { monitors: [{ id: 'adhoc' }] });
    f.put('state/watch-monitor.runtime.json', { watches: [{ id: 'configured', pid: 123 }] });
    const pollerBefore = fs.readFileSync(path.join(f.dir, 'state/watch-monitor.runtime.json'), 'utf8');
    const registryBefore = fs.readFileSync(path.join(f.dir, 'state/monitors.runtime.json'), 'utf8');
    const result = await runScript('duties.ts', { args: ['record', f.dir, 'watch', 'configured', '--verdict', 'handled'], env: { AGENT_DIR: f.dir } });
    expect(result.exitCode).toBe(0);
    const recorded = JSON.parse(fs.readFileSync(path.join(f.dir, 'state/watch-duties.json'), 'utf8')).watches.configured;
    expect(recorded.last_verdict).toBe('handled');
    expect(Date.parse(recorded.last_event_at)).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(f.dir, 'state/watch-monitor.runtime.json'), 'utf8')).toBe(pollerBefore);
    expect(fs.readFileSync(path.join(f.dir, 'state/monitors.runtime.json'), 'utf8')).toBe(registryBefore);
    const listed = await runScript('duties.ts', { args: ['list', f.dir, '--json'], env: { AGENT_DIR: f.dir } });
    const rows = JSON.parse(listed.stdout).rows;
    expect(rows).toContainEqual({ name: 'watch:configured', last_run: recorded.last_event_at, last_verdict: 'handled', scope: 'since session start' });
    expect(rows).toContainEqual({ name: 'watch:new', last_run: null, last_verdict: null, scope: 'since session start' });
    expect(rows).toContainEqual({ name: 'watch:adhoc', last_run: null, last_verdict: null, scope: 'since session start' });
    expect(rows.some((row: any) => row.name === 'watch:disabled')).toBe(false);
  } finally { f.cleanup(); }
});

it('open watch builds the duty record and accepts no decision', async () => {
  const f = taskFixture();
  try {
    const duty = (...args: string[]) => runScript('duties.ts', { args: ['open', f.dir, 'watch', 'payments', ...args], env: { AGENT_DIR: f.dir } });
    const base = ['--event', 'inv-42', '--title', 'Refund request', '--done', 'Customer answered', '--next', 'Approve the drafted reply'];
    for (const extra of [['--option', 'Yes'], ['--decision', '{}'], ['--requester', 'operator']]) {
      const refused = await duty(...base, ...extra);
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.stdout).error).toStartWith(`invalid_flag:${extra[0]}`);
    }
    const missing = await duty('--event', 'inv-42', '--title', 'Refund request', '--done', 'Customer answered');
    expect(JSON.parse(missing.stdout).error).toBe('missing_next');
    const blank = await duty(...base, '--status-line', ' ');
    expect(JSON.parse(blank.stdout).error).toBe('missing_status_line');
    expect((await f.ok('list', ['--json'])).rows).toEqual([]);
    const first = JSON.parse((await duty(...base)).stdout);
    expect(first).toMatchObject({ created: true, queued: false });
    const again = JSON.parse((await duty(...base.slice(0, -1), 'Something else')).stdout);
    expect(again).toMatchObject({ id: first.id, created: false });
    const [row] = (await f.ok('list', ['--json', '--with-decisions'])).rows;
    expect(row).toMatchObject({ id: first.id, requester: 'duty:watch', dedupe_key: 'duty:watch:payments:inv-42', waiting_on: 'admin', decision: null, next_step: 'Approve the drafted reply' });
  } finally { f.cleanup(); }
});

it('open watch writes nothing when duty records are off', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', upgraded({ tasks: { duties_open_records: false } }));
    const r = await runScript('duties.ts', { args: ['open', f.dir, 'watch', 'payments', '--event', 'e1', '--title', 'T', '--done', 'D', '--next', 'N'], env: { AGENT_DIR: f.dir } });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skipped', reason: 'duty_records_off' });
    expect((await f.ok('list', ['--json'])).rows).toEqual([]);
  } finally { f.cleanup(); }
});

const heartbeatDuty = (dir: string, verb: 'open' | 'ask', args: string[], stdin = '', env: Record<string, string> = {}) =>
  runScript('duties.ts', { args: [verb, dir, 'heartbeat', 'checklist:invoices-1a2b', ...args], env: { AGENT_DIR: dir, ...env }, stdin });
const FINDING = ['--title', 'Invoice 12 days overdue', '--done', 'Invoice paid', '--next', 'Send the payment reminder'];
const CHOICES = ['--yes', 'Yes', '--no', 'No'];

it('open and ask heartbeat refuse their own flags and question text before the writer lock', async () => {
  const f = taskFixture();
  try {
    const lock = path.join(f.dir, 'state/tasks.lock');
    expect(acquireLock(lock)).toBe(true);
    const error = async (verb: 'open' | 'ask', args: string[], stdin = '') => JSON.parse((await heartbeatDuty(f.dir, verb, args, stdin)).stdout).error;
    try {
      for (const extra of [['--decision', '{}'], ['--requester', 'operator'], ['--dedupe-key', 'x'], ['--option', 'Yes']]) expect(await error('ask', [...FINDING, ...CHOICES, ...extra], 'Send it?')).toStartWith(`invalid_flag:${extra[0]}`);
      expect(await error('open', [...FINDING, '--yes', 'Yes'])).toStartWith('invalid_flag:--yes');
      expect(await error('open', FINDING.slice(0, -2))).toBe('missing_next');
      expect(await error('open', [...FINDING, '--status-line', ' '])).toBe('missing_status_line');
      expect(await error('ask', [...FINDING, '--yes', 'Yes'], 'Send it?')).toBe('missing_no');
      expect(await error('ask', [...FINDING, '--yes', 'Yes', '--no', ' yes '], 'Send it?')).toBe('invalid_options');
      expect(await error('ask', [...FINDING, ...CHOICES], ' ')).toBe('missing_client');
      expect(await error('ask', [...FINDING, ...CHOICES], 'Send it?')).toBe('lock_unavailable');
      expect(await error('open', FINDING)).toBe('lock_unavailable');
    } finally { releaseLock(lock); }
    expect((await f.ok('list', ['--json'])).rows).toEqual([]);
  } finally { f.cleanup(); }
});

it('ask heartbeat writes nothing and sends nothing when duty records are off', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', upgraded({ tasks: { duties_open_records: false } }));
    const r = await heartbeatDuty(f.dir, 'ask', [...FINDING, ...CHOICES], 'Send it?');
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skipped', reason: 'duty_records_off' });
    expect((await f.ok('list', ['--json'])).rows).toEqual([]);
  } finally { f.cleanup(); }
});

it('open heartbeat opens the record waiting on the admin with no question', async () => {
  const f = taskFixture();
  try {
    const r = await heartbeatDuty(f.dir, 'open', [...FINDING, '--status-line', 'Invoice overdue']);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ created: true });
    expect(out.notice).toBeUndefined();
    const [row] = (await f.ok('list', ['--json', '--with-decisions'])).rows;
    expect(row).toMatchObject({ id: out.id, requester: 'duty:heartbeat', dedupe_key: 'duty:heartbeat:checklist:invoices-1a2b', waiting_on: 'admin', decision: null, next_step: 'Send the payment reminder' });
  } finally { f.cleanup(); }
});

it('ask heartbeat opens the record with its question in one write and one notice carries it', async () => {
  const stub = startHttpStub();
  const f = taskFixture();
  try {
    const tokens = path.join(f.dir, '..', '.claude.local', 'channels', 'telegram');
    fs.mkdirSync(tokens, { recursive: true });
    fs.writeFileSync(path.join(tokens, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
    f.put('config.json', upgraded({ channels: { telegram: { enabled: true, maintainer_channel_id: '12345', allowed_users: ['12345'], operators: ['12345'], state_dir: '.claude.local/channels/telegram' } } }));
    const env = { HERMIT_TELEGRAM_API_URL: stub.url };
    const ask = [...FINDING, '--yes', 'Sim', '--no', 'Não'];
    const first = JSON.parse((await heartbeatDuty(f.dir, 'ask', ask, 'A fatura está atrasada. Envio o lembrete?', env)).stdout);
    expect(first).toMatchObject({ created: true, notice: { status: 'delivered' } });
    const [row] = (await f.ok('list', ['--json', '--with-decisions'])).rows;
    expect(row).toMatchObject({ id: first.id, requester: 'duty:heartbeat', waiting_on: 'admin', next_step: 'Send the payment reminder' });
    expect(JSON.parse(row.decision)).toEqual({ purpose: 'input', authority: 'admin', generation: 1, options: ['Sim', 'Não'], resume: `/hermitd:heartbeat duty ${first.id} --answer {answer}` });
    expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'A fatura está atrasada. Envio o lembrete?']]);
    expect(pendingDecisions(f.dir)).toMatchObject({ ok: true, records: [{ delivered: 1 }] });
    const again = JSON.parse((await heartbeatDuty(f.dir, 'ask', ask, 'Again?', env)).stdout);
    expect(again).toMatchObject({ id: first.id, created: false });
    expect(again.notice).toBeUndefined();
    expect(stub.requests).toHaveLength(1);
  } finally { stub.stop(); f.cleanup(); }
});
