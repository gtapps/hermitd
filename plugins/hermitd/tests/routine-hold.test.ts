// Contract tests for a routine's precheck answering `HOLD <code>`: the hold is kept
// in state/routine-paused.json (`kind: "held"`), sends one notice built from the
// routine's `hold_notes`, and lifts itself on the next SKIP or WAKE.
//
// Driven through `routines.ts` as a subprocess, like tests/routine-gate.test.ts.
//
// Usage: bun run test hermitd -- tests/routine-hold.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { killedMeanwhile, runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { dutyRows } from '../scripts/lib/duty-summary';
import { routineEventHealth } from '../scripts/lib/routines/history';
import { composeHoldNotice } from '../scripts/lib/routines/hold-notice';
import { pinFixtureScript } from './helpers/script-pins';
import { upgraded } from './helpers/access';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const readJson = (p: string): any => { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } };
const events = (dir: string): string[] => {
  try {
    return fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8').trim().split('\n').filter(Boolean)
      .map(l => JSON.parse(l)).filter(r => r.routine_id === 'gated').map(r => r.event);
  } catch { return []; }
};
const rows = (dir: string): any[] => {
  try {
    return fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
};
const pause = (dir: string) => readJson(hermit(dir, 'state', 'routine-paused.json'))?.gated ?? null;
const sent = (dir: string): string => {
  try { return fs.readFileSync(path.join(dir, 'sent.out'), 'utf-8'); } catch { return ''; }
};

const NOTE = 'The mail login expired. Run the mail CLI login on the host.';
const ROUTINE = (overrides: any = {}) => ({
  id: 'gated', skill: 'my-plugin:thing', schedule: '0 * * * *', enabled: true,
  precheck: 'tools/gate.sh', hold_notes: { mail_token: NOTE }, ...overrides,
});
const SEND_SCRIPT = { custom: { enabled: true, default_chat_id: 'C1', send_script: 'tools/send.sh' } };

function setup(dir: string, opts: { routine?: any; channels?: any } = {}) {
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify(upgraded({
    timezone: 'UTC', routines: [opts.routine ?? ROUTINE()], channels: opts.channels ?? SEND_SCRIPT,
  })));
  fs.writeFileSync(hermit(dir, 'state', 'routine-schedule.json'),
    JSON.stringify({ gated: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } }));
  sendScript(dir, 0);
}

function gate(dir: string, line: string, exit = 0) {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'gate.sh'), `#!/bin/sh\necho '${line}'\nexit ${exit}\n`, { mode: 0o755 });
  pinFixtureScript(dir, 'tools/gate.sh');
}

function sendScript(dir: string, exit: number) {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'send.sh'), `#!/bin/sh\ncat >> sent.out\necho >> sent.out\nexit ${exit}\n`, { mode: 0o755 });
  pinFixtureScript(dir, 'tools/send.sh', 'send');
}

// Per workdir, since tests may run concurrently.
const hours = new Map<string, number>();
/** One due poll, an hour after the last, so every poll has a fresh mark. */
function due(dir: string, env: Record<string, string> = {}) {
  const hour = hours.get(dir) ?? 9;
  hours.set(dir, hour + 1);
  return runScript('routines.ts', { args: ['due', hermit(dir)], env: { HERMIT_NOW: `2026-07-15T${String(hour).padStart(2, '0')}:00:30Z`, ...env } });
}

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const wd: Workdir = setupWorkdir();
    try { await fn(wd.dir); } finally { wd.cleanup(); }
  };
}

describe('HOLD: gate verdict', () => {
  test('a declared code holds without a wake and sends the operator note once', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)).toMatchObject({ kind: 'held', code: 'mail_token', notice: 'sent', failures: 0 });
    expect(events(dir)).toEqual(['held']);
    expect(rows(dir).find(r => r.event === 'held').detail).toBe('mail_token');
    expect(sent(dir)).toContain(`gated is on hold: ${NOTE} It starts again by itself once that's fixed.`);

    const before = sent(dir);
    expect((await due(dir)).stdout).toBe('');
    expect(events(dir)).toEqual(['held', 'skipped-held']);
    expect(sent(dir)).toBe(before);
  }));

  test('an agent killed during the first hold leaves both notices to the next one', withDir(async dir => {
    setup(dir);
    fs.writeFileSync(path.join(dir, 'tools/gate.sh'), "#!/bin/sh\ntouch tools/started\nwhile [ ! -e tools/go ]; do sleep 0.02; done\necho 'HOLD mail_token'\n", { mode: 0o755 });
    pinFixtureScript(dir, 'tools/gate.sh');
    await killedMeanwhile(path.join(dir, 'tools/started'), path.join(dir, 'tools/go'), env => due(dir, env));
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual([]);
    expect(sent(dir)).toBe('');
    await due(dir);
    expect(events(dir)).toEqual(['held']);
    expect(pause(dir)).toMatchObject({ kind: 'held', notice: 'sent' });
    expect(sent(dir).split('gated is on hold').length).toBe(2);
  }));

  test('an undeclared or bare HOLD is `other` with the generic line, and gate text never leaves', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD secret_payload_token');
    await due(dir);
    expect(pause(dir).code).toBe('other');
    expect(sent(dir)).toContain('its check found something it needs fixed first.');
    expect(fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8')).not.toContain('secret_payload_token');
    expect(sent(dir)).not.toContain('secret_payload_token');
  }));

  test('a failed run still wins over a HOLD line', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token', 3);
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['precheck-error', 'dispatched']);
  }));

  test('a builtin precheck answering HOLD is a bad verdict, not a hold', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ id: 'gated', precheck: 'later' }) });
    // The later builtin prints SKIP or WAKE; a builtin never reaches the HOLD parser.
    const { resolveGate } = await import('../scripts/lib/routines/gate');
    expect(resolveGate('later', dir).kind).toBe('builtin');
    await due(dir);
    expect(pause(dir)).toBeNull();
  }));
});

describe('HOLD: the weekly report example in docs/routine-authoring.md', () => {
  test('missing notes send one notice, late notes wake the run, a draft skips', withDir(async dir => {
    const doc = fs.readFileSync(path.join(import.meta.dir, '../docs/routine-authoring.md'), 'utf-8').split('## Weekly report precheck')[1].split('\n## ')[0];
    const routine = { ...JSON.parse(doc.match(/```json\n(.+)\n```/)![1]), enabled: true };
    const script = doc.match(/<<'SH'\n([\s\S]+?\n)SH\n/)![1];
    setup(dir, { routine });
    fs.writeFileSync(hermit(dir, 'state', 'routine-schedule.json'), JSON.stringify({ [routine.id]: { last_consumed_mark: '2026-07-17T08:00:00.000Z' } }));
    fs.writeFileSync(path.join(dir, routine.precheck), script, { mode: 0o755 });
    pinFixtureScript(dir, routine.precheck);
    fs.mkdirSync(path.join(dir, 'reports'));
    const friday = async (time: string) => (await due(dir, { HERMIT_NOW: `2026-07-17T${time}:30Z` })).stdout;

    expect(await friday('09:00')).toBe('');
    expect(await friday('09:30')).toBe('');
    fs.writeFileSync(path.join(dir, 'reports/ready.md'), 'Import complete.');
    expect(await friday('16:30')).toContain(`[hermit-routine:${routine.id}]`);
    fs.writeFileSync(path.join(dir, 'reports/draft.md'), 'Draft.');
    // 17:00 is past the last check, so the draft is tried on the next Friday.
    expect(await friday('17:00')).toBe('');
    expect((await due(dir, { HERMIT_NOW: '2026-07-24T09:00:30Z' })).stdout).toBe('');

    expect(rows(dir).map(r => r.event).filter(e => e !== 'skipped-late')).toEqual(['held', 'skipped-held', 'released', 'dispatched', 'skipped-precheck']);
    expect(sent(dir).split(routine.hold_notes.notes_missing).length).toBe(2);
  }));
});

describe('HOLD: lifting and errors', () => {
  test('SKIP lifts the hold and consumes; WAKE lifts and wakes', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    gate(dir, 'SKIP');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['held', 'released', 'skipped-precheck']);

    gate(dir, 'HOLD mail_token');
    await due(dir);
    gate(dir, 'WAKE');
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir).slice(-3)).toEqual(['held', 'released', 'dispatched']);
  }));

  test('a runtime error keeps the hold without a wake', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    gate(dir, 'garbage');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)?.kind).toBe('held');
    expect(events(dir)).toEqual(['held', 'precheck-error']);
  }));

  test('a resolve error (script gone) lifts the hold and wakes', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    fs.unlinkSync(path.join(dir, 'tools', 'gate.sh'));
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['held', 'released', 'precheck-error', 'dispatched']);
  }));

  test('a hold does not count toward the failure streak', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ max_consecutive_failures: 1 }) });
    gate(dir, 'HOLD mail_token');
    await due(dir);
    await due(dir);
    expect(pause(dir).failures).toBe(0);
    expect(events(dir).some(e => e.startsWith('failed-'))).toBe(false);
  }));
});

describe('HOLD: notice delivery', () => {
  test('a failed send stays pending and retries on the next HOLD', withDir(async dir => {
    setup(dir);
    sendScript(dir, 1);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    expect(pause(dir).notice).toBe('pending');
    sendScript(dir, 0);
    fs.rmSync(path.join(dir, 'sent.out'), { force: true });
    await due(dir);
    expect(pause(dir).notice).toBe('sent');
    expect(sent(dir)).toContain('gated is on hold');
  }));

  test('with no direct send path the fire wakes once and precheck hands the notice over', withDir(async dir => {
    setup(dir, { channels: { custom: { enabled: true, default_chat_id: 'C1' } } });
    gate(dir, 'HOLD mail_token');
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(events(dir)).toEqual(['held', 'dispatched']);

    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'monitor'], cwd: dir });
    const verdict = JSON.parse(r.stdout);
    expect(verdict).toMatchObject({ status: 'skip', reason: 'held', notice: { fallback: 'client' } });
    expect(verdict.notice.client).toContain(NOTE);
    expect(pause(dir).notice).toBe('sent');
    expect(events(dir)).toEqual(['held', 'dispatched', 'skipped-held']);

    // Delivered: later HOLDs stay silent and do not wake.
    expect((await due(dir)).stdout).toBe('');
    expect(events(dir).at(-1)).toBe('skipped-held');
  }));

  test('a failed schedule persist holds but stamps and sends nothing', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    expect((await due(dir, { HERMIT_DUE_FORCE_PERSIST_FAIL: '1' })).stdout).toBe('');
    expect(events(dir)).toEqual([]);
    expect(sent(dir)).toBe('');
  }));
});

describe('HOLD: fallback precheck', () => {
  test('cron-create precheck holds with the notice, then stays silent, then lifts', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    const first = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(first).toMatchObject({ status: 'skip', reason: 'held' });
    expect(first.notice.client).toContain(NOTE);
    expect(pause(dir)).toMatchObject({ kind: 'held', notice: 'sent' });

    const second = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(second).toEqual({ status: 'skip', reason: 'held' });

    gate(dir, 'WAKE');
    const third = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(third.status).toBe('proceed');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['held', 'skipped-held', 'released', 'started']);
  }));
});

describe('HOLD: finish, resume and surfacing', () => {
  test('a fired run lifts a hold and stamps released before fired', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    const r = await runScript('routines.ts', { args: ['finish', 'gated'], cwd: dir });
    expect(JSON.parse(r.stdout).status).toBe('fired');
    expect(pause(dir)).toBeNull();
    expect(events(dir).slice(-2)).toEqual(['released', 'fired']);
  }));

  test('a failed run leaves a hold alone', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ max_consecutive_failures: 1 }) });
    gate(dir, 'HOLD mail_token');
    await due(dir);
    await runScript('routines.ts', { args: ['finish', 'gated', '--failed'], cwd: dir });
    expect(pause(dir)).toMatchObject({ kind: 'held', code: 'mail_token' });
  }));

  test('resume lifts a hold and says so', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    const r = await runScript('routines.ts', { args: ['resume', 'gated'], cwd: dir });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'resumed', was: 'held' });
    expect(pause(dir)).toBeNull();
  }));

  test('health shows a hold apart from a failure pause', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    const report = JSON.parse((await runScript('routines.ts', { args: ['health', hermit(dir)], cwd: dir })).stdout);
    const row = report.routines.find((r: any) => r.id === 'gated');
    expect(row.paused).toBeNull();
    expect(row.held).toMatchObject({ code: 'mail_token' });
    expect(row.precheck_skips).toBe(0);
  }));

  test('held rows read as failing', () => {
    expect(routineEventHealth('held')).toBe('failing');
    expect(routineEventHealth('skipped-held')).toBe('failing');
    expect(routineEventHealth('released')).toBeNull();
  });

  test('a held duty reads as failing even after a precheck error', withDir(async dir => {
    setup(dir);
    gate(dir, 'HOLD mail_token');
    await due(dir);
    gate(dir, 'garbage');
    await due(dir);
    expect(events(dir).at(-1)).toBe('precheck-error');
    expect(dutyRows(hermit(dir)).find(r => r.name === 'routine:gated')?.health).toBe('failing');
  }));
});

describe('hold notice composition', () => {
  test('braces in a note are not expanded and the note is clipped', () => {
    const notice = composeHoldNotice('/nonexistent', {}, ROUTINE({ hold_notes: { x: `{routine} ${'a'.repeat(400)}` } }), 'x');
    expect(notice.client.startsWith('gated is on hold: {routine} ')).toBe(true);
    expect(notice.client.length).toBeLessThan(400);
    expect(notice.maintainer).toBe('Routine gated held by its precheck tools/gate.sh: x');
  });
});
