import { afterEach, expect, test as bunTest } from 'bun:test';
const test = bunTest.serial;
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectStatus, renderStatus } from '../scripts/lib/hermit-status';
import { appendEvent, mint } from '../scripts/lib/upgrade-attempt';
import { mutateTask, readTasks } from '../scripts/lib/tasks';
import { finalize } from '../scripts/evolve-finalize';
import { recordStep } from '../scripts/evolve-steps';
import { isDockerProject, registerProject } from '../scripts/lib/host-registry';
import { writeRegistryEntry } from './helpers/registry-fixture';
const dirs: string[] = [];
const originalPath = process.env.PATH;
afterEach(() => { process.env.PATH = originalPath; for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true }); });
function fixture(output = 'hermit-netguard', code = 0) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-status-')); dirs.push(project);
  const dir = path.join(project, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(project, 'docker-compose.hermit.yml'), 'services: {}');
  fs.writeFileSync(path.join(project, 'docker'), `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit ${code}\n`, { mode: 0o755 });
  process.env.PATH = `${project}:${originalPath}`;
  return { project, dir };
}
test('sidecar-only is down; human output and JSON are distinct', () => {
  const { project } = fixture(); const row = projectStatus(project);
  expect(row.transport).toBe('down');
  expect(renderStatus([row])).not.toContain('{"rows"');
  expect(renderStatus([row])).toContain('WORKING ON');
  expect(JSON.parse(renderStatus([row], true)).transport).toBe('down');
});
test('JSON carries the Docker approval state and the evolve stamp; the table is unchanged', () => {
  const { project, dir } = fixture();
  const note = (value: object) => fs.writeFileSync(path.join(dir, 'state/docker-approval.json'), JSON.stringify(value));
  const row = () => projectStatus(project);
  expect(row()).toMatchObject({ docker_inputs: null, evolve_stamp: null });
  const { docker_inputs, evolve_stamp, upgrade, ...rest } = row();
  expect(renderStatus([row()])).toBe(renderStatus([rest]));
  note({ status: 'pending', at: '', changed: ['x'], candidate: 'c', notified: false });
  expect(row().docker_inputs).toBe('approval_required');
  note({ status: 'approved', at: '', approved: 'set-b', security: 'disabled', deployed: 'set-a' });
  expect(row().docker_inputs).toBe('approved_not_deployed');
  note({ status: 'approved', at: '', approved: 'set-b', security: 'disabled', deployed: 'set-b' });
  expect(row().docker_inputs).toBe('deployed');
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.4.51"}}');
  expect(row().evolve_stamp).toBe('1.4.51');
  expect(projectStatus(project, false).docker_inputs).toBeNull();
});
test('questions no chat gets are listed under the table, five at most', () => {
  const { project, dir } = fixture();
  expect(renderStatus([projectStatus(project)])).not.toContain('Questions waiting');
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  for (let i = 0; i < 6; i++) mutateTask(dir, 'open', undefined, { requester: 'agent', title: `Change ${i}?`, done: 'Answered', 'waiting-on': 'admin',
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['now', 'later'] }) }, '');
  const row = projectStatus(project);
  const text = renderStatus([row]);
  expect(text).toContain('Change 0?');
  expect(text).toContain('1: now / 2: later');
  expect(text).not.toContain('Change 5?');
  expect(text).toContain('and 1 more');
  expect(JSON.parse(renderStatus([row], true)).host_questions).toHaveLength(6);
});
test('Docker unavailable is unknown', () => {
  expect(projectStatus(fixture('', 127).project).transport).toBe('unknown');
});
test('registered Docker status ignores runtime.json when Compose is absent', () => {
  const { project, dir } = fixture();
  const canonical = fs.realpathSync(project);
  const root = path.join(project, 'cache/mp/hermitd/1');
  const previous = process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
  process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = path.join(project, 'plugins');
  try {
    registerProject(canonical, root, 'docker');
    fs.unlinkSync(path.join(project, 'docker-compose.hermit.yml'));
    fs.writeFileSync(path.join(dir, 'state/runtime.json'), '{"runtime_mode":"interactive","tmux_session":"host"}');
    expect(projectStatus(canonical, isDockerProject(canonical, root))).toMatchObject({ runtime: 'docker', transport: 'down' });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
    else process.env.CLAUDE_CODE_PLUGIN_CACHE_DIR = previous;
  }
});
test.skipIf(process.platform !== 'linux')('an interactive resident registered from another pid namespace is unknown, not down', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-status-')); dirs.push(project);
  const dir = path.join(project, '.hermit');
  const configDir = path.join(project, 'cfg');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  fs.writeFileSync(path.join(dir, 'state', 'runtime.json'), JSON.stringify({ runtime_mode: 'interactive', session_pid: 4194000, config_dir: configDir }));
  writeRegistryEntry(configDir, 4194000, { pidDomain: 'linux:0000:pid:[4026999999]' });
  expect(projectStatus(project).transport).toBe('unknown');
  fs.rmSync(path.join(configDir, 'sessions', '4194000.json'));
  expect(projectStatus(project).transport).toBe('down');
});
test('counts all open tasks and reads do not write or consult the host registry for Docker', () => {
  const { project, dir } = fixture('hermit');
  for (let n = 0; n < 25; n++) mutateTask(dir, 'open', undefined, { title: `Task ${n}`, requester: 'operator', done: 'Verified' }, '');
  const snapshot = (): string => JSON.stringify([project, ...fs.readdirSync(project, { recursive: true }).map(f => path.join(project, String(f)))].map(f => [f, fs.statSync(f).mtimeMs]));
  const before = snapshot();
  const row = projectStatus(project);
  expect(row.open).toBe(25);
  expect(row.working_on).toBe('Task 0');
  expect(row.execution).toBe('unknown');
  expect(snapshot()).toBe(before);
});
test('work a helper runs is what the agent is working on', () => {
  const { project, dir } = fixture('hermit');
  mutateTask(dir, 'open', undefined, { title: 'Helper draft', requester: 'operator', done: 'Verified', owner: 'helper:report' }, '');
  expect(projectStatus(project).working_on).toBe('Helper draft');
});
test('the resident\'s own runnable work wins over an older helper record', () => {
  const { project, dir } = fixture('hermit');
  mutateTask(dir, 'open', undefined, { title: 'Helper draft', requester: 'operator', done: 'Verified', owner: 'helper:report' }, '');
  mutateTask(dir, 'open', undefined, { title: 'Resident fix', requester: 'operator', done: 'Verified' }, '');
  expect(projectStatus(project).working_on).toBe('Resident fix');
});

test('upgrade JSON reports distinct installed, current boot and applied versions', () => {
  const { project, dir } = fixture('hermit');
  expect(projectStatus(project, false).upgrade).toBeNull();
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.4.50"}}');
  fs.writeFileSync(path.join(dir, 'state/.boot-id'), 'boot-a\n');
  const loaded = path.join(dir, 'state/harness-mod-loaded.json');
  fs.writeFileSync(loaded, '{"version":"1.4.51","boot_id":"boot-a"}');
  const { attempt_id: id } = mint(dir, { source: 'update', requested_by: { kind: 'fleet', id: 'ops' } });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  appendEvent(dir, id, 'stage', { stage: 'pins_moved', state: 'updating', installed: { hermitd: '1.4.52' } });
  mutateTask(dir, 'open', undefined, { title: 'Choose a migration', requester: 'agent', done: 'Choice recorded' }, '');
  appendEvent(dir, id, 'deferred', { task_id: readTasks(dir)[0].id });
  appendEvent(dir, id, 'deferred', { task_id: 'T-missing' });
  expect(projectStatus(project, false).upgrade).toMatchObject({
    attempt_id: id, installed: '1.4.52', loaded: '1.4.51', applied: '1.4.50',
    open_decisions: 1, stage: 'pins_moved', last_event: 'deferred', runner_end: 'partial',
    terminal: false, stalled: false, requested_by: { kind: 'fleet', id: 'ops' },
  });
  fs.writeFileSync(loaded, '{"version":"1.4.51","boot_id":"boot-old"}');
  expect(projectStatus(project, false).upgrade?.loaded).toBeNull();
  expect(projectStatus(project, true).upgrade?.loaded).toBeNull();
});

test('upgrade JSON names the current stop and clears the reason after finalizing', () => {
  const { project, dir } = fixture();
  const { attempt_id: id } = mint(dir, { source: 'update' });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  const upgrade = () => JSON.parse(renderStatus([projectStatus(project, false)], true)).upgrade;
  appendEvent(dir, id, 'blocked', { reason: 'loaded_core_unpinned' });
  expect(upgrade()).toMatchObject({ state: 'blocked', reason: 'loaded_core_unpinned' });
  appendEvent(dir, id, 'failed', { reason: 'offline_upgrade_failed' });
  expect(upgrade()).toMatchObject({ state: 'failed', reason: 'offline_upgrade_failed' });
  appendEvent(dir, id, 'finalized');
  expect(upgrade()).toMatchObject({ state: 'finalized', reason: null });
});

test('upgrade JSON names the open question behind a failed step, also one an earlier upgrade asked', () => {
  const { project, dir } = fixture();
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.5.0"}}');
  const pluginRoot = path.resolve(import.meta.dir, '..');
  const core: string = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin/plugin.json'), 'utf8')).version;
  const step = { id: `hermitd@${core}#4`, plugin: 'hermitd', version: core, kind: 'prose' as const, text: 'Choose', hash: 'h', touches: [], plugin_root: pluginRoot };
  const upgrade = () => projectStatus(project, false).upgrade;
  const start = () => {
    const { attempt_id: id } = mint(dir, { source: 'update' });
    appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
    return id;
  };
  const stop = (id: string) => finalize({ hermitDir: dir, pluginRoot, core, attemptId: id, pendingSteps: [step], siblings: [] });

  const first = start();
  // Neither optional question may appear, not even one about the same step.
  const open = (key: string) => mutateTask(dir, 'open', undefined, {
    title: 'Optional', done: 'Answered', requester: 'agent', 'waiting-on': 'admin', 'dedupe-key': key,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['Yes', 'No'] }),
  }, '');
  open(`upgrade:${first}:${step.id}`);
  open('question:leftover-check');
  recordStep(dir, first, step, 'failed', { touched: [] });
  stop(first);
  const task = readTasks(dir).find(record => record.dedupe_key?.endsWith(':failure'))!;
  const question = { task_id: task.id, question: `Retry or skip upgrade instruction ${step.id}?`, answered: false };
  expect(upgrade()).toMatchObject({ state: 'blocked', open_decisions: 1, blocking_questions: [question] });

  const second = start();
  expect(upgrade()).toMatchObject({ state: 'updating', blocking_questions: [] });
  stop(second);
  expect(upgrade()).toMatchObject({ attempt_id: second, reason: 'steps_failed', open_decisions: 0, blocking_questions: [question] });

  // A cancelled question gives way to the one that replaces it.
  mutateTask(dir, 'decide', task.id, { token: 'cancel' }, '');
  expect(upgrade()?.blocking_questions).toEqual([]);
  stop(second);
  const asked = readTasks(dir).find(record => record.status === 'open' && record.dedupe_key?.endsWith(':failure'))!;
  expect(asked.id).not.toBe(task.id);
  expect(upgrade()?.blocking_questions).toEqual([{ ...question, task_id: asked.id }]);

  mutateTask(dir, 'answer', asked.id, { local: true, reply: 'Retry' }, '');
  expect(upgrade()?.blocking_questions).toEqual([{ ...question, task_id: asked.id, answered: true }]);

  appendEvent(dir, second, 'blocked', { reason: 'host_behind' });
  expect(upgrade()).toMatchObject({ reason: 'host_behind', blocking_questions: [] });
  // `upgrade-attempt event` takes any JSON, so a malformed stop must not break status.
  appendEvent(dir, second, 'blocked', { errors: [null, { code: 'steps_failed' }, { code: 'steps_failed', message: 4 }] });
  expect(upgrade()?.blocking_questions).toEqual([]);
});
