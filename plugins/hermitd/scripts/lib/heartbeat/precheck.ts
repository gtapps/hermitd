import { pendingQueue } from './queue';
// `heartbeat.ts precheck` — fast-path verdict before the LLM evaluates HEARTBEAT.md.
// Usage: bun heartbeat.ts precheck [--peek] <hermit-state-dir>
// Output (stdout, one line): SKIP|<reason>  |  OK  |  EVALUATE  |  ALERT|<detail>
// Exit 0 always. Without --peek: writes updated alert-state.json (increments total_ticks).
// With --peek: read-only — computes the same verdict without any state mutation.
//
// `runPrecheck(stateDir, peek)` is the same logic as a value-returning core, so
// `lib/heartbeat/tick.ts` can run the mutating tick in-process instead of paying a
// second spawn. `main()` below is the CLI wrapper and is the only caller that
// writes stdout or exits, keeping the verb's output byte-identical.
//
// Owner contract (write-field split with SKILL.md):
//   This script owns: alert-state.json total_ticks, last_decision_read_failure_wake_at;
//   alert-state owns: alert-state.json alerts{}, self_eval{}, last_digest_date, last_clean_eval_at,
//                     structured_read_failure_notified_date (the `heartbeat.ts alert-state` verb)

import fs from 'node:fs';
import path from 'node:path';
import { currentHHMM, todayYMD, parseDuration } from '../time';
import { readSettledConfig } from '../config-read';
import { pinStateDirOrExit } from '../cc-compat';
import { readAlertState, defaultAlertState, quarantineAlertState, writeAlertState, readMergedAlerts } from '../alert-state';
import { pendingDecisions, deliveryDue } from '../decisions';
import { isProposalScanItem, isCredentialExpiryItem, normalizeItemKey, parseChecklistItems } from '../heartbeat-items';
import { isPaused } from '../pause';
import { probeDeclaredCredentials, strayTokenNote } from '../credential-probe';
import { firstFlaggedLine } from './quarantine';

type Json = any;

const readJSON = (p: string): Json => {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); }
  catch { return null; }
};

// An un-notified budget alert in the merged alert view (cost-tracker writes
// budget-alerts.json; readMergedAlerts unions the per-writer files). Shared by
// the pause-escape gate and the pending-budget gate.
export const budgetPending = (dir: string): boolean =>
  Object.values(readMergedAlerts(dir)).some((e: Json) => e?.kind === 'budget' && e.notified === false);

// The default HEARTBEAT.md credential-expiry item asks the credential itself.
// Every declared `expiry_probe` (core plus siblings) is run here, so a healthy
// credential reaches OK without an LLM wake. Anything short of "every probe
// healthy" (no credential declared, a bad note, a probe failure or timeout)
// evaluates. A lingering alerts[key] on an otherwise-healthy credential is
// SKILL.md-owned resolution, so defer. Read-only, identical under --peek.
//
// The stray-token note rides along for the same reason doctor's credential-expiry
// check folds it in: a stray token file in login mode is a property of the volume
// that no expiry_probe reports, so probing alone would resolve that item clean and
// the operator would never hear about it.
export type CredentialVerdict = { healthy: boolean; notes: string[] };

// Memoized per process: the tick runs the precheck in-process and then hands the
// same verdict to the evaluator as `credential_check`, so the probes run at most
// once per tick. `notes` matches doctor's `credential-expiry` warn detail.
let credentialMemo: CredentialVerdict | undefined;
export function credentialVerdict(config: Json): CredentialVerdict {
  if (credentialMemo) return credentialMemo;
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dir, '../../..');
  try {
    const { okCount, badNotes } = probeDeclaredCredentials(pluginRoot);
    const stray = strayTokenNote(config);
    const notes = stray ? [...badNotes, stray] : badNotes;
    credentialMemo = { healthy: okCount > 0 && notes.length === 0, notes };
  } catch (e: any) {
    credentialMemo = { healthy: false, notes: [`credential check failed: ${e?.message ?? e}`] };
  }
  return credentialMemo;
}

function resolveCredentialExpiryItem(config: Json, alerts: Json, key: string): 'clean' | 'evaluate' {
  if (credentialVerdict(config).healthy) return alerts[key] ? 'evaluate' : 'clean';
  const entry = alerts[key];
  if (!entry || !entry.suppressed || (entry.consecutive_clean ?? 0) > 0) return 'evaluate';
  return 'clean';
}

/**
 * The verdict, as a value. Every `emit(x)` in the original top-level script is a
 * `return x` here; the gate order and every predicate are otherwise unchanged.
 */
export function runPrecheck(stateDir: string, peek: boolean): string {
  if (!stateDir) return 'EVALUATE';

  const alertStatePath = path.join(stateDir, 'state', 'alert-state.json');

  // Pause suppresses all ordinary heartbeat work.
  const pauseStatus = isPaused(stateDir);
  if (pauseStatus.paused) {
    // PROP-016: a budget-triggered pause is itself the enforcement action, so the
    // plain SKIP|paused below would also silence the one wake needed to tell the
    // operator why every tool is now denied and how to resume. Let exactly one
    // EVALUATE escape when an un-notified budget alert is waiting — the pending-budget
    // gate further down (after alert-state is loaded) is what actually emits it; the
    // heartbeat skill announces and marks `notified:true`, and every subsequent tick
    // falls back to the plain SKIP|paused here (no un-notified entry left to escape on).
    if (pauseStatus.reason === 'budget') {
      if (!budgetPending(stateDir)) return 'SKIP|paused';
      // else fall through to the gates below, which will reach the pending-budget
      // check and emit EVALUATE.
    } else {
      return 'SKIP|paused';
    }
  }

  const config = readSettledConfig(stateDir);
  const hbConfig = config.heartbeat;

  // Resolve "now" once: real wall-clock, overridable by HERMIT_NOW for deterministic
  // tests and the task queue age check.
  let now = Date.now();
  if (process.env.HERMIT_NOW) {
    const d = new Date(process.env.HERMIT_NOW).getTime();
    if (!isNaN(d)) now = d;
  }

  let heartbeatContent: string;
  try { heartbeatContent = fs.readFileSync(path.join(stateDir, 'HEARTBEAT.md'), 'utf-8'); }
  catch { return 'SKIP|HEARTBEAT.md missing'; }

  const checklistItems = parseChecklistItems(heartbeatContent);

  if (checklistItems.length === 0) return 'SKIP|HEARTBEAT.md has no checklist items';

  // Injection gate: HEARTBEAT.md is model-editable and feeds the autonomous
  // evaluation subagent verbatim, so a poisoned item written in one session would
  // steer every future wake. A flagged line that the operator has not restored
  // wakes the tick at once; the tick moves it into quarantine (./quarantine.ts)
  // before this gate runs, so the rest of the checklist keeps evaluating. A hit
  // that survives the tick (lock busy, write failed) only reaches the tick as this
  // ALERT, which it reports as a skip. Scan errors fall through, never block the
  // tick. Pause still pre-empts this (gate at top of file).
  try {
    const hit = firstFlaggedLine(stateDir, heartbeatContent);
    if (hit) return `ALERT|injection-suspect|${hit.cls} at line ${hit.line}`;
  } catch { /* fail-open: scan trouble must not block the tick */ }

  const timezone = config.timezone ?? 'UTC';
  const activeHours = hbConfig.active_hours;

  if (activeHours?.start && activeHours?.end) {
    const hhmm = currentHHMM(timezone);
    if (hhmm !== null && (hhmm < activeHours.start || hhmm >= activeHours.end)) {
      return 'SKIP|outside active hours';
    }
  }

  // Split read from parse so a transient read error never destroys a healthy file:
  // only a genuine parse failure (corrupt) quarantines and rebuilds. ioerror
  // (EACCES/EMFILE/EIO) leaves the file untouched and re-evaluates next tick.
  const r = readAlertState(alertStatePath);
  let alertState: Json;
  if (r.kind === 'ok') {
    alertState = r.value;
  } else if (r.kind === 'missing') {
    alertState = defaultAlertState();
  } else if (r.kind === 'corrupt') {
    if (!peek) quarantineAlertState(alertStatePath, now);
    return 'EVALUATE';
  } else {
    // ioerror — never reinit skill-owned alerts/self_eval over a file we couldn't read.
    return 'EVALUATE';
  }
  if (typeof alertState.total_ticks !== 'number' || !Number.isFinite(alertState.total_ticks)) {
    alertState.total_ticks = 0;
  }
  const decisions = pendingDecisions(stateDir);
  // Clear the stamp once the inventory reads again: a later failure is a new incident.
  if (decisions.ok && !peek && typeof alertState.last_decision_read_failure_wake_at === 'string') {
    delete alertState.last_decision_read_failure_wake_at;
  }
  if (!peek) {
    alertState.total_ticks += 1;
    writeAlertState(alertStatePath, alertState);
  }
  if (peek ? (alertState.total_ticks + 1) % 20 === 0 : alertState.total_ticks % 20 === 0) return 'EVALUATE';
  // A decision wakes only when a delivery attempt is due (budget unspent, no attempt in 24h).
  if (decisions.ok && decisions.records.some(row => deliveryDue(row, now))) return 'EVALUATE';
  // Unreadable inventory: wake so the tick can tell the operator, at most once a day,
  // since it stays unreadable until someone repairs it.
  if (!decisions.ok) {
    const lastWake = typeof alertState.last_decision_read_failure_wake_at === 'string'
      ? new Date(alertState.last_decision_read_failure_wake_at).getTime()
      : NaN;
    if (isNaN(lastWake) || (now - lastWake) >= 24 * 3600000) {
      if (!peek) {
        alertState.last_decision_read_failure_wake_at = new Date(now).toISOString();
        writeAlertState(alertStatePath, alertState);
      }
      return 'EVALUATE';
    }
  }

  // PROP-016: an un-notified budget alert (cost-tracker.ts writes these directly,
  // bypassing the LLM-owned suppressed/digest dance the generic checklist alerts use)
  // forces an immediate EVALUATE — this is both how `action:"alert"` breaches surface
  // at all, and the mechanism the pause-escape gate above depends on to actually emit
  // EVALUATE rather than just falling through.
  if (budgetPending(stateDir)) return 'EVALUATE';
  // Fail open: a malformed task record must not turn every poll into HEARTBEAT_ERROR.
  try { if (pendingQueue(stateDir, now)) return 'EVALUATE'; } catch { /* queue unreadable */ }

  const alerts: Json = alertState.alerts ?? {};
  const alertValues = Object.values(alerts);
  const hasSuppressed = alertValues.some((e: Json) => e?.suppressed === true);
  const today = todayYMD(timezone);
  if (hasSuppressed && alertState.last_digest_date !== today) return 'EVALUATE';

  // Clean-recheck damper: suppress re-evaluation for clean_recheck_cooldown after a tick
  // concludes nothing actionable. Sits after all change-detecting gates so pending
  // decisions and the suppressed digest still pre-empt it. One bounded bypass: a
  // resolving entry (consecutive_clean > 0), so the hysteresis window is never masked.
  // An unsuppressed entry of any other kind needs no bypass — it already notified on first
  // observation, and every apply rewrites last_clean_eval_at while a genuinely new key nulls it.
  // `null` cooldown disables it.
  if (hbConfig.clean_recheck_cooldown !== null) {
    const bypassDamper = Object.values(alerts).some((entry: Json) => (entry?.consecutive_clean ?? 0) > 0);
    const lastCleanEvalAt = typeof alertState.last_clean_eval_at === 'string'
      ? new Date(alertState.last_clean_eval_at).getTime()
      : NaN;
    const cooldownMs = parseDuration(hbConfig.clean_recheck_cooldown, 6 * 3600000);
    if (!bypassDamper && !isNaN(lastCleanEvalAt) && lastCleanEvalAt <= now &&
        (now - lastCleanEvalAt) < cooldownMs) {
      return 'OK';
    }
  }

  // OK fires only when every item in HEARTBEAT.md is satisfied. The default
  // proposals-scan item is resolved against real proposal frontmatter; the
  // default credential-expiry item against the credential's own expiry_probe (so
  // a hermit whose credential is healthy reaches OK without an LLM wake); every other
  // item needs a matching entry in alerts{} that is suppressed (count > 5) and not
  // approaching resolution (consecutive_clean === 0).
  for (const item of checklistItems) {
    if (isProposalScanItem(item)) {
      continue;
    }
    const key = normalizeItemKey(item);
    if (!key) return 'EVALUATE';
    if (isCredentialExpiryItem(item)) {
      if (resolveCredentialExpiryItem(config, alerts, key) === 'evaluate') return 'EVALUATE';
      continue;
    }
    const entry = alerts[key];
    if (!entry || !entry.suppressed || (entry.consecutive_clean ?? 0) > 0) return 'EVALUATE';
  }

  return 'OK';
}

/** CLI wrapper for `heartbeat.ts precheck` — the only writer of stdout here. */
export function main(): void {
  const peek = process.argv[2] === '--peek';
  const dirArg = peek ? process.argv[3] : process.argv[2];
  // `--peek` only reads, and the monitor script calls it from whatever cwd it was started in.
  const stateDir = peek || !dirArg ? dirArg : pinStateDirOrExit(dirArg);
  process.stdout.write(runPrecheck(stateDir, peek) + '\n');
  process.exit(0);
}
