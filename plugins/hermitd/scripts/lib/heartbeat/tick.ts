import { pendingDecisions, deliveryDue, recordDecisionAttempts } from '../decisions';
// One deterministic heartbeat tick: verdict, budget notifications and queued records.
// The tick stamps decision evaluation attempts; the skill delivers notifications
// and acknowledges successful delivery without changing resident execution state.

import fs from 'node:fs';
import path from 'node:path';
import { runPrecheck, credentialVerdict } from './precheck';
import { isCredentialExpiryItem, parseChecklistItems } from '../heartbeat-items';
import { pendingQueue, type QueueNotice } from './queue';
export { acknowledgeQueue } from './queue';
import { sweepBrowserLease } from '../browser-lease';
import { readSettledConfig } from '../config-read';
import { readMergedAlerts } from '../alert-state';
import { isPaused } from '../pause';
import { resolveHermitNowMs } from '../time';
import { loadMessages } from '../messages';
import { applyQuarantine, type QuarantineChange } from './quarantine';

type Json = any;

type Notification = { text: string; mark_key?: string };

type Notifications = { budget: Notification[]; queue?: QueueNotice };

type DecisionItem = { key: string; text: string };

type TickResult = {
  status: string;
  reason?: string;
  notifications: Notifications;
  quarantine?: QuarantineChange;
  model: string | null;
  effort: string | null;
  decision_refresh?: DecisionItem[];
  credential_check?: CredentialCheck;
};

type CredentialCheck = { item: string; firing: boolean; detail: string };

/**
 * The live probe verdict for the default credential-expiry checklist item, so the
 * evaluator never judges it from a doctor report that can be a week old. Reuses the
 * precheck's memoized verdict, so the probes run at most once per tick. `firing`
 * matches doctor's warn: a bad note or stray token; no declared credential is quiet.
 */
function credentialCheck(hermitDir: string, config: Json): CredentialCheck | undefined {
  let content: string;
  try { content = fs.readFileSync(path.join(hermitDir, 'HEARTBEAT.md'), 'utf-8'); }
  catch { return undefined; }
  const item = parseChecklistItems(content).find(isCredentialExpiryItem);
  if (!item) return undefined;
  const { notes } = credentialVerdict(config);
  return { item, firing: notes.length > 0, detail: notes.join('; ') };
}

const DECISION_REFRESH_LIMIT = 5;

/**
 * Pending decisions with a delivery attempt due, oldest first, for the evaluator to
 * re-check before they are asked again. Same selection as the precheck wake, so the
 * list cannot drift from it; `text` keeps the internal id the check needs.
 */
function dueDecisionItems(hermitDir: string, nowMs: number): DecisionItem[] {
  const inventory = pendingDecisions(hermitDir);
  if (!inventory.ok) return [];
  return inventory.records.filter(row => deliveryDue(row, nowMs)).slice(0, DECISION_REFRESH_LIMIT)
    .map(({ task, decision }) => ({ key: `${task.id}:${decision.generation}`, text: task.title }));
}

/** The snake_case token for a precheck reason, e.g. `HEARTBEAT.md missing` → `heartbeat_md_missing`. */
const reasonToken = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/**
 * Split the precheck's one-line grammar into the JSON fields the skill branches on.
 * The only ALERT is a flagged checklist line the quarantine could not move, so the
 * checklist is not evaluated this tick.
 */
function parseVerdict(raw: string): Omit<TickResult, 'model' | 'effort'> {
  const notifications = { budget: [] };
  if (raw.startsWith('SKIP|')) return { status: 'skip', reason: reasonToken(raw.slice(5)), notifications };
  if (raw.startsWith('ALERT|')) return { status: 'alert', reason: 'injection_suspect', notifications };
  return { status: raw.toLowerCase(), notifications };
}

/**
 * One notification per un-notified budget entry, composed with cost-tracker's own
 * wording so the heartbeat path and the Stop-hook push read identically. `mark_key`
 * is the alert key the skill hands back to `--mark-budget-notified`; cost-tracker
 * stays the sole writer of that flag.
 */
async function composeBudgetAlerts(hermitDir: string, config: Json, out: Notification[]): Promise<void> {
  const merged = readMergedAlerts(hermitDir);
  const pending = Object.keys(merged).sort()
    .filter(k => merged[k]?.kind === 'budget' && merged[k].notified === false);
  if (pending.length === 0) return;

  // Lazy, for the reason the dispatchers are: cost-tracker pulls in pricing, the
  // cost log and the channel sender, and a breach is rare. The common tick pays
  // nothing for a branch it does not take.
  const { composeBudgetMessage } = await import('../../cost-tracker');
  const timezone = config.timezone ?? 'UTC';
  const messages = loadMessages(hermitDir, config.language);
  for (const key of pending) {
    const entry = merged[key];
    const action = entry.action === 'pause' ? 'pause' : 'alert';
    // The auto-resume boundary is only quotable while the pause it describes is
    // actually in force — a lapsed one would promise a resume that already happened.
    let until: string | null = null;
    if (action === 'pause' && entry.level === 'breach') {
      const status = isPaused(hermitDir);
      if (status.paused && status.reason === 'budget') until = status.until ?? null;
    }
    out.push({ text: composeBudgetMessage([entry], action, until, timezone, messages), mark_key: key });
  }
}

export async function run(args: string[]): Promise<void> {
  const hermitDir = args[0];
  // Settled once, shared by the model and effort fields and the bookkeeping below.
  // Settling preserves an explicit `heartbeat.model: null` (the skill reads it as
  // "inherit the session model") or `heartbeat.effort: null` ("use the subagent's
  // own effort") while folding absent/""/wrong-typed to 'haiku' and 'high'; the
  // reader never writes and never throws.
  const config = readSettledConfig(hermitDir);
  // Quarantine before the verdict, so a flagged line leaves the checklist and the rest
  // evaluates this tick. Paused ticks leave the file alone; the next active tick runs it.
  let quarantine: TickResult['quarantine'];
  if (!isPaused(hermitDir).paused) {
    try {
      const moved = applyQuarantine(hermitDir, new Date(resolveHermitNowMs()).toISOString());
      if (moved && (moved.removed.length > 0 || moved.restored > 0)) quarantine = moved;
    } catch { /* fail-open: the precheck still gates a flagged line */ }
  }
  // Mutating precheck, exactly once — before anything below can throw, so a tick
  // is never double-counted by a retry.
  const result: TickResult = {
    ...parseVerdict(runPrecheck(hermitDir, false)),
    model: config.heartbeat.model,
    effort: config.heartbeat.effort,
    ...(quarantine ? { quarantine } : {}),
  };

  try { sweepBrowserLease(hermitDir); } catch { /* fail-open: the next tick retries */ }

  // Own try: a bookkeeping throw below (a malformed task record) must not drop it and
  // send the evaluator back to the stale doctor report.
  if (result.status === 'evaluate') {
    try {
      const credential = credentialCheck(hermitDir, config);
      if (credential) result.credential_check = credential;
    } catch { /* fail-open: the evaluator reads the item as written */ }
  }

  try {
    const nowMs = resolveHermitNowMs();

    if (result.status === 'evaluate' || result.status === 'alert') {
      await composeBudgetAlerts(hermitDir, config, result.notifications.budget);
    }
    if (result.status === 'evaluate') {
      const queue = pendingQueue(hermitDir, nowMs);
      if (queue) result.notifications.queue = queue;
      const due = dueDecisionItems(hermitDir, nowMs);
      if (due.length > 0 && recordDecisionAttempts(hermitDir, due.map(row => row.key), nowMs)) result.decision_refresh = due;
    }
  } catch { /* fail-open: the status still ships, minus the bookkeeping */ }

  process.stdout.write(JSON.stringify(result) + '\n');
}
