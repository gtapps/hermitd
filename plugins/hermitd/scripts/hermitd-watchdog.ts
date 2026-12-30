#!/usr/bin/env bun
/**
 * Single-shot watchdog for hermit autonomous sessions.
 *
 * Runs once per scheduler tick (systemd/launchd/cron), decides, acts, exits.
 * Can't hang or leak — the OS scheduler drives recurrence.
 *
 * Decision flow (declared ids, in order):
 *   harness-outcomes → pause-abort → standalone-clear → context-compact → keep-alive → telemetry-export → state-backup → chat-retention
 *   Config/runtime gates and snapshot
 *   dead-session → auth → stall-question → queue-wedge → api-failure
 *   → pending-question-stop → heartbeat-wedge → monitor-rearm
 *
 * Step 0e (state backup) sits with the 0a-0d family above the config gate: it is
 * model-free maintenance that must keep running on a hermit that never enabled
 * watchdog recovery. At-most-once, like the routine scheduler (lib/routines/due.ts
 * "persist before emit"): the cursor is consumed here, before the detached child
 * starts, so a failed spawn costs that window rather than risking a double run.
 * The doctor's `backup` check is the recovery path — it warns once two scheduled
 * windows pass without a success.
 *
 * Usage: bun scripts/hermitd-watchdog.ts [run|install|uninstall]
 *        (invoked by .hermit/bin/hermitd-watchdog run)
 */

import './lib/project-env-load';
import { cmdInstall, cmdUninstall } from './hermitd-watchdog-install';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { resolveResumeTarget } from './lib/resident-prompt';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireLock, releaseLock, pidAlive } from './lib/lockfile';
import { readUnfinished } from './lib/routines/unfinished';
import { passesExecutionBoundary, type BoundaryReason } from './lib/tasks';
import { evolveTurnRunning, readExecution } from './lib/turn-state';
import { contextPolicyHash } from './lib/context-policy';
import { utcISOStamp as utcStamp, currentHHMM, currentHHMMOrUTC, friendlyBoundary, parseDuration as parseDurationMs } from './lib/time';
import { writeRuntimeJson, readRuntimeJson, refuseProjectionRoot, STATE_DIR } from './lib/runtime';
import { tmuxSessionAlive, getSessionName as deriveSessionName } from './lib/tmux';
import { enqueue, failedLeg, readOutcome, upgradePending, type EnqueueResult, type QueueOutcome, type QueueRequest } from './lib/harness-mod';
import { appendEvent as appendUpgradeEvent, current as currentUpgrade, isTerminal as upgradeTerminal } from './lib/upgrade-attempt';
import { paneRootPids, collectTree, verifyTreeExited, claudeAlive } from './lib/proc';
import { residentLiveness, REAL_LIVENESS_DEPS, type LivenessVerdict } from './lib/resident-liveness';
import { postToSession } from './lib/peer-post';
import { findResident, type SessionEntry } from './lib/session-registry';
import { costLogPath, transcriptDirFor } from './lib/cc-compat';
import { parseKeepaliveUsage } from './lib/cost-log';
import { permissionRelayReachesAnyone } from './lib/permission-relay';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { evaluateBackupDue } from './lib/backup';
import { isPaused, pauseReasonLabel } from './lib/pause';
import { LOCKED, EN_MESSAGES, loadMessages, type Messages } from './lib/messages';
import { claudeStateFile, credentialsFilePath, defaultConfigDir, envAuthPresent, loginStatus, msUntilExpiry, resolveAuthMode } from './lib/setup-token';
import { isContainer } from './lib/container';
import { parseExpectPairs } from './lib/request-restart';
import { launchPing } from './lib/watchdog-ping';
import { writeFileAtomic } from './lib/md-write';
import { promptTokensOf as promptTokens, compactibleTokens, MAX_PLAUSIBLE_PROMPT_TOKENS, isOwnTurn } from './lib/context-signal';
import { readContextSurface } from './lib/context-surface';
import { runTelemetryExportIfDue } from './report-export';
import { ensureLedgerFile } from './lib/append-jsonl';
import { heartbeatHealth, PLUGIN_ROOT } from './lib/heartbeat/monitor-cmd';
import { routineHealth } from './lib/routines/arm';
import { bootMismatch } from './lib/monitor-health';
import { readBootId } from './lib/routines/registry';
import { accessPolicy, destinationsFor } from './lib/access';
import { operatorAutoModeFingerprint } from './lib/settings/operator-auto-mode';

type Json = any;

const CONFIG_PATH = '.hermit/config.json';
// Paths the decision cascade reaches through World.paths (watchdog-state.json,
// watchdog-events.jsonl, last-operator-action.json, compact-requested.json) are
// joined at their use sites off world.paths.stateDir, not pinned here.
const HERMIT_ROOT = path.resolve(STATE_DIR, '..'); // Registration commands carry the absolute state root.
const REAUTH_MARKER_JSON = path.join(STATE_DIR, 'reauth-relay.json');
/** A signed-in credential staged by the mint, waiting for this watchdog to commit it. */
const PENDING_CREDENTIAL_JSON = path.join(STATE_DIR, 'pending-credential.json');
/**
 * How long a staged sign-in stays committable. Every front door requests a restart
 * within seconds of staging, so anything older is a staging whose restart never
 * happened — and it has to expire rather than linger: while it exists the mint
 * refuses to start a second sign-in, so a permanent one would lock the operator out
 * of the very renewal path this feature exists to provide.
 */
const PENDING_CREDENTIAL_MAX_AGE_MS = 2 * 3600000;
/** Written by the relay when its own send failed. Honoured for a day, then retried. */
const RELAY_UNREACHABLE_JSON = path.join(STATE_DIR, 'relay-unreachable.json');
const RELAY_UNREACHABLE_MAX_AGE_MS = 24 * 3600000;
const REAUTH_MINT_SCRIPT = path.join(import.meta.dir, 'setup-token-mint.ts');
const SETTINGS_EDIT_SCRIPT = path.join(import.meta.dir, 'settings-edit.ts');
// Overridable so a test can point step 0e at a missing path and prove the tick survives.
const BACKUP_SCRIPT = process.env.HERMIT_BACKUP_SCRIPT || path.join(import.meta.dir, 'backup.ts');
// Backstop against PID reuse on a long-lived box; liveness is the real signal.
const REAUTH_MARKER_MAX_AGE_MS = 26 * 3600000;
// Skill-driven mints have no usable PID (verb per process), so age is the only
// signal — sized to the flow's own timeouts rather than the relay's ack wait.
const REAUTH_SKILL_MARKER_MAX_AGE_MS = 2 * 3600000;

// --- Injectable world ---

/**
 * The decision cascade's view of everything outside itself: the clock, the tmux
 * pane, the command queue, the filesystem, and where state lives. Gates take a World instead of
 * reaching for module-level constants and spawnSync directly, so a test can hand
 * them a fake and assert which gate decided what — rather than inferring it from
 * side effects observed through a subprocess with fake executables on PATH.
 *
 * Two implementations only: REAL_WORLD below (production, delegating to the same
 * lib functions the file already used) and whatever a test constructs.
 */
type ProcTree = ReturnType<typeof collectTree>;

export type World = {
  liveness: { ageSecs(): number | null };
  registry: { resident(runtime: Json): SessionEntry | null };
  notify: { operator: typeof pushOperatorMessage; maintainer: typeof pushMaintainerOnly };
  actions: {
    restart(...args: Parameters<typeof doRestart> extends [World, ...infer Rest] ? Rest : never): Promise<void>;
    nudge: typeof doNudge;
    reauth: typeof evaluateReauth;
  };
  /** The restart action's process and credential effects (doRestart drives them in order). */
  restart: {
    captureTree(sessionName: string): ProcTree;
    kill(sessionName: string): void;
    verifyExited(tree: ProcTree): Promise<{ orphaned: boolean; reportedPids: number[] }>;
    /** True when the committed sign-in switched the agent to another account or org. */
    commitCredential(): boolean;
    writeRuntime(runtime: Json): void;
    /** Spawn hermitd-start; false when the start binary is missing. */
    start(args: string[]): boolean;
  };
  proc: { heartbeatMonitorDead(): boolean; agentAlive(pid: unknown): boolean };
  clock: { nowMs(): number };
  tmux: { alive(s: string): boolean; capture(s: string): string | null };
  /** The core mod's command queue: the only way this watchdog runs a command in the session. */
  harness: { enqueue(request: QueueRequest): EnqueueResult; outcome(id: string): QueueOutcome | null };
  files: { readJson(p: string): Json | null; readText(p: string): string | null; writeJson(p: string, v: Json): void; rm(p: string): void };
  paths: { stateDir: string; hermitRoot: string; costLog: string };
  /** Per-tick memo for the resolved hygiene session id (one process per scheduler
   *  tick, so its lifetime is the tick). Lives on the world rather than in module
   *  scope so each fake world in a test starts cold. */
  memo: { hygieneSessionId?: string };
};

const REAL_WORLD: World = {
  liveness: { ageSecs: () => REAL_LIVENESS_DEPS().livenessAgeSecs() },
  registry: { resident: resolveResident },
  notify: { operator: pushOperatorMessage, maintainer: pushMaintainerOnly },
  actions: { restart: (...args) => doRestart(REAL_WORLD, ...args), nudge: doNudge, reauth: evaluateReauth },
  restart: {
    captureTree: (s) => collectTree(paneRootPids(s)),
    kill: (s) => { spawnSync('tmux', ['kill-session', '-t', s], { stdio: 'ignore' }); },
    verifyExited: verifyTreeExited,
    commitCredential: commitPendingCredential,
    writeRuntime: writeRuntimeJson,
    start: spawnStart,
  },
  proc: { heartbeatMonitorDead, agentAlive: (pid) => claudeAlive(pid) },
  clock: { nowMs: () => Date.now() },
  tmux: {
    alive: (s) => tmuxSessionAlive(s),
    capture: (s) => capturePane(s),
  },
  harness: {
    enqueue: (request) => enqueue(HERMIT_ROOT, request),
    outcome: (id) => readOutcome(HERMIT_ROOT, id),
  },
  files: {
    readJson,
    readText: (p) => { try { return fs.readFileSync(p, 'utf-8'); } catch { return null; } },
    writeJson,
    rm: (p) => { try { fs.rmSync(p); } catch {} },
  },
  paths: { stateDir: STATE_DIR, hermitRoot: HERMIT_ROOT, costLog: costLogPath() },
  memo: {},
};

// --- Utilities ---

function readJson(p: string): Json | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

/** Atomic write via tmp + rename. */
function writeJson(p: string, data: Json): void {
  try {
    writeFileAtomic(p, JSON.stringify(data, null, 2) + '\n', undefined, { temporary: `${p}.tmp` });
  } catch (e) {
    process.stderr.write(`[watchdog] write ${path.basename(p)}: ${e}\n`);
  }
}

/** Append one audit line to watchdog-events.jsonl. */
function appendEvent(action: string, reason: string, world: World = REAL_WORLD, extra: Json = {}): void {
  const line = JSON.stringify({ ts: worldStamp(world), action, reason, ...extra }) + '\n';
  try {
    const eventsPath = path.join(world.paths.stateDir, 'watchdog-events.jsonl');
    ensureLedgerFile(eventsPath);
    fs.appendFileSync(eventsPath, line);
  } catch (e) {
    process.stderr.write(`[watchdog] append_event: ${e}\n`);
  }
}

/** True when the newest watchdog-events.jsonl line has this action and reason. */
function lastEventIs(action: string, reason: string, world: World = REAL_WORLD): boolean {
  try {
    const fd = fs.openSync(path.join(world.paths.stateDir, 'watchdog-events.jsonl'), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const last = JSON.parse(buf.toString('utf8').trimEnd().split('\n').pop() ?? '');
      return last?.action === action && last?.reason === reason;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// --- Deterministic operator pushes (channel voice) ---
//
// The watchdog is out-of-process and single-shot, so a direct import of the
// async lib/channel-send.ts would require converting this whole file's
// control flow (including several interleaved process.exit(0) calls) to
// async. Instead it reaches the send through the channel-send.ts CLI via
// spawnSync — one more external effect alongside the tmux/pgrep/systemctl
// calls this file already shells out to, and spawnSync blocks until the
// child exits so a slow send can never race a process.exit that would kill
// it mid-flight.
const CHANNEL_SEND_SCRIPT = path.join(import.meta.dir, 'channel-send.ts');

// The operator's message catalog for all watchdog pushes. Loaded once from config
// and state/messages.json in tick() before any compose call fires; the compose
// functions default to this value at call time (tests override it by passing an
// explicit catalog). The watchdog is single-shot, so a module-level holder IS
// "pinned at run start".
let OPERATOR_MESSAGES: Messages = EN_MESSAGES;

/** Best-effort operator push. Watchdog lifecycle events are technical detail, so they
 * go to the chats the lab picked for that. Failure is logged, never blocks the
 * watchdog's real work. */
function pushOperatorMessage(text: string, neverHome = false): boolean {
  try {
    const r = spawnSync(process.execPath, [CHANNEL_SEND_SCRIPT, HERMIT_ROOT, ...(neverHome ? ['--notice'] : ['--tier', 'maintainer', '-'])], {
      input: neverHome ? JSON.stringify({ maintainer: text, fallback: 'findings' }) : text,
      timeout: 12000,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    // A notice exits 0 whatever became of it.
    const sent = r.status === 0 && (!neverHome || JSON.parse(r.stdout).status === 'delivered');
    if (!sent) appendEvent('push_failed', text.slice(0, 80));
    return sent;
  } catch (e) {
    appendEvent('push_failed', String(e).slice(0, 80));
    return false;
  }
}

/** Wake/recovery notices that must not reach the home chat. With no other chat for
 *  technical detail, only records the event and sends nothing. */
function pushMaintainerOnly(text: string): void {
  const config = readSettledConfig(HERMIT_ROOT);
  if (!destinationsFor(config, accessPolicy(config), 'technical').chats.some(chat => chat.route !== 'home')) {
    appendEvent('push_skipped', text.slice(0, 80));
    return;
  }
  pushOperatorMessage(text, true);
}

/** Current time as "HH:MM" in `timezone`, falling back to the UTC clock if the zone is invalid. */
function nowHHMM(timezone: string, ref?: Date): string {
  return currentHHMMOrUTC(timezone, ref);
}

/** Operator-language message for a watchdog restart. `resumed` says whether hermitd-start was
 *  asked to restore the conversation, so a fresh start never promises one. Reason `requested`
 *  marks a restart someone asked for (cmdRestart), whatever reason they gave. */
export function composeRestartMessage(reason: string, resumed: boolean, timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  const cause = m.t(reason === 'dead-process'
    ? 'watchdog_cause_not_running'
    : reason === 'upgrade'
      ? 'watchdog_cause_upgrade'
      : reason === 'rules'
        ? 'watchdog_cause_rules'
        : reason === 'requested'
          ? 'watchdog_cause_requested'
          : 'watchdog_cause_frozen');
  return m.t(resumed ? 'watchdog_restart_resumed' : 'watchdog_restart_fresh', { time: nowHHMM(timezone), cause });
}

/** Operator-language notice for a restart whose start never launched the agent. */
export function composeStartFailedMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_start_failed', { time: nowHHMM(timezone), command: LOCKED.host_start });
}

/** Operator-language message for a wedge episode after a failed wake. */
export function composeWedgeMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_wedge', { time: nowHHMM(timezone) });
}

/** Operator-language all-clear after a wedge episode that reached the notice stage. */
export function composeWedgeRecoveredMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_wedge_recovered', { time: nowHHMM(timezone) });
}

/** Operator-language message for an un-redirectable stalled question (PROP-024's fail-loud half).
 *  `waitingFor` is the session's own account of what it waits on (the registry's `waitingFor`). */
export function composeStallQuestionMessage(timezone: string, m: Messages = OPERATOR_MESSAGES, waitingFor?: string): string {
  // Claude Code reports `dialog open` for many dialogs and does not say which one.
  if (waitingFor === 'dialog open') {
    return m.t('watchdog_stall_dialog', { time: nowHHMM(timezone), command: LOCKED.host_attach });
  }
  const sentence = m.t('watchdog_stall_question', { time: nowHHMM(timezone) });
  if (!waitingFor) return sentence;
  return `${sentence}\n\n${waitingFor}`;
}

/** Operator-language notice for a launch whose session has not begun. The Claude app is not
 *  named: Remote Control connects only once the session exists. */
export function composeStartupStalledMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_startup_stalled', { time: nowHHMM(timezone), command: LOCKED.host_attach });
}

/** Operator-language notice for a native permission prompt the channel relay delivered to approvers. */
export function composeStallPermissionMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_stall_permission', { time: nowHHMM(timezone) });
}

/** Operator-language message for a session that stopped consuming its queued notifications. */
export function composeSessionWedgedMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_session_wedged', { time: nowHHMM(timezone) });
}

/** Operator-language message for a likely orphan (tmux gone, state still fresh). */
export function composeOrphanMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_orphan', { time: nowHHMM(timezone), command: LOCKED.orphan_command });
}

/** Operator-language message for an upgrade restart that loaded the same older copy again. */
export function composeUpgradeRestartIneffectiveMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_upgrade_restart_ineffective', { time: nowHHMM(timezone), command: LOCKED.update_command });
}

export function composeRestartDroppedMessage(timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  return m.t('watchdog_restart_dropped', { time: nowHHMM(timezone), command: LOCKED.restart_command });
}

/** Operator-language message for an upstream API failure — see ApiFailureVerdict. */
export function composeApiFailureMessage(
  verdict: ApiFailureVerdict, timezone: string, m: Messages = OPERATOR_MESSAGES,
): string {
  const time = nowHHMM(timezone);
  if (verdict.kind === 'api-unavailable') return m.t('watchdog_api_unavailable', { time, url: LOCKED.status_url });
  return verdict.resetAt
    ? m.t('watchdog_usage_limit', { time, reset: verdict.resetAt })
    : m.t('watchdog_usage_limit_no_reset', { time });
}

/**
 * Operator-language message for a login nobody can renew from chat. Unlike every other
 * message here it has to name a command, because there is no chat-side fix: the sign-in
 * happens on the machine the hermit runs on. `orphan` above sets the precedent.
 */
export function composeLapsedLoginMessage(
  timezone: string,
  inDocker: boolean = isContainer(),
  m: Messages = OPERATOR_MESSAGES,
): string {
  const fix = inDocker
    ? m.t('watchdog_lapsed_login_fix_docker', { login: LOCKED.docker_login, restart: LOCKED.docker_restart })
    : m.t('watchdog_lapsed_login_fix_host', {
      claude: LOCKED.host_claude, login: LOCKED.host_login, stop: LOCKED.host_stop, start: LOCKED.host_start,
    });
  return m.t('watchdog_lapsed_login', { time: nowHHMM(timezone), fix });
}

/** The auth-failure notice for a hermit whose credential comes from its environment.
 *  Deliberately says nothing about signing in: an API key, bearer token, or cloud
 *  provider is not a login the hermit can re-mint, and the relay has nothing to offer. */
export function composeEnvAuthFailureMessage(
  timezone: string,
  m: Messages = OPERATOR_MESSAGES,
): string {
  return m.t('watchdog_env_auth_failure', { time: nowHHMM(timezone) });
}

/**
 * Focus argument for the watchdog-queued `/compact`. Never operator-facing (it is read
 * by Claude, not shown in a channel), so no catalog, unlike the compose*Message
 * functions above.
 */
export function composeCompactSteeringMessage(): string {
  return 'focus on unfinished work, pending operator items, and in-flight decisions';
}

/** Operator-language message for a forced pause enforcement (any reason). */
export function composePauseMessage(reason: string, until: string | null, timezone: string, m: Messages = OPERATOR_MESSAGES): string {
  const label = pauseReasonLabel(reason, m);
  // Fall back to the indefinite phrasing when `until` is absent or unparseable —
  // a malformed timestamp shouldn't leak a raw ISO string to the operator. Dated
  // form (not bare HH:MM) so a resume days/weeks out isn't read as minutes away.
  const valid = until != null && !isNaN(new Date(until).getTime());
  if (!valid) return m.t('watchdog_paused_until_resume', { label });
  return m.t('watchdog_paused_until_date', { label, boundary: friendlyBoundary(until as string, timezone) });
}

/** Seconds elapsed since an ISO-8601 timestamp, or null when unparseable. */
function ageSecs(ts: string, world: World = REAL_WORLD): number | null {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return (world.clock.nowMs() - d.getTime()) / 1000;
}

/** utcStamp read off the world clock, so a fake clock produces a fixed stamp. */
function worldStamp(world: World): string {
  return utcStamp(new Date(world.clock.nowMs()));
}

// --- Tmux helpers ---

/** Capture pane content as text, or null on failure. */
function capturePane(sessionName: string): string | null {
  try {
    const r = spawnSync('tmux', ['capture-pane', '-p', '-t', sessionName], {
      encoding: 'utf-8',
      timeout: 5000,
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null;
    return r.stdout;
  } catch {
    return null;
  }
}

/** SHA-256 hash of the current pane content, or null on failure. */
function getPaneHash(sessionName: string, world: World = REAL_WORLD): string | null {
  const content = world.tmux.capture(sessionName);
  return content === null ? null : crypto.createHash('sha256').update(content).digest('hex');
}

// A wedged session is shape-independent: whatever holds stdin (a dialog the registry
// does not report, a modal from a future CC release, a hung render),
// the harness keeps ENQUEUEING monitor notifications it never DEQUEUES. On the live
// 2026-08-17 incident that signal ran for ~2.5 days — 16 straight enqueues, zero
// dequeues — while every pane-shaped check stayed silent. Reading only the tail of
// the transcript keeps this cheap; transcripts reach megabytes.
const WEDGE_QUEUE_STALE_SECS = 30 * 60;
const QUEUE_TAIL_BYTES = 64 * 1024;

/**
 * Verdict on the newest queue-operation in a transcript tail.
 * 'wedged' — the last queue record is an enqueue older than the threshold.
 * 'draining' — the last queue record is a dequeue/remove, or an enqueue still inside
 *   the threshold. Only queue records are read: measured enqueue→drain gaps top out
 *   around 5 minutes, so the 30-minute threshold already absorbs a long turn.
 * 'unknown' — no queue records at all (fail-open: a fresh or quiet session).
 * Records before `sinceMs` (the current boot) are ignored: a resumed session appends to
 * the dead session's transcript, whose last enqueue was never going to drain.
 */
export function classifyQueueTail(tailText: string, nowMs: number, staleSecs = WEDGE_QUEUE_STALE_SECS, sinceMs: number | null = null): 'wedged' | 'draining' | 'unknown' {
  let last: { op: string; ts: number } | null = null;
  for (const line of tailText.split('\n')) {
    if (!line.includes('"queue-operation"')) continue;
    let rec: Json;
    try { rec = JSON.parse(line); } catch { continue; } // a truncated first line is expected
    if (rec?.type !== 'queue-operation' || typeof rec.operation !== 'string') continue;
    // A task notification with no <task-id> is a passive harness notice (CC 2.1.308
    // queues "hook was skipped" ones at every /clear). Nothing drains it until the next
    // prompt, so a quiet session would read as wedged; only task-id notices wake a turn.
    if (rec.operation === 'enqueue' && typeof rec.content === 'string'
      && rec.content.startsWith('<task-notification>') && !rec.content.includes('<task-id>')) continue;
    const ts = Date.parse(String(rec.timestamp ?? ''));
    if (Number.isNaN(ts) || (sinceMs !== null && ts < sinceMs)) continue;
    if (last === null || ts >= last.ts) last = { op: rec.operation, ts };
  }
  if (last === null) return 'unknown';
  if (last.op !== 'enqueue') return 'draining';
  return nowMs - last.ts > staleSecs * 1000 ? 'wedged' : 'draining';
}

// A harness-side API failure (usage limit, 529/500 overload, mid-response server
// error) renders as an ordinary assistant response, exactly like the lapsed-login
// case above — no modal, no terminal anchor. But unlike a pane scan, CC records
// these structurally in the transcript: the failing turn's assistant record carries
// `isApiErrorMessage: true` and `message.model: "<synthetic>"`. Verified against 48
// real records across live sessions: 48/48 carry both fields, and prose that merely
// quotes an error string (a docstring, a test fixture, this very file's comments)
// lands in a normal assistant record with a real model id, so it cannot match. That
// immunity is why this reads the structural flag instead of pane text.
//
// Auth failures (`Login expired`, `401 Invalid API key`) are deliberately excluded:
// the auth tier notifies for those from the StopFailure stamp, and matching them
// here too would double-notify the operator for one event.
// CC composes the limit line as `You've hit your ${label}…`, where the label is one
// of a fixed set — `session limit`, `weekly limit`, `Opus limit`, `Sonnet limit`,
// `Fable limit`, `individual usage limit`, `individual spend limit`, `usage credit
// limit`, `monthly spend limit` — so matching one label would leave the multi-day
// weekly lockout silent, which is the case an operator most needs told. Match the
// frame instead of the label. `reached` covers the second phrasing CC uses for a
// per-model limit. Loose text matching is safe inside the structural gate above:
// only a harness-emitted failure record ever reaches it.
const USAGE_LIMIT_RE = /\b(?:hit|reached) your [^\n]{0,40}\blimit\b/i;
// Bounded on purpose: CC appends a subline to the same line (`, or switch models to
// keep working.`, ` try /model sonnet for more runway`), and an unbounded capture
// would paste that whole tail into "It will resume on its own at …".
const USAGE_LIMIT_RESET_RE = /resets\s+([^\n(·,.]{1,30})/i;
const API_UNAVAILABLE_RE = /API Error:.*(529 Overloaded|500 Internal server error|Server error mid-response)/i;

export type ApiFailureVerdict = { kind: 'usage-limit'; resetAt: string | null } | { kind: 'api-unavailable' };

/** Newest assistant record in a transcript tail, with its parsed timestamp, or null
 *  when the tail carries none. Mirrors classifyQueueTail's tolerant JSONL scan — a
 *  truncated first line from the byte-bounded tail read is expected. */
function newestAssistantRecord(tailText: string): { rec: Json; ts: number } | null {
  let newest: { rec: Json; ts: number } | null = null;
  for (const line of tailText.split('\n')) {
    if (!line.includes('"role":"assistant"')) continue;
    let rec: Json;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type !== 'assistant' || rec.message?.role !== 'assistant') continue;
    const ts = Date.parse(String(rec.timestamp ?? ''));
    if (Number.isNaN(ts)) continue;
    if (newest === null || ts >= newest.ts) newest = { rec, ts };
  }
  return newest;
}

/** Usage-limit verdict for a rendered failure message, or null when it carries no limit
 *  line. The line and its reset clause read the same whichever source supplied the text,
 *  a synthetic transcript record or the StopFailure stamp's last assistant message. */
function matchUsageLimit(text: string): ApiFailureVerdict | null {
  if (!USAGE_LIMIT_RE.test(text)) return null;
  const reset = text.match(USAGE_LIMIT_RESET_RE);
  return { kind: 'usage-limit', resetAt: reset?.[1]?.trim() || null };
}

/** Verdict on one assistant record, or null when it isn't a recognised upstream API
 *  failure. Separate from classifyApiFailureTail so the 3d tier, which already holds
 *  the newest record, does not rescan the tail to reach it. */
function verdictFromAssistantRecord(rec: Json): ApiFailureVerdict | null {
  if (rec.isApiErrorMessage !== true || rec.message?.model !== '<synthetic>') return null;

  const content = rec.message?.content;
  const text = Array.isArray(content) && content[0]?.type === 'text' ? String(content[0].text ?? '') : '';

  const usageLimit = matchUsageLimit(text);
  if (usageLimit) return usageLimit;
  if (API_UNAVAILABLE_RE.test(text)) return { kind: 'api-unavailable' };
  return null; // auth failure or an unrecognised synthetic record — not this tier's job
}

/** Verdict on the newest assistant record in a transcript tail, or null when it isn't
 *  a recognised upstream API failure (including: no failure, an auth failure, or a
 *  healthy record newer than any failure). */
export function classifyApiFailureTail(tailText: string): ApiFailureVerdict | null {
  const newest = newestAssistantRecord(tailText);
  return newest === null ? null : verdictFromAssistantRecord(newest.rec);
}

/** Verdict on a `state/stop-failure.json` stamp (stop-failure-stamp.ts's record of a
 *  StopFailure payload), or null when its category isn't this tier's — an auth failure,
 *  a model error, or no `error` at all.
 *
 *  The typed category replaces the structural gate the transcript path needs: only CC
 *  fires StopFailure, so there is no quoted-text case to defend against here. The live
 *  payload key is `error` (probed on CC 2.1.261); the docs spell it `error_type`, and a
 *  payload carrying only that classifies as null — the transcript tail stays the
 *  fallback, so an upstream rename degrades to today's behavior rather than to silence.
 *  `rate_limit` covers both a usage lockout and upstream throttling, so it is the one
 *  category still split on text. */
export function classifyStopFailureStamp(stamp: Json): ApiFailureVerdict | null {
  const error = stamp?.error;
  if (error === 'rate_limit') {
    const text = typeof stamp.last_assistant_message === 'string' ? stamp.last_assistant_message : '';
    return matchUsageLimit(text) ?? { kind: 'api-unavailable' };
  }
  if (error === 'overloaded' || error === 'server_error') return { kind: 'api-unavailable' };
  return null;
}

/** Tail of the active harness transcript, or null when it cannot be located/read.
 *  Takes the transcript UUID recorded in runtime.json, already read by main(). */
function readTranscriptTail(transcriptId: string | null, world: World = REAL_WORLD, configDir?: string): string | null {
  if (!transcriptId) return null; // no transcript recorded yet — nothing to judge
  // hermitRoot is repo-relative ('.hermit'), and CC keys transcript dirs by
  // ABSOLUTE project path — resolve against cwd rather than path.dirname (which yields '.').
  const projectRoot = path.resolve(world.paths.hermitRoot, '..');
  const file = path.join(transcriptDirFor(projectRoot, configDir), `${transcriptId}.jsonl`);
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const start = Math.max(0, size - QUEUE_TAIL_BYTES);
      const len = size - start;
      const buf = Buffer.alloc(len);
      // readSync may return a short read; slice to what was actually read so a
      // zero-filled remainder can't inject NUL bytes into the newest lines — the
      // same guard report-export.ts's bounded tail read carries.
      const bytesRead = fs.readSync(fd, buf, 0, len, start);
      return buf.subarray(0, bytesRead).toString('utf-8');
    } finally { fs.closeSync(fd); }
  } catch {
    return null; // absent/unreadable transcript is not evidence of a wedge
  }
}

// --- Lifecycle lock ---

/** The lifecycle lock file under the world's state dir. Must resolve to the same
 *  path as lib/runtime's LIFECYCLE_LOCK for the real world — hermitd-start and
 *  hermitd-stop lock via that constant, and the two only exclude each other while
 *  both name the same file. */
function lifecycleLockPath(world: World): string {
  return path.join(world.paths.stateDir, '.lifecycle.lock');
}

/** Non-blocking exclusive lock. Returns true on success, false when held. */
function tryAcquireLifecycleLock(world: World = REAL_WORLD): boolean {
  try {
    fs.mkdirSync(world.paths.stateDir, { recursive: true });
    return acquireLock(lifecycleLockPath(world));
  } catch {
    return false;
  }
}

// --- State readers ---

/** Seconds since last modification, or null if absent. */
function getFileAgeSecs(p: string, world: World = REAL_WORLD): number | null {
  try {
    return (world.clock.nowMs() - fs.statSync(p).mtimeMs) / 1000;
  } catch {
    return null;
  }
}

/** True if the current time in `timezone` is within the active_hours window. Pass `ref` to override the reference instant. */
export function inActiveHours(activeHours: Json, timezone: string, ref?: Date): boolean {
  try {
    const start = String(activeHours.start ?? '00:00');
    const end = String(activeHours.end ?? '23:59');
    if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return true; // fail-open on malformed window
    const now = currentHHMM(timezone, ref);
    if (now === null) return true; // fail-open on unparseable tz
    return start <= now && now < end; // end-exclusive, matching heartbeat.ts precheck
  } catch {
    return true; // fail-open
  }
}

/** Seconds since last-operator-action.json was written, or null if absent. */
function getOperatorLastActionAgeSecs(world: World = REAL_WORLD): number | null {
  const data = world.files.readJson(path.join(world.paths.stateDir, 'last-operator-action.json'));
  if (!data || !data.at) return null;
  return ageSecs(data.at, world);
}

function checkProcessRunning(pattern: string): boolean {
  return spawnSync('pgrep', ['-f', pattern], { stdio: 'ignore' }).status === 0;
}

/** ERE metacharacter escape, for embedding a literal path in a `pgrep -f` pattern. */
function ereEscape(literal: string): string {
  return literal.replace(/[.[\]{}()*+?^$|\\]/g, '\\$&');
}

/**
 * True when THIS hermit's heartbeat monitor subprocess is not running.
 *
 * Anchored on this hermit's own state dir, not on the bare script name: `pgrep`
 * scans the whole PID namespace, and `docker.fleet_mesh` hermits deliberately
 * SHARE one (`pid: container:hermit-fleet-pidns`). A bare `heartbeat-monitor.sh`
 * match there finds a SIBLING hermit's monitor and reports this hermit's dead
 * one as alive, permanently suppressing the pane-frozen restart escalation.
 * The monitor is registered as `bash <script> <interval> $PWD/.hermit`
 * (heartbeat/SKILL.md § start), so the resolved hermit root disambiguates it.
 */
function heartbeatMonitorDead(): boolean {
  const root = ereEscape(path.resolve(HERMIT_ROOT));
  return !checkProcessRunning(`heartbeat-monitor\\.sh .*${root}`);
}

function readWatchdogState(world: World = REAL_WORLD): Json {
  const data = world.files.readJson(path.join(world.paths.stateDir, 'watchdog-state.json'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { consecutive_stale: 0, last_pane_hash: null, last_nudge_at: null };
  }
  return data;
}

/** The StopFailure stamp, or null when absent/unreadable. Written by
 *  stop-failure-stamp.ts, deleted by stop-pipeline.ts on the next healthy Stop. */
function readStopFailureStamp(world: World = REAL_WORLD): Json | null {
  const data = world.files.readJson(path.join(world.paths.stateDir, 'stop-failure.json'));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function writeWatchdogState(state: Json, world: World = REAL_WORLD): void {
  state.last_check_at = worldStamp(world);
  world.files.writeJson(path.join(world.paths.stateDir, 'watchdog-state.json'), state);
}

// --- Queued harness commands ---
//
// Nothing here types into the resident's pane. A command goes to the core mod's queue,
// which runs it natively once the main turn is idle and never answers an open dialog;
// its outcome is what Claude Code reported, read back on a later tick.

const HARNESS_RESULT_EVENTS = {
  compact: 'context-compact-result',
  clear: 'context-clear-result',
  keep_alive: 'context-keepalive-result',
  rearm: 'monitor-rearm-result',
  nudge: 'nudge-result',
  pause: 'pause-abort-result',
} as const;
type HarnessKind = keyof typeof HARNESS_RESULT_EVENTS;
// An outcome is kept a day; a request still unread past that will never resolve.
const HARNESS_REQUEST_MAX_AGE_MS = 24 * 3600 * 1000;

type Queued = { ok: true; id: string } | { ok: false; reason: GuardReason };

/** Queues one request and records it as this watchdog's pending `kind` on `ws`. */
function queueHarness(world: World, ws: Json, kind: HarnessKind, request: QueueRequest, extra: Json = {}): Queued {
  const result = world.harness.enqueue(request);
  if (result.status !== 'queued') return { ok: false, reason: result.reason === 'mod_not_loaded' ? 'mod-not-loaded' : 'shutdown-stamp' };
  ws.harness_requests = { ...(harnessRequests(ws)), [kind]: { id: result.id, at: worldStamp(world), ...extra } };
  return { ok: true, id: result.id };
}

function harnessRequests(ws: Json): Record<string, Json> {
  return ws.harness_requests && typeof ws.harness_requests === 'object' && !Array.isArray(ws.harness_requests) ? ws.harness_requests : {};
}

/** Settles each request this watchdog queued that has an outcome. Never deletes an outcome. */
export function readHarnessOutcomes(world: World): void {
  const ws = readWatchdogState(world);
  const pending = harnessRequests(ws);
  let changed = false;
  for (const kind of Object.keys(HARNESS_RESULT_EVENTS) as HarnessKind[]) {
    const request = pending[kind];
    if (!request || typeof request.id !== 'string') continue;
    const outcome = world.harness.outcome(request.id);
    if (!outcome) {
      const age = ageSecs(String(request.at ?? ''), world);
      if (age !== null && age * 1000 < HARNESS_REQUEST_MAX_AGE_MS) continue;
      appendEvent(HARNESS_RESULT_EVENTS[kind], 'unknown: outcome_missing', world);
    } else {
      const failed = failedLeg(outcome);
      const status = failed?.status ?? 'ok';
      appendEvent(HARNESS_RESULT_EVENTS[kind], failed?.text ? `${status}: ${failed.text}` : status, world);
      // A compaction counts only once Claude Code reported it; any other outcome keeps it due.
      if (kind === 'compact' && status === 'ok') {
        ws.last_compacted_at = outcome.finished_at;
        ws.last_compacted_cost_ts = request.cost_ts ?? null;
        world.files.rm(path.join(world.paths.stateDir, 'compact-requested.json'));
      }
    }
    if (kind === 'keep_alive') settleKeepalive(ws, request, outcome);
    delete pending[kind];
    changed = true;
  }
  if (changed) {
    ws.harness_requests = pending;
    writeWatchdogState(ws, world);
  }
}

type KeepaliveState = {
  session_id: string;
  reset_at: string | null;
  gap_at: number;
  finished_at?: string;
  failed_at?: string;
  cache_miss?: true;
};

function settleKeepalive(ws: Json, request: Json, outcome: QueueOutcome | null): void {
  const state: KeepaliveState | undefined = ws.keep_alive;
  if (!state || state.session_id !== request.session_id || state.reset_at !== request.reset_at
    || state.gap_at !== request.gap_at) return;
  const leg = outcome?.legs.find(leg => leg.command === '/keepalive');
  if (outcome && leg?.status === 'ok') {
    const { cacheReadTokens } = parseKeepaliveUsage(leg.text);
    if (cacheReadTokens >= request.prompt_tokens / 2) state.finished_at = outcome.finished_at;
    else state.cache_miss = true;
  } else {
    state.failed_at = request.own_at;
  }
}

// --- Actions ---

/** Delete the pending-credential pointer and its staging dir, if any. */
function clearPendingCredential(stagedDir?: string): void {
  try {
    fs.unlinkSync(PENDING_CREDENTIAL_JSON);
  } catch {}
  if (stagedDir) {
    try {
      fs.rmSync(stagedDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Move a staged claude.ai sign-in into place. Called from inside doRestart's
 * kill→verify→start boundary and nowhere else, because that is the only window in
 * which no session is refreshing `.credentials.json` underneath the write.
 *
 * Only the sign-in changes hands. The live file also holds other credentials Claude
 * Code keeps there, such as remote MCP servers' OAuth tokens under `mcpOAuth`, so the
 * staged `claudeAiOauth` is merged into it rather than replacing it: a whole-file swap
 * would sign every one of those servers out. The previous file is copied aside first
 * and the merge lands atomically, so the live file is never missing. An unreadable
 * live file is replaced by the staged one. A staged file that did not survive the
 * wait is dropped and the restart proceeds on whatever the live dir already holds.
 *
 * Never throws: this runs between the kill and the spawn inside doRestart, where an
 * exception would abort the restart with the session already dead. Returns true only
 * when it committed a sign-in the mint marked as another account or org.
 */
function commitPendingCredential(): boolean {
  const pending = readJson(PENDING_CREDENTIAL_JSON);
  if (!pending || typeof pending.staged_dir !== 'string' || !pending.staged_dir) return false;

  const stagedDir: string = pending.staged_dir;
  const configDir = defaultConfigDir();
  const clear = () => clearPendingCredential(stagedDir);

  // Staleness first. A staging that outlived its restart (the restart aborted on
  // survivors, the lock was held, requestRestart never landed) must not be committed
  // by some unrelated restart days later: `usable` is a local read, so an abandoned
  // sign-in still reads usable long after it stopped working, and committing it would
  // replace a working credential and take the hermit dark.
  const stagedAge = ageSecs(pending.staged_at ?? '');
  if (stagedAge === null || stagedAge * 1000 > PENDING_CREDENTIAL_MAX_AGE_MS) {
    clear();
    appendEvent('credential-commit-skipped', `stale staging (${stagedAge === null ? 'undated' : `${Math.round(stagedAge / 60)}m old`})`);
    return false;
  }

  // Re-checked here, not trusted from the mint: the mint ran minutes to hours ago.
  // Only a lapsed verdict drops it. No verdict commits anyway: the mint read this
  // staging as usable before pointing at it, the staleness check above bounds how long
  // ago that was, and the live file is backed up before the merge.
  const { state } = loginStatus(stagedDir);
  if (state === 'lapsed') {
    clear();
    appendEvent('credential-commit-skipped', state);
    return false;
  }

  const live = credentialsFilePath(configDir);
  try {
    fs.mkdirSync(configDir, { recursive: true });
    const staged = JSON.parse(fs.readFileSync(credentialsFilePath(stagedDir), 'utf8'));
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(live, 'utf8');
    } catch {}
    let current: Json = null;
    if (raw !== null) {
      writeFileAtomic(`${live}.pre-login.bak`, raw, 0o600);
      try {
        current = JSON.parse(raw);
      } catch {}
    }
    const merged = current && typeof current === 'object' && !Array.isArray(current)
      ? { ...current, claudeAiOauth: staged.claudeAiOauth }
      : staged;
    writeFileAtomic(live, JSON.stringify(merged), 0o600);
    copyOauthAccount(stagedDir);
    clear();
    // Recorded now rather than by the mint: the mode is only true once the
    // credential it names is the one the next session will actually read.
    spawnSync(process.execPath, [SETTINGS_EDIT_SCRIPT, path.join(HERMIT_ROOT, 'config.json'), 'set', 'auth_mode', 'login'], {
      stdio: 'ignore',
    });
    appendEvent('credential-committed', state === 'usable' ? 'login' : 'login (no status verdict)');
    return pending.account_changed === true;
  } catch (e) {
    // The write is atomic, so a failure leaves the live file as it was and the
    // restart proceeds on the credential the hermit already had.
    appendEvent('credential-commit-skipped', `commit failed: ${e}`);
    clear();
    return false;
  }
}

/**
 * Carry the signed-in identity across. `claude auth status` reads the email and org
 * from `.claude.json`'s `oauthAccount`, not from the credential file (probed), so a
 * commit that moved only `.credentials.json` would leave the hermit authenticated as
 * the new account while still reporting the old one.
 */
function copyOauthAccount(stagedDir: string): void {
  try {
    const staged = JSON.parse(fs.readFileSync(claudeStateFile(stagedDir), 'utf8'));
    if (!staged?.oauthAccount) return;
    const livePath = claudeStateFile();
    let live: Json = {};
    if (fs.existsSync(livePath)) {
      // Parse failure means "don't touch it". `.claude.json` carries the harness's
      // whole per-user state (installed plugins, trusted folders, onboarding), so
      // rewriting an unreadable one as `{oauthAccount}` would trade a wrong email
      // in `claude auth status` for a wiped Claude Code config.
      try {
        live = JSON.parse(fs.readFileSync(livePath, 'utf8'));
      } catch {
        return;
      }
      if (!live || typeof live !== 'object' || Array.isArray(live)) return;
    }
    live.oauthAccount = staged.oauthAccount;
    writeFileAtomic(livePath, JSON.stringify(live, null, 2) + '\n');
  } catch {}
}

/** Try-acquire lock, mark runtime, kill session, verify the old tree died, spawn hermitd-start.
 *  `requested` is true for restarts someone asked for (cmdRestart: manual, login renewal).
 *  Those, upgrade and rules restarts are planned: they resume under their own cap instead
 *  of the hourly loop guard. Detected restarts resume too.
 *  Process and credential effects go through `world.restart`, so a test world can
 *  drive each step and outcome in process. */
export async function doRestart(world: World, sessionName: string, reason: string, runtime: Json, timezone: string, requested = false): Promise<void> {
  if (!tryAcquireLifecycleLock(world)) {
    process.stderr.write('[watchdog] lifecycle lock held — backing off restart\n');
    return;
  }
  const lock = lifecycleLockPath(world);
  const fx = world.restart;

  const planned = reason === 'upgrade' || reason === 'rules' || requested;
  try {
    // A start at a terminal can have moved the agent to the foreground since this tick read
    // the record. Restarting from the old record would put a second agent beside it.
    if (runtime.runtime_mode !== 'interactive' && readRuntimeJson(world.paths.stateDir)?.runtime_mode === 'interactive') return;
    // Mark runtime before killing so resident-start recovery sees the reason
    if (planned) {
      runtime.planned_restart_at = new Date().toISOString();
    } else {
      runtime.last_error = 'unclean_shutdown';
    }
    runtime.watchdog_restart_reason = reason;
    fx.writeRuntime(runtime);

    // Capture the pane's process tree BEFORE the kill so we can verify the old
    // claude actually died. (For a dead-session restart tmux is already gone, so
    // this is empty and the restart proceeds unchanged.)
    const tree = fx.captureTree(sessionName);
    fx.kill(sessionName);
    const { orphaned, reportedPids } = await fx.verifyExited(tree);

    if (orphaned) {
      // The old process survived the kill. Spawning a replacement now would
      // recreate the duplicate-instance incident, so abort and alert instead.
      // The old process lives on, so a later death is not this planned restart.
      delete runtime.planned_restart_at;
      fx.writeRuntime(runtime);
      releaseLock(lock);
      appendEvent('restart-aborted', `survivors: ${reportedPids.join(' ')}`, world);
      process.stderr.write(`[watchdog] restart aborted — process survived kill: ${reportedPids.join(' ')}\n`);
      world.notify.operator(composeOrphanMessage(timezone));
      // Same episode as the orphan verdict the next tick sees: one notice covers both.
      const ws = readWatchdogState(world);
      ws.orphan_notified = true;
      writeWatchdogState(ws, world);
      return;
    }

    // The one moment nothing is holding the credential file: the old session is
    // verifiably dead and the new one has not started. A renewal written at any
    // other time can be clobbered by the resident's own ~8-hourly refresh, which is
    // why the mint stages it and leaves the commit here.
    // A resumed session whose account changed waits at Claude Code's account dialog
    // for a person, so a sign-in to another account or org starts fresh.
    const accountChanged = fx.commitCredential();

    // Release before spawning hermitd-start (it re-acquires)
    releaseLock(lock);

    // Resume unless there is no conversation or the restart is inside its own loop guard:
    // detected and planned (upgrade, rules, requested) restarts are guarded separately, so a
    // planned restart never makes the next crash start fresh. hermitd-start applies
    // resolveResumeTarget's checks.
    const id = runtime.cc_session_id;
    const ws = readWatchdogState(world);
    const sinceLast = typeof ws.last_restart_at === 'string' ? ageSecs(ws.last_restart_at, world) : null;
    const recentPlanned = (Array.isArray(ws.planned_restarts) ? ws.planned_restarts : []).filter((at: unknown) => {
      const age = typeof at === 'string' ? ageSecs(at, world) : null;
      return age !== null && age < RESUME_LOOP_GUARD_SECS;
    });
    const loopSkip = planned
      ? (recentPlanned.length >= PLANNED_RESTART_CAP ? 'planned-loop' : null)
      : (sinceLast !== null && sinceLast < RESUME_LOOP_GUARD_SECS ? 'recent-restart' : null);
    const initialSkip = typeof id !== 'string' || !id.trim() ? 'no-session-id' : accountChanged ? 'account-changed' : loopSkip;
    if (planned) ws.planned_restarts = [...recentPlanned, worldStamp(world)];
    else ws.last_restart_at = worldStamp(world);
    // A start stamps `launched_at` and clears `session_pid` once it launches, and the session
    // stamps its pid when it begins. The same launch, or no pid, at the next dead session means
    // the start announced last time failed. Say that once, then stay quiet.
    const launch = runtime.launched_at ?? null;
    const startFailed = reason === 'dead-process' && !requested && ws.restart_notified_launch !== undefined
      && (ws.restart_notified_launch === launch || runtime.session_pid === null);
    const failureTold = startFailed && ws.start_failed_told === true;
    ws.restart_notified_launch = launch;
    ws.start_failed_told = failureTold;
    writeWatchdogState(ws, world);
    const target = initialSkip ? { skip: initialSkip } : resolveResumeTarget(runtime, path.resolve(world.paths.hermitRoot, '..'), runtime.config_dir);
    const resumed = 'id' in target;
    const resumeArgs = resumed ? ['--resume', target.id] : [];
    const resumeDetail = resumed ? `resume ${target.id}` : `fresh: ${target.skip}`;
    const startPresent = fx.start(runtime.runtime_mode === 'interactive' ? resumeArgs : [...resumeArgs, '--from-watchdog']);
    // doctor-check.ts checkWatchdog counts `upgrade,` and `rules,` reasons and `requested: true` as planned.
    appendEvent('restart', `${reason}, tree-verified, ${resumeDetail}`, world, requested ? { requested: true } : {});
    process.stderr.write(`[watchdog] attempting restart of "${sessionName}", reason: ${reason}\n`);
    // Only announce a restart attempt when the start binary is actually present.
    // The lock is already released above, so a slow send never holds it.
    if (startPresent && !failureTold) {
      const sent = world.notify.operator(startFailed ? composeStartFailedMessage(timezone) : composeRestartMessage(requested ? 'requested' : reason, resumed, timezone));
      if (startFailed && sent) writeWatchdogState({ ...readWatchdogState(world), start_failed_told: true }, world);
    }
  } catch (e) {
    process.stderr.write(`[watchdog] restart failed: ${e}\n`);
  } finally {
    releaseLock(lock); // no-op once already released
  }
}

/** Spawn hermitd-start detached and unref'd. Returns whether the start binary is
 *  present: a missing binary makes spawn fail asynchronously via the 'error'
 *  handler, after the caller has moved on, so presence is the synchronous signal. */
function spawnStart(args: string[]): boolean {
  const startBin = '.hermit/bin/hermitd-start';
  const child = spawn(startBin, args, {
    detached: true,
    stdio: 'ignore',
    // No explicit env: hermitd-start reads the setup token from defaultConfigDir()
    // and forwards CLAUDE_CONFIG_DIR into the new session's tmux env-file, and
    // adoptSessionConfigDir() already assigned the session's own value onto
    // process.env on both paths that reach here — which spawn passes on by default.
  });
  child.on('error', (e) => process.stderr.write(`[watchdog] restart failed: ${e}\n`));
  child.unref();
  return fs.existsSync(startBin);
}

// --- Re-auth relay (step 3a) ---
//
// A lapsed setup-token leaves the hermit alive but unable to reach the API, and
// no amount of restarting fixes that — only a human browser tap does. The relay
// is the deterministic recovery: ask the operator over their channel, mint a
// fresh token, install it, restart. No model in the loop, because by definition
// the model can't run.
//
// Note what is deliberately NOT suppressed: dead-session restart (step 3) still
// fires during a relay. The relay polls the channel log for the operator's
// reply, and inbound messages only reach that log through the channel plugin
// living inside the claude session — so keeping the session up, even 401-dead,
// is what makes the reply reachable at all.

/** True when a relay process is genuinely still working. Clears a dead marker. */
function reauthRelayActive(): boolean {
  // A staged sign-in waiting for the next restart IS a renewal in flight — the mint
  // process is already gone, and spawning another would reset the staging dir out
  // from under a credential this watchdog has been told to commit.
  //
  // Past that window the staging is abandoned (its restart never happened) and has
  // to be dropped here, not merely ignored: the mint refuses to start while a
  // pointer exists, so leaving one behind would make every subsequent relay spawn a
  // process that exits immediately while this tick still reported 'spawned' — the
  // hermit would sit expired forever, supervising nothing and never renewing.
  const pending = readJson(PENDING_CREDENTIAL_JSON);
  if (pending) {
    const age = ageSecs(pending.staged_at ?? '');
    if (age !== null && age * 1000 < PENDING_CREDENTIAL_MAX_AGE_MS) return true;
    clearPendingCredential(typeof pending.staged_dir === 'string' ? pending.staged_dir : undefined);
    appendEvent('credential-commit-skipped', 'cleared abandoned staging');
  }
  const marker = readJson(REAUTH_MARKER_JSON);
  if (!marker) return false;
  const age = ageSecs(marker.updated_at ?? marker.started_at ?? '');
  const isSkillMode = marker.mode === 'skill';
  // The /relogin skill drives the mint one verb at a time, each its own
  // short-lived process, so its recorded PID is always dead by the time we look.
  // Age is the only usable signal there — and it has to be one, because
  // otherwise we read a live flow as abandoned and spawn a relay whose
  // startMint() kills the pane holding the operator's pending sign-in link.
  // Its window is the flow's own timeouts (link 90s + code 30m + token 3m),
  // not the relay's 24h operator-ack wait.
  const maxAge = isSkillMode ? REAUTH_SKILL_MARKER_MAX_AGE_MS : REAUTH_MARKER_MAX_AGE_MS;
  const tooOld = age === null || age * 1000 > maxAge;
  // Liveness over age: a relay legitimately waits many hours for the operator to
  // reach a browser, so only a dead PID (or an absurd age) means abandoned — skill
  // mode has no PID to check, so age alone is its liveness signal.
  if (!tooOld && (isSkillMode || (typeof marker.pid === 'number' && pidAlive(marker.pid)))) return true;
  try {
    fs.unlinkSync(REAUTH_MARKER_JSON);
    appendEvent('reauth-relay', 'cleared stale marker');
  } catch {}
  return false;
}

/**
 * Adopt the session's own config dir from runtime.json, before any auth decision,
 * transcript read, or child spawn that resolves defaultConfigDir() — the re-auth
 * relay and hermitd-start among them.
 *
 * startup-context.ts stamps `config_dir` from inside the session, so it also carries
 * a value set in user or managed settings — a source this process cannot observe at
 * all. Assigning it here reaches every defaultConfigDir() call without special-casing
 * each one. Absent field → today's behavior, so a session booted before this shipped
 * is unaffected.
 */
function adoptSessionConfigDir(runtime: Json): void {
  if (typeof runtime.config_dir === 'string' && runtime.config_dir) {
    process.env.CLAUDE_CONFIG_DIR = runtime.config_dir;
  }
}

/**
 * The resident's inbox socket, or null when there is nothing to post to.
 *
 * Same provenance as `config_dir` above: startup-context.ts stamps it from inside
 * the session, because CLAUDE_CODE_MESSAGING_SOCKET is exported to the session's
 * own hooks and is invisible to this process. The alternative — scanning
 * <config dir>/sessions/*.json — cannot tell the resident from a guest session in
 * the same folder (they share a cwd) and cannot key on the tmux pane pid either,
 * since hermitd-start wraps claude in a shell. The session writing its own path is
 * exact by construction.
 *
 * Null means "type instead", and it is reachable in normal operation: a hermit
 * still running the session it booted before this upgrade has no stamp yet, and
 * a session that died took its socket file with it.
 */
function resolveInboxSocket(runtime: Json): string | null {
  const sock = runtime?.inbox_socket;
  return typeof sock === 'string' && sock ? sock : null;
}

/**
 * The resident's own entry in Claude Code's session registry, or null.
 *
 * Same provenance again: `session_pid` comes from the session's own stamp, and
 * nothing else can pick the resident out of the registry — guests share its cwd.
 * Null is the normal degraded case (no stamp yet, entry gone, a status the
 * reader doesn't recognise), and every caller below keeps the behavior it had
 * without the registry, because this file is undocumented and may change.
 */
function resolveResident(runtime: Json): SessionEntry | null {
  try {
    return findResident(runtime);
  } catch {
    return null;
  }
}

/**
 * Auth modes where a 401 on the pane is NOT a login problem: an API key, a bearer
 * token, or a cloud provider. Telling those operators to sign in would be wrong advice
 * for a cause no login can fix, so the lapsed-login paths sit this out entirely.
 */
function envAuthOwnsCredential(sessionEnvAuth: boolean | null): boolean {
  // The session's stamp answers, because on a host install this process's own env
  // describes the unit, not the hermit — including when it says `false`. A unit or
  // crontab that happens to carry a key while the session runs on /login would
  // otherwise suppress the lapsed-login tiers and re-create the silent outage this
  // reads the stamp to avoid. Only an ABSENT stamp falls back to this process's env:
  // Docker shares one environment between the loop and the session, and a session
  // booted before the stamp existed has nothing else to offer.
  return sessionEnvAuth ?? envAuthPresent();
}

/**
 * 'active' → relay in flight; 'spawned' → just started one; 'idle' → nothing to do.
 *
 * `authLapsed` is the failed turn's own verdict (a StopFailure `authentication_failed`
 * for this session). Claude Code gives that same verdict to a transient edge block, such
 * as a Cloudflare 403, so it never starts a relay on its own in login mode: it only
 * prompts a `claude auth status` check, and Claude Code's answer decides. A dead login
 * reads lapsed there because Claude Code rewrites it to an empty stub when its refresh
 * fails. Token mode has no such check: its record only knows *minted plus a year*, a
 * token revoked early leaves that record reading healthy while every request 401s, and
 * the failed turn is the only witness.
 */
function evaluateReauth(
  config: Json,
  authLapsed: boolean = false,
  sessionEnvAuth: boolean | null = null,
  onFailure?: () => void,
): 'active' | 'spawned' | 'idle' | 'unreachable' {
  if (reauthRelayActive()) return 'active';
  const configDir = defaultConfigDir();
  // envAuthOwnsCredential, not envAuthPresent: the key lives in the SESSION's
  // environment, which this process does not share — the launch stamp is the only
  // place the watchdog can see it. Getting this wrong would spawn a sign-in relay
  // at an API-key hermit, whose 401 no login can fix.
  const mode = resolveAuthMode(config, configDir, envAuthOwnsCredential(sessionEnvAuth));
  // An env credential is nobody's to renew from here — no relay can fix it.
  if (mode === 'external') return 'idle';

  // Login mode checks only when a failed turn gives a reason, so healthy ticks spawn
  // nothing; an unknown verdict authorizes nothing.
  if (mode === 'login' && (!authLapsed || loginStatus(configDir).state !== 'lapsed')) return 'idle';
  const msLeft = mode === 'login' ? null : msUntilExpiry(HERMIT_ROOT);
  const expired = mode === 'login' || (msLeft !== null && msLeft <= 0);
  if (!expired && !authLapsed) return 'idle';
  onFailure?.();

  // The relay's own send is the reachability test, and it stamps this file when it
  // fails. Honouring it for 24h is what stops a hermit with no channel — or a dead
  // one — from respawning a relay nobody can answer on every single tick.
  const stamp = readJson(RELAY_UNREACHABLE_JSON);
  if (stamp) {
    const age = ageSecs(stamp.at ?? '');
    if (age !== null && age * 1000 < RELAY_UNREACHABLE_MAX_AGE_MS) return 'unreachable';
  }

  const trigger = expired
    ? mode === 'login'
      ? 'claude.ai login expired'
      : 'setup-token expired'
    : 'auth failure reported';

  try {
    const child = spawn(process.execPath, [REAUTH_MINT_SCRIPT, 'relay'], {
      detached: true,
      stdio: 'ignore',
      // No explicit env: the relay installs the freshly-minted token into
      // defaultConfigDir(), which must be the SESSION's config dir — already on
      // process.env from adoptSessionConfigDir(), which spawn passes on.
    });
    child.on('error', (e) => process.stderr.write(`[watchdog] reauth relay spawn failed: ${e}\n`));
    child.unref();
    appendEvent('reauth-relay', `${trigger} — relay spawned`);
    process.stderr.write(`[watchdog] ${trigger} — spawned re-auth relay\n`);
    return 'spawned';
  } catch (e) {
    process.stderr.write(`[watchdog] reauth relay spawn failed: ${e}\n`);
    return 'idle';
  }
}

/**
 * Step 0e — spawn the state backup when its cron window is due.
 *
 * Detached and unawaited: a first push of a repo carrying binaries can run for
 * minutes, and dead-session recovery (steps 3-5) is the tick's core promise. The
 * child writes its own status file, so nothing here waits on it or reads its
 * exit code. `child.on('error')` is required alongside the try/catch — a spawn ENOENT
 * arrives asynchronously and an unhandled 'error' event on a ChildProcess would
 * throw out of the whole tick.
 */
function maybeSpawnBackup(config: Json): void {
  try {
    if (!evaluateBackupDue(config, HERMIT_ROOT, new Date())) return;
    const child = spawn(process.execPath, [BACKUP_SCRIPT, 'run'], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => process.stderr.write(`[watchdog] backup spawn failed: ${e}\n`));
    child.unref();
    appendEvent('backup', 'scheduled run spawned');
  } catch (e) {
    process.stderr.write(`[watchdog] backup spawn failed: ${e}\n`);
  }
}

/** The wedge wake, as a peer message body.
 *
 *  Exactly the token heartbeat-monitor.sh emits, and nothing else. Two reasons it
 *  cannot drift: record-operator-action.ts's isRoutinePrompt drops this string so
 *  the wake is not miscounted as operator activity (a false positive there
 *  defers routine work), and the resident prompt routing rule the model follows is
 *  written against this literal. Any wording around it — "please", "the operator
 *  asked" — is both unnecessary and, per the peer-framing probes, the thing that
 *  flips a model to refusing. The heartbeat emission test pins the literal. */
const WEDGE_WAKE_TOKEN = 'HEARTBEAT_EVALUATE';

/** Send a heartbeat run nudge to a potentially wedged session.
 *  The nudge is a paid full-context wake, so repeats within one episode are spaced
 *  by the staleness threshold that detected the wedge: one probe per detection
 *  window. Ticks in between still count (`consecutive_stale`), so the cycle count
 *  reaches `escalate_after` on exactly the tick it would have without the throttle.
 *  The other escalation input does move, deliberately: `last_pane_hash` is captured
 *  before the wake, so under the old cadence every tick's nudge re-rendered the
 *  pane (the queued message) and `paneFrozen` could never be true — a wedge masked
 *  itself from the restart it needed. Staying silent between probes lets a genuinely
 *  frozen pane read as frozen, so the pane-frozen restart is now reachable. */
async function doNudge(sessionName: string, watchdogState: Json, consecutive: number, paneHash: string | null, timezone: string, minIntervalSecs: number, wake: { inboxSocket: string | null; resident: SessionEntry | null } = { inboxSocket: null, resident: null }): Promise<void> {
  // Bundled rather than two more trailing positionals: both describe where the
  // wake goes and how its landing is observed, and a bare `string | null` next
  // to `paneHash` is a transposition TypeScript would not catch.
  const { inboxSocket, resident } = wake;
  if (isPaused(HERMIT_ROOT).paused) return; // PROP-015 — no nudges while paused

  const nudgeAge = watchdogState.last_nudge_at ? ageSecs(watchdogState.last_nudge_at) : null;
  // The registry answers the one question the socket write cannot: did the post
  // start a turn? A delivered message flips `status` off `idle` within ~3s, and
  // `statusUpdatedAt` stamps the START of the current state — so a resident
  // still sitting in an `idle` that began BEFORE the post was written never read
  // it (refused, held behind a dialog nobody is watching, or declined by the
  // model). That is the whole throttle window recovered: without this the
  // fallback waits for the next due nudge, up to `wedge_floor` (4h default),
  // to learn what the registry already knows on the next tick.
  const socketUndelivered =
    watchdogState.last_nudge_transport === 'socket' &&
    typeof watchdogState.last_nudge_at === 'string' &&
    resident !== null &&
    resident.status === 'idle' &&
    resident.statusUpdatedAt < Date.parse(watchdogState.last_nudge_at);
  const due = socketUndelivered || nudgeAge === null || nudgeAge >= minIntervalSecs;

  watchdogState.consecutive_stale = consecutive;
  watchdogState.last_pane_hash = paneHash;

  if (!due) {
    writeWatchdogState(watchdogState);
    appendEvent('nudge-throttled', `stale cycle ${consecutive}`);
    process.stderr.write(`[watchdog] nudge throttled for "${sessionName}" (stale cycle ${consecutive})\n`);
    return;
  }

  // Socket first, the command queue second, but only once per episode. A post is queued by
  // the harness and read at the next tool boundary, so it reaches a session whose
  // pane is mid-tool, which is exactly the state a wedge probe finds. What it
  // cannot do is report its own outcome: `crossSessionInbound: refuse` drops the
  // message silently, a receiver whose inbound controls still hold it (one launched
  // without the hermit's overlay, or an operator-set `hold`) leaves it behind a
  // dialog, and a model may simply decline to act on the text — all three
  // look identical to a successful write. So the fallback is keyed on the effect
  // instead: if the NEXT due nudge still finds the heartbeat stale, the post did
  // not work, whatever the wire said, and this one queues the heartbeat skill for the
  // core mod, which runs it once the session is idle. One rule covers dead,
  // refused, held and declined, and costs one throttle window when the socket
  // path fails. Delivery, not dispatch, is what the alternation observes — and
  // `socketUndelivered` above is that same observation made a whole window
  // earlier when the registry is readable.
  const transport = inboxSocket && watchdogState.last_nudge_transport !== 'socket'
    ? await postToSession(inboxSocket, WEDGE_WAKE_TOKEN)
    : 'dead';

  if (transport === 'sent') {
    watchdogState.last_nudge_transport = 'socket';
  } else {
    const queued = queueHarness(REAL_WORLD, watchdogState, 'nudge', {
      source: 'watchdog', purpose: 'nudge', commands: [{ command: '/hermitd:heartbeat', arg: 'run' }],
    });
    watchdogState.last_nudge_transport = queued.ok ? 'queued' : null;
    if (!queued.ok) appendEvent('nudge-skipped', queued.reason);
  }
  // The first due nudge of an episode is silent: wake, log, push nothing. The
  // "hasn't responded" string fires at most once, and only after the wake has
  // failed (socket undelivered, a second stale cycle, or an earlier nudge this
  // episode, since recovery clears last_nudge_at). The operator-recency guard
  // resets consecutive_stale to 0 mid-episode (an operator poke isn't a heartbeat
  // recovery), so the cycle count alone would miss a failed wake; the sticky
  // flag, cleared only when the heartbeat actually recovers (the fresh-heartbeat
  // branch in main), keeps the push to one.
  const wakeFailed = socketUndelivered || consecutive >= 2 || nudgeAge !== null;
  const notify = wakeFailed && !watchdogState.wedge_escalated;
  if (notify) watchdogState.wedge_escalated = true;
  watchdogState.last_nudge_at = utcStamp();
  writeWatchdogState(watchdogState);
  const via = watchdogState.last_nudge_transport === 'socket' ? 'nudge-socket' : 'nudge';
  appendEvent(via, socketUndelivered ? `stale cycle ${consecutive} — socket undelivered` : `stale cycle ${consecutive}`);
  process.stderr.write(`[watchdog] nudged "${sessionName}" via ${watchdogState.last_nudge_transport ?? 'nothing'} (stale cycle ${consecutive})\n`);
  if (notify) pushOperatorMessage(composeWedgeMessage(timezone));
}

// --- Monitor-liveness re-arm (step 5) ---
//
// heartbeatHealth and routineHealth define monitor health; the watchdog selects
// recoverable reasons and adds boot-marker grace and re-arm policy.

// Grace before a boot mismatch is trusted, measured from the `.boot-id` marker's mtime.
// hermitd-start stamps that marker itself, but the monitors are re-registered by the
// bootstrap turn that follows it (`/heartbeat start`, `/hermit-routines load`), so in
// between the runtime files legitimately still carry the previous boot's id — re-arming
// there would duplicate an injection already in flight. A boot that still has not
// re-registered after this window is genuinely stuck, and the re-arm is then correct.
// Covers a whole model turn, beyond the monitor spawn grace.
const BOOT_GATE_GRACE_SECS = 600;
// One re-arm attempt per monitor per this window. Essential: where Monitor spawn is
// blocked outright (seccomp / nested-userns), an undamped liveness-keyed re-arm would
// re-inject every tick forever — each injection a paid full-context wake.
export const MONITOR_REARM_DAMPER_SECS = 6 * 3600;
// Default lower bound on the wedge threshold (step 4), independent of heartbeat.every. The
// nudge is an end-to-end liveness probe and each one is a paid full-context wake, so its
// cadence is a recovery policy, not a function of the poll interval. Operator-settable via
// `watchdog.wedge_floor`: an install that deliberately tightened heartbeat.every keeps its
// own recovery SLA, and "0s" restores the plain stale_factor × every product.
export const WEDGE_FLOOR_DEFAULT_MS = 4 * 3600000;
const WAKE_CONSUME_GRACE_SECS = 30 * 60;
// A restart this soon after the previous one starts fresh instead of resuming: in a
// crash loop every resume re-pays the whole conversation's cache write. One hour
// covers the loop cadences seen on the fleet (every 5 and every 30 minutes).
const RESUME_LOOP_GUARD_SECS = 3600;
// Planned restarts (requested, upgrade, rules) resume past the hourly guard, but a skill
// that keeps requesting them is still a loop: past this many in the hour, start fresh.
const PLANNED_RESTART_CAP = 5;

/**
 * Does this registration belong to a dead previous boot? Liveness alone cannot see
 * that: a monitor dies with its session, so its last tick is at most one interval old
 * and still reads "fresh" for the rest of the window (90 min at the default heartbeat
 * `every`). Held behind BOOT_GATE_GRACE_SECS so a bootstrap still in flight is not
 * mistaken for one that never re-registered. Absent marker or absent stored id →
 * false, falling through to the plain freshness check (see `bootMismatch`).
 */
function monitorBootStale(runtimeData: Json, world: World = REAL_WORLD): boolean {
  return bootMismatch(runtimeData?.boot_id, readBootId(world.paths.hermitRoot)) && bootGraceElapsed(world);
}

/** When the current boot wrote its `.boot-id` marker, or null with no marker. */
function bootStartedMs(world: World): number | null {
  const ageSecs = getFileAgeSecs(path.join(world.paths.stateDir, '.boot-id'), world);
  return ageSecs === null ? null : world.clock.nowMs() - ageSecs * 1000;
}

function bootGraceElapsed(world: World = REAL_WORLD): boolean {
  const markerAgeSecs = getFileAgeSecs(path.join(world.paths.stateDir, '.boot-id'), world);
  return markerAgeSecs !== null && markerAgeSecs >= BOOT_GATE_GRACE_SECS;
}

/** Recoverable heartbeatHealth reason, or null; boot drift waits out the bootstrap grace. */
function heartbeatMonitorStale(config: Json, world: World = REAL_WORLD): string | null {
  const health = heartbeatHealth(world.paths.hermitRoot, config, world.clock.nowMs());
  if (health.healthy) return null;
  if (health.reason === 'boot-mismatch') return bootGraceElapsed(world) ? health.reason : null;
  return ['liveness-stale', 'liveness-absent', 'liveness-predates-start', 'interval-drift', 'command-drift'].includes(health.reason) ? health.reason : null;
}

/** Recoverable routineHealth reason, or null; fallback retains its own boot gate. */
function routineMonitorStale(config: Json, world: World = REAL_WORLD): string | null {
  const routines = Array.isArray(config?.routines) ? config.routines : [];
  const anyEnabled = routines.some((r: Json) => r && r.enabled === true);
  if (!anyEnabled) return null;
  const monRt = world.files.readJson(path.join(world.paths.stateDir, 'routine-monitor.runtime.json'));
  if (!monRt) return null; // not loaded — resident-start's job, not the watchdog's
  // Boot gate ahead of the fallback bail: croncreate-fallback writes no liveness file,
  // so the boot id is the only evidence its durable:false crons died with that process.
  if (monitorBootStale(monRt, world)) return 'boot-mismatch';
  if (monRt.mode === 'croncreate-fallback') return null; // CronCreate fallback (no Monitor)
  const health = routineHealth(world.paths.hermitRoot, world.clock.nowMs());
  return !health.healthy && ['liveness-stale', 'liveness-absent', 'liveness-predates-start', 'launch-drift', 'command-drift'].includes(health.reason) ? health.reason : null;
}

/** Damper open when the given re-arm timestamp is older than MONITOR_REARM_DAMPER_SECS
 *  (or missing). Used by the step-5 monitor re-arm, once per monitor. */
export function rearmDamperOpen(lastStamp: unknown, world: World = REAL_WORLD): boolean {
  if (typeof lastStamp !== 'string') return true;
  const age = ageSecs(lastStamp, world);
  return age === null || age >= MONITOR_REARM_DAMPER_SECS;
}

/** Version of the plugin copy a registered supervisor command runs from, or null when unreadable. */
function registeredPluginVersion(command: unknown, world: World): string | null {
  const root = typeof command === 'string' ? /^bash "([^"]+)"\/scripts\/monitor-supervisor\.sh /.exec(command)?.[1] : undefined;
  const version = root ? world.files.readJson(path.join(root, '.claude-plugin', 'plugin.json'))?.version : null;
  return typeof version === 'string' ? version : null;
}

/**
 * Re-arm a heartbeat/routine Monitor that died mid-session, detected via its stale
 * liveness file. Queues only the dead monitor's re-arm skill for the core mod (a
 * command of the mod's in-flight request never stamps the operator-activity clock,
 * see record-operator-action.ts).
 */
async function maybeMonitorRearm(config: Json, sessionName: string, sessionAlive: boolean, operatorGraceSecs: number, world: World = REAL_WORLD): Promise<'restarted' | 'upgrade-pending' | void> {
  const bootId = readBootId(world.paths.hermitRoot);
  for (const [record, liveness] of [
    ['heartbeat-monitor.runtime.json', 'heartbeat-liveness.json'],
    ['routine-monitor.runtime.json', 'routine-monitor-liveness.json'],
  ]) {
    const monitor = world.files.readJson(path.join(world.paths.stateDir, record));
    const live = world.files.readJson(path.join(world.paths.stateDir, liveness));
    if (monitor?.launch !== 'native' || !bootId || monitor.boot_id !== bootId
      || typeof live?.pid !== 'number' || pidAlive(live.pid)) continue;
    const runtime = readRuntimeJson(world.paths.stateDir);
    const guard = passesLifecycleGuards(runtime ?? {}, world);
    const boundary = passesExecutionBoundary(world.paths.hermitRoot);
    if (guard.ok && boundary.ok) {
      await world.actions.restart(sessionName, 'monitor-dead', runtime, config.timezone ?? 'UTC');
      appendEvent('monitor-restart', `${record} supervisor dead`, world);
      return 'restarted';
    } else {
      appendEvent('monitor-dead-deferred', guard.ok ? (boundary.ok ? 'idle' : boundary.reason) : guard.reason, world);
    }
    return;
  }
  // The watchdog runs from the marketplace checkout and the resident from the versioned
  // cache, so a command path mismatch alone is not an upgrade: only a registered copy
  // whose version differs from the applied one is.
  const applied = config._hermit_versions?.hermitd;
  const upgradeLegs: string[] = [];
  let registeredVersion = '';
  for (const record of ['heartbeat-monitor.runtime.json', 'routine-monitor.runtime.json']) {
    const monitor = world.files.readJson(path.join(world.paths.stateDir, record));
    if (monitor?.launch !== 'native' || !bootId || monitor.boot_id !== bootId
      || monitor.mode === 'croncreate-fallback') continue;
    const registered = registeredPluginVersion(monitor.command, world);
    if (!registered || registered === applied) continue;
    const health = record === 'heartbeat-monitor.runtime.json'
      ? heartbeatHealth(world.paths.hermitRoot, config, world.clock.nowMs())
      : routineHealth(world.paths.hermitRoot, world.clock.nowMs());
    if (health.reason === 'restart-required') {
      upgradeLegs.push(record);
      registeredVersion ||= registered;
    }
  }
  if (upgradeLegs.length > 0) {
    const update = world.files.readJson(path.join(world.paths.stateDir, 'update-in-progress.json'));
    const updateAge = world.clock.nowMs() - Date.parse(update?.at);
    if (updateAge >= 0 && updateAge < 60 * 60 * 1000) {
      appendEvent('upgrade-restart-deferred', 'update-in-progress', world);
      return 'upgrade-pending';
    }
    const pluginVersion = world.files.readJson(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'))?.version;
    if (!pluginVersion || applied !== pluginVersion) {
      appendEvent('upgrade-restart-deferred', 'evolve-pending', world);
      return 'upgrade-pending';
    }
    // An upgrade restart that came back on the same copy cannot be fixed by another: the
    // installed copy a start loads is older than the applied state. Say so once and stop.
    const state = readWatchdogState(world);
    const last = state.last_upgrade_restart;
    if (last?.registered === registeredVersion && last?.applied === applied) {
      if (!last.notified) {
        world.notify.operator(composeUpgradeRestartIneffectiveMessage(config.timezone ?? 'UTC'));
        state.last_upgrade_restart = { ...last, notified: true };
        writeWatchdogState(state, world);
        appendEvent('upgrade-restart-ineffective', `loaded ${registeredVersion}, applied ${applied}`, world);
      }
      return 'upgrade-pending';
    }
    const runtime = readRuntimeJson(world.paths.stateDir);
    const reason = restartDeferral(runtime ?? {}, world);
    if (reason) {
      appendEvent('upgrade-restart-deferred', reason, world);
      return 'upgrade-pending';
    }
    state.last_upgrade_restart = { registered: registeredVersion, applied, at: utcStamp(new Date(world.clock.nowMs())) };
    writeWatchdogState(state, world);
    await world.actions.restart(sessionName, 'upgrade', runtime, config.timezone ?? 'UTC');
    appendEvent('upgrade-restart', upgradeLegs.join('+'), world);
    return 'restarted';
  }
  if (isPaused(world.paths.hermitRoot).paused) return;               // no injection while paused (mirrors doNudge)
  if (!sessionAlive) return;                              // dead session belongs to the doRestart path
  const opAge = getOperatorLastActionAgeSecs(world);
  if (opAge !== null && opAge < operatorGraceSecs) return; // operator mid-conversation — back off

  const heartbeatStale = heartbeatMonitorStale(config, world);
  const routineStale = routineMonitorStale(config, world);
  if (!heartbeatStale && !routineStale) return;

  const state = readWatchdogState(world);
  if (harnessRequests(state).rearm) return; // the last re-arm has not reported back yet
  const lastRearm =
    state.last_monitor_rearm && typeof state.last_monitor_rearm === 'object' && !Array.isArray(state.last_monitor_rearm)
      ? state.last_monitor_rearm
      : {};

  const doHeartbeat = heartbeatStale && rearmDamperOpen(lastRearm.heartbeat, world);
  const doRoutines = routineStale && rearmDamperOpen(lastRearm.routines, world);
  if (!doHeartbeat && !doRoutines) return; // stale but still inside the per-monitor damper window

  if (!passesExecutionBoundary(world.paths.hermitRoot).ok) return;

  // `load` arms both monitors, so a both-stale pass is one request: queuing
  // `heartbeat start` behind it would load a second skill body only to be told the
  // leg it re-registers is already FRESH. A heartbeat-only staleness still takes the
  // cheaper single-leg skill.
  const queued = queueHarness(world, state, 'rearm', {
    source: 'watchdog', purpose: 'monitor-rearm',
    commands: [doRoutines ? { command: '/hermitd:hermit-routines', arg: 'load' } : { command: '/hermitd:heartbeat', arg: 'start' }],
  });
  if (!queued.ok) {
    appendEvent('monitor-rearm-skipped', queued.reason, world);
    return;
  }

  const stamp = utcStamp(new Date(world.clock.nowMs()));
  if (doHeartbeat) lastRearm.heartbeat = stamp;
  if (doRoutines) lastRearm.routines = stamp;
  state.last_monitor_rearm = lastRearm;
  writeWatchdogState(state, world);

  const targets = [doHeartbeat ? 'heartbeat' : null, doRoutines ? 'routine-monitor' : null].filter(Boolean).join('+');
  const reasons = [doHeartbeat ? `heartbeat:${heartbeatStale}` : null, doRoutines ? `routine-monitor:${routineStale}` : null].filter(Boolean).join(' ');
  appendEvent('monitor-rearm', reasons, world);
  process.stderr.write(`[watchdog] monitor re-arm "${sessionName}" (${targets})\n`);
}

type StandaloneClearEligibility =
  | { due: true; reason: 'policy' | 'max-age' | 'quiet'; previous: Json }
  | { due: false; reason: BoundaryReason | 'disabled' | 'already-triggered' | null };

export function standaloneClearEligibility(
  config: Json, runtime: Json, horizonMs: number, world: World = REAL_WORLD,
): StandaloneClearEligibility {
  const clear = config.context_hygiene?.clear ?? {};
  if (clear.enabled === false) return { due: false, reason: 'disabled' };
  const boundary = passesExecutionBoundary(world.paths.hermitRoot, { minTokens: clear.min_tokens ?? 20000 });
  if (!boundary.ok) return { due: false, reason: boundary.reason };
  const previous = world.files.readJson(path.join(world.paths.stateDir, 'context-clear.json'));
  const policyHash = contextPolicyHash(world.paths.hermitRoot);
  const now = world.clock.nowMs();
  const quietAge = getOperatorLastActionAgeSecs(world);
  if (previous?.policy_hash && previous.policy_hash !== policyHash) return { due: true, reason: 'policy', previous };
  if (runtime.last_context_reset_at
    && now + horizonMs - Date.parse(runtime.last_context_reset_at) >= parseDurationMs(clear.max_age ?? '24h', 86400000)) {
    return { due: true, reason: 'max-age', previous };
  }
  if (quietAge !== null && quietAge * 1000 + horizonMs >= parseDurationMs(clear.quiet ?? '1h', 3600000)) {
    // Quiet still holds after any clear until the operator acts again.
    if (typeof previous?.last_trigger?.reset_at === 'string'
      && previous.last_trigger.reset_at === runtime.last_context_reset_at
      && quietAge * 1000 >= now - Date.parse(runtime.last_context_reset_at)) return { due: false, reason: 'already-triggered' };
    return { due: true, reason: 'quiet', previous };
  }
  return { due: false, reason: null };
}

export function maybeStandaloneClear(config: Json, world: World = REAL_WORLD): string | null {
  if (config.context_hygiene?.clear?.enabled === false) return 'disabled';
  const runtime = readRuntimeJson(world.paths.stateDir);
  if (!runtime) return 'no-runtime';
  const guard = passesLifecycleGuards(runtime, world);
  if (!guard.ok) return `lifecycle:${guard.reason}`;
  const eligibility = standaloneClearEligibility(config, runtime, 0, world);
  if (!eligibility.due) return eligibility.reason;
  const { reason, previous } = eligibility;
  const state = readWatchdogState(world);
  if (harnessRequests(state).clear) return 'request-pending';
  if (!tryAcquireLifecycleLock(world)) return 'lock-held';
  let queued: Queued;
  try {
    queued = queueHarness(world, state, 'clear', {
      source: 'watchdog', purpose: 'watchdog-clear', trigger: `clear:${reason}`, commands: [{ command: '/clear', arg: null }],
    });
  } finally { releaseLock(lifecycleLockPath(world)); }
  if (!queued.ok) return queued.reason === 'mod-not-loaded' ? 'mod-not-loaded' : `lifecycle:${queued.reason}`;
  writeWatchdogState(state, world);
  // The resident's SessionStart fills reset_at once the clear has actually happened.
  world.files.writeJson(path.join(world.paths.stateDir, 'context-clear.json'), { ...(previous ?? {}), last_trigger: { reason } });
  appendEvent('context-clear', `clear:${reason}`, world);
  return `clear:${reason}`;
}

// --- Shared lifecycle/token guards (maybeStandaloneClear + maybeContextCompact) ---

/** Discriminated result for passesLifecycleGuards — the reason string feeds
 *  last_hygiene_eval so a starved hygiene tier is diagnosable from state alone. */
export type GuardReason = 'paused' | 'interactive' | 'transition' | 'shutdown-stamp' | 'no-tmux' | 'not-started' | 'operator-recent' | 'mod-not-loaded';
export type GuardResult = { ok: true; sessionName: string } | { ok: false; reason: GuardReason };

/**
 * Common lifecycle gates for the two auto-compaction mechanisms: not paused
 * (PROP-015), always-on only, no in-flight transition, no shutdown in progress,
 * a live tmux session that has begun, and operator
 * silence ≥10 min. Returns the live session name when every gate passes, or
 * a reason string when the caller should bail.
 */
export function passesLifecycleGuards(runtime: Json, world: World = REAL_WORLD): GuardResult {
  if (isPaused(world.paths.hermitRoot).paused) return { ok: false, reason: 'paused' }; // PROP-015 — never auto-clear/compact while paused
  if (runtime.runtime_mode === 'interactive') return { ok: false, reason: 'interactive' }; // interactive sessions must never be auto-managed
  if (runtime.transition) return { ok: false, reason: 'transition' }; // archiving/cleaning recovery is mid-flight — never interfere

  if (runtime.shutdown_requested_at || runtime.shutdown_completed_at) return { ok: false, reason: 'shutdown-stamp' };

  const sessionName: string = runtime.tmux_session ?? '';
  if (!sessionName || !world.tmux.alive(sessionName)) return { ok: false, reason: 'no-tmux' };
  if (runtime.session_pid === null) return { ok: false, reason: 'not-started' }; // the idle state on disk is the previous session's

  const opAge = getOperatorLastActionAgeSecs(world);
  if (opAge !== null && opAge < 10 * 60) return { ok: false, reason: 'operator-recent' }; // operator-recency backoff

  return { ok: true, sessionName };
}

function restartDeferral(runtime: Json, world: World): string | null {
  const guard = passesLifecycleGuards(runtime, world);
  if (!guard.ok) return guard.reason;
  const boundary = passesExecutionBoundary(world.paths.hermitRoot);
  return boundary.ok ? null : boundary.reason;
}

async function maybeRulesRestart(config: Json, runtime: Json, sessionName: string, world: World): Promise<void> {
  const saved = world.files.readJson(path.join(world.paths.stateDir, 'operator-auto-mode.json'));
  if (typeof saved?.fingerprint !== 'string') return;
  const settings = world.files.readJson(path.join(world.paths.hermitRoot, 'claude-settings.json'));
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return;
  if (saved.fingerprint === operatorAutoModeFingerprint(settings.autoMode)) return;
  const reason = restartDeferral(runtime, world);
  if (reason) {
    // An interactive deferral lasts until the next start; record it once, not every tick.
    if (reason !== 'interactive' || !lastEventIs('rules-restart-deferred', reason, world)) {
      appendEvent('rules-restart-deferred', reason, world);
    }
    return;
  }
  await world.actions.restart(sessionName, 'rules', runtime, config.timezone ?? 'UTC');
  appendEvent('rules-restart', 'operator auto-mode changed', world);
}

function getLastCostLogEntry(sessionId: string, world: World = REAL_WORLD): Json {
  return getLastCostLogEntries(sessionId, world, false).own;
}

function getLastCostLogEntries(sessionId: string, world: World, needTtl: boolean): { own: Json; withTtl: Json } {
  let own: Json = null;
  let withTtl: Json = null;
  const raw = world.files.readText(world.paths.costLog);
  const lines = raw?.split('\n') ?? [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      // isOwnTurn (lib/context-signal.ts) owns the match rule, shared with
      // doctor-check.ts's mirror of this scan so the two cannot drift on what
      // counts as this session's own turn.
      if (!isOwnTurn(e, sessionId)) continue;
      own ??= e;
      if (e.cache_ttl != null) withTtl = e;
      if (!needTtl || withTtl) break;
    } catch {}
  }
  return { own, withTtl };
}

// promptTokens (context size from a cost-log entry) and
// MAX_PLAUSIBLE_PROMPT_TOKENS now live in lib/context-signal.ts, shared with
// doctor-check.ts and cost-tracker.ts so they can't drift again.

/**
 * Why this cost-log entry must not drive a hygiene decision, or null when it may.
 *
 * The compact tier acts on "the last cost entry for this session", which is only a proxy for
 * current context size. Two ways that proxy lies: the entry was observed before the
 * context was reset (it describes a context that no longer exists — measured live, where
 * a re-billed pre-compaction turn drove a compaction of a context 47k UNDER the
 * threshold), or the number itself is impossible. Both skip rather than guess: a real
 * turn produces a fresh entry within one wake.
 */
function poisonedEntrySkip(entry: Json, runtime: Json): PoisonReason | null {
  // observed_at is the source-side observation; the row's own timestamp is ingestion time,
  // which is fresh even on an entry describing an old context. Legacy rows have only the
  // latter — better than nothing, and they age out within a session.
  const observedAt: string = entry.observed_at ?? entry.timestamp ?? '';
  const resetAt: string = runtime.last_context_reset_at ?? '';
  if (observedAt && resetAt && observedAt < resetAt) return 'stale-entry';
  if (promptTokens(entry) > MAX_PLAUSIBLE_PROMPT_TOKENS) return 'aberrant-reading';
  return null;
}

/** The resident's own Claude Code session id, stamped by startup-context.ts under
 *  HERMIT_MANAGED. This is the ONLY acceptable identity for a hygiene decision.
 *
 *  Cost rows from other sessions in the folder must never drive a reset of the
 *  resident's context. Harness identity and guest provenance keep those separate.
 *
 *  Absent resolves to '' and the compact tier skips. Skipping is the safe failure — acting on a
 *  frozen row from a session that is not this one is what #916 was. Two writers keep it
 *  present: the SessionStart hook stamps it at start/resume/compact/clear, and the Stop
 *  hook re-asserts it on each of the resident's own turns, so a resident already running
 *  when this version lands is unstamped for one turn rather than until its next restart.
 *  Both writers refuse when a live registry entry at another pid holds the stamp, which is
 *  what keeps a claude the resident launched itself from claiming the tier. */
function resolveHygieneSessionId(runtime: Json, world: World = REAL_WORLD): string {
  const sid: unknown = runtime.cc_session_id;
  const resolved = typeof sid === 'string' ? sid : '';
  // Sole writer of the tick's identity, so every eval stamped after this point names
  // the session the reading came from without threading it through four helpers.
  world.memo.hygieneSessionId = resolved;
  return resolved;
}

/** The two ways a cost-log entry can be poisoned (see poisonedEntrySkip). Typed so
 *  the `skip:${PoisonReason}` template below stays a closed set. */
type PoisonReason = 'stale-entry' | 'aberrant-reading';

/** Closed registry of hygiene evaluation outcomes — every setHygieneEval call site
 *  resolves into this union, so hygiene_eval_counts has a fixed key set by
 *  construction (≤25 distinct strings) and a typo'd or
 *  novel outcome is a compile error, not a silent new counter key. */
export type HygieneOutcome =
  | 'fired'
  | `skip:lifecycle:${GuardReason}`
  | `skip:${PoisonReason}`
  | 'skip:no-session-id'
  | 'skip:no-cost-entry'
  | 'skip:under-threshold'
  | 'skip:below-floor'
  | 'skip:interval-cooldown'
  | 'skip:already-processed'
  | 'skip:request-pending'
  | 'skip:mod-not-loaded'
  | `skip:boundary:${BoundaryReason}`
  | 'skip:lock-held';

/** Records this tick's compact-tier outcome on a held watchdog-state object, under
 *  the `compact` key. The caller owns the subsequent
 *  writeWatchdogState (folds into a write it was already making).
 *
 *  Also increments hygiene_eval_counts.compact[outcome]: durable, monotonic
 *  FIRST-BLOCKER counters (each evaluation stamps exactly one outcome, the first
 *  guard that returned, not every simultaneously-binding constraint). Counts ≠
 *  scheduler ticks: disabled/invalid config, a missing runtime.json and post-close-clear
 *  ticks leave the tier unstamped. Readers diff snapshots against `since` for rates. */
export function setHygieneEval(world: World, ws: Json, outcome: HygieneOutcome, promptTokensVal?: number, compactibleVal?: number): void {
  if (!ws.last_hygiene_eval || typeof ws.last_hygiene_eval !== 'object') ws.last_hygiene_eval = {};
  ws.last_hygiene_eval.compact = {
    ts: worldStamp(world),
    outcome,
    // Which session's context this verdict describes. Absent until the tick's first
    // resolution. Nothing branches on the field, it is forensics only.
    ...(world.memo.hygieneSessionId ? { cc_session_id: world.memo.hygieneSessionId } : {}),
    ...(promptTokensVal != null ? { prompt_tokens: promptTokensVal } : {}),
    ...(compactibleVal != null ? { compactible_tokens: compactibleVal } : {}),
  };
  if (!ws.hygiene_eval_counts || typeof ws.hygiene_eval_counts !== 'object') {
    ws.hygiene_eval_counts = { since: worldStamp(world), compact: {} };
  }
  if (!ws.hygiene_eval_counts.compact || typeof ws.hygiene_eval_counts.compact !== 'object') {
    ws.hygiene_eval_counts.compact = {};
  }
  ws.hygiene_eval_counts.compact[outcome] = (ws.hygiene_eval_counts.compact[outcome] ?? 0) + 1;
}

/** stampHygieneEval that also returns the outcome, so an early-exit branch reads as
 *  `return stamped(...)` — one line per gate, and the outcome the gate decided on is
 *  the function's return value rather than something a test has to read back off disk. */
function stamped(world: World, outcome: HygieneOutcome, promptTokensVal?: number, compactibleVal?: number): HygieneOutcome {
  stampHygieneEval(world, outcome, promptTokensVal, compactibleVal);
  return outcome;
}

/** Read-modify-write variant of setHygieneEval for early-exit branches that don't
 *  already hold a loaded watchdogState in hand. */
export function stampHygieneEval(world: World, outcome: HygieneOutcome, promptTokensVal?: number, compactibleVal?: number): void {
  const ws = readWatchdogState(world);
  setHygieneEval(world, ws, outcome, promptTokensVal, compactibleVal);
  writeWatchdogState(ws, world);
}

/** Records the standalone clear's outcome under `standalone_clear`, so a clear that
 *  keeps refusing is diagnosable from state alone. Latest-only: fired clears are
 *  already in the event log. Not `clear`, which a retired tier left behind. */
function stampStandaloneClearEval(world: World, outcome: string): void {
  stampLatestHygieneEval(world, readWatchdogState(world), 'standalone_clear', outcome);
}

function stampLatestHygieneEval(world: World, ws: Json, kind: 'standalone_clear' | 'keep_alive', outcome: string): void {
  if (!ws.last_hygiene_eval || typeof ws.last_hygiene_eval !== 'object') ws.last_hygiene_eval = {};
  ws.last_hygiene_eval[kind] = { ts: worldStamp(world), outcome };
  writeWatchdogState(ws, world);
}

const MINUTE_MS = 60_000;

function maybeKeepalive(config: Json, world: World): void {
  const stamp = (outcome: string, ws = readWatchdogState(world)) =>
    stampLatestHygieneEval(world, ws, 'keep_alive', outcome);
  const keepAlive = config.context_hygiene?.keep_alive;
  if (keepAlive?.enabled !== true) return stamp('skip:disabled');
  const runtime = readRuntimeJson(world.paths.stateDir);
  if (!runtime) return stamp('skip:no-runtime');
  const sessionId = typeof runtime.cc_session_id === 'string' ? runtime.cc_session_id : '';
  if (!sessionId) return stamp('skip:no-session-id');
  const { own, withTtl } = getLastCostLogEntries(sessionId, world, true);
  if (!own) return stamp('skip:no-cost-entry');
  if (withTtl?.cache_ttl !== '1h') return stamp('skip:cache-ttl');
  const poisoned = poisonedEntrySkip(own, runtime);
  if (poisoned) return stamp(`skip:${poisoned}`);
  const observedMs = typeof own.observed_at === 'string' ? Date.parse(own.observed_at) : NaN;
  if (!Number.isFinite(observedMs)) return stamp('skip:no-observed-at');
  const now = world.clock.nowMs();
  if (now - observedMs >= parseDurationMs(keepAlive.idle_budget, 8 * 60 * MINUTE_MS)) return stamp('skip:idle-budget');

  const guard = passesLifecycleGuards(runtime, world);
  if (!guard.ok) return stamp(`skip:lifecycle:${guard.reason}`);
  if (world.registry.resident(runtime)?.status === 'waiting') return stamp('skip:pending-question');
  const boundary = passesExecutionBoundary(world.paths.hermitRoot);
  if (!boundary.ok) return stamp(`skip:boundary:${boundary.reason}`);
  if (readStopFailureStamp(world)) return stamp('skip:stop-failure');
  if (world.files.readJson(path.join(world.paths.stateDir, 'effort-override.json'))?.level) return stamp('skip:effort-override');
  if (!tryAcquireLifecycleLock(world)) return stamp('skip:lock-held');
  try {
    const ws = readWatchdogState(world);
    const pending = harnessRequests(ws);
    if (pending.compact || pending.clear || pending.keep_alive) return stamp('skip:request-pending', ws);

    const resetAt = runtime.last_context_reset_at ?? null;
    const saved: KeepaliveState | undefined = ws.keep_alive;
    const state = saved && saved.session_id === sessionId && saved.reset_at === resetAt ? saved : undefined;
    if (state?.cache_miss) return stamp('skip:cache-miss', ws);
    if (state?.failed_at === own.observed_at) return stamp('skip:failed', ws);
    const gapAt = Math.max(observedMs, Date.parse(state?.finished_at ?? '') || 0);
    if (state?.gap_at === gapAt) return stamp('skip:already-queued', ws);
    const gapAge = now - gapAt;
    if (gapAge < 45 * MINUTE_MS || gapAge > 52 * MINUTE_MS) return stamp('skip:outside-window', ws);
    if (standaloneClearEligibility(config, runtime, 15 * MINUTE_MS, world).due) return stamp('skip:clear-due', ws);
    const configDir = typeof runtime.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : undefined;
    const transcript = readTranscriptTail(sessionId, world, configDir);
    if (transcript && classifyApiFailureTail(transcript)?.kind === 'usage-limit') return stamp('skip:usage-limit', ws);

    // Reserve the gap before publishing the request: an interrupted tick must
    // not queue another fork after the first one has already settled.
    const next: KeepaliveState = { ...state, session_id: sessionId, reset_at: resetAt, gap_at: gapAt };
    ws.keep_alive = next;
    writeWatchdogState(ws, world);
    const queued = queueHarness(world, ws, 'keep_alive', {
      source: 'watchdog', purpose: 'watchdog-keepalive', session_id: sessionId,
      commands: [{ command: '/keepalive', arg: null }],
    }, { session_id: sessionId, reset_at: resetAt, gap_at: gapAt, own_at: own.observed_at, prompt_tokens: promptTokens(own) });
    if (!queued.ok) {
      ws.keep_alive = state;
      return stamp(queued.reason === 'mod-not-loaded' ? 'skip:mod-not-loaded' : `skip:lifecycle:${queued.reason}`, ws);
    }
    stamp('fired', ws);
  } finally {
    releaseLock(lifecycleLockPath(world));
  }
}

/** stamped() for a branch that already holds a loaded watchdogState. Not stamped()
 *  itself: that re-reads state from disk, which would drop whatever the caller has
 *  already mutated in memory but not yet written. */
function stampedState(world: World, ws: Json, outcome: HygieneOutcome, promptTokensVal?: number, compactibleVal?: number): HygieneOutcome {
  setHygieneEval(world, ws, outcome, promptTokensVal, compactibleVal);
  writeWatchdogState(ws, world);
  return outcome;
}

// --- Routine-hygiene compaction ---

// Never compact away a context this small, even if a boundary marker waives the
// interval cooldown — summarizing a small context loses fidelity for nothing.
const MIN_COMPACT_FLOOR_TOKENS = 60_000;
// A boundary marker older than this is stale — a boundary is a moment, not a
// standing request. Consumed either way so it never survives into a new arc.
const COMPACT_MARKER_TTL_SECS = 3600;

/**
 * Routine-hygiene compaction — separate mechanism from the standalone clear rule.
 * Fires arc-preserving /compact at a low threshold (default 100k of estimated
 * compactible conversation — total prompt minus the recorded fixed-surface upper
 * bound, or minus the 50k cold-start assumption) so cold-cache wakes
 * (heartbeat/routines/channel messages, always ≥5min apart — past the prompt cache TTL)
 * pay a small prompt instead of the full accumulated context. Sends no pointer payload
 * itself — pointers survive via startup-context.ts's SessionStart source==="compact"
 * section (PROP-011 commit 2), which fires on every compaction including this one.
 *
 * Guards: always-on/transition/shutdown/operator-recency, cost-log token read, its own
 * min_interval cooldown (waivable by a fresh boundary marker, never by an absolute
 * floor), the execution boundary, and one outstanding request. The compaction itself
 * is queued for the core mod; its success stamps land only when a later tick reads an
 * `ok` outcome (readHarnessOutcomes), so a failed or uncertain one stays due.
 */
export function maybeContextCompact(config: Json, world: World = REAL_WORLD): HygieneOutcome | null {
  const compactCfg = config.context_hygiene?.compact;
  if (!compactCfg || compactCfg.enabled !== true) return null;

  const threshold = compactCfg.min_context_tokens;
  if (typeof threshold !== 'number' || threshold <= 0) return null;

  const minIntervalSecs = parseDurationMs(compactCfg.min_interval, 4 * 3600000) / 1000;

  const runtime = readRuntimeJson(world.paths.stateDir);
  if (!runtime) return null;

  const guard = passesLifecycleGuards(runtime, world);
  if (!guard.ok) return stamped(world, `skip:lifecycle:${guard.reason}`);

  // Boundary marker: a fresh marker keeps its interval-cooldown waiver until the
  // compact it enables is reported done (readHarnessOutcomes deletes it then). A stale
  // marker is consumed on read so it can never linger into a later tick/arc.
  let boundaryWaive = false;
  const markerPath = path.join(world.paths.stateDir, 'compact-requested.json');
  const marker = world.files.readJson(markerPath);
  if (marker && typeof marker.requested_at === 'string') {
    const markerAge = ageSecs(marker.requested_at, world);
    if (markerAge !== null && markerAge <= COMPACT_MARKER_TTL_SECS) {
      boundaryWaive = true; // fresh — leave on disk until the compact fires or it goes stale
    } else {
      world.files.rm(markerPath); // stale — never let it linger
    }
  }

  // Token check: find the last cost-log entry for this hermit session
  const sessionId = resolveHygieneSessionId(runtime, world);
  if (!sessionId) return stamped(world, 'skip:no-session-id');

  const lastEntry = getLastCostLogEntry(sessionId, world);
  if (!lastEntry) return stamped(world, 'skip:no-cost-entry');

  const poisoned = poisonedEntrySkip(lastEntry, runtime);
  if (poisoned) return stamped(world, `skip:${poisoned}`, promptTokens(lastEntry));

  const prompt = promptTokens(lastEntry);

  // Conversation gate (PROP-076): subtract the hermit's recorded fixed-surface
  // upper bound (state/context-surface.json, derived by cost-tracker at each
  // compaction boundary) — or the 50k cold-start assumption before the first
  // measurement — so min_context_tokens denominates estimated compactible
  // conversation rather than total prompt. Total prompt included a per-hermit
  // fixed surface compaction cannot reclaim, which made one configured number
  // fire at very different conversation sizes per hermit and silently tighten
  // as plugins/memory grew. The recorded value is an upper bound (it carries
  // post-boundary wake messages), so `compactible` is a lower bound: the gate
  // errs toward compacting later, never earlier.
  const surface = readContextSurface(world.paths.hermitRoot);
  const compactible = compactibleTokens(lastEntry, surface?.surface_upper_bound_tokens ?? null);

  // Token floor: never compact away a small compactible conversation, even with a
  // boundary marker in play — same units as the threshold above.
  if (compactible < MIN_COMPACT_FLOOR_TOKENS) return stamped(world, 'skip:below-floor', prompt, compactible);
  if (compactible <= threshold) return stamped(world, 'skip:under-threshold', prompt, compactible);

  const watchdogState = readWatchdogState(world);
  // One compaction at a time, and none behind a clear that is about to wipe the context.
  const pendingRequests = harnessRequests(watchdogState);
  if (pendingRequests.compact || pendingRequests.clear) {
    return stampedState(world, watchdogState, 'skip:request-pending', prompt, compactible);
  }

  // Interval cooldown — waived only by a fresh boundary marker
  if (!boundaryWaive && watchdogState.last_compacted_at) {
    const sinceLast = ageSecs(watchdogState.last_compacted_at, world);
    if (sinceLast !== null && sinceLast < minIntervalSecs) {
      return stampedState(world, watchdogState, 'skip:interval-cooldown', prompt, compactible);
    }
  }

  // Idempotence: bail if this cost-log entry was already compacted
  if (watchdogState.last_compacted_cost_ts && watchdogState.last_compacted_cost_ts === lastEntry.timestamp) {
    return stampedState(world, watchdogState, 'skip:already-processed', prompt, compactible);
  }

  // Same boundary the standalone /clear honours; the mod re-checks it when it claims.
  const boundary = passesExecutionBoundary(world.paths.hermitRoot);
  if (!boundary.ok) {
    return stampedState(world, watchdogState, `skip:boundary:${boundary.reason}`, prompt, compactible);
  }

  if (!tryAcquireLifecycleLock(world)) {
    return stampedState(world, watchdogState, 'skip:lock-held', prompt, compactible);
  }
  try {
    const queued = queueHarness(world, watchdogState, 'compact', {
      source: 'watchdog', purpose: 'watchdog-compact', commands: [{ command: '/compact', arg: composeCompactSteeringMessage() }],
    }, { cost_ts: lastEntry.timestamp });
    if (!queued.ok) {
      return stampedState(world, watchdogState, queued.reason === 'mod-not-loaded' ? 'skip:mod-not-loaded' : `skip:lifecycle:${queued.reason}`, prompt, compactible);
    }
    setHygieneEval(world, watchdogState, 'fired', prompt, compactible);
    writeWatchdogState(watchdogState, world);
    // Both token counts travel in the event so the next cost-log entry gives a
    // before/after for free — feeds /hermit-doctor trends and threshold calibration.
    appendEvent('context-compact', `prompt tokens ${prompt} (compactible ~${compactible}) over threshold ${threshold}, cc_session_id ${sessionId}`, world);
  } finally {
    releaseLock(lifecycleLockPath(world));
  }
  // The caller exits the tick on 'fired' (main step 0c). Returning it rather than
  // calling process.exit here keeps the fired path reachable from an in-process test.
  return 'fired';
}

// --- Pause enforcement (PROP-015) ---

/**
 * Abort the running turn while paused. The PreToolUse gate (pause-gate.ts) blocks the
 * model's *next* tool call the instant state/pause.json is set, but the currently
 * in-flight call (if any) runs to completion. A `pause` request makes the core mod end
 * that turn natively (`$.turn.abort`), ahead of any other queued work and even mid-turn:
 * an open permission prompt or question closes unanswered, and later commands keep
 * working, which an Escape keystroke would not allow. A running foreground Bash moves
 * to the background rather than being killed.
 * Runs independent of watchdog.enabled, like 0a-0c — pause must interrupt
 * whether or not wedge-detection/nudging is turned on.
 *
 * Deliberately does NOT reuse passesLifecycleGuards()'s operator-recency
 * backoff: pause is an explicit override that must act immediately, not defer
 * because the operator/sender was just active — recency is exactly what a
 * "stop" is responding to.
 *
 * One-shot per pause episode: setPause() stamps a fresh `ts` on every call, so
 * comparing against the last-handled ts (persisted in watchdog-state.json)
 * queues one abort per pause, not one per tick: repeat aborts would also
 * interrupt the reply the paused hermit is still allowed to send.
 */
function maybeAbortPausedTurn(timezone: string, world: World = REAL_WORLD): void {
  const status = isPaused(world.paths.hermitRoot);
  if (!status.paused) return;

  const runtime = readRuntimeJson(world.paths.stateDir);
  if (!runtime) return;
  if (runtime.runtime_mode === 'interactive') return; // never auto-manage an attended session
  if (runtime.transition) return; // archiving/cleaning recovery mid-flight
  if (runtime.shutdown_requested_at || runtime.shutdown_completed_at) return;
  if (runtime.session_pid === null || readExecution(world.paths.hermitRoot).state === 'idle') return; // nothing in flight

  const sessionName: string = runtime.tmux_session ?? '';
  if (!sessionName || !world.tmux.alive(sessionName)) return;

  const watchdogState = readWatchdogState(world);
  // Dedup per pause episode by the flag's `ts`. Fall back to a fixed sentinel
  // for a ts-less flag (hand-crafted/partial write) so the guard still fires
  // exactly once — a bare `status.ts` comparison would read undefined === undefined
  // as "already handled" on the first tick and skip the abort entirely.
  const episodeKey = status.ts ?? 'no-ts';
  if (watchdogState.last_escaped_pause_ts === episodeKey) return; // already handled this episode

  // The abort counts as handled only once queued; a skipped enqueue retries on later
  // ticks, while the notice and event stay once per episode.
  const queued = queueHarness(world, watchdogState, 'pause', { source: 'pause', commands: [] });
  const firstNotice = watchdogState.last_pause_notice_ts !== episodeKey;
  if (queued.ok) watchdogState.last_escaped_pause_ts = episodeKey;
  if (firstNotice) watchdogState.last_pause_notice_ts = episodeKey;
  if (queued.ok || firstNotice) writeWatchdogState(watchdogState, world);
  if (!firstNotice) return;
  if (!queued.ok) appendEvent('pause-abort-skipped', queued.reason, world);
  appendEvent('pause-enforced', status.reason ?? 'operator', world);
  world.notify.operator(composePauseMessage(status.reason ?? 'operator', status.until ?? null, timezone));
}

// --- Main decision loop ---

type DecisionResult = 'continue' | 'stop';
type Decision<C> = { id: string; run(ctx: C): DecisionResult | Promise<DecisionResult> };
type TickContext = { world: World; config: Json; timezone: string };
type Snapshot = {
  transcriptTail?: string | null;
  runtime: Json;
  sessionName: string;
  liveness: LivenessVerdict;
  resident: SessionEntry | null;
  sessionEnvAuth: boolean | null;
  signedOut?: boolean;
  authFailed: boolean;
  authLapsed: boolean;
  envAuthFailing: boolean;
  registryWaiting: boolean;
  pendingQuestion: boolean;
  launchAgeMs: number;
  starting: boolean;
  watchdogCfg: Json;
  staleFactor: number;
  escalateAfter: number;
  operatorGraceSecs: number;
};
type RecoveryContext = TickContext & { snap: Snapshot };

function observeLiveness(world: World, runtime: Json, sessionName: string): LivenessVerdict {
  return residentLiveness(runtime, sessionName, {
    tmuxAlive: (name) => world.tmux.alive(name),
    livenessAgeSecs: () => world.liveness.ageSecs(),
  });
}

function buildSnapshot({ world, config }: TickContext): Snapshot | null {
  const watchdogCfg = config?.watchdog ?? {};
  if (!watchdogCfg || typeof watchdogCfg !== 'object' || Array.isArray(watchdogCfg) || !watchdogCfg.enabled) return null;
  const runtime = readRuntimeJson(world.paths.stateDir);
  if (runtime === null) return null;
  adoptSessionConfigDir(runtime);
  const sessionEnvAuth = typeof runtime.env_auth === 'boolean' ? runtime.env_auth : null;
  const resident = world.registry.resident(runtime);
  if (runtime.shutdown_requested_at || runtime.shutdown_completed_at) return null;
  if (runtime.runtime_mode === 'interactive') return null;
  const sessionName = runtime.tmux_session ?? '';
  if (!sessionName) return null;
  const liveness = observeLiveness(world, runtime, sessionName);
  // A lapsed login is the failed turn's structured error, never pane text: Claude Code
  // stamps `authentication_failed` for an expired login, a dead setup token and an
  // invalid API key alike. Only this session's stamp from this boot counts; an earlier
  // session's failure, or one from before a resumed restart that kept the session id,
  // says nothing about the credential running now. `at` has whole-second precision.
  const stamp = readStopFailureStamp(world);
  const bootMs = bootStartedMs(world);
  const authFailed = liveness.state === 'alive' && stamp?.error === 'authentication_failed'
    && typeof runtime.cc_session_id === 'string' && stamp.session_id === runtime.cc_session_id
    && !(bootMs !== null && Date.parse(String(stamp.at ?? '')) + 999 < bootMs);
  const authLapsed = authFailed && !envAuthOwnsCredential(sessionEnvAuth);
  const envAuthFailing = authFailed && envAuthOwnsCredential(sessionEnvAuth);
  // A pending dialog is the session's own status. Bounded, so a dialog nobody answers
  // for a day lets the pane-frozen restart reclaim the session.
  const registryWaiting = resident?.status === 'waiting' && world.clock.nowMs() - resident.statusUpdatedAt < 24 * 3600 * 1000;
  const pendingQuestion = registryWaiting;
  // hermitd-start nulls `session_pid` at launch and the SessionStart hook stamps it, so an
  // explicit null means the session has not begun. `launched_at` comes from that same write;
  // `.boot-id` is refreshed later and would date a launch by the previous boot. A record
  // without either field is an older version's and proves nothing (NaN never compares).
  // Bounded like a pending dialog.
  const launchAgeMs = world.clock.nowMs() - Date.parse(runtime.launched_at ?? '');
  const starting = liveness.state === 'alive' && runtime.session_pid === null && launchAgeMs < 24 * 3600 * 1000;
  return {
    runtime, sessionName, liveness, resident, sessionEnvAuth, authFailed,
    authLapsed, envAuthFailing, registryWaiting, pendingQuestion, launchAgeMs, starting, watchdogCfg,
    staleFactor: watchdogCfg.stale_factor ?? 2,
    escalateAfter: watchdogCfg.escalate_after ?? 3,
    operatorGraceSecs: parseDurationMs(watchdogCfg.operator_grace, 15 * MINUTE_MS) / 1000,
  };
}

async function telemetryExport({ world, config }: TickContext): Promise<DecisionResult> {
  // 0d. Telemetry export — independent of watchdog.enabled, like 0a-0c; opt-in via
  // config.telemetry_export. Self-gates on enabled + interval and always returns
  // (never return 'stop') so it can't skip steps 1-5 below.
  //
  // Wall-capped so a slow/hung endpoint can't delay dead-session recovery (steps
  // 3-5) — recovery is the core promise; telemetry is a best-effort nicety. The
  // cap equals one POST timeout, so the fresh bundle POST completes-or-times-out
  // within it (recording its own state); only a multi-bundle spool drain can be
  // cut short, and those bundles simply retry next tick. Left unawaited past the
  // cap, so it doesn't block the tick further. (A full reorder is avoided because
  // telemetry must run even when the watchdog is disabled, whereas recovery is
  // gated on watchdog.enabled below.)
  const TELEMETRY_WALL_MS = Number(process.env.HERMIT_TELEMETRY_TIMEOUT_MS) || 5000;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  const telemetryResult = await Promise.race([
    runTelemetryExportIfDue(config, world.paths.hermitRoot).finally(() => { if (wallTimer) clearTimeout(wallTimer); }),
    new Promise<{ ran: boolean; ok?: boolean; detail?: string }>((resolve) => {
      wallTimer = setTimeout(() => resolve({ ran: false, detail: 'deferred (wall-cap)' }), TELEMETRY_WALL_MS);
      // Don't let the cap timer itself hold the process open when telemetry isn't due.
      if (typeof wallTimer.unref === 'function') wallTimer.unref();
    }),
  ]);
  if (telemetryResult.ran) {
    appendEvent('telemetry-export', telemetryResult.ok ? 'success' : (telemetryResult.detail ?? 'failed'), world);
  }

  return 'continue';
}

// Keep SQLite scans off the recovery path. Allow a week on first sight because
// a version stamp alone cannot distinguish a skipped upgrade instruction.
function maybePruneChats({ world, config }: TickContext): void {
  const root = world.paths.hermitRoot;
  const version = world.files.readJson(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'))?.version;
  if (!version || config._hermit_versions.hermitd !== version) return;
  const state = readWatchdogState(world);
  const last = state.last_chat_prune_at;
  const now = world.clock.nowMs();
  if (typeof last === 'number' && now - last < 7 * 86400000) return;
  try {
    state.last_chat_prune_at = now;
    writeWatchdogState(state, world);
    if (typeof last !== 'number' || config.knowledge.channel_log_retention_days === null) return;
    const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'channel-log.ts'), root, 'scheduled'], {
      cwd: path.dirname(root), env: { ...process.env, AGENT_DIR: root }, detached: true, stdio: 'ignore',
    });
    child.on('error', e => appendEvent('chat-retention', e.message, world));
    child.unref();
  } catch (e) { appendEvent('chat-retention', String(e), world); }
}

const MAINTENANCE: Decision<TickContext>[] = [
  { id: 'harness-outcomes', run: ({ world }) => {
    readHarnessOutcomes(world);
    return 'continue';
  } },
  { id: 'pause-abort', run: ({ world, timezone }) => {
    maybeAbortPausedTurn(timezone, world);
    return 'continue';
  } },
  { id: 'standalone-clear', run: ({ world, config }) => {
    const outcome = maybeStandaloneClear(config, world);
    if (outcome !== 'disabled') stampStandaloneClearEval(world, outcome ?? 'not-due');
    return 'continue';
  } },
  { id: 'context-compact', run: ({ world, config }) =>
    maybeContextCompact(config, world) === 'fired' ? 'stop' : 'continue' },
  { id: 'keep-alive', run: ({ world, config }) => {
    maybeKeepalive(config, world);
    return 'continue';
  } },
  { id: 'telemetry-export', run: telemetryExport },
  { id: 'state-backup', run: ({ config }) => {
    maybeSpawnBackup(config);
    return 'continue';
  } },
  { id: 'chat-retention', run: ctx => {
    maybePruneChats(ctx);
    return 'continue';
  } },
];

async function deadSession({ world, timezone, snap }: RecoveryContext): Promise<DecisionResult> {
  const ws = readWatchdogState(world);
  // Any non-orphan verdict ends the orphan episode, so the next one notifies again.
  if (snap.liveness.state !== 'orphan' && ws.orphan_notified) {
    ws.orphan_notified = false;
    writeWatchdogState(ws, world);
  }
  if (snap.liveness.state === 'alive') return 'continue';
  if (snap.liveness.state === 'orphan') {
    if (!ws.orphan_notified) {
      world.notify.operator(composeOrphanMessage(timezone));
      appendEvent('restart-aborted', 'liveness-fresh-no-tmux', world);
      ws.orphan_notified = true;
      writeWatchdogState(ws, world);
    }
    return 'stop';
  }
  await world.actions.restart(snap.sessionName, 'dead-process', snap.runtime, timezone);
  return 'stop';
}

async function auth({ world, config, timezone, snap }: RecoveryContext): Promise<DecisionResult> {
  const { sessionEnvAuth, authFailed, authLapsed, envAuthFailing } = snap;
  // 3a. Re-auth relay — runs after dead-session restart on purpose (see the
  // block comment above evaluateReauth). While a relay is in flight the session
  // can't do useful work, so the nudge/wedge tiers below are suppressed: they'd
  // be noise, and an escalated restart mid-flow would churn the session the
  // relay is about to bounce itself.
  snap.signedOut = envAuthFailing;
  const reauth = world.actions.reauth(config, authLapsed, sessionEnvAuth, () => { snap.signedOut = true; });
  // A proactive renewal also has an active relay while the old login still works.
  if (reauth === 'spawned' || reauth === 'unreachable') snap.signedOut = true;
  if (reauth === 'active') snap.signedOut = authFailed || world.files.readJson(path.join(world.paths.stateDir, 'login-needed.json')) !== null;
  if (reauth === 'spawned' || reauth === 'active') return 'stop';

  // 3a-bis. The same lapse on a hermit the relay cannot reach — no channel, or one
  // whose send failed. There is no deterministic recovery there: the sign-in link has
  // nowhere to go, so the whole tier is one notice, and then silence. Restarting or
  // nudging a session that cannot authenticate only produces churn and misleading
  // "I restarted your hermit" pushes, which is what this hermit did before.
  //
  // Keyed on the relay's own verdict rather than on the auth mode: a login-mode hermit
  // WITH a working channel is now recoverable (evaluateReauth spawns the relay above
  // and returns 'spawned'), so mode is no longer what decides whether help is possible.
  //
  // Re-arming is keyed on a usable credential returning, never on the stamp clearing.
  // Two reasons, both observed: a healthy turn deletes the stamp without proving the
  // credential, and a failed refresh rewrites .credentials.json into an empty stub — so mtime moves
  // and the file still exists while the hermit stays just as dead. `notified_at` also
  // ages out after a day, so a lapse nobody has fixed says so again tomorrow rather
  // than going quiet forever.
  if (authLapsed && reauth === 'unreachable') {
    const ws = readWatchdogState(world);
    const notifiedAt = typeof ws.lapsed_login_notified_at === 'string' ? ws.lapsed_login_notified_at : null;
    const age = notifiedAt ? ageSecs(notifiedAt, world) : null;
    const stale = age === null || age > 24 * 3600;
    if (stale) {
      world.notify.operator(composeLapsedLoginMessage(timezone));
      appendEvent('lapsed-login-detected', notifiedAt ? 'still lapsed after 24h' : 'auth failure reported, no token to mint', world);
      ws.lapsed_login_notified_at = worldStamp(world);
      writeWatchdogState(ws, world);
    }
    return 'stop';
  }

  // 3a-ter. The session's own environment owns the credential (API key, bearer token,
  // Bedrock/Vertex/Foundry), so its 401 is not a lapsed login and 3a/3a-bis correctly sat
  // out. It still has to stop the tick. Falling through would reach the pane-frozen
  // restart, and doRestart spawns hermitd-start with this process's environment — on a host
  // unit carrying only PATH, that forwards no ANTHROPIC_API_KEY and nothing re-derives one
  // (unlike the setup token, which hydrateSetupTokenEnv reads back off disk). The restarted
  // session would come up with no credential at all, show the same failing pane, and be
  // restarted again on the next escalation: a loop that strips the key and never recovers.
  // Suppressing here is the fix, because the credential lives somewhere the hermit cannot
  // reach — runtime.json stamps a path and a boolean, never a secret.
  if (envAuthFailing) {
    const ws = readWatchdogState(world);
    const notifiedAt =
      typeof ws.env_auth_failure_notified_at === 'string' ? ws.env_auth_failure_notified_at : null;
    const age = notifiedAt ? ageSecs(notifiedAt, world) : null;
    if (age === null || age > 24 * 3600) {
      world.notify.operator(composeEnvAuthFailureMessage(timezone));
      appendEvent('env-auth-failure-detected', notifiedAt ? 'credential still rejected after 24h' : 'auth failure reported, credential owned by the session env', world);
      ws.env_auth_failure_notified_at = worldStamp(world);
      writeWatchdogState(ws, world);
    }
    // Unconditional: the exit IS the suppression, whether or not a notice was due.
    return 'stop';
  }

  // Both recoveries share one state read. This point is reached on every ordinary healthy
  // tick, and no auth stamp for this session already forces `authLapsed` false, the one
  // case where it would not is envAuthFailing, which exited above — so reading the file
  // once per check billed the common path twice for nothing.
  //
  // No auth stamp for this session is the only recovery signal available for the env-auth
  // notice: there is no loginStatus() equivalent for a key held in the operator's
  // shell, which the watchdog cannot see even when it is working.
  if (!authLapsed) {
    const ws = readWatchdogState(world);
    let recovered = false;
    if (!authFailed && ws.env_auth_failure_notified_at) {
      delete ws.env_auth_failure_notified_at;
      appendEvent('env-auth-failure-recovered', 'no auth failure reported for this session', world);
      recovered = true;
    }
    // Login mode only: a token hermit keeps its old stored login on the volume, and
    // that login reading usable says nothing about the token the hermit runs on.
    // Checked only while a notice is outstanding, so healthy ticks spawn nothing.
    const configDir = defaultConfigDir();
    const loginMode = resolveAuthMode(config, configDir, envAuthOwnsCredential(sessionEnvAuth)) === 'login';
    const usableLogin = () => {
      const { state } = loginStatus(configDir);
      if (state === 'lapsed') snap.signedOut = true;
      return state === 'usable';
    };
    if (ws.lapsed_login_notified_at && loginMode && usableLogin()) {
      delete ws.lapsed_login_notified_at;
      appendEvent('lapsed-login-recovered', 'claude.ai login usable again', world);
      recovered = true;
    }
    // The host's status line ends the same way, whether a notice was due or not.
    const waiting = path.join(world.paths.stateDir, 'login-needed.json');
    if (reauth === 'idle' && world.files.readJson(waiting) !== null && (!loginMode || usableLogin())) world.files.rm(waiting);
    // The unreachable stamp is a suppression, so it has to be cleared by the same
    // signal that ends the lapse — otherwise a hermit whose channel came back would
    // stay silently suppressed until the 24h age-out.
    //
    // In token mode 'idle' means the token is neither expired nor reported dead. In
    // login mode 'idle' also covers a tick with no failed turn, where the login went
    // unchecked, so the login itself has to read usable before the suppression ends;
    // checked only while a stamp exists, so healthy ticks spawn nothing.
    const unreachable = path.join(world.paths.stateDir, 'relay-unreachable.json');
    if (reauth === 'idle' && world.files.readJson(unreachable) !== null
      && (!loginMode || usableLogin())) {
      world.files.rm(unreachable);
    }
    if (recovered) writeWatchdogState(ws, world);
  }

  return 'continue';
}

function startupStalled({ world, timezone, snap }: RecoveryContext): DecisionResult {
  // A question Claude Code asks while starting (an unapproved API key, the bypass warning)
  // blocks before it writes a registry entry or fires a hook, so the `waiting` check below
  // never sees it. The missing SessionStart is the signal: it depends on no dialog text.
  // Ends the tick from the first run: until the session begins, every step below would judge
  // it by the previous session's record, and a restart would only bring the question back.
  // Notifies once per launch, under its own marker so a question inside the session that
  // follows still alerts.
  if (!snap.starting) return 'continue';
  if (snap.launchAgeMs < BOOT_GATE_GRACE_SECS * 1000) return 'stop';
  const watchdogState = readWatchdogState(world);
  if (watchdogState.startup_stalled_launch === snap.runtime.launched_at) return 'stop';
  world.notify.operator(composeStartupStalledMessage(timezone));
  appendEvent('startup-stalled', 'session not begun, tmux alive', world);
  watchdogState.startup_stalled_launch = snap.runtime.launched_at;
  writeWatchdogState(watchdogState, world);
  return 'stop';
}

function stallQuestion({ world, config, timezone, snap }: RecoveryContext): DecisionResult {
  const { resident, pendingQuestion } = snap;
  // 3b. Stall-question detection (PROP-024) — catches the un-redirectable remainder
  // the AskUserQuestion PreToolUse gate (ask-gate.ts) can't reach: native permission
  // dialogs and harness-rendered prompts below the tool layer. Notify only, once per
  // episode (re-arms when the dialog closes) — never auto-answer or abort, that's
  // always the operator's call.
  //
  // The signal is the registry's `waiting` status: the harness sets it for any
  // permission dialog, question, setup wizard or modal, so a future CC release's
  // dialog is caught by the session's own account of itself rather than by a regex
  // over rendered text. `waitingFor` gives the kind, and the event names it.
  //
  // Bounded: it suppresses the restart tiers below, and on an unattended hermit the
  // pane-frozen restart is the only thing that ever clears a dialog nobody answers.
  // `statusUpdatedAt` dates the current state, so it is the dialog's own age: honour
  // it for a day, then let that tier reclaim the session.
  const watchdogState = readWatchdogState(world);
  // The flag counts only for the launch it was set in: a restart can replace a waiting
  // session before any tick clears it. An older version's record and flag name no launch.
  const launch = snap.runtime.launched_at ?? null;
  if (pendingQuestion) {
    if (!watchdogState.stall_question_notified || (watchdogState.stall_question_launch ?? null) !== launch) {
      const waitingFor = typeof resident?.waitingFor === 'string' && resident.waitingFor ? resident.waitingFor : undefined;
      world.notify.operator(
        waitingFor !== 'permission prompt' ? composeStallQuestionMessage(timezone, OPERATOR_MESSAGES, waitingFor)
          : permissionRelayReachesAnyone(world.paths.hermitRoot, config, (file) => world.files.readJson(file))
            ? composeStallPermissionMessage(timezone, OPERATOR_MESSAGES)
            : OPERATOR_MESSAGES.t('prompt_waiting_terminal'));
      appendEvent('stall-question-detected', `pending dialog, session alive${waitingFor ? `: ${waitingFor}` : ''}`, world);
      watchdogState.stall_question_notified = true;
      watchdogState.stall_question_launch = launch;
      writeWatchdogState(watchdogState, world);
    }
  } else if (watchdogState.stall_question_notified) {
    watchdogState.stall_question_notified = false;
    writeWatchdogState(watchdogState, world);
  }

  return 'continue';
}

/** Shared evidence, read only if an alive-session alert tier reaches it. */
function snapshotTranscript(snap: Snapshot, world: World): string | null {
  if (snap.transcriptTail === undefined) {
    const id = typeof snap.runtime.cc_session_id === 'string' ? snap.runtime.cc_session_id : null;
    snap.transcriptTail = readTranscriptTail(id, world);
  }
  return snap.transcriptTail;
}

function queueWedge({ world, timezone, snap }: RecoveryContext): DecisionResult {
  // 3c. Queue-liveness wedge detection — the shape-independent net behind 3b. Whatever
  // holds stdin (a dialog the registry does not report, a modal from a future CC
  // release), the harness keeps enqueueing monitor notifications it never dequeues.
  // Alert-only, deduped like 3b: the operator decides how to clear it, and sending keys
  // into an unknown blocker is exactly the auto-answer 3b refuses to do.
  //
  // The tmux check is load-bearing, not decorative: a wedge means "the session is UP but not
  // draining". A stopped hermit's last transcript record is often a trailing enqueue that was
  // never drained, which classifies as 'wedged' forever. This tier used to reach that case
  // only because the idle gate above exited first; now that it doesn't, the aliveness
  // condition this tier always documented has to actually be tested. Reuses step 3's
  // has-session verdict.
  if (snap.liveness.state === 'alive') {
    // `cc_session_id` — the CC transcript UUID that names the .jsonl file.
    const tail = snapshotTranscript(snap, world);
    const verdict = tail === null ? 'unknown' : classifyQueueTail(tail, world.clock.nowMs(), WEDGE_QUEUE_STALE_SECS, bootStartedMs(world));
    const watchdogState = readWatchdogState(world);
    if (verdict === 'wedged') {
      if (!watchdogState.session_wedged_notified) {
        world.notify.operator(composeSessionWedgedMessage(timezone));
        appendEvent('session-wedged', 'queued notifications not draining, session alive', world);
        watchdogState.session_wedged_notified = true;
        writeWatchdogState(watchdogState, world);
      }
    } else if (watchdogState.session_wedged_notified) {
      // Re-arm on ANY non-wedged verdict, 'unknown' included: a restart has no queue
      // records from its own boot yet, and holding the flag through that would
      // suppress the NEXT genuine wedge — the silent stall this check exists to prevent.
      watchdogState.session_wedged_notified = false;
      writeWatchdogState(watchdogState, world);
    }

  }
  return 'continue';
}

function apiFailure({ world, timezone, snap }: RecoveryContext): DecisionResult {
  if (snap.liveness.state === 'alive') {
    const tail = snapshotTranscript(snap, world);
    const watchdogState = readWatchdogState(world);
    // 3d. Upstream API failure — visibility only, nothing suppressed or restarted.
    // The agent already recovers on its own (heartbeat-monitor.sh's `--peek` poll is
    // read-only, so a failed turn leaves the next wake due), so this exists purely so
    // an operator watching from Discord can tell "Claude is down" from "my agent is
    // broken". Reuses the same tail read above; auth failures return null here and
    // are left to the lapsed-login/env-auth tiers so one event isn't notified twice.
    //
    // Two sources, newest wins. CC's StopFailure hook stamps the typed `error` for the
    // turn that just failed, which is the category itself rather than a regex over
    // rendered text — but only while a session is alive to fire hooks, so the transcript
    // scan stays the source for a dead-session post-mortem and for any episode that
    // predates the stamp.
    const stamp = readStopFailureStamp(world);
    const stampAt = stamp ? Date.parse(String(stamp.at ?? '')) : NaN;
    const newestRecord = tail === null ? null : newestAssistantRecord(tail);
    // Compared at whole-second granularity: `at` is a localISOStamp (seconds), while a
    // transcript record carries milliseconds and CC writes that record just BEFORE firing
    // the hook (22ms earlier when probed). A strict `>` on the truncated value therefore
    // loses the same-second tie the stamp always creates, and the stamp path would only
    // ever win when the record and the hook straddle a second boundary. The cost is up to
    // one second of ambiguity in the other direction, far below any real episode gap.
    const stampIsNewer = !Number.isNaN(stampAt)
      && (newestRecord === null || stampAt + 999 >= newestRecord.ts);
    let apiFailure: ApiFailureVerdict | null;
    if (stampIsNewer) apiFailure = classifyStopFailureStamp(stamp);
    else if (newestRecord === null) apiFailure = null;
    else apiFailure = verdictFromAssistantRecord(newestRecord.rec);
    if (apiFailure) {
      if (!watchdogState.api_failure_notified_at) {
        world.notify.operator(composeApiFailureMessage(apiFailure, timezone));
        appendEvent('api-failure', apiFailure.kind, world);
        watchdogState.api_failure_notified_at = worldStamp(world);
        writeWatchdogState(watchdogState, world);
      }
    } else if (tail !== null && watchdogState.api_failure_notified_at) {
      // Re-arm once a newer, healthy assistant record supersedes the failure, so a later
      // episode can notify again. Unlike the session-wedged re-arm above, an unreadable
      // tail must NOT re-arm: a fresh restart mid-episode leaves `cc_session_id` pointing at
      // a file that doesn't exist yet, and clearing the stamp there would push a second
      // notice for the same still-active outage on the very next tick.
      delete watchdogState.api_failure_notified_at;
      writeWatchdogState(watchdogState, world);
    }
  }

  return 'continue';
}

function pendingQuestionStop({ snap }: RecoveryContext): DecisionResult {
  // A session waiting on a pending prompt is not a wedge — the operator has just been
  // notified above (once per episode). Stop here: the wedge nudge (step 4) and the
  // monitor re-arm (step 5) would only queue work behind the dialog, and the
  // pane-frozen restart path would kill the session outright — auto-deciding what is
  // always the operator's to make.
  if (snap.pendingQuestion) return 'stop';

  return 'continue';
}

async function heartbeatWedge({ world, config, timezone, snap }: RecoveryContext): Promise<DecisionResult> {
  const { watchdogCfg, staleFactor, escalateAfter, operatorGraceSecs, sessionName, runtime, resident } = snap;
  const heartbeatCfg = config?.heartbeat ?? {};
  const heartbeatIsObj = heartbeatCfg && typeof heartbeatCfg === 'object' && !Array.isArray(heartbeatCfg);
  if (heartbeatIsObj && ('enabled' in heartbeatCfg ? heartbeatCfg.enabled : true)) {
    const activeHours = heartbeatCfg.active_hours;
    const activeHoursIsObj = activeHours && typeof activeHours === 'object' && !Array.isArray(activeHours);
    if (!activeHoursIsObj || inActiveHours(activeHours, config.timezone ?? 'UTC', new Date(world.clock.nowMs()))) {
      const heartbeatEverySecs = parseDurationMs(heartbeatCfg.every, 30 * MINUTE_MS) / 1000;
      const wedgeFloorSecs = parseDurationMs(watchdogCfg.wedge_floor, WEDGE_FLOOR_DEFAULT_MS) / 1000;
      const staleThresholdSecs = Math.max(heartbeatEverySecs * staleFactor, wedgeFloorSecs);

      const heartbeatAge = getFileAgeSecs(path.join(world.paths.stateDir, '.heartbeat'), world);
      if (heartbeatAge !== null) {
        const watchdogState = readWatchdogState(world);
        const currentPaneHash = getPaneHash(sessionName, world);

        if (heartbeatAge > staleThresholdSecs) {
          // Operator-recency guard: back off if operator was active recently
          const opAge = getOperatorLastActionAgeSecs(world);
          if (opAge !== null && opAge < operatorGraceSecs) {
            watchdogState.consecutive_stale = 0;
            watchdogState.last_pane_hash = currentPaneHash;
            writeWatchdogState(watchdogState, world);
            return 'stop';
          }

          const monitorDead = world.proc.heartbeatMonitorDead();

          if (!monitorDead && heartbeatHealth(world.paths.hermitRoot, config, world.clock.nowMs()).healthy) {
            const liveness = world.files.readJson(path.join(world.paths.stateDir, 'heartbeat-liveness.json'));
            const wakeAgeSecs = typeof liveness?.last_wake_at === 'string' ? ageSecs(liveness.last_wake_at, world) : null;
            const unconsumedWake = wakeAgeSecs !== null && wakeAgeSecs < heartbeatAge && wakeAgeSecs > WAKE_CONSUME_GRACE_SECS;
            if (!unconsumedWake) {
              watchdogState.consecutive_stale = 0;
              watchdogState.last_nudge_at = null;
              watchdogState.last_nudge_transport = null;
              watchdogState.last_pane_hash = currentPaneHash;
              writeWatchdogState(watchdogState, world);
              return 'continue';
            }
          }

          const prevHash = watchdogState.last_pane_hash;
          const paneFrozen =
            currentPaneHash !== null && prevHash != null && currentPaneHash === prevHash;

          const consecutive = (watchdogState.consecutive_stale ?? 0) + 1;

          if (consecutive >= escalateAfter && paneFrozen && monitorDead) {
            // Persist the bumped count so doctor's checkWatchdog reports it
            // accurately; doRestart re-reads state and only adds last_restart_at.
            watchdogState.consecutive_stale = consecutive;
            watchdogState.last_pane_hash = currentPaneHash;
            writeWatchdogState(watchdogState, world);
            await world.actions.restart(sessionName, 'pane-frozen', runtime, timezone);
            return 'stop';
          } else {
            await world.actions.nudge(sessionName, watchdogState, consecutive, currentPaneHash, timezone, staleThresholdSecs, { inboxSocket: resolveInboxSocket(runtime), resident });
          }
        } else {
          // Heartbeat recovered — reset the episode and re-arm the wedge push so a
          // genuinely new wedge later can notify again. Clearing last_nudge_at re-arms
          // the nudge throttle for the same reason: a new episode's first probe should
          // fire immediately, not wait out the previous episode's window.
          const hadNudge = typeof watchdogState.last_nudge_at === 'string';
          const recovered = watchdogState.wedge_escalated === true;
          watchdogState.consecutive_stale = 0;
          watchdogState.wedge_escalated = false;
          watchdogState.last_nudge_at = null;
          // Same re-arm, for the transport alternation: the next episode's first
          // probe should try the socket again, not inherit this one's fallback.
          watchdogState.last_nudge_transport = null;
          watchdogState.last_pane_hash = currentPaneHash;
          writeWatchdogState(watchdogState, world);
          // Flag cleared before the send, as doNudge does: the all-clear push blocks
          // for up to 12s, and a tick killed inside that window would otherwise leave
          // wedge_escalated set and repeat the all-clear on the next tick.
          if (recovered) {
            world.notify.maintainer(composeWedgeRecoveredMessage(timezone));
          }
          if (hadNudge) {
            appendEvent('wedge-recovered', 'heartbeat fresh', world);
          }
        }
      }
    }
  }

  return 'continue';
}

const RECOVERY: Decision<RecoveryContext>[] = [
  { id: 'dead-session', run: deadSession },
  { id: 'startup-stalled', run: startupStalled },
  { id: 'auth', run: auth },
  { id: 'stall-question', run: stallQuestion },
  { id: 'queue-wedge', run: queueWedge },
  { id: 'api-failure', run: apiFailure },
  { id: 'pending-question-stop', run: pendingQuestionStop },
  { id: 'heartbeat-wedge', run: heartbeatWedge },
  { id: 'monitor-rearm', run: async ({ world, config, snap }): Promise<DecisionResult> => {
    const result = await maybeMonitorRearm(config, snap.sessionName, snap.liveness.state === 'alive', snap.operatorGraceSecs, world);
    // A pending upgrade restart, even a deferred one, keeps the rules restart from racing it.
    return result ? 'stop' : 'continue';
  } },
  { id: 'rules-restart', run: async ({ world, config, snap }): Promise<DecisionResult> => {
    await maybeRulesRestart(config, snap.runtime, snap.sessionName, world);
    return 'continue';
  } },
];

export async function tick(world: World): Promise<void> {
  if (!fs.existsSync(path.join(world.paths.hermitRoot, 'config.json'))) return;
  const config: Json = readSettledConfig(world.paths.hermitRoot);
  const liveness = readWatchdogState(world);
  liveness.last_run = utcStamp(new Date(world.clock.nowMs()));
  liveness.last_check_at = worldStamp(world);
  // Keep the prologue's fail-loud storage contract before any recovery work.
  writeFileAtomic(path.join(world.paths.stateDir, 'watchdog-state.json'), JSON.stringify(liveness, null, 2) + '\n');
  const timezone = config.timezone ?? 'UTC';
  OPERATOR_MESSAGES = loadMessages(world.paths.hermitRoot, config.language);
  const ctx: TickContext = { world, config, timezone };
  let maintenanceStopped = false;
  for (const decision of MAINTENANCE) {
    if (await decision.run(ctx) === 'stop') {
      if (!config.watchdog.ping_url_env) return;
      maintenanceStopped = true;
      break;
    }
  }
  const snap = buildSnapshot(ctx);
  if (!snap) {
    if (maintenanceStopped) return;
    // Interactive sessions never enter recovery, but a pending change can still
    // record why it must wait for the next start.
    const runtime = readRuntimeJson(world.paths.stateDir);
    if (config?.watchdog?.enabled && runtime?.runtime_mode === 'interactive') {
      await maybeRulesRestart(config, runtime, runtime.tmux_session ?? '', world);
    }
    return;
  }
  if (!maintenanceStopped) {
    for (const decision of RECOVERY) {
      if (await decision.run({ ...ctx, snap }) === 'stop') break;
    }
  }
  // A stopped cascade can mean a busy or paused resident. Recheck after any restart.
  const name = snap.watchdogCfg.ping_url_env;
  if (!name || snap.signedOut || (maintenanceStopped && snap.authFailed) || snap.liveness.state !== 'alive') return;
  const runtime = readRuntimeJson(world.paths.stateDir);
  if (!runtime || runtime.shutdown_requested_at || runtime.shutdown_completed_at || runtime.transition
    || !runtime.session_pid || runtime.session_pid !== snap.runtime.session_pid
    || !world.proc.agentAlive(runtime.session_pid) || !world.tmux.alive(snap.sessionName)) return;
  launchPing(world.paths.hermitRoot, name);
}

async function main(): Promise<void> {
  await tick(REAL_WORLD);
}

/**
 * Called by the Docker entrypoint once tmux has stayed gone past its grace, so no restart
 * is in progress. Fresh liveness then counts as dead, not orphaned, once the resident's own
 * claude process (`session_pid`) is gone, and the session takes the detected restart a
 * tick would. Helper sessions in the same folder do not count.
 */
export async function crashRestart(world: World): Promise<void> {
  if (!fs.existsSync(path.join(world.paths.hermitRoot, 'config.json'))) return;
  const config: Json = readSettledConfig(world.paths.hermitRoot);
  const timezone = config.timezone ?? 'UTC';
  OPERATOR_MESSAGES = loadMessages(world.paths.hermitRoot, config.language);
  const ctx: TickContext = { world, config, timezone };
  const snap = buildSnapshot(ctx);
  if (!snap) return;
  const liveness = snap.liveness.state === 'orphan' && !world.proc.agentAlive(snap.runtime.session_pid)
    ? { ...snap.liveness, state: 'dead' as const }
    : snap.liveness;
  await deadSession({ ...ctx, snap: { ...snap, liveness } });
}

/**
 * Bounce the managed session on demand, reusing the same locked restart path
 * the watchdog's own recovery uses. Exists because credentials are read at
 * process start: after a token renewal something has to restart claude, and
 * every front door (terminal mint, relay, /relogin skill) should go through
 * one implementation rather than improvising its own kill-and-respawn.
 */
async function cmdRestart(reason: string): Promise<void> {
  if (!fs.existsSync(CONFIG_PATH)) {
    process.stderr.write('[watchdog] no config — nothing to restart\n');
    process.exit(0);
  }
  const config: Json = readSettledConfig(HERMIT_ROOT);
  const runtime = readRuntimeJson();
  if (runtime === null) process.exit(0);
  // Same adoption main() does: hermitd-start is spawned below and reads the setup
  // token from defaultConfigDir(). Invoked from a plain shell (the operator, or a
  // mint whose own env is bare), this process would otherwise resolve ~/.claude and
  // restart a token hermit with no token exported into its session.
  adoptSessionConfigDir(runtime);
  const sessionName = runtime.tmux_session || deriveSessionName(config);
  if (!sessionName) process.exit(0);
  OPERATOR_MESSAGES = loadMessages(HERMIT_ROOT, config.language);
  await doRestart(REAL_WORLD, sessionName, reason, runtime, config.timezone ?? 'UTC', true);
}

export type QuietRestart = UpgradeReadiness | { status: 'replaced' };

/** Wait like awaitUpgrade, then confirm the session that asked is still the one running. */
export async function awaitQuietRestart(hermitRoot: string, expected: Record<string, string>, boot: string | null,
  options: Parameters<typeof awaitUpgrade>[2] = {}): Promise<QuietRestart> {
  const ready = await awaitUpgrade(hermitRoot, expected, options);
  if (ready.status === 'timeout') return ready;
  const runtime = readRuntimeJson(path.join(hermitRoot, 'state'));
  return boot !== null && String(runtime?.session_pid ?? '') !== boot ? { status: 'replaced' } : ready;
}

/** Whether a dropped quiet restart asks the operator to restart. Not for a replaced session, and
 *  not for an upgrade that ran and stopped without stamping: its own report already says why, and
 *  a restart would only rerun it. One still queued or running never reported, so it notifies. */
export function droppedRestartNotifies(outcome: QuietRestart, upgradeQueued: boolean): boolean {
  return outcome.status === 'timeout' && (outcome.reason !== 'evolve_pending' || upgradeQueued);
}

/** A restart requested from inside the session: wait for the versions and a quiet moment first. */
async function cmdQuietRestart(reason: string, expected: Record<string, string>, boot: string | null): Promise<void> {
  const outcome = await awaitQuietRestart(HERMIT_ROOT, expected, boot);
  if (outcome.status === 'ready') return cmdRestart(reason);
  const dropReason = outcome.status === 'timeout' ? outcome.reason : 'session_replaced';
  appendEvent('restart-dropped', dropReason);
  try {
    const attempt = currentUpgrade(HERMIT_ROOT);
    if (attempt && !upgradeTerminal(attempt)) {
      appendUpgradeEvent(HERMIT_ROOT, attempt.attempt_id, 'restart_dropped', { reason: dropReason, expected });
    }
  } catch { /* The restart result is still recorded in the watchdog log. */ }
  if (!droppedRestartNotifies(outcome, upgradePending(HERMIT_ROOT, expected.hermitd ?? ''))) return;
  const config: Json = readSettledConfig(HERMIT_ROOT);
  OPERATOR_MESSAGES = loadMessages(HERMIT_ROOT, config.language);
  pushOperatorMessage(composeRestartDroppedMessage(config.timezone ?? 'UTC'));
}

/** `restart <reason> [--when-quiet [--boot <pid>] [--expect name=version]...]`, in that order. */
function parseRestartFlags(args: string[]): { quiet: boolean; boot: string | null; expected: Record<string, string> } | null {
  if (!args.length) return { quiet: false, boot: null, expected: {} };
  if (args[0] !== '--when-quiet') return null;
  const boot = args[1] === '--boot' && /^\d+$/.test(args[2] ?? '') ? args[2]! : null;
  const expected = parseExpectPairs(args.slice(boot ? 3 : 1));
  return expected ? { quiet: true, boot, expected } : null;
}

export type UpgradeReadiness = { status: 'ready' } | { status: 'timeout'; reason: string };

function upgradeBoundary(dir: string): ReturnType<typeof passesExecutionBoundary> {
  return Object.values(readUnfinished(dir)).some(e => e?.state === 'awaiting')
    ? { ok: false, reason: 'worker-running' } : passesExecutionBoundary(dir);
}

/** Wait for migrations first, then a quiet execution boundary. */
export async function awaitUpgrade(hermitRoot: string, expected: Record<string, string> = {}, options: {
  evolveCapMs?: number;
  quietCapMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  boundary?: typeof passesExecutionBoundary;
} = {}): Promise<UpgradeReadiness> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  const poll = options.pollMs ?? 15000;
  const evolveStart = now();
  while (Object.keys(expected).length > 0) {
    const versions = readConfigOrNull(hermitRoot)?._hermit_versions ?? {};
    if (Object.entries(expected).every(([name, version]) => versions[name] === version)) break;
    const remaining = (options.evolveCapMs ?? 30 * 60 * 1000) - (now() - evolveStart);
    if (remaining <= 0) return { status: 'timeout', reason: 'evolve_pending' };
    await sleep(Math.min(poll, remaining));
  }
  const quietStart = now();
  for (;;) {
    const boundary = (options.boundary ?? upgradeBoundary)(hermitRoot);
    if (boundary.ok) return { status: 'ready' };
    const remaining = (options.quietCapMs ?? 15 * 60 * 1000) - (now() - quietStart);
    if (remaining <= 0) return { status: 'timeout', reason: boundary.reason.replaceAll('-', '_') };
    await sleep(Math.min(poll, remaining));
  }
}

/** Not ready while a `hermit-evolve` turn is running. */
export function evolveTurnEnded(hermitRoot: string): ReturnType<typeof passesExecutionBoundary> {
  return evolveTurnRunning(readExecution(hermitRoot)) ? { ok: false, reason: 'execution-not-idle' } : { ok: true };
}

if (import.meta.main) {
  refuseProjectionRoot('hermitd-watchdog');
  const subcommand = process.argv[2] ?? 'run';
  if (subcommand === 'run' || subcommand === '') {
    try {
      await main();
    } catch (e) {
      process.stderr.write(`[watchdog] fatal: ${e}\n`);
      pushOperatorMessage(`[hermit] Watchdog failed; this tick could not complete: ${e}`);
      process.exit(0); // fail-open: watchdog must never crash the calling shell
    }
  } else if (subcommand === 'crash-restart') {
    await crashRestart(REAL_WORLD);
  } else if (subcommand === 'install') {
    cmdInstall();
  } else if (subcommand === 'uninstall') {
    cmdUninstall();
  } else if (subcommand === 'await-upgrade') {
    const expected = parseExpectPairs(process.argv.slice(3));
    if (!expected) {
      console.log(JSON.stringify({ error: 'invalid_expect' }));
      process.exit(1);
    }
    // An operator-run update waits for evolve and the turn that ran it, never for a quiet agent.
    console.log(JSON.stringify(await awaitUpgrade(REAL_WORLD.paths.hermitRoot, expected, { boundary: evolveTurnEnded })));
  } else if (subcommand === 'await-quiet') {
    // `await-quiet <seconds>`: the update's short wait for the normal quiet boundary before it restarts.
    const seconds = Number(process.argv[3]);
    if (!Number.isInteger(seconds) || seconds < 0) {
      console.log(JSON.stringify({ error: 'invalid_seconds' }));
      process.exit(1);
    }
    console.log(JSON.stringify(await awaitUpgrade(REAL_WORLD.paths.hermitRoot, {}, { quietCapMs: seconds * 1000 })));
  } else if (subcommand === 'restart') {
    const reason = process.argv[3] ?? 'manual';
    const flags = parseRestartFlags(process.argv.slice(4));
    if (!flags) {
      process.stderr.write('[watchdog] restart: invalid flags\n');
      process.exit(1);
    }
    if (flags.quiet) await cmdQuietRestart(reason, flags.expected, flags.boot);
    else await cmdRestart(reason);
  } else {
    process.stderr.write(`[watchdog] unknown subcommand: ${subcommand}\n`);
    process.exit(1);
  }
}
