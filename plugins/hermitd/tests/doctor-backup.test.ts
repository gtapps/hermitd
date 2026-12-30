// The doctor's `backup` check: the only path from a model-free backup back into a
// session, so its thresholds are the thing worth pinning. Two missed scheduled
// windows warn; one does not (a reboot or a busy tick looks like one miss, and a
// check that cries at that gets ignored).

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkBackup, resolvePaths } from '../scripts/doctor-check';
import { evaluateBackupDue } from '../scripts/lib/backup';
import { memoryDirFor } from '../scripts/lib/cc-compat';
import { PLUGIN_ROOT } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-doctor-backup-');
afterAll(cleanup);

const HOUR = 3600_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

function fixture(backup: any, status?: any, schedule: any = { version: 1, last_consumed_mark: iso(5 * 60_000) }, dir = freshDir()) {
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({ timezone: 'UTC', backup }));
  if (status) fs.writeFileSync(path.join(hermit, 'state', 'backup-status.json'), JSON.stringify(status));
  if (schedule) fs.writeFileSync(path.join(hermit, 'state', 'backup-schedule.json'), JSON.stringify(schedule));
  // Whose folder it is comes from the config; `folder: 'agent'` also needs the repository.
  if (backup?.folder) execFileSync('git', ['init', '-q', dir]);
  return checkBackup(resolvePaths(hermit, PLUGIN_ROOT));
}

// Hourly, so "two missed windows" is reachable without faking the clock.
const HOURLY = { enabled: true, folder: 'agent', schedule: '0 * * * *', remote: '/srv/x.git', push: true, include: [] };

describe('doctor: backup', () => {
  test('turned off is ok, and says so', () => {
    const r = fixture({ enabled: false, schedule: '0 3 * * *', remote: null, push: true, include: [] });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('turned off');
  });

  test('configured but not yet run is ok while the first window is still ahead', () => {
    const r = fixture(HOURLY, { version: 1, first_attempt_at: iso(5 * 60_000) });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('first run pending');
  });

  test('without a watchdog there is no nightly run to miss', () => {
    expect(fixture(undefined, undefined, null)).toMatchObject({ status: 'ok', detail: expect.stringContaining('starts with the always-on agent') });
    expect(fixture(HOURLY, { version: 1, last_success_at: iso(500 * HOUR) }, null).status).toBe('ok');
  });

  test('says when the memory is kept where it is not saved', () => {
    const configDir = freshDir();
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{"autoMemoryDirectory":"/srv/notes"}');
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      expect(fixture({ ...HOURLY, remote: null }, { version: 1, last_success_at: iso(10 * 60_000) }))
        .toMatchObject({ status: 'ok', detail: expect.stringContaining('the memory is in /srv/notes') });
      // Another backup problem does not hide it.
      expect(fixture({ ...HOURLY, remote: null }, { version: 1, last_success_at: iso(10 * 60_000), copy_low_disk: true }))
        .toMatchObject({ status: 'warn', detail: expect.stringMatching(/nearly full.*the memory is in \/srv\/notes/) });
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior;
    }
  });

  test('an empty memory beside a saved one warns, before the first run and with backups off', () => {
    const configDir = freshDir(), dir = freshDir();
    const saved = path.join(dir, '.hermit/memory-mirror/memory');
    fs.mkdirSync(saved, { recursive: true });
    fs.writeFileSync(path.join(saved, 'MEMORY.md'), '- saved\n');
    const live = memoryDirFor(dir, configDir);
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, '.DS_Store'), 'x');
    const prior = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      for (const backup of [HOURLY, { ...HOURLY, enabled: false }]) {
        expect(fixture(backup, undefined, null, dir)).toMatchObject({ status: 'warn', detail: expect.stringContaining('#put-the-saved-memory-back') });
      }
      // The guide's two steps settle it.
      fs.renameSync(saved, path.join(dir, '.hermit/memory'));
      fs.mkdirSync(path.join(dir, '.claude'));
      fs.writeFileSync(path.join(dir, '.claude/settings.local.json'), JSON.stringify({ autoMemoryDirectory: path.join(dir, '.hermit/memory') }));
      expect(fixture(HOURLY, undefined, null, dir).status).toBe('ok');
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior;
    }
  });

  test('says whose folder it is when only the private copy is kept', () => {
    const done = { version: 1, last_success_at: iso(10 * 60_000) };
    const local = { ...HOURLY, remote: null };
    expect(fixture({ ...local, folder: 'shared' }, done)).toMatchObject({ status: 'ok', detail: expect.stringContaining('private copy only: this folder is also a project') });
    expect(fixture({ ...local, folder: undefined }, done)).toMatchObject({ status: 'ok', detail: expect.stringContaining('no Git repository') });
    expect(fixture(local, done).detail).not.toContain('private copy only');
  });

  test('a remote that nothing is sent to warns until it is settled', () => {
    // An older mirror backup pushed; `push` still says how that went.
    const r = fixture({ ...HOURLY, folder: 'shared' }, { version: 1, last_success_at: iso(10 * 60_000), push: 'ok' });
    expect(r).toMatchObject({ status: 'warn', detail: expect.stringContaining('nothing is sent there') });
  });

  test('a copy cut short by a full disk warns, a very large file is only named', () => {
    const done = { version: 1, last_success_at: iso(10 * 60_000), push: 'ok' };
    expect(fixture(HOURLY, { ...done, copy_low_disk: true })).toMatchObject({ status: 'warn', detail: expect.stringContaining('nearly full') });
    expect(fixture(HOURLY, { ...done, copy_too_large: ['data/big.bin'] })).toMatchObject({ status: 'ok', detail: expect.stringContaining('first data/big.bin') });
  });

  test('paths the private copy could not read are a warning', () => {
    const r = fixture(HOURLY, { version: 1, last_success_at: iso(10 * 60_000), push: 'ok', copy_skipped: ['.hermit/raw/x'] });
    expect(r).toMatchObject({ status: 'warn', detail: expect.stringContaining('first .hermit/raw/x') });
  });

  test('a recent success is ok and reports its age', () => {
    const r = fixture(HOURLY, { version: 1, last_success_at: iso(10 * 60_000), push: 'ok' });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('last success');
  });

  // The boundary is "older than the second-most-recent scheduled minute", so these
  // two anchor on the real hour marks rather than a fixed offset — a fixed offset
  // lands on either side of the boundary depending on the wall clock.
  const prevHourBoundary = (n: number) => {
    const d = new Date();
    d.setMinutes(0, 0, 0);
    return d.getTime() - n * HOUR;
  };

  test('one missed window does not warn', () => {
    // Succeeded just after the second-most-recent fire: exactly one window since.
    const r = fixture(HOURLY, { version: 1, last_success_at: new Date(prevHourBoundary(1) + 60_000).toISOString(), push: 'ok' });
    expect(r.status).toBe('ok');
  });

  test('two missed windows warn and name the last result', () => {
    const r = fixture(HOURLY, {
      version: 1, last_success_at: new Date(prevHourBoundary(1) - 60_000).toISOString(),
      last_result: 'dirty-index',
      last_error: 'index has staged changes; commit or unstage them first', push: 'ok',
    });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('two scheduled runs missed');
    expect(r.detail).toContain('backup run');
    expect(r.detail).toContain('dirty-index');
  });

  describe('when no run has ever recorded anything', () => {
    // The watchdog's own ticks, every 5 minutes from `from` until now. Each due window is spent and leaves no status.
    function ticking(from: number) {
      const hermit = path.join(freshDir(), '.hermit');
      fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
      const config = { timezone: 'UTC', backup: { ...HOURLY, remote: null } };
      fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
      const tick = (at: number) => evaluateBackupDue(config, hermit, new Date(at));
      const now = Date.now();
      for (let at = from; at < now; at += 5 * 60_000) tick(at);
      tick(now);
      return { hermit, config, tick, check: () => checkBackup(resolvePaths(hermit, PLUGIN_ROOT)) };
    }

    test('a new agent is pending', () => {
      expect(ticking(Date.now()).check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('first run pending') });
    });

    test('one window passed is still pending', () => {
      expect(ticking(prevHourBoundary(0) - 60_000).check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('first run pending') });
    });

    test('two windows passed warns, however long the watchdog keeps ticking', () => {
      for (const windows of [1, 30]) {
        expect(ticking(prevHourBoundary(windows) - 60_000).check()).toMatchObject({
          status: 'warn', detail: expect.stringContaining('two scheduled runs missed; never succeeded (no run recorded)'),
        });
      }
    });

    test('windows from before the schedule became more frequent do not count', () => {
      const { hermit, config, tick, check } = ticking(Date.now());
      const schedule = path.join(hermit, 'state', 'backup-schedule.json');
      const long = prevHourBoundary(30);
      // One window fired 30 hours ago and recorded nothing. None has fired since.
      fs.rmSync(schedule);
      tick(long - 60_000);
      expect(tick(long)).toBe(true);
      // Half a year away, so it cannot fire today.
      config.backup.schedule = `0 0 1 ${(new Date().getUTCMonth() + 6) % 12 + 1} *`;
      tick(Date.now());
      config.backup.schedule = HOURLY.schedule;
      expect(check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('first run pending') });
    });

    test('a schedule too sparse to judge by its windows still warns after two runs', () => {
      const monthly = { ...HOURLY, schedule: '0 3 1 * *' };
      const after = (fired: number) => fixture(monthly, undefined, { version: 1, last_consumed_mark: iso(5 * 60_000), fired });
      expect(after(1)).toMatchObject({ status: 'ok', detail: expect.stringContaining('first run pending') });
      expect(after(2)).toMatchObject({ status: 'warn', detail: expect.stringContaining('no run recorded') });
    });

    test('an agent restored without its backup state files starts over', () => {
      const { hermit, tick, check } = ticking(prevHourBoundary(5));
      for (const file of ['backup-status.json', 'backup-schedule.json']) fs.rmSync(path.join(hermit, 'state', file), { force: true });
      expect(check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('starts with the always-on agent') });
      tick(Date.now());
      expect(check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('first run pending') });
    });
  });

  test('configured long ago with no run at all warns', () => {
    const r = fixture(HOURLY, { version: 1, first_attempt_at: iso(5 * HOUR) });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('never succeeded');
  });

  test('a diverged remote warns and points at the manual reconcile', () => {
    const r = fixture(HOURLY, {
      version: 1, last_success_at: iso(10 * 60_000), last_result: 'committed',
      push: 'diverged', consecutive_push_failures: 1,
    });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('docs/backup.md');
    expect(r.detail).not.toContain('backup run');
  });

  test('three consecutive push failures warn with the last error', () => {
    const r = fixture(HOURLY, {
      version: 1, last_success_at: iso(10 * 60_000), push: 'failed',
      consecutive_push_failures: 3, last_push_error: 'could not read Username',
    });
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('push failing');
    expect(r.detail).toContain('backup run');
    expect(r.detail).toContain('could not read Username');
  });

  test('push failures below the floor stay ok', () => {
    const r = fixture(HOURLY, {
      version: 1, last_success_at: iso(10 * 60_000), push: 'failed', consecutive_push_failures: 2,
    });
    expect(r.status).toBe('ok');
  });

  test('never fails — a stale backup is not a liveness problem', () => {
    const r = fixture(HOURLY, { version: 1, last_success_at: iso(500 * HOUR), last_result: 'error', last_error: 'x' });
    expect(r.status).toBe('warn');
    expect(r.status).not.toBe('fail');
  });
});
