// routines.ts — single CLI for the routine mechanics, over lib/routines/.
//
// Verbs (syntax in USAGE below, printed by --help):
//   due
//     The monitor's poll. Owns all gating/state/liveness writes and prints a
//     `ROUTINE_DUE [hermit-routine:<id>] …` line only when routines are due.
//     That line is load-bearing: record-operator-action.ts's isRoutinePrompt()
//     matches it, and tests/heartbeat-monitor-emissions.test.ts guards it against drift.
//
//   precheck
//     Per-routine gate at fire time. Prints a proceed verdict carrying the routine's skill
//     and dispatch fields, or a skip verdict (an id removed from config skips as unknown_id).
//     An id the agent never had is an unknown_routine error.
//
//   tz-shift
//     Rewrites a cron expression into the machine's local timezone.
//
//   finish
//     Terminal gate for a fire. Verifies any declared `expect_artifact` contract
//     against the baseline `precheck` froze, writes the one terminal ledger row,
//     and prints a `fired` or `failed` JSON verdict. With --outcome-stdin the
//     first non-empty line of stdin is stored as that row's `detail`. --failed
//     records the run as one that could not do its job; consecutive failures
//     pause the routine (lib/routines/failure-pause.ts).
//
//   resume
//     Lifts a routine's failure pause and resets its streak, or lifts a hold so the
//     next fire checks its precheck again. Prints `OK`, {"status":"resumed","was":"held"},
//     or {"status":"skipped","reason":"not_paused"}. The optional dir matches
//     `health`'s; only an absolute one is used, as there.
//
//   log-event
//     Appends one line to state/routine-metrics.jsonl.
//
//   health
//     Bounded per-routine health digest (JSON): fires, typed failures, abandoned
//     attempts, skips, and windowed cost. The fronting script for reflect and
//     hermit-doctor trends, which used to tail and hand-parse the ledgers themselves.
//
// `due` keeps its ROUTINE_DUE line grammar, an exception to the helper-output
// convention: the monitor relays it as the wake notification.
//
// Verb dispatch is lazy, and for the first two the verb is spliced out of
// process.argv so each module keeps the argv indices it used as a standalone
// script: scheduling and cron matching stay byte-for-byte unchanged rather
// than being rethreaded through a parameter. `due` runs on every monitor
// interval, so it has no business loading the registry or tz-shift graphs to
// do it.

import { emitJson, exitError, isHelp, printUsage } from './lib/cli'; // fs only; every verb module stays dynamic

const USAGE: Record<string, string> = {
  due: 'routines due <hermit-state-dir>',
  precheck: 'routines precheck <routine-id> [delivery | --retry <mark> --delivery <delivery>]',
  'tz-shift': "routines tz-shift '<cron-expr>' '<from-tz>'",
  finish: 'routines finish <routine-id> [delivery] [--failed] [--outcome-stdin]',
  resume: 'routines resume [hermit-dir] <routine-id>',
  'log-event': "routines log-event <routine-id> '<event>' [delivery]",
  health: 'routines health [hermit-dir] [--days N]',
  recover: 'routines recover --report | --lost <routine-id> | --clear-lost <routine-id> | --context <routine-id>',
  arm: 'routines arm anchor|check|begin|commit <hermit-dir> <plugin-root> [args]',
};

const verb = process.argv[2];
const rest = process.argv.slice(3);

// Help prints before any verb module loads, so it gates and writes nothing.
if (isHelp(verb) || rest.some(isHelp)) {
  printUsage(Object.hasOwn(USAGE, verb) ? [USAGE[verb]] : Object.values(USAGE));
  process.exit(0);
}

switch (verb) {
  // argv-index-preserving verbs: drop the verb, then let the module run.
  case 'due':
    process.argv.splice(2, 1);
    await import('./lib/routines/due');
    break;
  case 'precheck':
    process.argv.splice(2, 1);
    await import('./lib/routines/precheck');
    break;

  // Already parameterized — pass the tail directly.
  case 'tz-shift': {
    const { run } = await import('./lib/routines/tz-shift');
    run(rest);
    break;
  }
  case 'finish': {
    const { readStdinIfFlagged } = await import('./lib/cli');
    const outcome = await readStdinIfFlagged(rest, '--outcome-stdin');
    const { run } = await import('./lib/routines/finish');
    run(rest, outcome);
    break;
  }
  case 'log-event': {
    const { run } = await import('./lib/routines/event');
    run(rest);
    break;
  }
  case 'health': {
    const { run } = await import('./lib/routines/health');
    run(rest);
    break;
  }
  case 'resume': {
    const { hermitDir, pinStateDirOrExit } = await import('./lib/cc-compat');
    const { emit } = await import('./lib/cli');
    const { clearPause, isHold, readPauses } = await import('./lib/routines/failure-pause');
    const path = await import('node:path');
    const { logRoutineEvent } = await import('./lib/routines/event');
    if (rest.length < 1 || rest.length > 2) emitJson({ error: 'usage', usage: [USAGE.resume] });
    const id = rest[rest.length - 1];
    let dir: string;
    try {
      dir = rest.length === 2 && path.isAbsolute(rest[0]) ? pinStateDirOrExit(rest[0]) : hermitDir();
    } catch {
      exitError('no_hermit_dir');
    }
    if (!Object.hasOwn(readPauses(dir), id)) emitJson({ status: 'skipped', reason: 'not_paused' });
    // The streak reset lands before the pause lifts: a failed clear can be retried,
    // while a lifted pause with its old streak would re-pause on the next failure.
    if (logRoutineEvent(id, 'resumed', dir)) exitError('append_failed');
    let removed;
    try {
      removed = clearPause(dir, id);
    } catch {
      exitError('write_failed');
    }
    // A hold lifts here only to be checked again: the next fire re-runs its precheck.
    if (isHold(removed)) emitJson({ status: 'resumed', was: 'held' });
    emit('OK');
    break;
  }
  case 'recover': {
    const { hermitDir } = await import('./lib/cc-compat');
    const { emit } = await import('./lib/cli');
    const { readUnfinished } = await import('./lib/routines/unfinished');
    const { retryContext, recoveryReport, pendingRecovery, lostRoutine, clearLostRoutine } = await import('./lib/routines/recover');
    const dir = hermitDir();
    if (rest[0] === '--report') {
      // Store before ledger: a reconcile in between shows a run twice instead of dropping it.
      const pending = pendingRecovery(dir);
      emitJson({ routines: recoveryReport(dir), pending });
    }
    else if (rest[0] === '--lost' && rest[1]) emitJson(lostRoutine(dir, rest[1]));
    else if (rest[0] === '--clear-lost' && rest[1]) {
      clearLostRoutine(dir, rest[1]);
      emit('OK');
    } else if (rest[0] === '--context' && rest[1]) {
      const entry = Object.values(readUnfinished(dir)).filter(e => e.routine_id === rest[1]
        && (e.state === 'interrupted' || e.retry)).sort((a, b) => Date.parse(b.mark) - Date.parse(a.mark))[0];
      emitJson(entry ? { retry: retryContext(dir, entry) } : { status: 'skipped', reason: 'nothing_unfinished' });
    } else emitJson({ error: 'usage', usage: [USAGE.recover] });
    break;
  }
  case 'arm': {
    const { run } = await import('./lib/routines/arm');
    await run(rest);
    break;
  }

  default:
    emitJson({ error: 'usage', usage: Object.values(USAGE) });
}
