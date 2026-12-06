import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, attemptDir, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const payload = {
  agent_type: 'hermitd:evolve-runner',
  agent_id: 'runner-a',
  tool_name: 'SubagentHandback',
  tool_input: { message: 'Ignored content' },
};

function run(cwd: string, stdin = JSON.stringify(payload)) {
  return runScript('evolve-handback-gate.ts', { cwd, stdin });
}

function fixture(cwd: string) {
  const dir = hermit(cwd);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  appendEvent(dir, id, 'stage', { stage: 'evolve_started', state: 'migrating' });
  return { dir, id };
}

test('denies once per runner before a launch id is recorded', withDir(async cwd => {
  const { dir, id } = fixture(cwd);
  const first = await run(cwd);
  expect(first.exitCode).toBe(0);
  const hook = JSON.parse(first.stdout).hookSpecificOutput;
  expect(hook.permissionDecision).toBe('deny');
  expect(hook.permissionDecisionReason).toContain(`upgrade-run --attempt ${id} --context full`);
  const second = await run(cwd);
  expect(second).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  const next = await run(cwd, JSON.stringify({ ...payload, agent_id: 'runner-b' }));
  expect(JSON.parse(next.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  expect(readReceipt(dir, id).filter(row => row.event === 'handback_denied')).toMatchObject([
    { agent_id: payload.agent_id },
    { agent_id: 'runner-b' },
  ]);
}));

test('allows unrelated agents, corrupt input and a terminal attempt', withDir(async cwd => {
  expect((await run(cwd)).stdout).toBe('');
  const { dir, id } = fixture(cwd);
  expect((await run(cwd, JSON.stringify({ ...payload, agent_type: 'hermitd:other' }))).stdout).toBe('');
  expect((await run(cwd, '{')).stdout).toBe('');
  appendEvent(dir, id, 'no_work', { reason: 'up_to_date' });
  expect((await run(cwd)).stdout).toBe('');
  mint(dir, { source: 'update' });
  expect((await run(cwd)).stdout).toBe('');
}));

test('allows when a matching receipt is corrupt', withDir(async cwd => {
  const { dir, id } = fixture(cwd);
  fs.appendFileSync(path.join(attemptDir(dir, id), 'receipt.jsonl'), '{\n');
  expect(await run(cwd)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
}));
