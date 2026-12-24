// Granted scripts act only on the current project's state dir (docs/security.md § Script
// Argument Trust). Usage: bun run test hermitd -- tests/state-dir-pin.test.ts (repo root)

import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { protectedMutation } from '../scripts/settings-gate';
import { PLUGIN_ROOT, runScript, walkFiles } from './helpers/run';
import { setupWorkdir, writeConfig, type Workdir } from './helpers/workdir';

const NO_OVERRIDE = { AGENT_DIR: '', CLAUDE_PROJECT_DIR: '' };
const hermit = (w: Workdir) => path.join(w.dir, '.hermit');
const config = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const snapshot = (dir: string) => Object.fromEntries(walkFiles(dir, () => true).sort().map(f => [f, fs.readFileSync(f, 'utf8')]));

const DRAFT = '{"language":"es","strings":{"status_idle":"Inactivo."}}';
const writeDraft = (w: Workdir) => fs.writeFileSync(path.join(hermit(w), 'state', 'messages-draft.json'), DRAFT);

/** Two unrelated projects per test: the suite runs tests concurrently. */
async function withProjects(body: (own: Workdir, other: Workdir) => Promise<void> | void): Promise<void> {
  const [own, other] = [setupWorkdir(), setupWorkdir()];
  try {
    for (const w of [own, other]) {
      writeConfig(w.dir, { agent_name: 'before', language: 'es', heartbeat: { every: '30m' }, routines: [] });
      fs.writeFileSync(path.join(hermit(w), 'HEARTBEAT.md'), '- check\n');
      writeDraft(w);
    }
    await body(own, other);
  } finally { own.cleanup(); other.cleanup(); }
}

const settings = (...rest: string[]) => (dir: string) => ['settings-edit.ts', path.join(dir, 'config.json'), ...rest];
const CALLS: [string, (dir: string) => string[]][] = [
  ['settings-edit get', settings('get')],
  ['settings-edit set', settings('set', 'agent_name', 'after')],
  ['settings-edit history', settings('history')],
  ['settings-edit record-file', settings('record-file', 'HEARTBEAT.md')],
  ...['list', 'status', 'apply', 'clear'].map((v): [string, (dir: string) => string[]] => [`messages ${v}`, dir => ['messages.ts', v, dir]]),
  ['messages scaffold', dir => ['messages.ts', 'scaffold', dir, 'fr']],
  ['messages set', dir => ['messages.ts', 'set', dir, 'status_idle', 'Idle.']],
  ['messages reset', dir => ['messages.ts', 'reset', dir, '--all']],
  ['later list', dir => ['later.ts', 'list', dir]],
  ['later due', dir => ['later.ts', 'due', dir]],
  ['heartbeat precheck', dir => ['heartbeat.ts', 'precheck', dir]],
  ['heartbeat tick', dir => ['heartbeat.ts', 'tick', dir]],
  ['heartbeat start-check', dir => ['heartbeat.ts', 'start-check', dir]],
  ['heartbeat stop', dir => ['heartbeat.ts', 'stop', dir]],
  ['maintenance', dir => ['maintenance.ts', dir]],
  ['routines arm', dir => ['routines.ts', 'arm', 'check', dir, PLUGIN_ROOT]],
  ['routines health', dir => ['routines.ts', 'health', dir]],
  ['routines resume', dir => ['routines.ts', 'resume', dir, 'missing']],
];

describe('state dir pin', () => {
  test.each(CALLS)('%s refuses another project and leaves it unchanged', (_name, call) => withProjects(async (own, other) => {
    const before = snapshot(hermit(other));
    const [script, ...args] = call(hermit(other));
    const r = await runScript(script, { args, cwd: own.dir, env: NO_OVERRIDE });
    expect(JSON.parse(r.stdout)).toEqual({ error: `foreign_state_dir:${hermit(own)}` });
    expect(r.exitCode).toBe(1);
    expect(snapshot(hermit(other))).toEqual(before);
  }));

  test.each(CALLS)('%s accepts its own project, relative and absolute', (_name, call) => withProjects(async (own, other) => {
    for (const dir of ['.hermit', hermit(own)]) {
      const [script, ...args] = call(dir);
      const r = await runScript(script, { args, cwd: own.dir, env: NO_OVERRIDE });
      expect(r.stdout).not.toContain('"error"');
      expect(r.exitCode).toBe(0);
      // `apply` consumes the draft.
      writeDraft(own);
    }
  }));

  test('the monitor reads its interval from any cwd', () => withProjects(async (own, other) => {
    const r = await runScript('heartbeat.ts', { args: ['interval', hermit(own)], cwd: other.dir, env: NO_OVERRIDE });
    expect(r.stdout.trim()).toBe('1800');
  }));

  test('a worktree inside the project edits the main config, not its copy', () => withProjects(async (own, other) => {
    const worktree = path.join(own.dir, '.claude', 'worktrees', 'wt');
    writeConfig(worktree, { agent_name: 'copy' });
    const r = await runScript('settings-edit.ts', { args: ['.hermit/config.json', 'set', 'agent_name', 'after'], cwd: worktree, env: NO_OVERRIDE });
    expect(r.stdout.trim()).toBe('OK');
    expect(config(hermit(own)).agent_name).toBe('after');
    expect(fs.readdirSync(path.join(worktree, '.hermit'))).toEqual(['config.json']);
    expect(config(path.join(worktree, '.hermit')).agent_name).toBe('copy');
  }));

  test('a linked worktree outside the project may name the main config', () => withProjects(async (own, other) => {
    const git = (...args: string[]) => execFileSync('git', ['-C', own.dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    const worktree = path.join(other.dir, 'wt');
    git('worktree', 'add', '-q', worktree);
    const r = await runScript('settings-edit.ts', { args: [path.join(hermit(own), 'config.json'), 'set', 'agent_name', 'after'], cwd: worktree, env: NO_OVERRIDE });
    expect(r.stdout.trim()).toBe('OK');
    expect(config(hermit(own)).agent_name).toBe('after');
  }));

  test('the settings gate judges a worktree call against the main config', () => withProjects(own => {
    const block = { security: { network: { enabled: true } } };
    writeConfig(own.dir, { docker: { security: { network: { enabled: false } } } });
    const worktree = path.join(own.dir, '.claude', 'worktrees', 'wt');
    writeConfig(worktree, { docker: block });
    const command = `.hermit/bin/hermitd-run settings-edit .hermit/config.json set docker '${JSON.stringify(block)}'`;
    const asked = protectedMutation(command, worktree, () => ({ kind: 'unknown' }), 'default');
    expect(asked).toEqual(protectedMutation(command, own.dir, () => ({ kind: 'unknown' }), 'default'));
    expect(asked).not.toBeNull();
  }));
});
