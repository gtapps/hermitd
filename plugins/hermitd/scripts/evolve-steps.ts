import path from 'node:path';
import { protectedMutation } from './settings-gate';
import { buildPlan, resolveChangelogRoot, type ClassifiedFile } from './evolve-plan';
import { hermitDir } from './lib/cc-compat';
import { emitJson, exitError, failJson } from './lib/cli';
import { closeAnsweredTask, decodeDecision, readTasks } from './lib/tasks';
import {
  actorName, appendEvent, CLAIM_STALE_MS, claimStep, join, listAttempts, readReceipt, releaseClaim, withLock,
  type ReceiptEvent,
} from './lib/upgrade-attempt';
import { STEP_STATUSES, openStepDecision, latestLedgerRows, readLedger, recordLedgerRow, recordedAnswer, type LedgerRow, type PendingStep, type StepStatus } from './lib/upgrade-ledger';
import { stepArgv } from './lib/upgrade-steps';
import { auditScope, resolveScope, snapshotOperatorFiles } from './lib/upgrade-scope';
import { sha256 } from './lib/hash';

const ownRoot = path.resolve(import.meta.dir, '..');
const REFRESH_MS = 30_000;

export function pendingStepWork(dir: string, plan: ReturnType<typeof buildPlan>, pluginRoot: string): PendingStep[] {
  const steps = [...plan.steps] as PendingStep[];
  const latest = latestLedgerRows(dir);
  const add = (name: string, text: string) => {
    const id = `hermitd@${plan.to}#${name}`;
    const status = latest.get(id)?.status;
    if (status && status !== 'failed') return;
    steps.push({ id, plugin: 'hermitd', version: plan.to, kind: 'prose', text, hash: sha256(text), touches: [], plugin_root: pluginRoot });
  };
  if (!plan.up_to_date && plan.docker_entrypoint && plan.docker_entrypoint.class !== 'unmodified') {
    add('docker-entrypoint', 'Follow reference.md Step 5c for this entrypoint: ' + JSON.stringify(plan.docker_entrypoint));
  }
  if (!plan.up_to_date) {
    const kept = plan.bin_changed.filter((entry: ClassifiedFile) => entry.class === 'customized-kept');
    if (kept.length) add('remaining-files', 'Follow reference.md Steps 5a and 5b for the customized files: ' + JSON.stringify(kept));
  }
  if (plan.messages_pending) add('messages', 'Translate pending operator notices using reference.md Step 8b.');
  return steps;
}

type Deferral = { instruction?: string; options: string[]; skipped?: string; task_id?: string; generation?: number };
type ExecResult = { exit_code: number; output: string; ok: boolean };
function stepTouches(dir: string, id: string, step: PendingStep): string[] {
  if (step.id.endsWith('#docker-entrypoint')) return [...step.touches, 'docker-entrypoint.hermit-local.sh'];
  if (step.marker !== 'leftover_check') return step.touches;
  const files = readReceipt(dir, id).filter(event => event.event === 'finding')
    .flatMap(event => Array.isArray(event.examples) ? event.examples : [])
    .flatMap(example => typeof example === 'string' ? [example.replace(/:\d+$/, '')]
      : typeof example?.file === 'string' ? [example.file] : []);
  return [...new Set([...step.touches, ...files])];
}

function attemptActor(dir: string, id: string): string {
  const attempt = join(dir, id);
  if (!attempt) throw new Error('unknown_attempt');
  return actorName(attempt.requested_by);
}

function refreshClaim(dir: string, id: string): void {
  const attempt = join(dir, id);
  if (attempt?.claim && Date.now() - Date.parse(attempt.claim.refreshed_at) <= CLAIM_STALE_MS) {
    claimStep(dir, id, attempt.claim.step_id, attemptActor(dir, id));
  }
}

function quotedArg(arg: string): string {
  return /^[\w./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

function mustAsk(argv: string[], project: string): boolean {
  const [verb, file] = argv;
  if (verb === 'task' && (['answer', 'decide', 'dismiss'].includes(file) || argv.includes('--local'))) return true;
  // Pinning the scripts and mods already configured is the migration; any other save goes through the session's gate.
  if (verb === 'script-save' || verb === 'mod-install') return file !== 'pin-existing';
  if (verb !== 'settings-edit') return false;
  if (!file || path.resolve(project, file) !== path.join(project, '.hermit', 'config.json')) throw new Error('foreign_config_file');
  const command = ['.hermit/bin/hermitd-run', ...argv].map(quotedArg).join(' ');
  return !!protectedMutation(command, project, () => ({ kind: 'unknown' }), '');
}

export function scriptDisposition(project: string, step: PendingStep): 'script' | 'prose' {
  if (step.kind !== 'script') return 'prose';
  const run = stepArgv(step.run ?? '');
  const verify = stepArgv(step.verify ?? '');
  return mustAsk(run, project) || mustAsk(verify, project) ? 'prose' : 'script';
}

async function execute(dir: string, pluginRoot: string, argv: string[]): Promise<ExecResult> {
  const [verb, ...args] = argv;
  const proc = Bun.spawn([process.execPath, path.join(pluginRoot, 'scripts', verb + '.ts'), ...args], {
    cwd: path.dirname(dir), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    env: { ...process.env, AGENT_DIR: dir, CLAUDE_PLUGIN_ROOT: pluginRoot },
  });
  const [raw, exit_code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const output = raw.trim();
  let refused = false;
  try {
    const verdict = JSON.parse(output);
    refused = !!verdict?.error || ['pending', 'refused', 'failed', 'blocked'].includes(verdict?.status);
  } catch { refused = /^(?:FAIL|REFUSED)(?:\s|$)/.test(output); }
  return { exit_code, output: output.slice(0, 1000), ok: exit_code === 0 && !refused };
}

const unresolved = (row: LedgerRow) => row.status === 'failed' || row.status === 'deferred';

// A receipt follows its ledger write. Pair repeated outcomes in append order,
// declining incomplete histories (including rollback rows without a receipt).
function stepReceipt(rows: LedgerRow[], row: LedgerRow, events: ReceiptEvent[]) {
  const peers = rows.filter(r => r.attempt_id === row.attempt_id && r.hash === row.hash && r.status === row.status);
  const receipts = events.filter(e => e.event === 'step' && e.hash === row.hash && e.status === row.status);
  const receipt = receipts[peers.indexOf(row)];
  return peers.length === receipts.length && receipt?.ts >= row.at ? receipt : undefined;
}

function resolveDecisionTasks(dir: string, rows: LedgerRow[]) {
  const end = rows.at(-1)!;
  const prior = rows.slice(0, -1);
  const sequence = prior.slice(prior.findLastIndex(r => !unresolved(r) || r.hash !== end.hash) + 1);
  if (!sequence.length) return;
  const receipts = new Map(listAttempts(dir).map(({ attempt_id }) => [
    attempt_id, readReceipt(dir, attempt_id).filter(e => e.step_id === end.step_id),
  ]));
  const terminal = stepReceipt(rows, end, receipts.get(end.attempt_id) ?? []);
  if (!terminal) return;

  const links: ReceiptEvent[] = [];
  const appliedAt = new Map<ReceiptEvent, string>();
  for (const [position, row] of sequence.entries()) {
    const events = receipts.get(row.attempt_id) ?? [];
    const step = stepReceipt(rows, row, events);
    if (!step) continue;
    const index = events.indexOf(step);
    const initial = events[index - 1];
    if (initial?.event !== 'deferred' || !(initial.ts <= row.at)) continue;
    if (row.status === 'failed' && initial.decision_kind === 'scope') {
      // A later audit may have restored entirely different files. Older
      // receipts lack a task id, so require the immediately preceding audit
      // and its files in the terminal write.
      const audit = events[index - 2];
      const legacy = terminal.scope_task_id === undefined && row === prior.at(-1) &&
        audit?.event === 'scope_violation' && Array.isArray(audit.files) && audit.files.length &&
        audit.files.every(file => end.touched.includes(file));
      if (end.status !== 'skipped' && (legacy || terminal.scope_task_id === initial.task_id)) links.push(initial);
    }
    if (row.status !== 'deferred' || initial.decision_kind !== undefined) continue;

    // The task can be opened after the instruction was recorded.
    const candidates = [initial];
    for (let i = index + 1; i < events.length; i++) {
      const event = events[i];
      if (event.event === 'step' || event.event === 'step_started' || event.ts > end.at) break;
      if (event.event === 'deferred' && event.decision_kind === undefined) candidates.push(event);
    }
    const linked = candidates.filter(e => e.task_id);
    if (new Set(linked.map(e => JSON.stringify([e.task_id, e.generation]))).size === 1 &&
        linked.every(e => !e.options || JSON.stringify(e.options) === JSON.stringify(initial.options))) {
      const link: ReceiptEvent = { ...linked[0], options: initial.options };
      links.push(link);
      // The next application can itself defer for a different question.
      const next = sequence[position + 1] ?? end;
      const application = stepReceipt(rows, next, receipts.get(next.attempt_id) ?? []);
      if (application && (!application.resume_task_id || application.resume_task_id === link.task_id)) {
        appliedAt.set(link, next.at);
      }
    }
  }
  // Finalization can ask about another attempt's failure. Attribute the
  // question to the outstanding ledger row at issue time, never to mint order.
  for (const events of receipts.values()) {
    for (const event of events) {
      if (event.event !== 'deferred' || event.decision_kind !== 'failure' || event.ts > end.at) continue;
      const failure = prior.findLast(r => r.at <= event.ts);
      if (!failure || failure.status !== 'failed' || !sequence.includes(failure)) continue;
      const step = stepReceipt(rows, failure, receipts.get(failure.attempt_id) ?? []);
      if (!step || (failure.attempt_id === event.attempt_id
        ? events.indexOf(step) >= events.indexOf(event) : step.ts >= event.ts)) continue;
      links.push(event);
    }
  }

  if (!links.length) return;
  const tasks = readTasks(dir);
  let failed = false;
  for (const task of tasks) {
    if (task.status !== 'open' || !task.decision || !links.some(e => e.task_id === task.id)) continue;
    const decision = decodeDecision(task.decision);
    if (decision.purpose !== 'input' || decision.authority !== 'admin' ||
        decision.resume !== 'hermit-evolve/deferred-step.md#resume' || decision.form || decision.closes_on) continue;
    const matches = links.filter(e => e.task_id === task.id && e.generation === decision.generation);
    const link = matches[0];
    if (!link || matches.some(e => e.attempt_id !== link.attempt_id || e.decision_kind !== link.decision_kind ||
        JSON.stringify(e.options) !== JSON.stringify(link.options))) continue;
    if (!link.decision_kind && matches.some(e => !appliedAt.has(e))) continue;
    const suffix = link.decision_kind ? ':' + link.decision_kind : '';
    if (task.dedupe_key !== `upgrade:${link.attempt_id}:${end.step_id}${suffix}` ||
        !decision.options || JSON.stringify(decision.options) !== JSON.stringify(link.options)) continue;
    const answer = recordedAnswer(task, decision.generation, link.ts, appliedAt.get(link) ?? end.at);
    if (!answer || !decision.options.some(option => option.replace(/[\r\n]+/g, ' ') === answer)) continue;
    try {
      closeAnsweredTask(dir, task, `Upgrade ${end.step_id}: ${end.status}`);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'stale_result')) failed = true;
    }
  }
  if (failed) throw new Error(`decision_close_failed:${end.step_id} ${end.attempt_id}`);
}

export function recordStep(
  dir: string, id: string, step: PendingStep, status: StepStatus,
  options: { verify?: string; deferred?: Deferral; touched?: string[]; scopeResolved?: boolean; scopeTaskId?: string } = {},
): StepStatus {
  return withLock(dir, 'step_record', () => {
    const owner = attemptActor(dir, id);
    const claim = join(dir, id)?.claim;
    if (claim && Date.now() - Date.parse(claim.refreshed_at) <= CLAIM_STALE_MS &&
        (claim.actor !== owner || claim.step_id !== step.id)) throw new Error('step_claimed');
    const deferred = options.deferred;
    if (status === 'deferred' && (!deferred || deferred.options.length < 2)) throw new Error('missing_decision');
    let touched = options.touched ?? [];
    if (!options.scopeResolved) {
      const scope = auditScope(dir, id, step.id, stepTouches(dir, id, step), step.kind);
      touched = step.legacy_scope ? [...scope.touched, ...scope.files] : scope.touched;
      if (scope.files.length && !step.legacy_scope) {
        status = 'failed';
        appendEvent(dir, id, 'scope_violation', { step_id: step.id, files: scope.files, saved_to: scope.saved_to });
        const options = ['Keep changes', 'Revert changes'];
        const instruction = `Keep or revert the upgrade’s changes to ${scope.files.join(', ')}?`;
        const task_id = openStepDecision(dir, id, step.id, 'scope', instruction, options);
        appendEvent(dir, id, 'deferred', {
          source: `${step.plugin}@${step.version}`, step_id: step.id, instruction, options, task_id,
          generation: 1, skipped: 'changes retained pending the operator’s decision', decision_kind: 'scope',
        });
      }
    }
    if (status === 'deferred') {
      appendEvent(dir, id, 'deferred', {
        source: `${step.plugin}@${step.version}`, step_id: step.id,
        instruction: deferred!.instruction ?? resolveChangelogRoot(step.text, step.plugin_root), options: deferred!.options,
        skipped: deferred!.skipped ?? 'skipped pending operator',
        task_id: deferred!.task_id, generation: deferred!.generation ?? 1,
      });
    }
    const fields = {
      step_id: step.id, kind: step.kind, status, verify: options.verify,
      hash: step.hash, touched,
    };
    const row = { ...fields, attempt_id: id, at: new Date().toISOString() };
    const prior = unresolved(row) ? [] : readLedger(dir).filter(r => r.step_id === step.id);
    recordLedgerRow(dir, row);
    appendEvent(dir, id, 'step', {
      ...fields, resume_task_id: step.resume_task_id, scope_task_id: options.scopeTaskId ?? null,
    });
    if (claim) releaseClaim(dir, id, owner);
    if (prior.length) resolveDecisionTasks(dir, [...prior, row]);
    return status;
  }, { attemptId: id });
}

export async function runScriptStep(dir: string, id: string, step: PendingStep, pluginRoot = ownRoot) {
  return withLock(dir, 'step_run', async () => {
    refreshClaim(dir, id);
    if (scriptDisposition(path.dirname(dir), step) === 'prose') return { status: 'prose' as const };
    const previous = readLedger(dir).findLast(row => row.step_id === step.id);
    if (previous && ['done', 'skipped', 'deferred', 'reverted'].includes(previous.status)) return { status: previous.status };
    snapshotOperatorFiles(dir, id);
    const verify = () => execute(dir, pluginRoot, stepArgv(step.verify!));
    if (step.interrupted) {
      const result = await verify();
      if (result.ok) {
        recordStep(dir, id, step, 'done', { verify: result.output });
        return { status: 'done' as const };
      }
    } else appendEvent(dir, id, 'step_started', { step_id: step.id, kind: step.kind });
    const run = await execute(dir, pluginRoot, stepArgv(step.run!));
    const result = run.ok ? await verify() : run;
    const status = result.ok ? 'done' : 'failed';
    recordStep(dir, id, step, status, { verify: result.output || `exit ${result.exit_code}` });
    return { status };
  }, { attemptId: id, refreshMs: REFRESH_MS });
}

export function nextStep(dir: string, id: string, steps: PendingStep[]) {
  return withLock(dir, 'step_next', () => {
    refreshClaim(dir, id);
    for (const step of steps) {
      if (step.kind === 'script' && scriptDisposition(path.dirname(dir), step) === 'script') continue;
      const owner = attemptActor(dir, id);
      if (!claimStep(dir, id, step.id, owner)) return { status: 'claimed' };
      snapshotOperatorFiles(dir, id);
      if (!step.interrupted) appendEvent(dir, id, 'step_started', { step_id: step.id, kind: 'prose' });
      return {
        id: step.id, text: resolveChangelogRoot(step.text, step.plugin_root), plugin_root: step.plugin_root,
        touches: stepTouches(dir, id, step), interrupted: !!step.interrupted,
      };
    }
    return { status: 'none' };
  }, { attemptId: id });
}

export function stepDeferral(dir: string, stepId: string): ReceiptEvent | undefined {
  for (const attempt of listAttempts(dir)) {
    const deferred = readReceipt(dir, attempt.attempt_id).findLast(event =>
      event.event === 'deferred' && event.step_id === stepId && typeof event.task_id === 'string');
    if (deferred) return deferred;
  }
}

export function resumeStep(dir: string, id: string, stepId: string) {
  return withLock(dir, 'step_resume', () => {
    refreshClaim(dir, id);
    const rows = readLedger(dir).filter(row => row.step_id === stepId);
    const latest = rows.at(-1);
    // Even a rollback without a step receipt forbids replay. Only the
    // resolving attempt may repair closures from proven terminal evidence.
    if (latest && !unresolved(latest)) {
      if (latest.attempt_id === id) resolveDecisionTasks(dir, rows);
      return { id: stepId, status: latest.status, attempt_id: latest.attempt_id };
    }
    const event = stepDeferral(dir, stepId);
    if (!event) throw new Error('decision_not_recorded');
    const task = readTasks(dir).find(record => record.id === event.task_id);
    const generation = typeof event.generation === 'number' ? event.generation : 1;
    if (!task) throw new Error('decision_not_recorded');
    const answer = recordedAnswer(task, generation, event.ts);
    if (answer === null) throw new Error('decision_not_recorded');
    if (event.decision_kind === 'failure' && answer === 'Skip') {
      if (latest?.status !== 'failed') throw new Error('step_not_failed');
      const [plugin, version] = String(event.source).split('@');
      recordStep(dir, id, {
        id: stepId, kind: latest.kind, plugin, version, text: '', hash: latest.hash, touches: [], plugin_root: ownRoot,
      }, 'skipped', { touched: latest.touched, scopeResolved: true });
      return { id: stepId, task_id: event.task_id, status: 'skipped' };
    }
    if (event.decision_kind === 'scope') {
      if (latest?.status !== 'failed') throw new Error('step_not_failed');
      if (!['Keep changes', 'Revert changes'].includes(answer)) throw new Error('decision_not_recorded');
      const resolution = resolveScope(dir, id, stepId, answer === 'Keep changes', event.attempt_id);
      if (resolution.status !== 'operator_edit_required') {
        const [plugin, version] = String(event.source).split('@');
        const step: PendingStep = {
          id: stepId, kind: latest.kind, plugin, version, text: '', hash: latest.hash, touches: [], plugin_root: ownRoot,
        };
        recordStep(dir, id, step, resolution.status, {
          touched: [...new Set([...latest.touched, ...resolution.files])], scopeResolved: true, scopeTaskId: task.id,
        });
      }
      return { id: stepId, task_id: event.task_id, ...resolution };
    }
    return { id: stepId, task_id: event.task_id, generation, answer, instruction: event.instruction };
  }, { attemptId: id });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = args.indexOf('--attempt');
  const id = flag < 0 ? undefined : args.splice(flag, 2)[1];
  const [verb, stepId, outcome, option, decision, ...extra] = args;
  const dir = hermitDir();
  if (!id || !join(dir, id)) exitError('unknown_attempt');
  if (verb === 'status' && args.length === 1) {
    refreshClaim(dir, id);
    const rows = readLedger(dir).filter(row => row.attempt_id === id);
    emitJson({ attempt_id: id, count: rows.length, rows: rows.slice(-32), claim: join(dir, id)?.claim ?? null });
  }
  if (verb === 'resume' && stepId && args.length === 2) emitJson(resumeStep(dir, id, stepId));
  const plan = buildPlan({ hermitDir: dir, pluginRoot: ownRoot });
  if (plan.errors.length || plan.blocked || plan.loaded_core_unpinned || plan.loaded_core_older_than_applied) exitError('plan_blocked');
  const steps = pendingStepWork(dir, plan, ownRoot);
  if (verb === 'next' && args.length === 1) emitJson(nextStep(dir, id, steps));
  if (verb === 'run') {
    const selected = stepId === '--all' && outcome === '--scripts-only' && args.length === 3
      ? steps.filter(step => step.kind === 'script')
      : stepId && args.length === 2 ? steps.filter(step => step.id === stepId) : null;
    if (!selected) exitError('usage');
    if (stepId !== '--all' && selected.length === 0) exitError('unknown_step');
    const outcomes = [];
    for (const step of selected) {
      const result = await runScriptStep(dir, id, step);
      outcomes.push({ id: step.id, ...result });
      if (result.status === 'failed') break;
    }
    emitJson({ attempt_id: id, outcomes });
  }
  if (verb === 'record' && stepId && STEP_STATUSES.includes(outcome as StepStatus) && !extra.length) {
    const step = steps.find(step => step.id === stepId);
    if (!step) exitError('unknown_step');
    let deferred: Deferral | undefined;
    if (option === '--decision' && decision) {
      deferred = JSON.parse(decision);
      if (!Array.isArray(deferred?.options) || deferred.options.some(value => typeof value !== 'string')) exitError('invalid_decision');
    } else if (option !== undefined) exitError('usage');
    const effective = step.kind === 'script' && scriptDisposition(path.dirname(dir), step) === 'prose' ? { ...step, kind: 'prose' as const } : step;
    const status = recordStep(dir, id, effective, outcome as StepStatus, { deferred });
    emitJson({ id: stepId, status });
  }
  exitError('usage');
}

if (import.meta.main) main().catch(error => failJson(error, 'evolve_steps_failed'));
