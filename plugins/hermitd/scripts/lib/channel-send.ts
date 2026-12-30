import fs from 'node:fs';
import { capDiscordParts, convertText, formatFor, splitForPlatform } from './channel-format';
import { afterAttempt, askedIn, chosenChats, claimOriginLine, partOf, pendingDecisions, readDeliveryBudget, requestChat, type PendingDecision } from './decisions';
import { askerDecides, pendingDecision, readTaskInventory, waitsOnAdmin } from './tasks';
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
import { ownedTarget } from './home-chat';
import { accessPolicy, destinationsFor, homeRoute, type AccessPolicy } from './access';
import { logMessage, isLoggingEnabled, NOTICE_SENDER } from './channel-log';
import { settleConfig, readConfigOrNull, readSettledConfig } from './config-read';
import { resolveProjectScript, projectRootOf } from './routines/gate';
import { adoptConfiguredScripts, commitPin, pinKey, pinState, readScript, storedText } from './script-pins';
import { readChannelToken, channelStateDir } from './channel-token';
import { channelLikelyDown, recordChannelHealth } from './channel-health';
import { appendJsonlLine } from './append-jsonl';
import { readJson } from './cli';
import { conversationKey, isKey, parseKey } from './conversation-key';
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
  // Which kind of place took a notice: `client` is the home chat, `maintainer_channel` any other chat a
  // route names, `findings` the host. `chat` and `parent` are an owned send. Absent on a plain sendToChannel call.
  route?: 'client' | 'maintainer_channel' | 'findings' | 'chat' | 'parent';
  // True only when route === 'findings' — the notice was written to state/watchdog-events.jsonl instead of crossing a channel.
  suppressed?: boolean;
  // Set by sendOperatorNotice: did the text reach every place its kind goes to, chats or
  // the host? False when a chat could not take it and Findings only kept it (ok:true):
  // nobody live saw it. Callers gating a "notified" flag must read `delivered`, not `ok`,
  // so a degraded write still leaves the heartbeat re-announce fallback armed.
  delivered?: boolean;
  // One row per chat when a kind goes to more than one. A caller never repeats the ones that landed.
  receipts?: { route: string; ok: boolean; error?: string; partial?: true }[];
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
  /** An answer to a message whose turn is over. A relay then keeps the text until it can be shown, so never with a secret. */
  late?: boolean;
  target?: { id: string; chat_id: string; thread?: string | null };
  timeoutMs?: number;
  sensitive?: boolean;
  /** What the channel log keeps when the text sent also carries a sensitive part. */
  logText?: string;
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
    const sources = owned ? [owned.id] : destinationsFor(config, accessPolicy(config), 'briefing').chats.map(chat => parseKey(chat.key).source);
    return sources.length > 0 && sources.every(id => !!SENDERS[id] || (isDict(config.channels?.[id]) && !!config.channels[id].send_script));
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
    // Always set: a wrapper's own Bun would else take it from the project's `.env`, and a relay stores a late text.
    env.HERMIT_LATE = opts.late ? '1' : '0';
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

/** Can a script send to this channel, or only the agent through its reply tool? */
export const sendsDirectly = (config: any, channel: string): boolean => channel in SENDERS || !!config?.channels?.[channel]?.send_script;

/** A conversation key as a send target. */
export function targetOf(key: string): { id: string; chat_id: string; thread?: string } {
  const { source, chat, thread } = parseKey(key);
  return { id: source, chat_id: chat, thread };
}

/**
 * POST `text` to a channel and log the send (direction:'out') on success. By
 * default it goes to the home chat (for unsolicited pushes);
 * pass `opts.target` to reply to a specific channel/chat (e.g. the one an
 * inbound message arrived on). Never throws.
 */
export async function sendToChannel(hermitDir: string, text: string, opts: SendOptions = {}): Promise<SendResult> {
  try {
    // A caller-supplied config may be raw, so settle it; an unreadable file keeps its own error code.
    const config = opts.config ? settleConfig(opts.config) : readConfigOrNull(hermitDir);
    if (!config) return { ok: false, error: 'config_read_failed' };

    const home = opts.target ? null : homeRoute(config);
    const target: SendOptions['target'] = opts.target ?? (home ? targetOf(home.to) : undefined);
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
    if ((!opts.sensitive || opts.logText !== undefined) && isLoggingEnabled(config, channelId)) {
      const logResult = logMessage(hermitDir, {
        source: channelId,
        chat_id: chatId,
        direction: 'out',
        sender: NOTICE_SENDER,
        thread: target.thread ?? null,
        text: opts.logText ?? text,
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
 * A notice in two parts. `client` is plain, localized copy; `maintainer` carries technical, spend or ops detail.
 * Each part has a kind, and `send` says which routes that kind uses. The plain part goes to the chat that owns the
 * work, else as a briefing. The detail is `technical` unless `kind` names another. A chat that cannot take a part
 * never passes it to another: Findings keeps it. `sensitive` keeps the detail out of the episodic channel log,
 * and out of Findings after a failed send unless it is `'log'`: detail the host may read but other chats may not find.
 */
export interface OperatorNotice {
  discordCapNotice?: string;
  client?: string;
  /** `fallback` is the older way to name the kind: `primary` is an operator question; `findings` is technical detail the home chat never gets. */
  maintainer?: { text: string; fallback?: 'client' | 'primary' | 'findings'; sensitive?: boolean | 'log' };
  /** `briefing` and `maintenance` place the plain part; any other kind, the lab's own included, places the detail, or a text sent alone. */
  kind?: string;
  timeoutMs?: number;
  /** The routine whose fire sends this notice; its `chat`, when set, takes the client leg. */
  routine?: string;
  decision?: { task: string; generation: number };
  /** The watch whose events send this notice; its registry `chat` takes the client leg. */
  watch?: string;
  /** The task this notice is about; its `conversation`, when set, takes the client leg. */
  task?: string;
  /** The whole notice stays out of the searchable log, as `maintainer.sensitive` does for that part. */
  sensitive?: boolean;
  /** The caller is a model session that can send the client text through the channel's reply tool. */
  relay?: boolean;
}

const PLAIN_KINDS = new Set(['briefing', 'maintenance']);

export interface OperatorNoticeResult {
  client?: SendResult;
  maintainer?: SendResult;
  // Set on a relay notice when a chat's channel has no send path: the calling model
  // delivers the client text (the detail, when it came alone) through this chat's reply
  // tool, and through each of `also`.
  relay?: { channel: string; chat_id: string; also?: { channel: string; chat_id: string }[] };
  // The one line for the chat a question came up in, when only the caller's reply tool reaches it.
  origin?: { chat: string; text: string };
}

/**
 * No chat took a leg that missed: each missed leg found no reachable chat, its chat's
 * channel is disabled, or its maintainer detail fell back to Findings. The caller then
 * answers in its conversation, so a decision's send counts as delivered. A relayed
 * client leg is the caller's to send and is not a miss.
 */
export function noReachableChannel(out: OperatorNoticeResult): boolean {
  const legs = [out.relay && out.client?.error === 'no_send_path' ? undefined : out.client, out.maintainer].filter((r): r is SendResult => !!r);
  const missed = legs.filter(r => (!r.ok || r.delivered === false) && !r.partial);
  if (legs.some(r => r.partial)) return false;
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
  hermitDir: string, config: Json, policy: AccessPolicy, chat: string, notice: OperatorNotice, error: string,
): Promise<void> {
  const owner = notice.routine ?? notice.watch ?? `task ${notice.task ?? notice.decision?.task}`;
  if (reportedUnreachable(hermitDir, owner, chat)) return;
  const detail = `${owner} could not post to its chat ${chat}: ${error}`;
  // A failed append still sends the notice; a later failure may repeat it. The row
  // carries `now` from the same clock the check above reads.
  appendMaintainerFindings(hermitDir, detail, UNREACHABLE_ACTION, { owner, chat, ts: new Date(resolveHermitNowMs()).toISOString() });
  const m = loadMessages(hermitDir, config?.language);
  // Task ids never reach a chat.
  const client = notice.routine || notice.watch ? m.t('owned_chat_unreachable', { owner }) : m.t('owned_chat_unreachable_task');
  const others = destinationsFor(config, policy, 'briefing').chats.some(to => to.key !== chat);
  // With no chat for the detail, its Findings row above is its only home.
  const technical = destinationsFor(config, policy, 'technical').chats.some(to => to.route !== 'home');
  if (!others && !technical) return;
  await sendOperatorNotice(hermitDir, {
    ...(others ? { client } : {}),
    ...(technical ? { maintainer: { text: detail, fallback: 'findings' as const } } : {}),
    timeoutMs: notice.timeoutMs,
  });
}

/** Whether other chats may search what the agent says in this one: its log is on, and it is shared or its channel is not isolated. */
function searchable(config: Json, key: string): boolean {
  const { source, chat } = parseKey(key);
  return isLoggingEnabled(config, source) && (config.channels[source].isolate_chats === false || [config.channels[source].shared_chats ?? []].flat().map(String).includes(chat));
}

/** Whether every chat a kind goes to has a channel whose recent sends failed: worth a record, not another attempt. */
export function kindLikelyDown(hermitDir: string, config: Json, kind: string): boolean {
  const { chats } = destinationsFor(config, accessPolicy(config), kind);
  return chats.length > 0 && chats.every(chat => channelLikelyDown(hermitDir, parseKey(chat.key).source));
}

type Part = 'client' | 'maintainer';
type Stop = { key: string; route: string; owned: boolean; parts: Part[] };

/**
 * Deliver a notice, owning all destination policy so callers never inspect routing: one config snapshot, each part's
 * chats, one message where both parts share a chat, and Findings for what the host keeps or a chat could not take.
 * `landed` collects the chats a part reached. Never throws.
 */
async function deliverOperatorNotice(hermitDir: string, notice: OperatorNotice, taskChat?: string | null, landed: string[] = []): Promise<OperatorNoticeResult> {
  const config: Json = readSettledConfig(hermitDir);
  const policy = accessPolicy(config);
  const { kind } = notice;
  // A text sent alone under any other kind is that kind's own.
  if (kind !== undefined && !PLAIN_KINDS.has(kind) && notice.client !== undefined && !notice.maintainer) {
    notice = { ...notice, client: undefined, maintainer: { text: notice.client } };
  }
  const detail = notice.maintainer;
  const owner = taskChat ? targetOf(taskChat)
    : notice.routine ? ownedTarget(config.routines, notice.routine)
    : notice.watch
      // A config watch's chat is read live from config.json, like a routine's;
      // an ad-hoc watch's lives on its registry entry.
      ? ownedTarget(
        Array.isArray(config.monitors) && config.monitors.some((m: Json) => m?.id === notice.watch)
          ? config.monitors
          : readJson(path.join(hermitDir, 'state/monitors.runtime.json'))?.monitors,
        notice.watch)
      : null;
  const owned = taskChat || (owner && conversationKey(owner.id, owner.chat_id)) || null;

  const stops: Stop[] = [];
  const host: Record<Part, boolean> = { client: false, maintainer: false };
  const unreachable: Record<Part, string[]> = { client: [], maintainer: [] };
  const place = (part: Part, of: string, skipHome = false) => {
    const to = destinationsFor(config, policy, of);
    const chats = to.chats.filter(chat => !(skipHome && chat.route === 'home'));
    host[part] = to.host || chats.length < to.chats.length;
    unreachable[part] = to.closed;
    for (const chat of chats) {
      const stop = stops.find(row => row.key === chat.key);
      if (stop) stop.parts.unshift(part);
      else stops.push({ ...chat, owned: false, parts: [part] });
    }
  };
  if (detail) place('maintainer', kind !== undefined && !PLAIN_KINDS.has(kind) ? kind : detail.fallback === 'primary' ? 'operator_question' : 'technical', detail.fallback === 'findings');
  if (notice.client !== undefined) {
    if (owned) {
      const stop = stops.find(row => row.key === owned);
      if (stop) Object.assign(stop, { owned: true, parts: ['client', 'maintainer'] });
      else stops.push({ key: owned, route: 'chat', owned: true, parts: ['client'] });
    } else place('client', kind !== undefined && PLAIN_KINDS.has(kind) ? kind : 'briefing');
  }

  const out: OperatorNoticeResult = {};
  const results: Record<Part, { route: string; result: SendResult }[]> = { client: [], maintainer: [] };
  for (const part of ['client', 'maintainer'] as const) {
    for (const route of unreachable[part]) results[part].push({ route, result: { ok: false, error: 'no_reachable_channel' } });
  }
  const options = { timeoutMs: notice.timeoutMs, config };
  for (const { key, route, owned: own, parts } of stops) {
    const target = targetOf(key);
    const both = parts.length === 2;
    const secret = notice.sensitive === true || (parts.includes('maintainer') && !!detail?.sensitive);
    // Only the plain part of the home chat's own mail says whether that channel works.
    const recordHealth = !own && route === 'home';
    const text = both ? `${notice.client}\n\n${detail!.text}` : parts[0] === 'client' ? notice.client! : detail!.text;
    let result: SendResult;
    if (target.id === 'discord' && target.thread !== undefined) {
      // A Discord thread is its own chat id; this would post to its parent.
      result = { ok: false, error: 'invalid_chat' };
    } else if (own && !both) {
      result = await sendToOwnedChat(hermitDir, key, text, { ...options, sensitive: secret, discordCapNotice: notice.discordCapNotice });
    } else {
      if (own && target.id === 'discord') await lookupChat(hermitDir, config, target.chat_id);
      result = await sendToChannel(hermitDir, text, {
        ...options, target, recordHealth, sensitive: secret, ...(secret && both && !notice.sensitive ? { logText: notice.client } : {}),
        ...(parts[0] === 'client' && !both ? { discordCapNotice: notice.discordCapNotice } : {}),
      });
    }
    if (result.ok) landed.push(key); // a question cut off halfway was not asked
    // With no send path the calling model can deliver the text itself. Its reply enters the channel log,
    // so sensitive text is only handed to a chat other chats cannot search.
    const relayed: Part | null = notice.relay && result.error === 'no_send_path' && !(secret && (!both || notice.sensitive) && searchable(config, key))
      ? (parts.includes('client') ? 'client' : notice.client === undefined ? 'maintainer' : null) : null;
    if (relayed) {
      const to = { channel: target.id, chat_id: key.slice(key.indexOf(':') + 1) };
      if (out.relay) (out.relay.also ??= []).push(to);
      else out.relay = to;
      out.client = { ok: false, error: result.error };
    }
    if (parts.includes('maintainer') && relayed !== 'maintainer') results.maintainer.push({ route, result });
    if (parts.includes('client') && relayed !== 'client') {
      // A failed merged send may retry only the client text in a safe parent.
      const plain = own && both ? await fallbackToParent(hermitDir, target, notice.client!, result, { ...options, sensitive: notice.sensitive, recordHealth: false, discordCapNotice: notice.discordCapNotice }) : { ...result };
      results.client.push({ route, result: plain });
    }
  }
  const gather = (part: Part): SendResult => {
    const rows = results[part];
    if (rows.length === 1) return rows[0].result;
    const failed = rows.find(row => !row.result.ok);
    return {
      ...(failed ?? rows[0]).result,
      ...(failed && rows.some(row => row.result.ok || row.result.partial) ? { partial: true } : {}),
      receipts: rows.map(({ route, result }) => ({ route, ok: result.ok, ...(result.error && { error: result.error }), ...(result.partial && { partial: true as const }) })),
    };
  };

  if (detail) {
    // Findings is where the host reads what it keeps. Only what was meant for the host counts as delivered there.
    const toFindings = (degraded: boolean): SendResult => {
      const err = appendMaintainerFindings(hermitDir, detail.sensitive === true && degraded
        ? 'Sensitive maintainer notice could not reach its destination; content omitted.' : detail.text);
      return err
        ? { ok: false, error: `findings_append_failed: ${err}`, route: 'findings', suppressed: true, delivered: false }
        : { ok: true, route: 'findings', suppressed: true, delivered: !degraded };
    };
    if (!results.maintainer.length) {
      if (!out.relay || notice.client !== undefined || host.maintainer) out.maintainer = toFindings(false);
    }
    else {
      const sent = gather('maintainer');
      if (sent.ok) {
        if (host.maintainer) toFindings(false);
        out.maintainer = { ...sent, route: results.maintainer.every(row => row.route === 'home') ? 'client' : 'maintainer_channel', delivered: true };
      } else {
        out.maintainer = { ...toFindings(true), ...(sent.partial && { partial: true }), ...(sent.receipts && { receipts: sent.receipts }) };
      }
    }
  }

  if (notice.client !== undefined && !(out.relay && !results.client.length)) {
    if (!results.client.length) {
      const error = appendMaintainerFindings(hermitDir, notice.client);
      out.client = error === null ? { ok: true, route: 'findings', suppressed: true, delivered: true } : { ok: false, error: `findings_append_failed: ${error}` };
      return out;
    }
    out.client = gather('client');
    // A parent success still records that the routine's original chat failed.
    if (owned && notice.routine && (!out.client.ok || out.client.route === 'parent')) {
      const failure = `${owned}: ${out.client.error ?? 'original thread unreachable'}`;
      logRoutineEvent(notice.routine, 'chat-undelivered', hermitDir, 'channel-send', failure);
    }
    if (!out.client.ok) {
      const error = appendMaintainerFindings(hermitDir, notice.sensitive ? 'Sensitive notice could not reach its chat; content omitted.' : notice.client, 'undelivered-client-notice');
      out.client.undelivered_saved = error === null;
      if (error !== null) out.client.persistence_error = error;
      // No safe parent delivered it. Tell the operator the owning chat failed.
      if (owned) await noticeOwnedChatUnreachable(hermitDir, config, policy, owned, notice, out.client.error ?? 'send failed');
    } else if (host.client) appendMaintainerFindings(hermitDir, notice.client);
  }

  return out;
}

// The send owns confirmation and counting; composing or reading a decision never
// spends its budget. Hold the budget lock through delivery to bound concurrent sends.
export async function sendOperatorNotice(hermitDir: string, notice: OperatorNotice): Promise<OperatorNoticeResult> {
  if (notice.task) return sendTaskNotice(hermitDir, notice.task, notice);
  if (!notice.decision) return deliverOperatorNotice(hermitDir, notice);
  const result = await sendDecisionNotice(hermitDir, notice, notice.decision);
  await tellOrigin(hermitDir, notice.decision.task, result);
  return result;
}

/**
 * The chat an admin question came up in hears once, in one fixed line, that an answer is awaited: never the question,
 * nor who is asked. Someone who may answer hears that it does not count here. Nothing when the question itself went there.
 */
async function tellOrigin(hermitDir: string, id: string, result: OperatorNoticeResult): Promise<void> {
  try {
    if (!result.maintainer && !result.relay) return; // refused before any send
    const inventory = readTaskInventory(hermitDir);
    const task = inventory.ok ? inventory.records.find(record => record.id === id) : undefined;
    const decision = task && pendingDecision(task);
    if (!task?.conversation || decision?.authority !== 'admin') return;
    const key = `${task.id}:${decision.generation}`;
    const config = readSettledConfig(hermitDir);
    // The chosen chats too: a send that failed there is tried again, and answered there.
    const asked = [...askedIn(hermitDir)(task, decision), ...chosenChats(hermitDir)];
    if (requestChat(hermitDir, task) || asked.includes(task.conversation)) return;
    if (!claimOriginLine(hermitDir, key)) return;
    // A thread of a chat that was asked is part of it, so a yes there does count.
    const elsewhere = askerDecides(hermitDir, task) && !asked.some(chat => partOf(hermitDir, chat, task.conversation));
    const line = loadMessages(hermitDir, config?.language).t(elsewhere ? 'question_elsewhere' : 'question_waiting');
    const sent = await sendToOwnedChat(hermitDir, task.conversation, line, { config, timeoutMs: 8000 });
    if (sent.error === 'no_send_path') result.origin = { chat: task.conversation, text: line };
    else if (!sent.ok) claimOriginLine(hermitDir, key, false);
  } catch { /* the question itself is out; this line is a courtesy */ }
}

/** Whether a chat has this part: a part that reached one chat and missed another was asked. */
const reachedAny = (part?: SendResult): boolean => !!part && (part.partial === true || (part.ok && part.delivered !== false && part.route !== 'findings'));

/**
 * One more ask of a pending question, at most two in all. The budget lock is held through delivery to bound concurrent
 * sends, and the attempt is stamped before it, so a failed or refused one still waits a day before the heartbeat wakes
 * for this generation again. `send` answers with whether a chat got the question, and which.
 */
async function askWithinBudget(hermitDir: string, decision: { task: string; generation: number },
  send: (pending: PendingDecision) => Promise<{ result: OperatorNoticeResult; landed: boolean; asked?: string[] }>): Promise<OperatorNoticeResult> {
  const lock = path.join(hermitDir, 'state', 'decision-deliveries.lock');
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); } catch { return { client: { ok: false, error: 'decision_budget_unavailable' } }; }
  if (!acquireLockWithWait(lock, 2000)) return { client: { ok: false, error: 'decision_budget_busy' } };
  try {
    const inventory = pendingDecisions(hermitDir);
    if (!inventory.ok) return { client: { ok: false, error: 'decision_inventory_unavailable' } };
    const pending = inventory.records.find(row => row.task.id === decision.task && row.decision.generation === decision.generation);
    if (!pending) return { client: { ok: false, error: 'stale_decision' } };
    if (pending.delivered >= 2) return { client: { ok: false, error: 'decision_budget_spent' } };
    const budgetPath = path.join(hermitDir, 'state', 'decision-deliveries.json');
    const key = `${pending.task.id}:${pending.decision.generation}`;
    const budget = readDeliveryBudget(hermitDir);
    budget[key] = afterAttempt(budget[key], resolveHermitNowMs(), false);
    writeFileAtomic(budgetPath, JSON.stringify(budget) + '\n');
    const { result, landed, asked } = await send(pending);
    if (landed) {
      // Read again: another send may have written while this one was out.
      const now = readDeliveryBudget(hermitDir);
      now[key] = afterAttempt(now[key], resolveHermitNowMs(), true, asked);
      writeFileAtomic(budgetPath, JSON.stringify(now) + '\n');
    }
    return result;
  } catch { return { client: { ok: false, error: 'decision_delivery_failed' } }; }
  finally { releaseLock(lock); }
}

function sendDecisionNotice(hermitDir: string, notice: OperatorNotice, decision: { task: string; generation: number }): Promise<OperatorNoticeResult> {
  return askWithinBudget(hermitDir, decision, async pending => {
    const own = requestChat(hermitDir, pending.task, readDeliveryBudget(hermitDir)[`${pending.task.id}:${pending.decision.generation}`]?.asked);
    const admin = pending.decision.authority === 'admin' && !own;
    // An admin ask goes where the lab sends its operating questions. Any other goes to a chat the client reads, so it carries only the client text.
    const text = admin || own ? (notice.maintainer?.text ?? notice.client) : notice.client;
    if (!text || (!admin && !pending.task.conversation)) return { result: { client: { ok: false, error: 'decision_destination_missing' } }, landed: false };
    const landed: string[] = [];
    // A chat-decided ask may go to the caller's reply tool; so may an admin's from a task notice; that hand-off spends a delivery.
    const result = await deliverOperatorNotice(hermitDir, { ...notice, routine: undefined, watch: undefined, relay: (!admin || notice.task !== undefined) && notice.relay === true,
      client: admin ? undefined : text,
      sensitive: notice.sensitive || (!admin && text === notice.maintainer?.text && !!notice.maintainer.sensitive),
      maintainer: admin ? { text, sensitive: notice.maintainer?.sensitive } : undefined,
      kind: admin ? 'operator_question' : undefined,
    }, admin ? null : pending.task.conversation, landed);
    if (result.relay) landed.push(...[result.relay, ...result.relay.also ?? []].map(chat => `${chat.channel}:${chat.chat_id}`));
    // A thread that refused it sent it to its parent, so that is where it is answered.
    const parent = own && result.client?.route === 'parent' ? cachedChat(hermitDir, parseKey(own).chat)?.parent_id : null;
    const asked = parent ? [conversationKey('discord', parent)] : landed;
    return { result, landed: admin || own ? landed.length > 0 : reachedAny(result.client) || !!result.relay, ...((admin || own) && { asked }) };
  });
}

// A task's notice goes to whoever the task waits on. A notice with one text for a task the
// admin or maintainer unblocks is an operating question, so it is never put to a chat
// that cannot answer it. Any other notice sends its client part to the chat the task lives in
// (as a briefing when it has none, unless it is such a question) and its maintainer part by its kind. A send that
// reached a pending decision's decider is one of its two deliveries, so the heartbeat does not repeat the ask.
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
  if (decision?.authority === 'admin') {
    // What the record says an admin decides is that question, whatever the caller called the text. The chat it came up in
    // gets one fixed line instead of the caller's words (`tellOrigin`).
    const text = task.conversation && notice.maintainer ? notice.maintainer.text : [notice.client, notice.maintainer?.text].filter(Boolean).join('\n\n');
    const result = await sendDecisionNotice(hermitDir, { ...notice, client: undefined, maintainer: { ...notice.maintainer, text } }, { task: id, generation: decision.generation });
    await tellOrigin(hermitDir, id, result);
    return result;
  }
  // The plain text of a question with no chat of its own goes with its detail, never out as a briefing.
  const asked = notice.maintainer?.fallback === 'primary' || notice.kind === 'operator_question';
  const toAdmin = !decision && waitsOnAdmin(task) && !!notice.client && (!task.conversation || !notice.maintainer);
  if (toAdmin) return deliverOperatorNotice(hermitDir, { ...notice, client: undefined, maintainer: { ...notice.maintainer, text: [notice.client, notice.maintainer?.text].filter(Boolean).join('\n\n') }, kind: 'operator_question' });
  const deliver = (part: OperatorNotice) => deliverOperatorNotice(hermitDir, { ...part, ...(asked && { kind: 'operator_question' }) }, task.conversation);
  if (!decision || !notice.client || !task.conversation) return deliver(notice);
  // A notice that puts the question to its decider is an ask like any other, delivered once a chat has it or the caller was handed it to send.
  const result = await askWithinBudget(hermitDir, { task: id, generation: decision.generation }, async () => {
    const result = await deliver(notice);
    return { result, landed: reachedAny(result.client) || !!result.relay };
  });
  // Refused before any send: the technical part is no ask, so it still goes out.
  const refused = result.client?.error?.startsWith('decision_') && !result.maintainer && !!notice.maintainer;
  return refused ? { ...await deliver({ ...notice, client: undefined, relay: undefined }), client: result.client } : result;
}
