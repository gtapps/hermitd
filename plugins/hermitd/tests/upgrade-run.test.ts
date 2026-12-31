import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlan } from '../scripts/evolve-plan';
import { nextStep, pendingStepWork, recordStep, runScriptStep, resumeStep } from '../scripts/evolve-steps';
import { upgradeRun } from '../scripts/upgrade-run';
import { appendEvent, join, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger, recordLedgerRow } from '../scripts/lib/upgrade-ledger';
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

test('the next upgrade closes an old keep or revert question, changes no file and says so', withDir(async cwd => {
  for (const [name, reply] of [['open', null], ['answered', 'Revert changes'], ['crashed', null], ['resumed', 'Revert changes']] as const) {
    const at = path.join(cwd, name);
    fs.mkdirSync(path.join(at, '.hermit/state'), { recursive: true });
    const { dir, id: old, root, list } = fixture(at, '1. Tell the operator.\n\n');
    fs.writeFileSync(path.join(dir, 'HEARTBEAT.md'), 'as it was');
    expect(await upgradeRun(dir, old, 'full', root, list)).toMatchObject({ needs_model: true });
    const pending = () => pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);
    const [step] = pending();
    nextStep(dir, old, [step]);
    fs.writeFileSync(path.join(dir, 'HEARTBEAT.md'), 'changed');
    // What the earlier version wrote: the question, then the failed step.
    const options = ['Keep changes', 'Revert changes'];
    const instruction = 'Keep or revert the upgrade’s changes to .hermit/HEARTBEAT.md?';
    const { id: task_id } = mutateTask(dir, 'open', undefined, {
      title: instruction, done: 'Answered', requester: 'agent', 'waiting-on': 'admin', 'dedupe-key': `upgrade:${old}:${step.id}:scope`,
      decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options, resume: 'hermit-evolve/deferred-step.md#resume' }),
    }, '') as { id: string };
    appendEvent(dir, old, 'deferred', { source: 'hermitd@1.0.1', step_id: step.id, instruction, options, task_id, generation: 1, decision_kind: 'scope' });
    const row = { step_id: step.id, kind: step.kind, status: 'failed' as const, hash: step.hash, touched: [] };
    recordLedgerRow(dir, { ...row, attempt_id: old, at: new Date().toISOString() });
    if (name !== 'crashed') appendEvent(dir, old, 'step', { ...row, scope_task_id: null });
    appendEvent(dir, old, 'blocked', { reason: 'steps_failed' });
    if (reply) mutateTask(dir, 'answer', task_id, { local: true, reply }, '');

    const id = name === 'resumed' ? old : mint(dir, { source: 'evolve' }).attempt_id;
    // An answer that reaches the agent before the next upgrade closes the question too, and never says to revert.
    if (name === 'resumed') expect(resumeStep(dir, id, step.id)).toEqual({ id: step.id, task_id, status: 'done', note: expect.stringContaining('no file was changed') });
    expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({ state: 'finalized' });
    expect(fs.readFileSync(path.join(dir, 'HEARTBEAT.md'), 'utf8')).toBe('changed');
    expect(readTasks(dir).filter(task => task.status === 'open')).toEqual([]);
    const notes = readReceipt(dir, id).filter(event => event.event === 'note' && event.step_id === step.id);
    expect(notes).toMatchObject([{ maintainer_only: true, text: expect.stringContaining('no file was changed') }]);
    const copies = /Copies from before that upgrade: (\S+)\.$/.exec(String(notes[0].text))![1];
    expect(fs.readFileSync(path.join(at, copies, '.hermit/HEARTBEAT.md'), 'utf8')).toBe('as it was');
  }
}));

test('the next upgrade also closes an old question whose step has a later outcome', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd, '1. Tell the operator.\n\n');
  const { id: task_id } = mutateTask(dir, 'open', undefined, {
    title: 'Keep or revert the upgrade’s changes to .hermit/INSTRUCTIONS.md?', done: 'Answered', requester: 'agent', 'waiting-on': 'admin',
    'dedupe-key': `upgrade:${id}:hermitd@1.0.0#1:scope`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['Keep changes', 'Revert changes'], resume: 'hermit-evolve/deferred-step.md#resume' }),
  }, '') as { id: string };
  recordLedgerRow(dir, { step_id: 'hermitd@1.0.0#1', kind: 'prose', status: 'reverted', hash: 'h', touched: [], attempt_id: id, at: new Date().toISOString() });
  await upgradeRun(dir, id, 'full', root, list);
  await upgradeRun(dir, id, 'full', root, list);
  expect(readTasks(dir).find(task => task.id === task_id)).toMatchObject({ status: 'closed', closed_by: 'cancelled' });
  expect(readReceipt(dir, id).filter(event => event.event === 'note')).toMatchObject([{ maintainer_only: true, text: expect.stringContaining('INSTRUCTIONS.md') }]);
  expect(readLedger(dir).filter(row => row.step_id === 'hermitd@1.0.0#1').map(row => row.status)).toEqual(['reverted']);
}));

test('a blocked upgrade is finalized at once when it finishes, and a note to the operator is not checked', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd, '1. Tell the operator.\n\n2. **Operator action required:** Restart it.\n\n');
  const run = () => upgradeRun(dir, id, 'full', root, list);
  await run();
  const [step] = pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);
  appendEvent(dir, id, 'restart_requested', { boot_id: 'one' });
  nextStep(dir, id, [step]);
  recordStep(dir, id, step, 'failed');
  expect(await run()).toMatchObject({ state: 'blocked' });
  recordStep(dir, id, step, 'done');
  // What the agent records before it goes on with more prose work.
  appendEvent(dir, id, 'stage', { stage: 'evolve_started', state: 'migrating' });
  fs.writeFileSync(path.join(dir, 'HEARTBEAT.md'), 'lab file');
  expect(await run()).toMatchObject({ state: 'finalized' });
  expect(join(dir, id)).toMatchObject({ state: 'finalized', stage: 'finalized' });
  expect(readLedger(dir).find(row => row.kind === 'marker')).toMatchObject({ status: 'done', touched: [] });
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

/** An upgrade stopped on a failed script step, which appends to `runs` each time it runs and fails until `fixed` exists. */
async function failedUpgrade(cwd: string) {
  const { dir, id, root, list } = fixture(cwd);
  const runs = path.join(cwd, 'runs');
  const fixed = path.join(cwd, 'fixed');
  fs.writeFileSync(path.join(root, 'scripts/state-tmp-sweep.ts'), `import fs from 'node:fs';
    if (!process.argv.includes('--check')) fs.appendFileSync(${JSON.stringify(runs)}, 'x');
    if (!fs.existsSync(${JSON.stringify(fixed)})) { console.log('{"error":"boom"}'); process.exit(1); }
    console.log('OK');`);
  const upgrade = (attempt = id) => upgradeRun(dir, attempt, 'full', root, list);
  const later = () => mint(dir, { source: 'evolve' }).attempt_id;
  const open = () => readTasks(dir).filter(task => task.status === 'open');
  expect(await upgrade()).toMatchObject({ state: 'blocked' });
  expect(open()).toHaveLength(1);
  return {
    dir, id, root, list, upgrade, later, open, step: 'hermitd@1.0.1#1',
    runs: () => fs.readFileSync(runs, 'utf8').length,
    repair: () => fs.writeFileSync(fixed, ''),
    decide: (token: string) => mutateTask(dir, 'decide', open()[0].id, { token }, ''),
  };
}

test('a retry or skip question closed without an answer is asked again, once', withDir(async cwd => {
  for (const [index, [end, same, answer]] of ([
    ['cancel', true, 'Retry'], ['cancel', false, 'Skip'], ['close', true, 'Skip'], ['close', false, 'Retry'],
  ] as const).entries()) {
    const at = path.join(cwd, String(index));
    fs.mkdirSync(path.join(at, '.hermit/state'), { recursive: true });
    const agent = await failedUpgrade(at);
    const [first] = agent.open();
    agent.decide(end);
    expect(agent.open()).toEqual([]);
    let attempt = agent.id;
    for (let i = 0; i < 3; i++) {
      if (!same) attempt = agent.later();
      expect(await agent.upgrade(attempt)).toMatchObject({ state: 'blocked' });
      expect(agent.open()).toMatchObject([{ title: first.title, waiting_on: 'admin' }]);
    }
    expect(agent.open()[0].id).not.toBe(first.id);
    expect(agent.runs()).toBe(1);

    agent.decide(answer === 'Retry' ? '1' : '2');
    if (answer === 'Retry') {
      agent.repair();
      expect(resumeStep(agent.dir, attempt, agent.step)).toMatchObject({ answer: 'Retry' });
      const [step] = pendingStepWork(agent.dir, buildPlan({ hermitDir: agent.dir, pluginRoot: agent.root, pluginListJsonPath: agent.list }), agent.root);
      expect(await runScriptStep(agent.dir, attempt, step, agent.root)).toEqual({ status: 'done' });
    } else expect(resumeStep(agent.dir, attempt, agent.step)).toMatchObject({ status: 'skipped' });
    expect(await agent.upgrade(attempt)).toMatchObject({ state: 'finalized' });
    expect(agent.open()).toEqual([]);
    expect(agent.runs()).toBe(answer === 'Retry' ? 2 : 1);
  }
}), 30_000);

test('an answered question that is still open is not asked again', withDir(async cwd => {
  const agent = await failedUpgrade(cwd);
  const [task] = agent.open();
  agent.decide('1');
  for (const attempt of [agent.id, agent.later()]) expect(await agent.upgrade(attempt)).toMatchObject({ state: 'blocked' });
  expect(readTasks(agent.dir)).toMatchObject([{ id: task.id, status: 'open', waiting_on: null }]);
  expect(resumeStep(agent.dir, agent.later(), agent.step)).toMatchObject({ task_id: task.id, answer: 'Retry' });
}));

test('a cancelled question keeps one successor and never reruns its step over many upgrades', withDir(async cwd => {
  const agent = await failedUpgrade(cwd);
  agent.decide('cancel');
  let asked: string | undefined;
  // Past the 20 attempts that are kept.
  for (let i = 0; i < 23; i++) {
    expect(await agent.upgrade(agent.later())).toMatchObject({ state: 'blocked' });
    expect(agent.open()).toHaveLength(1);
    expect(agent.open()[0].id).toBe(asked ??= agent.open()[0].id);
  }
  expect(agent.runs()).toBe(1);
  agent.decide('2');
  const last = agent.later();
  expect(resumeStep(agent.dir, last, agent.step)).toMatchObject({ status: 'skipped' });
  expect(await agent.upgrade(last)).toMatchObject({ state: 'finalized' });
  expect(agent.open()).toEqual([]);
}), 60_000);

test('every question about a failed step closes with it, also after a cancel, a failed retry and many upgrades', withDir(async cwd => {
  const agent = await failedUpgrade(cwd);
  agent.decide('cancel');
  await agent.upgrade(agent.later());
  const [retried] = agent.open();
  agent.decide('1');
  const attempt = agent.later();
  expect(resumeStep(agent.dir, attempt, agent.step)).toMatchObject({ task_id: retried.id, answer: 'Retry' });
  const [step] = pendingStepWork(agent.dir, buildPlan({ hermitDir: agent.dir, pluginRoot: agent.root, pluginListJsonPath: agent.list }), agent.root);
  expect(await runScriptStep(agent.dir, attempt, step, agent.root)).toMatchObject({ status: 'failed' });
  await agent.upgrade(attempt);
  const waiting = agent.open().filter(task => task.waiting_on);
  expect(waiting).toHaveLength(1);
  let last = attempt;
  for (let i = 0; i < 22; i++) last = agent.later();
  mutateTask(agent.dir, 'decide', waiting[0].id, { token: '2' }, '');
  expect(resumeStep(agent.dir, last, agent.step)).toMatchObject({ status: 'skipped' });
  expect(await agent.upgrade(last)).toMatchObject({ state: 'finalized' });
  expect(agent.open()).toEqual([]);
}), 30_000);

test('a step an earlier version asked about never runs by itself, whatever the answer', withDir(async cwd => {
  const run = 'settings-edit .hermit/config.json migrate drop-default-env';
  for (const reply of ['Apply it', 'Skip it', null]) {
    const at = path.join(cwd, reply ?? 'unanswered');
    fs.mkdirSync(path.join(at, '.hermit/state'), { recursive: true });
    const { dir, id: old, root, list } = fixture(at, `1. [script] Remove the old defaults.\n   run: ${run}\n   verify: ${run}\n\n`);
    fs.writeFileSync(path.join(root, 'scripts/settings-edit.ts'), "await Bun.write('ran', 'x'); console.log('OK');");
    const pending = () => pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);
    // What the earlier version wrote: the step taken as prose, and its question.
    const [step] = pending();
    const options = ['Apply it', 'Skip it'];
    nextStep(dir, old, [{ ...step, kind: 'prose' }]);
    recordStep(dir, old, { ...step, kind: 'prose' }, 'deferred', { deferred: { options } });
    const { id: task_id } = mutateTask(dir, 'open', undefined, {
      requester: 'agent', title: 'Remove the old defaults?', done: 'Answered', 'waiting-on': 'admin', 'dedupe-key': `upgrade:${old}:${step.id}`,
      decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options, resume: 'hermit-evolve/deferred-step.md#resume' }),
    }, '') as { id: string };
    appendEvent(dir, old, 'deferred', { step_id: step.id, task_id, generation: 1 });
    expect(await upgradeRun(dir, old, 'full', root, list)).toMatchObject({ needs_model: false, state: 'finalized' });
    if (reply) mutateTask(dir, 'answer', task_id, { local: true, reply }, '');

    for (const version of ['1.0.1', '1.0.2']) {
      fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), JSON.stringify({ version }));
      const { attempt_id } = mint(dir, { source: 'evolve' });
      expect(await upgradeRun(dir, attempt_id, 'full', root, list)).toMatchObject({ needs_model: false, state: 'finalized' });
    }
    expect(fs.existsSync(path.join(at, 'ran'))).toBe(false);
    expect(readTasks(dir).find(task => task.id === task_id)?.status).toBe('open');
    if (!reply) continue;
    // Only the resumed answer settles it.
    expect(resumeStep(dir, old, step.id)).toMatchObject({ answer: reply });
    recordStep(dir, old, pending().find(({ id }) => id === step.id)!, 'skipped');
    expect(readTasks(dir).find(task => task.id === task_id)?.status).not.toBe('open');
    expect(pending()).toEqual([]);
  }
}));
