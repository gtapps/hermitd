import fs from 'node:fs';
import path from 'node:path';
import { protectedMutation } from './settings-gate';
import { buildPlan, resolveChangelogRoot, type ClassifiedFile } from './evolve-plan';
import { hermitDir } from './lib/cc-compat';
import { emitJson, exitError, failJson } from './lib/cli';
import { closeAnsweredTask, decodeDecision, mutateTask, readTasks } from './lib/tasks';
import {
  actorName, appendEvent, attemptDir, CLAIM_STALE_MS, claimStep, join, listAttempts, readReceipt, releaseClaim, withLock,
  type ReceiptEvent,
} from './lib/upgrade-attempt';
import { STEP_STATUSES, askedAfter, stepDeferral, stepReceipt, rowDecision, isInterrupted, latestLedgerRows, readLedger, recordLedgerRow, recordedAnswer, type LedgerRow, type PendingStep, type StepStatus } from './lib/upgrade-ledger';
import { stepArgv } from './lib/upgrade-steps';
import { auditScope, startStep, type UnlistedFile } from './lib/upgrade-scope';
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
    if (kept.length) add('remaining-files', 'Follow reference.md Step 5b for the customized files: ' + JSON.stringify(kept));
  }
  if (plan.messages_pending) add('messages', 'Translate pending operator notices using reference.md Step 8b.');
  return steps;
}

type Deferral = { instruction?: string; options: string[]; skipped?: string; task_id?: string; generation?: number };
type ExecResult = { exit_code: number; output: string; ok: boolean };
function stepTouches(step: PendingStep): string[] {
  return step.id.endsWith('#docker-entrypoint') ? [...step.touches, 'docker-entrypoint.hermit-local.sh'] : step.touches;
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
  // They carry over what the operator had saved and never allow more than before. `ask-rules` takes back only hermitd's own rules.
  if (['page-delivery', 'lab-access', 'browser-access', 'host-commands', 'ask-rules', 'one-behavior', 'drop-defaults', 'drop-default-env', 'chat-retention', 'upkeep-notices'].some(name => argv.join(' ') === `settings-edit .hermit/config.json migrate ${name}`)) return false;
  if (!file || path.resolve(project, file) !== path.join(project, '.hermit', 'config.json')) throw new Error('foreign_config_file');
  const command = ['.hermit/bin/hermitd-run', ...argv].map(quotedArg).join(' ');
  return !!protectedMutation(command, project, () => ({ kind: 'unknown' }));
}

export function scriptDisposition(project: string, step: PendingStep): 'script' | 'prose' {
  if (step.kind !== 'script') return 'prose';
  const run = stepArgv(step.run ?? '');
  const verify = stepArgv(step.verify ?? '');
  return mustAsk(run, project) || mustAsk(verify, project) ? 'prose' : 'script';
}

/** Runs a core verb; `output` is its whole stdout. */
export async function execute(dir: string, pluginRoot: string, argv: string[]): Promise<ExecResult> {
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
  return { exit_code, output, ok: exit_code === 0 && !refused };
}

const unresolved = (row: LedgerRow) => row.status === 'failed' || row.status === 'deferred';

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
    const link = rowDecision(rows, row, events);
    if (!link) continue;
    links.push(link);
    // The next application can itself defer for a different question.
    const next = sequence[position + 1] ?? end;
    const application = stepReceipt(rows, next, receipts.get(next.attempt_id) ?? []);
    if (application && (!application.resume_task_id || application.resume_task_id === link.task_id)) {
      appliedAt.set(link, next.at);
    }
  }
  // Finalization can ask about another attempt's failure. Attribute the
  // question to the outstanding ledger row at issue time, never to mint order.
  for (const events of receipts.values()) {
    for (const event of events) {
      if (event.event !== 'deferred' || event.decision_kind !== 'failure' || event.ts > end.at) continue;
      // Within one attempt the receipt's own order tells a row recorded after the question from one before it.
      const failure = prior.findLast(r => r.at <= event.ts && !(r.attempt_id === event.attempt_id &&
        events.indexOf(stepReceipt(rows, r, events)!) > events.indexOf(event)));
      if (!failure || failure.status !== 'failed' || !sequence.includes(failure)) continue;
      const step = stepReceipt(rows, failure, receipts.get(failure.attempt_id) ?? []);
      if (!step || (failure.attempt_id !== event.attempt_id && !askedAfter(event, step, rows, failure))) continue;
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
        (decision.resume !== 'hermit-evolve/deferred-step.md#resume' && decision.resume !== 'deferred-step.md#resume') ||
        decision.form || decision.closes_on) continue;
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
  options: { verify?: string; deferred?: Deferral; touched?: string[] } = {},
): StepStatus {
  return withLock(dir, 'step_record', () => {
    const owner = attemptActor(dir, id);
    const claim = join(dir, id)?.claim;
    if (claim && Date.now() - Date.parse(claim.refreshed_at) <= CLAIM_STALE_MS &&
        (claim.actor !== owner || claim.step_id !== step.id)) throw new Error('step_claimed');
    const deferred = options.deferred;
    if (status === 'deferred' && (!deferred || deferred.options.length < 2)) throw new Error('missing_decision');
    let touched = options.touched ?? [];
    let unlisted: UnlistedFile[] = [];
    if (!options.touched) {
      const scope = auditScope(dir, id, step.id, step.legacy_scope ? ['**'] : stepTouches(step), step.kind);
      touched = scope.touched;
      unlisted = scope.unlisted;
      if (unlisted.length) appendEvent(dir, id, 'note', {
        source: `${step.plugin}@${step.version}`, step_id: step.id, operator_action: false, host_command: false, maintainer_only: true,
        text: `Files changed during this step that it did not list: ${unlisted.map(({ file, copy }) => `${file} (${copy ? `as it was: ${copy}` : 'new'})`).join(', ')}. The upgrade went on. If a change is unwanted, ask the agent to put the file back.`,
      });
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
      ...fields, resume_task_id: step.resume_task_id, unlisted_files: unlisted,
    });
    if (claim) releaseClaim(dir, id, owner);
    if (prior.length) resolveDecisionTasks(dir, [...prior, row]);
    return status;
  }, { attemptId: id });
}

/** Adds a script's `note` to the upgrade report, once: a step checked again after an interruption can print it again. */
function reportNote(dir: string, id: string, step: PendingStep, output: string): void {
  let text: unknown;
  try { text = JSON.parse(output)?.note; } catch { return; }
  if (typeof text !== 'string' || !text || readReceipt(dir, id).some(e => e.event === 'note' && e.step_id === step.id)) return;
  appendEvent(dir, id, 'note', {
    source: `${step.plugin}@${step.version}`, step_id: step.id, text, operator_action: false, host_command: false,
  });
}

export async function runScriptStep(dir: string, id: string, step: PendingStep, pluginRoot = ownRoot) {
  return withLock(dir, 'step_run', async () => {
    refreshClaim(dir, id);
    if (scriptDisposition(path.dirname(dir), step) === 'prose') return { status: 'prose' as const };
    const previous = readLedger(dir).findLast(row => row.step_id === step.id);
    if (previous && ['done', 'skipped', 'deferred', 'reverted'].includes(previous.status)) return { status: previous.status };
    startStep(dir, id, step.id, step.interrupted);
    const verify = () => execute(dir, pluginRoot, stepArgv(step.verify!));
    if (step.interrupted) {
      const result = await verify();
      if (result.ok) {
        reportNote(dir, id, step, result.output);
        recordStep(dir, id, step, 'done', { verify: result.output.slice(0, 1000) });
        return { status: 'done' as const };
      }
    } else appendEvent(dir, id, 'step_started', { step_id: step.id, kind: step.kind });
    const run = await execute(dir, pluginRoot, stepArgv(step.run!));
    // Before the check: when that fails, the next try finds nothing left to change and prints no note.
    if (run.ok) reportNote(dir, id, step, run.output);
    const result = run.ok ? await verify() : run;
    const status = result.ok ? 'done' : 'failed';
    recordStep(dir, id, step, status, { verify: result.output.slice(0, 1000) || `exit ${result.exit_code}` });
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
      startStep(dir, id, step.id, step.interrupted);
      if (!step.interrupted) appendEvent(dir, id, 'step_started', { step_id: step.id, kind: 'prose' });
      return {
        id: step.id, text: resolveChangelogRoot(step.text, step.plugin_root), plugin_root: step.plugin_root,
        touches: stepTouches(step), interrupted: !!step.interrupted,
      };
    }
    return { status: 'none' };
  }, { attemptId: id });
}

function recordedStep(row: LedgerRow, event: ReceiptEvent): PendingStep {
  const [plugin, version] = String(event.source).split('@');
  return { id: row.step_id, kind: row.kind, plugin, version, text: '', hash: row.hash, touches: [], plugin_root: ownRoot };
}

// The receipt of the failure itself can be missing after a crash, so this reads the question that came before it.
function scopeQuestion(dir: string, row: LedgerRow | undefined): ReceiptEvent | undefined {
  if (row?.status !== 'failed') return;
  const events = readReceipt(dir, row.attempt_id).filter(event => event.step_id === row.step_id);
  const index = events.findLastIndex(event => event.event === 'deferred');
  if (events[index]?.decision_kind === 'scope' && events.slice(index).filter(event => event.event === 'step').length <= 1) return events[index];
}

function closeScopeQuestion(dir: string, id: string, row: LedgerRow, event: ReceiptEvent): string {
  const copies = path.join(attemptDir(dir, event.attempt_id), 'before');
  const text = `An earlier upgrade asked: "${event.instruction}" The question is closed and no file was changed. If a change is unwanted, ask the agent to put the file back.` +
    (fs.existsSync(copies) ? ` Copies from before that upgrade: ${path.relative(path.dirname(dir), copies)}.` : '');
  // The step is recorded last, so an interrupted pass is done again rather than lost.
  if (!readReceipt(dir, id).some(e => e.event === 'note' && e.step_id === row.step_id && e.text === text)) appendEvent(dir, id, 'note', {
    source: event.source, step_id: row.step_id, operator_action: false, host_command: false, maintainer_only: true, text,
  });
  if (readTasks(dir).some(task => task.id === event.task_id && task.status === 'open')) {
    mutateTask(dir, 'cancel', String(event.task_id), { local: true }, 'Upgrades no longer ask this. The files were left as they are.');
  }
  recordStep(dir, id, recordedStep(row, event), 'done', { touched: [] });
  return text;
}

/**
 * Closes the "Keep or revert" questions of earlier versions and leaves the files as they are. This cannot be an
 * upgrade step: an open one stops the upgrade before any later step runs.
 */
export function closeScopeQuestions(dir: string, id: string): void {
  for (const row of latestLedgerRows(dir).values()) {
    const event = scopeQuestion(dir, row);
    if (event) closeScopeQuestion(dir, id, row, event);
  }
  // A question can outlive its step, when a later check of the same step asked again and that one was answered.
  for (const task of readTasks(dir)) {
    if (task.status !== 'open' || !/^upgrade:U-[^:]+:.+:scope$/.test(task.dedupe_key ?? '')) continue;
    appendEvent(dir, id, 'note', {
      source: 'hermitd', operator_action: false, host_command: false, maintainer_only: true,
      text: `An earlier upgrade asked: "${task.title}" The question is closed and no file was changed.`,
    });
    mutateTask(dir, 'cancel', task.id, { local: true }, 'Upgrades no longer ask this. The files were left as they are.');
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
    const scope = scopeQuestion(dir, latest);
    if (latest && scope) return { id: stepId, task_id: scope.task_id, status: 'done', note: closeScopeQuestion(dir, id, latest, scope) };
    const event = stepDeferral(dir, rows);
    if (!event) throw new Error('decision_not_recorded');
    const task = readTasks(dir).find(record => record.id === event.task_id);
    const generation = typeof event.generation === 'number' ? event.generation : 1;
    if (!task) throw new Error('decision_not_recorded');
    const answer = recordedAnswer(task, generation, event.ts);
    if (answer === null) throw new Error('decision_not_recorded');
    if (event.decision_kind === 'failure' && answer === 'Skip') {
      if (latest?.status !== 'failed') throw new Error('step_not_failed');
      recordStep(dir, id, recordedStep(latest, event), 'skipped', { touched: latest.touched });
      return { id: stepId, task_id: event.task_id, status: 'skipped' };
    }
    // A script records its own start just before it runs, which can be much later.
    if (latest?.kind !== 'script') {
      const interrupted = isInterrupted(dir, stepId);
      startStep(dir, id, stepId, interrupted);
      if (!interrupted) appendEvent(dir, id, 'step_started', { step_id: stepId, kind: 'prose' });
    }
    return { id: stepId, task_id: event.task_id, generation, answer, instruction: event.instruction, ...(latest?.kind === 'script' ? { kind: 'script' } : {}) };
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
    const unlisted = readReceipt(dir, id).findLast(e => e.event === 'step' && e.step_id === stepId)?.unlisted_files as UnlistedFile[];
    emitJson({ id: stepId, status, ...(unlisted.length ? { unlisted_files: unlisted } : {}) });
  }
  exitError('usage');
}

if (import.meta.main) main().catch(error => failJson(error, 'evolve_steps_failed'));
