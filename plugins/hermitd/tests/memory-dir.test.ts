// `hermitd-run memory-dir` — the one place the auto-memory directory is derived.
//
// Claude Code keys the directory off the absolute project root with every
// non-alphanumeric character replaced by '-' (dots included) and honours
// CLAUDE_CONFIG_DIR. These pin both, so a consumer that used to derive the path
// in prose can point here instead.
//
// Usage: bun run test hermitd -- tests/memory-dir.test.ts   (from the repo root)

import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { execFileSync } from 'node:child_process';
import { transcriptPathKey } from '../scripts/lib/cc-compat';
import { restoreMemoryMirror } from '../scripts/lib/backup';

const { freshDir, cleanup } = freshDirFactory('hermit-memdir-');
afterAll(cleanup);

// CLAUDE_CONFIG_DIR is pinned to a scratch dir: runScript merges process.env, so a
// maintainer whose own config dir is set would otherwise resolve somewhere else.
async function run(args: string[], configDir: string, cwd?: string, env: Record<string, string> = {}) {
  const r = await runScript('memory-dir.ts', {
    args,
    cwd,
    env: { CLAUDE_CONFIG_DIR: configDir, AGENT_DIR: '', CLAUDE_PROJECT_DIR: '', ...env },
  });
  expect(r.exitCode).toBe(0);
  return JSON.parse(r.stdout);
}

describe('memory-dir.ts', () => {
  test('a dotted root keys every non-alphanumeric character to "-"', async () => {
    const configDir = freshDir();
    const root = path.join(freshDir(), 'my.project');
    fs.mkdirSync(root, { recursive: true });

    const out = await run([root], configDir);
    expect(out.dir).toBe(path.join(configDir, 'projects', transcriptPathKey(root), 'memory'));
    expect(path.basename(path.dirname(out.dir))).not.toContain('.');
  });

  test('exists flips false → true once the directory is created', async () => {
    const configDir = freshDir();
    const root = freshDir();

    const before = await run([root], configDir);
    expect(before.exists).toBe(false);

    fs.mkdirSync(before.dir, { recursive: true });
    const after = await run([root], configDir);
    expect(after).toEqual({ dir: before.dir, exists: true });
  });

  test('no argument keys on the current working directory', async () => {
    const configDir = freshDir();
    const root = freshDir();

    const out = await run([], configDir, root);
    expect(out.dir).toBe(path.join(configDir, 'projects', transcriptPathKey(fs.realpathSync(root)), 'memory'));
  });

  test('no argument keys on the hermit root above cwd', async () => {
    const configDir = freshDir();
    const fixture = freshDir();
    const hermit = path.join(fixture, '.hermit');
    fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
    fs.writeFileSync(path.join(hermit, 'config.json'), '{}');
    const sub = path.join(fixture, 'sub');
    fs.mkdirSync(sub);

    const out = await run([], configDir, sub);
    expect(out.dir).toBe(path.join(configDir, 'projects', transcriptPathKey(fs.realpathSync(fixture)), 'memory'));
  });
});


describe('the configured memory folder', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' });
  function agent(parent = freshDir()) {
    const root = path.join(parent, 'agent'), configDir = freshDir(), home = freshDir();
    fs.mkdirSync(path.join(root, '.hermit/state'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude'));
    const files = { user: path.join(configDir, 'settings.json'), project: path.join(root, '.claude/settings.json'),
      local: path.join(root, '.claude/settings.local.json'), launch: path.join(root, '.hermit/claude-settings.json') };
    const choose = (file: keyof typeof files, value: unknown) => fs.writeFileSync(files[file], JSON.stringify({ autoMemoryDirectory: value }));
    const ask = (env: Record<string, string> = {}) => run([root], configDir, root, { HOME: home, CLAUDE_CODE_PROJECT_DIR_NAME: '', ...env });
    return { root, configDir, home, files, choose, ask, own: path.join(configDir, 'projects', transcriptPathKey(root), 'memory') };
  }

  test('the highest settings file that names a folder decides', async () => {
    const f = agent();
    for (const file of ['user', 'project', 'local', 'launch'] as const) {
      f.choose(file, `/srv/${file}`);
      expect(await f.ask()).toEqual({ dir: `/srv/${file}`, exists: false, reason: 'outside_agent_folder' });
    }
    // Claude Code skips a broken file and a value that is not text.
    fs.writeFileSync(f.files.launch, '{broken');
    f.choose('local', 5);
    expect((await f.ask()).dir).toBe('/srv/project');
    // A relative path or a variable means the default folder, not the next file.
    for (const value of ['notes', './notes', '${CLAUDE_PROJECT_DIR}/notes', '~', '']) {
      f.choose('project', value);
      expect(await f.ask()).toEqual({ dir: f.own, exists: false });
    }
    f.choose('project', '~/notes');
    expect((await f.ask()).dir).toBe(path.join(f.home, 'notes'));
  });

  test('a folder inside the agent counts only while Git carries it', async () => {
    const f = agent();
    git(f.root, 'init', '-q');
    fs.writeFileSync(path.join(f.root, '.gitignore'), '.claude.local/\n');
    f.choose('project', path.join(f.root, '.hermit/memory'));
    expect(await f.ask()).toEqual({ dir: path.join(f.root, '.hermit/memory'), exists: false });
    f.choose('project', path.join(f.root, '.claude.local/memory'));
    expect((await f.ask()).reason).toBe('ignored_by_git');
    // A link leads out of the folder, and a sibling only shares its first letters.
    fs.symlinkSync(freshDir(), path.join(f.root, 'linked'));
    for (const dir of [path.join(f.root, 'linked/memory'), `${f.root}-notes`]) {
      f.choose('project', dir);
      expect((await f.ask()).reason).toBe('outside_agent_folder');
    }
  });

  test('memory shared with other folders has no path here', async () => {
    const f = agent();
    expect(await f.ask({ CLAUDE_CODE_PROJECT_DIR_NAME: 'work' })).toEqual({ dir: null, exists: false, reason: 'project_dir_name_set' });
    fs.writeFileSync(path.join(f.root, '.hermit/state/runtime.json'), '{"project_dir_name":"work"}');
    expect((await f.ask()).reason).toBe('project_dir_name_set');
    // A chosen folder wins over the name.
    f.choose('project', '/srv/notes');
    expect((await f.ask()).dir).toBe('/srv/notes');

    const parent = freshDir();
    git(parent, 'init', '-q');
    expect((await agent(parent).ask()).reason).toBe('inside_larger_repository');
  });

  test('a linked worktree shares memory, a submodule or a separate git directory does not', async () => {
    const f = agent();
    git(f.root, 'init', '-q', `--separate-git-dir=${path.join(freshDir(), 'git')}`);
    expect((await f.ask()).dir).toBe(f.own);

    const main = freshDir(), parent = freshDir();
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', path.join(parent, 'agent'));
    expect((await agent(parent).ask()).reason).toBe('linked_worktree');
  });
});

describe('first start in a clone', () => {
  function clone(over: any = {}, chosen?: string) {
    const root = path.join(freshDir(), 'agent'), configDir = freshDir();
    const saved = path.join(root, '.hermit/memory-mirror/memory');
    fs.mkdirSync(saved, { recursive: true });
    fs.writeFileSync(path.join(saved, 'MEMORY.md'), 'saved\n');
    if (chosen) {
      fs.mkdirSync(path.join(root, '.claude'));
      fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify({ autoMemoryDirectory: chosen }));
    }
    const target = path.join(configDir, 'projects', transcriptPathKey(root), 'memory');
    return { saved, target, restore: () => restoreMemoryMirror(path.join(root, '.hermit'), configDir, { backup: { folder: 'agent', ...over } }) };
  }
  const text = (dir: string) => fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');

  test('memory comes back into a missing or empty folder, and after an interrupted copy', () => {
    const missing = clone();
    fs.mkdirSync(`${missing.target}.restoring`, { recursive: true });
    fs.writeFileSync(path.join(`${missing.target}.restoring`, 'half.md'), 'x');
    expect(missing.restore()).toBe(true);
    expect(fs.readdirSync(missing.target)).toEqual(['MEMORY.md']);
    expect(fs.readdirSync(path.dirname(missing.target))).toEqual(['memory']);
    const empty = clone();
    fs.mkdirSync(empty.target, { recursive: true });
    expect(empty.restore()).toBe(true);
    expect(text(empty.target)).toBe('saved\n');
  });

  test('memory that is there, a shared folder and a chosen folder stay as they are', () => {
    const kept = clone();
    fs.mkdirSync(kept.target, { recursive: true });
    fs.writeFileSync(path.join(kept.target, 'MEMORY.md'), 'live\n');
    expect(kept.restore()).toBe(false);
    expect(text(kept.target)).toBe('live\n');
    const chosen = path.join(freshDir(), 'notes');
    for (const f of [clone({ folder: 'shared' }), clone({}, chosen)]) {
      expect(f.restore()).toBe(false);
      expect(fs.existsSync(f.target)).toBe(false);
    }
    expect(fs.existsSync(chosen)).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)('saved memory that cannot be read is an error, not an empty one', () => {
    const f = clone();
    fs.chmodSync(f.saved, 0o000);
    try { expect(f.restore).toThrow('EACCES'); } finally { fs.chmodSync(f.saved, 0o755); }
    expect(f.restore()).toBe(true);
  });

  test('a link in place of the saved memory is not put back', () => {
    const f = clone(), elsewhere = path.join(freshDir(), 'notes');
    fs.renameSync(f.saved, elsewhere);
    fs.symlinkSync(elsewhere, f.saved);
    expect(f.restore()).toBe(false);
    expect(fs.existsSync(f.target)).toBe(false);
  });
});
