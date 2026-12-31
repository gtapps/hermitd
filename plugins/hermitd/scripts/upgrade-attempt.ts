import path from 'node:path';
import { readConfigOrNull } from './lib/config-read';
import { readRoutineArmState } from './lib/routines/arm';
import { restoreUpgradeFiles } from './lib/upgrade-scope';
import { hermitDir } from './lib/cc-compat';
import { emitJson, exitError, failJson, readStdin } from './lib/cli';
import { decodeDecision, pendingDecision, readTasks } from './lib/tasks';
import { readLedger, rowDecision } from './lib/upgrade-ledger';
import { appendEvent, current, EVENTS, join, loadedUpgradeVersion, mint, parseActor, pendingNotePage, readReceipt, summary, withLock, type ReceiptEvent } from './lib/upgrade-attempt';

async function fields(args: string[]): Promise<Record<string, unknown>> {
  if (args.length > 1) exitError('usage');
  const raw = args[0] === '--stdin' ? await readStdin() : args[0];
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Invalid payload. */ }
  exitError('invalid_json');
}

function upgradeVerdict(dir: string, id: string, since: string) {
  return withLock(dir, 'verdict', async () => {
    // A deferred check lacked evidence, so it is retried rather than reused.
    const previous = readReceipt(dir, id).findLast(event => event.event === 'health' && typeof event.verdict === 'string' && event.result !== 'deferred');
    if (previous) return previous;
    const cmd = Bun.spawn([process.execPath, path.join(import.meta.dir, 'doctor-check.ts'), dir, '--verdict', '--since', since], {
      stdout: 'pipe', stderr: 'inherit',
    });
    const [stdout, exitCode] = await Promise.all([new Response(cmd.stdout).text(), cmd.exited]);
    const doctorLine = stdout.trim();
    const doctorPassed = doctorLine === 'OK' && exitCode === 0;
    const doctorReportedFailures = /^FAIL [\w-]+(?:, [\w-]+)*$/.test(doctorLine);
    const doctor = doctorPassed || doctorReportedFailures ? doctorLine : 'FAIL doctor';
    const failures = doctor === 'OK' ? [] : doctor.slice(5).split(', ');
    const config = readConfigOrNull(dir);
    const loaded = loadedUpgradeVersion(dir);
    const applied = typeof config?._hermit_versions?.hermitd === 'string' ? config._hermit_versions.hermitd : null;
    const routines = readRoutineArmState(dir);
    const restartRequired = routines.status === 'restart_required';
    const deferred = routines.status === 'skip' || !loaded || !applied;
    if (loaded && applied && loaded !== applied) failures.push('loaded_version');
    if (restartRequired) failures.push('routines_restart_required');
    else if (routines.status === 'arm') failures.push('routines_unarmed');
    const missing = [!loaded && 'loaded_unknown', !applied && 'applied_unknown', routines.status === 'skip' && 'routines_paused'].filter(Boolean);
    const verdict = failures.length ? 'FAIL ' + [...new Set(failures)].join(', ') : deferred ? 'DEFERRED ' + missing.join(', ') : 'OK';
    const result = restartRequired ? 'restart_required' : failures.length ? 'unhealthy' : deferred ? 'deferred' : 'healthy';
    return appendEvent(dir, id, 'health', { result, checks: { loaded: { loaded, applied }, routines, doctor }, verdict });
  }, { attemptId: id, refreshMs: 30_000 });
}

/**
 * Records a deferral. One that names a task links it to an entry already on the receipt, and `evolve-steps resume` finds
 * the answer only through that link, so one it could not read is refused here instead of when the answer comes.
 */
function recordDeferral(dir: string, id: string, data: Record<string, unknown>, link: boolean): ReceiptEvent {
  if (link || ['step_id', 'task', 'task_id'].some(key => key in data)) {
    if (typeof data.task_id !== 'string' || !data.task_id) exitError('missing_field:task_id');
    const task = readTasks(dir).find(record => record.id === data.task_id);
    if (!task?.decision) exitError('unknown_decision');
    // `resume` reads a missing generation as the first.
    if (decodeDecision(task.decision).generation !== (typeof data.generation === 'number' ? data.generation : 1)) exitError('wrong_generation');
    const receipt = readReceipt(dir, id);
    const ledger = readLedger(dir);
    if (typeof data.step_id !== 'string' || !data.step_id) {
      if (ledger.some(row => task.dedupe_key === `upgrade:${id}:${row.step_id}`) ||
          !receipt.some(event => event.event === 'deferred' && !event.step_id && !event.task_id)) exitError('missing_field:step_id');
    } else {
      const rows = ledger.filter(row => row.step_id === data.step_id);
      const row = rows.at(-1);
      if (!row) exitError('unknown_step');
      const known = receipt.filter(event => event.step_id === data.step_id);
      // Only an answer given after the link counts.
      if (!pendingDecision(task) && !known.some(event => event.task_id === data.task_id)) exitError('already_answered');
      const events = [...known, { ...data, event: 'deferred' } as ReceiptEvent];
      // A failed step has its question on the receipt already.
      if (row.status === 'deferred' && rowDecision(rows, row, events)?.task_id !== data.task_id) exitError('decision_not_linked');
    }
  }
  return appendEvent(dir, id, 'deferred', data);
}

/**
 * `event <id> reported`: marks the notes reported, so the next start does not send them. With `maintainer` it first sends that
 * text where the lab sends technical detail, and marks them only once it landed there. Notes meant for the maintainer are never
 * marked without that text, whatever another message said. The exception is a chat only the caller's reply tool reaches: the
 * answer names it (`status: "relay"`), and a second call without the text confirms.
 */
function report(dir: string, id: string, { maintainer, ...data }: Record<string, unknown>) {
  return withLock(dir, 'report', async () => {
    const events = readReceipt(dir, id);
    const last = (...names: ReceiptEvent['event'][]) => events.findLastIndex(row => names.includes(row.event));
    const reported = last('reported');
    const held = events.filter((row, at) => at > reported && row.event === 'note' && (row.maintainer_only === true || row.host_command === true));
    if (maintainer === undefined) {
      if (held.length && last('relayed') < Math.max(events.lastIndexOf(held.at(-1)!), last('report_started'))) throw new Error('missing_field:maintainer');
      return appendEvent(dir, id, 'reported', data);
    }
    if (typeof maintainer !== 'string' || !maintainer.trim()) throw new Error('missing_field:maintainer');
    if (reported > last('note', 'finalized', 'blocked', 'no_work')) return { status: 'skip', reason: 'already_reported' };
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, 'channel-send.ts'), dir, '--notice'], {
      stdin: Buffer.from(JSON.stringify({ maintainer, ...(held.some(note => note.maintainer_only === true) && { sensitive: true }) })), stdout: 'pipe', stderr: 'inherit',
    });
    const sent = JSON.parse(await new Response(child.stdout).text());
    // `relay` beside another status means a chat missed the text, which no confirmation can make good.
    if (sent.status === 'relay') appendEvent(dir, id, 'relayed');
    if (sent.status === 'delivered') appendEvent(dir, id, 'reported', data);
    return { ...sent, reported: sent.status === 'delivered' };
  }, { attemptId: id, refreshMs: 30_000 });
}

async function main(): Promise<void> {
  const [verb, ...args] = process.argv.slice(2);
  const dir = hermitDir();
  if (verb === 'mint') {
    let source: 'evolve' | 'update' = 'evolve';
    let actor = process.env.HERMIT_UPGRADE_ACTOR ?? 'cli';
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1];
      if (args[i] === '--source' && (value === 'update' || value === 'evolve')) source = value;
      else if (args[i] === '--actor' && value) actor = value;
      else exitError('usage');
    }
    const requested_by = parseActor(actor) ?? exitError('invalid_actor');
    emitJson(mint(dir, { source, requested_by }));
  }

  if (verb === 'show' || verb === 'summary') {
    if (verb === 'summary' && args.length === 3 && args[1] === '--pending-notes' && /^\d+$/.test(args[2])) {
      if (!join(dir, args[0])) exitError('unknown_attempt');
      emitJson(pendingNotePage(dir, args[0], Number(args[2])));
    }
    const positional = args.filter(arg => arg !== '--json');
    if (positional.length > 1) exitError('usage');
    const attempt = positional[0] ? join(dir, positional[0]) : current(dir);
    if (!attempt) exitError('unknown_attempt');
    emitJson(verb === 'show' ? attempt : summary(dir, attempt.attempt_id));
  }

  const [id, ...rest] = args;
  if (!id || !join(dir, id)) exitError('unknown_attempt');
  if (verb === 'restore' && rest.length === 0) emitJson(restoreUpgradeFiles(dir, id));
  if (verb === 'verdict') {
    if (rest.length !== 2 || rest[0] !== '--since' || !Number.isFinite(Date.parse(rest[1]))) exitError('usage');
    const health = await upgradeVerdict(dir, id, rest[1]);
    const checks = health.checks as { loaded: { loaded: string | null; applied: string | null }; routines: { status: string }; doctor: string };
    process.stderr.write(`Doctor: ${checks.doctor}. Loaded: ${checks.loaded.loaded ?? 'unknown'}. Applied: ${checks.loaded.applied ?? 'unknown'}. Routine arm: ${checks.routines.status}.\n`);
    process.stdout.write(health.verdict + '\n');
    process.exitCode = health.verdict === 'OK' ? 0 : 1;
    return;
  }
  if (verb === 'event') {
    const [name, ...payload] = rest;
    if (!EVENTS.includes(name as ReceiptEvent['event']) || name === 'relayed') exitError('unknown_event');
    if (name === 'reported') emitJson(await report(dir, id, await fields(payload)));
    if (name === 'deferred') emitJson(recordDeferral(dir, id, await fields(payload), true));
    emitJson(appendEvent(dir, id, name as ReceiptEvent['event'], await fields(payload)));
  }
  if (verb === 'defer') emitJson(recordDeferral(dir, id, await fields(rest), false));
  if (verb === 'note' || verb === 'finding') {
    emitJson(appendEvent(dir, id, verb, await fields(rest)));
  }
  exitError('usage');
}

main().catch(error => failJson(error, 'upgrade_attempt_failed'));
