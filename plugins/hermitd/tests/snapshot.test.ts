// The private copy of an agent's files (scripts/lib/snapshot.ts).

import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { memoryDirFor } from '../scripts/lib/cc-compat';
import { latestSnapshot, snapshotsDir, takeSnapshot } from '../scripts/lib/snapshot';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-snapshot-');
afterAll(cleanup);

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-20T03:00:00Z');

function agent() {
  const root = freshDir();
  const configDir = freshDir();
  const write = (rel: string, body: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body, { mode });
  };
  write('.hermit/config.json', '{}');
  write('.hermit/state/log.jsonl', 'one\n');
  const memory = memoryDirFor(root, configDir);
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), 'a fact\n');
  const take = (at = NOW, freeBytes?: number) => takeSnapshot(root, configDir, { now: at, freeBytes });
  const names = () => fs.readdirSync(snapshotsDir(configDir, root)).sort();
  const latest = (rel: string) => path.join(latestSnapshot(configDir, root)!, rel);
  return { root, configDir, write, take, names, latest };
}

test('holds secrets, state, memory and modes, and leaves out what can be fetched again', () => {
  const a = agent();
  a.write('.env', 'TOKEN=x', 0o600);
  a.write('.claude.local/key.pem', 'k');
  a.write('.claude/node_modules/x/index.js', 'x');
  a.write('.claude/worktrees/w/f', 'x');
  a.write('project.txt', 'someone else\'s, for all this copy knows');
  fs.symlinkSync('config.json', path.join(a.root, '.hermit/link'));

  expect(a.take()).toEqual({ at: '2026-12-20T03:00:00Z', skipped: [], tooLarge: [], lowDisk: false });

  for (const rel of ['.env', '.claude.local/key.pem', '.hermit/config.json', '.hermit/state/log.jsonl', 'claude-memory/MEMORY.md']) {
    expect(fs.existsSync(a.latest(rel))).toBe(true);
  }
  expect(fs.statSync(a.latest('.env')).mode & 0o777).toBe(0o600);
  expect(fs.readlinkSync(a.latest('.hermit/link'))).toBe('config.json');
  expect(fs.statSync(a.latest('.')).mode & 0o777).toBe(0o700);
  for (const rel of ['.claude/node_modules', '.claude/worktrees', 'project.txt']) expect(fs.existsSync(a.latest(rel))).toBe(false);
});

test('an unchanged file is shared with the previous copy, never with the live file', () => {
  const a = agent();
  a.take();
  const first = a.latest('.hermit/state/log.jsonl');
  const config = fs.statSync(a.latest('.hermit/config.json')).ino;
  expect(fs.statSync(first).ino).not.toBe(fs.statSync(path.join(a.root, '.hermit/state/log.jsonl')).ino);

  fs.appendFileSync(path.join(a.root, '.hermit/state/log.jsonl'), 'two\n');
  a.take(new Date(NOW.getTime() + DAY));

  expect(fs.statSync(a.latest('.hermit/config.json')).ino).toBe(config);
  expect(fs.readFileSync(first, 'utf-8')).toBe('one\n');
  expect(fs.readFileSync(a.latest('.hermit/state/log.jsonl'), 'utf-8')).toBe('one\ntwo\n');
});

test('copies older than 7 days go, and nothing else in the folder does', () => {
  const a = agent();
  a.take(new Date(NOW.getTime() - 9 * DAY));
  a.take(new Date(NOW.getTime() - 8 * DAY));
  a.take(new Date(NOW.getTime() - 6 * DAY));
  const dir = snapshotsDir(a.configDir, a.root);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.mkdirSync(path.join(dir, '.hermit'));
  expect(a.names()).toHaveLength(5); // the newest of the old ones is kept until a newer copy exists
  a.take();
  expect(a.names()).toEqual(['.git', '.hermit', '20261214T030000Z', '20261220T030000Z']);
});

test('the agent\'s own folder is copied whole, without installs, caches, nested repositories and very large files', () => {
  const a = agent();
  a.write('tools/x.py', 'print(1)');
  a.write('data/client_secret_1.json', '{}');
  a.write('.claude/skills/cloned/SKILL.md', 'x');
  a.write('.claude/skills/cloned/.git/HEAD', 'x');
  a.write('.hermit/raw/big.bin', '');
  a.write('data/big.bin', '');
  for (const rel of ['.hermit/raw/big.bin', 'data/big.bin']) fs.truncateSync(path.join(a.root, rel), 101 * 1024 ** 2);
  const left = ['tools/node_modules/x.js', 'tools/.venv/bin/python', 'tools/__pycache__/x.pyc', 'a/b/c/repo/file.txt', 'data/big.bin'];
  for (const rel of left.slice(0, 4)) a.write(rel, 'x');
  a.write('a/b/c/repo/.git/HEAD', 'x');
  a.write('a/b/c/kept.md', 'x');

  expect(takeSnapshot(a.root, a.configDir, { now: NOW, whole: true })).toMatchObject({ skipped: [], tooLarge: ['data/big.bin'] });

  for (const rel of ['tools/x.py', 'data/client_secret_1.json', 'a/b/c/kept.md', '.claude/skills/cloned/SKILL.md', '.hermit/raw/big.bin']) expect([rel, fs.existsSync(a.latest(rel))]).toEqual([rel, true]);
  for (const rel of left) expect([rel, fs.existsSync(a.latest(rel))]).toEqual([rel, false]);
});

test('low disk still copies the agent\'s own files and state, until almost nothing is left', () => {
  const a = agent();
  a.write('tools/x.py', 'print(1)');
  expect(takeSnapshot(a.root, a.configDir, { now: NOW, whole: true, freeBytes: 1024 ** 3 })).toMatchObject({ lowDisk: true });
  expect(fs.readFileSync(a.latest('.hermit/state/log.jsonl'), 'utf-8')).toBe('one\n');
  expect(fs.existsSync(a.latest('tools/x.py'))).toBe(false);
  expect(a.take(new Date(NOW.getTime() + 30 * DAY), 100 * 1024 ** 2)).toEqual({ error: 'low_disk' });
  expect(a.names()).toEqual(['20261220T030000Z']);
});

test('a copy cut short by low disk removes no older whole copy', () => {
  const a = agent();
  a.write('tools/x.py', 'print(1)');
  const at = (days: number, freeBytes?: number) => takeSnapshot(a.root, a.configDir, { now: new Date(NOW.getTime() + days * DAY), whole: true, freeBytes });
  at(0);
  expect(at(9, 1024 ** 3)).toMatchObject({ lowDisk: true });
  expect(a.names()).toHaveLength(2);
  at(10);
  expect(a.names()).toEqual(['20261229T030000Z', '20261230T030000Z']);
});

test('two copies in one second are both kept', () => {
  const a = agent();
  a.take();
  a.write('.hermit/state/log.jsonl', 'after\n');
  expect(a.take()).toMatchObject({ at: '2026-12-20T03:00:01Z' });
  expect(a.names().map(name => fs.readFileSync(path.join(snapshotsDir(a.configDir, a.root), name, '.hermit/state/log.jsonl'), 'utf-8'))).toEqual(['one\n', 'after\n']);
});

test('a folder named like the copy\'s own memory folder is copied beside it', () => {
  const a = agent();
  a.write('claude-memory/.env', 'x');
  takeSnapshot(a.root, a.configDir, { now: NOW, whole: true });
  for (const rel of ['claude-memory/.env', 'claude-memory-copy/MEMORY.md']) expect([rel, fs.existsSync(a.latest(rel))]).toEqual([rel, true]);
});

test('what a stopped run left behind is never taken for a copy, and the next run removes it', () => {
  const a = agent();
  const dir = snapshotsDir(a.configDir, a.root);
  fs.mkdirSync(path.join(dir, '.tmp-20261219T030000Z'), { recursive: true });
  expect(latestSnapshot(a.configDir, a.root)).toBeNull();
  a.take();
  expect(a.names()).toEqual(['20261220T030000Z']);
});

test('an agent folder that holds its own Claude config folder does not copy the copies or the login', () => {
  const a = agent();
  const configDir = path.join(a.root, '.claude');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, '.credentials.json'), '{}');
  takeSnapshot(a.root, configDir, { now: NOW });
  takeSnapshot(a.root, configDir, { now: new Date(NOW.getTime() + DAY) });
  const copy = latestSnapshot(configDir, a.root)!;
  expect(fs.readdirSync(path.join(copy, '.claude'))).toEqual([]);
});

test('while something cannot be read, no older copy is removed', () => {
  if (process.getuid?.() === 0) return; // root reads it anyway
  const a = agent();
  a.take(new Date(NOW.getTime() - 9 * DAY));
  fs.chmodSync(path.join(a.root, '.hermit/state/log.jsonl'), 0o000);
  expect(a.take(new Date(NOW.getTime() - DAY))).toMatchObject({ skipped: ['.hermit/state/log.jsonl'] });
  fs.chmodSync(path.join(a.root, '.hermit/state'), 0o000);
  expect(a.take()).toMatchObject({ skipped: ['.hermit/state'] });
  expect(a.names()).toHaveLength(3);
  fs.chmodSync(path.join(a.root, '.hermit/state'), 0o755);
  fs.chmodSync(path.join(a.root, '.hermit/state/log.jsonl'), 0o644);
  a.take(new Date(NOW.getTime() + 1000));
  expect(a.names()).toHaveLength(3); // the oldest is gone
});

test('folders with nearly the same name have copies of their own', () => {
  const configDir = freshDir();
  const parent = freshDir();
  const values = ['lab-one', 'lab_one'].map((name) => {
    const root = path.join(parent, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, '.env'), `S=${name}`);
    fs.utimesSync(path.join(root, '.env'), NOW, NOW);
    takeSnapshot(root, configDir, { now: NOW });
    return root;
  }).map(root => fs.readFileSync(path.join(latestSnapshot(configDir, root)!, '.env'), 'utf-8'));
  expect(values).toEqual(['S=lab-one', 'S=lab_one']);
});

test('a file whose name is not UTF-8 is reported, not dropped in silence', () => {
  const a = agent();
  try {
    fs.writeFileSync(Buffer.concat([Buffer.from(path.join(a.root, '.hermit/state/n')), Buffer.from([0xff])]), 'x');
  } catch (e: any) { if (e?.code === 'EILSEQ') return; throw e; } // macOS refuses such names
  expect(a.take()).toMatchObject({ skipped: ['.hermit/state/n\uFFFD'] });
});

test('a linked state folder is copied, and a link in an earlier copy never shares a live file', () => {
  const a = agent();
  const outside = path.join(freshDir(), 'data');
  fs.renameSync(path.join(a.root, '.hermit/state'), outside);
  fs.symlinkSync(outside, path.join(a.root, '.hermit/state'));
  fs.symlinkSync(outside, path.join(a.root, '.hermit/data'));
  a.take();
  expect(fs.readFileSync(a.latest('.hermit/state/log.jsonl'), 'utf-8')).toBe('one\n');
  expect(fs.lstatSync(a.latest('.hermit/data')).isSymbolicLink()).toBe(true);

  fs.unlinkSync(path.join(a.root, '.hermit/data'));
  fs.cpSync(outside, path.join(a.root, '.hermit/data'), { recursive: true, preserveTimestamps: true });
  a.take(new Date(NOW.getTime() + DAY));
  expect(fs.statSync(a.latest('.hermit/data/log.jsonl')).ino).not.toBe(fs.statSync(path.join(outside, 'log.jsonl')).ino);
});

test('a .claude that links to the Claude config folder brings in neither earlier copies nor the login', () => {
  const a = agent();
  fs.writeFileSync(path.join(a.configDir, '.credentials.json'), '{"made":"up"}');
  fs.writeFileSync(path.join(a.configDir, 'marker'), 'x');
  fs.symlinkSync(a.configDir, path.join(a.root, '.claude'));
  for (let day = 0; day < 4; day++) a.take(new Date(NOW.getTime() + day * DAY));
  expect(a.names()).toHaveLength(4);
  const inside = fs.readdirSync(a.latest('.claude'));
  expect(inside).toContain('marker');
  expect(inside).not.toContain('hermit-backups');
  expect(inside).not.toContain('.credentials.json');
});
