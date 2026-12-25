// `routines.ts precheck` — consolidates a routine fire's pre-dispatch gate (pause-check) and the `started` stamp into one script call, replacing 2-3 separate
// model-issued tool calls per fire with one. Mirrors reflect-precheck.ts's
// one-verdict contract. Delegates the JSONL write to lib/routines/event.ts,
// which stays the single writer — the #464 dedup guard and JSONL schema live in exactly
// one place.
// Usage: bun routines.ts precheck <routine-id> [delivery]
// Output (stdout, one JSON line): {"status":"skip","reason":"unknown_id"|"paused"|"auto_paused"|"gate_skip"|"held"} |
// {"status":"proceed"}, the latter carrying the routine's `skill` and, when set, its
// `model`, `effort`, `reflect_after`, `chat` and `thread`, so the skill dispatches without reading config;
// optionally with `reflect`: the reflect gate's run verdict object, so the skill does
// not re-run that script (which would append its observation rows a second time).
// A `held` skip carries `notice` ({client, maintainer, fallback}, the
// channel-send --notice payload) when the hold's one notice is the run's to send:
// `due` had no direct send path for it, or the fallback gate just held the routine.
// Side effect: stamps skipped-paused | skipped-auto-paused | skipped-precheck |
// skipped-held | held | released | precheck-error | started via logRoutineEvent().
// `unknown_id` is a routine removed from config after its fire was sent; it stamps nothing.
// An id that is in neither config nor the agent's records is a mistyped command:
// {"error":"unknown_routine:<id> (...)"} with exit 1.
// Otherwise exit 0: fail-open to proceed on any read error (a malformed runtime.json must
// never silently kill a routine). An unreadable config.json proceeds without the
// routine fields, and the skill reads the entry itself.

import fs from 'node:fs';
import path from 'node:path';
import { retryContext } from './recover';
import { clearEntries, markStarted, readUnfinished, withUnfinished, type Unfinished } from './unfinished';
import { latestFires } from '../cron';
import { readJson, emitJson, exitError, flagValue } from '../cli';
import { hermitDir } from '../cc-compat';
import { readConfigOrNull, readConfigRaw } from '../config-read';
import { isPaused } from '../pause';
import { applyGateOutcome, isHold, markHoldNotice, pauseFor, readPauses, type RoutinePause } from './failure-pause';
import { composeHoldNotice } from './hold-notice';
import { logRoutineEvent } from './event';
import { routineEverRan } from './history';
import { clearRunRecord, readRunRecord, resolveArtifactPath, statIdentity, validateExpectArtifact, writeRunRecord } from './run-record';
import { utcISOStamp } from '../time';
import { announceGateApproval, BUILTIN_REFLECT, readReflectGate, runGate } from './gate';

type Json = any;

const PROCEED = { status: 'proceed' };

const id = process.argv[2];
const args = process.argv.slice(3);
const retryMark = flagValue(args, '--retry');
const deliveryIndex = args.indexOf('--delivery');
const delivery = (deliveryIndex >= 0 ? args[deliveryIndex + 1] : args[0]?.startsWith('--') ? undefined : args[0]) || 'cron-create';

if (!id) emitJson(PROCEED);

let HERMIT_ROOT: string;
try {
  HERMIT_ROOT = hermitDir();
} catch {
  emitJson(PROCEED); // fail-open: can't resolve the hermit dir → never silently kill the routine
}

function stamp(event: string, detail?: string): void {
  try {
    logRoutineEvent(id, event, HERMIT_ROOT, delivery, detail);
  } catch { /* fail-open — a stamp failure must not block the routine */ }
}

/** The routine's config entry, null when the id is gone (or config has no routines), undefined when config is unreadable. */
function routineEntry(): Json | null | undefined {
  try {
    const config: Json = readConfigOrNull(HERMIT_ROOT);
    if (!config || typeof config !== 'object') return undefined;
    // A readable config without a routines array settles to no routines, so the id is gone.
    if (!Array.isArray(config.routines)) return null;
    return config.routines.find((r: Json) => r && r.id === id) || null;
  } catch {
    return undefined;
  }
}

const configured = routineEntry();
const routine = configured ?? null;
const retryKey = retryMark ? `${id}@${retryMark}` : '';
const candidate = readUnfinished(HERMIT_ROOT)[retryKey];
const eligibleRetry = (entry: Unfinished | undefined) => !!entry && entry.state === 'interrupted'
  && entry.attempts === 0 && routine?.enabled !== false && !!routine
  && routine.retry_after_crash !== false && routine.skill === entry.skill;
let retryEntry = eligibleRetry(candidate) ? candidate : undefined;

function skipEntry(): void {
  if (!retryEntry) clearEntries(HERMIT_ROOT, entry => entry.routine_id === id && entry.state === 'dispatched');
}

/** A gate answer consumes the occurrence, retry included; leaving it pending would requeue it every scan. */
function consumeOccurrence(): void {
  if (retryEntry) clearEntries(HERMIT_ROOT, (_entry, key) => key === retryKey);
  else skipEntry();
}

/** Skip as `held`, handing the run the hold's notice when it is the run's to send. */
function heldSkip(code?: string): never {
  const notice = code === undefined ? undefined : composeHoldNotice(HERMIT_ROOT, readConfigOrNull(HERMIT_ROOT), routine, code);
  consumeOccurrence();
  emitJson({ status: 'skip', reason: 'held', ...(notice ? { notice: { client: notice.client, maintainer: notice.maintainer, fallback: 'client' } } : {}) });
}

/**
 * The declared wake gate, at the point where it still has a say.
 *
 * Two deliveries, two different jobs:
 *   monitor      — `due` already ran the gate before it emitted, so running it again
 *                  here would be a second execution of operator code per fire. The
 *                  only thing left to do is hand reflect its verdict, which `due`
 *                  stored keyed by the fire's cron mark.
 *   cron-create  — there is no `due` in fallback mode, so this is the gate's only
 *                  chance. The wake has already been paid for; behavior parity, not
 *                  cost parity (the doctor says so out loud).
 *
 * Returns the reflect verdict to hand over with proceed, or exits on a skip verdict.
 */
async function checkGate(routine: Json | null, pause: RoutinePause | null): Promise<Json | null> {
  if (!routine || routine.precheck === undefined || routine.precheck === null) return null;

  if (delivery === 'monitor') {
    if (String(routine.precheck).trim() !== BUILTIN_REFLECT) return null;
    const cached = readReflectGate(HERMIT_ROOT, id);
    // No cache match (no entry, no `reflect` object, or a race with a re-registered
    // schedule) falls through to a bare proceed, which is safe: the skill still has
    // its own precheck path for exactly that case.
    if (!cached || cached.mark !== consumedMark()) return null;
    return cached.reflect && typeof cached.reflect === 'object' ? cached.reflect : null;
  }

  const gate = runGate(routine, HERMIT_ROOT, consumedMark() || utcISOStamp());
  const outcome = applyGateOutcome(HERMIT_ROOT, routine, pause, gate, 'cron-create');
  for (const { event, detail } of outcome.events) stamp(event, detail);
  // A skip exits the process, so announce the approval before either skip path.
  if (gate.reviewed) await announceGateApproval(HERMIT_ROOT, gate.reviewed, readConfigOrNull(HERMIT_ROOT)?.language);
  if (outcome.action === 'held') heldSkip(outcome.events.find(row => row.noticeCode)?.noticeCode);
  if (outcome.action === 'skip') {
    consumeOccurrence();
    emitJson({ status: 'skip', reason: 'gate_skip' });
  }
  return gate.reflect ?? null;
}

/** The cron mark `due` consumed for this fire — the key a cached reflect verdict is under. */
function consumedMark(): string | null {
  try {
    const schedule = JSON.parse(fs.readFileSync(path.join(HERMIT_ROOT, 'state', 'routine-schedule.json'), 'utf-8'));
    const mark = schedule?.[id]?.last_consumed_mark;
    return typeof mark === 'string' ? mark : null;
  } catch {
    return null;
  }
}

/**
 * For a routine declaring `expect_artifact`, freeze this fire's contract: the
 * `{date}` token resolved against `config.timezone` NOW (a routine crossing local
 * midnight must be checked against the path it was meant to write, not the next
 * day's), plus the target's current filesystem identity. `routines.ts finish`
 * compares against that baseline instead of against the `started` timestamp,
 * which utcISOStamp() truncates to whole seconds.
 *
 * Silent no-op on any read failure — the gate above has already decided this fire
 * proceeds, and `finish` treats a missing record for a declared contract as a
 * verification error anyway. A routine that no longer declares a contract, or
 * declares an invalid one, has its stale record dropped instead: leaving a
 * previous fire's `outcome` behind would make `finish` replay it forever.
 */
function captureArtifactBaseline(): void {
  try {
    // Raw, not settled: unreadable config must stay distinct from "no contract"
    // (a settled empty routines list would clear run records here).
    const config: any = readConfigRaw(HERMIT_ROOT);
    if (!config || !Array.isArray(config.routines)) return;
    const entry = config.routines.find((r: any) => r && r.id === id);
    const pattern = entry?.expect_artifact;
    // Re-validated here, not just in validate-config.ts: that validator is a
    // PostToolUse advisory, so a hand-edited config can put a traversal or
    // absolute path on disk that would otherwise resolve outside the state dir.
    if (validateExpectArtifact(pattern)) {
      clearRunRecord(HERMIT_ROOT, id);
      return;
    }

    const timezone = typeof config.timezone === 'string' ? config.timezone : null;
    const resolved = resolveArtifactPath(pattern.trim(), timezone,
      retryEntry ? new Date(retryEntry.started_at ?? retryEntry.mark) : new Date());
    if (retryEntry) {
      const existing = readRunRecord(HERMIT_ROOT, id);
      if (existing && !existing.outcome && existing.resolved_path === resolved) return;
    }
    writeRunRecord(HERMIT_ROOT, id, {
      started_ts: utcISOStamp(),
      resolved_path: resolved,
      baseline: statIdentity(path.join(HERMIT_ROOT, resolved)),
    });
  } catch { /* fail-open: a broken capture must not block the routine */ }
}

/**
 * Whether this agent knew the id before. Each delivery leaves a record before it runs precheck:
 * `due` stamps `dispatched`, a retry has its unfinished entry, a fallback cron is in the registry.
 */
function wasRoutine(): boolean {
  return routineEverRan(path.join(HERMIT_ROOT, 'state', 'routine-metrics.jsonl'), id)
    || Object.values(readUnfinished(HERMIT_ROOT)).some(entry => entry?.routine_id === id)
    || Object.hasOwn(readJson(path.join(HERMIT_ROOT, 'state', 'cron-registry.json'))?.routines ?? {}, id);
}

// A due id removed from config: no fire opens, so nothing is stamped.
if (configured === null) {
  if (!wasRoutine()) exitError(`unknown_routine:${id} (no routine has this name; usage: routines precheck <routine-id> [delivery])`);
  skipEntry();
  emitJson({ status: 'skip', reason: 'unknown_id' });
}

let paused = false;
try {
  paused = isPaused(HERMIT_ROOT).paused;
} catch {
  paused = false; // fail-open: unresolvable pause state reads as unpaused (see header contract)
}
if (paused) {
  stamp('skipped-paused');
  skipEntry();
  emitJson({ status: 'skip', reason: 'paused' });
}

// Paused after consecutive failed runs (failure-pause.ts) until resumed or edited.
const pause = routine ? pauseFor(readPauses(HERMIT_ROOT), routine) : null;
if (pause && !isHold(pause)) {
  stamp('skipped-auto-paused');
  skipEntry();
  emitJson({ status: 'skip', reason: 'auto_paused' });
}
// A hold whose notice is pending: `due` woke this fire only to hand it over, marked
// sent here. Otherwise, in monitor mode, `due` already ran the gate for this fire.
if (pause && (pause.notice === 'pending' || delivery === 'monitor')) {
  const pending = pause.notice === 'pending';
  if (pending) try { markHoldNotice(HERMIT_ROOT, id); } catch { /* a repeat HOLD hands it over again */ }
  stamp('skipped-held');
  heldSkip(pending ? pause.code || 'other' : undefined);
}

// Runs before the `started` stamp: a gate skip means this fire never opened, so it
// must not leave an attempt the ledger would later read as abandoned.
const reflect = await checkGate(routine, pause);

if (retryEntry) {
  const claimed = withUnfinished(HERMIT_ROOT, store => {
    if (!eligibleRetry(store[retryKey])) return false;
    store[retryKey].attempts++;
    store[retryKey].state = 'started';
    store[retryKey].retry = true;
    store[retryKey].skill = routine.skill;
    store[retryKey].started_at ??= new Date().toISOString();
    store[retryKey].session_id = readJson(path.join(HERMIT_ROOT, 'state/runtime.json'))?.cc_session_id;
    return true;
  });
  if (!claimed) retryEntry = undefined;
}
// Stamp first: the ledger truncates to whole seconds, so a `started_at` taken before
// the row could read the occurrence's own `started` row as a newer, superseding start.
stamp('started', retryEntry ? 'retry' : undefined);
if (!retryEntry && routine && typeof routine.skill === 'string') {
  const config = readConfigOrNull(HERMIT_ROOT);
  const at = new Date();
  // CronCreate fires within minutes of their mark; an eight-day window covers weekly
  // schedules without walking a year of minutes on every fallback precheck.
  const mark = delivery === 'monitor' ? consumedMark() : latestFires(routine.schedule, config?.timezone ?? null,
    new Date(at.getTime() - 8 * 86400000), at, 1)[0]?.toISOString();
  markStarted(HERMIT_ROOT, {
    routine_id: id, skill: routine.skill, mark: mark ?? at.toISOString(), delivery,
    started_at: at.toISOString(), session_id: readJson(path.join(HERMIT_ROOT, 'state/runtime.json'))?.cc_session_id,
  });
}
captureArtifactBaseline();
// What the skill dispatches from: the skill, plus each optional field the routine sets.
const dispatch = routine ? { skill: routine.skill, ...Object.fromEntries(['model', 'effort', 'reflect_after', 'chat', 'thread']
  .filter(key => routine[key] != null).map(key => [key, routine[key]])) } : {};

emitJson({ ...PROCEED, ...dispatch, ...(reflect ? { reflect } : {}), ...(retryEntry ? { retry: retryContext(HERMIT_ROOT, retryEntry) } : {}) });
