// Scheduled cleanup (scripts/maintenance.ts): what it removes, what stops it, how a failure is
// told, and the doctor check that reads its record.
// Usage: bun run test hermitd -- tests/maintenance.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { checkMaintenance, resolvePaths } from '../scripts/doctor-check';
import { logMessage, searchLog } from '../scripts/lib/channel-log';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';
import { entryHash } from '../scripts/lib/routines/failure-pause';
import { daysAgo as dateAgo } from './helpers/fixture-dates';
import { runGate } from '../scripts/lib/routines/gate';
import { composeHoldNotice } from '../scripts/lib/routines/hold-notice';
import { PLUGIN_ROOT, runPinnedScript, runScript } from './helpers/run';
import { pinFixtureScript } from './helpers/script-pins';
import { hermit, readJson, withDir, writeConfig } from './helpers/workdir';

const daysAgo = (days: number) => dateAgo(days).toISOString();
const CLEANUP = {
  id: 'hermitd:maintenance', schedule: '45 22 * * 0', skill: 'hermitd:hermit-doctor', enabled: true,
  precheck: 'hermitd:maintenance', precheck_timeout_s: 120,
};
const REPORT = { id: 'hermitd:weekly-review', schedule: '0 23 * * 0', skill: 'hermitd:weekly-review', enabled: true };
const SEND_SCRIPT = { custom: { enabled: true, default_chat_id: 'C1', send_script: 'tools/send.sh' } };

const put = (dir: string, rel: string, content: string) => {
  fs.mkdirSync(path.dirname(hermit(dir, rel)), { recursive: true });
  fs.writeFileSync(hermit(dir, rel), content);
};
const has = (dir: string, rel: string) => fs.existsSync(hermit(dir, rel));
const page = (dir: string, name: string, type: string, days: number, audience = 'shared') =>
  put(dir, `compiled/${name}.md`, `---\ntype: ${type}\naudience: ${audience}\ncreated: ${daysAgo(days)}\n---\nBody ${name}.\n`);
const chatRows = (dir: string) => searchLog(hermit(dir), ['chatword']).map(row => row.message_id).sort();
const record = (dir: string) => readJson(hermit(dir, 'state/maintenance.json'));
const sent = (dir: string) => { try { return fs.readFileSync(path.join(dir, 'sent.out'), 'utf8'); } catch { return ''; } };

/** One expired and one recent item for every step. */
function seed(dir: string, config: object = {}) {
  writeConfig(dir, { timezone: 'UTC', routines: [CLEANUP, REPORT], channels: SEND_SCRIPT, ...config });
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools/send.sh'), '#!/bin/sh\n(printf "$HERMIT_CHAT_ID "; cat; echo) >> sent.out\n', { mode: 0o755 });
  pinFixtureScript(dir, 'tools/send.sh', 'send');
  for (const [message_id, days] of [['old', 120], ['new', 1]] as const) {
    logMessage(hermit(dir), { source: 'custom', chat_id: 'C1', direction: 'in', message_id, text: 'chatword', ts: daysAgo(days) });
  }
  put(dir, 'raw/snapshot-old.md', `---\ncreated: ${daysAgo(40)}\n---\nx\n`);
  put(dir, 'raw/snapshot-new.md', `---\ncreated: ${daysAgo(1)}\n---\nx\n`);
  put(dir, 'state/usage-metrics.jsonl', [
    { ts: daysAgo(300), kind: 'meta', event: 'ledger-start' },
    { ts: daysAgo(200), kind: 'compiled', name: 'elsewhere', source: 'read' },
    { ts: daysAgo(190), kind: 'compiled', name: 'elsewhere', source: 'read' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  page(dir, 'unused-plan', 'plan', 60);
  for (const days of [1, 2, 3]) page(dir, `note-${days}`, 'note', days);
}

const clean = async (dir: string, ...flags: string[]) => {
  const r = await runPinnedScript('maintenance.ts', hermit(dir), [hermit(dir), ...flags], { cwd: dir });
  return flags.length ? r.stdout.trim() : JSON.parse(r.stdout);
};
const steps = (out: any) => Object.fromEntries(Object.entries<any>(out.steps).map(([name, step]) => [name, step.status]));
const ALL_OK = { channel_log: 'ok', unused_documents: 'ok', usage_ledger: 'ok', raw_files: 'ok', documents_per_type: 'ok', knowledge_check: 'ok' };

describe('scheduled cleanup', () => {
  test('puts away what expired, keeps the rest, and changes nothing on a second run', withDir(async dir => {
    seed(dir);
    const out = await clean(dir);
    expect(out.status).toBe('ok');
    expect(steps(out)).toEqual(ALL_OK);
    expect(chatRows(dir)).toEqual(['new']);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(false);
    expect(has(dir, 'raw/.archive/snapshot-old.md')).toBe(true);
    expect(has(dir, 'raw/snapshot-new.md')).toBe(true);
    expect(has(dir, 'compiled/.archive/unused-plan.md')).toBe(true);
    expect(has(dir, 'compiled/.archive/note-3.md')).toBe(true);
    expect(has(dir, 'compiled/note-2.md')).toBe(true);
    expect(fs.readFileSync(hermit(dir, 'state/usage-metrics.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(record(dir).finished_at).toBeString();

    const again = await clean(dir);
    expect(again.steps).toMatchObject({
      channel_log: { deleted: 0 }, unused_documents: { archived: 0 }, usage_ledger: { removed: 0 },
      raw_files: { archived: 0, purged: 0 }, documents_per_type: { archived: 0 },
    });
  }));

  test('a failed step is recorded and the others still run', withDir(async dir => {
    seed(dir);
    put(dir, 'raw/.archive', 'a file where the folder goes');
    const out = await clean(dir);
    expect(out.status).toBe('failed');
    expect(steps(out)).toEqual({ ...ALL_OK, raw_files: 'failed' });
    expect(chatRows(dir)).toEqual(['new']);
    expect(has(dir, 'compiled/.archive/note-3.md')).toBe(true);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
  }));

  test('a file it could not delete or move is a failed step', withDir(async dir => {
    seed(dir, { knowledge: { archive_retention_days: 30 } });
    // A folder named like a document cannot be deleted, and a read-only archive takes no moves.
    fs.mkdirSync(hermit(dir, 'raw/.archive/snapshot-2020-01-01.md'), { recursive: true });
    fs.mkdirSync(hermit(dir, 'compiled/.archive'), { recursive: true });
    fs.chmodSync(hermit(dir, 'compiled/.archive'), 0o500);
    try {
      const out = await clean(dir);
      expect(out.steps.raw_files).toMatchObject({ status: 'failed', archived: 1, purged: 1 });
      // Root ignores the folder's mode.
      if (process.getuid?.() !== 0) expect(out.steps.documents_per_type).toMatchObject({ status: 'failed', archived: 0 });
      expect(chatRows(dir)).toEqual(['new']);
    } finally { fs.chmodSync(hermit(dir, 'compiled/.archive'), 0o700); }
  }));

  test('an archive folder it cannot read is a failed step', withDir(async dir => {
    if (process.getuid?.() === 0) return; // root ignores the folder's mode
    seed(dir, { knowledge: { archive_retention_days: 30 } });
    fs.mkdirSync(hermit(dir, 'raw/.archive'), { recursive: true });
    fs.chmodSync(hermit(dir, 'raw/.archive'), 0o300);
    try {
      expect((await clean(dir)).steps.raw_files.status).toBe('failed');
    } finally { fs.chmodSync(hermit(dir, 'raw/.archive'), 0o700); }
  }));

  test('a fraction of a day never deletes archived files', withDir(async dir => {
    seed(dir, { knowledge: { archive_retention_days: 0.001 } });
    expect((await clean(dir)).steps.raw_files).toMatchObject({ archived: 1, purged: 0 });
    expect(has(dir, 'raw/.archive/snapshot-old.md')).toBe(true);
  }));

  test('a second run while one is cleaning changes nothing', withDir(async dir => {
    seed(dir);
    const lock = hermit(dir, 'state/maintenance.lock');
    expect(acquireLock(lock)).toBe(true);
    expect(await clean(dir)).toEqual({ error: 'already_running' });
    expect(await clean(dir, '--gate')).toBe('SKIP');
    expect(chatRows(dir)).toEqual(['new', 'old']);
    releaseLock(lock);
    expect((await clean(dir)).status).toBe('ok');
    expect(fs.existsSync(lock)).toBe(false);
  }));

  test.each([null, 0, -5, '90', 1.5])('a retention of %p deletes no chat message and says so', value => withDir(async dir => {
    seed(dir, { knowledge: { channel_log_retention_days: value } });
    const out = await clean(dir);
    expect(steps(out)).toEqual({ ...ALL_OK, channel_log: 'failed' });
    expect(chatRows(dir)).toEqual(['new', 'old']);
  })());

  test('a longer retention is kept to', withDir(async dir => {
    seed(dir, { knowledge: { channel_log_retention_days: 365 } });
    await clean(dir);
    expect(chatRows(dir)).toEqual(['new', 'old']);
  }));

  test('an unreadable config stops everything', withDir(async dir => {
    seed(dir);
    put(dir, 'config.json', '{ "knowledge": ');
    expect(await clean(dir)).toEqual({ error: 'config_unreadable' });
    expect(chatRows(dir)).toEqual(['new', 'old']);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
    expect(has(dir, 'compiled/unused-plan.md')).toBe(true);
  }));

  test('the daily reflection archives nothing', withDir(async dir => {
    seed(dir, { routines: [{ ...CLEANUP, enabled: false }, REPORT] });
    put(dir, 'raw/.archive/ancient.md', 'x');
    fs.utimesSync(hermit(dir, 'raw/.archive/ancient.md'), new Date(0), new Date(0));
    const r = await runPinnedScript('reflect-precheck.ts', hermit(dir), [hermit(dir), PLUGIN_ROOT], { cwd: dir });
    expect(JSON.parse(r.stdout).status).toBeString();
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
    expect(has(dir, 'raw/.archive/ancient.md')).toBe(true);
  }));
});

describe('notice about tidied documents', () => {
  test.each([
    ['report on', REPORT, null, false],
    ['report off', { ...REPORT, enabled: false }, null, true],
    ['report paused after failed runs', REPORT, 'failure', true],
    ['report held by its precheck', REPORT, 'held', false],
  ] as const)('%s', (_name, report, pause, told) => withDir(async dir => {
    seed(dir, { routines: [CLEANUP, report] });
    if (pause) put(dir, 'state/routine-paused.json', JSON.stringify({ [report.id]: { paused_at: daysAgo(1), failures: 3, entry_hash: entryHash(report), kind: pause } }));
    expect((await clean(dir)).status).toBe('ok');
    expect(chatRows(dir)).toEqual(['new']);
    if (told) {
      expect(sent(dir)).toContain('unused-plan');
      expect(sent(dir)).not.toContain('hermit');
      // Already told, so a report turned on later does not repeat it.
      expect(record(dir).tidied).toEqual([]);
    } else {
      expect(sent(dir)).toBe('');
      expect(record(dir).tidied).toMatchObject([{ stem: 'unused-plan', audience: 'shared' }]);
    }
    const before = sent(dir);
    await clean(dir);
    expect(sent(dir)).toBe(before);
  })());

  test('a name the home chat may not see never reaches it', withDir(async dir => {
    seed(dir, { operator_profile: 'non-technical', routines: [CLEANUP], channels: { custom: { ...SEND_SCRIPT.custom, maintainer_channel_id: 'M1' } } });
    page(dir, 'payroll', 'memo', 60, 'custom:HR');
    await clean(dir);
    const to = (chat: string) => sent(dir).split('\n').filter(line => line.startsWith(`${chat} `)).join('\n');
    expect(to('C1')).toContain('unused-plan');
    expect(to('C1')).not.toContain('payroll');
    expect(to('M1')).toContain('payroll');
  }));

  test('a notice that could not be sent keeps the names for the next report', withDir(async dir => {
    seed(dir, { routines: [CLEANUP] });
    fs.writeFileSync(path.join(dir, 'tools/send.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    pinFixtureScript(dir, 'tools/send.sh', 'send');
    await clean(dir);
    expect(record(dir).tidied).toMatchObject([{ stem: 'unused-plan' }]);
  }));

  test('with no report and no script that can send, documents stay until one of them exists', withDir(async dir => {
    const relayOnly = { custom: { enabled: true, default_chat_id: 'C1' } };
    seed(dir, { routines: [CLEANUP], channels: relayOnly });
    const out = await clean(dir);
    expect(out.status).toBe('ok');
    expect(out.steps.unused_documents).toMatchObject({ archived: 0, waiting: 'no way to tell the operator' });
    expect(has(dir, 'compiled/unused-plan.md')).toBe(true);
    expect(chatRows(dir)).toEqual(['new']);

    writeConfig(dir, { timezone: 'UTC', routines: [CLEANUP], channels: SEND_SCRIPT });
    await clean(dir);
    expect(has(dir, 'compiled/unused-plan.md')).toBe(false);
    expect(sent(dir)).toContain('unused-plan');
  }));

  test('with the report on, documents move on a channel no script can reach', withDir(async dir => {
    seed(dir, { channels: { custom: { enabled: true, default_chat_id: 'C1' } } });
    await clean(dir);
    expect(has(dir, 'compiled/unused-plan.md')).toBe(false);
    expect(record(dir).tidied).toMatchObject([{ stem: 'unused-plan' }]);
  }));
});

describe('as a routine precheck', () => {
  const HOURLY = { ...CLEANUP, schedule: '0 * * * *' };
  const poll = async (dir: string, hour: number) => (await runScript('routines.ts', {
    args: ['due', hermit(dir)], cwd: dir, env: { HERMIT_NOW: `2026-07-15T${String(hour).padStart(2, '0')}:00:30Z` },
  })).stdout;
  const events = (dir: string) => fs.readFileSync(hermit(dir, 'state/routine-metrics.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.routine_id === HOURLY.id).map(row => row.event);
  const hold = (dir: string) => has(dir, 'state/routine-paused.json') ? readJson(hermit(dir, 'state/routine-paused.json'))[HOURLY.id] : undefined;
  const prime = (dir: string, config: object) => {
    seed(dir, config);
    put(dir, 'state/routine-schedule.json', JSON.stringify({ [HOURLY.id]: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } }));
  };

  test('--gate answers SKIP, or HOLD when a step failed', withDir(async dir => {
    seed(dir);
    expect(await clean(dir, '--gate')).toBe('SKIP');
    put(dir, 'config.json', JSON.stringify({ routines: [CLEANUP], knowledge: { channel_log_retention_days: null } }));
    expect(await clean(dir, '--gate')).toBe('HOLD');
  }));

  test('a scheduled run cleans without waking the model, with the report off', withDir(async dir => {
    prime(dir, { routines: [HOURLY, { ...REPORT, enabled: false }] });
    expect(await poll(dir, 9)).toBe('');
    expect(events(dir)).toEqual(['skipped-precheck']);
    expect(chatRows(dir)).toEqual(['new']);
    expect(record(dir).started_at).toStartWith('2026-07-15T09:00:30');
  }));

  test('turned off, it changes nothing', withDir(async dir => {
    prime(dir, { routines: [{ ...HOURLY, enabled: false }, REPORT] });
    expect(await poll(dir, 9)).toBe('');
    expect(chatRows(dir)).toEqual(['new', 'old']);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
    expect(has(dir, 'state/maintenance.json')).toBe(false);
  }));

  test('an operator script named maintenance stays theirs', withDir(async dir => {
    prime(dir, { routines: [{ ...HOURLY, id: 'local', precheck: 'maintenance' }, { ...HOURLY, enabled: false }] });
    fs.writeFileSync(path.join(dir, 'maintenance'), '#!/bin/sh\ntouch mine-ran\necho SKIP\n', { mode: 0o755 });
    pinFixtureScript(dir, 'maintenance');
    const r = await runPinnedScript('routines.ts', hermit(dir), ['precheck', 'local', '--delivery', 'cron-create'], { cwd: dir });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skip', reason: 'gate_skip' });
    expect(fs.existsSync(path.join(dir, 'mine-ran'))).toBe(true);
    expect(chatRows(dir)).toEqual(['new', 'old']);
  }));

  test('turned off, a leftover scheduler job changes nothing either', withDir(async dir => {
    prime(dir, { routines: [{ ...HOURLY, enabled: false }, REPORT] });
    const r = await runPinnedScript('routines.ts', hermit(dir), ['precheck', HOURLY.id, '--delivery', 'cron-create'], { cwd: dir });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skip', reason: 'gate_skip' });
    expect(chatRows(dir)).toEqual(['new', 'old']);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
  }));

  test('turned off after the scheduler listed it, it changes nothing', withDir(async dir => {
    prime(dir, { routines: [{ ...HOURLY, enabled: false }, REPORT] });
    // The scheduler's copy of the routine still says on.
    expect(runGate(HOURLY, hermit(dir), '2026-07-15T09:00:00.000Z')).toEqual({ verdict: 'skip' });
    expect(chatRows(dir)).toEqual(['new', 'old']);
    expect(has(dir, 'raw/snapshot-old.md')).toBe(true);
    expect(has(dir, 'state/maintenance.json')).toBe(false);
  }));

  test('a run cut off by its timeout is held, not handed to the model', withDir(async dir => {
    prime(dir, { routines: [{ ...HOURLY, precheck_timeout_s: 1 }, REPORT] });
    // Reading a FIFO with no writer blocks the usage step.
    fs.rmSync(hermit(dir, 'state/usage-metrics.jsonl'));
    execFileSync('mkfifo', [hermit(dir, 'state/usage-metrics.jsonl')]);
    expect(await poll(dir, 9)).toBe('');
    expect(hold(dir)).toMatchObject({ kind: 'held', code: 'maintenance_failed' });
    expect(record(dir).finished_at).toBeNull();
    expect(composeHoldNotice(hermit(dir), {}, HOURLY, 'maintenance_failed').maintainer).toContain('the run did not finish');
  }));

  test('a failure sends one notice, is retried each run, and lifts by itself once fixed', withDir(async dir => {
    const broken = { timezone: 'UTC', routines: [HOURLY, REPORT], channels: SEND_SCRIPT, knowledge: { channel_log_retention_days: null } };
    prime(dir, broken);
    expect(await poll(dir, 9)).toBe('');
    expect(hold(dir)).toMatchObject({ kind: 'held', code: 'maintenance_failed', notice: 'sent' });
    expect(sent(dir)).toContain('the scheduled cleanup could not do everything');
    const before = sent(dir);
    expect(await poll(dir, 10)).toBe('');
    expect(record(dir).started_at).toStartWith('2026-07-15T10:00:30');
    expect(sent(dir)).toBe(before);

    writeConfig(dir, { ...broken, knowledge: {} });
    expect(await poll(dir, 11)).toBe('');
    expect(hold(dir)).toBeUndefined();
    expect(chatRows(dir)).toEqual(['new']);
    expect(sent(dir)).toBe(before);
  }));
});

describe('doctor maintenance check', () => {
  const ran = (days: number, extra: object = {}) => ({ started_at: daysAgo(days), finished_at: daysAgo(days), steps: { raw_files: { status: 'ok' } }, tidied: [], ...extra });
  const skipped = Array.from({ length: 2 }, () => JSON.stringify({ ts: daysAgo(3), routine_id: CLEANUP.id, event: 'skipped-stale' })).join('\n') + '\n';
  test.each([
    ['cleanup off', { ...CLEANUP, enabled: false }, null, '', 'ok', 'is off'],
    ['off with an old failure', { ...CLEANUP, enabled: false }, ran(90, { steps: { raw_files: { status: 'failed', error: 'x' } } }), '', 'ok', 'is off'],
    ['new install', CLEANUP, null, '', 'ok', 'pending'],
    ['never run, fires skipped', CLEANUP, null, skipped, 'warn', 'never run'],
    ['just ran', CLEANUP, ran(1), '', 'ok', 'all steps done'],
    ['one week missed', CLEANUP, ran(8), '', 'ok', 'all steps done'],
    ['two weeks missed', CLEANUP, ran(15), '', 'warn', 'two scheduled cleanups missed'],
    ['a failed step', CLEANUP, ran(1, { steps: { raw_files: { status: 'failed', error: 'exit 1' } } }), '', 'warn', 'raw_files (exit 1)'],
    ['running now', CLEANUP, ran(0, { finished_at: null }), '', 'ok', 'running'],
    ['cut off', CLEANUP, ran(1, { finished_at: null }), '', 'warn', 'did not finish'],
  ] as const)('%s', (_name, routine, state, metrics, status, detail) => withDir(dir => {
    writeConfig(dir, { timezone: 'UTC', routines: [routine] });
    if (state) put(dir, 'state/maintenance.json', JSON.stringify(state));
    if (metrics) put(dir, 'state/routine-metrics.jsonl', metrics);
    const result = checkMaintenance(resolvePaths(hermit(dir), PLUGIN_ROOT));
    expect(result.status).toBe(status);
    expect(result.detail).toContain(detail);
  })());
});
