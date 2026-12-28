import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlan } from '../scripts/evolve-plan';
import { nextStep, pendingStepWork, recordStep, runScriptStep } from '../scripts/evolve-steps';
import { upgradeRun } from '../scripts/upgrade-run';
import { mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger } from '../scripts/lib/upgrade-ledger';
import { lockPath } from '../scripts/lib/backup';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';
import { mutateTask, readTasks } from '../scripts/lib/tasks';
import { hermit, withDir } from './helpers/workdir';

function fixture(cwd: string, prose = '') {
  const dir = hermit(cwd);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.0.0"}}');
  const root = path.join(cwd, 'plugin');
  for (const folder of ['.claude-plugin', 'state-templates/bin', 'scripts']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), '{"version":"1.0.1"}');
  fs.writeFileSync(path.join(root, 'state-templates/config.json.template'), '{}');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'),
    '## [1.0.1]\n\n### Upgrade Instructions\n\n' + prose +
    '- [script] Check stale temporary files.\n  run: state-tmp-sweep .hermit\n  verify: state-tmp-sweep .hermit --check\n');
  fs.writeFileSync(path.join(root, 'scripts/state-tmp-sweep.ts'), "console.log('OK');");
  const list = path.join(cwd, 'plugins.json');
  fs.writeFileSync(list, '[]');
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  return { dir, id, root, list };
}

test('offline runs deterministic scripts and finalizes once', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  const first = await upgradeRun(dir, id, 'offline', root, list);
  expect(first).toMatchObject({ state: 'finalized', needs_model: false, steps_pending: 0 });
  expect(fs.existsSync(path.join(cwd, 'Dockerfile.hermit'))).toBe(false);
  expect(fs.existsSync(path.join(cwd, 'docker-compose.hermit.yml'))).toBe(false);
  expect(readLedger(dir)).toMatchObject([{ status: 'done' }]);
  const receipt = readReceipt(dir, id);
  expect(await upgradeRun(dir, id, 'full', root, list)).toEqual(first);
  expect(readReceipt(dir, id)).toEqual(receipt);
}));

test('an own repository gets a commit on each side of the upgrade, and a refused one never blocks it', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  const git = (...args: string[]) => {
    const res = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd });
    expect(res.exitCode).toBe(0);
    return res.stdout.toString().trim();
  };
  git('init', '-q', '-b', 'main');
  git('add', '.hermit/config.json');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.0.0"},"backup":{"folder":"agent"}}');
  fs.writeFileSync(path.join(dir, 'INSTRUCTIONS.md'), 'be kind\n');
  // A long list of refused files is still a good save.
  fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(dir, 'raw', `${'long-name-'.repeat(5)}${i}.pem`), 'k');
  expect(await upgradeRun(dir, id, 'offline', root, list)).toMatchObject({ state: 'finalized' });
  expect(git('log', '--pretty=%s').split('\n')).toEqual(['Upgrade from 1.0.0 to 1.0.1', 'Before the upgrade from 1.0.0 to 1.0.1', 'first']);
  expect(git('show', '--name-only', '--pretty=format:', 'HEAD')).toContain('.hermit/config.json');
  expect(readReceipt(dir, id).some(event => event.source === 'backup')).toBe(false);

  fs.writeFileSync(path.join(cwd, 'wip.md'), 'mine\n');
  git('add', 'wip.md');
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), '{"version":"1.0.2"}');
  const { attempt_id: next } = mint(dir, { source: 'evolve' });
  expect(await upgradeRun(dir, next, 'offline', root, list)).toMatchObject({ state: 'finalized' });
  expect(readReceipt(dir, next).filter(event => event.source === 'backup')).toMatchObject([{ event: 'note', text: expect.stringContaining('staged changes') }]);
}));

test('an upgrade run twice asks once whose folder it is, and never when a backup already saved it', withDir(async cwd => {
  const ask = '1. [script] Carry over.\n   run: backup carry-over\n   verify: backup carry-over\n\n2. Ask whose folder this is.\n\n';
  for (const [name, backup] of [['asked', undefined], ['kept', { enabled: true }]] as const) {
    fs.mkdirSync(path.join(cwd, name, '.hermit/state'), { recursive: true });
    const { dir, id, root, list } = fixture(path.join(cwd, name), ask);
    fs.writeFileSync(path.join(root, 'scripts/backup.ts'), `process.argv.splice(1, 1, ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/backup.ts'))}); await import(process.argv[1]).then(m => m.main());`);
    Bun.spawnSync(['git', 'init', '-q', path.dirname(dir)]);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '1.0.0' }, ...(backup && { backup }) }));
    expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({ needs_model: true });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).backup?.folder).toBe(backup && 'agent');
    if (backup) continue;
    const plan = buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list });
    const [step] = pendingStepWork(dir, plan, root);
    nextStep(dir, id, [step]);
    recordStep(dir, id, step, 'deferred', { deferred: { options: ['Yes', 'No'] } });
    for (const attempt of [id, mint(dir, { source: 'evolve' }).attempt_id]) {
      expect(await upgradeRun(dir, attempt, 'full', root, list)).toMatchObject({ needs_model: false, state: 'finalized' });
    }
    expect(readReceipt(dir, id).filter(event => event.event === 'deferred')).toHaveLength(1);
  }
}));

test('an upgrade step that meets a running backup asks to retry, and the retry sets the folder up', withDir(async cwd => {
  const step = '1. [script] Prepare the folder.\n   run: backup adopt --upgrade\n   verify: backup adopt --upgrade\n\n';
  const { dir, id, root, list } = fixture(cwd, step);
  fs.writeFileSync(path.join(root, 'scripts/backup.ts'), `process.argv.splice(1, 1, ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/backup.ts'))}); await import(process.argv[1]).then(m => m.main());`);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.0.0"},"backup":{"folder":"agent"}}');
  Bun.spawnSync(['git', 'init', '-q', cwd]);
  const settings = path.join(cwd, '.claude/settings.json');
  const lock = lockPath(dir);
  expect(acquireLock(lock, 60_000)).toBe(true);
  await upgradeRun(dir, id, 'full', root, list);
  const [task] = readTasks(dir);
  expect(task).toMatchObject({ status: 'open', waiting_on: 'admin' });
  expect(fs.existsSync(settings)).toBe(false);
  releaseLock(lock);
  mutateTask(dir, 'answer', task.id, { local: true, reply: 'Retry' }, '');
  const [pending] = pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);
  expect(await runScriptStep(dir, id, pending, root)).toEqual({ status: 'done' });
  expect(JSON.parse(fs.readFileSync(settings, 'utf8')).worktree.bgIsolation).toBe('none');
}));

test('full stops at the first prose instruction', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd, '- Review the customized prompt.\n');
  expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({
    state: 'migrating', needs_model: true, steps_pending: 2, finalized: null,
  });
  expect(readLedger(dir)).toEqual([]);
}));

test('pre-build leaves script execution and finalize for the next context', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  expect(await upgradeRun(dir, id, 'pre-build', root, list)).toMatchObject({ steps_pending: 1, finalized: null });
  expect(readLedger(dir)).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))._hermit_versions.hermitd).toBe('1.0.0');
}));

test('the old container Bun does not end an upgrade before the image is built', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  const meta = path.join(root, '.claude-plugin/hermit-meta.json');
  fs.writeFileSync(meta, '{"required_bun_version":">=99.0.0"}');
  await upgradeRun(dir, id, 'pre-build', root, list);
  expect(readReceipt(dir, id).some(row => row.event === 'blocked')).toBe(false);
  expect(readLedger(dir)).toEqual([]);
  expect(await upgradeRun(dir, id, 'offline', root, list)).toMatchObject({ state: 'blocked' });
  expect(readReceipt(dir, id).at(-1)).toMatchObject({ event: 'blocked', reason: 'bun_below_floor' });
}));

const stale = '# Generated by hermitd 1.4.51\nARG BUN_VERSION=1.4.5\n';

test.each(['offline', 'full'] as const)('%s refreshes both Docker snapshots once before prose', context => withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd, '- Review the customized prompt.\n');
  fs.writeFileSync(hermit(cwd, 'config.json'), '{"channels":{},"_hermit_versions":{"hermitd":"1.0.0"}}');
  const files = ['Dockerfile.hermit', 'docker-compose.hermit.yml'].map(name => path.join(cwd, name));
  for (const file of files) fs.writeFileSync(file, stale);
  await upgradeRun(dir, id, 'pre-build', root, list);
  for (const file of files) expect(fs.readFileSync(file, 'utf8')).toBe(stale);
  await upgradeRun(dir, id, context, root, list);
  const [dockerfile, compose] = files.map(file => fs.readFileSync(file, 'utf8'));
  for (const text of [dockerfile, compose]) {
    expect(text).toStartWith('# Generated by hermitd ');
    expect(text).toContain('Project copies are snapshots');
  }
  const template = fs.readFileSync(path.join(import.meta.dir, '../state-templates/docker/Dockerfile.hermit.template'), 'utf8');
  expect(dockerfile).toContain(template.match(/^ARG BUN_VERSION=.+$/m)![0]);
  expect(compose).toContain('services:');
  expect(fs.existsSync(path.join(cwd, 'docker-entrypoint.hermit.sh'))).toBe(false);
  await upgradeRun(dir, id, 'full', root, list);
  expect(readReceipt(dir, id).filter(event => event.event === 'render')).toMatchObject([{ status: 'written' }]);
})());

test.each([
  ['FROM scratch', stale, 'not_converted'],
  [stale, 'services: {}', 'not_converted'],
  [stale, '# Generated by hermitd 999.0.0', 'newer_renderer'],
])('upgrade preserves a protected Docker pair (%s, %s)', (dockerfile, compose, reason) => withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  fs.writeFileSync(path.join(cwd, 'Dockerfile.hermit'), dockerfile);
  fs.writeFileSync(path.join(cwd, 'docker-compose.hermit.yml'), compose);
  await upgradeRun(dir, id, 'offline', root, list);
  expect(fs.readFileSync(path.join(cwd, 'Dockerfile.hermit'), 'utf8')).toBe(dockerfile);
  expect(fs.readFileSync(path.join(cwd, 'docker-compose.hermit.yml'), 'utf8')).toBe(compose);
  expect(readReceipt(dir, id)).toContainEqual(expect.objectContaining({ event: 'note', host_command: true }));
  expect(readReceipt(dir, id)).toContainEqual(expect.objectContaining({ event: 'render', status: 'skipped', reason }));
})());

test('failed Docker refresh is recorded and retried on resume', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  for (const file of ['Dockerfile.hermit', 'docker-compose.hermit.yml']) fs.writeFileSync(path.join(cwd, file), stale);
  const config = path.join(dir, 'config.json');
  const current = JSON.parse(fs.readFileSync(config, 'utf8'));
  fs.writeFileSync(config, JSON.stringify({ ...current, channels: {}, browser: { chrome: 'invalid' } }));
  await expect(upgradeRun(dir, id, 'offline', root, list)).rejects.toThrow('invalid_config');
  expect(readReceipt(dir, id).at(-1)).toMatchObject({ event: 'render', status: 'failed', reason: 'invalid_config' });
  fs.writeFileSync(config, JSON.stringify({ ...current, channels: {} }));
  await upgradeRun(dir, id, 'full', root, list);
  expect(readReceipt(dir, id).filter(event => event.event === 'render').map(event => event.status)).toEqual(['failed', 'written']);
}));

test.each([
  ['staged files', 'dirty_index', ['files are not all saved', 'staged', 'Commit or unstage']],
  ['a credential in the settings', 'config_has_credential', ['settings are not saved in Git', 'looks like a credential', 'Move it to `.env`']],
  ['a commit that a hook rejects', 'commit_failed', ['files are not all saved', 'backup status']],
  ['a failed private copy', 'private_copy_failed', ['files are not all saved', 'private copy could not be made']],
  ['a failed private copy in a project', 'private_copy_failed', ['files are not all saved', 'private copy could not be made']],
] as const)('the upgrade report says what is not saved yet and what to do: %s', (kind, reason, says) => withDir(async cwd => {
  const step = '1. [script] Prepare the folder.\n   run: backup adopt --upgrade\n   verify: backup adopt --upgrade\n\n';
  const { dir, id, root, list } = fixture(cwd, step);
  // A file where the Claude config folder should be: no copy can be made in it. Set in the script only, because tests here share one environment.
  const noFolder = path.join(cwd, 'not-a-folder');
  if (reason === 'private_copy_failed') fs.writeFileSync(noFolder, '');
  const env = reason === 'private_copy_failed' ? `process.env.CLAUDE_CONFIG_DIR = ${JSON.stringify(noFolder)}; ` : '';
  fs.writeFileSync(path.join(root, 'scripts/backup.ts'), `${env}process.argv.splice(1, 1, ${JSON.stringify(path.resolve(import.meta.dir, '../scripts/backup.ts'))}); await import(process.argv[1]).then(m => m.main());`);
  const secret = `ghp_${'a'.repeat(36)}`;
  const shared = kind.endsWith('project');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    _hermit_versions: { hermitd: '1.0.0' }, backup: { folder: shared ? 'shared' : 'agent' },
    ...(reason === 'config_has_credential' && { env: { TOKEN: secret } }),
  }));
  Bun.spawnSync(['git', 'init', '-q', '-b', 'main', cwd]);
  if (reason === 'commit_failed') fs.writeFileSync(path.join(cwd, '.git/hooks/pre-commit'), `#!/bin/sh\necho ${secret} >&2\nexit 1\n`, { mode: 0o755 });
  if (reason === 'dirty_index') {
    fs.writeFileSync(path.join(cwd, 'wip.md'), 'mine\n');
    Bun.spawnSync(['git', 'add', 'wip.md'], { cwd });
  }
  expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({ state: 'finalized' });
  expect(readLedger(dir)[0]).toMatchObject({ status: 'done', verify: expect.stringContaining(`"reason":"${reason}"`) });

  const report = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, '../scripts/upgrade-attempt.ts'), 'summary', id, '--pending-notes', '0'], { cwd }).stdout.toString();
  const notes = readReceipt(dir, id).filter(event => event.event === 'note' && event.step_id);
  expect(notes).toHaveLength(1);
  for (const part of [...says, shared ? 'nightly backup tries again' : 'backup adopt']) expect(notes[0].text).toContain(part);
  if (shared) expect(notes[0].text).not.toContain('backup adopt');
  expect(report).toContain(says[0]);
  expect(notes[0].text).not.toContain(secret);
  if (reason === 'config_has_credential') expect(report + JSON.stringify(readLedger(dir))).not.toContain(secret);
})());
