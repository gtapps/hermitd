// Updates reflection-state.json after a reflect run — increments diagnostic counters,
// sets last_reflection/last_run_at, preserves all other keys.
// Zero npm dependencies, Node stdlib only. Prints `OK`; a failed write prints
// `{"error":"write_failed"}` and exits 1, a bad argument `{"error":"<token>"}`.
// Usage: bun update-reflection-state.ts <state-file-path> '<json-payload>'
//    or: bun update-reflection-state.ts <state-file-path> --quick-hash <hash>
//    or: bun update-reflection-state.ts <state-file-path> --graduation-cursor [<iso>]
//    or: bun update-reflection-state.ts <state-file-path> --reset-counters
//    or: bun update-reflection-state.ts <state-file-path> --scheduled-check-run <id>
//
// --quick-hash is a distinct write path for the reflect --quick cursor: it writes ONLY
// the top-level last_quick_hash key and does not touch last_run_at/last_reflection/counters
// below — mutating those would suppress the next scheduled reflect (see reflect/SKILL.md's
// quick-mode note on why it never calls the counter-incrementing path below).
//
// --graduation-cursor is step 3b's promote cursor: it writes ONLY
// counters.last_graduation_at and does not touch last_run_at. The value is the
// timestamp 3b captured *before* Candidate processing appended its reflect-noticed
// rows — passed explicitly, because the write happens later, at State Update, and only
// on a clean run. Stamping it inside 3b instead meant a candidate that then hit
// gate-failed was gone until a brand-new row arrived, breaking the fail-closed
// "re-surfaces on the next reflect cycle" promise for exactly the best-evidenced
// patterns. Bare (no value) still stamps now, for callers with nothing to preserve.
//
// --reset-counters drops the retired reflection-judge tallies (counters.judge_*). Gate
// verdicts live in state/proposal-metrics.jsonl, written by `proposal.ts gate`. The flag
// stays because the 1.2.49 upgrade step calls it. It deliberately does NOT touch
// counters.since: that is the hatch stamp the reflect phase ladder
// (newborn/juvenile/adult) and doctor's run-rate line are measured from, and moving it
// would make an established install newborn again.
//
// --scheduled-check-run writes only scheduled_checks.<id>.last_run for the
// session skill's step-4b cursor, preserving all other fields. Extra arguments
// are rejected.

import fs from 'node:fs';
import { resolveHermitNowMs } from './lib/time';
import { pinUnderStateDirOrExit } from './lib/cc-compat';
import { emit, exitError } from './lib/cli';

type Json = any;

const stateFileArg = process.argv[2];
const arg3 = process.argv[3];

// The state file is not caller-chosen. Unlike the other pinned scripts this
// argument is a FILE inside the state dir, not the dir itself, so the guard
// is containment, not equality. Reachable through a pre-approved
// `Bash(bun */scripts/update-reflection-state.ts*)` grant that covers every
// argument — this was the worst-shaped instance of the defect: an unvalidated
// file path let one such call write arbitrary JSON at arbitrary depth on
// disk, not just inside a project's own state dir. Missing stays a
// downstream usage error (each branch below already checks it); only a
// PRESENT-but-foreign path is refused here.
//
// Bounded to `<hermit>/state`, not the hermit root: every branch below reads
// with a parse-failure fallback to `{}` and then rewrites the file whole, so a
// root-wide bound would still let a pre-approved call replace INSTRUCTIONS.md,
// sessions/task records or bin/hermitd-run with a counters blob. The only argument
// production ever passes is `state/reflection-state.json`.
const stateFile = stateFileArg
  ? pinUnderStateDirOrExit(stateFileArg, 'state')
  : stateFileArg;

// The reflection-judge agent is gone; its tallies leave the file on the next write.
function dropJudgeCounters(counters: Json): void {
  for (const key of Object.keys(counters)) if (key.startsWith('judge_')) delete counters[key];
}

function writeState(state: Json): never {
  try {
    fs.writeFileSync(stateFile!, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  } catch {
    exitError('write_failed');
  }
  emit('OK');
}

if (arg3 === '--quick-hash') {
  const hash = process.argv[4];
  if (!stateFile || !hash) exitError();
  let state: Json = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch { /* first run before state file exists */ }
  state.last_quick_hash = hash;
  writeState(state);
}

if (arg3 === '--graduation-cursor') {
  const explicit = process.argv[4];
  if (!stateFile) exitError();
  if (explicit && Number.isNaN(Date.parse(explicit))) exitError('invalid_cursor');
  let state: Json = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch { /* first run */ }
  if (!state.counters || typeof state.counters !== 'object') state.counters = {};
  state.counters.last_graduation_at = explicit ?? new Date().toISOString();
  writeState(state);
}

if (arg3 === '--reset-counters') {
  if (!stateFile) exitError();
  let state: Json = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch { /* first run */ }
  if (!state.counters || typeof state.counters !== 'object') state.counters = {};
  dropJudgeCounters(state.counters);
  writeState(state);
}

if (arg3 === '--scheduled-check-run') {
  const id = process.argv[4];
  if (!stateFile || !id || process.argv.length > 5) exitError();
  let state: Json = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch { /* first run before state file exists */ }
  if (!state.scheduled_checks || typeof state.scheduled_checks !== 'object') state.scheduled_checks = {};
  if (!state.scheduled_checks[id] || typeof state.scheduled_checks[id] !== 'object') state.scheduled_checks[id] = {};
  const check = state.scheduled_checks[id];
  const nowIso = new Date(resolveHermitNowMs()).toISOString();
  check.last_run = nowIso.slice(0, 10);
  writeState(state);
}

const payloadJson = arg3;

if (!stateFile || !payloadJson) exitError();

let payload: Json;
try {
  payload = JSON.parse(payloadJson);
} catch {
  exitError('invalid_payload');
}

let state: Json = {};
try {
  state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
} catch {
  // first run before state file exists, or unreadable — counters start at zero
}

const now = new Date().toISOString();

const c: Json = (state.counters && typeof state.counters === 'object') ? { ...state.counters } : {};
const intOf = (v: any) => Math.max(0, typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 0);

// Normalize existing counter fields once so the increment lines below use plain +
c.total_runs = intOf(c.total_runs);
c.runs_with_candidates = intOf(c.runs_with_candidates);
c.empty_runs = intOf(c.empty_runs);
c.proposals_created = intOf(c.proposals_created);
delete c.micro_proposals_queued;
dropJudgeCounters(c);

const ranWithCandidates = !!payload.ran_with_candidates;
const proposalsCreated = intOf(payload.proposals_created);

c.total_runs += 1;
c.last_run_at = now;
c.runs_with_candidates += ranWithCandidates ? 1 : 0;
c.empty_runs += ranWithCandidates ? 0 : 1;
c.proposals_created += proposalsCreated;
c.last_output_at = (proposalsCreated > 0) ? now : (c.last_output_at ?? null);

if (!('since' in c)) c.since = null;

const preserve = (key: string) => (key in payload) ? payload[key] : (state[key] ?? null);

delete state.last_sparse_nudge;
delete state.last_resolution_check;

const updated = {
  ...state,
  last_reflection: now,
  last_digest_at: preserve('last_digest_at'),
  last_behavior_digest_at: preserve('last_behavior_digest_at'),
  counters: c,
};

writeState(updated);
