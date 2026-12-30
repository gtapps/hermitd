import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendEvent, attemptDir, claimStep, current, join, listAttempts, mint, readReceipt,
  releaseClaim, runnerEnd, stalled, updateAttempt, upgradeRoot, withLock,
} from '../scripts/lib/upgrade-attempt';
import { auditScope, snapshotOperatorFiles, startStep } from '../scripts/lib/upgrade-scope';
import { readLedger, recordLedgerRow } from '../scripts/lib/upgrade-ledger';
import { recordStep, resumeStep } from '../scripts/evolve-steps';
import { mutateTask } from '../scripts/lib/tasks';
import { runBash, runScript, SCRIPTS_DIR } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

test('mint records the actor, attempt and receipt with private modes', withDir((cwd) => {
  const dir = hermit(cwd);
  const requested_by = { kind: 'agent:self', id: 'resident' } as const;
  const attempt = mint(dir, { source: 'update', requested_by });
  expect(attempt.attempt_id).toMatch(/^U-\d{8}T\d{6}Z-[a-f0-9]{4}$/);
  expect(attempt.state).toBe('awaiting_confirmation');
  expect(join(dir, attempt.attempt_id)).toEqual(attempt);
  expect(current(dir)).toBeFalsy();
  appendEvent(dir, attempt.attempt_id, 'stage', { stage: 'confirmed', state: 'updating' });
  expect(current(dir)?.attempt_id).toBe(attempt.attempt_id);
  const folder = attemptDir(dir, attempt.attempt_id);
  const root = upgradeRoot(dir);
  const mode = (file: string) => fs.statSync(file).mode & 0o777;
  for (const dir of [root, path.dirname(folder), folder]) expect(mode(dir)).toBe(0o700);
  for (const file of [path.join(root, 'current.json'), path.join(folder, 'attempt.json'), path.join(folder, 'receipt.jsonl')]) {
    expect(mode(file)).toBe(0o600);
  }
  expect(readReceipt(dir, attempt.attempt_id)[0]).toMatchObject({ event: 'attempt_started', requested_by });
  expect(join(dir, '../foreign')).toBeNull();
}));

test('runner outcomes come from the receipt, including an intent-only interruption', withDir((cwd) => {
  const dir = hermit(cwd);
  const result = (id: string) => runnerEnd(readReceipt(dir, id));
  expect(result('U-20261206T000000Z-0000')).toBe('none');
  for (const outcome of ['finalized', 'blocked', 'no_work'] as const) {
    const { attempt_id: id } = mint(dir, { source: 'evolve' });
    expect(result(id)).toBe('none');
    appendEvent(dir, id, 'finalize_started', { requested: '1.4.52', from: '1.4.51' });
    expect(result(id)).toBe('partial');
    appendEvent(dir, id, outcome);
    appendEvent(dir, id, 'reported');
    expect(result(id)).toBe(outcome);
  }
}));

test('a requested quiet restart keeps the attempt open until the next boot', withDir(cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  appendEvent(dir, id, 'restart_requested', { boot_id: null });
  appendEvent(dir, id, 'finalized');
  expect(join(dir, id)?.state).toBe('migrating');
  appendEvent(dir, id, 'stage', { stage: 'second_restart' });
  expect(join(dir, id)?.state).toBe('finalized');
}));

test('a dropped restart closes an attempt whose runner already finalized, but not a partial one', withDir(cwd => {
  const dir = hermit(cwd);
  const { attempt_id: done } = mint(dir, { source: 'evolve' });
  appendEvent(dir, done, 'restart_requested', { boot_id: null });
  appendEvent(dir, done, 'finalized');
  appendEvent(dir, done, 'restart_dropped', { reason: 'evolve_pending' });
  expect(join(dir, done)?.state).toBe('finalized');
  expect(stalled(dir, join(dir, done)!, Date.now() + 2 * 60 * 60_000)).toBe(false);
  const { attempt_id: partial } = mint(dir, { source: 'evolve' });
  appendEvent(dir, partial, 'finalize_started', { requested: '1.4.52', from: '1.4.51' });
  appendEvent(dir, partial, 'restart_dropped', { reason: 'evolve_pending' });
  expect(join(dir, partial)?.state).toBe('migrating');
}));

test('a declined update leaves the open attempt current', withDir(cwd => {
  const dir = hermit(cwd);
  const { attempt_id: open } = mint(dir, { source: 'evolve' });
  appendEvent(dir, open, 'stage', { stage: 'evolve_started', state: 'migrating' });
  const { attempt_id: declined } = mint(dir, { source: 'update' });
  appendEvent(dir, declined, 'cancelled', { reason: 'declined' });
  expect(current(dir)?.attempt_id).toBe(open);
  expect(join(dir, declined)?.state).toBe('cancelled');
}));

test('fresh leases block other acquisition and stale leases are replaced', withDir((cwd) => {
  const dir = hermit(cwd);
  const { attempt_id } = mint(dir, { source: 'evolve' });
  const file = path.join(upgradeRoot(dir), 'upgrade.lock');
  const held = { attempt_id, pid: process.pid, refreshed_at: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(held), { mode: 0o600 });
  expect(() => withLock(dir, 'refresh', () => {})).toThrow('upgrade_locked');
  fs.writeFileSync(file, JSON.stringify({ ...held, refreshed_at: new Date(Date.now() - 121_000).toISOString() }));
  withLock(dir, 'refresh', () => {
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ attempt_id, verb: 'refresh' });
  });
  expect(fs.existsSync(file)).toBe(false);
}));

test('an asynchronous holder refreshes its lease before releasing it', withDir(async (cwd) => {
  const dir = hermit(cwd);
  mint(dir, { source: 'evolve' });
  const file = path.join(upgradeRoot(dir), 'upgrade.lock');
  const readStamp = () => JSON.parse(fs.readFileSync(file, 'utf8')).refreshed_at as string;
  await withLock(dir, 'long', async () => {
    const initial = readStamp();
    // Concurrent synchronous tests in this file can block the event loop for
    // over a second on slow runners, so wait on the stamp, not a wall clock.
    // A broken refresh fails on the test timeout.
    while (readStamp() <= initial) await Bun.sleep(5);
  }, { refreshMs: 10 });
  expect(fs.existsSync(file)).toBe(false);
}));

test('fresh claims prevent a stalled verdict until they expire', withDir((cwd) => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'update' });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  const start = Date.now();
  expect(claimStep(dir, id, 'one', 'agent:a', start)?.step_id).toBe('one');
  expect(claimStep(dir, id, 'one', 'agent:b', start + 60_000)).toBeNull();
  const afterExpiry = start + 31 * 60_000;
  expect(claimStep(dir, id, 'two', 'agent:b', afterExpiry)?.step_id).toBe('two');
  const updated = current(dir)!;
  const past = new Date(start - 61 * 60_000).toISOString();
  expect(stalled(dir, { ...updated, updated_at: past }, afterExpiry)).toBe(false);
  releaseClaim(dir, id, 'agent:b');
  expect(stalled(dir, { ...current(dir)!, updated_at: past }, afterExpiry)).toBe(true);
  appendEvent(dir, id, 'cancelled');
  expect(stalled(dir, { ...current(dir)!, updated_at: past }, afterExpiry)).toBe(false);
}));

test('mint retries only generated ID collisions and leaves the taken attempt intact', withDir((cwd) => {
  const dir = hermit(cwd);
  const taken = 'U-20261223T232121Z-93c9';
  const fresh = 'U-20261223T232121Z-93ca';
  const ids = [taken, taken, fresh];
  const generate = () => ids.shift()!;
  const original = mint(dir, { source: 'evolve' }, generate);
  const receipt = readReceipt(dir, taken);
  const next = mint(dir, { source: 'evolve' }, generate);
  expect(next.attempt_id).toBe(fresh);
  expect(readReceipt(dir, fresh)[0]?.attempt_id).toBe(fresh);
  expect(() => mint(dir, { source: 'update', id: taken })).toThrow('EEXIST');
  expect(() => mint(dir, { source: 'update' }, () => taken)).toThrow('upgrade_attempt_id_exhausted');
  expect(join(dir, taken)).toEqual(original);
  expect(readReceipt(dir, taken)).toEqual(receipt);
  expect(current(dir)).toEqual(next);
}));

test('retention trims attempt folders and old snapshots of earlier terminal attempts', withDir((cwd) => {
  const dir = hermit(cwd);
  const oldest = mint(dir, { source: 'evolve' });
  updateAttempt(dir, oldest.attempt_id, attempt => { attempt.created_at = '2020-01-01T00:00:00Z'; });
  const pastTerminal = (number: number) => {
    const stamp = `2020-01-0${number}T00:00:00Z`;
    const { attempt_id } = mint(dir, { source: 'evolve' });
    appendEvent(dir, attempt_id, 'finalized');
    const folder = attemptDir(dir, attempt_id);
    const file = path.join(folder, 'attempt.json');
    fs.writeFileSync(file, JSON.stringify({ ...join(dir, attempt_id), created_at: stamp, updated_at: stamp }));
    for (const name of ['before', 'last', 'violations', 'steps', 'copies']) fs.mkdirSync(path.join(folder, name));
    return folder;
  };
  const earlier = pastTerminal(2);
  const latest = pastTerminal(3);
  mint(dir, { source: 'evolve' });
  expect(fs.existsSync(path.join(earlier, 'before'))).toBe(false);
  expect(fs.existsSync(path.join(earlier, 'last'))).toBe(false);
  expect(fs.existsSync(path.join(earlier, 'steps'))).toBe(false);
  expect(fs.existsSync(path.join(earlier, 'copies'))).toBe(false);
  expect(fs.existsSync(path.join(earlier, 'violations'))).toBe(false);
  expect(fs.existsSync(path.join(latest, 'before'))).toBe(true);
  expect(fs.existsSync(path.join(latest, 'last'))).toBe(true);
  for (let i = 0; i < 17; i++) mint(dir, { source: 'evolve' });
  expect(listAttempts(dir)).toHaveLength(20);
  expect(join(dir, oldest.attempt_id)).toBeNull();
}));

test('dispatcher exposes upgrade-attempt and summary bounds its notes', withDir(async (cwd) => {
  const env = { CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(cwd, 'profile-')) };
  const run = (...args: string[]) =>
    runBash(path.join(SCRIPTS_DIR, 'hermitd-exec.sh'), { cwd, env, args: ['upgrade-attempt', ...args] });
  const result = await run('mint', '--source', 'update', '--actor', 'operator:terminal');
  expect(result.exitCode).toBe(0);
  const id = JSON.parse(result.stdout).attempt_id as string;
  expect(JSON.parse((await run('show', id)).stdout)).toMatchObject({
    attempt_id: id, requested_by: { kind: 'operator:terminal', id: null }, source: 'update',
  });
  const stage = await run('event', id, 'stage', '{"stage":"confirmed","state":"updating"}');
  expect(stage.exitCode).toBe(0);
  expect((await run('note', id, JSON.stringify({
    source: 'hermitd@1.4.52', text: 'a'.repeat(1600), operator_action: true, host_command: false,
  }))).exitCode).toBe(0);
  expect((await run('defer', id, '{"instruction":"Select an option","options":["Yes","No"]}')).exitCode).toBe(0);
  expect((await run('finding', id, '{"subject":"old","replacement":"new","hits":1}')).exitCode).toBe(0);
  const summary = await run('summary', '--json');
  expect(summary.exitCode).toBe(0);
  const parsed = JSON.parse(summary.stdout);
  expect(parsed).toMatchObject({
    attempt_id: id, stage: 'confirmed', state: 'updating', runner_end: 'partial',
    last_event: 'finding', deploy_pending: false, finalized: null,
  });
  expect(parsed.notes[0].text).toHaveLength(1200);
  expect(parsed.deferred[0].options).toEqual(['Yes', 'No']);
  expect(parsed.findings[0].hits).toBe(1);
  expect((await run('event', id, 'arbitrary')).exitCode).toBe(1);
}));

test('summary JSON reports the latest bounded stop and clears a failure after finalizing', withDir(async cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'update' });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  const env = { CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(cwd, 'profile-')) };
  const readSummary = async () => {
    const r = await runBash(path.join(SCRIPTS_DIR, 'hermitd-exec.sh'), { cwd, env, args: ['upgrade-attempt', 'summary', '--json'] });
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  appendEvent(dir, id, 'blocked', { reason: 'plan_error' });
  appendEvent(dir, id, 'blocked', { reason: 'loaded_core_unpinned', detail: 'x'.repeat(1600) });
  appendEvent(dir, id, 'note', { text: 'Follow-up' });
  expect(await readSummary()).toMatchObject({ state: 'blocked', reason: 'loaded_core_unpinned', detail: 'x'.repeat(1200) });
  appendEvent(dir, id, 'failed', { reason: 'offline_upgrade_failed', detail: 'exit 1' });
  expect(await readSummary()).toMatchObject({ state: 'failed', reason: 'offline_upgrade_failed', detail: 'exit 1' });
  appendEvent(dir, id, 'finalized');
  expect(await readSummary()).toMatchObject({ state: 'finalized', reason: null, detail: null });
}));

test('restore keeps newer edits, protects the config and lists the operator rules for Edit', withDir(async cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const fixtures = ['resident-prompt.md', 'helper-prompt.md', 'INSTRUCTIONS.md', 'config.json'];
  for (const name of fixtures) fs.writeFileSync(hermit(cwd, name), 'before');
  const step = 'hermitd@1.4.52#1';
  startStep(dir, id, step);
  for (const name of fixtures) fs.writeFileSync(hermit(cwd, name), 'upgraded');
  const scope = auditScope(dir, id, step, fixtures.map(name => '.hermit/' + name), 'prose');
  recordLedgerRow(dir, { step_id: step, kind: 'prose', status: 'done', hash: 'fixture', attempt_id: id, touched: scope.touched, at: new Date().toISOString() });
  fs.writeFileSync(hermit(cwd, 'helper-prompt.md'), 'new operator edit');
  const env = { CLAUDE_CONFIG_DIR: fs.mkdtempSync(path.join(cwd, 'profile-')) };
  const run = () => runBash(path.join(SCRIPTS_DIR, 'hermitd-exec.sh'), { cwd, env, args: ['upgrade-attempt', 'restore', id] });
  const result = await run();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    files: ['.hermit/resident-prompt.md'], skipped: ['.hermit/helper-prompt.md'],
    operator_edits: [{ file: '.hermit/INSTRUCTIONS.md', source: path.join(attemptDir(dir, id), 'before/.hermit/INSTRUCTIONS.md') }],
  });
  const read = (file: string) => fs.readFileSync(hermit(cwd, file), 'utf8');
  expect(read('resident-prompt.md')).toBe('before');
  expect(read('helper-prompt.md')).toBe('new operator edit');
  expect(read('INSTRUCTIONS.md')).toBe('upgraded');
  expect(read('config.json')).toBe('upgraded');
  expect(readLedger(dir).at(-1)?.status).toBe('reverted');
  expect(join(dir, id)?.state).toBe('restored');
  expect((await run()).stdout).toBe(result.stdout);
  expect(readReceipt(dir, id).filter(event => event.event === 'restored')).toHaveLength(1);
}));

test('the one-day verdict keeps stdout in claim grammar and records boot-current facts once', withDir(async cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  fs.writeFileSync(hermit(cwd, 'config.json'), '{"_hermit_versions":{"hermitd":"1.4.52"}}');
  fs.writeFileSync(hermit(cwd, 'state/.boot-id'), 'this-boot');
  fs.writeFileSync(hermit(cwd, 'state/harness-mod-loaded.json'), '{"version":"1.4.51","boot_id":"this-boot"}');
  appendEvent(dir, id, 'finalized');
  const args = ['upgrade-attempt', 'verdict', id, '--since', '2000-01-01T00:00:00Z'];
  const run = () => runBash(path.join(SCRIPTS_DIR, 'hermitd-exec.sh'), { cwd, args });
  const result = await run();
  expect(result.stdout.trim()).toMatch(/^FAIL .*loaded_version/);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('Loaded: 1.4.51. Applied: 1.4.52.');
  expect((await run()).stdout).toBe(result.stdout);
  const health = readReceipt(dir, id).filter(event => event.event === 'health');
  expect(health).toMatchObject([{ result: 'unhealthy', checks: { loaded: { loaded: '1.4.51', applied: '1.4.52' } } }]);
  expect(join(dir, id)?.state).toBe('unhealthy');
}));

test('a project under a symlinked parent folder records and snapshots, but a symlinked state folder is refused', withDir(cwd => {
  const real = path.join(cwd, 'real');
  fs.mkdirSync(path.join(real, 'project', '.hermit', 'state'), { recursive: true });
  fs.symlinkSync(real, path.join(cwd, 'linked'));
  const dir = path.join(cwd, 'linked', 'project', '.hermit');
  fs.writeFileSync(path.join(dir, 'INSTRUCTIONS.md'), 'operator rules');
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotOperatorFiles(dir, id), 'manifest.json'), 'utf8'));
  expect(Object.keys(manifest)).toContain('.hermit/INSTRUCTIONS.md');

  fs.mkdirSync(path.join(cwd, 'elsewhere', 'state'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'other'));
  fs.symlinkSync(path.join(cwd, 'elsewhere'), path.join(cwd, 'other', '.hermit'));
  expect(() => mint(path.join(cwd, 'other', '.hermit'), { source: 'evolve' })).toThrow('unsafe_upgrade_root');
}));

test('a restart reported after a no-work run keeps the update closed', withDir(cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'update' });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  appendEvent(dir, id, 'stage', { stage: 'pass_done', state: 'updating' });
  appendEvent(dir, id, 'no_work', { reason: 'up_to_date' });
  appendEvent(dir, id, 'stage', { stage: 'restarted', state: 'restarting' });
  const attempt = join(dir, id)!;
  expect(attempt.state).toBe('finalized');
  expect(attempt.stages.restarted).toBeTruthy();
}));

test('a deferred health result is checked again instead of reused', withDir(async cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  fs.writeFileSync(hermit(cwd, 'config.json'), '{"_hermit_versions":{"hermitd":"1.4.52"}}');
  appendEvent(dir, id, 'finalized');
  appendEvent(dir, id, 'health', { result: 'deferred', verdict: 'OK', checks: { loaded: { loaded: null, applied: null }, routines: { status: 'skip' }, doctor: 'OK' } });
  const args = ['upgrade-attempt', 'verdict', id, '--since', '2000-01-01T00:00:00Z'];
  const result = await runBash(path.join(SCRIPTS_DIR, 'hermitd-exec.sh'), { cwd, args });
  expect(result.stdout.trim()).not.toBe('OK');
  expect(result.exitCode).toBe(1);
  expect(readReceipt(dir, id).filter(event => event.event === 'health')).toHaveLength(2);
}));

test('a deferral that names no usable task is refused, and the one the upgrade skill shows finds its answer', withDir(async cwd => {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const run = async (...args: string[]) => JSON.parse((await runScript('upgrade-attempt.ts', { cwd, args, env: { AGENT_DIR: dir } })).stdout);
  const link = (fields: object) => run('event', id, 'deferred', JSON.stringify(fields));
  const step = { id: 'hermitd@1.5.0#3', kind: 'prose' as const, plugin: 'hermitd', version: '1.5.0', text: 'Step', hash: 'hash', touches: [], plugin_root: cwd };
  const options = ['Aplicar', 'Saltar'];
  snapshotOperatorFiles(dir, id);
  recordStep(dir, id, step, 'deferred', { deferred: { options } });
  const { id: task_id } = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: 'Escolha', done: 'Aplicado', 'waiting-on': 'admin', 'dedupe-key': `upgrade:${id}:${step.id}`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options, resume: 'hermit-evolve/deferred-step.md#resume' }),
  }, '') as { id: string };
  const before = readReceipt(dir, id);
  expect(await link({ step_id: step.id, task: task_id })).toEqual({ error: 'missing_field:task_id' });
  expect(await run('defer', id, JSON.stringify({ step_id: step.id, task: task_id }))).toEqual({ error: 'missing_field:task_id' });
  expect(await link({ task_id })).toEqual({ error: 'missing_field:step_id' });
  expect(await link({ step_id: 'hermitd@1.5.0#9', task_id })).toEqual({ error: 'unknown_step' });
  expect(await link({ step_id: step.id, task_id: 'T-missing' })).toEqual({ error: 'unknown_decision' });
  const { id: answered } = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: 'Antiga', done: 'Aplicado', 'waiting-on': 'admin',
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options }),
  }, '') as { id: string };
  mutateTask(dir, 'answer', answered, { local: true, reply: options[0] }, '');
  expect(await link({ step_id: step.id, task_id: answered })).toEqual({ error: 'already_answered' });
  expect(await link({ step_id: step.id, task_id, generation: 2 })).toEqual({ error: 'wrong_generation' });
  expect(await link({ step_id: step.id, task_id, options: ['Other', 'Words'] })).toEqual({ error: 'decision_not_linked' });
  expect(readReceipt(dir, id)).toEqual(before);

  const skill = fs.readFileSync(path.join(SCRIPTS_DIR, '../skills/hermit-evolve/SKILL.md'), 'utf8');
  const shown = /upgrade-attempt event <attempt-id> deferred '(\{.*?\})'/.exec(skill)![1];
  expect(await link(JSON.parse(shown.replace('<step-id>', step.id).replace('<T-id>', task_id)))).toMatchObject({ event: 'deferred', task_id });
  mutateTask(dir, 'answer', task_id, { local: true, reply: options[0] }, '');
  expect(await link({ step_id: step.id, task_id, generation: 1 })).toMatchObject({ event: 'deferred' });
  expect(resumeStep(dir, id, step.id)).toMatchObject({ answer: options[0] });

  // An entry that is no ledger step links without one, and does not hide a step id left out for a step.
  expect(await run('defer', id, '{"instruction":"Choose","options":["Yes","No"]}')).toMatchObject({ event: 'deferred' });
  expect(await link({ task_id })).toEqual({ error: 'missing_field:step_id' });
  const { id: other } = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: 'Choose', done: 'Done', 'waiting-on': 'admin', 'dedupe-key': `upgrade:${id}:choose`,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, options: ['Yes', 'No'] }),
  }, '') as { id: string };
  expect(await link({ task: other })).toEqual({ error: 'missing_field:task_id' });
  expect(await link({ task_id: other, generation: 1 })).toMatchObject({ event: 'deferred', task_id: other });
}));
