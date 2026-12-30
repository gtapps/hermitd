import path from 'node:path';
import { refreshDockerSnapshots } from './render-docker-templates';
import { applyEvolve, buildPlan, recordPlan, reconcileFinalize } from './evolve-plan';
import { finalize } from './evolve-finalize';
import { closeScopeQuestions, execute, pendingStepWork, recordStep, runScriptStep } from './evolve-steps';
import { hermitDir } from './lib/cc-compat';
import { emitJson, exitError, failJson } from './lib/cli';
import { appendEvent, join, readReceipt, runnerEnd, summary, withLock } from './lib/upgrade-attempt';
import { readLedger } from './lib/upgrade-ledger';

const ownRoot = path.resolve(import.meta.dir, '..');
export type UpgradeContext = 'pre-build' | 'offline' | 'full';

export function upgradeRun(dir: string, id: string, context: UpgradeContext, pluginRoot = ownRoot, pluginListJsonPath?: string) {
  return withLock(dir, 'upgrade-run', async () => {
    if (!join(dir, id)) throw new Error('unknown_attempt');
    let receipt = readReceipt(dir, id);
    const result = (pending = 0, needsModel = false, state?: string) => {
      const row = summary(dir, id);
      return {
        attempt_id: id, state: state ?? row.state, needs_model: needsModel,
        steps_pending: pending, finalized: row.finalized,
      };
    };
    const end = runnerEnd(receipt);
    if (end === 'finalized' || end === 'no_work') return result(0, false, 'finalized');

    if (context !== 'pre-build') closeScopeQuestions(dir, id);
    const plan = buildPlan({ hermitDir: dir, pluginRoot, pluginListJsonPath });
    // A private copy on each side of the upgrade, and a commit in the agent's own folder, so an operator can see what it changed. Never blocks it.
    const save = async (message: string) => {
      const saved = await execute(dir, ownRoot, ['backup', 'run', '--message', message]);
      let error: string | undefined;
      try { const out = JSON.parse(saved.output); error = out.last_error ?? out.error; } catch { error = 'backup_failed'; }
      if (error && !readReceipt(dir, id).some(event => event.event === 'note' && event.source === 'backup')) appendEvent(dir, id, 'note', {
        source: 'backup', operator_action: false, host_command: false,
        text: `The agent's files were not all saved around this upgrade: ${error}. The nightly run tries again.`,
      });
    };
    const versions = `from ${plan.from} to ${plan.to}`;
    const saveBefore = async () => {
      if (!readReceipt(dir, id).some(event => event.event === 'apply')) await save(`Before the upgrade ${versions}`);
    };
    if (context !== 'pre-build' && reconcileFinalize(dir, id, pluginRoot, plan)) {
      return result(0, false, plan.blocked ? 'blocked' : 'finalized');
    }
    if (context === 'pre-build') {
      // This pass can run in the old container. Leave the attempt open until the
      // updater checks the candidate image. Offline and full passes still enforce the floor.
      if (plan.blocked === 'bun_below_floor' && !plan.errors.length && !plan.loaded_core_unpinned && !plan.loaded_core_older_than_applied) {
        return result(plan.steps.length, plan.needs_model);
      }
      if (plan.errors.length || plan.blocked || plan.loaded_core_unpinned || plan.loaded_core_older_than_applied) {
        recordPlan(dir, id, plan);
        return result(0, false, 'blocked');
      }
      if (!receipt.some(event => event.event === 'stage' && event.stage === 'pass_done')) {
        if (plan.docker_entrypoint && plan.docker_entrypoint.class !== 'unmodified') {
          appendEvent(dir, id, 'deploy_pending', { reason: 'entrypoint_customized', detail: plan.docker_entrypoint.class });
        } else if (plan.docker_entrypoint) {
          await saveBefore();
          const applied = applyEvolve(dir, pluginRoot, pluginListJsonPath, plan, 'entrypoint');
          appendEvent(dir, id, 'apply', { ...applied, only: 'entrypoint' });
        }
        appendEvent(dir, id, 'stage', { stage: 'pass_done', state: 'updating' });
      }
      return result(plan.steps.length, plan.needs_model);
    }
    recordPlan(dir, id, plan);
    if (plan.blocked) return result(0, false, 'blocked');
    if (!plan.work_pending) return result(0, false, 'finalized');

    if (!plan.up_to_date) {
      receipt = readReceipt(dir, id);
      if (!receipt.some(event => event.event === 'apply' && event.only !== 'entrypoint')) {
        await saveBefore();
        const applied = applyEvolve(dir, pluginRoot, pluginListJsonPath, plan);
        appendEvent(dir, id, 'apply', { ...applied });
      }
      if (!receipt.some(event => event.event === 'render' && event.status !== 'failed')) {
        let rendered;
        try {
          rendered = refreshDockerSnapshots(path.dirname(dir));
        } catch (error) {
          appendEvent(dir, id, 'render', { status: 'failed', reason: error instanceof Error ? error.message : String(error) });
          throw error;
        }
        if (rendered) appendEvent(dir, id, 'render', rendered);
        if (rendered?.reason) appendEvent(dir, id, 'note', {
          source: 'docker', host_command: true, operator_action: false,
          text: rendered.reason === 'newer_renderer'
            ? 'Docker snapshots use a newer renderer. Update the host plugin.'
            : 'Docker snapshots left unchanged. To migrate custom files, use hermitd setup docker-customize on the host.',
        });
      }
    }
    const steps = pendingStepWork(dir, plan, pluginRoot);
    const finalizeRun = () => finalize({
      hermitDir: dir, pluginRoot, core: plan.to, attemptId: id, pendingSteps: steps,
      siblings: plan.siblings.filter((sibling: { up_to_date: boolean }) => !sibling.up_to_date)
        .map((sibling: { name: string; to: string }) => ({ name: sibling.name, version: sibling.to })),
    });

    for (const [index, step] of steps.entries()) {
      if (readLedger(dir).findLast(row => row.step_id === step.id)?.status === 'failed') {
        finalizeRun();
        return result(steps.length - index, false, 'blocked');
      }
      if (step.marker === 'operator_action') {
        appendEvent(dir, id, 'note', {
          source: `${step.plugin}@${step.version}`, text: step.text,
          operator_action: true, host_command: /\b(?:hermitd (?:update|restart|approve)|claude update)\b/.test(step.text),
        });
        recordStep(dir, id, step, 'done', { touched: [] });
        continue;
      }
      if (step.kind !== 'script') return result(steps.length - index, true, 'migrating');
      const outcome = await runScriptStep(dir, id, step, pluginRoot);
      if (outcome.status === 'prose') return result(steps.length - index, true, 'migrating');
      if (outcome.status === 'failed') {
        finalizeRun();
        return result(steps.length - index, false, 'blocked');
      }
    }
    const finalized = finalizeRun();
    if (finalized.ok) await save(`Upgrade ${versions}`);
    return result(0, false, finalized.ok ? 'finalized' : 'blocked');
  }, { attemptId: id, refreshMs: 30_000 });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const id = args[args.indexOf('--attempt') + 1];
  const context = args[args.indexOf('--context') + 1] as UpgradeContext;
  if (args.length !== 4 || !args.includes('--attempt') || !args.includes('--context') ||
      !id || !['pre-build', 'offline', 'full'].includes(context)) exitError('usage');
  try { emitJson(await upgradeRun(hermitDir(), id, context)); }
  catch (error) { failJson(error, 'upgrade_run_failed'); }
}
