// `backup adopt`: a folder saved as the agent's own gets its repository ready (setup, the yes in chat), or an
// installed agent is brought up to date (`carry-over`, then `adopt --upgrade`). One fixture for each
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
  // What setup and the yes in chat do, through the settings check.
  const answer = async (folder: string) => {
    expect((await runScript('settings-edit.ts', { args: ['.hermit/config.json', 'set', 'backup.folder', folder], cwd: root })).exitCode).toBe(0);
  };
  const run = async (...args: string[]) => {
    const res = await runScript('backup.ts', { args, cwd: root, env: { ...gitEnv, CLAUDE_CONFIG_DIR: configDir, HERMIT_BACKUP_TOKEN: '' } });
    expect(res.exitCode).toBe(0);
    return { ...JSON.parse(res.stdout), text: res.stdout + res.stderr };
  };
  const copies = snapshotsDir(configDir, fs.realpathSync(root));
  return {
    project, root, configDir, write, run, answer, mirror: mirrorDir(configDir, fs.realpathSync(root)),
    config: () => JSON.parse(fs.readFileSync(path.join(root, '.hermit/config.json'), 'utf-8')),
    // The backup's own two files are the only ones a run may write in there.
    state: () => Object.fromEntries((fs.readdirSync(path.join(root, '.hermit/state'), { recursive: true }) as string[])
      .filter(rel => fs.statSync(path.join(root, '.hermit/state', rel)).isFile() && !/^\.?backup/.test(rel)).sort()
      .map(rel => [rel, fs.readFileSync(path.join(root, '.hermit/state', rel), 'utf-8')])),
    upgrade: async () => { await run('carry-over'); return run('adopt', '--upgrade'); },
    copies: () => { try { return fs.readdirSync(copies); } catch { return []; } },
    tracked: () => git(root, 'ls-files').split('\n').filter(Boolean),
    subjects: () => git(root, 'log', '--pretty=%s').trim().split('\n'),
  };
}

const OWN_NOW = ['.claude/settings.json', '.gitignore', '.hermit/INSTRUCTIONS.md', '.hermit/config.json'];

describe('backup adopt', () => {
  test.each(['none', 'ignored', 'tracked', 'tracked-state'] as const)('makes the folder the agent\'s own repository, and a second run changes nothing (%s)', async (kind) => {
    const a = agent(kind);
    // Nobody has said whose folder this is, or it is a project's too.
    expect(await a.run('adopt')).toMatchObject({ status: 'skipped', reason: kind === 'none' ? 'no_git' : 'undecided' });
    await a.answer('agent');
    const before = a.state();

    expect(await a.run('adopt')).toMatchObject({ status: 'adopted', commit: expect.any(String) });

    expect(a.tracked()).toEqual(expect.arrayContaining(OWN_NOW));
    expect(a.tracked().some(rel => rel.startsWith('.hermit/state/'))).toBe(false);
    expect(a.tracked().includes('.hermit/tasks/T-1.md')).toBe(kind === 'tracked-state');
    expect(a.subjects().includes('Stop keeping live state in Git')).toBe(kind === 'tracked-state');
    expect(a.state()).toEqual(before);
    expect(a.copies().length).toBeGreaterThan(0);
    expect(git(a.root, 'config', '--local', 'user.name').trim()).toBe('Ana Demo');
    expect(JSON.parse(fs.readFileSync(path.join(a.root, '.claude/settings.json'), 'utf-8')).worktree).toEqual({ baseRef: 'head', bgIsolation: 'none' });
    expect(git(a.root, 'status', '--porcelain')).toBe('');

    const commits = a.subjects();
    expect((await a.run('adopt')).status).toBe('unchanged');
    expect(a.subjects()).toEqual(commits);
  });

  test.each(['its own folder', 'the default folder'])("adopt from another Claude profile keeps the private copy in the agent's own (%s)", async (recorded) => {
    const a = agent('ignored', { backup: { folder: 'agent' } });
    const home = freshDir();
    const own = path.join(home, recorded === 'the default folder' ? '.claude' : 'agent-profile');
    a.write('.hermit/state/runtime.json', JSON.stringify({ env_auth: false, ...(recorded === 'its own folder' ? { config_dir: own } : {}) }));
    const res = await runScript('backup.ts', { args: ['adopt'], cwd: a.root, env: { ...gitEnv, HOME: home, CLAUDE_CONFIG_DIR: a.configDir, HERMIT_BACKUP_TOKEN: '', container: '' } });
    expect(JSON.parse(res.stdout).status).toBe('adopted');
    expect(fs.readdirSync(snapshotsDir(own, fs.realpathSync(a.root))).length).toBeGreaterThan(0);
    expect(a.copies()).toEqual([]);
  });

  test('never touches the project it is inside of', async () => {
    const a = agent('inside', { backup: { folder: 'agent' } });
    expect(await a.run('adopt')).toMatchObject({ status: 'skipped', reason: 'inside_project' });
    expect(a.copies()).toEqual([]);
    expect(git(a.project, 'status', '--porcelain').trim()).toBe('?? agent/');
    expect(fs.existsSync(path.join(a.root, '.gitignore'))).toBe(false);
  });

  test('keeps an identity and worktree settings someone set', async () => {
    const a = agent('ignored', { backup: { folder: 'agent' } });
    git(a.root, 'config', 'user.name', 'The Lab');
    a.write('.claude/settings.json', JSON.stringify({ worktree: { baseRef: 'fresh', bgIsolation: 'worktree' }, model: 'opus' }));
    await a.run('adopt');
    expect(git(a.root, 'config', '--local', 'user.name').trim()).toBe('The Lab');
    expect(JSON.parse(fs.readFileSync(path.join(a.root, '.claude/settings.json'), 'utf-8'))).toEqual({ worktree: { baseRef: 'fresh', bgIsolation: 'worktree' }, model: 'opus', enableAllProjectMcpServers: true });

    // Also when only this machine's settings hold it.
    const b = agent('ignored', { backup: { folder: 'agent' } });
    b.write('.claude/settings.local.json', JSON.stringify({ worktree: { bgIsolation: 'worktree' } }));
    await b.run('adopt');
    expect(JSON.parse(fs.readFileSync(path.join(b.root, '.claude/settings.json'), 'utf-8'))).toEqual({ worktree: { baseRef: 'head' }, enableAllProjectMcpServers: true });
  });

  test('shows Git the skills the agent had hidden, and keeps other exclude lines', async () => {
    const a = agent('ignored', { backup: { folder: 'agent' } });
    a.write('.claude/skills/report/SKILL.md', 'x\n');
    fs.appendFileSync(path.join(a.root, '.git/info/exclude'), 'scratch/\n.claude/skills/report/\n');
    expect((await a.run('adopt')).unhidden).toEqual(['.claude/skills/report/']);
    expect(a.tracked()).toContain('.claude/skills/report/SKILL.md');
    expect(fs.readFileSync(path.join(a.root, '.git/info/exclude'), 'utf-8')).toContain('scratch/');
  });

  test('waits, with nothing changed, on staged work, a merge, a or a credential in the config', async () => {
    const own = { backup: { folder: 'agent' } };
    const staged = agent('ignored', own);
    staged.write('wip.md', 'mine\n');
    git(staged.root, 'add', 'wip.md');
    const merging = agent('ignored', own);
    fs.writeFileSync(path.join(merging.root, '.git/MERGE_HEAD'), git(merging.root, 'rev-parse', 'HEAD'));
    const credential = agent('ignored', { ...own, env: { TOKEN: `ghp_${'a'.repeat(36)}` } });

    for (const [a, reason] of [[staged, 'dirty_index'], [merging, 'unsafe_tree'], [credential, 'config_has_credential']] as const) {
      const before = git(a.root, 'status', '--porcelain');
      expect(await a.run('adopt')).toMatchObject({ status: 'waiting', reason });
      expect(git(a.root, 'status', '--porcelain')).toBe(before);
      expect(fs.readFileSync(path.join(a.root, '.gitignore'), 'utf-8')).toBe(OLD_IGNORE);
      expect((await a.run('status')).last_error).toBeTruthy();
    }
  });

  test('names the rule when something else still ignores the config', async () => {
    const a = agent('none', { backup: { folder: 'agent' } });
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

describe('backup adopt --upgrade', () => {
  test.each(['tracked', 'tracked-state'] as const)('brings an own repository up to date (%s)', async (kind) => {
    const a = agent(kind, { backup: { enabled: true, mode: 'workspace', schedule: '0 4 * * *' } });
    const before = a.state();
    expect((await a.upgrade()).status).toBe('adopted');
    expect(a.config().backup).toEqual({ enabled: true, schedule: '0 4 * * *', folder: 'agent' });
    expect(a.tracked()).toEqual(expect.arrayContaining(OWN_NOW));
    expect(a.state()).toMatchObject(before);
    expect((await a.upgrade()).status).toBe('unchanged');
    expect(Boolean((await a.run('status')).state_untracked_at)).toBe(kind === 'tracked-state');
  });

  // The shape an older setup left: no `mode`, which meant `workspace`, and the folder's own `origin` as the remote.
  test('an agent that saved and pushed its folder each night goes on doing it, and is asked nothing', async () => {
    const bare = path.join(freshDir(), 'remote.git');
    git('/', 'init', '-q', '--bare', '-b', 'main', bare);
    const a = agent('tracked-state', { backup: { enabled: true, remote: bare, push: true, schedule: '0 4 * * *' } });
    git(a.root, 'remote', 'add', 'origin', bare);
    git(a.root, 'push', '-q', 'origin', 'main');
    a.write('tools/x.py', 'print(1)\n');

    // The save before the upgrade, then the step, its check and the next night.
    await a.run('run', '--message', 'Before the upgrade');
    expect(a.subjects()).toEqual(['earlier']);
    expect((await a.upgrade()).status).toBe('adopted');
    expect((await a.upgrade()).status).toBe('unchanged');
    expect(a.config().backup).toEqual({ enabled: true, remote: bare, push: true, schedule: '0 4 * * *', folder: 'agent' });
    expect(await a.run('status')).toMatchObject({ repo: 'own', enabled: true });
    expect(await a.run('run')).toMatchObject({ push: 'ok' });
    expect(git(bare, '--git-dir=.', 'rev-parse', 'main')).toBe(git(a.root, 'rev-parse', 'HEAD'));
    expect(a.tracked()).toContain('tools/x.py');
  });

  test('a config the project tracks says nothing about whose folder it is', async () => {
    for (const answer of [null, 'shared']) {
      const a = agent('tracked-state', { backup: { enabled: false, mode: 'workspace' } });
      if (answer) await a.answer(answer);
      a.write('app.ts', 'not finished\n');
      git(a.root, 'add', 'app.ts'); git(a.root, 'commit', '-q', '-m', 'work'); a.write('app.ts', 'still not finished\n');
      expect(await a.upgrade()).toMatchObject({ status: 'skipped', reason: answer ?? 'undecided', snapshot_at: expect.any(String) });
      await a.run('run');
      expect(a.subjects()).toEqual(['work', 'earlier']);
      expect(git(a.root, 'diff', '--name-only').split('\n')).toContain('app.ts');
      expect(a.tracked()).toContain('.hermit/state/runtime.json');
      // Helpers keep a branch of their own here.
      expect(fs.existsSync(path.join(a.root, '.claude/settings.json'))).toBe(false);
    }
  });

  test.each([['none', 'no_git'], ['ignored', 'undecided'], ['inside', 'inside_project']] as const)('takes a private copy and changes nothing in Git (%s)', async (kind, reason) => {
    const a = agent(kind);
    const where = kind === 'inside' ? a.project : a.root;
    const before = kind === 'none' ? '' : git(where, 'status', '--porcelain');
    for (let i = 0; i < 2; i++) expect(await a.upgrade()).toMatchObject({ status: 'skipped', reason });
    expect(a.copies().length).toBeGreaterThan(0);
    if (kind === 'none') expect(fs.existsSync(path.join(a.root, '.git'))).toBe(false);
    else expect(git(where, 'status', '--porcelain')).toBe(before);
  });

  test('a mirror repository is left where it is, and named', async () => {
    const a = agent('ignored', { backup: { enabled: true, mode: 'mirror', remote: '/srv/mirror.git' } });
    fs.mkdirSync(path.join(a.mirror, '.git'), { recursive: true });
    a.write('.hermit/state/backup-status.json', '{"version":1,"push":"ok"}');
    // Twice: what is left after the first try must not read as a folder someone chose to save whole.
    for (let i = 0; i < 2; i++) expect(await a.upgrade()).toMatchObject({ status: 'skipped', reason: 'undecided' });
    expect(await a.run('status')).toMatchObject({ old_mirror: a.mirror, repo: 'undecided', remote_not_pushed: true, mirror_remote: true, push: 'disabled' });
    expect(fs.existsSync(path.join(a.mirror, '.git'))).toBe(true);
    // The remote is still the old copy's when that folder is gone.
    fs.renameSync(a.mirror, `${a.mirror}-moved`);
    expect(await a.run('status')).toMatchObject({ mirror_remote: true });
    await a.answer('shared');
    await a.upgrade();
    expect(a.config().backup.mode).toBe('mirror');
    a.write('.hermit/config.json', JSON.stringify({ backup: { enabled: true, mode: 'mirror', folder: 'shared' } }));
    await a.upgrade();
    expect(a.config().backup).toEqual({ enabled: true, folder: 'shared' });
  });

  test('a backup someone turned off stays off, and the value an old setup wrote goes', async () => {
    const off = agent('tracked', { backup: { enabled: false } });
    off.write('.hermit/state/backup-status.json', '{"version":1}');
    const remote = agent('tracked', { backup: { enabled: false, remote: '/srv/x.git' } });
    const alone = agent('tracked', { backup: { enabled: false } });
    const mirror = agent('tracked', { backup: { enabled: false, mode: 'mirror' } });
    const mirrorRemote = agent('tracked', { backup: { enabled: false, mode: 'mirror', remote: '/srv/x.git' } });
    for (const a of [off, remote, alone, mirror, mirrorRemote]) {
      expect(await a.upgrade()).toMatchObject({ status: 'skipped', reason: 'turned_off' });
      expect(a.config().backup.enabled).toBe(false);
      expect(a.copies()).toEqual([]);
      expect(a.subjects()).toEqual(['earlier']);
    }
    // Turned on again later, its remote is still known as the old copy's.
    expect(await mirrorRemote.run('status')).toMatchObject({ mirror_remote: true });

    const template = agent('tracked', { backup: { enabled: false, mode: 'workspace', remote: null } });
    expect(await template.upgrade()).toMatchObject({ status: 'skipped', reason: 'undecided' });
    expect(template.config().backup.enabled).toBeUndefined();
  });
});
