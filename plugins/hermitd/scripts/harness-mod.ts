import { enabledAddedCommands } from './lib/chat-commands';
import { abortStartedRoutines, reconcileRoutines } from './lib/routines/recover';
// JSON-only bridge between the Claude Code mod and core's resident-owned state.
import { clearAllConversations, clearRecoveryPending, reconcileChannels } from './lib/channel-recovery';
import fs from 'node:fs';
import path from 'node:path';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { cmpSemver } from './lib/semver';
import { coreIdentity, loadedCoreUnpinned } from './lib/core-pin';
import { requestRestart } from './lib/request-restart';
import { costLogPath, hermitDir, transcriptDirFor } from './lib/cc-compat';
import { readJson } from './lib/cli';
import { readRuntimeJson } from './lib/runtime';
import { readBootId } from './lib/routines/registry';
import { appendEvent, current, isTerminal, listAttempts, pendingUpgradeReport, withLock } from './lib/upgrade-attempt';
import { residentPeerName } from './lib/session-registry';
import { readCloudBindings } from './lib/cloud-bindings';
import { readTaskCostRows, readTasks, HELPER_OWNER } from './lib/tasks';
import { appendCostRows, buildKeepaliveCostRow, costIndexPath, parseKeepaliveUsage, updateCostIndex } from './lib/cost-log';
import { isOwnTurn } from './lib/context-signal';
import { clearSkillRelay, freeText, mcpArg, renderCommand, writeSkillRelay, writeSwitchVerify } from './lib/harness-command';
import { sendsDirectly, sendToChannel } from './lib/channel-send';
import { CANCEL_COMMAND } from './lib/prompt-stages/command-names';
import { CANCELLED_FILE } from './lib/prompt-stages/cancel-note';
import { loadMessages } from './lib/messages';
import { writeFileAtomic } from './lib/md-write';
import {
  approvalReason, claim, enqueue, finalize, modLoadedForResident, MOD_LOADED_FILE, QUEUE_PROTOCOL, readInflight, recordLegs, recover, upgradePending, writeModState,
  type Leg, type QueueEntry, type ReplyTarget, type Unanswered,
} from './lib/harness-mod';
import { isKey } from './lib/conversation-key';
import { APPROVAL_FAILURE } from '../mod/approval-messages';

/** How long a prompt from a chat turn stays open. The PermissionRequest hook's timeout in hooks.json is longer. */
const PROMPT_SECONDS = 60;

// The version of the plugin copy this bridge runs from: the mod that called it lives
// in the same copy, so a reload that replaced the mod also replaced this file.
function ownVersion(): string {
  return readJson(path.join(import.meta.dir, '..', '.claude-plugin', 'plugin.json'))?.version ?? 'unknown';
}

function recordKeepaliveCost(dir: string, entry: QueueEntry, legs: Leg[], now: number): void {
  const sessionId = entry.session_id;
  if (entry.source !== 'watchdog' || !sessionId) return;
  const index = entry.commands.findIndex(command => command.command === '/keepalive');
  const leg = legs[index];
  if (leg?.command !== '/keepalive' || (leg.status !== 'ok' && leg.status !== 'failed')) return;
  // A failed fork can still have spent tokens; one that reports none writes no row.
  const usage = parseKeepaliveUsage(leg.text);
  if (leg.status === 'failed' && usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens + usage.outputTokens === 0) return;

  const log = costLogPath(dir);
  const rows = readTaskCostRows(dir);
  // The queue lock serializes finalization, and the ledger id covers a retry
  // after append succeeded but finalization was interrupted.
  if (!rows.some(row => row?.keepalive_id === entry.id)) {
    const model = rows.findLast(row => isOwnTurn(row, sessionId))?.model || 'sonnet';
    fs.mkdirSync(path.dirname(log), { recursive: true });
    appendCostRows(log, [buildKeepaliveCostRow(entry.id, new Date(now).toISOString(), model, usage)]);
  }
  updateCostIndex(log, costIndexPath(dir), readSettledConfig(dir).timezone ?? 'UTC');
}

// The installed label can differ from the manifest. Only the pin carrying
// that label may prove the association, not another scope's unrelated copy.
function matchesBoot(dir: string, installed: string | undefined, version: string): boolean {
  if (!installed) return false;
  const identity = coreIdentity(dir, path.join(import.meta.dir, '..'), installed === version ? undefined : installed);
  return identity.status === 'matched' || (identity.status === 'absent' && installed === version);
}

/** An agent that starts with a version gap migrates from the queue after its boot turn. A
 *  managed session then restarts once when quiet so the next boot runs on the migrated state;
 *  a session the operator launched directly has no restart path and keeps running. */
function queueStartUpgrade(dir: string): void {
  const config = readConfigOrNull(dir);
  const version = ownVersion();
  const active = current(dir);
  const installed = active?.installed.hermitd ?? active?.targets.find(entry => entry.plugin === 'hermitd')?.to;
  const attempt = active && !isTerminal(active) && matchesBoot(dir, installed, version) ? active : null;
  const applied = String(config?._hermit_versions?.hermitd ?? '0.0.0');
  // A sibling-only update leaves the core stamp current but still needs its evolve run.
  const siblingPending = attempt !== null && applied === version && (attempt.runner_end === null || attempt.runner_end === 'partial') &&
    attempt.targets.some(target => target.plugin !== 'hermitd' && target.from !== target.to);
  if (cmpSemver(version, applied) <= 0 && !siblingPending) {
    if (attempt && applied === version && (attempt.runner_end === null || attempt.runner_end === 'partial') &&
        !attempt.targets.some(target => target.plugin !== 'hermitd' && target.from !== target.to)) {
      appendEvent(dir, attempt.attempt_id, 'no_work', { reason: 'up_to_date' });
    }
    return;
  }
  // A copy the next start does not load must not be applied: its stamp would loop restarts.
  if (!attempt && loadedCoreUnpinned(dir, path.join(import.meta.dir, '..'))) return;
  const queue = () => {
    if (upgradePending(dir, version)) return;
    const queued = enqueue(dir, {
      source: 'update', purpose: 'upgrade', expect_version: version,
      commands: [{ command: '/hermitd:hermit-evolve', arg: attempt ? `unattended ${attempt.attempt_id}` : 'unattended' }],
    });
    if (queued.status !== 'queued') return;
    const runtime = readRuntimeJson(path.join(dir, 'state'));
    if (runtime?.runtime_mode !== 'tmux' && runtime?.runtime_mode !== 'docker') return;
    if (requestRestart(dir, 'requested', { expect: { hermitd: version }, boot: runtime.session_pid }) && attempt) {
      appendEvent(dir, attempt.attempt_id, 'restart_requested', { boot_id: readBootId(dir), expected: { hermitd: version } });
    }
  };
  if (attempt) withLock(dir, 'boot_queue', queue, { attemptId: attempt.attempt_id });
  else queue();
}

function queueUpgradeReports(dir: string): void {
  // More than one update can finish between starts. Receipts are retained for up to 20 attempts.
  for (const attempt of listAttempts(dir).reverse()) {
    if (!['finalized', 'healthy', 'unhealthy'].includes(attempt.state) || !pendingUpgradeReport(dir, attempt.attempt_id)) continue;
    enqueue(dir, {
      source: 'recovery', purpose: `upgrade-report:${attempt.attempt_id}`,
      commands: [{ command: '/hermitd:hermit-evolve', arg: `report ${attempt.attempt_id}` }],
    });
  }
}

function recordUpgradeBoot(dir: string, version: string, bootId: string | null): void {
  const attempt = current(dir);
  if (!attempt || isTerminal(attempt) || !bootId) return;
  withLock(dir, 'loaded', () => {
    const active = current(dir);
    if (active?.attempt_id !== attempt.attempt_id || isTerminal(active)) return;
    if (active.state === 'restarting' && !active.stages.restarted && matchesBoot(dir, active.installed.hermitd, version)) {
      appendEvent(dir, active.attempt_id, 'stage', { stage: 'restarted', state: 'restarting' });
    }
    if (active.restart_requested_boot_id && active.restart_requested_boot_id !== bootId && !active.stages.second_restart) {
      appendEvent(dir, active.attempt_id, 'stage', { stage: 'second_restart', state: active.state, boot_id: bootId });
    }
  }, { attemptId: attempt.attempt_id });
}

const REFUSALS: Record<string, string> = {
  mod_not_loaded: 'The command executor has not loaded for this session yet. Resend the command in a moment.',
  shutdown: 'This hermit is shutting down. Resend the command once it is back.',
};

async function reply(dir: string, text: string, target: ReplyTarget, final: boolean, truncated = false) {
  const capNotice = loadMessages(dir, readSettledConfig(dir).language).t('command_result_truncated');
  if (truncated) text += `\n${capNotice}`;
  const sent = await sendToChannel(dir, text, {
    capNotice,
    replyTo: target.message_id, final: final && !target.late, late: target.late,
    target: { id: target.source, chat_id: target.chat_id, thread: target.thread }, timeoutMs: 6000,
  });
  if (sent.ok || sent.partial) return { decision: 'ok' };
  const points = [...text];
  if (points.length > 4000) text = `${points.slice(0, 4000).join('')}\n${capNotice}`;
  return { decision: 'send_failed', text, reply_to: target };
}

function cancelText(dir: string, legs: Leg[]): string {
  const m = loadMessages(dir, readSettledConfig(dir).language);
  const leg = legs[0];
  if (leg?.status === 'ok' && leg.text === 'turn aborted') return m.t('cancel_done');
  if (leg?.status === 'ok' && leg.text === 'no turn') return m.t('cancel_idle');
  return m.t('cancel_failed'); // also a cancel settled unrun: shutdown, stale session, expiry
}

function replyText(dir: string, entry: QueueEntry, legs: Leg[]): string {
  if (entry.source === 'cancel') return cancelText(dir, legs);
  return legs.map((leg, i) => {
    const shown = entry.commands[i] ? renderCommand(entry.commands[i]) : leg.command;
    return `${shown}: ${leg.status === 'unknown' ? 'outcome unknown' : leg.status}${leg.text ? ` (${leg.text})` : ''}`;
  }).join('\n');
}

/** Answers requests the queue finalized without running; sent after the queue lock is released. */
async function answerUnanswered(dir: string, unanswered: Unanswered[]): Promise<{ relays?: { text: string; reply_to: ReplyTarget }[] }> {
  const relays: { text: string; reply_to: ReplyTarget }[] = [];
  for (const { entry, legs } of unanswered) {
    const sent = await reply(dir, replyText(dir, entry, legs), entry.reply_to!, true);
    if (sent.decision === 'send_failed') relays.push({ text: sent.text!, reply_to: entry.reply_to! });
  }
  return relays.length ? { relays } : {};
}

export async function run(verb: string, sessionId: string, payload = ''): Promise<unknown> {
  const dir = hermitDir();
  // A peer's name is only its claim, so a helper runs only the commands the operator exposed to helpers.
  if (verb === 'peer-name') {
    if (!fs.existsSync(dir)) return { error: 'no_hermit_dir' };
    const commands = enabledAddedCommands(readConfigOrNull(dir))
      .filter(([, entry]) => entry.session === 'helper').map(([name]) => name);
    return { name: residentPeerName(dir), commands };
  }
  if (verb === 'park') {
    try {
      const runtime = readRuntimeJson(path.join(dir, 'state'));
      if (!sessionId || runtime?.cc_session_id !== sessionId) throw new Error('session mismatch');
      const input = JSON.parse(payload);
      if (!['check', 'prompt'].includes(input.event)) throw new Error('invalid event');
      const { approvalTurn } = await import('./lib/turn-origin');
      const { accessPolicy, may } = await import('./lib/access');
      const { permissionRelayAvailable } = await import('./lib/permission-relay');
      const tDir = transcriptDirFor(path.dirname(dir), runtime.config_dir);
      const transcript = path.join(tDir, `${sessionId}.jsonl`);
      if (path.dirname(transcript) !== tDir) throw new Error('invalid session');
      const turn = approvalTurn({ transcript_path: transcript }, dir);
      if (turn.kind === 'typed') return { decision: 'pass' };
      const config = readSettledConfig(dir);
      const relay = permissionRelayAvailable(dir, config);
      const shown = relay && turn.kind === 'chat' && may(config, accessPolicy(config), turn.sender!, 'work:permission-prompt').allowed;
      if (shown && input.event === 'check') return { decision: 'pass' };
      const reason = approvalReason({ tool: typeof input.tool === 'string' ? input.tool : 'approval', chat: isKey(turn.sender?.conversation) ? turn.sender.conversation : null, tried: shown, relay });
      return shown ? { decision: 'decline', after_seconds: PROMPT_SECONDS, reason } : { decision: 'deny', reason };
    } catch {
      return { decision: 'deny', reason: APPROVAL_FAILURE };
    }
  }
  // Every session in the folder judges the agent's mods as they load, helpers too.
  if (verb === 'mod-check') {
    const { checkMod } = await import('./lib/mod-pins');
    return checkMod(dir, payload, ownVersion());
  }
  const runtime = readRuntimeJson(path.join(dir, 'state'));
  if (!fs.existsSync(dir) || !sessionId || runtime?.cc_session_id !== sessionId) return { decision: 'pass' };
  switch (verb) {
    case 'intake': {
      // Loaded only here: the other verbs need none of the stages.
      const { runPromptPipeline } = await import('./user-prompt-pipeline');
      const decision = await runPromptPipeline(JSON.stringify({ prompt: payload, session_id: sessionId }), true);
      if (decision.decision !== 'run') return decision;
      if (decision.chat) {
        const refuse = (reason: string) => ({ decision: 'refuse', reason, reply_to: decision.reply_to });
        if (!modLoadedForResident(dir)) return refuse(REFUSALS.mod_not_loaded);
        if (runtime?.shutdown_requested_at) return refuse(REFUSALS.shutdown);
        const { command, arg } = decision.commands[0];
        if (arg !== null && !freeText(arg)) return refuse('Arguments must be one line, at most 512 characters, with no control characters.');
        const base = { command, args: arg, reply_to: decision.reply_to };
        if (decision.chat.script) return { decision: 'script', name: command.slice(1), args: arg, reply_to: decision.reply_to };
        if (decision.chat.session !== 'helper' || !HELPER_OWNER.test(decision.chat.owner)) return { decision: 'chat', ...base, ...(decision.chat.builtin ? { builtin: true } : {}) };
        const helper = decision.chat.owner.slice('helper:'.length);
        const task = readTasks(dir).find(record => record.id === decision.chat!.task);
        const binding = readCloudBindings(dir).find(item => item.task === decision.chat!.task);
        const progress = task?.body.match(/^## Progress\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '';
        const handoff = [...progress.matchAll(/\bHanded to helper ([A-Za-z0-9._-]+) \(([A-Za-z0-9-]{8,})\)/g)].at(-1);
        const to = binding?.helper ?? (handoff && handoff[1] === helper && handoff[2].length > 8 ? { sessionId: handoff[2] } : helper);
        return { decision: 'forward', to, helper, ...base };
      }
      const { command, arg } = decision.commands[0] ?? {};
      const login = command === '/mcp' ? mcpArg(arg) : null;
      if (login?.action === 'login' && decision.sender?.verified) {
        const config = readSettledConfig(dir);
        if (!sendsDirectly(config, decision.sender.source)) return { decision: 'refuse', reason: loadMessages(dir, config.language).t('mcp_login_no_sender'), reply_to: decision.reply_to };
        // The sign-in answers the chat itself. The same script the agent runs, with the sender this message proves.
        (await import('./mcp-login')).holdLogin(dir, login.server, decision.sender.conversation, decision.sender.verified, decision.reply_to?.message_id);
        return { decision: 'refuse', reason: '', silent: true };
      }
      // A cancel ends the running turn without pausing; it carries no command to run.
      const cancel = decision.commands[0]?.command === CANCEL_COMMAND;
      const queued = enqueue(dir, cancel
        ? { source: 'cancel', by: decision.by, commands: [], reply_to: decision.reply_to, sender: decision.sender }
        : { source: 'chat', by: decision.by, commands: decision.commands, reply_to: decision.reply_to, sender: decision.sender });
      return queued.status === 'queued'
        ? { decision: 'queued', id: queued.id }
        : { decision: 'refuse', reason: REFUSALS[queued.reason] ?? queued.reason, reply_to: decision.reply_to };
    }
    case 'sign-in-address':
      await (await import('./mcp-login')).takeAddress(dir, payload);
      return { decision: 'ok' };
    case 'loaded': {
      const version = ownVersion();
      const bootId = readBootId(dir);
      const root = fs.realpathSync(path.resolve(import.meta.dir, '..'));
      writeModState(dir, MOD_LOADED_FILE, { session_id: sessionId, queue: QUEUE_PROTOCOL, version, boot_id: bootId, root });
      try { recordUpgradeBoot(dir, version, bootId); } catch { /* A later load can record the boot. */ }
      try { queueStartUpgrade(dir); } catch { /* doctor reports a version gap that stays */ }
      try { queueUpgradeReports(dir); } catch { /* Retry on the next load. */ }
      return { decision: 'ok', state: path.join(dir, 'state'), session_id: sessionId };
    }
    case 'reconcile': {
      const now = Date.now();
      const routines = reconcileRoutines(dir, now);
      const channels = await reconcileChannels(dir, now);
      const queued = [...routines.entries, ...channels.entries].map(entry => enqueue(dir, entry));
      const pending = routines.pending || channels.pending;
      if (!pending) clearRecoveryPending(dir);
      return { decision: 'ok', pending, queued };
    }
    case 'claim': {
      const unanswered: Unanswered[] = [];
      const options = payload && payload !== 'pause' ? JSON.parse(payload) : {};
      const entry = claim(dir, sessionId, ownVersion(), { pauseOnly: payload === 'pause', lastTurnCompleteAt: options.lastTurnCompleteAt, unanswered });
      return { ...(entry ? { ...entry, decision: 'run' } : { decision: 'pass' }), ...(await answerUnanswered(dir, unanswered)) };
    }
    case 'recover': {
      const unanswered: Unanswered[] = [];
      const entry = recover(dir, ownVersion(), Date.now(), unanswered);
      return { ...(entry ? { ...entry, decision: 'run' } : { decision: 'pass' }), ...(await answerUnanswered(dir, unanswered)) };
    }
    case 'leg': {
      const input = JSON.parse(payload) as { id: string; legs: Leg[] };
      return { decision: recordLegs(dir, input.id, input.legs) ? 'ok' : 'pass' };
    }
    case 'relay': {
      // The in-flight entry, not the payload, carries the reply target and requester.
      const input = readInflight(dir, (JSON.parse(payload) as { id?: string }).id ?? '');
      const command = input?.commands?.[0];
      if (!input || !command || !input.reply_to || !writeSkillRelay(dir, {
        command: command.command, arg: command.arg, by: input.by ?? 'terminal', reply_to: input.reply_to, delivered_at: new Date().toISOString(),
      })) throw new Error('Skill relay marker not written');
      return { decision: 'ok' };
    }
    case 'finalize': {
      const input = JSON.parse(payload) as { id?: string; legs?: Leg[]; truncated?: boolean; reason?: string; reply_to?: ReplyTarget };
      if (!input.id) return input.reply_to && input.reason ? reply(dir, input.reason, input.reply_to, true, input.truncated) : { decision: 'ok' };
      const entry = readInflight(dir, input.id);
      const outcome = finalize(dir, input.id, { legs: input.legs ?? [] }, undefined,
        (queued, legs, now) => {
          // Cost bookkeeping must never keep the outcome from being written.
          try { recordKeepaliveCost(dir, queued, legs, now); } catch { /* the fork still settles */ }
        });
      if (!entry || !outcome) return { decision: 'ok' };
      const legs = outcome.legs;
      legs.forEach((leg, i) => {
        const command = entry.commands[i];
        // A relayed /doctor that never started must not hand its reply target to a later turn.
        if (leg.status !== 'ok' && leg.command === '/doctor') clearSkillRelay(dir);
        if (leg.status === 'ok' && (leg.command === '/model' || leg.command === '/effort')) {
          writeSwitchVerify(dir, { command: leg.command, arg: command?.arg ?? null, by: entry.by ?? entry.source, delivered_at: new Date().toISOString() });
        }
      });
      // A started /doctor answers the chat from its own turn.
      if (entry.source === 'cancel' && legs[0]?.status === 'ok' && legs[0].text === 'turn aborted') {
        try {
          writeFileAtomic(path.join(dir, 'state', CANCELLED_FILE), JSON.stringify({ at: new Date().toISOString(), by: entry.by ?? null }) + '\n');
          // An aborted turn fires no Stop, so its conversation would otherwise be recovered.
          clearAllConversations(dir);
        } catch { /* the reply still says what happened */ }
      }
      if (!entry.reply_to || (legs[0]?.command === '/doctor' && legs[0].status === 'ok')) return { decision: 'ok' };
      return reply(dir, replyText(dir, entry, legs), entry.reply_to, true, input.truncated);
    }
    case 'command-run': {
      const input = JSON.parse(payload) as { name?: string; args?: string | null; reply_to?: ReplyTarget };
      if (typeof input.name !== 'string' || !input.reply_to) return { decision: 'ok' };
      const { runChatScript } = await import('./lib/command-run');
      let undelivered = 0;
      // Sent straight to the chat; a reply that cannot be delivered is dropped, not relayed through the session.
      const outcome = await runChatScript(dir, input.name, input.args ?? null, async (text, final) => {
        const sent = await reply(dir, text, input.reply_to!, final);
        if (sent.decision === 'send_failed') undelivered++;
      });
      return { decision: 'ok', outcome, ...(undelivered ? { undelivered } : {}) };
    }
    case 'mod-review': {
      // Only the resident reviews, so a refusal in a helper does not start a second run.
      const { reviewMod } = await import('./lib/mod-pins');
      const review = reviewMod(dir, payload);
      if (review?.notice) {
        try {
          const { sendOperatorNotice } = await import('./lib/channel-send');
          const config = readSettledConfig(dir);
          await sendOperatorNotice(dir, { client: loadMessages(dir, config.language).t(review.notice, { name: review.name }), kind: 'maintenance', timeoutMs: 8000 });
        } catch { /* fail-soft: doctor still names the mod */ }
      }
      return { decision: 'ok', ...(review ? { outcome: review.outcome } : {}) };
    }
    case 'turn-end': {
      // An interrupted turn fires no Stop or StopFailure; the mod reports its end instead.
      const input = JSON.parse(payload) as { at: number; reason: string };
      // The open operator-turn marker would otherwise hold monitor-delivered routines for its TTL.
      abortStartedRoutines(dir, sessionId, input.at);
      (await import('./lib/turn-state')).turnEnded(dir, { cause: 'interrupt', session: sessionId, at: input.at, reason: input.reason });
      return { decision: 'ok' };
    }
    default:
      return { decision: 'pass' };
  }
}

if (import.meta.main) {
  const [verb, sessionId, payload] = process.argv.slice(2);
  try {
    console.log(JSON.stringify(await run(verb, sessionId, payload)));
  } catch (error) {
    process.stderr.write(`[harness-mod] ${error instanceof Error ? error.message : error}\n`);
    console.log(JSON.stringify({ decision: 'pass' }));
  }
}
