// Contract tests for a routine's precheck answering `PARK <code>`: the park is held
// in state/routine-paused.json (`kind: "parked"`), sends one notice built from the
// routine's `park_notes`, and lifts itself on the next SKIP or WAKE.
//
// Driven through `routines.ts` as a subprocess, like tests/routine-gate.test.ts.
//
// Usage: bun test tests/routine-park.test.ts   (from the plugin root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { dutyRows } from '../scripts/lib/duty-summary';
import { routineEventHealth } from '../scripts/lib/routines/history';
import { composeParkNotice } from '../scripts/lib/routines/park-notice';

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
  precheck: 'tools/gate.sh', park_notes: { mail_token: NOTE }, ...overrides,
});
const SEND_SCRIPT = { custom: { enabled: true, default_chat_id: 'C1', send_script: 'tools/send.sh' } };

function setup(dir: string, opts: { routine?: any; channels?: any } = {}) {
  fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({
    timezone: 'UTC', routines: [opts.routine ?? ROUTINE()], channels: opts.channels ?? SEND_SCRIPT,
  }));
  fs.writeFileSync(hermit(dir, 'state', 'routine-schedule.json'),
    JSON.stringify({ gated: { last_consumed_mark: '2026-07-15T08:00:00.000Z' } }));
  sendScript(dir, 0);
}

function gate(dir: string, line: string, exit = 0) {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'gate.sh'), `#!/bin/sh\necho '${line}'\nexit ${exit}\n`, { mode: 0o755 });
}

function sendScript(dir: string, exit: number) {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'send.sh'), `#!/bin/sh\ncat >> sent.out\necho >> sent.out\nexit ${exit}\n`, { mode: 0o755 });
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

describe('PARK — gate verdict', () => {
  test('a declared code parks without a wake and sends the operator note once', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)).toMatchObject({ kind: 'parked', code: 'mail_token', notice: 'sent', failures: 0 });
    expect(events(dir)).toEqual(['parked']);
    expect(rows(dir).find(r => r.event === 'parked').detail).toBe('mail_token');
    expect(sent(dir)).toContain(`gated is on hold: ${NOTE} It starts again by itself once that's fixed.`);

    const before = sent(dir);
    expect((await due(dir)).stdout).toBe('');
    expect(events(dir)).toEqual(['parked', 'skipped-parked']);
    expect(sent(dir)).toBe(before);
  }), 30000);

  test('an undeclared or bare PARK is `other` with the generic line, and gate text never leaves', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK secret_payload_token');
    await due(dir);
    expect(pause(dir).code).toBe('other');
    expect(sent(dir)).toContain('its check found something it needs fixed first.');
    expect(fs.readFileSync(hermit(dir, 'state', 'routine-metrics.jsonl'), 'utf-8')).not.toContain('secret_payload_token');
    expect(sent(dir)).not.toContain('secret_payload_token');
  }), 30000);

  test('a failed run still wins over a PARK line', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token', 3);
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['precheck-error', 'dispatched']);
  }), 30000);

  test('a builtin precheck answering PARK is a bad verdict, not a park', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ id: 'gated', precheck: 'later' }) });
    // The later builtin prints SKIP or WAKE; a builtin never reaches the PARK parser.
    const { resolveGate } = await import('../scripts/lib/routines/gate');
    expect(resolveGate('later', dir).kind).toBe('builtin');
    await due(dir);
    expect(pause(dir)).toBeNull();
  }), 30000);
});

describe('PARK — lifting and errors', () => {
  test('SKIP lifts the park and consumes; WAKE lifts and wakes', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    gate(dir, 'SKIP');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['parked', 'unparked', 'skipped-precheck']);

    gate(dir, 'PARK mail_token');
    await due(dir);
    gate(dir, 'WAKE');
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir).slice(-3)).toEqual(['parked', 'unparked', 'dispatched']);
  }), 30000);

  test('a runtime error keeps the park without a wake', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    gate(dir, 'garbage');
    expect((await due(dir)).stdout).toBe('');
    expect(pause(dir)?.kind).toBe('parked');
    expect(events(dir)).toEqual(['parked', 'precheck-error']);
  }), 30000);

  test('a resolve error (script gone) lifts the park and wakes', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    fs.unlinkSync(path.join(dir, 'tools', 'gate.sh'));
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['parked', 'unparked', 'precheck-error', 'dispatched']);
  }), 30000);

  test('a park does not count toward the failure streak', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ max_consecutive_failures: 1 }) });
    gate(dir, 'PARK mail_token');
    await due(dir);
    await due(dir);
    expect(pause(dir).failures).toBe(0);
    expect(events(dir).some(e => e.startsWith('failed-'))).toBe(false);
  }), 30000);
});

describe('PARK — notice delivery', () => {
  test('a failed send stays pending and retries on the next PARK', withDir(async dir => {
    setup(dir);
    sendScript(dir, 1);
    gate(dir, 'PARK mail_token');
    await due(dir);
    expect(pause(dir).notice).toBe('pending');
    sendScript(dir, 0);
    fs.rmSync(path.join(dir, 'sent.out'), { force: true });
    await due(dir);
    expect(pause(dir).notice).toBe('sent');
    expect(sent(dir)).toContain('gated is on hold');
  }), 30000);

  test('with no direct send path the fire wakes once and precheck hands the notice over', withDir(async dir => {
    setup(dir, { channels: { custom: { enabled: true, default_chat_id: 'C1' } } });
    gate(dir, 'PARK mail_token');
    expect((await due(dir)).stdout).toContain('[hermit-routine:gated]');
    expect(events(dir)).toEqual(['parked', 'dispatched']);

    const r = await runScript('routines.ts', { args: ['precheck', 'gated', 'monitor'], cwd: dir });
    const verdict = JSON.parse(r.stdout);
    expect(verdict).toMatchObject({ status: 'skip', reason: 'parked', notice: { fallback: 'client' } });
    expect(verdict.notice.client).toContain(NOTE);
    expect(pause(dir).notice).toBe('sent');
    expect(events(dir)).toEqual(['parked', 'dispatched', 'skipped-parked']);

    // Delivered: later PARKs stay silent and do not wake.
    expect((await due(dir)).stdout).toBe('');
    expect(events(dir).at(-1)).toBe('skipped-parked');
  }), 30000);

  test('a failed schedule persist parks but stamps and sends nothing', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    expect((await due(dir, { HERMIT_DUE_FORCE_PERSIST_FAIL: '1' })).stdout).toBe('');
    expect(events(dir)).toEqual([]);
    expect(sent(dir)).toBe('');
  }), 30000);
});

describe('PARK — fallback precheck', () => {
  test('cron-create precheck parks with the notice, then stays silent, then lifts', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    const first = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(first).toMatchObject({ status: 'skip', reason: 'parked' });
    expect(first.notice.client).toContain(NOTE);
    expect(pause(dir)).toMatchObject({ kind: 'parked', notice: 'sent' });

    const second = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(second).toEqual({ status: 'skip', reason: 'parked' });

    gate(dir, 'WAKE');
    const third = JSON.parse((await runScript('routines.ts', { args: ['precheck', 'gated', 'cron-create'], cwd: dir })).stdout);
    expect(third.status).toBe('proceed');
    expect(pause(dir)).toBeNull();
    expect(events(dir)).toEqual(['parked', 'skipped-parked', 'unparked', 'started']);
  }), 30000);
});

describe('PARK — finish, resume and surfacing', () => {
  test('a fired run lifts a park and stamps unparked before fired', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    const r = await runScript('routines.ts', { args: ['finish', 'gated'], cwd: dir });
    expect(JSON.parse(r.stdout).status).toBe('fired');
    expect(pause(dir)).toBeNull();
    expect(events(dir).slice(-2)).toEqual(['unparked', 'fired']);
  }), 30000);

  test('a failed run leaves a park alone', withDir(async dir => {
    setup(dir, { routine: ROUTINE({ max_consecutive_failures: 1 }) });
    gate(dir, 'PARK mail_token');
    await due(dir);
    await runScript('routines.ts', { args: ['finish', 'gated', '--failed'], cwd: dir });
    expect(pause(dir)).toMatchObject({ kind: 'parked', code: 'mail_token' });
  }), 30000);

  test('resume lifts a park and says so', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    const r = await runScript('routines.ts', { args: ['resume', 'gated'], cwd: dir });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'resumed', was: 'parked' });
    expect(pause(dir)).toBeNull();
  }), 30000);

  test('health shows a park apart from a failure pause', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    const report = JSON.parse((await runScript('routines.ts', { args: ['health', hermit(dir)] })).stdout);
    const row = report.routines.find((r: any) => r.id === 'gated');
    expect(row.paused).toBeNull();
    expect(row.parked).toMatchObject({ code: 'mail_token' });
    expect(row.precheck_skips).toBe(0);
  }), 30000);

  test('parked rows read as failing', () => {
    expect(routineEventHealth('parked')).toBe('failing');
    expect(routineEventHealth('skipped-parked')).toBe('failing');
    expect(routineEventHealth('unparked')).toBeNull();
  });

  test('a parked duty reads as failing even after a precheck error', withDir(async dir => {
    setup(dir);
    gate(dir, 'PARK mail_token');
    await due(dir);
    gate(dir, 'garbage');
    await due(dir);
    expect(events(dir).at(-1)).toBe('precheck-error');
    expect(dutyRows(hermit(dir)).find(r => r.name === 'routine:gated')?.health).toBe('failing');
  }), 30000);
});

describe('park notice composition', () => {
  test('braces in a note are not expanded and the note is clipped', () => {
    const notice = composeParkNotice('/nonexistent', {}, ROUTINE({ park_notes: { x: `{routine} ${'a'.repeat(400)}` } }), 'x');
    expect(notice.client.startsWith('gated is on hold: {routine} ')).toBe(true);
    expect(notice.client.length).toBeLessThan(400);
    expect(notice.maintainer).toBe('Routine gated parked by its precheck tools/gate.sh: x');
  });
});
