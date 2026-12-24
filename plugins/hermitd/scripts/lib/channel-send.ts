import fs from 'node:fs';
import { capDiscordParts, convertText, formatFor, splitForPlatform } from './channel-format';
import { pendingDecisions, readDeliveryBudget, recordDecisionAttempts } from './decisions';
import { pendingDecision, readTaskInventory, waitsOnAdmin } from './tasks';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
// channel-send.ts — the first script-owned (non-model) channel send.
//
// Resolves the eligible outbound channel (resolve-outbound-channel.ts's
// {id, chat_id}), reads the bot token from that channel's state_dir/.env
// (nothing else in core reads these tokens today — the MCP channel plugins
// consume them directly from the process env), and POSTs directly to the
// platform API. Plain text only (no parse_mode/markdown — unescaped markdown
// 400s on Telegram). On a confirmed 2xx, appends an outbound row to the
// episodic channel log via lib/channel-log.ts so this new send path doesn't
// open a hole in episodic memory the way model-only outbound logging would.
//
// Never throws — every path returns a SendResult so callers (a fail-open
// hook, a single-shot watchdog tick, a fire-and-forget budget alert) can
// decide what "failed to notify the operator" means for them.

import path from 'node:path';
import { resolve as resolveOutboundChannel, resolveMaintainerTarget, ownedTarget } from '../resolve-outbound-channel';
import { logMessage, isLoggingEnabled, NOTICE_SENDER } from './channel-log';
import { settleConfig, readConfigOrNull, readSettledConfig } from './config-read';
import { resolveProjectScript, projectRootOf } from './routines/gate';
import { adoptConfiguredScripts, commitPin, pinKey, pinState, readScript, storedText } from './script-pins';
import { readChannelToken, channelStateDir } from './channel-token';
import { recordChannelHealth } from './channel-health';
import { appendJsonlLine } from './append-jsonl';
import { readJson } from './cli';
import { isKey, parseKey } from './conversation-key';
import { adminRouteSees, rowAudience } from './channel-auth';
import { getEnabledChannels, isDict, pluginScriptPath } from './channel-config';
import { pluginFileArgv, pluginInstallRoot } from './plugin-install';
import { logRoutineEvent } from './routines/event';
import { cachedChat, lookupChat, isGuildChannelType } from './channel-chats';
import { loadMessages } from './messages';
import { resolveHermitNowMs } from './time';
import { readTailLines } from './cc-compat';

type Json = any;

export interface SendResult {
  ok: boolean;
  status?: number;
  error?: string;
  platform_code?: number;
  partial?: boolean;
  // Notice audience routing, or chat/parent routing for an owned send.
  // Absent on a plain sendToChannel call.
  route?: 'client' | 'maintainer_channel' | 'findings' | 'chat' | 'parent';
  // True only when route === 'findings' — the notice was written to state/watchdog-events.jsonl instead of crossing a channel.
  suppressed?: boolean;
  // Set by sendOperatorNotice on the maintainer leg: did the notice reach its
  // intended destination — a live chat, OR the intended Findings home
  // (non-technical profile / fallback:'findings' with no maintainer channel)?
  // False when Findings was a *degraded* fallback (a maintainer channel is
  // configured but unreachable): the append succeeded (ok:true) but nobody live
  // saw it. Callers gating a "notified" flag must read `delivered`, not `ok`,
  // so a degraded write still leaves the heartbeat re-announce fallback armed.
  delivered?: boolean;
  // Failed client notices remain undelivered even when saved for recovery.
  undelivered_saved?: boolean;
  persistence_error?: string;
}

/** Where and how to send. `target` overrides outbound resolution (used to reply
 * to the chat a message arrived on); `timeoutMs` bounds the HTTP attempts and any rate-limit wait.
 * `sensitive` keeps the message out of the episodic channel log (auth prompts,
 * technical detail); `recordHealth: false` skips the platform health write (used
 * for maintainer-chat sends, whose failures must not mark the client route
 * down). */
export interface SendOptions {
  replyTo?: string;
  final?: boolean;
  target?: { id: string; chat_id: string; thread?: string | null };
  timeoutMs?: number;
  sensitive?: boolean;
  recordHealth?: boolean;
  // An already-loaded config snapshot (sendOperatorNotice passes its own down to
  // each leg) so a multi-leg notice reads config.json once, not per send.
  config?: Json;
  /** Apply the command result limit before numbering parts. */
  capNotice?: string;
  /** Separate Discord limit for author-submitted reports. */
  discordCapNotice?: string;
}

const REQUEST_TIMEOUT_MS = Number(process.env.HERMIT_CHANNEL_SEND_TIMEOUT_MS) || 10_000;
const TELEGRAM_MAX_LEN = 4096;
const DISCORD_MAX_LEN = 2000;

/** Map a fetch rejection to a stable error string (timeouts read as 'request timeout'). */
function fetchError(e: any): string {
  return e?.name === 'TimeoutError' ? 'request timeout' : e?.message || String(e);
}

/** Retry metadata is seconds; JSON values must be numbers, headers numeric strings. */
function retryDelayMs(platform: 'telegram' | 'discord', resp: Response, body: Json): number | null {
  const values: unknown[] = [platform === 'telegram' ? body?.parameters?.retry_after : body?.retry_after];
  const header = resp.headers.get('Retry-After');
  if (platform === 'discord' && header?.trim()) values.push(Number(header));
  const delays = values.filter((value): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0);
  return delays.length ? Math.ceil(Math.max(...delays) * 1000) : null;
}

async function sendPlatform(
  platform: 'telegram' | 'discord', url: string, request: RequestInit, timeoutMs: number,
): Promise<SendResult> {
  try {
    const deadline = performance.now() + timeoutMs;
    const signal = AbortSignal.timeout(timeoutMs);
    for (let attempt = 0; ; attempt++) {
      const resp = await fetch(url, { ...request, signal });
      if (resp.ok) return { ok: true, status: resp.status };
      let body: Json;
      try { body = await resp.json(); } catch { signal.throwIfAborted(); }
      const error = (platform === 'telegram' ? body?.description : body?.message) || `${platform}_http_${resp.status}`;
      const failure: SendResult = { ok: false, status: resp.status, error };
      if (platform === 'discord' && typeof body?.code === 'number') failure.platform_code = body.code;
      if (resp.status !== 429 || attempt > 0) return failure;
      const delayMs = retryDelayMs(platform, resp, body);
      if (delayMs === null || delayMs >= deadline - performance.now()) return failure;
      // Never shorten the platform's wait, and never give the retry a fresh budget.
      const retryAt = performance.now() + delayMs;
      while (performance.now() < retryAt) {
        await Bun.sleep(Math.ceil(retryAt - performance.now()));
      }
      if (signal.aborted || performance.now() >= deadline) return failure;
    }
  } catch (e: any) {
    return { ok: false, error: fetchError(e) };
  }
}

async function sendTelegram(token: string, chatId: string, text: string, timeoutMs: number, thread?: string | null): Promise<SendResult> {
  const base = process.env.HERMIT_TELEGRAM_API_URL || 'https://api.telegram.org';
  return sendPlatform('telegram', `${base}/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, ...(thread != null ? { message_thread_id: thread } : {}) }),
  }, timeoutMs);
}

async function sendDiscord(token: string, chatId: string, text: string, timeoutMs: number): Promise<SendResult> {
  const base = process.env.HERMIT_DISCORD_API_URL || 'https://discord.com/api/v10';
  return sendPlatform('discord', `${base}/channels/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}` },
    body: JSON.stringify({ content: text, allowed_mentions: { parse: ['users'], replied_user: true } }),
  }, timeoutMs);
}

// Keep in step with DIRECT_SEND_CHANNELS in lib/channel-config.ts.
const SENDERS: Record<string, {
  send: (token: string, chatId: string, text: string, timeoutMs: number, thread?: string | null) => Promise<SendResult>;
  maxLen: number;
}> = {
  telegram: { send: sendTelegram, maxLen: TELEGRAM_MAX_LEN },
  discord: { send: sendDiscord, maxLen: DISCORD_MAX_LEN },
};

/**
 * Whether a script can deliver a routine notice's client leg without a model: the
 * routine's own chat (or the home chat) is on an enabled channel with a built-in
 * sender or a `send_script`. False on a no-chat agent.
 */
export function noticeHasDirectPath(hermitDir: string, routineId: string): boolean {
  try {
    const config = readSettledConfig(hermitDir);
    const owned = ownedTarget(config.routines, routineId);
    if (owned && !getEnabledChannels(config).includes(owned.id)) return false;
    const target = owned ?? resolveOutboundChannel(config.channels);
    if (!target) return false;
    const channel = config.channels?.[target.id];
    return !!SENDERS[target.id] || (isDict(channel) && !!channel.send_script);
  } catch {
    return false;
  }
}

/**
 * What a send runs (lib/script-pins.ts): the file while it is the approved text, else the
 * approved text from a private copy until a review approves the file. A script never
 * pinned is pinned as it is on first use; changes after that are reviewed.
 */
function approvedSendScript(hermitDir: string, configured: string, abs: string): { abs: string; temporary?: true } | { error: string } {
  const key = pinKey(hermitDir, configured);
  if (!key) return { error: 'outside-project' };
  // Adopt first: pinning this script alone would create the store and skip adopting the gates.
  try { adoptConfiguredScripts(hermitDir, () => readSettledConfig(hermitDir)); } catch { /* the pin check below decides */ }
  const pin = pinState(hermitDir, key);
  if (pin.state === 'pinned') return { abs };
  if (!pin.entry?.hash) {
    if (pin.state === 'blocked') return { error: 'script-blocked' };
    const text = readScript(hermitDir, key);
    if (text === null) return { error: 'missing' };
    commitPin(hermitDir, key, text, 'send');
    return { abs };
  }
  const text = storedText(hermitDir, pin.entry.hash);
  if (text === null) return { error: 'approved-text-missing' };
  const copy = path.join(hermitDir, 'state', `.send-script-${process.pid}-${Date.now()}`);
  writeFileAtomic(copy, text, 0o700, { enforceMode: true });
  return { abs: copy, temporary: true };
}

/** A `plugin:<file>` send_script, found in the channel plugin's install for this project at send time. */
function pluginSendScript(hermitDir: string, channelId: string, channel: Json, file: string): { argv: string[] } | { error: string } {
  const marketplace = channel.marketplace;
  if (typeof marketplace !== 'string' || !marketplace) return { error: 'plugin-not-installed' };
  const installed = pluginInstallRoot(hermitDir, `${channel.plugin ?? channelId}@${marketplace}`);
  return installed ? pluginFileArgv(installed, file) : { error: 'plugin-not-installed' };
}

async function sendScript(
  hermitDir: string, channelId: string, channel: Json,
  target: { chat_id: string; thread?: string | null }, text: string, deadline: number, opts: SendOptions,
): Promise<SendResult> {
  try {
    const root = projectRootOf(hermitDir);
    let argv: string[];
    let temporary: string | undefined;
    const pluginFile = pluginScriptPath(channel.send_script);
    if (pluginFile !== null) {
      const run = pluginSendScript(hermitDir, channelId, channel, pluginFile);
      if ('error' in run) return { ok: false, error: run.error };
      argv = run.argv;
    } else {
      const script = resolveProjectScript(channel.send_script, root);
      if (script.kind === 'invalid') return { ok: false, error: script.detail };
      const run = approvedSendScript(hermitDir, String(channel.send_script), script.abs);
      if ('error' in run) return { ok: false, error: run.error };
      argv = [run.abs];
      if (run.temporary) temporary = run.abs;
    }
    const env: Record<string, string> = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HERMIT_DIR: path.resolve(hermitDir),
      HERMIT_CHAT_ID: target.chat_id,
      CHANNEL_STATE_DIR: path.resolve(channelStateDir(hermitDir, channelId, channel)),
    };
    if (target.thread != null) env.HERMIT_THREAD_ID = target.thread;
    if (opts.replyTo !== undefined) {
      env.HERMIT_REPLY_TO = opts.replyTo;
      if (opts.final) env.HERMIT_FINAL = '1';
    }
    const child = Bun.spawn(argv, {
      cwd: root, env, stdin: new Blob([text]), stdout: 'ignore', stderr: 'ignore',
      timeout: Math.max(1, Math.ceil(deadline - performance.now())), killSignal: 'SIGKILL',
      detached: true,
    });
    let code: number;
    try { code = await child.exited; }
    finally {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { /* best effort: the group is already gone */ }
      if (temporary) { try { fs.rmSync(temporary); } catch { /* next send reuses the name */ } }
    }
    return code === 0 ? { ok: true } : { ok: false, error: `exit:${code}` };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * POST `text` to a channel and log the send (direction:'out') on success. By
 * default resolves the eligible outbound channel (for unsolicited pushes);
 * pass `opts.target` to reply to a specific channel/chat (e.g. the one an
 * inbound message arrived on). Never throws.
 */
export async function sendToChannel(hermitDir: string, text: string, opts: SendOptions = {}): Promise<SendResult> {
  try {
    // A caller-supplied config may be raw, so settle it; an unreadable file keeps its own error code.
    const config = opts.config ? settleConfig(opts.config) : readConfigOrNull(hermitDir);
    if (!config) return { ok: false, error: 'config_read_failed' };

    const target: SendOptions['target'] = opts.target ?? resolveOutboundChannel(config.channels) ?? undefined;
    if (!target) return { ok: false, error: 'no_reachable_channel' };
    const { id: channelId, chat_id: chatId } = target;

    text = convertText(text, formatFor(config, channelId));
    const sender = SENDERS[channelId];
    const channel = config.channels?.[channelId];
    const deadline = performance.now() + (opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let result: SendResult;
    if (!sender) {
      if (!isDict(channel)) {
        result = { ok: false, error: 'unsupported_platform' };
      } else if (!channel.send_script) {
        result = { ok: false, error: 'no_send_path' };
      } else {
        if (opts.capNotice !== undefined && text.length > 16000) {
          const points = [...text];
          if (points.length > 16000) text = `${points.slice(0, 16000).join('')}\n${opts.capNotice}`;
        }
        result = await sendScript(hermitDir, channelId, channel, target, text, deadline, opts);
      }
    } else {
      const token = readChannelToken(hermitDir, channelId, channel || {});
      if (!token) return { ok: false, error: 'missing_token' };
      // Ordered parts share one timeout budget; stop at the first failed part.
      result = { ok: false };
      let accepted = false;
      const parts = splitForPlatform(text, sender.maxLen, opts.capNotice);
      const deliveryParts = channelId === 'discord' && opts.discordCapNotice !== undefined ? capDiscordParts(parts, opts.discordCapNotice) : parts;
      if (opts.capNotice !== undefined) text = deliveryParts.join('\n');
      for (const part of deliveryParts) {
        result = await sender.send(token, chatId, part, Math.max(1, Math.ceil(deadline - performance.now())), target.thread);
        if (!result.ok) {
          if (accepted) result.partial = true;
          break;
        }
        accepted = true;
      }
    }
    // Record reachability for ask-gate's redirect-target check (advisory, never
    // throws). Skipped for maintainer-chat sends: a failure there must not flip
    // the platform-keyed health that ask-gate/permission-denied read for the
    // client route.
    if (opts.recordHealth !== false && result.error !== 'no_send_path' && result.error !== 'unsupported_platform') {
      recordChannelHealth(hermitDir, channelId, result.ok);
    }
    if (!result.ok) return result;

    // Sensitive sends (auth prompts, technical maintainer detail) never enter the
    // episodic channel log — that corpus is searchable via recall and distilled
    // into weekly knowledge artifacts.
    if (!opts.sensitive && isLoggingEnabled(config, channelId)) {
      const logResult = logMessage(hermitDir, {
        source: channelId,
        chat_id: chatId,
        direction: 'out',
        sender: NOTICE_SENDER,
        thread: target.thread ?? null,
        text,
      });
      if (!logResult.ok) {
        process.stderr.write(`[channel-log] outbound capture failed: ${logResult.error}\n`);
      }
    }

    return { ok: true, status: result.status };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

type OwnedSendResult = SendResult & { route: 'chat' | 'parent' };

/** Only a confirmed rejection of a public thread can move content to its parent. */
async function fallbackToParent(
  hermitDir: string, target: { id: string; chat_id: string }, text: string,
  result: SendResult, opts: SendOptions,
): Promise<OwnedSendResult> {
  const unchanged: OwnedSendResult = { ...result, route: 'chat' };
  if (result.ok || target.id !== 'discord' || result.partial
    || ![10003, 50083, 160005].includes(result.platform_code ?? 0)
    || !getEnabledChannels(opts.config).includes(target.id)) return unchanged;
  const chat = cachedChat(hermitDir, target.chat_id);
  if (!chat || (chat.type !== 10 && chat.type !== 11) || !chat.parent_id) return unchanged;
  const parent = await lookupChat(hermitDir, opts.config, chat.parent_id);
  if (!isGuildChannelType(parent)) return unchanged;
  const note = loadMessages(hermitDir, opts.config?.language).t('owned_chat_thread_unreachable');
  const sent = await sendToChannel(hermitDir, `${note}\n${text}`, {
    ...opts, target: { id: target.id, chat_id: chat.parent_id }, recordHealth: false,
  });
  return { ...sent, route: 'parent' };
}

/** Deliver unattended output to its owning chat, preserving a safe public parent fallback. */
export async function sendToOwnedChat(
  hermitDir: string, chatKey: string, text: string, opts: Omit<SendOptions, 'target'> = {},
): Promise<OwnedSendResult> {
  if (!isKey(chatKey)) return { ok: false, error: 'invalid_chat', route: 'chat' };
  const { source, chat, thread } = parseKey(chatKey);
  // A Discord thread is its own chat id; a `~thread` there would post to the parent.
  if (source === 'discord' && thread !== undefined) return { ok: false, error: 'invalid_chat', route: 'chat' };
  const target = { id: source, chat_id: chat, thread };
  const config = opts.config ?? readSettledConfig(hermitDir);
  if (!getEnabledChannels(config).includes(target.id)) return { ok: false, error: 'channel_disabled', route: 'chat' };
  if (target.id === 'discord') await lookupChat(hermitDir, config, target.chat_id);
  const options = { ...opts, config, recordHealth: false };
  const result = await sendToChannel(hermitDir, text, { ...options, target });
  return fallbackToParent(hermitDir, target, text, result, options);
}

/**
 * A two-audience operator notice. `client` is plain, localized copy for the
 * primary chat; `maintainer` carries technical/spend/ops detail whose `fallback`
 * decides where it goes when no `maintainer_channel_id` is configured
 * (`'client'` = the primary chat for technical profiles, `'primary'` = the
 * primary chat for every profile, `'findings'` = suppressed to state/watchdog-events.jsonl).
 * A configured but unreachable maintainer destination always fails closed to
 * Findings. `sensitive` keeps the maintainer text out of the episodic channel log.
 */
export interface OperatorNotice {
  discordCapNotice?: string;
  client?: string;
  maintainer?: { text: string; fallback: 'client' | 'primary' | 'findings'; sensitive?: boolean };
  timeoutMs?: number;
  /** The routine whose fire sends this notice; its `chat`, when set, takes the client leg. */
  routine?: string;
  decision?: { task: string; generation: number };
  /** The watch whose events send this notice; its registry `chat` takes the client leg. */
  watch?: string;
  /** The task this notice is about; its `conversation`, when set, takes the client leg. */
  task?: string;
  /** The caller is a model session that can send the client text through the channel's reply tool. */
  relay?: boolean;
}

function sameChat(a: { id: string; chat_id: Json } | null, b: { id: string; chat_id: Json } | null): boolean {
  return !!a && !!b && a.id === b.id && String(a.chat_id) === String(b.chat_id);
}

export interface OperatorNoticeResult {
  client?: SendResult;
  maintainer?: SendResult;
  // Set on a relay notice when the client leg's channel has no send path: the
  // calling model delivers the client text itself through this chat's reply tool.
  relay?: { channel: string; chat_id: string };
}

/**
 * No chat took a leg that missed: each missed leg found no reachable chat, its chat's
 * channel is disabled, or its maintainer detail fell back to Findings. The caller then
 * answers in its conversation, so a decision's send counts as delivered. A relayed
 * client leg is the caller's to send and is not a miss.
 */
export function noReachableChannel(out: OperatorNoticeResult): boolean {
  const legs = [out.relay ? undefined : out.client, out.maintainer].filter((r): r is SendResult => !!r);
  const missed = legs.filter(r => !r.ok || r.delivered === false);
  return missed.length > 0 && missed.every(r => r.ok
    ? r.route === 'findings'
    : r.error === 'no_reachable_channel' || r.error === 'channel_disabled');
}

const findingsPath = (hermitDir: string) => path.join(hermitDir, 'state', 'watchdog-events.jsonl');

/** Append one notice row to Findings. Returns null on success, else the error. */
export function appendMaintainerFindings(
  hermitDir: string, text: string, action = 'maintainer-notice', extra: Json = {},
): string | null {
  try {
    return appendJsonlLine(findingsPath(hermitDir), JSON.stringify({
      ts: new Date().toISOString(),
      action,
      reason: text,
      ...extra,
    }));
  } catch (error: any) {
    return error?.message || String(error);
  }
}

const UNREACHABLE_ACTION = 'owned-chat-unreachable';
const UNREACHABLE_WINDOW_MS = 24 * 60 * 60 * 1000;
const UNREACHABLE_TAIL_BYTES = 64 * 1024;

/** Whether Findings already holds an unreachable-chat row for this owner and chat in the last day. Reads a bounded tail. */
function reportedUnreachable(hermitDir: string, owner: string, chat: string): boolean {
  try {
    const since = resolveHermitNowMs() - UNREACHABLE_WINDOW_MS;
    return readTailLines(findingsPath(hermitDir), UNREACHABLE_TAIL_BYTES).lines.some(line => {
      if (!line.includes(UNREACHABLE_ACTION)) return false;
      try {
        const row = JSON.parse(line);
        return row.action === UNREACHABLE_ACTION && row.owner === owner && row.chat === chat && Date.parse(row.ts) >= since;
      } catch { return false; }
    });
  } catch {
    return false;
  }
}

/**
 * A routine's, watch's or task's own chat could not take its notice. Once a day per
 * owner and chat, a plain client part goes to the home chat (unless that is the
 * failing chat) and the technical detail to the maintainer leg. The nested notice
 * names no owner, so a failure here cannot recurse.
 */
async function noticeOwnedChatUnreachable(
  hermitDir: string, config: Json, owned: { id: string; chat_id: string }, home: { id: string; chat_id: string } | null,
  notice: OperatorNotice, error: string,
): Promise<void> {
  const owner = notice.routine ?? notice.watch ?? `task ${notice.task ?? notice.decision?.task}`;
  const chat = `${owned.id}:${owned.chat_id}`;
  if (reportedUnreachable(hermitDir, owner, chat)) return;
  const detail = `${owner} could not post to its chat ${chat}: ${error}`;
  // A failed append still sends the notice; a later failure may repeat it. The row
  // carries `now` from the same clock the check above reads.
  appendMaintainerFindings(hermitDir, detail, UNREACHABLE_ACTION, { owner, chat, ts: new Date(resolveHermitNowMs()).toISOString() });
  const m = loadMessages(hermitDir, config?.language);
  // Task ids never reach a chat.
  const client = notice.routine || notice.watch ? m.t('owned_chat_unreachable', { owner }) : m.t('owned_chat_unreachable_task');
  // With no maintainer chat the detail's Findings row above is its only home.
  const maintainer = resolveMaintainerTarget(config?.channels) ? { text: detail, fallback: 'findings' as const } : undefined;
  if (sameChat(home, owned) && !maintainer) return;
  await sendOperatorNotice(hermitDir, {
    ...(sameChat(home, owned) ? {} : { client }),
    ...(maintainer ? { maintainer } : {}),
    timeoutMs: notice.timeoutMs,
  });
}

/**
 * Deliver a two-audience notice, owning all audience policy so callers never
 * inspect routing: one config snapshot, client + maintainer target resolution,
 * physical-target merge (same chat ⇒ both texts together), missing/failed
 * maintainer fallback, sensitive-log handling, and Findings append. Never throws.
 */
async function deliverOperatorNotice(hermitDir: string, notice: OperatorNotice, taskChat?: string | null): Promise<OperatorNoticeResult> {
  const out: OperatorNoticeResult = {};
  const config: Json = readSettledConfig(hermitDir);
  const channels = config.channels;
  const clientTarget = resolveOutboundChannel(channels);
  const maintainerTarget = resolveMaintainerTarget(channels);
  const nonTechnical = config.operator_profile === 'non-technical';
  // A task's, routine's or watch's own chat takes the client leg; the maintainer leg
  // keeps the home routing, so technical detail never reaches a team chat.
  const owned = taskChat
    ? { id: taskChat.split(':')[0], chat_id: taskChat.slice(taskChat.indexOf(':') + 1) }
    : notice.routine
    ? ownedTarget(config.routines, notice.routine)
    : notice.watch
      // A config watch's chat is read live from config.json, like a routine's;
      // an ad-hoc watch's lives on its registry entry.
      ? ownedTarget(
        Array.isArray(config.monitors) && config.monitors.some((m: Json) => m?.id === notice.watch)
          ? config.monitors
          : readJson(path.join(hermitDir, 'state/monitors.runtime.json'))?.monitors,
        notice.watch)
      : null;
  const target = owned ?? clientTarget;
  let mergedResult: SendResult | undefined;

  if (notice.maintainer) {
    const m = notice.maintainer;
    // `degraded` = Findings was a fallback because a configured maintainer
    // channel was unreachable (nobody live saw it), vs. Findings being the
    // intended home (non-technical / fallback:'findings'). Only the intended
    // case counts as delivered.
    const toFindings = (degraded: boolean): SendResult => {
      const err = appendMaintainerFindings(hermitDir, m.sensitive && degraded
        ? 'Sensitive maintainer notice could not reach its destination; content omitted.' : m.text);
      return err
        ? { ok: false, error: `findings_append_failed: ${err}`, route: 'findings', suppressed: true, delivered: false }
        : { ok: true, route: 'findings', suppressed: true, delivered: !degraded };
    };
    // Send the maintainer text, carrying the client text with it when both share a chat.
    const sendMaintainer = async (legTarget: { id: string; chat_id: string } | null, opts: SendOptions): Promise<SendResult> => {
      const merged = !!notice.client && sameChat(legTarget, target);
      if (merged && owned?.id === 'discord') await lookupChat(hermitDir, config, owned.chat_id);
      const r = await sendToChannel(hermitDir, merged ? `${notice.client}\n\n${m.text}` : m.text, {
        ...opts, target: legTarget ?? undefined, timeoutMs: notice.timeoutMs, config,
      });
      if (merged) mergedResult = r;
      return r;
    };
    // With no client text, a chat without a send path is the caller's to relay to, as for any client leg.
    const relayTo = (chat: typeof target, r: SendResult) => chat && notice.relay && !notice.client && r.error === 'no_send_path'
      ? { client: { ok: false, error: r.error }, relay: { channel: chat.id, chat_id: String(chat.chat_id) } } : null;
    if (maintainerTarget) {
      const r = await sendMaintainer(maintainerTarget, { sensitive: m.sensitive, recordHealth: false });
      // A relayed reply enters the channel log, so sensitive text is not relayed to a chat other chats may search.
      const searchable = channels[maintainerTarget.id].isolate_chats === false
        || rowAudience(config, maintainerTarget.id, maintainerTarget.chat_id) === 'shared';
      const relayed = m.sensitive && searchable ? null : relayTo(maintainerTarget, r);
      if (relayed) return relayed;
      // Configured but unreachable → Findings. Configured routing intent wins
      // over the fallback: a bad chat id must never spill technical/spend
      // detail into the client chat.
      out.maintainer = r.ok ? { ...r, route: 'maintainer_channel', delivered: true } : toFindings(true);
    } else if (m.fallback === 'findings' || (m.fallback === 'client' && nonTechnical)) {
      out.maintainer = toFindings(false);
    } else {
      // fallback 'client' on a technical profile, or explicit 'primary' on any
      // profile, with no maintainer channel: send to the primary chat.
      // A merged client text stays in the channel log.
      const merged = !!notice.client && sameChat(clientTarget, target);
      const r = await sendMaintainer(clientTarget, { sensitive: m.sensitive && !merged });
      const relayed = relayTo(clientTarget, r);
      if (relayed) return relayed;
      out.maintainer = { ...r, route: 'client', delivered: r.ok };
    }
  }

  if (notice.client) {
    const options = { timeoutMs: notice.timeoutMs, config, recordHealth: false, discordCapNotice: notice.discordCapNotice };
    if (mergedResult) {
      // A failed merged send may retry only the client text in a safe parent.
      out.client = owned
        ? await fallbackToParent(hermitDir, owned, notice.client, mergedResult, options)
        : { ...mergedResult };
    } else if (owned) {
      out.client = await sendToOwnedChat(hermitDir, `${owned.id}:${owned.chat_id}`, notice.client, options);
    } else {
      out.client = await sendToChannel(hermitDir, notice.client, {
        target: target ?? undefined, timeoutMs: notice.timeoutMs, config, discordCapNotice: notice.discordCapNotice,
      });
    }
    // A relayed client leg is the caller's to deliver, so it records no failure.
    if (notice.relay && target && out.client.error === 'no_send_path') {
      out.relay = { channel: target.id, chat_id: String(target.chat_id) };
    }
    // A parent success still records that the routine's original chat failed.
    if (!out.relay && owned && notice.routine && (!out.client.ok || out.client.route === 'parent')) {
      const failure = `${owned.id}:${owned.chat_id}: ${out.client.error ?? 'original thread unreachable'}`;
      logRoutineEvent(notice.routine, 'chat-undelivered', hermitDir, 'channel-send', failure);
    }
    if (!out.relay && !out.client.ok) {
      const error = appendMaintainerFindings(hermitDir, notice.client, 'undelivered-client-notice');
      out.client.undelivered_saved = error === null;
      if (error !== null) out.client.persistence_error = error;
      // No safe parent delivered it. Tell the operator the owning chat failed.
      if (owned) await noticeOwnedChatUnreachable(hermitDir, config, owned, clientTarget, notice, out.client.error ?? 'send failed');
    }
  }

  return out;
}

// The send owns confirmation and counting; composing or reading a decision never
// spends its budget. Hold the budget lock through delivery to bound concurrent sends.
export async function sendOperatorNotice(hermitDir: string, notice: OperatorNotice): Promise<OperatorNoticeResult> {
  if (notice.task) return sendTaskNotice(hermitDir, notice.task, notice);
  if (!notice.decision) return deliverOperatorNotice(hermitDir, notice);
  const lock = path.join(hermitDir, 'state', 'decision-deliveries.lock');
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); } catch { return { client: { ok: false, error: 'decision_budget_unavailable' } }; }
  if (!acquireLockWithWait(lock, 2000)) return { client: { ok: false, error: 'decision_budget_busy' } };
  try {
    const inventory = pendingDecisions(hermitDir);
    if (!inventory.ok) return { client: { ok: false, error: 'decision_inventory_unavailable' } };
    const pending = inventory.records.find(row => row.task.id === notice.decision!.task && row.decision.generation === notice.decision!.generation);
    if (!pending) return { client: { ok: false, error: 'stale_decision' } };
    if (pending.delivered >= 2) return { client: { ok: false, error: 'decision_budget_spent' } };
    // Stamp the attempt before sending, so a failed or refused attempt still waits
    // a day before the heartbeat wakes for this generation again.
    const budgetPath = path.join(hermitDir, 'state', 'decision-deliveries.json');
    const key = `${pending.task.id}:${pending.decision.generation}`;
    const budget = readDeliveryBudget(hermitDir);
    budget[key] = { delivered: pending.delivered, attempted_at: new Date(resolveHermitNowMs()).toISOString() };
    writeFileAtomic(budgetPath, JSON.stringify(budget) + '\n');
    const admin = pending.decision.authority === 'admin';
    // An admin or approver ask goes to an admin chat. Any other goes to a chat the client reads, so it carries only the client text.
    const text = admin || pending.decision.authority === 'approver' ? (notice.maintainer?.text ?? notice.client) : notice.client;
    if (!text || (!admin && !pending.task.conversation)) return { client: { ok: false, error: 'decision_destination_missing' } };
    const kept = keptInItsChat(hermitDir, pending.task);
    // A chat-decided ask may go to the caller's reply tool; that hand-off spends a delivery.
    const result = kept ? await deliverOperatorNotice(hermitDir, { client: text, timeoutMs: notice.timeoutMs }, pending.task.conversation) : await deliverOperatorNotice(hermitDir, { ...notice, routine: undefined, watch: undefined, relay: !admin && notice.relay === true,
      client: admin ? undefined : text,
      maintainer: admin ? { text, fallback: 'primary' } : undefined,
    }, admin ? null : pending.task.conversation);
    const landed = admin && !kept ? result.maintainer?.delivered && result.maintainer.route !== 'findings' : result.client?.ok || !!result.relay;
    if (landed || noReachableChannel(result)) {
      budget[key] = { ...budget[key], delivered: pending.delivered + 1 };
      writeFileAtomic(budgetPath, JSON.stringify(budget) + '\n');
    }
    return result;
  } catch { return { client: { ok: false, error: 'decision_delivery_failed' } }; }
  finally { releaseLock(lock); }
}

/** A question the settings gate had the agent ask stays in its own chat when the admin route is a home chat that may not see that chat's work. */
const keptInItsChat = (hermitDir: string, task: { conversation: string | null; dedupe_key: string | null }): boolean =>
  !!task.conversation && !!task.dedupe_key?.startsWith('settings:') && !adminRouteSees(readSettledConfig(hermitDir), task.conversation, hermitDir);

// A task's notice goes to whoever the task waits on. A notice with one text for a task the
// admin or maintainer unblocks goes on the admin route, so a question is never put to a chat
// that cannot answer it. Any other notice sends its client part to the chat the task lives in
// (the home chat when it has none) and its maintainer part on the admin route. A send that
// reached a pending decision's decider, or that would have and reached no chat, is one of its
// two deliveries, so the heartbeat
// does not repeat the ask.
async function sendTaskNotice(hermitDir: string, id: string, notice: OperatorNotice): Promise<OperatorNoticeResult> {
  const inventory = readTaskInventory(hermitDir);
  if (!inventory.ok) {
    // The task's chat is unknown: the maintainer leg keeps its home route and the client text is saved, not sent.
    // No relay beside a client text: the caller would send that text to the maintainer and lose the detail.
    const out: OperatorNoticeResult = notice.maintainer
      ? await deliverOperatorNotice(hermitDir, { ...notice, client: undefined, relay: notice.relay && !notice.client }) : {};
    if (notice.client) {
      const error = appendMaintainerFindings(hermitDir, notice.client, 'undelivered-client-notice');
      out.client = { ok: false, error: 'task_inventory_unavailable', undelivered_saved: error === null, ...(error !== null && { persistence_error: error }) };
    }
    return out;
  }
  const task = inventory.records.find(record => record.id === id);
  if (!task) return { client: { ok: false, error: 'unknown_task' } };
  const decision = pendingDecision(task);
  const adminDecides = decision ? decision.authority === 'admin' : waitsOnAdmin(task);
  const kept = keptInItsChat(hermitDir, task);
  if (kept && notice.maintainer) notice = { ...notice, maintainer: { ...notice.maintainer, fallback: 'findings' } };
  const toAdmin = adminDecides && !!task.conversation && !!notice.client && !notice.maintainer && !kept;
  const result = toAdmin
    ? await deliverOperatorNotice(hermitDir, { ...notice, client: undefined, maintainer: { text: notice.client!, fallback: 'primary' } })
    : await deliverOperatorNotice(hermitDir, notice, task.conversation);
  // Only a notice that put the question to its decider can count.
  const asks = toAdmin || (!!notice.client && (kept || (decision?.authority === 'admin') === !task.conversation));
  // Told in the task's chat and, with `fallback: 'primary'`, asked on the admin route: the admin leg is the one that counts.
  const landed = toAdmin || (adminDecides && !!notice.client && notice.maintainer?.fallback === 'primary')
    ? result.maintainer?.delivered && result.maintainer.route !== 'findings'
    : result.client?.ok && !result.relay && asks;
  // A send that reached no chat counts only when no relay is pending and the question went nowhere.
  const unreached = asks && !result.relay && !result.client?.ok && noReachableChannel(result);
  // Best effort: an uncounted ask only costs one repeat from the heartbeat.
  if ((landed || unreached) && decision) recordDecisionAttempts(hermitDir, [`${task.id}:${decision.generation}`], resolveHermitNowMs(), true);
  return result;
}
