// Resident-owned state for the native harness command executor: one durable queue that
// chat, the terminal, the watchdog, shutdown, update and pause write and the core mod
// drains with `$.command.run`. No tmux fallback.
import { recoveryTurnLive, stillPendingRoutine, stillLostRoutine } from './routines/recover';
import { claimUpgradeReport } from './upgrade-attempt';
import { claimAttempt, stillUnfinished } from './channel-recovery';
import { isPaused } from './pause';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { readJson } from './cli';
import type { Sender } from './access';
import { chatCommandAccess } from './chat-commands';
import { readConfigOrNull, readSettledConfig } from './config-read';
import { ARG_COMMANDS, ARG_RE, BARE_COMMANDS, COMMAND_MARKER_TTL_SECS, FREE_TEXT_MAX, freeText, mcpArg, type ParsedCommand } from './harness-command';
import { readRuntimeJson } from './runtime';
import { readBootId } from './routines/registry';
import { passesExecutionBoundary } from './tasks';

export type ReplyTarget = { source: string; chat_id: string; message_id?: string; thread?: string | null };
export type HarnessRequest = {
  commands: ParsedCommand[];
  by: string;
  reply_to?: ReplyTarget;
  dir: string;
  requested_at?: string;
  /** Who asked in chat, checked again when the request is claimed. */
  sender?: Sender;
  chat?: { session: 'resident' | 'helper'; owner: string; task?: string; script?: boolean; builtin?: boolean };
};
export type HarnessDecision =
  | { decision: 'pass' }
  | { decision: 'refuse'; reason: string; reply_to?: ReplyTarget; silent?: boolean }
  | ({ decision: 'run' } & HarnessRequest);
export const MOD_LOADED_FILE = 'harness-mod-loaded.json';
// Stamped by a mod copy that drains the queue. Bump only when the queue format changes
// incompatibly, so a request never waits on a copy that cannot run it.
export const QUEUE_PROTOCOL = 1;
export const QUEUE_DIR = 'harness-queue';
export const INFLIGHT_DIR = 'harness-inflight';
export const OUTCOMES_DIR = 'harness-outcomes';
const OUTCOME_RETENTION_MS = 24 * 3600 * 1000;
const KEEPALIVE_MAX_AGE_MS = 3 * 60 * 1000;

export type QueueSource = 'chat' | 'terminal' | 'watchdog' | 'stop' | 'update' | 'pause' | 'cancel' | 'recovery';
/** Sources that end the running turn instead of running commands; they go first and may claim mid-turn. */
export const ABORT_SOURCES = new Set<QueueSource>(['pause', 'cancel']);
export type LegStatus = 'ok' | 'failed' | 'unknown' | 'skipped';
export type Leg = { command: string; status: LegStatus; text: string; submitted_at?: string };
export type QueueRequest = {
  source: QueueSource;
  by?: string;
  purpose?: string;
  commands: ParsedCommand[];
  trigger?: string;
  reply_to?: ReplyTarget;
  session_id?: string;
  expect_version?: string;
  /** Who asked in chat: their right may end while the request waits. */
  sender?: Sender;
};
export type QueueEntry = QueueRequest & {
  id: string;
  requested_at: string;
  boot_id?: string | null;
  claimed_at?: string;
  claimer_version?: string;
  legs?: Leg[];
};
export type QueueOutcome = {
  id: string; source: QueueSource; purpose: string | null; commands: ParsedCommand[]; legs: Leg[]; finished_at: string;
};
export type EnqueueResult = { status: 'queued'; id: string } | { status: 'skipped'; reason: string };
/** A request finalized without running whose requester is waiting on a chat reply. */
export type Unanswered = { entry: QueueEntry; legs: Leg[] };

export function writeModState(dir: string, file: string, value: unknown): void {
  writeAtomic(path.join(dir, 'state', file), value);
}

/** True when a queue-draining core mod recorded itself loaded for the resident's current session. */
export function modLoadedForResident(dir: string): boolean {
  const runtime = readRuntimeJson(path.join(dir, 'state'));
  const loaded = readJson(path.join(dir, 'state', MOD_LOADED_FILE));
  return typeof runtime?.cc_session_id === 'string' && !!runtime.cc_session_id && loaded?.session_id === runtime.cc_session_id
    && loaded?.queue === QUEUE_PROTOCOL;
}

/** The leg that stopped a request, or undefined when every leg was ok. */
export function failedLeg(outcome: { legs: Leg[] }): Leg | undefined {
  return outcome.legs.find(leg => leg.status !== 'ok');
}

const LEG_REASONS: Record<string, string> = { 'not run': 'not_run', 'deadline reached': 'deadline' };
const QUEUE_REASONS = new Set(['expired', 'stale_session', 'shutdown', 'worker_lost', 'not_allowed']);

/** A snake_case token for why a leg did not end ok; the leg text stays the human detail. */
export function legReason(leg: Leg): string {
  if (LEG_REASONS[leg.text]) return LEG_REASONS[leg.text];
  if (QUEUE_REASONS.has(leg.text)) return leg.text;
  if (/^[a-z]+(?:-[a-z]+)+$/.test(leg.text)) return leg.text.replaceAll('-', '_'); // an execution boundary reason
  return leg.status === 'failed' ? 'rejected' : leg.status;
}

/** The status a whole request reached: its first non-ok leg's, else ok. */
export function outcomeStatus(outcome: { legs: Leg[] }): LegStatus {
  return failedLeg(outcome)?.status ?? 'ok';
}

export function readOutcome(dir: string, id: string): QueueOutcome | null {
  return readJson(path.join(dir, 'state', OUTCOMES_DIR, `${id}.json`));
}

const SKILL_RE = /^\/[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/i;

/** Splits a configured skill string into its command and optional argument. */
export function parseSkill(skill: string): ParsedCommand {
  const trimmed = skill.trim();
  const space = trimmed.search(/\s/);
  return space === -1 ? { command: trimmed, arg: null } : { command: trimmed.slice(0, space), arg: trimmed.slice(space + 1).trim() };
}

/** A stop request may carry exactly the operator's configured shutdown skill, whatever its namespace. */
function isShutdownSkill(dir: string, command: ParsedCommand): boolean {
  const skill = readSettledConfig(dir).shutdown_skill;
  if (typeof skill !== 'string' || !skill.trim().startsWith('/') || skill.trim().length > FREE_TEXT_MAX || /\p{Cc}/u.test(skill.trim())) return false;
  const configured = parseSkill(skill);
  return command?.command === configured.command && (command.arg ?? null) === configured.arg;
}

/** Each command keeps its own contract; free text only where the command takes it. */
export function validCommand(command: ParsedCommand): boolean {
  if (!command || typeof command.command !== 'string') return false;
  const { command: name, arg } = command;
  if (name === '/permission-mode') return false; // the Shift+Tab cycler owns it, not the mod
  if (ARG_COMMANDS.has(name)) return typeof arg === 'string' && ARG_RE.test(arg);
  if (name === '/compact' || SKILL_RE.test(name)) return arg === null || freeText(arg);
  if (BARE_COMMANDS.has(name) || name === '/reload-plugins') return arg === null;
  if (name === '/mcp') {
    const mcp = mcpArg(arg);
    return !!mcp && arg === `${mcp.action} ${mcp.server}`;
  }
  return false;
}

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value) + '\n');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function withQueueLock<T>(dir: string, body: () => T): T {
  const lock = path.join(dir, 'state', '.harness-queue.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 5000)) throw new Error('harness_queue_locked');
  try { return body(); } finally { releaseLock(lock); }
}

type Listed = { file: string; entry: QueueEntry };
function listEntries(dir: string, sub: string): Listed[] {
  const root = path.join(dir, 'state', sub);
  let names: string[];
  try { names = fs.readdirSync(root).filter(name => name.endsWith('.json')).sort(); } catch { return []; }
  const out: Listed[] = [];
  for (const name of names) {
    const file = path.join(root, name);
    const entry = readJson(file);
    if (entry && typeof entry.id === 'string' && Array.isArray(entry.commands)) out.push({ file, entry });
    else { try { fs.unlinkSync(file); } catch {} }
  }
  return out;
}

/** A request remains pending until its in-flight entry is finalized or its queue entry expires. */
export function pendingPurpose(dir: string, purpose: string, now = Date.now()): QueueEntry | null {
  const live = listEntries(dir, QUEUE_DIR)
    .filter(({ entry }) => now - Date.parse(entry.requested_at) <= COMMAND_MARKER_TTL_SECS * 1000);
  return [...live, ...listEntries(dir, INFLIGHT_DIR)]
    .find(({ entry }) => entry.purpose === purpose)?.entry ?? null;
}

/** An in-flight batch whose reload a newer copy of the expected version proves done, so recover() resumes it. */
function resumable(entry: QueueEntry, claimerVersion: string): boolean {
  const current = entry.commands[(entry.legs ?? []).length];
  return current?.command === '/reload-plugins' && !!entry.expect_version
    && entry.expect_version === claimerVersion && entry.claimer_version !== claimerVersion;
}

/**
 * An upgrade that will still run without a new request: one queued, one this boot is running,
 * or an earlier boot's batch recover() resumes. An earlier boot's other in-flight upgrade ends
 * `worker_lost` at recovery, so it does not count.
 */
export function upgradePending(dir: string, version: string, now = Date.now()): boolean {
  const bootId = readBootId(dir);
  const queued = listEntries(dir, QUEUE_DIR)
    .some(({ entry }) => entry.purpose === 'upgrade' && now - Date.parse(entry.requested_at) <= COMMAND_MARKER_TTL_SECS * 1000);
  return queued || listEntries(dir, INFLIGHT_DIR).some(({ entry }) => entry.purpose === 'upgrade'
    && ((entry.boot_id !== undefined && entry.boot_id === bootId) || resumable(entry, version)));
}

/** Validates and appends one request. Never runs anything itself. */
export function enqueue(dir: string, request: QueueRequest, now = Date.now()): EnqueueResult {
  if (!Array.isArray(request.commands)
    || !request.commands.every(command => command?.command === '/keepalive'
      ? request.source === 'watchdog' && command.arg === null
      // /mcp is a chat command: channel_mcp_gate is checked at chat intake only.
      : command?.command === '/mcp' ? request.source === 'chat' && validCommand(command)
      : validCommand(command) || (request.source === 'stop' && isShutdownSkill(dir, command)))
    || (!ABORT_SOURCES.has(request.source) && request.commands.length === 0)) throw new Error('invalid_command');
  return withQueueLock(dir, () => {
    const runtime = readRuntimeJson(path.join(dir, 'state'));
    if (!modLoadedForResident(dir)) return { status: 'skipped', reason: 'mod_not_loaded' };
    if (runtime.shutdown_requested_at && request.source !== 'stop') return { status: 'skipped', reason: 'shutdown' };
    const sessionId = request.session_id ?? runtime.cc_session_id;
    const bootId = readBootId(dir);
    const queued = listEntries(dir, QUEUE_DIR);
    if (request.purpose) {
      const same = [...queued, ...listEntries(dir, INFLIGHT_DIR)]
        .find(({ entry }) => entry.purpose === request.purpose && entry.session_id === sessionId
          && (entry.boot_id === undefined || entry.boot_id === bootId) && entry.expect_version === request.expect_version);
      if (same) return { status: 'queued', id: same.entry.id };
    }
    // File names sort in arrival order, so two requests in one millisecond get distinct stamps.
    const last = Date.parse(queued.at(-1)?.entry.requested_at ?? '');
    const requestedAt = new Date(Number.isFinite(last) && last >= now ? last + 1 : now).toISOString();
    const entry: QueueEntry = { ...request, session_id: sessionId, boot_id: bootId, id: crypto.randomUUID(), requested_at: requestedAt };
    writeAtomic(path.join(dir, 'state', QUEUE_DIR, `${requestedAt}-${entry.id}.json`), entry);
    return { status: 'queued', id: entry.id };
  });
}

/** Marks every command after the finished legs as never run. */
function padLegs(entry: QueueEntry, legs: Leg[]): Leg[] {
  return [...legs, ...entry.commands.slice(legs.length)
    .map(command => ({ command: command.command, status: 'skipped' as LegStatus, text: 'not run' }))];
}

/** Ends the current leg with `status` and marks the rest as never run. */
function legsFor(entry: QueueEntry, status: LegStatus, text: string): Leg[] {
  const done = entry.legs ?? [];
  const current = entry.commands[done.length];
  return padLegs(entry, current ? [...done, { command: current.command, status, text }] : done);
}

function writeOutcome(dir: string, entry: QueueEntry, legs: Leg[], files: string[], now: number): QueueOutcome {
  const target = path.join(dir, 'state', OUTCOMES_DIR, `${entry.id}.json`);
  const existing = readJson(target) as QueueOutcome | null;
  if (existing) {
    for (const file of files) { try { fs.unlinkSync(file); } catch {} }
    return existing;
  }
  const outcome: QueueOutcome = {
    id: entry.id, source: entry.source, purpose: entry.purpose ?? null, commands: entry.commands, legs,
    finished_at: new Date(now).toISOString(),
  };
  writeAtomic(target, outcome);
  for (const file of files) { try { fs.unlinkSync(file); } catch {} }
  return outcome;
}

function findEntry(dir: string, id: string): Listed | null {
  return [...listEntries(dir, INFLIGHT_DIR), ...listEntries(dir, QUEUE_DIR)].find(({ entry }) => entry.id === id) ?? null;
}

/** The claimed entry, with its reply target and requester, or null once finalized. */
export function readInflight(dir: string, id: string): QueueEntry | null {
  return listEntries(dir, INFLIGHT_DIR).find(({ entry }) => entry.id === id)?.entry ?? null;
}

/** An existing outcome is returned directly. The callback runs under the queue lock before writing a new outcome. */
export function finalize(
  dir: string, id: string, outcome: { legs: Leg[] }, now = Date.now(),
  beforeFinalize?: (entry: QueueEntry, legs: Leg[], now: number) => void,
): QueueOutcome | null {
  return withQueueLock(dir, () => {
    const existing = readOutcome(dir, id);
    if (existing) return existing;
    const found = findEntry(dir, id);
    if (!found) return null;
    // Legs after the one that stopped the request never ran.
    const legs = padLegs(found.entry, outcome.legs);
    beforeFinalize?.(found.entry, legs, now);
    return writeOutcome(dir, found.entry, legs, [found.file], now);
  });
}

/** Records finished legs on the in-flight entry, so a fresh mod copy knows where it stopped. */
export function recordLegs(dir: string, id: string, legs: Leg[]): boolean {
  return withQueueLock(dir, () => {
    const found = listEntries(dir, INFLIGHT_DIR).find(({ entry }) => entry.id === id);
    if (!found) return false;
    writeAtomic(found.file, { ...found.entry, legs });
    return true;
  });
}

/** Finalizes a request that will not run, noting it when a chat requester awaits the reply. */
function settle(dir: string, listed: Listed, legs: Leg[], unanswered: Unanswered[], now: number): void {
  const outcome = writeOutcome(dir, listed.entry, legs, [listed.file], now);
  if (listed.entry.reply_to) unanswered.push({ entry: listed.entry, legs: outcome.legs });
}

/** Expires stale requests and returns the ones still queued. */
function sweep(dir: string, now: number, unanswered: Unanswered[]): Listed[] {
  const live: Listed[] = [];
  for (const listed of listEntries(dir, QUEUE_DIR)) {
    const { entry } = listed;
    const at = Date.parse(entry.requested_at);
    if (entry.source === 'watchdog' && entry.commands.some(command => command.command === '/keepalive')
      && now - at > KEEPALIVE_MAX_AGE_MS) {
      settle(dir, listed, legsFor(entry, 'skipped', 'stale'), unanswered, now);
    } else if (!Number.isFinite(at) || now - at > COMMAND_MARKER_TTL_SECS * 1000) {
      settle(dir, listed, legsFor(listed.entry, 'skipped', 'expired'), unanswered, now);
    } else live.push(listed);
  }
  const outcomes = path.join(dir, 'state', OUTCOMES_DIR);
  let names: string[] = [];
  try { names = fs.readdirSync(outcomes); } catch {}
  for (const name of names) {
    const file = path.join(outcomes, name);
    const finished = Date.parse(readJson(file)?.finished_at ?? '');
    if (!Number.isFinite(finished) || now - finished > OUTCOME_RETENTION_MS) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
  return live;
}

/** Whether the person who queued this in chat may still run every command in it. */
function stillAllowed(dir: string, { sender, source, commands }: QueueEntry): boolean {
  const config = readConfigOrNull(dir);
  const names = source === 'cancel' ? ['cancel'] : commands.map(({ command }) => command.slice(1));
  return config !== null && names.every(name => chatCommandAccess(config, name, sender!).access === 'run');
}

const SESSION_BOUND = new Set<QueueSource>(['watchdog', 'stop', 'pause', 'cancel', 'recovery']);

/**
 * Admits the next request for the caller's session and moves it in flight. A pause
 * goes first; requests that can no longer run are finalized here instead of run, and
 * the ones awaiting a chat reply are pushed to `options.unanswered` for the caller to
 * answer once the lock is released.
 */
export function claim(
  dir: string, sessionId: string, claimerVersion: string,
  options: { pauseOnly?: boolean; unanswered?: Unanswered[]; lastTurnCompleteAt?: number | null } = {}, now = Date.now(),
): QueueEntry | null {
  const unanswered = options.unanswered ?? [];
  return withQueueLock(dir, () => {
    const entries = sweep(dir, now, unanswered);
    const runtime = readRuntimeJson(path.join(dir, 'state')) ?? {};
    if (runtime.transition || runtime.shutdown_completed_at) return null;
    const ordered = [...entries.filter(e => ABORT_SOURCES.has(e.entry.source)), ...entries.filter(e => !ABORT_SOURCES.has(e.entry.source))];
    const bootId = readBootId(dir);
    for (const listed of ordered) {
      const { file, entry } = listed;
      // A resumed boot keeps the session id, so the boot decides staleness too.
      if (SESSION_BOUND.has(entry.source) && (entry.session_id !== sessionId || (entry.boot_id !== undefined && entry.boot_id !== bootId))) {
        settle(dir, listed, legsFor(entry, 'unknown', 'stale_session'), unanswered, now);
        continue;
      }
      if (runtime.shutdown_requested_at && entry.source !== 'stop') {
        settle(dir, listed, legsFor(entry, 'unknown', 'shutdown'), unanswered, now);
        continue;
      }
      if (options.pauseOnly && !ABORT_SOURCES.has(entry.source)) continue;
      // A chat request that names nobody, such as one queued by an older version, shows no right to run.
      if ((entry.sender || entry.source === 'chat') && !(entry.sender && stillAllowed(dir, entry))) {
        settle(dir, listed, legsFor(entry, 'skipped', 'not_allowed'), unanswered, now);
        continue;
      }
      if (entry.source === 'recovery') {
        // An unreadable recovery state leaves this entry waiting; it never stalls the queue.
        let verdict: 'run' | 'wait' | 'done' = 'wait';
        try {
          // Recovery uses the mod's completion boundary, not the reader's one-hour
          // liveness cutoff: a long-running turn still holds its conversation.
          const live = recoveryTurnLive(dir, runtime.cc_session_id, options.lastTurnCompleteAt);
          if (!isPaused(dir).paused && !live) {
            const purpose = entry.purpose ?? '';
            if (purpose.startsWith('upgrade-report:')) {
              verdict = claimUpgradeReport(dir, purpose.slice('upgrade-report:'.length)) ? 'run' : 'done';
            } else if (purpose.startsWith('channel-recover:')) {
              const key = purpose.slice('channel-recover:'.length);
              verdict = !stillUnfinished(dir, key) ? 'done' : claimAttempt(dir, key, now) ? 'run' : 'wait';
            } else if (purpose.startsWith('routine-retry:')) {
              verdict = stillPendingRoutine(dir, purpose.slice('routine-retry:'.length), now) ? 'run' : 'done';
            } else if (purpose.startsWith('routine-lost:')) {
              verdict = stillLostRoutine(dir, purpose.slice('routine-lost:'.length)) ? 'run' : 'done';
            } else verdict = 'done';
          }
        } catch {}
        if (verdict === 'done') settle(dir, listed, legsFor(entry, 'skipped', 'nothing_unfinished'), unanswered, now);
        if (verdict !== 'run') continue;
      }
      if (entry.source === 'watchdog') {
        // A keep-alive is a paid fork; one queued before a pause must not run during it.
        if (entry.commands.some(command => command.command === '/keepalive') && isPaused(dir).paused) {
          settle(dir, listed, legsFor(entry, 'skipped', 'paused'), unanswered, now);
          continue;
        }
        const boundary = passesExecutionBoundary(dir);
        if (!boundary.ok) {
          settle(dir, listed, legsFor(entry, 'skipped', boundary.reason), unanswered, now);
          continue;
        }
      }
      const admitted: QueueEntry = { ...entry, claimed_at: new Date(now).toISOString(), claimer_version: claimerVersion };
      writeAtomic(path.join(dir, 'state', INFLIGHT_DIR, path.basename(file)), admitted);
      try { fs.unlinkSync(file); } catch {}
      return admitted;
    }
    return null;
  });
}

/**
 * Settles what an earlier mod copy left in flight. Only a reload that a newer copy of
 * the expected version proves done continues; anything else is an uncertain attempt
 * and ends `unknown`, its later legs never run. Lost requests awaiting a chat reply are
 * pushed to `unanswered`.
 */
export function recover(dir: string, claimerVersion: string, now = Date.now(), unanswered: Unanswered[] = []): QueueEntry | null {
  return withQueueLock(dir, () => {
    let resumed: QueueEntry | null = null;
    for (const listed of listEntries(dir, INFLIGHT_DIR)) {
      const { file, entry } = listed;
      const legs = entry.legs ?? [];
      const current = entry.commands[legs.length];
      if (!resumed && resumable(entry, claimerVersion)) {
        const done = [...legs, { command: current.command, status: 'ok' as LegStatus, text: `Reloaded to ${claimerVersion}` }];
        if (done.length === entry.commands.length) {
          writeOutcome(dir, entry, done, [file], now);
          continue;
        }
        resumed = { ...entry, legs: done, claimer_version: claimerVersion };
        writeAtomic(file, resumed);
        continue;
      }
      settle(dir, listed, legsFor(entry, 'unknown', 'worker_lost'), unanswered, now);
    }
    return resumed;
  });
}


export const APPROVAL_CHECK_FAILED = 'This step was not run because the approval check failed. Do not retry or reword it. Tell the operator the check failed; an admin must resolve it.';
export const APPROVAL_PROMPT_REFUSED = 'This step was not run. This turn cannot open an approval prompt. Do not retry or reword it; report that an admin is needed.';

/** Model-owned request bookkeeping follows the question gate, with one console-bound record. */
export function approvalReason(input: {
  variant: 'chat' | 'console' | 'unattended'; tool: string; source: string; taskCommand: string; console: string | null; anyChat: boolean;
}): string {
  const { variant, tool, source, taskCommand, console, anyChat } = input;
  const send = taskCommand.replace(/ task$/, ' channel-send');
  const start = `This ${tool} step was not run: it needs an admin's approval. Do not retry or reword it. An admin can also run it at the terminal or in the Claude app. `;
  const rule = source === 'rule' ? 'An approver can ask in the maintainer chat to delete this step’s entry from permissions.ask; it then stops asking for everyone. ' : '';
  if (variant === 'unattended') return start + `Send one maintainer notice with \`${send} .hermit --notice\` carrying {"maintainer":"<step and reason>","fallback":"findings"}. Open no task. ` + rule;
  const consoleNote = variant !== 'console' ? ''
    : anyChat ? 'Only a DM-paired approver’s own message leads to a prompt. ' : 'Only a DM-paired approver’s reply in this console leads to a prompt. ';
  // By default an approver's own later message in the asking chat raises the prompt in their DM.
  // The model cannot tell who is paired, so the gate decides on the retry.
  const askingChat = variant === 'chat' && anyChat && console
    ? 'If someone later gives the go-ahead for this step here, run it once more on that turn; the gate prompts only a DM-paired approver. If it is refused again, open no other request or notice. Once the step has run, cancel this request by its id with that sender’s --chat and --user and a reason on stdin. '
    : '';
  const request = console
    ? `Open one pending approval question with \`${taskCommand} open .hermit --title "<approval needed>" --done "Answer recorded" --requester agent --dedupe-key "<one key per exact step and asking chat>" --conversation ${JSON.stringify(console)} --waiting-on admin --decision '{"purpose":"input","authority":"approver","generation":1,"closes_on":["yes","no"],"resume":"<the exact step, who asked, in which chat>"}'\`. Deliver it once with \`${send} .hermit --notice\` carrying {"maintainer":"<approval request>","decision":{"task":"<id>","generation":1}}. Add a progress note naming the request’s id to the work’s own task; do not block that task. If the notice is undelivered, say so in the asking chat. `
    : 'No reachable admin console with a pairing list is configured. Tell the asking chat the request cannot be delivered; an admin can use the terminal or Claude app. ';
  return start + 'Tell the asking chat it needs an admin’s approval, or, when a request for this step was already sent, that it is still waiting for an admin’s answer. ' + consoleNote + request + askingChat + rule;
}
