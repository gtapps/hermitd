// Updates alert-state.json after a heartbeat evaluation tick. Owns the full
// dedup/suppression/resolution/digest ladder (issue #594): the eval subagent
// returns only a firing set of {key,text} judgment items; this script runs the
// deterministic ladder over them. Pending decisions live in task records, not here.
// Zero npm dependencies, Node stdlib only.
//
// Fail-safe contract: ANY validation failure or write failure leaves
// alert-state.json byte-identical and prints one stdout JSON line
// with heartbeat_result:"indeterminate" and a reason. The caller (SKILL.md
// step 5) echoes HEARTBEAT_INDETERMINATE (<reason>) instead of HEARTBEAT_OK.
// Only a genuinely unparseable input payload fails, as {"error":"invalid_json"}
// at exit 1; every other reject path exits 0.
//
// On success, prints notifications, the keys first seen (`new`) and resolved
// (`resolved`) this tick, self-evaluation proposals and the verdict.
// Sending stays with the caller after the durable state write.
//
// The eval JSON is read from stdin (not argv) so free-text alert content can't
// break shell quoting.
// Usage: bun heartbeat.ts alert-state <state-file-path>   # eval-json on stdin

import path from 'node:path';
import { emitJson, exitError } from '../cli';
import { runSelfEval, type SelfEvalProposal } from './self-eval';
import {
  readAlertState, defaultAlertState, quarantineAlertState, writeAlertState,
  classifyTick, FiringItem, DOCTOR_PREFIX,
} from '../alert-state';
import { pendingDecisions } from '../decisions';
import { currentHHMM, todayYMD, resolveHermitNowMs } from '../time';
import { readSettledConfig } from '../config-read';
import { checklistTrust, itemTrust, normalizeItemKey, normalizeCustomKey, type ItemTrust } from '../heartbeat-items';

type Json = any;

const stateFile = process.argv[2];

if (!stateFile) exitError();

// stateFile = <stateDir>/state/alert-state.json
const stateDir = path.dirname(path.dirname(stateFile));

type RawFiring = { key?: string; item?: string; text: string };

// Reject the whole tick (return null) rather than coerce a malformed shape to
// an empty set — an empty set would age every real alert toward resolution.
function validateFiring(raw: Json): RawFiring[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RawFiring[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    if (typeof entry.text !== 'string') return null;
    const key = typeof entry.key === 'string' && entry.key ? entry.key : undefined;
    const item = typeof entry.item === 'string' && entry.item ? entry.item : undefined;
    if (!key && !item) return null;
    out.push({ key, item, text: entry.text });
  }
  return out;
}

// Keys the model may never author. Returned verbatim so the modelFiring filter
// below still recognises and drops them, instead of minting a `custom:` key.
const isReservedKey = (key: string): boolean => key.startsWith(DOCTOR_PREFIX);

function resolveEntryKey(entry: RawFiring, canonical: Set<string>): string | null {
  if (entry.key === 'waiting-timeout' || (entry.key && entry.key.startsWith('custom:'))) {
    return entry.key;
  }
  if (entry.key && isReservedKey(entry.key)) return entry.key;
  if (entry.item) {
    const derived = normalizeItemKey(entry.item);
    if (derived && canonical.has(derived)) return derived;
    // A near-verbatim echo (dropped backticks, swapped arrow) misses the hash but
    // keeps the slug: snap it when exactly one checklist item shares that slug.
    const prefix = derived ? derived.slice(0, derived.lastIndexOf('-') + 1) : '';
    if (prefix.length > 'checklist:-'.length) {
      const matches = [...canonical].filter(k => k.startsWith(prefix));
      if (matches.length === 1) return matches[0];
    }
  }
  if (entry.key && canonical.has(entry.key)) return entry.key;
  // `key` before `text`: text is a channel-voice one-liner the eval subagent
  // rewords tick to tick, so deriving the fallback from it would mint a fresh
  // key every tick — the entry would never age to suppression or resolution and
  // would re-notify the operator forever.
  return normalizeCustomKey(entry.item || entry.key || entry.text || '');
}

// `echoedTrust` collects the token on each entry's echoed line, for keys the
// checklist map cannot name (an echoed line that matches no checklist line resolves to `custom:`).
function resolveFiring(entries: RawFiring[], canonical: Set<string> | null, echoedTrust: Map<string, ItemTrust>): FiringItem[] | null {
  if (canonical === null) {
    if (entries.some(e => !e.key)) return null;
  }
  const seen = new Set<string>();
  const out: FiringItem[] = [];
  for (const entry of entries) {
    const key = canonical === null ? entry.key! : resolveEntryKey(entry, canonical);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    if (entry.item) echoedTrust.set(key, itemTrust(entry.item));
    out.push({ key, text: entry.text });
  }
  return out;
}

// Reject path: prints the INDETERMINATE contract without touching alert-state.json, at exit 0.
function indeterminate(reason: string): never {
  emitJson({
    notifications: [],
    new: [],
    resolved: [],
    duty_records: false,
    self_eval_proposals: [],
    heartbeat_result: 'indeterminate',
    reason,
  });
}

function apply(payloadJson: string): void {
  let payload: Json;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    exitError('invalid_json');
  }

  // `JSON.parse('null')` parses fine but has no properties — reading `.firing`
  // off it throws, which would bypass the reject contract entirely (no stdout,
  // no monitoring line, a stack trace on exit 1).
  if (!payload || typeof payload !== 'object') indeterminate('missing_or_malformed_firing');

  const validated = validateFiring(payload.firing);
  if (validated === null) indeterminate('missing_or_malformed_firing'); // malformed firing shape: reject the tick, no write
  const trust = checklistTrust(stateDir);
  const canonical = trust && new Set(trust.keys());
  const echoedTrust = new Map<string, ItemTrust>();
  const resolved = resolveFiring(validated, canonical, echoedTrust);
  if (resolved === null) indeterminate('unresolvable_firing');
  const modelFiring = resolved.filter(f => !isReservedKey(f.key));

  // Split read from parse: a transient read error (ioerror) must not clobber a healthy
  // file. ENOENT = first run → seed default. corrupt = bytes read but unparseable →
  // quarantine for forensics, then merge onto a default. ioerror = bail without writing.
  let state: Json;
  const r = readAlertState(stateFile);
  if (r.kind === 'ok') {
    state = r.value;
  } else if (r.kind === 'missing') {
    state = defaultAlertState();
  } else if (r.kind === 'corrupt') {
    quarantineAlertState(stateFile, Date.now());
    state = defaultAlertState();
  } else {
    console.error(`update-alert-state: read failed (${r.code ?? 'unknown'}); skipping write`);
    indeterminate(`read_failed:${r.code ?? 'unknown'}`);
  }

  const prevAlerts: Json = state.alerts && typeof state.alerts === 'object' ? state.alerts : {};

  const config = readSettledConfig(stateDir);
  const timezone = config.timezone ?? 'UTC';
  const nowDate = new Date(resolveHermitNowMs());
  const nowIso = nowDate.toISOString();
  const today = todayYMD(timezone, nowDate);
  const hhmm = currentHHMM(timezone, nowDate) ?? nowIso.slice(11, 16);

  const decisions = pendingDecisions(stateDir);
  const classifiable: Json = { ...prevAlerts };

  // Retire doctor:* residue left in alert-state.json by v1.2.17–v1.2.24, when
  // doctor's escalation payload was still honoured by this writer (issue #690).
  // Dropped silently — no monitoring line, no notification, no resolution ping:
  // those entries carry `detail` but neither `text` nor `suppressed`, so aging
  // them through classifyTick emits a literal "resolved — undefined" into
  // alert state. doctor-check.ts owns this prefix now, in its own file.
  for (const k of Object.keys(classifiable)) {
    if (k.startsWith(DOCTOR_PREFIX)) delete classifiable[k];
  }
  // An ambiguous structured read means this tick's view is partial: never report
  // a verified-clean eval (would arm the precheck damper over an unverifiable
  // pending decision) and never emit/advance the digest on a partial view.
  const hasStructuredReadFailure = !decisions.ok;

  const result = classifyTick({
    prevAlerts: classifiable,
    firing: modelFiring,
    nowIso,
    today,
    hhmm,
    prevLastDigestDate: typeof state.last_digest_date === 'string' ? state.last_digest_date : null,
    structuredReadOk: !hasStructuredReadFailure,
  });

  const alerts: Json = result.alerts;

  // An unreadable task inventory hides pending decisions, so tell the operator
  // their pending questions became unreadable (#764). Notify directly,
  // once per day, for as long as the read keeps failing. Channel-voice split: the
  // operator gets plain language; parser details stay in internal diagnostic lines.
  const shouldNotifyStructuredFailure =
    hasStructuredReadFailure && state.structured_read_failure_notified_date !== today;
  if (shouldNotifyStructuredFailure) {
    const failedSources = [
      !decisions.ok && 'tasks/',
    ].filter(Boolean) as string[];
    result.notifications.push(
      "I can't read the record of decisions waiting on you — some may be pending without showing up. It needs a repair before I can see them again.",
    );
    result.monitoringLines.push(
      `[${hhmm}] Heartbeat: structured read failure (${failedSources.join(', ')})` +
      '. Pending-decision alerts frozen.');
  }
  // Clear the stamp the moment the read recovers: a file repaired and re-broken later
  // the same day is a NEW incident, and carrying the old stamp would silence it.
  let structuredFailureNotifiedDate: string | null;
  if (!hasStructuredReadFailure) {
    structuredFailureNotifiedDate = null;
  } else if (shouldNotifyStructuredFailure) {
    structuredFailureNotifiedDate = today;
  } else {
    structuredFailureNotifiedDate = typeof state.structured_read_failure_notified_date === 'string'
      ? state.structured_read_failure_notified_date
      : null;
  }

  // Retain checklist firing evidence until the every-20-ticks self-evaluation.
  // Recovery can remove an alert before that boundary; suppression only changes
  // notifications, so record the firing set rather than monitoring output.
  let self_eval: Json = { ...(state.self_eval && typeof state.self_eval === 'object' ? state.self_eval : {}) };
  for (const { key } of modelFiring) {
    if (!canonical?.has(key)) continue;
    self_eval[key] = { ...self_eval[key], fired_since_self_eval: true };
  }
  let selfEvalProposals: SelfEvalProposal[] = [];
  if (typeof state.total_ticks === 'number' && state.total_ticks % 20 === 0) {
    try {
      const evaluated = runSelfEval({
        stateDir,
        prevSelfEval: self_eval,
        alerts,
        today,
      });
      self_eval = evaluated.self_eval;
      selfEvalProposals = evaluated.proposals;
    } catch { /* fail-open: the tick's alert bookkeeping still lands */ }
  }

  // Spread state first so precheck-owned fields (total_ticks, last_decision_read_failure_wake_at) are preserved.
  const updated = {
    ...state,
    alerts,
    self_eval,
    // null on an ambiguous read disables the precheck clean-recheck damper, so
    // the next tick re-derives the moment the source file is readable again.
    last_clean_eval_at: hasStructuredReadFailure ? null : result.lastCleanEvalAt,
    last_digest_date: result.lastDigestDate,
    structured_read_failure_notified_date: structuredFailureNotifiedDate,
  };

  const wrote = writeAlertState(stateFile, updated);
  if (!wrote) indeterminate('write_failed'); // fail-safe: no durable write → emit no side effects

  emitJson({
    notifications: result.notifications,
    // A key with no checklist line takes the echoed line's token, else the default.
    new: result.newKeys.map(entry => ({ ...entry, trust: trust?.get(entry.key) ?? echoedTrust.get(entry.key) ?? 'ask' })),
    resolved: result.resolvedKeys,
    duty_records: config.tasks.duties_open_records,
    self_eval_proposals: selfEvalProposals,
    // Never OK when a structured pending decision couldn't be verified this tick.
    heartbeat_result: hasStructuredReadFailure ? 'alert' : result.heartbeatResult,
  });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { buf += chunk; });
process.stdin.on('error', () => {});
process.stdin.on('end', () => { apply(buf.trim()); });
