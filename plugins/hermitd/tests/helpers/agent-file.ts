// An agent in a temporary folder, and the commands that put it in one file and bring it back.

import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { memoryDirFor } from '../../scripts/lib/cc-compat';
import { freshDirFactory } from './workdir';

export const { freshDir, cleanup } = freshDirFactory('hermit-file-');

const CLI = path.join(import.meta.dir, '../../scripts/hermitd-cli.ts');
export const SECRET = 'TOKEN=do-not-print-me';

export function run(args: string[], cwd: string, env: Record<string, string> = {}) {
  const base = { ...process.env } as Record<string, string>;
  delete base.HERMIT_RESIDENT;
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input: '', timeout: 60_000, env: { ...base, ...env } });
  // No secret in any output, whatever the command.
  expect(result.stdout + result.stderr).not.toContain('do-not-print-me');
  return result;
}

export function agent() {
  const base = fs.realpathSync(freshDir());
  const root = path.join(base, 'old/ágent one');
  const configDir = path.join(base, 'config');
  const out = path.join(base, 'out');
  for (const dir of [root, configDir, out]) fs.mkdirSync(dir, { recursive: true });
  const write = (rel: string, body: string, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body, { mode });
  };
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };
  write('.hermit/config.json', '{}');
  write('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'hermitd@hermitd': true, 'chat@shop': true } }));
  write('.env', SECRET, 0o600);
  const memory = memoryDirFor(root, configDir);
  const remember = (dir = memory) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), 'a fact\n');
  };
  const env = { CLAUDE_CONFIG_DIR: configDir, HOME: base };
  const json = (args: string[], cwd = root, more = {}) => {
    const r = run([...args, '--json'], cwd, { ...env, ...more });
    return { code: r.status, ...JSON.parse(r.stdout) };
  };
  const create = () => json(['backup', 'create', '--output', out]);
  const target = path.join(base, 'new');
  const restore = (file: string, to = target) => json(['restore', file, '--target', to], base);
  const at = (rel: string) => path.join(target, rel);
  return { base, root, configDir, out, write, git, memory, remember, env, json, create, target, restore, at };
}
export type Agent = ReturnType<typeof agent>;
