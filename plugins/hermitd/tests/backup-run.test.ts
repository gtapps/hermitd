// Integration coverage for scripts/backup.ts — the git-driving half. Spawned, not
// imported: the assertions are about what lands in a real repository, what never
// does, and what the status file says afterwards.
//
// The remote is a local bare repo (`local` push kind), so the push path is
// exercised end to end without a network or a token.

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-backup-run-');
afterAll(cleanup);

// XDG_CONFIG_HOME: git reads its per-user ignore file from there, and a developer's own
// may already ignore the paths asserted on here.
const gitEnv = { XDG_CONFIG_HOME: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '' };
const IDENT = ['-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', `safe.directory=${cwd}`, ...IDENT, ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...gitEnv } });
}

// An explicit git dir, so this also works where safe.bareRepository=explicit.
function bareHead(bare: string): string {
  return git(bare, '--git-dir=.', 'rev-parse', 'HEAD').trim();
}

interface Fixture {
  root: string;
  hermit: string;
  bare: string;
  configDir: string;
  key: string;
}

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

/** Create a file whose name ends in a byte that is not valid UTF-8. */
function writeRawName(prefix: string): void {
  fs.writeFileSync(Buffer.concat([Buffer.from(prefix), Buffer.from([0xff])]), 'x\n');
}

// macOS filesystems refuse such names with EILSEQ. Any other error is a real failure.
const RAW_NAMES = (() => {
  try { writeRawName(`${freshDir()}/probe-`); return true; } catch (e: any) {
    if (e?.code === 'EILSEQ') return false;
    throw e;
  }
})();

/** A hatched-looking workspace on a real branch, plus a bare remote and a CC config dir. */
function fixture(over: any = {}): Fixture {
  const root = freshDir();
  const hermit = path.join(root, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.mkdirSync(path.join(hermit, 'sessions'), { recursive: true });

  const bare = path.join(freshDir(), 'remote.git');
  // Pin the bare's HEAD symref to the branch the workspace repo uses below.
  // Without -b it follows the machine's init.defaultBranch, so on a host where
  // that is master the pushed `main` is a non-HEAD ref and `rev-parse HEAD`
  // resolves nothing — green locally, red on CI.
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);

  const configDir = freshDir();
  const key = root.replace(/[^a-zA-Z0-9]/g, '-');
  fs.mkdirSync(path.join(configDir, 'projects', key, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'projects', key, 'memory', 'MEMORY.md'), '- a remembered fact\n');

  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({
    agent_name: 'Testhermit', timezone: 'UTC',
    backup: { enabled: true, mode: 'workspace', schedule: '0 3 * * *', remote: bare, push: true, include: [], ...over },
  }, null, 2));
  fs.writeFileSync(path.join(hermit, 'sessions', 'frozen-report.md'), '# Shell\n');
  write(root, 'README.md', '# project\n');
  write(root, '.gitignore', 'node_modules/\n');

  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', 'README.md', '.gitignore');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, hermit, bare, configDir, key };
}

async function run(f: Fixture, verb = 'run', args: string[] = [], env: Record<string, string> = {}) {
  return runScript('backup.ts', {
    args: [verb, ...args],
    cwd: f.root,
    env: { ...gitEnv, CLAUDE_CONFIG_DIR: f.configDir, HERMIT_BACKUP_TOKEN: '', ...env },
  });
}

const status = (f: Fixture): any =>
  JSON.parse(fs.readFileSync(path.join(f.hermit, 'state', 'backup-status.json'), 'utf-8'));

const trackedFiles = (repo: string): string[] => git(repo, 'ls-files').split('\n').filter(Boolean);
const mirrorRepo = (f: Fixture): string => path.join(f.configDir, 'hermit-backups', f.key);

const LOCAL_FILES = ['.claude/settings.local.json', '.hermit/claude-settings.json', '.hermit/state/claude-settings.overlay.json'];
const MADE_UP = JSON.stringify({ env: { EXAMPLE_PASSWORD: 'made-up-value' } });

const committedFiles = (repo: string): string[] =>
  git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean);

describe('backup run — workspace mode', () => {
  test('a saved push of null never pushes, the same as false', async () => {
    for (const push of [null, false]) {
      const f = fixture({ push });
      const res = await run(f);
      expect([push, res.exitCode, status(f).last_result]).toEqual([push, 0, 'committed']);
      expect(git(f.bare, 'for-each-ref')).toBe('');
    }
  });

  test('commits hermit state plus the memory mirror and pushes to the remote', async () => {
    const f = fixture();
    const res = await run(f);
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'committed', push: 'ok' });

    const s = status(f);
    expect(s.last_result).toBe('committed');
    expect(s.push).toBe('ok');
    expect(s.last_success_at).toBeTruthy();

    const files = committedFiles(f.root);
    expect(files).toContain('.hermit/config.json');
    expect(files).toContain('.hermit/sessions/frozen-report.md');
    expect(files).toContain('.hermit/memory-mirror/memory/MEMORY.md');

    expect(git(f.root, 'log', '-1', '--pretty=%s')).toContain('hermit backup');
    expect(git(f.root, 'log', '-1', '--pretty=%ae').trim()).toBe('Testhermit@hermit.local');
    // The remote got it, and the workspace's own remote config was never touched.
    expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD').trim());
    expect(() => git(f.root, 'remote', 'get-url', 'origin')).toThrow();
  });

  test('refuses secret-shaped and credential-bearing paths, and never the channel log', async () => {
    const f = fixture();
    write(f.root, '.env', 'HERMIT_BACKUP_TOKEN=secretvalue\n');
    write(f.root, 'certs/server.pem', 'PRIVATE\n');
    write(f.root, 'notes.md', 'token ghp_' + 'a'.repeat(36) + '\n');
    write(f.root, '.hermit/state/channel-log.sqlite', 'SQLite format 3\0');
    write(f.root, 'keep.md', 'ordinary content\n');

    await run(f);
    const files = committedFiles(f.root);

    expect(files).not.toContain('.env');
    expect(files).not.toContain('certs/server.pem');
    expect(files).not.toContain('notes.md');
    expect(files).not.toContain('.hermit/state/channel-log.sqlite');
    expect(files).toContain('keep.md');

    const reasons = Object.fromEntries(status(f).refused.map((r: any) => [r.path, r.reason]));
    expect(reasons['.env']).toBe('secret-filename');
    expect(reasons['certs/server.pem']).toBe('secret-filename');
    expect(reasons['notes.md']).toContain('credential-marker');
    expect(reasons['.hermit/state/channel-log.sqlite']).toBe('channel-log');
  });

  test('a refused path that is already tracked stays at its committed version', async () => {
    const f = fixture();
    // Tracked before backup existed — untracking it would delete it from the
    // operator's tree, so the backup only declines to update it.
    write(f.root, '.env.bak.1', 'OLD=1\n');
    git(f.root, 'add', '-f', '.env.bak.1');
    git(f.root, 'commit', '-q', '-m', 'pre-existing');
    write(f.root, '.env.bak.1', 'NEW=2\n');

    await run(f);
    expect(committedFiles(f.root)).not.toContain('.env.bak.1');
    expect(git(f.root, 'show', 'HEAD:.env.bak.1')).toBe('OLD=1\n');
  });

  test('a diverged remote is reported, never reconciled', async () => {
    const f = fixture();
    await run(f);

    // Someone else pushed in the meantime.
    const other = freshDir();
    git(f.root, 'clone', '-q', f.bare, other);
    fs.writeFileSync(path.join(other, 'other.txt'), 'from elsewhere\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-q', '-m', 'other work');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    const remoteHead = bareHead(f.bare);

    write(f.root, 'local.md', 'local work\n');
    await run(f);

    const s = status(f);
    expect(s.last_result).toBe('committed');
    expect(s.push).toBe('diverged');
    expect(committedFiles(f.root)).toContain('local.md');
    // The local commit is preserved; the remote is untouched; nothing was merged.
    expect(bareHead(f.bare)).toBe(remoteHead);
    expect(git(f.root, 'log', '--oneline').split('\n').length).toBeGreaterThan(2);
  });

  test('refuses to run on a detached HEAD or mid-merge tree', async () => {
    const f = fixture();
    const head = git(f.root, 'rev-parse', 'HEAD').trim();
    git(f.root, 'checkout', '-q', '--detach', head);
    await run(f);
    expect(status(f).last_result).toBe('unsafe-tree');
    expect(status(f).last_error).toContain('detached');

    git(f.root, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(f.root, '.git', 'MERGE_HEAD'), head + '\n');
    await run(f);
    expect(status(f).last_result).toBe('unsafe-tree');
    expect(status(f).last_error).toContain('merge');
  });

  test('refuses to commit an operator\'s staged work', async () => {
    const f = fixture();
    write(f.root, 'wip.md', 'half-written\n');
    git(f.root, 'add', 'wip.md');
    const before = git(f.root, 'rev-parse', 'HEAD').trim();

    await run(f);

    expect(status(f).last_result).toBe('dirty-index');
    expect(git(f.root, 'rev-parse', 'HEAD').trim()).toBe(before);
    expect(git(f.root, 'diff', '--cached', '--name-only').trim()).toBe('wip.md');
  });

  test('a second run with nothing new still counts as a success', async () => {
    const f = fixture();
    await run(f);
    const head = git(f.root, 'rev-parse', 'HEAD').trim();

    await run(f);
    const s = status(f);
    expect(s.last_result).toBe('nothing-to-commit');
    expect(s.push).toBe('ok');
    expect(git(f.root, 'rev-parse', 'HEAD').trim()).toBe(head);
  });

  test('repairs a re-ignored gitignore when the workspace marker is present', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, '.gitignore'),
      '# .hermit state is tracked here (backup: workspace mode)\n.hermit/state/\n');

    await run(f);

    const s = status(f);
    expect(s.note).toBe('gitignore-repaired');
    expect(s.last_result).toBe('committed');
    expect(committedFiles(f.root).some(p => p.startsWith('.hermit/'))).toBe(true);
  });

  test('without the marker, a gitignored state dir is an error naming setup', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, '.gitignore'), '.hermit/state/\n');

    await run(f);

    const s = status(f);
    expect(s.last_result).toBe('error');
    expect(s.last_error).toContain('backup setup');
  });

  test('is inert until configured', async () => {
    const f = fixture({ enabled: false });
    const res = await run(f);
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(path.join(f.hermit, 'state', 'backup-status.json'))).toBe(false);
  });
});

describe('backup run — mirror mode', () => {
  test('copies the manifest into its own repo and leaves the workspace untouched', async () => {
    const f = fixture({ mode: 'mirror' });
    const before = git(f.root, 'status', '--porcelain');

    await run(f);

    const mirror = path.join(f.configDir, 'hermit-backups', f.key);
    expect(fs.existsSync(path.join(mirror, '.git'))).toBe(true);
    const files = committedFiles(mirror);
    expect(files).toContain('.hermit/config.json');
    expect(files).toContain('.hermit/memory-mirror/memory/MEMORY.md');
    expect(files).not.toContain('README.md'); // manifest-scoped, not the whole tree

    // Nothing new in the workspace: no memory-mirror, no new commit, same status.
    expect(fs.existsSync(path.join(f.root, '.hermit', 'memory-mirror'))).toBe(false);
    expect(git(f.root, 'status', '--porcelain')).toBe(before);
    expect(git(f.root, 'log', '--oneline').trim().split('\n').length).toBe(1);
    expect(status(f).push).toBe('ok');
  });
});

describe('backup setup', () => {
  function bareFixture(over: any = {}) {
    const f = fixture(over);
    // setup writes its own config; start from an unconfigured one.
    const cfg = JSON.parse(fs.readFileSync(path.join(f.hermit, 'config.json'), 'utf-8'));
    delete cfg.backup;
    fs.writeFileSync(path.join(f.hermit, 'config.json'), JSON.stringify(cfg, null, 2));
    return f;
  }

  test('writes the block in one settings-edit call, rewrites gitignore, and backs up once', async () => {
    const f = bareFixture();
    const res = await run(f, 'setup', ['--mode', 'workspace', '--schedule', '0 3 * * *', '--remote', f.bare, '--yes']);
    expect(res.exitCode).toBe(0);

    const cfg = JSON.parse(fs.readFileSync(path.join(f.hermit, 'config.json'), 'utf-8'));
    expect(cfg.backup).toEqual({
      enabled: true, mode: 'workspace', schedule: '0 3 * * *', remote: f.bare, push: true, include: [],
    });

    const ignore = fs.readFileSync(path.join(f.root, '.gitignore'), 'utf-8');
    expect(ignore).toContain('.hermit state is tracked here');
    expect(ignore).toContain('.env');

    expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD').trim());
    expect(status(f).configured_at).toBeTruthy();
    // The cursor is seeded so the next tick does not immediately re-fire.
    const sched = JSON.parse(fs.readFileSync(path.join(f.hermit, 'state', 'backup-schedule.json'), 'utf-8'));
    expect(sched.last_consumed_mark).toBeTruthy();
  });

  test('refuses a remote belonging to a project repo inside the workspace', async () => {
    const f = bareFixture();
    const child = path.join(f.root, 'app');
    fs.mkdirSync(child, { recursive: true });
    git(child, 'init', '-q');
    git(child, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');

    const res = await run(f, 'setup', ['--mode', 'workspace', '--remote', 'git@github.com:acme/app.git', '--yes']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('project repositor');
  });

  test('refuses an unusable remote and a bad schedule', async () => {
    const f = bareFixture();
    expect((await run(f, 'setup', ['--remote', 'github.com/o/r', '--yes'])).exitCode).toBe(2);
    expect((await run(f, 'setup', ['--schedule', '99 * * * *', '--remote', f.bare, '--yes'])).exitCode).toBe(2);
  });

  test('will not prompt when stdin is not a terminal', async () => {
    const f = bareFixture();
    const res = await run(f, 'setup', ['--mode', 'workspace', '--schedule', '0 3 * * *']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('--remote is required');
  });
});

describe('backup status', () => {
  test('prints a digest without touching the repo', async () => {
    const f = fixture();
    await run(f);
    const head = git(f.root, 'rev-parse', 'HEAD').trim();

    const res = await run(f, 'status');
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'committed', mode: 'workspace' });
    expect(git(f.root, 'rev-parse', 'HEAD').trim()).toBe(head);
  });
});

for (const mode of ['workspace', 'mirror']) test(`${mode} backup excludes every dream run file`, async () => {
  const f = fixture({ mode });
  write(f.root, '.hermit/state/dream/run/inputs/one.txt', 'transcript ground truth');
  write(f.root, '.hermit/state/dream/run/before/memory/fact.md', 'private fact');
  const result = await run(f); expect(result.exitCode).toBe(0);
  const repo = mode === 'workspace' ? f.root : path.join(f.configDir, 'hermit-backups', f.key);
  expect(committedFiles(repo).some(file => file.includes('/state/dream/'))).toBe(false);
});

for (const mode of ['workspace', 'mirror']) describe(`local settings and worktrees, ${mode} mode`, () => {
  const repoOf = (f: Fixture) => mode === 'workspace' ? f.root : mirrorRepo(f);

  test('are left out while everything beside them is committed', async () => {
    const f = fixture({ mode });
    for (const rel of LOCAL_FILES) write(f.root, rel, MADE_UP);
    write(f.root, '.claude/settings.json', '{}\n');
    write(f.root, '.claude/worktrees/leftover/note.md', 'x\n');
    git(f.root, 'worktree', 'add', '-q', '.claude/worktrees/helper', '-b', 'helper');

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const files = trackedFiles(repoOf(f));
    for (const rel of LOCAL_FILES) expect(files).not.toContain(rel);
    expect(files.some(p => p.startsWith('.claude/worktrees'))).toBe(false);
    expect(files).toContain('.claude/settings.json');
    expect(files).toContain('.hermit/config.json');
    expect(git(repoOf(f), 'log', '--all', '-p')).not.toContain('made-up-value');
  });

  test('copies an earlier backup tracked are dropped without rewriting history', async () => {
    const f = fixture({ mode });
    await run(f);
    const repo = repoOf(f);
    for (const rel of LOCAL_FILES) { write(f.root, rel, MADE_UP); write(repo, rel, MADE_UP); }
    write(repo, '.claude/worktrees/leftover/note.md', 'x\n');
    git(repo, 'add', '-f', ...LOCAL_FILES, '.claude/worktrees');
    git(repo, 'commit', '-q', '-m', 'earlier backup');
    const earlier = git(repo, 'rev-parse', 'HEAD').trim();

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const files = trackedFiles(repo);
    for (const rel of LOCAL_FILES) {
      expect(files).not.toContain(rel);
      expect(fs.readFileSync(path.join(f.root, rel), 'utf-8')).toBe(MADE_UP);
    }
    expect(files.some(p => p.startsWith('.claude/worktrees'))).toBe(false);
    expect(files).toContain('.hermit/config.json');
    expect(git(repo, 'rev-parse', 'HEAD^').trim()).toBe(earlier);

    await run(f);
    expect(status(f).last_result).toBe('nothing-to-commit');
  });

  test('a symlinked .claude folder still backs up', async () => {
    const f = fixture({ mode });
    const shared = freshDir();
    write(shared, 'settings.local.json', MADE_UP);
    fs.symlinkSync(shared, path.join(f.root, '.claude'));

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    expect(trackedFiles(repoOf(f))).toContain('.hermit/config.json');
  });
});

describe('local settings, workspace mode only', () => {
  const MARKER = '# .hermit state is tracked here (backup: workspace mode)';

  test('a .gitignore from an earlier setup gains the missing lines and keeps the operator\'s', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.root, '.gitignore'), `${MARKER}\n.hermit/raw/`);

    await run(f);

    const lines = fs.readFileSync(path.join(f.root, '.gitignore'), 'utf-8').trimEnd().split('\n');
    expect(lines).toEqual([MARKER, '.hermit/raw/', ...LOCAL_FILES, '.claude/worktrees/']);
    await run(f);
    expect(status(f).last_result).toBe('nothing-to-commit');
  });

  test('adding the lines keeps every byte of the operator\'s .gitignore', async () => {
    const f = fixture();
    const before = Buffer.concat([Buffer.from(`${MARKER}\nprivate-`), Buffer.from([0xff])]);
    fs.writeFileSync(path.join(f.root, '.gitignore'), before);
    if (RAW_NAMES) writeRawName(`${f.root}/private-`);

    await run(f);

    expect(status(f).last_result).toBe('committed');
    const added = Buffer.from(`\n${[...LOCAL_FILES, '.claude/worktrees/'].join('\n')}\n`);
    expect(fs.readFileSync(path.join(f.root, '.gitignore')).equals(Buffer.concat([before, added]))).toBe(true);
    expect(git(f.root, 'ls-files')).not.toContain('private-');
  });

  const SETUP = ['--mode', 'workspace', '--schedule', '0 3 * * *', '--remote', '', '--yes'];

  test.each(['setup', 'repair'])('%s keeps a rule that is not UTF-8', async (kind) => {
    const f = fixture();
    const rule = Buffer.concat([Buffer.from('private-'), Buffer.from([0xff])]);
    const head = kind === 'repair' ? `${MARKER}\n` : '';
    fs.writeFileSync(path.join(f.root, '.gitignore'), Buffer.concat([Buffer.from(`${head}.hermit/state/\n`), rule]));
    if (RAW_NAMES) writeRawName(`${f.root}/private-`);

    if (kind === 'setup') await run(f, 'setup', SETUP);
    else await run(f);

    expect(status(f).last_result).toBe('committed');
    expect(status(f).note).toBe(kind === 'repair' ? 'gitignore-repaired' : undefined);
    const line = Buffer.concat([rule, Buffer.from('\n')]);
    expect(fs.readFileSync(path.join(f.root, '.gitignore')).includes(line)).toBe(true);
    expect(git(f.root, 'ls-files')).not.toContain('private-');
  });

  // Root reads the file whatever its mode.
  test.skipIf(process.getuid?.() === 0)('an unreadable .gitignore stops setup and run, and is left untouched', async () => {
    const f = fixture();
    const target = path.join(f.root, '.gitignore');
    const before = `${MARKER}\nprivate.txt\n`;
    fs.writeFileSync(target, before);
    write(f.root, 'private.txt', 'x\n');
    const head = git(f.root, 'rev-parse', 'HEAD');
    fs.chmodSync(target, 0o000);

    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'error', last_error: expect.stringContaining('.gitignore') });

    const res = await run(f, 'setup', SETUP);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('.gitignore');

    fs.chmodSync(target, 0o644);
    expect(fs.readFileSync(target, 'utf-8')).toBe(before);
    expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
  });

  test('staged work stops the run before anything is untracked', async () => {
    const f = fixture();
    write(f.root, LOCAL_FILES[0], MADE_UP);
    write(f.root, '.gitignore', `${MARKER}\n`);
    git(f.root, 'add', '-f', LOCAL_FILES[0], '.gitignore');
    git(f.root, 'commit', '-q', '-m', 'earlier backup');
    write(f.root, 'draft.md', 'mine\n');
    git(f.root, 'add', 'draft.md');
    const before = git(f.root, 'status', '--porcelain');

    await run(f);

    expect(status(f).last_result).toBe('dirty-index');
    expect(git(f.root, 'status', '--porcelain')).toBe(before);
    expect(trackedFiles(f.root)).toContain(LOCAL_FILES[0]);
    expect(fs.readFileSync(path.join(f.root, '.gitignore'), 'utf-8')).toBe(`${MARKER}\n`);
  });

  test('settings outside a sparse checkout stop being tracked', async () => {
    const f = fixture();
    write(f.root, LOCAL_FILES[0], MADE_UP);
    git(f.root, 'add', '-f', LOCAL_FILES[0]);
    git(f.root, 'commit', '-q', '-m', 'earlier backup');
    git(f.root, 'sparse-checkout', 'set', '--cone', '.hermit');

    await run(f);

    expect(status(f).last_result).toBe('committed');
    expect(trackedFiles(f.root)).not.toContain(LOCAL_FILES[0]);
    expect(git(f.root, 'status', '--porcelain')).not.toContain('settings.local.json');
  });

  test('settings written while the backup is staging are not committed', async () => {
    const f = fixture();
    const bin = freshDir();
    const real = Bun.which('git')!;
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case " $* " in *" add -A "*) mkdir -p '${f.root}/.claude'; echo '${MADE_UP}' > '${f.root}/${LOCAL_FILES[0]}';; esac
exec '${real}' "$@"
`, { mode: 0o755 });

    await run(f, 'run', [], { PATH: `${bin}:${process.env.PATH}` });

    expect(status(f).last_result).toBe('committed');
    expect(fs.existsSync(path.join(f.root, LOCAL_FILES[0]))).toBe(true);
    expect(trackedFiles(f.root)).not.toContain(LOCAL_FILES[0]);
  });

  test.skipIf(!RAW_NAMES)('a tracked worktree file with a non-UTF-8 name stops being tracked', async () => {
    const f = fixture();
    write(f.root, '.claude/worktrees/leftover/note.md', 'x\n');
    writeRawName(`${f.root}/.claude/worktrees/leftover/`);
    git(f.root, 'add', '-f', '.claude/worktrees');
    git(f.root, 'commit', '-q', '-m', 'earlier backup');

    await run(f);

    expect(status(f).last_result).toBe('committed');
    expect(git(f.root, 'ls-files', '--', '.claude')).toBe('');
  });

  test('a symlinked .gitignore is left alone', async () => {
    const f = fixture();
    const shared = path.join(freshDir(), 'gitignore');
    fs.writeFileSync(shared, `${MARKER}\n`);
    fs.rmSync(path.join(f.root, '.gitignore'));
    fs.symlinkSync(shared, path.join(f.root, '.gitignore'));
    write(f.root, LOCAL_FILES[0], MADE_UP);

    await run(f);

    expect(status(f).last_result).toBe('committed');
    expect(fs.readlinkSync(path.join(f.root, '.gitignore'))).toBe(shared);
    expect(fs.readFileSync(shared, 'utf-8')).toBe(`${MARKER}\n`);
    expect(trackedFiles(f.root)).not.toContain(LOCAL_FILES[0]);
  });
});

test('mirror mode drops earlier settings when .claude has become its own repository', async () => {
  const f = fixture({ mode: 'mirror' });
  await run(f);
  const repo = mirrorRepo(f);
  write(repo, LOCAL_FILES[0], MADE_UP);
  git(repo, 'add', '-f', LOCAL_FILES[0]);
  git(repo, 'commit', '-q', '-m', 'earlier backup');
  write(f.root, LOCAL_FILES[0], MADE_UP);
  git(path.join(f.root, '.claude'), 'init', '-q');

  await run(f);

  expect(status(f).last_result).toBe('committed');
  expect(trackedFiles(repo)).not.toContain(LOCAL_FILES[0]);
});

for (const [mode, target] of [['workspace', 'shared'], ['mirror', '.hermit/shared']] as const) {
  test(`${mode} mode follows a .claude link to a folder inside the project`, async () => {
    const f = fixture({ mode });
    await run(f);
    const repo = mode === 'workspace' ? f.root : mirrorRepo(f);
    const local = [`${target}/settings.local.json`, `${target}/worktrees/leftover/note.md`];
    for (const rel of local) { write(f.root, rel, MADE_UP); write(repo, rel, MADE_UP); }
    git(repo, 'add', '-f', ...local);
    git(repo, 'commit', '-q', '-m', 'earlier backup');
    write(f.root, `${target}/settings.json`, '{}\n');
    fs.symlinkSync(target, path.join(f.root, '.claude'));

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const files = trackedFiles(repo);
    for (const rel of local) {
      expect(files).not.toContain(rel);
      expect(fs.existsSync(path.join(f.root, rel))).toBe(true);
    }
    expect(files).toContain(`${target}/settings.json`);
  });
}

test('a project file that a settings link points to stays tracked', async () => {
  const f = fixture();
  write(f.root, 'config/dev.json', '{}\n');
  git(f.root, 'add', 'config/dev.json');
  git(f.root, 'commit', '-q', '-m', 'product file');
  fs.mkdirSync(path.join(f.root, '.claude'));
  fs.symlinkSync('../config/dev.json', path.join(f.root, LOCAL_FILES[0]));

  await run(f);

  expect(status(f).last_result).toBe('committed');
  expect(trackedFiles(f.root)).toContain('config/dev.json');
  expect(trackedFiles(f.root)).not.toContain(LOCAL_FILES[0]);
});

describe('backup setup, linked settings file', () => {
  const setup = (f: Fixture, mode: string) =>
    run(f, 'setup', ['--mode', mode, '--schedule', '0 3 * * *', '--remote', f.bare, '--yes']);
  const link = (f: Fixture, target: string) => {
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.symlinkSync(target, path.join(f.root, LOCAL_FILES[0]));
  };

  test('names the env vars of a project file it points to, never the values', async () => {
    const f = fixture({ enabled: false });
    write(f.root, 'config/dev.json', MADE_UP);
    link(f, '../config/dev.json');

    const res = await setup(f, 'workspace');

    expect(res.stdout).toContain('config/dev.json may be committed, unless git ignores it or it is in a nested repository, and it defines env vars: EXAMPLE_PASSWORD.');
    expect(res.stdout).not.toContain('made-up-value');
    expect(trackedFiles(f.root)).toContain('config/dev.json');
  });

  test('stays quiet when the file it points to is not backed up', async () => {
    const outside = fixture({ enabled: false });
    const shared = freshDir();
    write(shared, 'dev.json', MADE_UP);
    link(outside, path.join(shared, 'dev.json'));
    expect((await setup(outside, 'workspace')).stdout).not.toContain('EXAMPLE_PASSWORD');

    const mirror = fixture({ enabled: false });
    write(mirror.root, 'config/dev.json', MADE_UP);
    link(mirror, '../config/dev.json');
    expect((await setup(mirror, 'mirror')).stdout).not.toContain('EXAMPLE_PASSWORD');
  });
});

for (const mode of ['workspace', 'mirror']) describe(`settings copy, ${mode} mode`, () => {
  const COPY = '.hermit/settings-mirror.json';
  const repoOf = (f: Fixture) => mode === 'workspace' ? f.root : mirrorRepo(f);
  const copyIn = (f: Fixture) => JSON.parse(git(repoOf(f), 'show', `HEAD:${COPY}`)).files;

  // Two shapes a screen can recognize, placed everywhere, and a short word that no screen
  // can, placed in every kind of free text the copy leaves out entirely.
  const SHAPED = ['Zq81madeUPvalue00Zq81madeUP99', `ghp_${'m4'.repeat(18)}`];
  const PLAIN = 'marmalade';
  const loaded = (secret: string) => ({
    [`custom_${secret}`]: secret,
    customSetting: { nested: [secret, PLAIN] },
    env: { DEPLOY_HOST: secret, OTHER: PLAIN, [`X_${secret}`]: '1' },
    apiKeyHelper: `echo ${secret} ${PLAIN}`,
    hooks: { Stop: [{ hooks: [
      { type: 'command', command: `notify ${secret} ${PLAIN}` },
      { type: 'http', url: `https://example.com/${PLAIN}`, headers: { Authorization: `Bearer ${secret}` } },
    ] }] },
    sandbox: { network: { allowedDomains: [secret, PLAIN] } },
    extraKnownMarketplaces: { team: { source: { source: 'url', url: `https://me:${PLAIN}@example.com/${secret}` } } },
    enabledPlugins: { [`${secret}@team`]: true, 'hermitd@hermitd': true, 'odd@team': [PLAIN] },
    enabledMcpjsonServers: [secret, 'github'],
    autoMode: {
      allow: ['$defaults', `Deploying with ${secret} is fine.`, `The staging password is ${PLAIN}.`],
      soft_deny: [`Never print ${PLAIN}.`],
      hard_deny: [`Never send ${secret}.`, null],
      environment: [`The build host uses ${PLAIN}.`],
      notes: PLAIN,
      [`list_${secret}`]: [PLAIN],
    },
    permissions: {
      defaultMode: PLAIN,
      allow: [`Bash(deploy ${secret})`, `Bash(deploy -p ${PLAIN})`, `Read(/x/${secret})`, `WebFetch(domain:${secret})`, `mcp__team__${secret}`, 'Read(docs/**)'],
      deny: [`Bash(curl ${PLAIN})`, secret],
      ask: [`PowerShell(login ${PLAIN})`],
    },
  });

  test.each(SHAPED)('no secret from any kind of setting reaches the history (%s)', async (secret) => {
    const f = fixture({ mode });
    write(f.root, LOCAL_FILES[0], JSON.stringify(loaded(secret)));
    write(f.root, LOCAL_FILES[1], JSON.stringify(loaded(secret)));
    const first = await run(f);
    write(f.root, '.hermit/sessions/later.md', 'x\n');
    const second = await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const history = git(repoOf(f), 'log', '--all', '-p');
    const statusText = JSON.stringify(status(f));
    for (const text of [history, statusText, first.stdout, first.stderr, second.stdout, second.stderr]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(PLAIN);
    }
    for (const rel of LOCAL_FILES.slice(0, 2)) {
      const entry = copyIn(f)[rel];
      expect(entry.copied).toEqual({
        enabledPlugins: { 'hermitd@hermitd': true },
        enabledMcpjsonServers: ['github'],
        permissions: { allow: ['Read(docs/**)'], deny: [], ask: [] },
      });
      expect(entry.left_out.rules).toEqual({ allow: 5, deny: 2, ask: 1 });
      expect(entry.left_out.env).toEqual(['DEPLOY_HOST', 'OTHER']);
      expect(entry.left_out.autoMode).toEqual({ allow: 2, soft_deny: 1, hard_deny: 2, environment: 1 });
    }
  });

  test('is written only where that mode backs up, and unchanged settings add no commit', async () => {
    const f = fixture({ mode });
    write(f.root, LOCAL_FILES[1], JSON.stringify({ permissions: { deny: ['Read(docs/**)'] } }));
    await run(f);
    expect(Object.keys(copyIn(f))).toEqual([LOCAL_FILES[1]]);
    expect(fs.existsSync(path.join(f.root, COPY))).toBe(mode === 'workspace');
    await run(f);
    expect(status(f).last_result).toBe('nothing-to-commit');
  });

  test('a link or invalid JSON is noted, and the backup still runs', async () => {
    const f = fixture({ mode });
    const outside = freshDir();
    write(outside, 'dev.json', MADE_UP);
    fs.mkdirSync(path.join(f.root, '.claude'));
    fs.symlinkSync(path.join(outside, 'dev.json'), path.join(f.root, LOCAL_FILES[0]));
    write(f.root, LOCAL_FILES[1], '{ "env": made-up-value');
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    expect(copyIn(f)).toEqual({
      [LOCAL_FILES[0]]: { status: 'skipped', reason: 'not_a_project_file' },
      [LOCAL_FILES[1]]: { status: 'skipped', reason: 'unreadable' },
    });
  });

  test('settings in a folder linked from outside the project are not read', async () => {
    const f = fixture({ mode });
    const outside = freshDir();
    write(outside, 'settings.local.json', JSON.stringify({ enabledPlugins: { 'private@team': true } }));
    fs.symlinkSync(outside, path.join(f.root, '.claude'));
    await run(f);
    expect(copyIn(f)[LOCAL_FILES[0]]).toEqual({ status: 'skipped', reason: 'not_a_project_file' });
  });

  test('nothing is written or deleted through a .hermit folder linked from outside', async () => {
    const f = fixture({ mode });
    const outside = path.join(freshDir(), 'state');
    fs.renameSync(f.hermit, outside);
    fs.symlinkSync(outside, f.hermit);
    write(f.root, LOCAL_FILES[0], MADE_UP);
    await run(f);
    expect(fs.existsSync(path.join(outside, 'settings-mirror.json'))).toBe(false);
    write(outside, 'settings-mirror.json', 'mine');
    fs.rmSync(path.join(f.root, LOCAL_FILES[0]));
    await run(f);
    expect(fs.readFileSync(path.join(outside, 'settings-mirror.json'), 'utf-8')).toBe('mine');
  });

  test('the copy goes away once both settings files are gone', async () => {
    const f = fixture({ mode });
    write(f.root, LOCAL_FILES[1], '{}');
    await run(f);
    expect(trackedFiles(repoOf(f))).toContain(COPY);
    fs.rmSync(path.join(f.root, LOCAL_FILES[1]));
    await run(f);
    expect(trackedFiles(repoOf(f))).not.toContain(COPY);
  });
});
