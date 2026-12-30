import { entryHash } from '../scripts/lib/routines/failure-pause';
import { ACCESS_MARK } from '../scripts/lib/access';
import { ASKED_COMMANDS } from '../scripts/lib/access-migrate';
import { chatRetentionDays } from '../scripts/lib/config-read';
import { finalize } from '../scripts/evolve-finalize';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';
import { snapshotOperatorFiles } from '../scripts/lib/upgrade-scope';
import { expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execute, nextStep, recordStep, resumeStep, runScriptStep, scriptDisposition } from '../scripts/evolve-steps';
import { appendEvent, CLAIM_STALE_MS, claimStep, mint, pendingNotePage, readReceipt } from '../scripts/lib/upgrade-attempt';
import { listTasks, mutateTask, readTasks } from '../scripts/lib/tasks';
import { attemptDir } from '../scripts/lib/upgrade-attempt';
import { ledgerPath, openStepDecision, planLedger, recordLedgerRow, readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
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

test('upkeep notice upgrade matches shipped ids and skills without changing lab choices or lifting pauses', withDir(async cwd => {
  const { dir, step } = fixture(cwd);
  const pluginRoot = path.resolve(import.meta.dir, '..');
  const defaults = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'state-templates/config.json.template'), 'utf8')).routines;
  expect(defaults.filter((r: any) => r.on_interrupt === 'technical').map((r: any) => r.id)).toEqual([
    'hermitd:dream', 'hermitd:reflect', 'hermitd:doctor', 'hermitd:capability-brainstorm', 'hermitd:make-me-proactive',
  ]);
  const original = defaults.map(({ on_interrupt, ...r }: any) => r);
  const custom = [{ ...original[0], id: 'copy' }, { ...original[1], skill: 'custom' }, { ...original[2], on_interrupt: 'technical' }];
  const file = hermit(cwd, 'config.json');
  const run = 'settings-edit .hermit/config.json migrate upkeep-notices';
  expect(scriptDisposition(cwd, { ...step, run, verify: run })).toBe('script');
  for (const routines of [original, custom]) {
    fs.writeFileSync(file, JSON.stringify({ routines }));
    for (let i = 0; i < 2; i++) {
      expect(await execute(dir, pluginRoot, run.split(' '))).toMatchObject({ ok: true });
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')).routines;
      expect(saved).toEqual(routines === original ? defaults : custom);
      expect(saved.map(entryHash)).toEqual(routines.map(entryHash));
    }
  }
}));

test('chat retention upgrades preserve choices across the dense template migration', withDir(async cwd => {
  const { dir, step } = fixture(cwd);
  const pluginRoot = path.resolve(import.meta.dir, '..');
  for (const [days, enabled, expected] of [[90, false, null], [90, true, undefined], [undefined, true, undefined], [180, false, 180],
    [30, false, 30], [null, true, null], [undefined, undefined, null]] as const) {
    const file = hermit(cwd, 'config.json');
    fs.writeFileSync(file, JSON.stringify({
      routines: enabled === undefined ? [] : [{ id: 'custom', enabled, skill: days === 90 ? 'hermitd:weekly-review' : ' /hermitd:weekly-review extra', schedule: '0 1 * * 0' }],
      knowledge: { channel_log_retention_days: days, custom: true },
    }));
    for (const name of ['drop-defaults', 'chat-retention']) {
      const run = 'settings-edit .hermit/config.json migrate ' + name;
      expect(scriptDisposition(cwd, { ...step, run, verify: run })).toBe('script');
      for (let i = 0; i < 2; i++) {
        expect(await execute(dir, pluginRoot, run.split(' '))).toMatchObject({ ok: true });
      }
    }
    const { knowledge } = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(knowledge.custom).toBe(true);
    expect(knowledge.channel_log_retention_days).toBe(expected);
  }
}));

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

test('the page-delivery migration runs unattended on every saved answer', withDir(async cwd => {
  const { dir, id, step } = fixture(cwd);
  const migrate = 'settings-edit .hermit/config.json migrate page-delivery';
  for (const [index, [before, after]] of [
    [{ publish_authorized: true, dashboard: false }, { delivery: 'link', dashboard: false }],
    [{ publish_authorized: true, dashboard: true }, { delivery: 'link', dashboard: true }],
    [{ publish_authorized: false, dashboard: true }, { delivery: 'file', dashboard: false }],
  ].entries()) {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ artifacts: before }));
    const migration = { ...step, id: `hermitd@1.4.52#${index}`, run: migrate, verify: migrate };
    expect(await runScriptStep(dir, id, migration)).toEqual({ status: 'done' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).artifacts).toEqual(after);
  }
}));

test('the lab-access migration runs unattended', withDir(async cwd => {
  const { dir, id, step } = fixture(cwd);
  const run = 'settings-edit .hermit/config.json migrate lab-access';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ channels: { telegram: { allowed_users: ['7'], default_chat_id: '7' } } }));
  expect(await runScriptStep(dir, id, { ...step, id: 'hermitd@1.4.69#1', run, verify: run })).toEqual({ status: 'done' });
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).routes).toEqual({ home: { to: 'telegram:7' } });
  expect(scriptDisposition(cwd, { ...step, run: `${run} extra`, verify: run })).toBe('prose');
}));

test('the host-commands migration runs unattended, and its check changes nothing', withDir(async cwd => {
  const { dir, id, step } = fixture(cwd);
  const run = 'settings-edit .hermit/config.json migrate host-commands';
  const file = path.join(cwd, '.claude/settings.local.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ permissions: { ask: ASKED_COMMANDS.filter(rule => rule !== 'Bash(docker *)') } }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ chat_commands: { [ACCESS_MARK]: 1 } }));
  expect(await runScriptStep(dir, id, { ...step, id: 'hermitd@1.4.70#1', run, verify: run })).toEqual({ status: 'done' });
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).grants).toEqual({ 'Bash(docker *)': ['members'] });
  expect(scriptDisposition(cwd, { ...step, run: `${run} extra`, verify: run })).toBe('prose');
}));

test('every other protected settings write still asks', withDir(async cwd => {
  const { dir, step } = fixture(cwd);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ artifacts: { publish_authorized: true } }));
  const migrate = 'settings-edit .hermit/config.json migrate page-delivery';
  for (const run of [
    'settings-edit .hermit/config.json set artifacts.delivery link',
    'settings-edit .hermit/config.json set artifacts.dashboard true',
    'settings-edit .hermit/config.json set artifacts \'{"delivery":"link"}\'',
    'settings-edit .hermit/config.json apply-known page-delivery link',
    'settings-edit .hermit/config.json set permission_mode auto',
    `${migrate} extra`,
  ]) {
    expect(scriptDisposition(cwd, { ...step, run, verify: migrate })).toBe('prose');
    expect(scriptDisposition(cwd, { ...step, run: migrate, verify: run })).toBe('prose');
  }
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

const NOTE = JSON.stringify({ status: 'ok', note: 'Tell the operator this.' });
const noteScript = (pluginRoot: string, lines: string[]) =>
  fs.writeFileSync(path.join(pluginRoot, 'scripts/state-tmp-sweep.ts'), ["import fs from 'node:fs';", ...lines].join('\n'));
const pendingNotes = (dir: string, id: string) => pendingNotePage(dir, id, 0).notes;

test('what a script step tells the operator reaches the upgrade report', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  noteScript(pluginRoot, [`console.log(process.argv[2] === '--check' ? 'OK' : ${JSON.stringify(NOTE)});`]);
  expect(await runScriptStep(dir, id, step, pluginRoot)).toEqual({ status: 'done' });
  expect(pendingNotes(dir, id)).toMatchObject([{ source: 'hermitd@1.4.52', step_id: step.id, text: 'Tell the operator this.' }]);
}));

test('a script that prints its note on every run is reported once, also after an interruption', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  noteScript(pluginRoot, [`console.log(${JSON.stringify(NOTE)});`]);
  // Stopped before the note was written: the check prints it again.
  appendEvent(dir, id, 'step_started', { step_id: step.id, kind: 'script' });
  expect(await runScriptStep(dir, id, { ...step, interrupted: true }, pluginRoot)).toEqual({ status: 'done' });
  expect(pendingNotes(dir, id)).toHaveLength(1);
  // Stopped after the note and before the ledger row.
  fs.rmSync(ledgerPath(dir));
  expect(await runScriptStep(dir, id, { ...step, interrupted: true }, pluginRoot)).toEqual({ status: 'done' });
  expect(pendingNotes(dir, id)).toHaveLength(1);
}));

test('a refused script step reports no note', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  noteScript(pluginRoot, ["console.log(JSON.stringify({ status: 'refused', note: 'Not done.' }));"]);
  expect(await runScriptStep(dir, id, step, pluginRoot)).toEqual({ status: 'failed' });
  expect(pendingNotes(dir, id)).toEqual([]);
}));

test('a note survives a failed check and is not repeated by the retry', withDir(async cwd => {
  const { dir, id, pluginRoot, step } = fixture(cwd);
  noteScript(pluginRoot, [
    "if (process.argv[2] === '--check') console.log(fs.existsSync('fixed') ? 'OK' : 'FAIL');",
    `else { console.log(fs.existsSync('changed') ? 'OK' : ${JSON.stringify(NOTE)}); fs.writeFileSync('changed', ''); }`,
  ]);
  expect(await runScriptStep(dir, id, step, pluginRoot)).toEqual({ status: 'failed' });
  expect(pendingNotes(dir, id)).toHaveLength(1);
  fs.writeFileSync(path.join(cwd, 'fixed'), '');
  expect(await runScriptStep(dir, id, step, pluginRoot)).toEqual({ status: 'done' });
  expect(pendingNotes(dir, id)).toHaveLength(1);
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
    expect(readTasks(dir)[0].status).toBe('closed');
  }));
}

test('reverting INSTRUCTIONS.md requires a separate Edit before resolving the step', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const file = hermit(cwd, 'INSTRUCTIONS.md');
  fs.writeFileSync(file, 'standing instructions');
  const prose = { ...step, kind: 'prose' as const };
  nextStep(dir, id, [prose]);
  fs.writeFileSync(file, 'outside scope');
  expect(recordStep(dir, id, prose, 'done')).toBe('failed');
  const task = readTasks(dir)[0];
  expect(mutateTask(dir, 'answer', task.id, { local: true, reply: 'Revert changes' }, '')).toMatchObject({ status: 'match' });
  expect(resumeStep(dir, id, step.id)).toMatchObject({
    status: 'operator_edit_required', file: '.hermit/INSTRUCTIONS.md',
    source: path.join(attemptDir(dir, id), 'before/.hermit/INSTRUCTIONS.md'),
  });
  expect(fs.readFileSync(file, 'utf8')).toBe('outside scope');
  expect(listTasks(dir).total).toBe(1);
  fs.writeFileSync(file, 'standing instructions');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ status: 'reverted' });
  expect(listTasks(dir).total).toBe(0);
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
  fs.writeFileSync(hermit(cwd, 'INSTRUCTIONS.md'), 'edited by the migration');
  expect(recordStep(dir, id, legacy, 'done')).toBe('done');
  expect(readLedger(dir).at(-1)).toMatchObject({ status: 'done', touched: ['.hermit/INSTRUCTIONS.md'] });
  expect(readReceipt(dir, id).some(event => event.event === 'scope_violation')).toBe(false);
}));

function ordinary(dir: string, id: string, step: PendingStep, resume = 'hermit-evolve/deferred-step.md#resume') {
  snapshotOperatorFiles(dir, id);
  const options = ['Manter', 'Remover'];
  recordStep(dir, id, step, 'deferred', { deferred: { options } });
  const { id: task_id } = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: 'Escolha', done: 'Aplicado', 'waiting-on': 'admin',
    'dedupe-key': `upgrade:${id}:${step.id}`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options,
      resume }),
  }, '') as { id: string };
  appendEvent(dir, id, 'deferred', { step_id: step.id, task_id, generation: 1 });
  mutateTask(dir, 'answer', task_id, { local: true, reply: 'Manter' }, '');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ answer: 'Manter' });
  expect(listTasks(dir, { id: task_id }).total).toBe(1);
  return task_id;
}

// Only for a body that never awaits: the clock is shared with the tests running beside it.
const atOneTime = (run: (cwd: string) => void) => (cwd: string) => {
  setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  try { run(cwd); } finally { setSystemTime(); }
};

const failureDecision = (choice: string) => (cwd: string) => {
  const { dir, id, step } = fixture(cwd);
  snapshotOperatorFiles(dir, id);
  recordStep(dir, id, step, 'failed');
  const origin = mint(dir, { source: 'evolve' }).attempt_id;
  snapshotOperatorFiles(dir, origin);
  const options = ['Retry', 'Skip'];
  const task_id = openStepDecision(dir, origin, step.id, 'failure', 'Choose', options);
  appendEvent(dir, origin, 'deferred', { step_id: step.id, task_id, options, generation: 1, decision_kind: 'failure' });
  mutateTask(dir, 'answer', task_id, { local: true, reply: choice }, '');
  const result = resumeStep(dir, origin, step.id);
  if (choice === 'Retry') {
    expect(result).toMatchObject({ answer: choice });
    expect(listTasks(dir).total).toBe(1);
    recordStep(dir, origin, step, 'failed');
    expect(listTasks(dir).total).toBe(1);
    recordStep(dir, origin, step, 'done');
  } else expect(result).toMatchObject({ status: 'skipped' });
  expect(listTasks(dir).total).toBe(0);
  expect(listTasks(dir, { all: true }).rows[0].closed_by).toBe('confirmed');
};
for (const choice of ['Retry', 'Skip']) {
  test(`failure decision: ${choice}`, withDir(failureDecision(choice)));
  test(`failure decision in the same millisecond as the failure: ${choice}`, withDir(atOneTime(failureDecision(choice))));
}

test('a question about an earlier failure is not used for a later one in the same millisecond', withDir(atOneTime(cwd => {
  const { dir, id, step } = fixture(cwd);
  snapshotOperatorFiles(dir, id);
  recordStep(dir, id, step, 'failed');
  setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
  const origin = mint(dir, { source: 'evolve' }).attempt_id;
  const options = ['Retry', 'Skip'];
  const task_id = openStepDecision(dir, origin, step.id, 'failure', 'Choose', options);
  appendEvent(dir, origin, 'deferred', { step_id: step.id, task_id, options, generation: 1, decision_kind: 'failure' });
  mutateTask(dir, 'answer', task_id, { local: true, reply: 'Skip' }, '');
  recordStep(dir, id, step, 'failed');
  expect(() => resumeStep(dir, id, step.id)).toThrow('decision_not_recorded');
  expect(readLedger(dir).map(row => row.status)).toEqual(['failed', 'failed']);
})));

test('a sparse ordinary link survives another attempt and a second scope question', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const prose = { ...step, kind: 'prose' as const };
  const task = ordinary(dir, id, prose);
  const other = mint(dir, { source: 'evolve' }).attempt_id;
  nextStep(dir, other, [prose]);
  fs.writeFileSync(hermit(cwd, 'resident-prompt.md'), 'extra');
  expect(recordStep(dir, other, { ...prose, resume_task_id: task }, 'done')).toBe('failed');
  expect(listTasks(dir).total).toBe(2);
  const scope = readTasks(dir).find(t => t.id !== task)!;
  mutateTask(dir, 'answer', scope.id, { local: true, reply: 'Keep changes' }, '');
  resumeStep(dir, other, step.id);
  expect(listTasks(dir).total).toBe(0);
  for (const t of readTasks(dir)) {
    expect(t.closed_actor).toBe('hermit');
    expect(t.body.split(`Upgrade ${step.id}: done`)).toHaveLength(2);
  }
}));

for (const change of ['done', 'note', 'generation', 'origin', 'unrelated', 'history', 'none']) {
  test(`ordinary cross-attempt resolution with ${change}`, withDir(cwd => {
    const { dir, id, step } = fixture(cwd);
    const task = ordinary(dir, id, step);
    const other = mint(dir, { source: 'evolve' }).attempt_id;
    snapshotOperatorFiles(dir, other);
    if (change === 'done') mutateTask(dir, 'note', task, { actor: 'hermit', done: 'More work' }, '');
    if (change === 'note') mutateTask(dir, 'note', task, { decision: true }, 'Remover');
    if (change === 'generation') {
      mutateTask(dir, 'block', task, { 'waiting-on': 'admin', 'status-line': 'Again', next: 'Pick',
        decision: readTasks(dir)[0].decision! }, '');
      mutateTask(dir, 'answer', task, { local: true, reply: 'Manter' }, '');
    }
    if (change === 'origin') recordStep(dir, other, step, 'deferred', {
      deferred: { options: ['Manter', 'Remover'], task_id: task, generation: 1 },
    });
    if (change === 'history') {
      const old = { ...readLedger(dir)[0], status: 'done' as const, at: new Date().toISOString() };
      recordLedgerRow(dir, old);
      appendEvent(dir, id, 'step', { step_id: step.id, hash: step.hash, status: 'done' });
      recordStep(dir, other, step, 'failed');
    }
    recordStep(dir, other, { ...step, resume_task_id: change === 'unrelated' ? 'T-999' : task }, 'done');
    expect(readTasks(dir)[0].status).toBe(change === 'none' ? 'closed' : 'open');
  }));
}

test('CLI retries a failed task write without restoring or recording twice', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const prose = { ...step, kind: 'prose' as const };
  const file = hermit(cwd, 'resident-prompt.md');
  fs.writeFileSync(file, 'original');
  nextStep(dir, id, [prose]);
  fs.writeFileSync(file, 'extra');
  recordStep(dir, id, prose, 'done');
  mutateTask(dir, 'answer', readTasks(dir)[0].id, { local: true, reply: 'Revert changes' }, '');
  const resume = (key: string, attempt: string) => {
    const run = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, '../scripts/evolve-steps.ts'),
      'resume', key, '--attempt', attempt], { cwd, env: { ...process.env, AGENT_DIR: dir } });
    return { exit: run.exitCode, data: JSON.parse(run.stdout.toString()) };
  };
  const lock = path.join(dir, 'state/tasks.lock');
  expect(acquireLock(lock)).toBe(true);
  let result;
  try { result = resume(step.id, id); } finally { releaseLock(lock); }
  expect(result).toEqual({ exit: 1, data: { error: `decision_close_failed:${step.id} ${id}` } });
  expect(fs.readFileSync(file, 'utf8')).toBe('original');
  expect(listTasks(dir).total).toBe(1);
  const ledger = readLedger(dir);
  const receipt = readReceipt(dir, id);
  fs.writeFileSync(file, 'later');
  const [key, attempt] = result.data.error.split(':')[1].split(' ');
  for (let i = 0; i < 2; i++) expect(resume(key, attempt)).toMatchObject({ exit: 0, data: { status: 'reverted' } });
  expect(listTasks(dir).total).toBe(0);
  expect(readTasks(dir)[0].body.split('Upgrade ')).toHaveLength(2);
  expect(readLedger(dir)).toEqual(ledger);
  expect(readReceipt(dir, id)).toEqual(receipt);
  expect(fs.readFileSync(file, 'utf8')).toBe('later');
}));

for (const proof of ['complete', 'missing', 'wrong hash', 'rollback', 'late answer']) {
  test(`cross-attempt terminal resume never replays with ${proof} evidence`, withDir(cwd => {
    const { dir, id, step } = fixture(cwd);
    ordinary(dir, id, step);
    const other = mint(dir, { source: 'evolve' }).attempt_id;
    const status = proof === 'rollback' ? 'reverted' : 'done';
    const row = { ...readLedger(dir)[0], attempt_id: other, status,
      at: proof === 'late answer' ? new Date(0).toISOString() : new Date().toISOString() } as const;
    recordLedgerRow(dir, row);
    if (proof !== 'missing' && proof !== 'rollback') appendEvent(dir, other, 'step', {
      step_id: step.id, status, hash: proof === 'wrong hash' ? 'other' : step.hash,
    });
    expect(resumeStep(dir, id, step.id)).toEqual({ status, id: step.id, attempt_id: other });
    expect(listTasks(dir).total).toBe(1);
    expect(resumeStep(dir, other, step.id)).toEqual({ status, id: step.id, attempt_id: other });
    expect(listTasks(dir).total).toBe(proof === 'complete' ? 0 : 1);
    expect(readLedger(dir)).toHaveLength(2);
  }));
}

test('reverting a second audit leaves the first protected restoration open', withDir(cwd => {
  // Mint in reverse order to exercise the protected branch independently of creation time.
  const { dir, id: other, step } = fixture(cwd);
  const id = mint(dir, { source: 'evolve' }).attempt_id;
  const prose = { ...step, kind: 'prose' as const };
  const operator = hermit(cwd, 'INSTRUCTIONS.md');
  fs.writeFileSync(operator, 'original');
  function violate(attempt: string, file: string) {
    nextStep(dir, attempt, [prose]);
    fs.writeFileSync(file, 'outside scope');
    expect(recordStep(dir, attempt, prose, 'done')).toBe('failed');
    const task = readTasks(dir).find(t => t.waiting_on)!;
    mutateTask(dir, 'answer', task.id, { local: true, reply: 'Revert changes' }, '');
    return task.id;
  }
  const first = violate(id, operator);
  expect(resumeStep(dir, id, step.id)).toMatchObject({ status: 'operator_edit_required' });
  const second = violate(other, hermit(cwd, 'resident-prompt.md'));
  expect(resumeStep(dir, other, step.id)).toMatchObject({ status: 'reverted' });
  resumeStep(dir, other, step.id);
  expect(fs.readFileSync(operator, 'utf8')).toBe('outside scope');
  expect(listTasks(dir).rows.map(t => t.id)).toEqual([first]);
  expect(listTasks(dir, { all: true, id: second }).rows[0].closed_by).toBe('confirmed');
}));

test('each ordinary deferral binds to the application immediately following it', withDir(cwd => {
  const { dir, id, pluginRoot } = fixture(cwd);
  const plan = () => planLedger(dir, [{ plugin: 'hermitd', root: pluginRoot, from: '1.4.51', to: '1.4.52',
    changelog: '## [1.4.52]\n\n### Upgrade Instructions\n\n1. Escolha.\n' }]).steps[0];
  const first = ordinary(dir, id, plan());
  const other = mint(dir, { source: 'evolve' }).attempt_id;
  expect(plan().resume_task_id).toBe(first);
  const second = ordinary(dir, other, plan());
  const last = plan();
  recordStep(dir, other, last, 'done');
  resumeStep(dir, other, last.id);
  expect(listTasks(dir).total).toBe(0);
  expect(last.resume_task_id).toBe(second);
}));

test('resume follows ledger order when the older attempt asks the newer question', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const newer = mint(dir, { source: 'evolve' }).attempt_id;
  const first = ordinary(dir, newer, step);
  const second = ordinary(dir, id, { ...step, resume_task_id: first });
  expect(resumeStep(dir, id, step.id)).toMatchObject({ task_id: second });
}));

test('a Retry answer cannot resume a later unanswered deferral in the same attempt', withDir(cwd => {
  const { dir, id, pluginRoot } = fixture(cwd);
  const plan = () => planLedger(dir, [{ plugin: 'hermitd', root: pluginRoot, from: '1.4.51', to: '1.4.52',
    changelog: '## [1.4.52]\n\n### Upgrade Instructions\n\n1. Escolha.\n' }]).steps;
  const step = plan()[0];
  snapshotOperatorFiles(dir, id);
  recordStep(dir, id, step, 'failed');
  const options = ['Retry', 'Skip'];
  const task_id = openStepDecision(dir, id, step.id, 'failure', 'Choose', options);
  appendEvent(dir, id, 'deferred', { step_id: step.id, task_id, options, generation: 1, decision_kind: 'failure' });
  mutateTask(dir, 'answer', task_id, { local: true, reply: 'Retry' }, '');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ answer: 'Retry' });
  const choices = ['A', 'B'];
  recordStep(dir, id, step, 'deferred', { deferred: { options: choices } });
  const pending = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: 'Choose', done: 'Applied', 'waiting-on': 'admin',
    'dedupe-key': `upgrade:${id}:${step.id}`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: choices,
      resume: 'hermit-evolve/deferred-step.md#resume' }),
  }, '') as { id: string };
  appendEvent(dir, id, 'deferred', { step_id: step.id, task_id: pending.id, generation: 1 });
  expect(plan()).toEqual([]);
  expect(() => resumeStep(dir, id, step.id)).toThrow('decision_not_recorded');
  mutateTask(dir, 'answer', pending.id, { local: true, reply: 'B' }, '');
  expect(plan()[0].resume_task_id).toBe(pending.id);
  expect(resumeStep(dir, id, step.id)).toMatchObject({ answer: 'B' });
  recordStep(dir, id, plan()[0], 'done');
  expect(listTasks(dir).total).toBe(0);
}));

test('the relative Resume link from the skill closes the ordinary choice', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  const task = ordinary(dir, id, step, 'deferred-step.md#resume');
  recordStep(dir, id, { ...step, resume_task_id: task }, 'done');
  expect(listTasks(dir).total).toBe(0);
}));

test('finalization asks again after a failed Retry and Skip resolves the task', withDir(cwd => {
  const { dir, id, step } = fixture(cwd);
  fs.writeFileSync(hermit(cwd, 'config.json'), '{"_hermit_versions":{"hermitd":"1.4.51"}}');
  snapshotOperatorFiles(dir, id);
  const finish = () => finalize({ hermitDir: dir, pluginRoot: null, core: step.version, siblings: [], attemptId: id, pendingSteps: [step] });
  expect(finish().errors[0].code).toBe('steps_open');
  expect(chatRetentionDays(dir, step.version)).toBeNull();
  recordStep(dir, id, step, 'failed');
  expect(finish().errors[0].code).toBe('steps_failed');
  expect(chatRetentionDays(dir, step.version)).toBeNull();
  const task = readTasks(dir)[0];
  mutateTask(dir, 'answer', task.id, { local: true, reply: 'Retry' }, '');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ answer: 'Retry' });
  recordStep(dir, id, step, 'failed');
  for (let i = 0; i < 2; i++) expect(finish().errors[0].code).toBe('steps_failed');
  expect(readTasks(dir)).toMatchObject([{ id: task.id, waiting_on: 'admin' }]);
  expect(readReceipt(dir, id).filter(e => e.event === 'deferred').map(e => e.generation)).toEqual([1, 2]);
  mutateTask(dir, 'answer', task.id, { local: true, reply: 'Skip' }, '');
  expect(resumeStep(dir, id, step.id)).toMatchObject({ status: 'skipped' });
  expect(listTasks(dir).total).toBe(0);
  expect(readTasks(dir)[0].body).toContain(': Retry');
  expect(readTasks(dir)[0].body).toContain(': Skip');
}));
