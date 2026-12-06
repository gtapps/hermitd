import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { nextStep, recordStep, resumeStep, runScriptStep, scriptDisposition } from '../scripts/evolve-steps';
import { appendEvent, CLAIM_STALE_MS, claimStep, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { mutateTask, readTasks } from '../scripts/lib/tasks';
import { attemptDir } from '../scripts/lib/upgrade-attempt';
import { readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
import { hermit, withDir } from './helpers/workdir';

function fixture(cwd: string) {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const pluginRoot = path.join(cwd, 'plugin');
  fs.mkdirSync(path.join(pluginRoot, 'scripts'), { recursive: true });
  const step: PendingStep = {
    id: 'hermitd@1.4.52#1', kind: 'script', plugin: 'hermitd', version: '1.4.52',
    text: 'Script step', hash: 'hash', touches: [], plugin_root: pluginRoot,
    run: "state-tmp-sweep 'literal; echo this is argv'",
    verify: 'state-tmp-sweep --check',
  };
  return { dir, id, pluginRoot, step };
}

test('rejects a verb outside the allowlist before executing the step', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  await expect(runScriptStep(dir, id, { ...step, verify: 'bash arbitrary' }, pluginRoot)).rejects.toThrow('script_verb_not_allowed');
  expect(readLedger(dir)).toEqual([]);
  expect(readReceipt(dir, id).map(row => row.event)).toEqual(['attempt_started']);
}));

test('runs a shipped script using literal argv and records its verify output', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  fs.writeFileSync(path.join(pluginRoot, 'scripts/state-tmp-sweep.ts'), [
    "import fs from 'node:fs';",
    "if (process.argv[2] === '--check') { console.log('OK'); }",
    "else fs.writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));",
  ].join('\n'));
  expect(await runScriptStep(dir, id, step, pluginRoot)).toEqual({ status: 'done' });
  expect(JSON.parse(fs.readFileSync(path.join(cwd, 'argv.json'), 'utf8'))).toEqual(['literal; echo this is argv']);
  expect(readLedger(dir)).toMatchObject([{ step_id: step.id, status: 'done', verify: 'OK' }]);
  expect(readReceipt(dir, id).at(-2)).toMatchObject({ event: 'step_started', step_id: step.id });
}));

test('a protected settings write is claimed as prose', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  const protectedStep = { ...step, run: 'settings-edit .hermit/config.json set permission_mode auto' };
  expect(scriptDisposition(cwd, protectedStep)).toBe('prose');
  expect(await runScriptStep(dir, id, protectedStep, pluginRoot)).toEqual({ status: 'prose' });
  expect(nextStep(dir, id, [protectedStep])).toEqual({ id: step.id, text: step.text, plugin_root: pluginRoot, touches: [], interrupted: false });
}));

test('an interrupted step verifies before it tries to repeat the effect', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  fs.writeFileSync(path.join(pluginRoot, 'scripts/state-tmp-sweep.ts'), [
    "import fs from 'node:fs';",
    "if (process.argv[2] === '--check') { console.log('OK'); }",
    "else fs.writeFileSync('ran-twice', 'unexpected');",
  ].join('\n'));
  appendEvent(dir, id, 'step_started', { step_id: step.id, kind: 'script' });
  expect(await runScriptStep(dir, id, { ...step, interrupted: true }, pluginRoot)).toEqual({ status: 'done' });
  expect(fs.existsSync(path.join(cwd, 'ran-twice'))).toBe(false);
}));

test('a stale claim can be recovered, while a missing decision cannot be resumed', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const prose = { ...step, kind: 'prose' as const };
  claimStep(dir, id, 'old-step', 'other', Date.now() - CLAIM_STALE_MS - 1000);
  expect(nextStep(dir, id, [prose])).toMatchObject({ id: step.id });
  recordStep(dir, id, prose, 'deferred', { deferred: { options: ['Keep', 'Remove'] } });
  expect(() => resumeStep(dir, id, step.id)).toThrow('decision_not_recorded');
}));

test('records an in-scope prompt edit in the last mirror', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const file = 'resident-prompt.md';
  fs.writeFileSync(hermit(cwd, file), 'original');
  const prose = { ...step, kind: 'prose' as const, touches: ['.hermit/resident-prompt.md'] };
  nextStep(dir, id, [prose]);
  fs.writeFileSync(hermit(cwd, file), 'new');
  expect(recordStep(dir, id, prose, 'done')).toBe('done');
  const attempt = attemptDir(dir, id);
  expect(fs.readFileSync(path.join(attempt, 'before/.hermit', file), 'utf8')).toBe('original');
  expect(fs.readFileSync(path.join(attempt, 'last/.hermit', file), 'utf8')).toBe('new');
  expect(readLedger(dir)).toMatchObject([{ touched: ['.hermit/resident-prompt.md'], status: 'done' }]);
}));

for (const choice of ['Keep changes', 'Revert changes'] as const) {
  test(`an undeclared file edit stays live pending the operator's ${choice} decision`, withDir(cwd => {
    const { dir, id, step } = fixture(cwd);
    const file = hermit(cwd, 'resident-prompt.md');
    fs.writeFileSync(file, 'original');
    const prose = { ...step, kind: 'prose' as const };
    nextStep(dir, id, [prose]);
    fs.writeFileSync(file, 'outside scope');
    expect(recordStep(dir, id, prose, 'done')).toBe('failed');
    expect(fs.readFileSync(file, 'utf8')).toBe('outside scope');
    const violation = readReceipt(dir, id).find(event => event.event === 'scope_violation');
    expect(violation?.files).toEqual(['.hermit/resident-prompt.md']);
    expect(fs.readFileSync(path.join(String(violation?.saved_to), '.hermit/resident-prompt.md'), 'utf8')).toBe('outside scope');
    const task = readTasks(dir)[0];
    expect(task).toMatchObject({ requester: 'agent', waiting_on: 'admin' });
    expect(mutateTask(dir, 'answer', task.id, { local: true, reply: choice }, '')).toMatchObject({ status: 'match' });
    const keep = choice === 'Keep changes';
    expect(resumeStep(dir, id, step.id)).toMatchObject({ status: keep ? 'done' : 'reverted' });
    expect(fs.readFileSync(file, 'utf8')).toBe(keep ? 'outside scope' : 'original');
    expect(readLedger(dir).at(-1)?.status).toBe(keep ? 'done' : 'reverted');
  }));
}

test('reverting OPERATOR.md requires a separate Edit before resolving the step', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const file = hermit(cwd, 'OPERATOR.md');
  fs.writeFileSync(file, 'standing instructions');
  const prose = { ...step, kind: 'prose' as const };
  nextStep(dir, id, [prose]);
  fs.writeFileSync(file, 'outside scope');
  expect(recordStep(dir, id, prose, 'done')).toBe('failed');
  const task = readTasks(dir)[0];
  expect(mutateTask(dir, 'answer', task.id, { local: true, reply: 'Revert changes' }, '')).toMatchObject({ status: 'match' });
  expect(resumeStep(dir, id, step.id)).toMatchObject({
    status: 'operator_edit_required', file: '.hermit/OPERATOR.md',
    source: path.join(attemptDir(dir, id), 'before/.hermit/OPERATOR.md'),
  });
  expect(fs.readFileSync(file, 'utf8')).toBe('outside scope');
  fs.writeFileSync(file, 'standing instructions');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ status: 'reverted' });
}));

test('a step reads its own plugin root, not the runner core', withDir(cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  const prose: PendingStep = { ...step, kind: 'prose', run: undefined, verify: undefined, text: 'Read ${CLAUDE_PLUGIN_ROOT}/skills/hatch/SKILL.md and <plugin_root>/x' };
  expect(nextStep(dir, id, [prose])).toMatchObject({ text: `Read ${pluginRoot}/skills/hatch/SKILL.md and ${pluginRoot}/x`, plugin_root: pluginRoot });
}));

test('a prose step written before the step grammar records operator edits without a scope violation', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const legacy: PendingStep = { ...step, kind: 'prose', run: undefined, verify: undefined, legacy_scope: true, text: 'Edit the operator rules' };
  nextStep(dir, id, [legacy]);
  fs.writeFileSync(hermit(cwd, 'OPERATOR.md'), 'edited by the migration');
  expect(recordStep(dir, id, legacy, 'done')).toBe('done');
  expect(readLedger(dir).at(-1)).toMatchObject({ status: 'done', touched: ['.hermit/OPERATOR.md'] });
  expect(readReceipt(dir, id).some(event => event.event === 'scope_violation')).toBe(false);
}));
