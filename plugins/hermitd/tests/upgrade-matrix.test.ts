import { expect, test } from 'bun:test';
import fs from 'node:fs';
import { buildPlan } from '../scripts/evolve-plan';
import { nextStep, pendingStepWork, recordStep } from '../scripts/evolve-steps';
import { upgradeRun } from '../scripts/upgrade-run';
import { mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger } from '../scripts/lib/upgrade-ledger';
import type { UpgradeStep } from '../scripts/lib/upgrade-steps';
import { sha256 } from '../scripts/lib/hash';
import { installFixture, installKinds } from './helpers/install-fixtures';
import { withDir } from './helpers/workdir';

for (const kind of installKinds) {
  test(`upgrade matrix: ${kind}`, withDir(async project => {
    const { dir, root, list, to, from, operator, prompt, stale } = installFixture(project, kind);
    const id = mint(dir, { source: 'evolve' }).attempt_id;
    const plan = () => buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list });
    const run = () => upgradeRun(dir, id, 'offline', root, list);
    const owned = [operator, prompt].filter(file => fs.existsSync(file));
    const hashes = owned.map(file => sha256(fs.readFileSync(file)));
    const initial = plan();
    expect(initial).toMatchObject({ from, to, errors: [] });
    expect(initial.steps.some((step: UpgradeStep) => step.kind === 'script')).toBe(true);
    if (kind === 'registered sibling') {
      expect(initial.steps).toContainEqual(expect.objectContaining({ plugin: 'hermitd-example', kind: 'prose', tagged_script: true }));
    }

    let result = await run();
    expect(result.needs_model).toBe(true);
    for (let turn = 0; result.needs_model && turn < 100; turn++) {
      const steps = pendingStepWork(dir, plan(), root);
      const next = nextStep(dir, id, steps);
      expect(next).not.toBeNull();
      const step = steps.find(item => item.id === next?.id)!;
      expect(recordStep(dir, id, step, 'skipped')).toBe('skipped');
      result = await run();
    }
    expect(result).toMatchObject({ state: 'finalized', steps_pending: 0 });
    expect(fs.existsSync(stale)).toBe(false);
    expect(owned.map(file => sha256(fs.readFileSync(file)))).toEqual(hashes);
    const ledger = readLedger(dir);
    expect(ledger.filter(row => row.kind === 'script')).toEqual([
      expect.objectContaining({ status: 'done', verify: 'OK' }),
    ]);
    const receipt = readReceipt(dir, id);
    expect(await run()).toEqual(result);
    expect(readReceipt(dir, id)).toEqual(receipt);
    expect(readLedger(dir)).toEqual(ledger);
  }));
}

test('the matrix flags an out-of-scope edit and keeps the bytes for an operator decision', withDir(async project => {
  const { dir, root, list, operator } = installFixture(project, 'customized prompts');
  const id = mint(dir, { source: 'evolve' }).attempt_id;
  await upgradeRun(dir, id, 'offline', root, list);
  const steps = pendingStepWork(dir, buildPlan({ hermitDir: dir, pluginRoot: root, pluginListJsonPath: list }), root);
  const next = nextStep(dir, id, steps)!;
  fs.appendFileSync(operator, 'Unexpected edit.\n');
  expect(recordStep(dir, id, steps.find(step => step.id === next.id)!, 'done')).toBe('failed');
  expect(fs.readFileSync(operator, 'utf8')).toContain('Unexpected edit.');
  expect(readReceipt(dir, id)).toContainEqual(expect.objectContaining({
    event: 'deferred', decision_kind: 'scope', task_id: expect.any(String),
  }));
}));
