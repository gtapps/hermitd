import { expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildPlan } from '../scripts/evolve-plan';
import { nextStep, pendingStepWork, recordStep, resumeStep } from '../scripts/evolve-steps';
import { upgradeRun } from '../scripts/upgrade-run';
import { appendEvent, attemptDir, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { listTasks, mutateTask, readTasks } from '../scripts/lib/tasks';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const SCRIPT = '- [script] Move the setting.\n  run: state-tmp-sweep .hermit\n  verify: state-tmp-sweep .hermit --check\n';
const ASK = '- Ask which one to keep.\n';
const OLD = { hermitd: '1.0.0', 'hermitd-example': '2.0.0' };

/** Core 1.0.0 to 1.0.1 and a sibling 2.0.0 to 2.0.1. The core script moves `config.old` to `config.moved` and logs each run. */
function fixture(cwd: string, core = SCRIPT, sibling = ASK) {
  const dir = hermit(cwd);
  const config = path.join(dir, 'config.json');
  const root = path.join(cwd, 'core');
  const example = path.join(cwd, 'example');
  for (const [folder, version, steps] of [[root, '1.0.1', core], [example, '2.0.1', sibling]]) {
    fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.claude-plugin/plugin.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(folder, 'CHANGELOG.md'), `## [${version}]\n\n### Upgrade Instructions\n\n${steps}`);
  }
  for (const folder of ['state-templates/bin', 'scripts']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, 'state-templates/config.json.template'), '{}');
  const log = path.join(cwd, 'runs');
  fs.writeFileSync(path.join(root, 'scripts/state-tmp-sweep.ts'), `
    import fs from 'node:fs';
    const config = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, 'utf8'));
    if (!process.argv.includes('--check')) {
      fs.appendFileSync(${JSON.stringify(log)}, 'x');
      delete config.old;
      config.moved = true;
      fs.writeFileSync(${JSON.stringify(config)}, JSON.stringify(config));
    }
    console.log(config.moved ? 'OK' : 'FAIL');`);
  const list = path.join(cwd, 'plugins.json');
  fs.writeFileSync(list, JSON.stringify([
    { id: 'hermitd-example@test', version: '2.0.1', scope: 'project', enabled: true, projectPath: cwd, installPath: example },
  ]));
  const stamp = (versions: object = OLD) => fs.writeFileSync(config, JSON.stringify({ _hermit_versions: versions, old: true }));
  stamp();
  const plan = () => buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list });
  const steps = () => pendingStepWork(dir, plan(), root);
  const attempt = () => mint(dir, { source: 'evolve' }).attempt_id;
  const run = (id: string) => upgradeRun(dir, id, 'full', root, list);
  return {
    dir, stamp, plan, steps, attempt, run,
    config: () => JSON.parse(fs.readFileSync(config, 'utf8')),
    runs: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').length : 0,
    /** Runs one attempt to its end, recording each prose step as `outcome`. */
    async upgrade(outcome: 'done' | 'skipped' = 'done') {
      const id = attempt();
      let result = await run(id);
      while (result.needs_model) {
        const [step] = steps();
        nextStep(dir, id, [step]);
        recordStep(dir, id, step, outcome);
        result = await run(id);
      }
      expect(result.state).toBe('finalized');
      return id;
    },
  };
}

const UPGRADED = { _hermit_versions: { hermitd: '1.0.1', 'hermitd-example': '2.0.1' }, moved: true };
const BOTH = ['hermitd@1.0.1#1', 'hermitd-example@2.0.1#1'];
const ids = (steps: { id: string }[]) => steps.map(step => step.id);

for (const outcome of ['done', 'skipped'] as const) {
  test(`every upgrade after going back runs every step again: ${outcome}`, withDir(async cwd => {
    const agent = fixture(cwd);
    for (const round of [1, 2, 3]) {
      agent.stamp();
      expect(ids(agent.plan().steps)).toEqual(BOTH);
      const id = await agent.upgrade(outcome);
      expect(agent.config()).toEqual(UPGRADED);
      expect(agent.runs()).toBe(round);
      expect(readReceipt(agent.dir, id).find(event => event.event === 'plan')).toMatchObject({ from: '1.0.0', steps_pending: 2 });
      expect(agent.plan().steps).toEqual([]);
    }
  }));
}

test('only the plugin that went back runs its steps again', withDir(async cwd => {
  const agent = fixture(cwd);
  await agent.upgrade();
  agent.stamp({ hermitd: '1.0.1', 'hermitd-example': '2.0.0' });
  expect(ids(agent.plan().steps)).toEqual([BOTH[1]]);
  agent.stamp({ hermitd: '1.0.0', 'hermitd-example': '2.0.1' });
  expect(ids(agent.plan().steps)).toEqual([BOTH[0]]);
}));

test('an interrupted upgrade resumes without repeating a finished step, also after going back', withDir(async cwd => {
  const agent = fixture(cwd);
  for (const round of [1, 2]) {
    expect(await agent.run(agent.attempt())).toMatchObject({ needs_model: true });
    expect(ids(agent.plan().steps)).toEqual([BOTH[1]]);
    await agent.upgrade();
    expect(agent.runs()).toBe(round);
    agent.stamp();
  }
}));

test('steps finished by an attempt that never finalized run again once a later one did', withDir(async cwd => {
  const agent = fixture(cwd);
  await agent.run(agent.attempt());
  await agent.upgrade();
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual(BOTH);
}));

test('an upgrade that stopped between the version stamp and its receipt still counts for every plugin', withDir(async cwd => {
  const agent = fixture(cwd);
  const id = await agent.upgrade();
  const receipt = path.join(attemptDir(agent.dir, id), 'receipt.jsonl');
  const lines = fs.readFileSync(receipt, 'utf8').trim().split('\n');
  fs.writeFileSync(receipt, lines.slice(0, lines.findIndex(line => JSON.parse(line).event === 'finalized')).join('\n') + '\n');
  // The sibling can be missing from the plugin list at that moment.
  const list = path.join(cwd, 'plugins.json');
  const plugins = fs.readFileSync(list);
  fs.writeFileSync(list, '[]');
  expect((await agent.run(id)).state).toBe('finalized');
  fs.writeFileSync(list, plugins);
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual(BOTH);
}));

test('going back after the receipts are gone still runs every step again', withDir(async cwd => {
  const agent = fixture(cwd);
  const id = await agent.upgrade();
  fs.rmSync(attemptDir(agent.dir, id), { recursive: true });
  expect(agent.plan().steps).toEqual([]);
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual(BOTH);
}));

test('core work that has no changelog entry is offered again', withDir(async cwd => {
  const agent = fixture(cwd);
  const entrypoint = path.join(cwd, 'docker-entrypoint.hermit.sh');
  const templates = path.join(cwd, 'core/state-templates/docker');
  fs.mkdirSync(templates);
  fs.writeFileSync(path.join(templates, 'docker-entrypoint.hermit.sh.template'), 'new\n');
  fs.writeFileSync(entrypoint, 'mine\n');
  fs.writeFileSync(path.join(agent.dir, 'state/template-manifest.json'), JSON.stringify({
    version: 1, files: { 'docker/docker-entrypoint.hermit.sh': { sha256: '0'.repeat(64) } },
  }));
  await agent.upgrade();
  agent.stamp();
  expect(ids(agent.steps())).toContain('hermitd@1.0.1#docker-entrypoint');
}));

/** Defers the question step, finalizes, and opens its task. */
async function asked(agent: ReturnType<typeof fixture>) {
  const id = agent.attempt();
  await agent.run(id);
  const [step] = agent.steps();
  nextStep(agent.dir, id, [step]);
  const options = ['A', 'B'];
  recordStep(agent.dir, id, step, 'deferred', { deferred: { options } });
  const task = mutateTask(agent.dir, 'open', undefined, {
    requester: 'agent', title: 'Which one?', done: 'Applied', 'waiting-on': 'admin', 'dedupe-key': `upgrade:${id}:${step.id}`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options, resume: 'hermit-evolve/deferred-step.md#resume' }),
  }, '') as { id: string };
  appendEvent(agent.dir, id, 'deferred', { step_id: step.id, task_id: task.id, generation: 1 });
  expect((await agent.run(id)).state).toBe('finalized');
  return { id, step, task: task.id };
}

test('a question still open after going back is not asked twice, and its answer is applied', withDir(async cwd => {
  const agent = fixture(cwd);
  const { step, task } = await asked(agent);
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual([BOTH[0]]);
  await agent.upgrade();
  expect(listTasks(agent.dir).total).toBe(1);
  mutateTask(agent.dir, 'answer', task, { local: true, reply: 'B' }, '');
  const [pending] = agent.plan().steps;
  expect(pending).toMatchObject({ id: step.id, resume_task_id: task });
  const id = agent.attempt();
  await agent.run(id);
  expect(resumeStep(agent.dir, id, step.id)).toMatchObject({ answer: 'B' });
  recordStep(agent.dir, id, pending, 'done');
  expect(listTasks(agent.dir).total).toBe(0);
}));

test('an open question keeps its receipt, so its answer still counts after many upgrades', withDir(async cwd => {
  const agent = fixture(cwd);
  const { id, step, task } = await asked(agent);
  // One millisecond apart, so the random part of an id never decides their order.
  // Nothing here awaits: the clock is shared with the tests running beside this one.
  const start = Date.now();
  let other: string;
  try {
    [other] = Array.from({ length: 21 }, (_, i) => {
      setSystemTime(start + i);
      return agent.attempt();
    });
  } finally { setSystemTime(); }
  expect(fs.existsSync(attemptDir(agent.dir, other))).toBe(false);
  expect(readReceipt(agent.dir, id)).not.toEqual([]);
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual([BOTH[0]]);
  mutateTask(agent.dir, 'answer', task, { local: true, reply: 'B' }, '');
  expect(resumeStep(agent.dir, agent.attempt(), step.id)).toMatchObject({ answer: 'B' });
}));

test('a question whose task was moved away is asked again', withDir(async cwd => {
  const agent = fixture(cwd);
  const { task } = await asked(agent);
  fs.rmSync(path.join(agent.dir, 'tasks', `${task}.md`));
  agent.stamp();
  expect(ids(agent.plan().steps)).toEqual(BOTH);
}));

test('an answer applied after the upgrade finished is asked again after going back', withDir(async cwd => {
  const agent = fixture(cwd);
  const { id, step, task } = await asked(agent);
  mutateTask(agent.dir, 'answer', task, { local: true, reply: 'A' }, '');
  recordStep(agent.dir, id, agent.plan().steps[0], 'done');
  expect(readTasks(agent.dir)[0].status).toBe('closed');
  expect(agent.plan().steps).toEqual([]);
  agent.stamp();
  expect(agent.plan().steps[1]).toMatchObject({ id: step.id });
  expect(agent.plan().steps[1].resume_task_id).toBeUndefined();
}));

// The shipped scripts, on an agent with the old settings. Each keeps a record of what it found, which going back leaves.
const SHIPPED = ['settings-edit .hermit/config.json migrate lab-access', 'backup carry-over', 'settings-edit .hermit/config.json migrate host-commands',
  'settings-edit .hermit/config.json migrate ask-rules', 'settings-edit .hermit/config.json migrate one-behavior'];
const { deny: DENY, hardened: HARDENED } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates/deny-patterns.json'), 'utf8'));
const OPENED = 'Bash(docker *)';

function shipped(cwd: string, config: object, rules: string[]) {
  const dir = hermit(cwd);
  const root = path.join(cwd, 'core');
  const file = (name: string) => path.join(cwd, name);
  const read = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const write = (name: string, body: unknown) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), JSON.stringify(body));
  };
  write('core/.claude-plugin/plugin.json', { version: '1.0.1' });
  for (const name of ['scripts', 'state-templates']) fs.symlinkSync(path.join(PLUGIN_ROOT, name), path.join(root, name), 'dir');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '## [1.0.1]\n\n### Upgrade Instructions\n\n'
    + SHIPPED.map((run, i) => `${i + 1}. [script] Step.\n   run: ${run}\n   verify: ${run}\n`).join('\n'));
  write('plugins.json', []);
  write('.hermit/state/hatch-options.json', { target: 'committed' });
  const settings = (ask = rules) => write('.claude/settings.json', { permissions: { deny: DENY, ask } });
  const old = (extra: object = {}) => write('.hermit/config.json', { _hermit_versions: { hermitd: '1.0.0' }, ...config, ...extra });
  old();
  settings();
  const state = () => ({
    config: read('.hermit/config.json'), rules: read('.claude/settings.json').permissions,
    commands: read('.hermit/state/host-commands-upgrade.json'), was: read('.hermit/state/one-behavior-upgrade.json'),
  });
  return {
    old, settings, state,
    async upgrade() {
      const id = mint(dir, { source: 'evolve' }).attempt_id;
      expect(await upgradeRun(dir, id, 'full', root, file('plugins.json'))).toMatchObject({ state: 'finalized' });
      return state();
    },
  };
}

const LAB_RULE = 'Bash(lab-deploy *)';
const SEEDED = [...HARDENED, LAB_RULE].filter(rule => rule !== OPENED);
const TEMPLATE_BACKUP = { enabled: false, mode: 'workspace', remote: null };

test('the shipped migrations end the same after going back with the old settings', withDir(async cwd => {
  const agent = shipped(cwd, { enroll_chats: 'prompt', approvals: 'team', backup: TEMPLATE_BACKUP }, SEEDED);
  const first = await agent.upgrade();
  expect(first.rules.ask).toEqual([LAB_RULE, expect.stringContaining('group-add'), expect.stringContaining('group-allow')]);
  expect(first.config.grants[OPENED]).toEqual(['members']);
  expect(first.config.backup?.enabled).toBeUndefined();
  for (const _ of [1, 2]) {
    agent.old();
    agent.settings();
    expect(await agent.upgrade()).toEqual(first);
  }
  // Within one upgrade the records stay, for a step that resumes and for the note.
  const { exitCode } = await runScript('settings-edit.ts', { cwd, args: ['.hermit/config.json', 'migrate', 'lab-access'] });
  expect({ exitCode, ...agent.state() }).toEqual({ exitCode: 0, ...first });
}));

test('settings changed while back on the old version count, and a backup turned off there stays off', withDir(async cwd => {
  const agent = shipped(cwd, { approvals: 'team', backup: TEMPLATE_BACKUP }, SEEDED);
  expect(await agent.upgrade()).toMatchObject({ was: { was: 'team' }, commands: { ask_rules: { enroll_rules_added: false } } });
  agent.old({ approvals: 'console', enroll_chats: 'prompt', backup: { ...TEMPLATE_BACKUP, schedule: '0 3 * * *' } });
  agent.settings();
  const second = await agent.upgrade();
  expect(second).toMatchObject({ was: { was: 'personal' }, commands: { ask_rules: { enroll_rules_added: true } } });
  expect(second.config.backup.enabled).toBe(false);
}));

test('a backup turned on and off again while back on the old version stays off', withDir(async cwd => {
  const agent = shipped(cwd, { backup: TEMPLATE_BACKUP }, SEEDED);
  await agent.upgrade();
  agent.old();
  agent.settings();
  // What a run of the older version leaves.
  const status = path.join(cwd, '.hermit/state/backup-status.json');
  fs.writeFileSync(status, JSON.stringify({ ...JSON.parse(fs.readFileSync(status, 'utf8')), mode: 'workspace' }));
  expect((await agent.upgrade()).config.backup.enabled).toBe(false);
}));

test('going back without the old permission rules opens no host command', withDir(async cwd => {
  const agent = shipped(cwd, {}, SEEDED);
  const first = await agent.upgrade();
  agent.old();
  const second = await agent.upgrade();
  expect(second.config.grants).toEqual(first.config.grants);
  expect(second.commands.opened).toEqual([OPENED]);
  // A record nobody can read opens nothing.
  fs.writeFileSync(path.join(cwd, '.hermit/state/host-commands-upgrade.json'), '{ not json');
  agent.old();
  const third = await agent.upgrade();
  expect(third.config.grants).toBeUndefined();
  expect(third.commands.opened).toEqual([]);
  fs.writeFileSync(path.join(cwd, '.hermit/state/host-commands-upgrade.json'), '{ not json');
  await runScript('settings-edit.ts', { cwd, args: ['.hermit/config.json', 'migrate', 'host-commands'] });
  expect(agent.state()).toMatchObject({ config: third.config, commands: { opened: [] } });
}));
