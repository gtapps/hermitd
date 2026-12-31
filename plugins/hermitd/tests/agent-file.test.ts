// `hermitd backup create`, `hermitd backup verify` and `hermitd restore` (scripts/agent-file.ts).
// These run on macOS in CI too, whose `tar` is another program.

import { Database } from 'bun:sqlite';
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { memoryDirFor } from '../scripts/lib/cc-compat';
import { SECRET, agent, cleanup, run, type Agent } from './helpers/agent-file';

afterAll(cleanup);

const leftovers = (dir: string) => fs.readdirSync(dir).filter(name => name.startsWith('.hermitd-backup-'));

describe('a round trip', () => {
  test('brings back files, modes, secrets, links, Git and memory, and leaves the old machine behind', () => {
    const a = agent();
    a.remember();
    a.write('labs own/notes é.txt', 'mine');
    a.write('tools/run.sh', '#!/bin/sh\n', 0o755);
    a.write('.hermit/state/runtime.json', JSON.stringify({ config_dir: a.configDir }));
    for (const name of ['x.lock', '.heartbeat', 'channel-liveness.json', 'backup-status.json', 'backup-schedule.json']) a.write(`.hermit/state/${name}`, '{}');
    a.write('.hermit/state/operator-pause.json', JSON.stringify({ paused: true, reason: 'operator' }));
    a.write('.hermit/bin/hermitd-run', 'old');
    a.write('.hermit/bin/lab-tool', 'mine', 0o755);
    a.write('.hermit/memory-mirror/memory/MEMORY.md', 'older\n');
    a.write('node_modules/x/index.js', 'x');
    a.write('projects/site/.git/HEAD', 'x');
    fs.symlinkSync('notes é.txt', path.join(a.root, 'labs own/link'));
    fs.symlinkSync('/etc/hosts', path.join(a.root, 'elsewhere'));
    a.git('init', '-q', '-b', 'venv');
    a.git('add', '.hermit/config.json');
    a.git('commit', '-qm', 'one');
    const head = a.git('rev-parse', 'HEAD');

    // Another folder in the caller's shell: the agent's own session decides where its memory is.
    const made = a.json(['backup', 'create', '--output', a.out], a.root, { CLAUDE_CONFIG_DIR: path.join(a.base, 'other') });
    expect(made).toMatchObject({ code: 0, status: 'created', checked: true, memory: 'in the file' });
    expect(fs.statSync(made.file).mode & 0o777).toBe(0o600);
    expect(made.left_out).toContainEqual({ path: 'node_modules', reason: 'can_be_installed_again' });
    expect(made.left_out).toContainEqual({ path: 'projects/site', reason: 'own_repository' });
    expect(made.warnings.join()).toContain('elsewhere');
    expect(leftovers(a.out)).toEqual([]);

    expect(a.json(['backup', 'verify', made.file], a.base)).toMatchObject({ code: 0, status: 'ok' });
    const back = a.restore(made.file);
    expect(back).toMatchObject({ code: 0, status: 'restored', target: a.target, started: false, paused: true, memory: 'restored, in .hermit/memory' });
    expect(JSON.stringify(back.next)).toContain('chat@shop');
    expect(fs.readFileSync(a.at('.env'), 'utf8')).toBe(SECRET);
    expect(fs.statSync(a.at('.env')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(a.at('tools/run.sh')).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(a.at('labs own/link'), 'utf8')).toBe('mine');
    expect(fs.readlinkSync(a.at('elsewhere'))).toBe('/etc/hosts');
    expect(spawnSync('git', ['-C', a.target, 'rev-parse', 'venv'], { encoding: 'utf8' }).stdout.trim()).toBe(head);
    expect(fs.readdirSync(a.at('.hermit/state'))).toEqual(['operator-pause.json']);
    expect(fs.readdirSync(a.at('.hermit/bin'))).toEqual(['lab-tool']);
    for (const rel of ['.hermit/memory-mirror', 'node_modules', 'projects/site']) expect(fs.existsSync(a.at(rel))).toBe(false);
    expect(fs.readFileSync(a.at('.hermit/memory/MEMORY.md'), 'utf8')).toBe('a fact\n');
    expect(JSON.parse(fs.readFileSync(a.at('.claude/settings.local.json'), 'utf8')).autoMemoryDirectory).toBe(a.at('.hermit/memory'));
    expect(leftovers(a.base)).toEqual([]);
  });

  test('the channel log is whole while it is being written, and another database is named', () => {
    const a = agent();
    a.write('.hermit/state/keep', '');
    a.write('.hermit/state/runtime.json', '{}');
    const open = (rel: string) => {
      const db = new Database(path.join(a.root, rel));
      db.run('PRAGMA journal_mode = WAL');
      db.run('CREATE TABLE t (n)');
      db.run('INSERT INTO t VALUES (1), (2)');
      return db;
    };
    const dbs = [open('.hermit/state/channel-log.sqlite'), open('shop.db')];
    const made = a.create();
    dbs.forEach(db => db.close());
    expect(made.warnings.join()).toContain('shop.db');
    expect(made.warnings.join()).not.toContain('channel-log');
    a.restore(made.file);
    const db = new Database(a.at('.hermit/state/channel-log.sqlite'), { readonly: true });
    expect(db.query('SELECT count(*) AS n FROM t').get()).toEqual({ n: 2 });
    db.close();
  });

  test('works in text too: says what is left out and what comes next, and asks nothing', () => {
    const a = agent();
    const made = run(['backup', 'create'], a.root, a.env);
    expect(made.status).toBe(1);
    expect(made.stderr).toContain('--output ~');
    const ok = run(['backup', 'create', '--output', path.join(a.out, 'mine.tar.gz')], a.root, a.env);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('can hold sign-ins, keys and conversations');
    expect(ok.stdout).toContain('hermitd restore mine.tar.gz --target <new folder>');
    const back = run(['restore', 'out/mine.tar.gz', '--target', 'new'], a.base, a.env);
    expect(back.stdout).toContain(`Restored to ${a.target}. Nothing was started.`);
    expect(back.stdout).toContain('hermitd install');
  });
});

describe('what goes in', () => {
  test('known files of a Claude config folder in the agent are left out by name and place, not its memory', () => {
    const a = agent();
    const configDir = path.join(a.root, 'claude-config');
    const memory = memoryDirFor(a.root, configDir);
    a.remember(memory);
    for (const name of ['.credentials.json', '.claude.json', '.hermit-setup-token', 'settings.json']) fs.writeFileSync(path.join(configDir, name), '{}');
    fs.writeFileSync(path.join(path.dirname(memory), 'chat.jsonl'), 'words');
    const made = a.json(['backup', 'create', '--output', a.out], a.root, { CLAUDE_CONFIG_DIR: configDir });
    a.restore(made.file);
    expect(fs.readdirSync(a.at('claude-config')).sort()).toEqual(['projects', 'settings.json']);
    expect(made.left_out).toContainEqual({ path: 'claude-config/.credentials.json', reason: 'claude_state' });
    expect(made.left_out.filter((e: any) => e.path === 'claude-config/projects/**/*.jsonl')).toHaveLength(1);
    const kept = path.relative(a.root, memory);
    expect(fs.existsSync(a.at(`${kept}/MEMORY.md`))).toBe(true);
    expect(JSON.parse(fs.readFileSync(a.at('.claude/settings.local.json'), 'utf8')).autoMemoryDirectory).toBe(a.at(kept));
  });

  test('also when .claude is a link to a Claude config folder elsewhere', () => {
    const a = agent();
    a.write('.claude/skills/own/SKILL.md', 'mine');
    fs.rmSync(a.configDir, { recursive: true });
    fs.renameSync(path.join(a.root, '.claude'), a.configDir);
    fs.symlinkSync(a.configDir, path.join(a.root, '.claude'));
    a.remember();
    for (const name of ['.credentials.json', '.claude.json', 'history.jsonl']) fs.writeFileSync(path.join(a.configDir, name), '{}');
    fs.writeFileSync(path.join(path.dirname(a.memory), 'chat.jsonl'), 'words');
    expect(a.restore(a.create().file).code).toBe(0);
    expect(fs.readdirSync(a.at('.claude')).sort()).toEqual(['projects', 'settings.json', 'settings.local.json', 'skills']);
    expect(fs.readdirSync(a.at('.claude/projects'), { recursive: true }).join()).not.toContain('.jsonl');
    expect(fs.existsSync(a.at('.hermit/memory/MEMORY.md'))).toBe(true);
  });

  test('the usual .claude counts when the session uses another one, and the same names elsewhere are copied', () => {
    const a = agent();
    for (const name of ['.credentials.json', 'history.jsonl', 'projects/id/chat.jsonl', 'projects/id/chat/subagents/one.jsonl']) a.write(`.claude/${name}`, '{}');
    for (const name of ['.claude/projects/plan.md', '.claude/projects/id/memory/log.jsonl', 'tool/.credentials.json', 'data/projects/id/rows.jsonl']) a.write(name, '{}');
    a.write('.claude.json', '{}');
    const made = a.create();
    expect(made.left_out.map((e: any) => `${e.path} ${e.reason}`).sort()).toEqual(['.claude.json claude_state', '.claude/.credentials.json claude_state',
      '.claude/history.jsonl conversations', '.claude/projects/**/*.jsonl conversations']);
    a.restore(made.file);
    for (const rel of ['.claude/projects/plan.md', '.claude/projects/id/memory/log.jsonl', 'tool/.credentials.json', 'data/projects/id/rows.jsonl']) expect(fs.existsSync(a.at(rel))).toBe(true);
  });

  test('a link that leads nowhere is kept, or named where a restore needs the real thing', () => {
    const a = agent();
    fs.rmSync(path.join(a.root, '.env'));
    fs.symlinkSync('/nowhere/env', path.join(a.root, '.env'));
    fs.symlinkSync('/nowhere/settings', path.join(a.root, '.claude/settings.local.json'));
    fs.mkdirSync(path.dirname(a.memory), { recursive: true });
    fs.symlinkSync('/nowhere/memory', a.memory);
    const made = a.create();
    expect(made.left_out.map((e: any) => `${e.path} ${e.reason}`).sort()).toEqual(['.claude/settings.local.json broken_link', 'claude-memory broken_link']);
    expect(a.restore(made.file).code).toBe(0);
    expect(fs.readlinkSync(a.at('.env'))).toBe('/nowhere/env');
  });

  test('Git that lives or borrows elsewhere is left out and said', () => {
    for (const make of [
      (a: Agent) => a.write('.git', 'gitdir: /nowhere\n'),
      (a: Agent) => { a.git('init', '-q'); a.write('.git/objects/info/alternates', '/nowhere\n'); },
    ]) {
      const a = agent();
      make(a);
      const made = a.create();
      expect(made.code).toBe(0);
      expect(made.warnings.join()).toContain('Git history is not in the file');
      a.restore(made.file);
      expect(fs.existsSync(a.at('.git'))).toBe(false);
    }
  });

  test('a large work file is left out and named, a large file of the agent and of Git is not', () => {
    const a = agent();
    a.git('init', '-q');
    for (const rel of ['big.bin', '.hermit/big.bin', '.git/objects/pack/tmp-big']) {
      a.write(rel, '');
      fs.truncateSync(path.join(a.root, rel), 101 * 1024 ** 2);
    }
    const made = a.create();
    expect(made.left_out).toEqual([{ path: 'big.bin', reason: 'over_100_mb' }]);
    a.restore(made.file);
    for (const rel of ['.hermit/big.bin', '.git/objects/pack/tmp-big']) expect(fs.statSync(a.at(rel)).size).toBe(101 * 1024 ** 2);
  });

  test.skipIf(process.getuid?.() === 0)('a file that cannot be read is an error that names it, never a smaller file', () => {
    const a = agent();
    a.write('closed.txt', 'x', 0o000);
    const made = a.create();
    expect(made).toMatchObject({ code: 1, error: 'unreadable' });
    expect(made.detail).toContain('closed.txt');
    expect(made.next).toBeTruthy();
    expect(fs.readdirSync(a.out)).toEqual([]);
  });
});

describe('memory', () => {
  const settings = (a: Agent, rel: string) => JSON.parse(fs.readFileSync(a.at(rel), 'utf8'));

  test('a memory folder that is a link is in the file with its notes', () => {
    for (const chosen of [false, true]) {
      const a = agent();
      const real = path.join(a.base, 'notes');
      a.remember(real);
      const link = chosen ? path.join(a.root, 'my-notes') : a.memory;
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(real, link);
      if (chosen) a.write('.claude/settings.local.json', JSON.stringify({ autoMemoryDirectory: link }));
      const made = a.create();
      expect(made.memory).toBe('in the file');
      expect(a.restore(made.file).code).toBe(0);
      expect(fs.readFileSync(a.at('.hermit/memory/MEMORY.md'), 'utf8')).toBe('a fact\n');
      expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('.hermit/memory'));
    }
  });

  test('a folder the lab chose in the agent stays there, in each settings file, and other settings stay', () => {
    for (const rel of ['.claude/settings.json', '.claude/settings.local.json', '.hermit/claude-settings.json']) {
      const a = agent();
      const dir = path.join(a.root, 'claude-memory');
      a.remember(dir);
      a.write(rel, JSON.stringify({ autoMemoryDirectory: dir, model: 'x' }));
      expect(a.restore(a.create().file).memory).toBe('restored, in claude-memory');
      expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('claude-memory'));
      expect(settings(a, rel).model).toBe('x');
      if (rel.startsWith('.hermit')) expect(settings(a, rel)).toEqual({ model: 'x' });
    }
  });

  test('an empty folder the lab chose is not filled from an older copy', () => {
    const a = agent();
    fs.mkdirSync(path.join(a.root, 'chosen'));
    a.write('.claude/settings.local.json', JSON.stringify({ autoMemoryDirectory: path.join(a.root, 'chosen') }));
    a.write('.hermit/memory-mirror/memory/MEMORY.md', 'old\n');
    expect(a.restore(a.create().file).memory).toBe('no notes yet. New ones go to chosen');
    expect(fs.existsSync(a.at('.hermit/memory-mirror/memory/MEMORY.md'))).toBe(true);
  });

  test('a chosen folder that nothing made yet gets its new path', () => {
    const a = agent();
    a.write('.claude/settings.local.json', JSON.stringify({ autoMemoryDirectory: path.join(a.root, 'my-notes') }));
    expect(a.restore(a.create().file).memory).toBe('no notes yet. New ones go to my-notes');
    expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('my-notes'));
  });

  describe('comes from the Claude folder the agent itself used', () => {
    // `configDir` has the agent's notes and `other` has another profile's.
    const profiles = (runtime?: object) => {
      const a = agent();
      const home = path.join(a.base, '.claude');
      const other = path.join(a.base, 'other');
      a.remember();
      for (const [dir, note] of [[home, 'of the default\n'], [other, 'of the shell\n']]) {
        a.remember(memoryDirFor(a.root, dir));
        fs.writeFileSync(path.join(memoryDirFor(a.root, dir), 'MEMORY.md'), note);
      }
      if (runtime) a.write('.hermit/state/runtime.json', JSON.stringify(runtime));
      const notes = (file: string) => { expect(a.restore(file).code).toBe(0); return fs.readFileSync(a.at('.hermit/memory/MEMORY.md'), 'utf8'); };
      const create = (more = {}) => a.json(['backup', 'create', '--output', a.out], a.root, { CLAUDE_CONFIG_DIR: other, ...more });
      return { a, home, other, notes, create };
    };

    test('the default one, whatever the shell has', () => {
      const { a, home, other, notes, create } = profiles({ env_auth: false });
      const made = create({ CLAUDE_CODE_PROJECT_DIR_NAME: 'x' });
      expect(made).toMatchObject({ code: 0, memory: 'in the file', memory_from: memoryDirFor(a.root, home) });
      expect(made.warnings.join()).toContain(`This shell uses the Claude folder ${other}, but the agent uses ${home}. The agent's was used.`);
      expect(notes(made.file)).toBe('of the default\n');
    });

    test('a recorded one', () => {
      const { a, notes, create } = profiles();
      a.write('.hermit/state/runtime.json', JSON.stringify({ env_auth: false, config_dir: a.configDir }));
      const made = create();
      expect(made.memory_from).toBe(a.memory);
      expect(made.warnings.join()).toContain(`but the agent uses ${a.configDir}`);
      expect(notes(made.file)).toBe('a fact\n');
    });

    test("the shell's for an agent that never started, and with a warning when a start recorded none", () => {
      for (const runtime of [undefined, { version: 1, runtime_mode: 'interactive' }]) {
        const { a, other, notes, create } = profiles(runtime);
        const made = create();
        expect(made.memory_from).toBe(memoryDirFor(a.root, other));
        expect(made.warnings.join().includes('has not recorded')).toBe(!!runtime);
        expect(notes(made.file)).toBe('of the shell\n');
      }
    });

    for (const [name, input, json] of [['Enter', '\r', false], ['yes', 'y\r', false], ['no', 'n\r', false], ['Ctrl-D', '\x04', false], ['--json', '', true]] as const) {
      test(`in a terminal: ${name}`, async () => {
        const { a, home, other, notes } = profiles({ env_auth: false });
        const env: Record<string, string | undefined> = { ...process.env, HOME: a.base, CLAUDE_CONFIG_DIR: other };
        delete env.HERMIT_RESIDENT;
        let output = '';
        let asked = 0;
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, '../scripts/hermitd-cli.ts'), 'backup', 'create', '--output', a.out, ...(json ? ['--json'] : [])], {
          cwd: a.root, env, timeout: 30_000,
          terminal: { cols: 1000, data(terminal, bytes) {
            output += Buffer.from(bytes).toString();
            if (!asked && output.includes('[Y/n]')) { asked++; terminal.write(input); }
          } },
        });
        expect(await child.exited).toBe(0);
        child.terminal?.close();
        expect(asked).toBe(json ? 0 : 1);
        const files = fs.readdirSync(a.out);
        if (name === 'no' || name === 'Ctrl-D') {
          expect(output).toContain('Stopped, nothing was made.');
          expect(files).toEqual([]);
          return;
        }
        if (!json) expect(output).toContain(`This shell uses the Claude folder ${other}, but the agent uses ${home}.`);
        expect(output).toContain(memoryDirFor(a.root, home));
        expect(notes(path.join(a.out, files[0]))).toBe('of the default\n');
      });
    }
  });

  test('an agent without notes gets its memory folder too', () => {
    const a = agent();
    expect(a.restore(a.create().file).memory).toBe('no notes yet. New ones go to .hermit/memory');
    expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('.hermit/memory'));
  });

  test('one outside the agent is said on both sides, and new notes go in its own', () => {
    const a = agent();
    const dir = path.join(a.base, 'shared-notes');
    a.remember(dir);
    a.write('.claude/settings.local.json', JSON.stringify({ autoMemoryDirectory: dir }));
    a.write('.hermit/memory-mirror/memory/old.md', 'old\n');
    const made = a.create();
    expect(made.memory).toContain(dir);
    // An old saved copy is not what the agent knew.
    expect(a.restore(made.file).memory).toBe(`not in the file: the notes were in ${dir}, outside the agent's folder. New ones go to .hermit/memory. Copy the old ones there before you start the agent`);
    expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('.hermit/memory'));
    expect(fs.existsSync(a.at('.hermit/memory-mirror/memory/old.md'))).toBe(true);
  });

  test('a folder outside that only the old machine had set is replaced too', () => {
    const a = agent();
    const dir = path.join(a.base, 'shared-notes');
    a.remember(dir);
    fs.writeFileSync(path.join(a.configDir, 'settings.json'), JSON.stringify({ autoMemoryDirectory: dir }));
    expect(a.restore(a.create().file).memory).toContain(dir);
    expect(settings(a, '.claude/settings.local.json').autoMemoryDirectory).toBe(a.at('.hermit/memory'));
  });

  test('empty memory falls back to the saved copy, and a taken folder is not written over', () => {
    const a = agent();
    fs.mkdirSync(a.memory, { recursive: true });
    a.write('.hermit/memory-mirror/memory/MEMORY.md', 'saved\n');
    a.write('.hermit/memory-mirror/chat.jsonl', 'kept on purpose');
    a.write('.hermit/memory/other.txt', 'the lab\'s');
    const made = a.create();
    expect(a.restore(made.file).memory).toContain('from the copy the nightly save kept');
    expect(fs.readFileSync(a.at('.hermit/memory-restored/MEMORY.md'), 'utf8')).toBe('saved\n');
    expect(fs.readFileSync(a.at('.hermit/memory/other.txt'), 'utf8')).toBe('the lab\'s');
    expect(fs.readdirSync(a.at('.hermit/memory-mirror'))).toEqual(['chat.jsonl']);
  });

  test('settings that are not valid JSON stop the copy, not only the restore', () => {
    const a = agent();
    a.write('.claude/settings.local.json', '{ nope');
    expect(a.create()).toMatchObject({ code: 1, error: 'invalid_settings' });
  });

  test('linked folders and settings of the agent come back as real ones', () => {
    const a = agent();
    a.write('.claude/x.md', 'x');
    fs.renameSync(path.join(a.root, '.claude'), path.join(a.base, 'dot-claude'));
    fs.symlinkSync(path.join(a.base, 'dot-claude'), path.join(a.root, '.claude'));
    fs.writeFileSync(path.join(a.base, 'local.json'), '{"model":"x"}');
    fs.symlinkSync(path.join(a.base, 'local.json'), path.join(a.root, '.claude/settings.local.json'));
    a.remember();
    expect(a.restore(a.create().file).code).toBe(0);
    expect(fs.lstatSync(a.at('.claude')).isDirectory()).toBe(true);
    expect(settings(a, '.claude/settings.local.json').model).toBe('x');
    expect(fs.readFileSync(path.join(a.base, 'local.json'), 'utf8')).toBe('{"model":"x"}');
  });
});

describe('where it may write', () => {
  test('never over a file, in Git or in an agent, and a second run makes a second file', () => {
    const a = agent();
    const one = a.create();
    const two = a.create();
    expect(two.file).not.toBe(one.file);
    expect(a.json(['backup', 'create', '--output', one.file])).toMatchObject({ code: 1, error: 'exists' });
    expect(a.json(['backup', 'create', '--output', path.join(a.root, '.hermit')])).toMatchObject({ code: 1, error: 'unsafe_output' });
    fs.mkdirSync(path.join(a.base, 'repo/.git'), { recursive: true });
    fs.writeFileSync(path.join(a.base, 'repo/.git/HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(a.base, '.git'));
    fs.mkdirSync(path.join(a.base, 'repo/in'));
    expect(a.json(['backup', 'create', '--output', path.join(a.base, 'repo/in')])).toMatchObject({ code: 1, error: 'unsafe_output' });
    expect(a.json(['backup', 'create', '--output', path.join(a.base, 'none/x.tar.gz')])).toMatchObject({ code: 1, error: 'no_folder' });

    expect(a.restore(one.file, path.join(a.base, 'repo/new'))).toMatchObject({ code: 1, error: 'unsafe_target' });
    expect(a.restore(one.file, path.join(a.root, 'new'))).toMatchObject({ code: 1, error: 'unsafe_target' });
    expect(a.restore(one.file, path.join(a.configDir, 'new'))).toMatchObject({ code: 1, error: 'unsafe_target' });
    fs.writeFileSync(path.join(a.out, 'mine.txt'), 'mine');
    expect(a.restore(one.file, a.out)).toMatchObject({ code: 1, error: 'target_not_empty' });
    expect(fs.readFileSync(path.join(a.out, 'mine.txt'), 'utf8')).toBe('mine');
    expect(a.restore(one.file, path.join(a.base, 'none/new')).next).toContain('mkdir -p');
    fs.mkdirSync(a.target);
    expect(a.restore(one.file).code).toBe(0);
  });

  test('what a stopped run left behind goes after a day, and not before', () => {
    const a = agent();
    const [old, fresh, theirs] = ['old', 'fresh', 'photos'].map(name => path.join(a.out, `.hermitd-backup-${name}`));
    for (const dir of [old, fresh, theirs]) {
      fs.mkdirSync(dir);
      if (dir !== theirs) fs.writeFileSync(path.join(dir, '.hermitd-work-folder'), '');
      if (dir !== fresh) fs.utimesSync(dir, 1, 1);
    }
    expect(a.create().code).toBe(0);
    expect(leftovers(a.out).sort()).toEqual(['.hermitd-backup-fresh', '.hermitd-backup-photos']);
  });

  test('the agent itself is refused, and wrong arguments say what to run', () => {
    const a = agent();
    for (const args of [['backup', 'create'], ['backup', 'verify', 'x'], ['restore', 'x', '--target', 'y']]) {
      expect(a.json(args, a.root, { HERMIT_RESIDENT: '1' })).toMatchObject({ code: 1, error: 'person_only' });
    }
    for (const args of [['backup'], ['backup', 'run'], ['backup', 'verify'], ['restore', 'x'], ['restore', 'x', '--target'], ['backup', 'create', '--force']]) {
      const r = a.json(args);
      expect(r).toMatchObject({ code: 1, error: 'usage' });
      expect(r.next).toContain('--help');
    }
    expect(a.json(['backup', 'create', 'nobody'])).toMatchObject({ code: 1, error: 'no_agent' });
  });
});
