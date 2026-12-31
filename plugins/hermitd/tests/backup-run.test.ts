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
import { snapshotsDir } from '../scripts/lib/snapshot';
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

/** An agent in its own repository on a real branch, plus a bare remote and a CC config dir. */
function fixture(over: any = {}): Fixture {
  const root = path.join(freshDir(), 'agent');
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
    backup: { enabled: true, folder: 'agent', schedule: '0 3 * * *', remote: bare, push: true, include: [], ...over },
  }, null, 2));
  fs.writeFileSync(path.join(hermit, 'sessions', 'frozen-report.md'), '# Shell\n');
  write(root, 'README.md', '# project\n');
  write(root, '.gitignore', 'node_modules/\n');

  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', 'README.md', '.gitignore', '.hermit/config.json');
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
const copies = (f: Fixture): string => snapshotsDir(f.configDir, fs.realpathSync(f.root));

const LOCAL_FILES = ['.claude/settings.local.json', '.hermit/claude-settings.json'];
const MADE_UP = JSON.stringify({ env: { EXAMPLE_PASSWORD: 'made-up-value' } });

const committedFiles = (repo: string): string[] =>
  git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').split('\n').filter(Boolean);

describe('backup run', () => {
  test('a saved push of null never pushes, the same as false', async () => {
    for (const push of [null, false]) {
      const f = fixture({ push });
      const res = await run(f);
      expect([push, res.exitCode, status(f).last_result]).toEqual([push, 0, 'committed']);
      expect(git(f.bare, 'for-each-ref')).toBe('');
    }
  });

  test('a missing or empty memory folder never removes the saved memory', async () => {
    const f = fixture({ include: ['transcripts'] });
    const source = path.join(f.configDir, 'projects', f.key);
    fs.writeFileSync(path.join(source, 'a.jsonl'), '{}\n');
    await run(f);
    const saved = path.join(f.hermit, 'memory-mirror');
    fs.rmSync(source, { recursive: true });
    expect((await run(f)).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(saved, 'memory/MEMORY.md'), 'utf8')).toBe('- a remembered fact\n');
    expect(trackedFiles(f.root)).toEqual(expect.arrayContaining(['.hermit/memory-mirror/memory/MEMORY.md', '.hermit/memory-mirror/a.jsonl']));

    // Claude Code makes the folder, and can make the index, before it remembers something.
    write(path.join(source, 'memory'), 'MEMORY.md', '');
    write(path.join(source, 'memory'), '.DS_Store', 'x');
    fs.symlinkSync(path.join(f.root, '.hermit/config.json'), path.join(source, 'memory/link.md'));
    const elsewhere = freshDir();
    write(elsewhere, 'other.md', 'not here\n');
    fs.symlinkSync(elsewhere, path.join(source, 'memory/linked'));
    expect((await run(f)).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(saved, 'memory/MEMORY.md'), 'utf8')).toBe('- a remembered fact\n');
    fs.rmSync(path.join(source, 'memory'), { recursive: true });

    // It holds something again: what went from it goes from the copy, and transcripts turned off go too.
    write(path.join(source, 'memory'), 'new.md', 'new\n');
    const config = path.join(f.hermit, 'config.json');
    const value = JSON.parse(fs.readFileSync(config, 'utf8'));
    fs.writeFileSync(config, JSON.stringify({ ...value, backup: { ...value.backup, include: [] } }));
    await run(f);
    expect(fs.readdirSync(saved)).toEqual(['memory']);
    expect(fs.readdirSync(path.join(saved, 'memory'))).toEqual(['new.md']);
  });

  test('a memory folder that is itself a link is saved with its notes', async () => {
    const f = fixture();
    const memory = path.join(f.configDir, 'projects', f.key, 'memory');
    const elsewhere = path.join(freshDir(), 'notes');
    fs.renameSync(memory, elsewhere);
    write(elsewhere, 'topics/a.md', 'a topic\n');
    fs.symlinkSync(elsewhere, memory);
    for (const text of ['first\n', 'second\n']) {
      write(elsewhere, 'MEMORY.md', text);
      expect((await run(f)).exitCode).toBe(0);
      const saved = path.join(f.hermit, 'memory-mirror/memory');
      expect(fs.lstatSync(saved).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(saved, 'MEMORY.md'), 'utf8')).toBe(text);
      expect(trackedFiles(f.root)).toContain('.hermit/memory-mirror/memory/topics/a.md');
    }
    expect(fs.readFileSync(path.join(elsewhere, 'MEMORY.md'), 'utf8')).toBe('second\n');
  });

  test('a linked memory-mirror loses only the link', async () => {
    const f = fixture();
    const archive = freshDir();
    write(archive, 'memory/notes.md', 'mine\n');
    fs.symlinkSync(archive, path.join(f.hermit, 'memory-mirror'));
    expect((await run(f)).exitCode).toBe(0);
    expect(fs.readdirSync(path.join(archive, 'memory'))).toEqual(['notes.md']);
    expect(trackedFiles(f.root)).toContain('.hermit/memory-mirror/memory/MEMORY.md');
  });

  test('memory a lab keeps in memory-mirror itself is never removed', async () => {
    for (const chosen of ['', 'custom', 'memory', 'link']) {
      const f = fixture({ include: ['transcripts'] });
      const mirror = path.join(f.hermit, 'memory-mirror');
      write(mirror, 'MEMORY.md', 'live\n');
      write(mirror, 'custom/MEMORY.md', 'live\n');
      write(mirror, 'memory/MEMORY.md', 'live\n');
      fs.symlinkSync(path.join(mirror, 'custom'), path.join(f.root, 'linked'));
      write(f.root, '.claude/settings.json', JSON.stringify({ autoMemoryDirectory: chosen === 'link' ? path.join(f.root, 'linked') : path.join(mirror, chosen) }));
      expect((await run(f)).exitCode).toBe(0);
      for (const kept of ['', 'custom', 'memory']) expect(fs.readFileSync(path.join(mirror, kept, 'MEMORY.md'), 'utf8')).toBe('live\n');
    }
  });

  test('a chosen memory folder is never copied: Git carries one inside, and one outside is named as not saved', async () => {
    const f = fixture();
    await run(f);
    const saved = path.join(f.hermit, 'memory-mirror/memory');
    const copied = () => {
      const newest = fs.readdirSync(copies(f)).filter(name => /^\d/.test(name)).sort().at(-1)!;
      return fs.existsSync(path.join(copies(f), newest, 'claude-memory'));
    };
    expect(copied()).toBe(true);
    const outside = freshDir();
    write(outside, 'MEMORY.md', 'other projects\n');
    const inside = path.join(f.root, '.hermit/memory');
    write(inside, 'MEMORY.md', 'inside\n');
    for (const [dir, named] of [[outside, true], [inside, false]] as const) {
      write(f.root, '.claude/settings.json', JSON.stringify({ autoMemoryDirectory: dir }));
      fs.rmSync(copies(f), { recursive: true });
      expect((await run(f)).exitCode).toBe(0);
      expect(fs.readFileSync(path.join(saved, 'MEMORY.md'), 'utf8')).toBe('- a remembered fact\n');
      expect(copied()).toBe(false);
      expect((JSON.parse((await run(f, 'status')).stdout).memory_not_saved ?? '').includes(outside)).toBe(named);
    }
    expect(trackedFiles(f.root)).toContain('.hermit/memory/MEMORY.md');
  });

  test.each([
    ['its own folder', false, 'agent'], ['the default folder', false, 'agent'],
    ['the default folder, in a container', true, 'shell'], ['none recorded', false, 'shell'],
  ] as const)("run from another Claude profile saves the agent's own memory (%s)", async (recorded, container, used) => {
    const f = fixture();
    const home = path.join(freshDir(), 'home');
    const agent = recorded.startsWith('the default') ? path.join(home, '.claude') : path.join(home, 'agent-profile');
    const memory = path.join('projects', f.key, 'memory/MEMORY.md');
    write(agent, memory, '- agent\n');
    write(f.configDir, memory, '- shell\n');
    write(f.hermit, 'state/runtime.json', JSON.stringify(
      recorded === 'none recorded' ? {} : { env_auth: false, ...(recorded === 'its own folder' ? { config_dir: agent } : {}) }));
    const env = { HOME: home, container: container ? 'docker' : '' };
    expect((await run(f, 'run', [], env)).exitCode).toBe(0);
    expect(fs.readFileSync(path.join(f.hermit, 'memory-mirror/memory/MEMORY.md'), 'utf8')).toBe(`- ${used}\n`);
    const kept = snapshotsDir(used === 'agent' ? agent : f.configDir, fs.realpathSync(f.root));
    expect(path.dirname(JSON.parse((await run(f, 'status', [], env)).stdout).newest_copy)).toBe(kept);
    expect(fs.existsSync(snapshotsDir(used === 'agent' ? f.configDir : agent, fs.realpathSync(f.root)))).toBe(false);
  });

  test('commits agent files plus the memory mirror and pushes to the remote', async () => {
    const f = fixture();
    const res = await run(f);
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'committed', push: 'ok' });

    const s = status(f);
    expect(s.last_result).toBe('committed');
    expect(s.push).toBe('ok');
    expect(s.last_success_at).toBeTruthy();

    const files = committedFiles(f.root);
    expect(files).toContain('.hermit/sessions/frozen-report.md');
    expect(files).toContain('.hermit/memory-mirror/memory/MEMORY.md');
    // The mirror keeps modification times, so the next private copy links it.
    const mtime = (...rel: string[]) => Math.trunc(fs.statSync(path.join(...rel, 'memory/MEMORY.md')).mtimeMs);
    expect(mtime(f.hermit, 'memory-mirror')).toBe(mtime(f.configDir, 'projects', f.key));

    expect(git(f.root, 'log', '-1', '--pretty=%s')).toContain("Save the agent's files");
    expect(git(f.root, 'log', '-1', '--pretty=%ae').trim()).toBe('Testhermit@hermit.local');
    // The remote got it, and the workspace's own remote config was never touched.
    expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD').trim());
    expect(() => git(f.root, 'remote', 'get-url', 'origin')).toThrow();
  });

  test('refuses secret-shaped, credential-bearing and live state paths', async () => {
    const f = fixture();
    const own = '.claude/skills/deploy';
    write(f.root, `${own}/.env`, 'TOKEN=secretvalue\n');
    write(f.root, `${own}/server.pem`, 'PRIVATE\n');
    write(f.root, `${own}/notes.md`, 'token ghp_' + 'a'.repeat(36) + '\n');
    write(f.root, '.hermit/state/channel-log.sqlite', 'SQLite format 3\0');
    write(f.root, `${own}/SKILL.md`, 'ordinary content\n');

    await run(f);

    const added = trackedFiles(f.root).filter(p => p.startsWith(own) || p.startsWith('.hermit/state'));
    expect(added).toEqual([`${own}/SKILL.md`]);
    const reasons = Object.fromEntries(status(f).refused.map((r: any) => [r.path, r.reason]));
    expect(reasons).toMatchObject({
      [`${own}/.env`]: 'secret-filename', [`${own}/server.pem`]: 'secret-filename',
      [`${own}/notes.md`]: expect.stringContaining('credential-marker'), '.hermit/state': 'live-state',
    });
  });

  test('the whole folder is saved, a refused file only in the private copy, a nested repository in neither', async () => {
    const f = fixture();
    write(f.root, 'tools/x.py', 'print(1)\n');
    write(f.root, 'tools/node_modules/dep/index.js', 'x\n');
    write(f.root, 'data/client_secret_7.json', '{"made":"up"}\n');
    write(f.root, 'README.md', '# changed\n');
    write(f.root, 'a/b/c/kept.md', 'x\n');
    git(f.root, 'init', '-q', 'a/b/c/repo');
    write(f.root, 'a/b/c/repo/code.ts', 'x\n');

    await run(f);

    const saved = trackedFiles(f.root).filter(rel => !rel.startsWith('.'));
    expect(saved).toEqual(['README.md', 'a/b/c/kept.md', 'tools/x.py']);
    expect(status(f).refused).toEqual(expect.arrayContaining([
      { path: 'data/client_secret_7.json', reason: 'secret-filename' }, { path: 'a/b/c/repo', reason: 'nested-repo' },
    ]));
    const copy = path.join(copies(f), fs.readdirSync(copies(f))[0]);
    const copied = (rel: string) => fs.existsSync(path.join(copy, rel));
    expect(['tools/x.py', 'data/client_secret_7.json', 'a/b/c/kept.md'].map(copied)).toEqual([true, true, true]);
    expect(['tools/node_modules', 'a/b/c/repo'].map(copied)).toEqual([false, false]);
    expect(JSON.parse((await run(f, 'status')).stdout).newest_copy).toBe(copy);
  });

  test('files of a nested repository, installs and temporary files stay out even when some are tracked', async () => {
    const f = fixture();
    const rels = ['a/b/c/tracked', 'docs/node_modules/pkg/index.js', 'docs/draft.tmp'];
    for (const rel of rels) write(f.root, rel, 'one\n');
    write(f.root, 'a/b/c/gone', 'one\n');
    git(f.root, 'add', '-f', ...rels, 'a/b/c/gone');
    git(f.root, 'commit', '-q', '-m', 'earlier');
    git(f.root, 'init', '-q', 'a/b/c');
    fs.rmSync(path.join(f.root, 'a/b/c/gone'));
    for (const rel of [...rels, 'a/b/c/work', 'docs/node_modules/pkg/new.js', 'docs/kept.md']) write(f.root, rel, 'two\n');

    await run(f);

    expect(git(f.root, 'show', '--name-only', '--pretty=', 'HEAD', '--', 'a', 'docs').trim()).toBe('docs/kept.md');
    expect(status(f).refused).toEqual(expect.arrayContaining([
      { path: 'a/b/c', reason: 'nested-repo' }, { path: 'docs/node_modules', reason: 'dependencies' }, { path: 'docs/draft.tmp', reason: 'transient' },
    ]));
  });

  test('a folder with more changes than one pipe holds is still screened', async () => {
    const f = fixture();
    const dir = path.join(f.root, 'data', 'long-folder-name-'.repeat(12));
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(dir, `file-${i}.txt`), '');
    write(f.root, 'zz/server.pem', 'made-up\n');
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', refused: expect.arrayContaining([{ path: 'zz/server.pem', reason: 'secret-filename' }]) });
    expect(git(f.root, 'ls-files', '--', 'zz', ':(glob)data/*/file-4999.txt').trim()).toEndWith('file-4999.txt');
    expect(git(f.root, 'ls-files', '--', 'zz')).toBe('');
  });

  test('tracked live state leaves Git in a commit of its own and stays on disk', async () => {
    const f = fixture();
    write(f.root, '.hermit/state/runtime.json', '{"live":1}\n');
    write(f.root, '.hermit/tasks/T-1.md', 'a task\n');
    git(f.root, 'add', '-f', '.hermit/state', '.hermit/tasks');
    git(f.root, 'commit', '-q', '-m', 'an earlier backup');
    write(f.root, '.hermit/state/runtime.json', '{"live":2}\n');

    const res = await run(f);

    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'committed', state_untracked_at: expect.any(String) });
    expect(git(f.root, 'log', '--pretty=%s').split('\n')[1]).toBe('Stop keeping live state in Git');
    expect(git(f.root, 'show', '--name-status', '--pretty=format:', 'HEAD^').trim()).toBe('D\t.hermit/state/runtime.json');
    expect(git(f.root, 'log', '-1', '--pretty=%b', 'HEAD^')).toContain('Do not revert');
    expect(fs.readFileSync(path.join(f.hermit, 'state', 'runtime.json'), 'utf-8')).toBe('{"live":2}\n');
    expect(trackedFiles(f.root)).toContain('.hermit/tasks/T-1.md');
    const copy = path.join(copies(f), fs.readdirSync(copies(f))[0], '.hermit/state/runtime.json');
    expect(fs.readFileSync(copy, 'utf-8')).toBe('{"live":2}\n');

    const at = status(f).state_untracked_at;
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'nothing-to-commit', state_untracked_at: at });
  });

  test('without a private copy, tracked live state stays tracked and other agents still commit', async () => {
    const f = fixture();
    write(f.configDir, 'hermit-backups', 'in the way\n');
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', last_error: expect.stringContaining('private copy failed') });
    expect(status(f).last_success_at).toBeUndefined();

    write(f.root, '.hermit/state/runtime.json', '{}\n');
    git(f.root, 'add', '-f', '.hermit/state/runtime.json');
    git(f.root, 'commit', '-q', '-m', 'an earlier backup');
    const head = git(f.root, 'rev-parse', 'HEAD');
    await run(f);
    expect(status(f).last_result).toBe('error');
    expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(trackedFiles(f.root)).toContain('.hermit/state/runtime.json');
  });

  test('a commit a hook refuses leaves the index clean, so the next run is not stuck', async () => {
    const f = fixture();
    const hook = path.join(f.root, '.git', 'hooks', 'pre-commit');
    write(f.root, '.git/hooks/pre-commit', '#!/bin/sh\necho not today >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'error', last_error: expect.stringContaining('not today') });
    expect(git(f.root, 'diff', '--cached', '--name-only')).toBe('');

    fs.rmSync(hook);
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', last_error: null });
  });

  // `undecided` and `shared` are the dangerous ones: the project tracks the agent's config, and a developer has unsaved work.
  test.each(['undecided', 'shared', 'inside_project', 'no_git'])('a folder that is not the agent\'s own gets a private copy only (%s)', async (kind) => {
    const f = fixture({ folder: kind === 'shared' ? 'shared' : kind === 'inside_project' ? 'agent' : null });
    write(f.root, '.env', 'TOKEN=made-up\n');
    write(f.root, 'app.ts', 'v1\n');
    fs.rmSync(path.join(f.root, '.git'), { recursive: true });
    const repo = kind === 'inside_project' ? path.dirname(f.root) : f.root;
    if (kind !== 'no_git') {
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'add', ...['.hermit/config.json', 'app.ts'].map(rel => path.join(f.root, rel)));
      git(repo, 'commit', '-q', '-m', 'project');
    }
    write(f.root, 'app.ts', 'v2, not finished\n');
    const before = kind === 'no_git' ? '' : git(repo, 'status', '--porcelain', '-uall', '--', ':!*backup-status.json');

    const res = await run(f);
    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'copied', snapshot_at: expect.any(String) });
    expect(status(f).last_success_at).toBeTruthy();
    expect(JSON.parse((await run(f, 'status')).stdout).repo).toBe(kind);
    expect(fs.existsSync(path.join(copies(f), fs.readdirSync(copies(f))[0], '.env'))).toBe(true);
    expect(fs.existsSync(path.join(f.hermit, 'memory-mirror'))).toBe(false);
    expect(status(f).push).toBe('disabled');
    expect(JSON.parse((await run(f, 'status')).stdout).remote_not_pushed).toBe(true);
    // Around an upgrade and after a change of its own: a copy, and still nothing in Git.
    for (const args of [['--message', 'Before the upgrade'], ['--message', 'x', 'app.ts']]) {
      expect(JSON.parse((await run(f, 'run', args)).stdout)).toMatchObject({ result: 'copied', repo: kind });
    }
    if (kind !== 'no_git') {
      expect(git(repo, 'log', '--pretty=%s').trim()).toBe('project');
      expect(git(repo, 'status', '--porcelain', '-uall', '--', ':!*backup-status.json')).toBe(before);
    }
  });

  test('named paths are committed alone, and what is staged or changed elsewhere stays as it is', async () => {
    const f = fixture();
    write(f.root, 'page.md', 'one\n');
    write(f.root, 'gone.md', 'x\n');
    write(f.root, 'other.md', 'one\n');
    await run(f);
    write(f.root, 'page.md', 'two\n');
    fs.rmSync(path.join(f.root, 'gone.md'));
    write(f.root, 'tools/new [1].py', 'x\n');
    write(f.root, 'tools/api.key', 'made-up\n');
    write(f.root, 'other.md', 'another helper is here\n');
    write(f.root, 'staged.md', 'the operator is here\n');
    git(f.root, 'add', 'staged.md');

    const res = JSON.parse((await run(f, 'run', ['--message', 'Page of two', 'page.md', 'gone.md', path.join(f.root, 'tools')])).stdout);

    expect(res).toMatchObject({ result: 'committed', repo: 'own', refused: 1, first_refused: { path: 'tools/api.key' } });
    expect(git(f.root, 'show', '--no-renames', '--name-status', '--pretty=%s', 'HEAD').trim().split('\n').filter(Boolean)).toEqual(['Page of two', 'D\tgone.md', 'M\tpage.md', 'A\ttools/new [1].py']);
    expect(git(f.root, 'status', '--porcelain', '-uall', '--', ':!.hermit').split('\n').filter(Boolean)).toEqual([' M other.md', 'A  staged.md', '?? tools/api.key']);
    // Quick enough to follow every change: no copy, no push.
    expect(fs.readdirSync(copies(f))).toHaveLength(1);
    expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD^').trim());
  });

  test('a named path that cannot be saved is said, and changes nothing', async () => {
    const f = fixture();
    git(f.root, 'init', '-q', 'work/app');
    write(f.root, 'work/app/a.ts', 'x\n');
    write(f.root, 'staged.md', 'x\n');
    git(f.root, 'add', 'staged.md');
    const head = git(f.root, 'rev-parse', 'HEAD');
    for (const [rel, said] of [['work/app/a.ts', 'commit it there'], ['nope.md', 'did not match']]) {
      expect(JSON.parse((await run(f, 'run', ['--message', 'x', rel])).stdout)).toMatchObject({ result: 'error', last_error: expect.stringContaining(said) });
    }
    expect(JSON.parse((await run(f, 'run', ['--message', 'x', '../elsewhere.md'])).stdout)).toEqual({ status: 'skip', reason: 'outside_the_folder' });
    expect((await run(f, 'run', ['page.md'])).exitCode).not.toBe(0);

    write(f.root, '.git/hooks/pre-commit', '#!/bin/sh\necho not today >&2\nexit 1\n');
    fs.chmodSync(path.join(f.root, '.git/hooks/pre-commit'), 0o755);
    write(f.root, 'page.md', 'x\n');
    write(f.root, 'staged.md', 'a later version\n');
    expect(JSON.parse((await run(f, 'run', ['--message', 'x', 'page.md', 'staged.md'])).stdout)).toMatchObject({ result: 'error', last_error: expect.stringContaining('not today') });
    expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(f.root, 'show', ':staged.md')).toBe('x\n');

    // Back to the saved text on disk, so there is nothing to commit.
    const saved = fs.readFileSync(path.join(f.root, 'README.md'), 'utf-8');
    write(f.root, 'README.md', 'staged\n');
    git(f.root, 'add', 'README.md');
    write(f.root, 'README.md', saved);
    expect(JSON.parse((await run(f, 'run', ['--message', 'x', 'README.md'])).stdout)).toMatchObject({ result: 'nothing_to_commit' });
    expect(git(f.root, 'show', ':README.md')).toBe('staged\n');
    expect(git(f.root, 'diff', '--cached', '--name-only').trim().split('\n')).toEqual(['README.md', 'staged.md']);
  });

  test('a name that looks like an option never turns into a save of the whole folder', async () => {
    const f = fixture();
    write(f.root, '--notes', 'x\n');
    write(f.root, 'other.md', 'x\n');
    const head = git(f.root, 'rev-parse', 'HEAD');
    expect((await run(f, 'run', ['--message', 'one', '--notes'])).exitCode).not.toBe(0);
    expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
    await run(f, 'run', ['--message', 'one', '--', '--notes']);
    expect(git(f.root, 'show', '--name-only', '--pretty=', 'HEAD').trim()).toBe('--notes');
  });

  test('two changes saved apart on one day: the first can be taken back alone', async () => {
    const f = fixture();
    const page = (top: string, end: string) => write(f.root, 'page.md', `${top}\n\na\n\nb\n\nc\n\nd\n\n${end}\n`);
    page('Long.', 'Sent Friday.');
    await run(f);
    page('Short.', 'Sent Friday.');
    const first = JSON.parse((await run(f, 'run', ['--message', 'Primeira', 'page.md'])).stdout);
    page('Short.', 'Sent Monday.');
    await run(f, 'run', ['--message', 'Segunda', 'page.md']);
    expect(first.result).toBe('committed');
    const patch = git(f.root, 'diff', 'HEAD^', 'HEAD^^', '--', 'page.md');
    execFileSync('git', ['apply', '--recount'], { cwd: f.root, input: patch });
    expect(fs.readFileSync(path.join(f.root, 'page.md'), 'utf-8')).toMatch(/^Long\.[\s\S]*Sent Monday\.\n$/);
  });

  test('--message without paths saves the whole folder, with a copy and without a push', async () => {
    const f = fixture();
    await run(f);
    const nightly = status(f);
    write(f.root, '.claude/skills/report/SKILL.md', 'x\n');

    const res = await run(f, 'run', ['--message', 'Shorter report, asked in chat']);

    expect(JSON.parse(res.stdout).result).toBe('committed');
    expect(git(f.root, 'log', '-1', '--pretty=%s').trim()).toBe('Shorter report, asked in chat');
    expect(committedFiles(f.root)).toEqual(['.claude/skills/report/SKILL.md']);
    expect(status(f).snapshot_at >= nightly.snapshot_at).toBe(true);
    expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD^').trim());
    expect(status(f).last_attempt_at).toBe(nightly.last_attempt_at);
    expect((await run(f, 'run', ['--message'])).exitCode).not.toBe(0);
  });

  test('never pushes to a remote that belongs to a project repository in the folder', async () => {
    const f = fixture({ remote: 'git@github.com:acme/app.git' });
    git(f.root, 'init', '-q', 'projects/group/team');
    git(f.root, 'init', '-q', 'projects/group/team/app');
    git(path.join(f.root, 'projects/group/team/app'), 'remote', 'add', 'origin', 'https://github.com/acme/app');
    await run(f, 'run', [], { HERMIT_BACKUP_TOKEN: 'made-up' });
    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'failed', last_push_error: expect.stringContaining('project repository') });
  });

  test('a project remote with a space in its path is refused too', async () => {
    const f = fixture();
    const project = path.join(path.dirname(f.bare), 'My Project.git');
    fs.renameSync(f.bare, project);
    write(f.root, '.hermit/config.json', JSON.stringify({ backup: { folder: 'agent', remote: project } }));
    git(f.root, 'init', '-q', 'projects/app');
    git(path.join(f.root, 'projects/app'), 'remote', 'add', 'origin', project);
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'failed', last_push_error: expect.stringContaining('project repository') });
    expect(git(project, '--git-dir=.', 'for-each-ref')).toBe('');
  });

  test('never pushes to the remote of an old separate copy, until it is settled', async () => {
    const f = fixture();
    const save = (backup: any) => write(f.root, '.hermit/config.json', JSON.stringify({ backup: { folder: 'agent', remote: f.bare, ...backup } }));
    save({ mode: 'mirror' });
    await run(f, 'carry-over');
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'failed', last_push_error: expect.stringContaining('old separate copy') });
    expect(git(f.bare, '--git-dir=.', 'for-each-ref')).toBe('');
    save({});
    await run(f);
    expect(status(f).push).toBe('ok');
  });

  test('pushes to the remote the agent\'s own repository already has, whoever else has it', async () => {
    const f = fixture();
    git(f.root, 'remote', 'add', 'origin', f.bare);
    git(f.root, 'clone', '-q', f.bare, 'projects/self');
    await run(f);
    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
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

    write(f.root, '.hermit/compiled/local.md', 'local work\n');
    await run(f);

    const s = status(f);
    expect(s.last_result).toBe('committed');
    expect(s.push).toBe('diverged');
    expect(committedFiles(f.root)).toContain('.hermit/compiled/local.md');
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

  test('is inert when turned off', async () => {
    const f = fixture({ enabled: false });
    const res = await run(f);
    expect(res.exitCode).toBe(0);
    expect(fs.existsSync(path.join(f.hermit, 'state', 'backup-status.json'))).toBe(false);
    // The upgrade note reads this before it says anything is saved.
    expect(JSON.parse((await run(f, 'status')).stdout)).toMatchObject({ enabled: false, repo: 'own' });
    expect(JSON.parse((await run(fixture(), 'status')).stdout).enabled).toBe(true);
  });
});

describe('backup status', () => {
  test('prints a digest without touching the repo', async () => {
    const f = fixture();
    await run(f);
    const head = git(f.root, 'rev-parse', 'HEAD').trim();

    const res = await run(f, 'status');
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ result: 'committed', repo: 'own' });
    expect(git(f.root, 'rev-parse', 'HEAD').trim()).toBe(head);
  });
});

describe('local settings and worktrees', () => {

  test('are left out while everything beside them is committed', async () => {
    const f = fixture();
    for (const rel of LOCAL_FILES) write(f.root, rel, MADE_UP);
    write(f.root, '.claude/settings.json', '{}\n');
    write(f.root, '.claude/worktrees/leftover/note.md', 'x\n');
    git(f.root, 'worktree', 'add', '-q', '.claude/worktrees/helper', '-b', 'helper');

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const files = trackedFiles(f.root);
    for (const rel of LOCAL_FILES) expect(files).not.toContain(rel);
    expect(files.some(p => p.startsWith('.claude/worktrees'))).toBe(false);
    expect(files).toContain('.claude/settings.json');
    expect(files).toContain('.hermit/config.json');
    expect(git(f.root, 'log', '--all', '-p')).not.toContain('made-up-value');
  });

  test('copies an earlier backup tracked are dropped without rewriting history', async () => {
    const f = fixture();
    await run(f);
    const repo = f.root;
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
    const f = fixture();
    const shared = freshDir();
    write(shared, 'settings.local.json', MADE_UP);
    fs.symlinkSync(shared, path.join(f.root, '.claude'));

    await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    expect(trackedFiles(f.root)).toContain('.hermit/config.json');
  });
});

describe('local settings in the index', () => {
  test('staged work stops the run before anything is untracked', async () => {
    const f = fixture();
    write(f.root, LOCAL_FILES[0], MADE_UP);
    git(f.root, 'add', '-f', LOCAL_FILES[0]);
    git(f.root, 'commit', '-q', '-m', 'earlier backup');
    write(f.root, 'draft.md', 'mine\n');
    git(f.root, 'add', 'draft.md');
    const before = git(f.root, 'status', '--porcelain', '--', ':!.hermit');

    await run(f);

    expect(status(f).last_result).toBe('dirty-index');
    expect(git(f.root, 'status', '--porcelain', '--', ':!.hermit')).toBe(before);
    expect(trackedFiles(f.root)).toContain(LOCAL_FILES[0]);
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
case " $* " in *" -A "*) mkdir -p '${f.root}/.claude'; echo '${MADE_UP}' > '${f.root}/${LOCAL_FILES[0]}';; esac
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

});

test('follows a .claude link to a folder inside the project', async () => {
  const f = fixture();
  await run(f);
  const target = 'shared';
  const repo = f.root;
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

describe('settings copy', () => {
  const COPY = '.hermit/settings-mirror.json';
  const copyIn = (f: Fixture) => JSON.parse(git(f.root, 'show', `HEAD:${COPY}`)).files;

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
    const f = fixture();
    write(f.root, LOCAL_FILES[0], JSON.stringify(loaded(secret)));
    write(f.root, LOCAL_FILES[1], JSON.stringify(loaded(secret)));
    const first = await run(f);
    write(f.root, '.hermit/sessions/later.md', 'x\n');
    const second = await run(f);

    expect(status(f)).toMatchObject({ last_result: 'committed', push: 'ok' });
    const history = git(f.root, 'log', '--all', '-p');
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

  test('unchanged settings add no commit', async () => {
    const f = fixture();
    write(f.root, LOCAL_FILES[1], JSON.stringify({ permissions: { deny: ['Read(docs/**)'] } }));
    await run(f);
    expect(Object.keys(copyIn(f))).toEqual([LOCAL_FILES[1]]);
    await run(f);
    expect(status(f).last_result).toBe('nothing-to-commit');
  });

  test('a link or invalid JSON is noted, and the backup still runs', async () => {
    const f = fixture();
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
    const f = fixture();
    const outside = freshDir();
    write(outside, 'settings.local.json', JSON.stringify({ enabledPlugins: { 'private@team': true } }));
    fs.symlinkSync(outside, path.join(f.root, '.claude'));
    await run(f);
    expect(copyIn(f)[LOCAL_FILES[0]]).toEqual({ status: 'skipped', reason: 'not_a_project_file' });
  });

  test('nothing is written or deleted through a .hermit folder linked from outside', async () => {
    const f = fixture();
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
    const f = fixture();
    write(f.root, LOCAL_FILES[1], '{}');
    await run(f);
    expect(trackedFiles(f.root)).toContain(COPY);
    fs.rmSync(path.join(f.root, LOCAL_FILES[1]));
    await run(f);
    expect(trackedFiles(f.root)).not.toContain(COPY);
  });
});

test('a Claude config folder inside the repository keeps the private copies out of Git', async () => {
  const f = fixture();
  const inside = path.join(f.root, '.claude');
  fs.mkdirSync(inside);
  await run(f, 'run', [], { CLAUDE_CONFIG_DIR: inside });
  await run(f, 'run', [], { CLAUDE_CONFIG_DIR: inside });
  expect(fs.readdirSync(snapshotsDir(inside, fs.realpathSync(f.root))).length).toBeGreaterThan(0);
  expect(trackedFiles(f.root).filter(rel => rel.includes('hermit-backups'))).toEqual([]);
});

test('a state folder that is a link inside the repository stays out of Git under both names', async () => {
  const f = fixture();
  fs.renameSync(path.join(f.hermit, 'state'), path.join(f.hermit, 'live'));
  fs.symlinkSync('live', path.join(f.hermit, 'state'));
  write(f.hermit, 'live/a.json', '{}\n');
  write(f.hermit, 'live/deep/b.json', '{}\n');
  await run(f);
  expect(status(f).refused).toContainEqual({ path: '.hermit/live', reason: 'live-state' });
  expect(trackedFiles(f.root).filter(rel => /^\.hermit\/(live|state)/.test(rel))).toEqual([]);
});

test('a link replaced by a file with a credential is screened', async () => {
  const f = fixture();
  fs.symlinkSync('README.md', path.join(f.root, 'notes'));
  git(f.root, 'add', 'notes'); git(f.root, 'commit', '-q', '-m', 'link');
  fs.unlinkSync(path.join(f.root, 'notes'));
  write(f.root, 'notes', `token ghp_${'a1B2'.repeat(9)}\n`);
  await run(f);
  expect(status(f).refused).toContainEqual({ path: 'notes', reason: expect.stringContaining('credential-marker') });
  expect(git(f.root, 'cat-file', '-p', 'HEAD:notes')).toBe('README.md');
});

test.skipIf(!RAW_NAMES)('a file whose name is not UTF-8 is refused, and the files beside it are saved', async () => {
  const f = fixture();
  write(f.hermit, 'compiled/page.md', 'x\n');
  writeRawName(path.join(f.hermit, 'compiled', '[a]*-'));
  await run(f);
  expect(status(f).refused).toContainEqual({ path: '.hermit/compiled/[a]*-\uFFFD', reason: 'unreadable-name' });
  expect(trackedFiles(f.root).filter(rel => rel.includes('compiled'))).toEqual(['.hermit/compiled/page.md']);
});

test('a fresh clone, which has no state folder, backs up', async () => {
  const f = fixture();
  await run(f);
  const root = path.join(freshDir(), 'clone');
  git(f.root, 'clone', '-q', f.root, root);
  const clone = { ...f, root, hermit: path.join(root, '.hermit') };
  expect(JSON.parse((await run(clone)).stdout)).toMatchObject({ push: 'ok' });
});

test('a missing config stops the commit, not the private copy', async () => {
  const f = fixture();
  await run(f);
  const head = git(f.root, 'rev-parse', 'HEAD');
  const config = path.join(f.hermit, 'config.json');
  const body = fs.readFileSync(config, 'utf-8');
  fs.unlinkSync(config);
  await run(f);
  expect(status(f)).toMatchObject({ last_result: 'no-config', snapshot_at: expect.any(String) });
  expect(git(f.root, 'rev-parse', 'HEAD')).toBe(head);
  fs.writeFileSync(config, body);
  expect(JSON.parse((await run(f, 'status')).stdout).repo).toBe('own');
});

test('Claude Code\'s own state file inside the repository leaves Git, and stays on disk and in the private copy', async () => {
  const f = fixture();
  const inside = { CLAUDE_CONFIG_DIR: path.join(f.root, '.claude') };
  const files = ['.claude/.claude.json', '.claude/backups/.claude.json.backup.1', '.claude/.claude.json.backup', '.claude/.claude.json~'];
  const body = JSON.stringify({ oauthAccount: { emailAddress: 'made-up@example.com' }, mcpServers: { crm: { type: 'http', url: 'https://crm.example/mcp', headers: { A: 'marmalade' } } } });
  for (const rel of files) write(f.root, rel, body);
  git(f.root, 'add', '-f', ...files); git(f.root, 'commit', '-q', '-m', 'earlier');
  const earlier = git(f.root, 'rev-parse', 'HEAD').trim();
  for (const rel of files) write(f.root, rel, `${body}\n`);
  // Ordinary files whose names only start the same way, and one nobody tracked in a folder that is no config folder.
  const ordinary = ['.claude/.claude.json5', '.claude/.claude.jsonl', '.claude/backups/plan.md', 'examples/.claude.jsonnet'];
  for (const rel of ordinary) write(f.root, rel, 'x\n');
  // A copy Claude Code has since deleted.
  fs.rmSync(path.join(f.root, files.pop()!));
  write(f.root, 'old-home/.claude.json', body);

  await run(f, 'run', [], inside);
  expect(status(f).last_result).toBe('committed');
  expect(status(f).refused).toContainEqual({ path: '.claude/.claude.json', reason: 'claude-state' });
  expect(status(f).refused).toContainEqual({ path: 'old-home/.claude.json', reason: 'secret-filename' });
  expect(trackedFiles(f.root).filter(rel => /\.claude\.json|backups/.test(rel))).toEqual(ordinary);
  expect(status(f).push).toBe('ok');
  expect(bareHead(f.bare)).toBe(git(f.root, 'rev-parse', 'HEAD').trim());
  expect(git(f.root, 'log', '-p', '--diff-filter=AM', `${earlier}..`)).not.toContain('marmalade');
  for (const rel of files) expect(fs.readFileSync(path.join(f.root, rel), 'utf-8')).toContain('marmalade');
  const dated = snapshotsDir(inside.CLAUDE_CONFIG_DIR, fs.realpathSync(f.root));
  expect(fs.readFileSync(path.join(dated, fs.readdirSync(dated).at(-1)!, '.claude/.claude.json'), 'utf-8')).toContain('marmalade');
});

test('a backups folder of Claude Code that links to an ordinary one, or shares the agent\'s own, loses only its copies of that file', async () => {
  for (const [config, folder] of [['profile', 'notes'], ['.', 'backups']]) {
    const f = fixture();
    write(f.root, `${folder}/plan.md`, 'a plan\n');
    write(f.root, `${folder}/.claude.json.backup.1`, 'marmalade\n');
    if (config !== '.') { fs.mkdirSync(path.join(f.root, config)); fs.symlinkSync(`../${folder}`, path.join(f.root, config, 'backups')); }
    write(f.root, `${config}/.claude.json`, 'marmalade\n');
    git(f.root, 'add', '-f', '.'); git(f.root, 'commit', '-q', '-m', 'earlier');
    await run(f, 'run', [], { CLAUDE_CONFIG_DIR: path.join(f.root, config) });
    expect(trackedFiles(f.root)).toContain(`${folder}/plan.md`);
    expect(trackedFiles(f.root).filter(rel => rel.includes('.claude.json'))).toEqual([]);
    expect(fs.existsSync(path.join(f.root, folder, '.claude.json.backup.1'))).toBe(true);
  }
});

test('a state file that is a link keeps what it points to out of Git too, unless that is a folder', async () => {
  const f = fixture();
  write(f.root, 'data/account.json', 'marmalade\n');
  write(f.root, 'notes/plan.md', 'a plan\n');
  fs.mkdirSync(path.join(f.root, 'profile'));
  fs.symlinkSync('../data/account.json', path.join(f.root, 'profile/.claude.json'));
  fs.symlinkSync('../notes', path.join(f.root, 'profile/.claude.json.backup.1'));
  fs.symlinkSync('nowhere', path.join(f.root, 'profile/.claude.json.backup.2'));
  git(f.root, 'add', '-f', '.'); git(f.root, 'commit', '-q', '-m', 'earlier');
  write(f.root, 'data/account.json', 'marmalade, newer\n');
  await run(f, 'run', [], { CLAUDE_CONFIG_DIR: path.join(f.root, 'profile') });
  expect(status(f).refused).toContainEqual({ path: 'data/account.json', reason: 'claude-state' });
  expect(trackedFiles(f.root)).toContain('notes/plan.md');
  expect(trackedFiles(f.root)).not.toContain('data/account.json');
  expect(git(f.root, 'log', '-p')).not.toContain('newer');
  expect(fs.readFileSync(path.join(f.root, 'data/account.json'), 'utf-8')).toContain('newer');
});

test('transcripts and prompt history of a Claude config folder inside the repository leave Git and stay on disk', async () => {
  const f = fixture();
  const inside = { CLAUDE_CONFIG_DIR: path.join(f.root, '.claude') };
  const chats = ['.claude/history.jsonl', '.claude/projects/-other/old.jsonl'];
  for (const rel of chats) write(f.root, rel, 'a chat\n');
  write(f.root, '.claude/skills/a/SKILL.md', '# A\n');
  git(f.root, 'add', '-f', ...chats); git(f.root, 'commit', '-q', '-m', 'earlier');
  write(f.root, '.claude/projects/-other/new.jsonl', 'a chat\n');

  await run(f, 'run', [], inside);
  expect(status(f).last_result).toBe('committed');
  expect(status(f).refused).toContainEqual({ path: '.claude/projects', reason: 'chat-history' });
  expect(trackedFiles(f.root).filter(rel => rel.startsWith('.claude/'))).toEqual(['.claude/skills/a/SKILL.md']);
  for (const rel of [...chats, '.claude/projects/-other/new.jsonl']) expect(fs.readFileSync(path.join(f.root, rel), 'utf-8')).toBe('a chat\n');

  // A config folder elsewhere leaves a project's own folder of that name alone.
  const g = fixture();
  write(g.root, '.claude/projects/plan.md', 'x\n');
  await run(g);
  expect(trackedFiles(g.root)).toContain('.claude/projects/plan.md');
});

for (const remote of ['bad:CANARY', 'file://CANARY@localhost/missing-repo']) {
  test(`backup errors omit the URL login for ${remote.split(':')[0]}`, async () => {
    const f = fixture({ remote });
    const result = await run(f, 'run', [], { GIT_TRACE: '1' });
    expect(status(f).push).toBe('failed');
    expect(status(f).last_push_error).not.toContain('CANARY');
    expect(result.stdout).not.toContain('CANARY');
  });
}
