// `routines.ts finish <routine-id> [delivery] [--failed] [--outcome-stdin]`: the single
// owner of a routine fire's terminal ledger row. Called unconditionally after the
// skill is invoked, replacing the old `log-event <id> fired`.
//
// With --outcome-stdin, stdin carries the fire's one-line outcome. Its first
// non-empty line, sanitized and capped, lands as `detail` on the terminal row
// finish writes; routines health reports the newest one as `last_outcome`. An
// empty outcome, or a replayed fire, adds nothing.
//
// --failed is the agent saying the run could not do its job. It wins over an
// artifact contract (the artifact is not checked) and lands as `failed-reported`,
// with the outcome line as its detail.
//
// Every failure counts toward the routine's streak (history.ts failureStreak).
// When it reaches the routine's `max_consecutive_failures` (failure-pause.ts),
// finish pauses the routine and adds `"paused":true` to that one verdict, so the
// skill sends one notice. A `fired` lifts the pause. Unreadable config never pauses.
//
// Why a finalizer instead of a verify-then-branch: the old contract asked the
// model to decide which event to log, so a fire's success was recorded from the
// dispatched subagent's self-report. This script decides, so the ledger reflects
// what is on disk. Same idiom as reflect-precheck.ts owning its own audit trail.
//
// Output (stdout, one JSON line):
//   {"status":"fired"}
//   {"status":"failed","reason":"artifact_missing","detail":"<path>"}
//   {"status":"failed","reason":"artifact_unchanged","detail":"<path>"}
//   {"status":"failed","reason":"verification_error","detail":"<detail>"}
//   {"status":"failed","reason":"reported","detail":"<outcome line>"}
// A failure also carries "failures":<streak>, and "paused":true on the run that
// crosses the threshold, plus "resume_by":"admin" when the routine's owning chat
// is not an operator chat. A replayed fire keeps the bare shape.
//
// The failure reason is encoded in the event string (failed-artifact-missing, …)
// rather than a separate column: routine-metrics.jsonl rows keep four keys plus
// an optional `detail`. lib/routines/history.ts folds these into typed per-reason
// failure counts, so a contract miss reads as its own outcome rather than as an
// unexplained gap.
//
// Fail-closed on declared contracts, fail-open otherwise: a routine with no
// artifact contract keeps the legacy unconditional `fired`, while a routine that
// declared one never records success on a verification error — falling open
// there would recreate the exact false-green this exists to prevent.

import path from 'node:path';
import { hermitDir } from '../cc-compat';
import { clearEntries } from './unfinished';
import { emitJson, readJson, snakeToken } from '../cli';
import { readConfigRaw } from '../config-read';
import { logRoutineEvent } from './event';
import { clip, safeForLLM } from '../sanitize';
import { readRunRecord, markOutcome, statIdentity, identityChanged } from './run-record';
import { failureStreak } from './history';
import { clearPause, maxConsecutiveFailures, pauseFor, readPauses, setPause } from './failure-pause';
import { isOperatorChat } from '../channel-auth';

type Json = any;

const OUTCOME_FLAG = '--outcome-stdin';
const FAILED_FLAG = '--failed';
const OUTCOME_MAX = 200;

/**
 * The single exit path: emits `fired`, or a failure reason (as markOutcome records
 * it) with its detail. A function declaration, not an arrow: TS only uses a `never`
 * return for control-flow narrowing when the callee is a declared name.
 */
function report(outcome: string, detail?: string, extra: Json = {}): never {
  return emitJson(outcome === 'fired' ? { status: 'fired' } : { status: 'failed', reason: snakeToken(outcome), detail, ...extra });
}

/** The routine's config entry (null when absent), or undefined when config is unreadable. */
function routineEntry(hermit: string, id: string): Json | null | undefined {
  // Raw, not settled: "config unreadable" must stay distinct from "routine
  // declares no contract" (see the caller's comment).
  const config: Json = readConfigRaw(hermit);
  if (!config || !Array.isArray(config.routines)) return undefined;
  return config.routines.find((r: Json) => r && r.id === id) ?? null;
}

export function run(args: string[], outcome = ''): void {
  // The dispatcher already consumed the flag's stdin; strip it here so it can
  // never be taken as the delivery positional (the ledger accepts any string).
  const failed = args.includes(FAILED_FLAG);
  const [id, deliveryArg] = args.filter(arg => arg !== OUTCOME_FLAG && arg !== FAILED_FLAG);
  const delivery = deliveryArg || 'cron-create';
  if (!id) {
    emitJson({ error: 'usage' });
  }

  let hermit: string;
  try {
    hermit = hermitDir();
  } catch {
    // Nothing to verify against and nowhere to log — never claim success.
    report('verification-error', 'hermit dir unresolvable');
  }

  const sessionId = readJson(path.join(hermit, 'state/runtime.json'))?.cc_session_id;
  clearEntries(hermit, entry => entry.routine_id === id && entry.session_id === sessionId
    && (entry.state === 'started' || entry.state === 'awaiting'));

  // Model-written, possibly from untrusted input; later turns read it back.
  const firstLine = outcome.split('\n').map(l => l.trim()).find(Boolean);
  const outcomeLine = firstLine ? clip(safeForLLM(firstLine), OUTCOME_MAX) : undefined;

  const stamp = (event: string): void => {
    try {
      logRoutineEvent(id, event, hermit, delivery, outcomeLine);
    } catch { /* a stamp failure must not crash the fire path */ }
  };

  const entry = routineEntry(hermit, id);
  const declared = entry === undefined ? null
    : !!(entry && typeof entry.expect_artifact === 'string' && entry.expect_artifact.trim());

  // Config says this routine has no contract, so any record on disk is a leftover
  // from a fire made under an older config. Ignore it: replaying its `outcome`
  // would suppress this routine's terminal row on every future fire, leaving an
  // unbounded run of `started` rows and re-emitting a stale `failed` verdict the
  // skill escalates to the operator. Config unreadable (`null`) is not proof of
  // absence, so a record still applies there.
  const record = declared === false ? null : readRunRecord(hermit, id);

  /**
   * Every failure exits here: the row, then the streak it extends, then the pause
   * when the streak reaches the routine's threshold and it is not already paused
   * (a duplicate finish adds no row and must not send a second notice).
   */
  const failure = (outcome: string, detail?: string): never => {
    stamp(`failed-${outcome}`);
    if (record) markOutcome(hermit, id, outcome);
    const failures = failureStreak(path.join(hermit, 'state/routine-metrics.jsonl'), id);
    const max = entry ? maxConsecutiveFailures(entry) : 0;
    let paused = false;
    if (max > 0 && failures >= max && !pauseFor(readPauses(hermit), entry)) {
      try {
        setPause(hermit, entry, failures);
        paused = true;
      } catch { /* an unwritable pause file leaves the routine running */ }
    }
    // A routine owned by a member's chat sends its notice there, where a reply only asks an admin.
    const resumeBy = paused && typeof entry.chat === 'string' && !isOperatorChat(readConfigRaw(hermit), entry.chat)
      ? { resume_by: 'admin' } : {};
    return report(outcome, detail, paused ? { failures, paused, ...resumeBy } : { failures });
  };

  const fired = (detail?: string): never => {
    stamp('fired');
    if (record) markOutcome(hermit, id, 'fired');
    try { clearPause(hermit, id); } catch { /* best effort */ }
    return report('fired', detail);
  };

  // Already finalized — a re-triggered fire (the #464 case documented in
  // event.ts). Report the recorded outcome; write no second terminal row.
  if (record?.outcome) {
    return report(record.outcome, record.resolved_path);
  }

  // The run said it could not do its job: that wins over any artifact check.
  if (failed) return failure('reported', outcomeLine);

  if (!record) {
    // No run record. If config is readable and this routine declared a contract,
    // precheck failed to write one — that is a verification error, not a success.
    // If config is unreadable we cannot tell, so keep legacy behavior rather than
    // holding every routine hostage to a transient read failure.
    if (declared === true) return failure('verification-error', 'no run record for a declared contract');
    return fired();
  }

  const current = statIdentity(path.join(hermit, record.resolved_path));
  if (!current) return failure('artifact-missing', record.resolved_path);
  if (!identityChanged(record.baseline, current)) return failure('artifact-unchanged', record.resolved_path);
  return fired(record.resolved_path);
}
