// `backup adopt`: a folder becomes the agent's own repository (setup, the yes in chat) or an
// installed agent is brought up to date (`--if-tracked`, the upgrade). One fixture for each
// kind of installed agent, each run twice.

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mirrorDir, snapshotsDir } from '../scripts/lib/snapshot';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-backup-adopt-');
afterAll(cleanup);

const gitEnv = { XDG_CONFIG_HOME: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '' };
const OLD_IGNORE = '# hermitd\n.hermit/config.json\n.hermit/state/\n.hermit/tasks/\n.hermit/INSTRUCTIONS.md\n.hermit/compiled/\n';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@test', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...gitEnv } });
}

type Kind = 'none' | 'ignored' | 'tracked' | 'tracked-state' | 'inside';

function agent(kind: Kind, config: any = {}) {
  const project = freshDir();
  const root = path.join(project, 'agent');
  const configDir = freshDir();
  const write = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  write('.hermit/config.json', JSON.stringify({ agent_name: 'Ana Demo', timezone: 'UTC', ...config }));
  write('.hermit/INSTRUCTIONS.md', 'be kind\n');
  write('.hermit/state/runtime.json', '{"live":true}\n');
  write('.hermit/state/deep/log.jsonl', 'one\n');
  write('.hermit/tasks/T-1.md', 'a task\n');
  if (kind === 'inside') {
    fs.writeFileSync(path.join(project, 'app.ts'), 'x\n');
    git(project, 'init', '-q', '-b', 'main'); git(project, 'add', 'app.ts'); git(project, 'commit', '-q', '-m', 'project');
  } else if (kind !== 'none') {
    write('.gitignore', kind === 'tracked-state' ? '# .hermit state is tracked here (backup: workspace mode)\n.env\n' : OLD_IGNORE);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '.gitignore');
    if (kind === 'tracked') git(root, 'add', '-f', '.hermit/config.json');
    if (kind === 'tracked-state') git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'earlier');
  }
  const run = async (...args: string[]) => {
    const res = await runScript('backup.ts', { args, cwd: root, env: { ...gitEnv, CLAUDE_CONFIG_DIR: configDir, HERMIT_BACKUP_TOKEN: '' } });
    expect(res.exitCode).toBe(0);
    return { ...JSON.parse(res.stdout), text: res.stdout + res.stderr };
  };
  const copies = snapshotsDir(configDir, fs.realpathSync(root));
  return {
    project, root, write, run, mirror: mirrorDir(configDir, fs.realpathSync(root)),
    config: () => JSON.parse(fs.readFileSync(path.join(root, '.hermit/config.json'), 'utf-8')),
    // The backup's own two files are the only ones a run may write in there.
    state: () => Object.fromEntries((fs.readdirSync(path.join(root, '.hermit/state'), { recursive: true }) as string[])
      .filter(rel => fs.statSync(path.join(root, '.hermit/state', rel)).isFile() && !/^\.?backup/.test(rel)).sort()
      .map(rel => [rel, fs.readFileSync(path.join(root, '.hermit/state', rel), 'utf-8')])),
    copies: () => { try { return fs.readdirSync(copies); } catch { return []; } },
    tracked: () => git(root, 'ls-files').split('\n').filter(Boolean),
    subjects: () => git(root, 'log', '--pretty=%s').trim().split('\n'),
  };
}

const OWN_NOW = ['.claude/settings.json', '.gitignore', '.hermit/INSTRUCTIONS.md', '.hermit/config.json'];

describe('backup adopt', () => {
  test.each(['none', 'ignored', 'tracked', 'tracked-state'] as const)('makes the folder the agent\'s own repository, and a second run changes nothing (%s)', async (kind) => {
    const a = agent(kind);
    const before = a.state();

    expect(await a.run('adopt')).toMatchObject({ status: 'adopted', commit: expect.any(String) });

    expect(a.tracked()).toEqual(expect.arrayContaining(OWN_NOW));
    expect(a.tracked().some(rel => rel.startsWith('.hermit/state/'))).toBe(false);
    expect(a.tracked().includes('.hermit/tasks/T-1.md')).toBe(kind === 'tracked-state');
    expect(a.subjects().includes('Stop keeping live state in Git')).toBe(kind === 'tracked-state');
    expect(a.state()).toEqual(before);
    expect(a.copies().length).toBeGreaterThan(0);
    expect(git(a.root, 'config', '--local', 'user.name').trim()).toBe('Ana Demo');
    expect(JSON.parse(fs.readFileSync(path.join(a.root, '.claude/settings.json'), 'utf-8')).worktree.baseRef).toBe('head');
    expect(git(a.root, 'status', '--porcelain')).toBe('');

    const commits = a.subjects();
    expect((await a.run('adopt')).status).toBe('unchanged');
    expect(a.subjects()).toEqual(commits);
  });

  test('never touches the project it is inside of', async () => {
    const a = agent('inside');
    expect(await a.run('adopt')).toMatchObject({ status: 'skipped', reason: 'inside_project' });
    expect(a.copies()).toEqual([]);
    expect(git(a.project, 'status', '--porcelain').trim()).toBe('?? agent/');
    expect(fs.existsSync(path.join(a.root, '.gitignore'))).toBe(false);
  });

  test('keeps an identity and a worktree base someone set, and leaves other files alone', async () => {
    const a = agent('ignored');
    git(a.root, 'config', 'user.name', 'The Lab');
    a.write('.claude/settings.json', JSON.stringify({ worktree: { baseRef: 'fresh' }, model: 'opus' }));
    a.write('draft.md', 'someone is writing\n');
    await a.run('adopt');
    expect(git(a.root, 'config', '--local', 'user.name').trim()).toBe('The Lab');
    expect(JSON.parse(fs.readFileSync(path.join(a.root, '.claude/settings.json'), 'utf-8'))).toEqual({ worktree: { baseRef: 'fresh' }, model: 'opus' });
    expect(a.tracked()).not.toContain('draft.md');
  });

  test('shows Git the skills the agent had hidden, and keeps other exclude lines', async () => {
    const a = agent('ignored');
    a.write('.claude/skills/report/SKILL.md', 'x\n');
    fs.appendFileSync(path.join(a.root, '.git/info/exclude'), 'scratch/\n.claude/skills/report/\n');
    expect((await a.run('adopt')).unhidden).toEqual(['.claude/skills/report/']);
    expect(a.tracked()).toContain('.claude/skills/report/SKILL.md');
    expect(fs.readFileSync(path.join(a.root, '.git/info/exclude'), 'utf-8')).toContain('scratch/');
  });

  test('waits, with nothing changed, on staged work, a merge, a or a credential in the config', async () => {
    const staged = agent('ignored');
    staged.write('wip.md', 'mine\n');
    git(staged.root, 'add', 'wip.md');
    const merging = agent('ignored');
    fs.writeFileSync(path.join(merging.root, '.git/MERGE_HEAD'), git(merging.root, 'rev-parse', 'HEAD'));
    const credential = agent('ignored', { env: { TOKEN: `ghp_${'a'.repeat(36)}` } });

    for (const [a, reason] of [[staged, 'dirty_index'], [merging, 'unsafe_tree'], [credential, 'config_has_credential']] as const) {
      const before = git(a.root, 'status', '--porcelain');
      expect(await a.run('adopt')).toMatchObject({ status: 'waiting', reason });
      expect(git(a.root, 'status', '--porcelain')).toBe(before);
      expect(fs.readFileSync(path.join(a.root, '.gitignore'), 'utf-8')).toBe(OLD_IGNORE);
      expect((await a.run('status')).last_error).toBeTruthy();
    }
  });

  test('names the rule when something else still ignores the config', async () => {
    const a = agent('none');
    a.write('.gitignore', '.hermit/*\n');
    expect(await a.run('adopt')).toMatchObject({ status: 'waiting', reason: 'config_ignored', detail: expect.stringContaining('.hermit/*') });
  });

  test('names env variables, never their values', async () => {
    const a = agent('ignored', { env: { DEPLOY_HOST: 'made-up-value' } });
    const outputs = [await a.run('status'), await a.run('adopt'), await a.run('status')];
    expect(outputs[0]).toMatchObject({ repo: 'undecided', env_names: ['DEPLOY_HOST'] });
    for (const { text } of outputs) expect(text).not.toContain('made-up-value');
  });
});

describe('backup adopt --if-tracked', () => {
  test.each(['tracked', 'tracked-state'] as const)('brings an own repository up to date (%s)', async (kind) => {
    const a = agent(kind, { backup: { enabled: true, mode: 'workspace', schedule: '0 4 * * *' } });
    const before = a.state();
    expect((await a.run('adopt', '--if-tracked')).status).toBe('adopted');
    expect(a.config().backup).toEqual({ enabled: true, schedule: '0 4 * * *' });
    expect(a.tracked()).toEqual(expect.arrayContaining(OWN_NOW));
    expect(a.state()).toMatchObject(before);
    expect((await a.run('adopt', '--if-tracked')).status).toBe('unchanged');
    expect(Boolean((await a.run('status')).state_untracked_at)).toBe(kind === 'tracked-state');
  });

  test.each([['none', 'no_git'], ['ignored', 'undecided'], ['inside', 'inside_project']] as const)('takes a private copy and changes nothing in Git (%s)', async (kind, reason) => {
    const a = agent(kind);
    const where = kind === 'inside' ? a.project : a.root;
    const before = kind === 'none' ? '' : git(where, 'status', '--porcelain');
    for (let i = 0; i < 2; i++) expect(await a.run('adopt', '--if-tracked')).toMatchObject({ status: 'skipped', reason });
    expect(a.copies().length).toBeGreaterThan(0);
    if (kind === 'none') expect(fs.existsSync(path.join(a.root, '.git'))).toBe(false);
    else expect(git(where, 'status', '--porcelain')).toBe(before);
  });

  test('a mirror repository is left where it is, and named', async () => {
    const a = agent('ignored', { backup: { enabled: true, mode: 'mirror' } });
    fs.mkdirSync(path.join(a.mirror, '.git'), { recursive: true });
    await a.run('adopt', '--if-tracked');
    expect((await a.run('status')).old_mirror).toBe(a.mirror);
    expect(fs.existsSync(path.join(a.mirror, '.git'))).toBe(true);
    expect(a.config().backup).toEqual({ enabled: true });
  });

  test('a backup someone turned off stays off, and the value an old setup wrote goes', async () => {
    const off = agent('tracked', { backup: { enabled: false } });
    off.write('.hermit/state/backup-status.json', '{"version":1}');
    const remote = agent('tracked', { backup: { enabled: false, remote: '/srv/x.git' } });
    for (const a of [off, remote]) {
      expect(await a.run('adopt', '--if-tracked')).toMatchObject({ status: 'skipped', reason: 'turned_off' });
      expect(a.config().backup.enabled).toBe(false);
      expect(a.copies()).toEqual([]);
      expect(a.subjects()).toEqual(['earlier']);
    }

    const template = agent('tracked', { backup: { enabled: false, mode: 'workspace', remote: null } });
    expect((await template.run('adopt', '--if-tracked')).status).toBe('adopted');
    expect(template.config().backup.enabled).toBeUndefined();
  });
});
