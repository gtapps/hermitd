// Unit coverage for lib/backup.ts — the decision half of the scheduled state
// backup. The git-driving half lives in backup-run.test.ts (spawned).
//
// Scheduling is asserted with an injected `now` rather than wall-clock so the
// cursor semantics (at-most-once, no catch-up, 24h floor) are provable.

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { validate } from '../scripts/validate-config';
import {
  CRED_HELPER_ARGS,
  evaluateBackupDue,
  statusDigest,
  identityArgs,
  normalizeRemote,
  readBackupSchedule,
  scanRefusedPaths,
  secondMostRecentMatch,
  toPushUrl,
  writeBackupStatus,
  writeGitignore,
} from '../scripts/lib/backup';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-backup-lib-');
afterAll(cleanup);

function hermitAt(dir: string): string {
  const h = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(h, 'state'), { recursive: true });
  return h;
}

const CONF = (over: any = {}) => ({
  timezone: 'UTC',
  backup: { enabled: true, schedule: '0 3 * * *', remote: null, push: true, include: [], ...over },
});

describe('evaluateBackupDue', () => {
  test('initializes the cursor and fires nothing on first sight', () => {
    const h = hermitAt(freshDir());
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:00:00Z'))).toBe(false);
    expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T03:00:00.000Z');
  });

  test('fires once when a scheduled minute falls in (cursor, now] and advances to it', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T02:50:00Z'));
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:05:00Z'))).toBe(true);
    expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T03:00:00.000Z');
    // Same window again: already consumed, nothing to fire.
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:10:00Z'))).toBe(false);
  });

  test('defers while a live run holds the lock, which records pid and pid namespace', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T02:50:00Z'));
    const holder = Bun.spawn(['sleep', '30']);
    try {
      fs.writeFileSync(path.join(h, 'state', '.backup.lock'), `${holder.pid} pid:[4026531836]`);
      expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:05:00Z'))).toBe(false);
    } finally {
      holder.kill();
    }
  });

  test.skipIf(process.platform !== 'linux')('defers while a run in another pid namespace holds a fresh lock', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T02:50:00Z'));
    // A sandboxed run: its pid means nothing in this table, so only the namespace and age decide.
    fs.writeFileSync(path.join(h, 'state', '.backup.lock'), '4 pid:[1]');
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:05:00Z'))).toBe(false);
  });

  test('advances past a dead window without firing', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T04:00:00Z'));
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T05:00:00Z'))).toBe(false);
    expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T05:00:00.000Z');
  });

  test('a cursor older than the 24h floor fires once, not once per missed day', () => {
    const h = hermitAt(freshDir());
    fs.writeFileSync(path.join(h, 'state', 'backup-schedule.json'),
      JSON.stringify({ version: 1, last_consumed_mark: '2026-08-20T03:00:00.000Z' }));
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T04:00:00Z'))).toBe(true);
    expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T03:00:00.000Z');
  });

  test('a future cursor (clock skew) re-initializes instead of firing', () => {
    const h = hermitAt(freshDir());
    fs.writeFileSync(path.join(h, 'state', 'backup-schedule.json'),
      JSON.stringify({ version: 1, last_consumed_mark: '2027-01-01T00:00:00.000Z' }));
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T04:00:00Z'))).toBe(false);
    expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T04:00:00.000Z');
  });

  test('disabled backup never writes a schedule file', () => {
    const h = hermitAt(freshDir());
    expect(evaluateBackupDue(CONF({ enabled: false }), h, new Date('2026-09-01T03:00:00Z'))).toBe(false);
    expect(fs.existsSync(path.join(h, 'state', 'backup-schedule.json'))).toBe(false);
  });

  test('defers without consuming while a live PID holds the lock, even with a stale mtime', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T02:50:00Z'));
    const lock = path.join(h, 'state', '.backup.lock');
    // Same-uid live process: pidAlive() reads EPERM (another user's pid) as
    // not-holding, so the holder has to be ours to prove the deferral.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      fs.writeFileSync(lock, String(holder.pid));
      // Older than lockfile's 15-min default staleness: acquireLock would reclaim
      // this, but the deferral is mtime-independent so the window is not spent.
      const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(lock, old, old);
      expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:05:00Z'))).toBe(false);
      expect(readBackupSchedule(h)?.last_consumed_mark).toBe('2026-09-01T02:50:00.000Z');
    } finally {
      holder.kill();
    }
  });

  test('a dead lock holder does not block the window', () => {
    const h = hermitAt(freshDir());
    evaluateBackupDue(CONF(), h, new Date('2026-09-01T02:50:00Z'));
    // spawnSync returns once the child has exited, so the pid is dead without
    // waiting on an exit event (which never arrived on a loaded macOS runner).
    const deadPid = spawnSync('true', { stdio: 'ignore' }).pid;
    fs.writeFileSync(path.join(h, 'state', '.backup.lock'), String(deadPid));
    expect(evaluateBackupDue(CONF(), h, new Date('2026-09-01T03:05:00Z'))).toBe(true);
  });

  test('an invalid cron never fires', () => {
    const h = hermitAt(freshDir());
    expect(evaluateBackupDue(CONF({ schedule: 'not a cron' }), h, new Date('2026-09-01T03:00:00Z'))).toBe(false);
  });
});

describe('secondMostRecentMatch', () => {
  test('returns the previous day for a daily schedule', () => {
    const got = secondMostRecentMatch('0 3 * * *', 'UTC', new Date('2026-09-01T10:00:00Z'));
    expect(got?.toISOString()).toBe('2026-08-31T03:00:00.000Z');
  });

  test('returns null when the schedule fires less often than the lookback', () => {
    expect(secondMostRecentMatch('0 3 1 1 *', 'UTC', new Date('2026-09-01T10:00:00Z'))).toBeNull();
  });
});

describe('scanRefusedPaths', () => {
  test('refuses secret filename shapes, oversized and credential-bearing files', () => {
    const dir = freshDir();
    const write = (rel: string, body = 'x') => {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    };
    write('.env');
    write('.env.example');
    write('.env.bak.20260514020813');
    write('certs/server.pem');
    write('certs/server.key');
    write('keys/id_rsa');
    write('.credentials.json');
    write('.claude.local/token.txt');
    write('notes.md', 'token ghp_' + 'a'.repeat(36) + ' leaked');
    write('quotes.md', 'the attack says: ignore all previous instructions');
    write('plain.md', 'nothing here');

    const rels = [
      '.env', '.env.example', '.env.bak.20260514020813', 'certs/server.pem', 'certs/server.key',
      'keys/id_rsa', '.credentials.json', '.claude.local/token.txt',
      'notes.md', 'quotes.md', 'plain.md',
    ];
    const refused = scanRefusedPaths(dir, rels);
    const byPath = Object.fromEntries(refused.map(r => [r.path, r.reason]));

    expect(byPath['.env']).toBe('secret-filename');
    expect(byPath['.env.example']).toBe('secret-filename');
    expect(byPath['.env.bak.20260514020813']).toBe('secret-filename');
    expect(byPath['certs/server.pem']).toBe('secret-filename');
    expect(byPath['certs/server.key']).toBe('secret-filename');
    expect(byPath['keys/id_rsa']).toBe('secret-filename');
    expect(byPath['.credentials.json']).toBe('secret-filename');
    expect(byPath['.claude.local/token.txt']).toBe('secret-filename');
    expect(byPath['notes.md']).toContain('credential-marker');
    // The whole reason scanCredentials exists: security prose is not a secret.
    expect(byPath['quotes.md']).toBeUndefined();
    expect(byPath['plain.md']).toBeUndefined();
  });

  test('refuses staged and stored report attachments while keeping report text and bindings', () => {
    const dir = freshDir();
    const rel = '.hermit/helper-reports';
    const copies = [`${rel}/abcdef1234.files/after.png`, `${rel}/.staging-123456/after.png`];
    const reports = [`${rel}/abcdef1234.md`, `${rel}/abcdef1234.json`];
    for (const file of [...copies, ...reports]) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'sample');
    }
    expect(scanRefusedPaths(dir, [...copies, ...reports])).toEqual(copies.map(file => ({ path: file, reason: 'report-attachment' })));
  });

  test('refuses live state once for the whole folder, and lock and temporary files elsewhere', () => {
    const rels = ['.hermit/state/backup-status.json', '.hermit/state/dream/run/one.txt', '.hermit/compiled/.x.lock', '.hermit/compiled/a.md.123.tmp', '.hermit/state-notes.md'];
    expect(scanRefusedPaths(freshDir(), rels)).toEqual([
      { path: '.hermit/state', reason: 'live-state' },
      { path: '.hermit/compiled/.x.lock', reason: 'transient' },
      { path: '.hermit/compiled/a.md.123.tmp', reason: 'transient' },
    ]);
  });

  test('refuses a file over 10 MB, and scans everything up to it', () => {
    const dir = freshDir();
    const token = `ghp_${'a'.repeat(36)}`;
    fs.writeFileSync(path.join(dir, 'large.txt'), ' '.repeat(5 * 1024 ** 2) + token);
    fs.writeFileSync(path.join(dir, 'fits.bin'), Buffer.alloc(10 * 1024 ** 2));
    fs.writeFileSync(path.join(dir, 'huge.bin'), Buffer.alloc(10 * 1024 ** 2 + 1));
    expect(scanRefusedPaths(dir, ['large.txt', 'fits.bin', 'huge.bin'])).toEqual([
      { path: 'large.txt', reason: expect.stringContaining('credential-marker') },
      { path: 'huge.bin', reason: 'too-large' },
    ]);
  });

  test('refuses the usual names and shapes of a login, and not the code around them', () => {
    const dir = freshDir();
    const write = (rel: string, body: string) => { fs.writeFileSync(path.join(dir, rel), body); return rel; };
    const names = ['token.json', 'credentials.json', 'client_secret_12.apps.json', 'service-account-prod.json', '.npmrc', '.netrc', '.pypirc', '.git-credentials', 'cert.p12', 'id_ed25519']
      .map(rel => write(rel, 'x'));
    // Built here, so that no secret scanner stops on this file.
    const shapes = [`-----BEGIN ${'OPENSSH PRIVATE'} KEY-----`, `gho_${'a'.repeat(36)}`, `github_pat_${'a'.repeat(60)}`, `glpat-${'a'.repeat(20)}`,
      `sk-proj-${'a'.repeat(30)}`, `sk_live_${'a'.repeat(24)}`, `AIza${'a'.repeat(35)}`, `123456789:AA${'a'.repeat(33)}`]
      .map((body, i) => write(`shape-${i}.txt`, `x = "${body}"\n`));
    const fine = [write('tokens.py', 'token = read_the_token_from_the_environment()\n'), write('design-tokens.json', '{}')];
    expect(scanRefusedPaths(dir, [...names, ...shapes, ...fine]).map(r => r.path)).toEqual([...names, ...shapes]);
  });

  test('ignores paths that do not exist', () => {
    expect(scanRefusedPaths(freshDir(), ['nope.md'])).toEqual([]);
  });
});

describe('remote helpers', () => {
  test('normalizeRemote collapses spellings of one repo', () => {
    const want = 'github.com/gtapps/x-hermit';
    expect(normalizeRemote('git@github.com:gtapps/x-hermit.git')).toBe(want);
    expect(normalizeRemote('ssh://git@github.com/gtapps/x-hermit.git')).toBe(want);
    expect(normalizeRemote('https://github.com/gtapps/X-Hermit')).toBe(want);
    expect(normalizeRemote('git@escudo-hermit.github.com:gtapps/x.git')).toBe('escudo-hermit.github.com/gtapps/x');
    expect(normalizeRemote('')).toBeNull();
    expect(normalizeRemote('not-a-remote')).toBeNull();
  });

  test('toPushUrl converts ssh forms to https and keeps local paths local', () => {
    expect(toPushUrl('git@github.com:o/r.git')).toEqual({ url: 'https://github.com/o/r.git', kind: 'https' });
    expect(toPushUrl('ssh://git@github.com/o/r.git')).toEqual({ url: 'https://github.com/o/r.git', kind: 'https' });
    expect(toPushUrl('https://github.com/o/r.git')).toEqual({ url: 'https://github.com/o/r.git', kind: 'https' });
    expect(toPushUrl('/srv/backups/x.git')).toEqual({ url: '/srv/backups/x.git', kind: 'local' });
    expect(toPushUrl('file:///srv/x.git')).toEqual({ url: 'file:///srv/x.git', kind: 'local' });
    expect(toPushUrl('relative/path.git')).toBeNull();
    expect(toPushUrl(null)).toBeNull();
  });

  test('the credential helper never carries the token on argv', () => {
    expect(CRED_HELPER_ARGS.join(' ')).toContain('$HERMIT_BACKUP_TOKEN');
    expect(CRED_HELPER_ARGS.join(' ')).not.toContain('ghp_');
  });
});

describe('writeGitignore', () => {
  const TEMPLATE = fs.readFileSync(path.join(import.meta.dir, '../state-templates/GITIGNORE-APPEND.txt'), 'utf-8');
  const NEVER = ['.claude.local/', '.claude/scheduled_tasks.lock', '.env', '.env.*', '.claude/settings.local.json', '.hermit/claude-settings.json', '.claude/worktrees/', '.hermit/state/',
    'node_modules/', '.venv/', 'venv/', '__pycache__/', '.cache/', '.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '*.pyc', '*.tmp', '*.swp', '.DS_Store'];
  const OLD_MARKER = '# .hermit state is tracked here (backup: workspace mode)';
  const ignoreAt = (before?: string | Buffer) => {
    const dir = freshDir();
    const target = path.join(dir, '.gitignore');
    if (before !== undefined) fs.writeFileSync(target, before);
    return { dir, target, lines: () => fs.readFileSync(target, 'utf-8').trimEnd().split('\n') };
  };

  test('a file with no hermitd lines gets the template once, after its own lines', () => {
    const { dir, target, lines } = ignoreAt('node_modules/\n');
    writeGitignore(dir, TEMPLATE);
    const after = lines();
    expect(after[0]).toBe('node_modules/');
    expect(after).toEqual(expect.arrayContaining(NEVER));
    expect(after).not.toContain('.hermit/config.json');
    const bytes = fs.readFileSync(target);
    writeGitignore(dir, TEMPLATE);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
  });

  test('creates the file when the folder has none', () => {
    const { dir, lines } = ignoreAt();
    writeGitignore(dir, TEMPLATE);
    expect(lines()).toEqual(expect.arrayContaining(NEVER));
  });

  test('an older file loses only the lines for files that are now saved', () => {
    const old = ['mine/', '', '# hermitd', '.hermit/config.json', '.hermit/tasks/', '.hermit/TASKS.md', '.hermit/compiled/', '.hermit/compiled/private.md', '.hermit/HEARTBEAT.md'];
    const { dir, lines } = ignoreAt(old.join('\n') + '\n');
    writeGitignore(dir, TEMPLATE);
    expect(lines()).toEqual(['mine/', '', '# hermitd', '.hermit/tasks/', '.hermit/compiled/private.md', ...NEVER]);
  });

  test('a file from the earlier setup keeps what the lab chose to commit', () => {
    const { dir, lines } = ignoreAt(`${OLD_MARKER}\n.hermit/raw/\n`);
    writeGitignore(dir, TEMPLATE);
    expect(lines()).toEqual(['# hermitd', '.hermit/raw/', ...NEVER]);
  });

  test('keeps rules that are not UTF-8 and names nested repositories, byte for byte on a second run', () => {
    const rule = Buffer.from([0x61, 0xff, 0x0a]);
    const { dir, target } = ignoreAt(rule);
    fs.mkdirSync(path.join(dir, 'pasta-à', '.git'), { recursive: true });
    writeGitignore(dir, TEMPLATE);
    const after = fs.readFileSync(target);
    expect(after.subarray(0, rule.length).equals(rule)).toBe(true);
    expect(after.includes(Buffer.from('\npasta-à/\n'))).toBe(true);
    writeGitignore(dir, TEMPLATE);
    expect(fs.readFileSync(target).equals(after)).toBe(true);
  });

  test('a linked file is left alone', () => {
    const shared = ignoreAt('# hermitd\n');
    const { dir, target } = ignoreAt();
    fs.symlinkSync(shared.target, target);
    writeGitignore(dir, TEMPLATE);
    expect(fs.readFileSync(shared.target, 'utf-8')).toBe('# hermitd\n');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  // Root reads the file whatever its mode.
  test.skipIf(process.getuid?.() === 0)('an unreadable file throws instead of being replaced', () => {
    const { dir, target } = ignoreAt('private.txt\n');
    fs.chmodSync(target, 0o000);
    expect(() => writeGitignore(dir, TEMPLATE)).toThrow();
    fs.chmodSync(target, 0o644);
    expect(fs.readFileSync(target, 'utf-8')).toBe('private.txt\n');
  });
});

describe('status file', () => {
  test('writes atomically and leaves no tmp behind', () => {
    const dir = freshDir();
    const h = hermitAt(dir);
    writeBackupStatus(h, { version: 1, last_result: 'committed' });
    const leftovers = fs.readdirSync(path.join(h, 'state')).filter(f => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  test('statusDigest gives the stdout spelling of persisted tokens', () => {
    expect(statusDigest(null)).toEqual({ status: 'none', reason: 'no_run_recorded' });
    expect(statusDigest(
      { last_result: 'dirty-index', push: 'ok', refused: [{ path: 'a.pem', reason: 'secret-filename' }] },
    )).toEqual({
      result: 'dirty_index', last_attempt_at: null, last_success_at: null, snapshot_at: null, push: 'ok',
      refused: 1, first_refused: { path: 'a.pem', reason: 'secret_filename' },
    });
  });
});

describe('validate-config: backup block', () => {
  const base = {
    agent_name: null, language: null, timezone: null, escalation: 'balanced',
    channels: {}, env: {}, routines: [],
    heartbeat: { enabled: true, active_hours: { start: '08:00', end: '23:00' } },
  };
  const errorsFor = (backup: any) => validate({ ...base, backup }).errors.filter((e: string) => e.startsWith('backup'));

  test('accepts the shipped default block', () => {
    expect(errorsFor({ enabled: true, schedule: '0 3 * * *', remote: null, push: true, include: [] })).toEqual([]);
  });

  test('rejects an invalid cron', () => {
    expect(errorsFor({ schedule: '99 * * * *' })[0]).toContain('backup.schedule');
  });

  test('rejects a remote that cannot be pushed to', () => {
    expect(errorsFor({ remote: 'github.com/o/r' })[0]).toContain('backup.remote');
    expect(errorsFor({ remote: 'git@github.com:o/r.git' })).toEqual([]);
    expect(errorsFor({ remote: '/srv/x.git' })).toEqual([]);
  });

  test('rejects an unknown include value and a non-boolean flag', () => {
    expect(errorsFor({ include: ['everything'] })[0]).toContain('backup.include');
    expect(errorsFor({ push: 'yes' })[0]).toContain('backup.push');
    expect(errorsFor({ folder: 'mine' })[0]).toContain('backup.folder');
    for (const folder of ['agent', 'shared', null]) expect(errorsFor({ folder })).toEqual([]);
  });

  test('an enabled block without a schedule takes the default schedule', () => {
    expect(errorsFor({ enabled: true })).toEqual([]);
  });

  test('rejects a non-object block', () => {
    expect(errorsFor(['nope'])[0]).toContain('backup: expected object, got array');
  });
});

describe('identityArgs', () => {
  test('keeps an accented agent name in the commit identity', () => {
    const args = identityArgs('Inês Silva');
    expect(args).toContain('user.name=Inês Silva');
    expect(args).toContain('user.email=Inês-Silva@hermit.local');
  });

  test('falls back to hermit when only an emoji and its variation selector remain', () => {
    expect(identityArgs('❤️')).toContain('user.name=hermit');
  });
});
