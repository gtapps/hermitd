// Whose turn is this: the terminal, a person in a chat, a chat's own routine or watch, or nobody
// the transcript can show. Read by every hook that decides what a turn may do.

import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, admitted, may, type AccessPolicy, type Sender, type Verdict } from './access';
import { agentId, hermitDir as resolveHermitDir, readTurn, readWideTurn, transcriptPath, dispatchIndex, dispatchTool, isTurnBoundary, turnPromptText } from './cc-compat';
import { cachedParentChat } from './channel-chats';
import { parseChannelEnvelope, type ChannelEnvelope } from './channel-envelope';
import { readConfigOrNull } from './config-read';
import { conversationKey, isKey } from './conversation-key';
import { isPeerFrame, notificationKind, wakeOwners } from './trigger-source';

type Json = any;

/** What one hook call reads once, reset per call so a test process can decide many payloads in-process. */
let context: { dir?: string; access?: { config: Json; policy: AccessPolicy } } = {};
export const hermitDir = (): string => context.dir ?? resolveHermitDir();
export function startCall(dir?: string): void {
  context = { dir };
  turnRead = undefined;
}

// One transcript read per hook run: a task command that also writes routines needs both the senders and the origin.
let turnRead: { tPath: string; turn: ReturnType<typeof readTurn> } | undefined;
export function currentTurn(tPath: string): ReturnType<typeof readTurn> {
  if (turnRead?.tPath !== tPath) turnRead = { tPath, turn: readTurn(tPath) };
  return turnRead.turn;
}

/** A command a skill or slash command runs as it loads, with no tool call behind it. */
export const isInjected = (payload: Json): boolean => payload?.hook_event_name === 'PreSkillShellCommand';

/** What else wrote into a turn: `message` for a channel message from another person, or from the same one in another chat, where they may hold other rights; `other` for a wake or anything else that shows nobody. */
type Joined = 'message' | 'other' | false;

/**
 * `joined` says someone or something else wrote into the turn; `forged` that the channel did not deliver the message that opened it;
 * `lost` that the prompt which opened it cannot be read, so anyone may have asked and nothing is allowed on their account.
 */
export type RoutineOrigin = { kind: 'terminal'; proven: boolean; joined?: Joined; by?: string[] }
  | { kind: 'unknown'; lost?: true }
  | { kind: 'channel'; key: string; proven: boolean; joined?: Joined; forged?: boolean;
    /** Who asked and where, for an access decision; none on a wake bound to a chat. What they may do is read from the config each time. */
    sender?: Sender;
    /** Read from a wake (a fire, a watch event, a hand-back), not from a message a sender wrote in this turn. */
    wake?: true;
    /** Opened by a Monitor the agent armed, or by work such a turn handed off. */
    watched?: true;
    /** Whose standing work this is, for a rule that names it: `routine:<id>`, `watch:<id>`, or `host` for work the owner started. Absent once anything joined. */
    by?: string[] };

type TurnPrompt = ReturnType<typeof readTurn>['prompt'];
const UNLINKED: RoutineOrigin = { kind: 'terminal', proven: false };
const LOST: RoutineOrigin = { kind: 'unknown', lost: true };
/** Completion notifications followed back to the turn that started the work, at most. */
const DISPATCH_HOPS = 3;

const senderOf = (env: ChannelEnvelope): Omit<Sender, 'alone'> => ({ source: env.sourceKey,
  conversation: conversationKey(env.sourceKey, env.chatId, env.thread), chatId: env.chatId,
  parent: cachedParentChat(hermitDir(), env.sourceKey, env.chatId), user: env.userId, verified: env.verifiedUserId });

/** The config and its access policy, read once per gate decision. */
export function access(): { config: Json; policy: AccessPolicy } {
  if (context.access) return context.access;
  const config = readConfigOrNull(hermitDir());
  return context.access = { config, policy: accessPolicy(config) };
}

/** What the lab's rules say about the person behind a chat turn; null when no person is. Whether the turn proves they asked is the caller's check. */
export const verdictOf = (o: RoutineOrigin, action: string): Verdict | null =>
  o.kind === 'channel' && o.sender ? may(access().config, access().policy, { ...o.sender, alone: true }, action) : null;

/** May whoever this turn runs for do `action`? The terminal always may. */
export function originMay(o: RoutineOrigin, action: string): boolean {
  return o.kind === 'terminal' || verdictOf(o, action)?.allowed === true;
}

/** Did another message join a turn someone's message opened? Either may be the request, so what the first sender may do explains no refusal. */
export const othersWrote = (o: RoutineOrigin): boolean => o.kind === 'channel' && !o.wake && o.joined === 'message';

/**
 * A wake runs as the chat its routines or watches are bound to: a turn from that chat by
 * a member, with no sender present. Unbound work keeps the unlinked reading, and a wake
 * whose ids name more than one chat, or bound and unbound work together, is unknown.
 */
function wakeOrigin(owners: { routines: string[]; watches: string[] }, config: Json, joined: boolean): RoutineOrigin {
  const find = (list: unknown, id: string) => (Array.isArray(list) ? list : []).find((item: Json) => item?.id === id);
  // A fired id no longer in config (the run removed its own routine or watch) proves no chat:
  // reading it as unbound would let the rest of the run change any routine silently.
  const chatOf = (list: unknown, id: string) => { const item = find(list, id); return item ? item.chat ?? null : undefined; };
  const chats = new Set<unknown>([
    ...owners.routines.map(id => chatOf(config?.routines, id)),
    ...owners.watches.map(id => chatOf(config?.monitors, id)),
  ]);
  if (chats.size > 1 || chats.has(undefined)) return { kind: 'unknown' };
  const [key] = chats;
  const by = joined ? {} : { by: [...owners.routines.map(id => `routine:${id}`), ...owners.watches.map(id => `watch:${id}`)] };
  if (key === null) return { ...UNLINKED, ...by };
  return isKey(key) ? { kind: 'channel', key, proven: !joined, wake: true, ...by } : { kind: 'unknown' };
}

/** An earlier turn's origin as read from a later one: not the typed turn itself, and a prompt that joined unproves a chat. */
function handedBack(origin: RoutineOrigin, joined: boolean): RoutineOrigin {
  if (origin.kind === 'unknown') return origin;
  const by = joined ? undefined : origin.kind === 'terminal' && origin.proven ? ['host'] : origin.by;
  return origin.kind === 'terminal' ? { kind: 'terminal', proven: false, by } : { ...origin, proven: origin.proven && !joined, wake: true, by };
}

/** The always-on agent's own session, or a background one. Any other was opened by hand, which takes access to the host. */
export const unattendedSession = (): boolean => process.env.HERMIT_MANAGED === '1' || !!process.env.CLAUDE_JOB_DIR;

/**
 * A `claude plugin eval` run, where no channel can deliver a message, so a bare envelope counts as from the sender it names.
 * Never an agent at work: the launcher marks its sessions and unsets the eval variable, and so do the reviews it starts.
 */
export const evalRun = (): boolean => process.env.EVAL_HERMIT_RESIDENT === '1' && process.env.HERMIT_RESIDENT !== '1' && !unattendedSession();

/**
 * Text a person typed in an app that leaves the stamp off, as those built on the SDK do. Counts only in a session
 * opened by hand, and never for a routine's own line or a frame Claude Code or another session wrote.
 */
function typedUnstamped(text: string, entry: Json): boolean {
  return !unattendedSession() && entry.origin === undefined && entry.sessionKind !== 'bg'
    && !wakeOwners(text, entry) && !/^\s*<(?:task-notification|channel)[\s>]/.test(text) && !isPeerFrame(text.trim());
}

/** Did anyone or anything but the one who opened the turn write into it? The same person in the same chat writing again did not. */
function joinedByOthers(lines: string[], prompt: TurnPrompt, env: ChannelEnvelope | null, config: Json): Joined {
  if (!prompt.joined) return false;
  let joined: Joined = false;
  for (const line of lines.slice(prompt.index + 1)) {
    let entry: Json;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'user' && isTurnBoundary(entry)) break;
    const late = entry.attachment;
    if (late?.type !== 'queued_command' || late.origin?.kind === 'human') continue;
    const text = typeof late.prompt === 'string' ? late.prompt : '';
    if (typedUnstamped(text, { ...late, sessionKind: entry.sessionKind })) continue;
    const from = late.origin?.kind === 'channel' ? parseChannelEnvelope(text, config) : null;
    const same = env && from && (['sourceKey', 'chatId', 'thread', from.verifiedUserId === null ? 'userId' : 'verifiedUserId'] as const).every(key => from[key] === env[key]);
    if (late.origin?.kind === 'channel' && !same) return 'message';
    // The same display name without an id is no second person, and no proof of the first one either.
    if (!same || from.verifiedUserId === null) joined = 'other';
  }
  return joined;
}

/** Is this turn the text the always-on agent was started with? It is stamped as typed, but nobody typed it. */
function isStartTurn(tPath: string, prompt: TurnPrompt, opener: Json, dir = hermitDir()): boolean {
  let runtime: Json;
  try { runtime = JSON.parse(fs.readFileSync(path.join(dir, 'state/runtime.json'), 'utf8')); } catch { return false; }
  if (!isLaunchPrompt(prompt.text, runtime?.launch_prompt)) return false;
  // The same text again after the first prompt since the launch is a person typing it.
  const launchedAt = Date.parse(runtime.launched_at);
  const openedAt = Date.parse(opener.timestamp);
  return !readWideTurn(tPath).lines.some(line => {
    try {
      const entry = JSON.parse(line);
      const at = Date.parse(entry.timestamp);
      return entry.type === 'user' && !entry.isMeta && at >= launchedAt && at < openedAt;
    } catch { return false; }
  });
}

/**
 * The origin of the turn `prompt` opened. A channel envelope is its sender; a typed prompt
 * is the terminal; a wake is its routine's or watch's chat, unless the agent armed the
 * monitor it came from; an event or the end of a monitor the agent armed is the turn that
 * armed it; a completion notification is the turn that dispatched the agent,
 * followed back up to `hops` times, so work a chat started keeps that chat's authority. Anything else is an unlinked wake: terminal, unproven.
 * Null when a dispatch is not in `lines`, so the caller can look again in a wider read. On the
 * `last` look an event with no arming call found is one of the plugin's own: a fire, or an unlinked wake like a heartbeat.
 */
function originAt(lines: string[], prompt: TurnPrompt, config: Json, hops: number, last = false): RoutineOrigin | null {
  if (!prompt.boundaryFound) return LOST;
  let opener: Json;
  try { opener = JSON.parse(lines[prompt.index]); } catch {}
  const env = parseChannelEnvelope(prompt.text, config);
  const joined = joinedByOthers(lines, prompt, env, config);
  if (env) {
    if (!admitted(config, env.sourceKey, env.userId)) return { kind: 'unknown' };
    // Another session can post text that looks like a channel message.
    const forged = opener?.origin?.kind !== 'channel' && !evalRun();
    return { kind: 'channel', key: conversationKey(env.sourceKey, env.chatId, env.thread),
      sender: { ...senderOf(env), alone: !joined }, joined, forged, proven: !joined && !forged };
  }
  if (prompt.typed || (opener && typedUnstamped(prompt.text, opener))) return { kind: 'terminal', proven: !joined, joined };
  const notice = notificationKind(prompt.text);
  const tool = notice && dispatchTool(lines, prompt);
  // A monitor the agent armed, when it reports or ends, may change what the turn that armed it may. Arming it again is not a hop.
  // Only a found arming call counts: a missing one leaves the wake its chat.
  if (tool?.name === 'Monitor') {
    // Claude Code starts the plugin's monitors itself, so a wake line from this one, or in the output it ends on, is no fire.
    const output = prompt.text.indexOf('<event>');
    if (output >= 0 && wakeOwners(`<task-notification>${prompt.text.slice(output)}`)) return { kind: 'unknown' };
    const request = turnPromptText(lines, tool.index);
    // Work handed back from a call that is gone reads as unlinked.
    const armed = request.boundaryFound ? originAt(lines, request, config, hops, last) ?? (last ? UNLINKED : null) : last ? LOST : null;
    return armed && handedBack(armed.kind === 'channel' ? { ...armed, watched: true } : armed, prompt.joined);
  }
  const owners = wakeOwners(prompt.text, opener);
  // An event is from one of the plugin's own monitors only when the wider read finds no call that armed it either.
  if (notice === 'event' && !last) return null;
  if (owners) return wakeOrigin(owners, config, prompt.joined);
  if (notice !== 'completion') return UNLINKED;
  // A starting call not in `lines` may be that Monitor's, so the wider read looks before the limit applies.
  if (hops === 0) return tool === null ? null : UNLINKED;
  const at = dispatchIndex(lines, prompt);
  if (at === null) return null;
  const earlier = turnPromptText(lines, at);
  if (!earlier.boundaryFound) return last ? LOST : null;
  const origin = originAt(lines, earlier, config, hops - 1, last);
  return origin && handedBack(origin, prompt.joined);
}

/** Tools whose call waits for the subagent it starts. */
const WAITS_FOR_AGENT = /^(?:Agent|Task|Skill|Workflow)$/;

/**
 * The turn a subagent works for, or null when nothing shows it. Its calls carry the main session's transcript, whose
 * newest turn can be someone else's by then. The newest launch or restart of it counts; a message queued for one still
 * at work does not hand it over.
 */
function launchTurn(lines: string[], id: string): TurnPrompt | null {
  for (let j = lines.length - 1; j >= 0; j--) {
    if (!lines[j].includes(id)) continue;
    let entry: Json;
    try { entry = JSON.parse(lines[j]); } catch { continue; }
    const result = entry.type === 'user' ? entry.toolUseResult : undefined;
    if ((result?.isAsync && result.agentId === id) || result?.resumedAgentId === id) return turnPromptText(lines, j);
  }
  return null;
}

/** Does a call of this turn still wait for its subagent? That one has no launch on record. */
function waitsForAgent(lines: string[], prompt: TurnPrompt): boolean {
  const waiting = new Set<string>();
  for (const line of lines.slice(prompt.index + 1)) {
    if (!line.includes('"tool_')) continue;
    let entry: Json;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(entry.message?.content)) continue;
    for (const block of entry.message.content) {
      if (entry.type === 'assistant' && block?.type === 'tool_use' && WAITS_FOR_AGENT.test(block.name)) waiting.add(block.id);
      if (entry.type === 'user' && block?.type === 'tool_result') waiting.delete(block.tool_use_id);
    }
  }
  return waiting.size > 0;
}

/**
 * A terminal requires a readable turn boundary without a channel envelope; all unproven origins ask.
 * `proven` says the reading holds for the whole turn: a person typed a terminal turn, or a chat
 * (directly, through a bound routine or watch, or through work it dispatched) opened it, and no
 * wake or other sender joined.
 */
export function turnConversation(payload: Json): RoutineOrigin {
  // A skill typed by a person loads before its prompt is recorded, so the transcript still ends on
  // an earlier turn: an injected command borrows nobody's authority.
  if (isInjected(payload)) return { kind: 'unknown' };
  try {
    const tPath = transcriptPath(payload);
    if (!tPath) return LOST;
    let { lines, prompt } = currentTurn(tPath);
    const agent = agentId(payload);
    if (agent == null && !prompt.boundaryFound) return LOST;
    if (agent != null) {
      let own = launchTurn(lines, agent);
      if (!own?.boundaryFound) {
        ({ lines, prompt } = readWideTurn(tPath));
        own = launchTurn(lines, agent) ?? (waitsForAgent(lines, prompt) ? prompt : null);
      }
      if (!own) return { kind: 'unknown' };
      if (!own.boundaryFound) return LOST;
      prompt = own;
    }
    const config = readConfigOrNull(hermitDir());
    // A dispatch older than the tail is looked for once more at the cap, as readTurn does for a boundary.
    const origin = originAt(lines, prompt, config, DISPATCH_HOPS);
    if (origin?.kind === 'terminal' && origin.proven && isStartTurn(tPath, prompt, JSON.parse(lines[prompt.index]))) return UNLINKED;
    if (origin && !(origin.kind === 'channel' && origin.wake)) return origin;
    // So is the call that armed a wake's monitor; a failed second look keeps the first one's reading.
    const kept = () => origin ?? originAt(lines, prompt, config, DISPATCH_HOPS, true);
    try {
      const wide = readWideTurn(tPath);
      // The same turn, found by its opener: the file can have grown since, or the read come back short.
      const index = wide.lines.lastIndexOf(lines[prompt.index]);
      if (index < 0) return kept() ?? { kind: 'unknown' };
      return originAt(wide.lines, { ...prompt, index }, config, DISPATCH_HOPS, true) ?? origin ?? UNLINKED;
    } catch (error) {
      const first = kept();
      if (first) return first;
      throw error;
    }
  } catch {
    return LOST;
  }
}

export type ApprovalTurn = { kind: 'typed' | 'chat' | 'other'; sender?: Sender; command?: string; args?: string };

function isLaunchPrompt(text: string, launch: unknown): boolean {
  if (typeof launch !== 'string' || !launch) return false;
  if (text === launch) return true;
  const command = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(launch);
  if (!command) return false;
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim().replace(/^\//, '');
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? '';
  return name === command[1] && args === (command[2] ?? '').trim();
}

/** Whose message a permission prompt would answer: only the latest one counts, never an earlier sender. */
export function approvalTurn(payload: Json, dir = hermitDir()): ApprovalTurn {
  const other: ApprovalTurn = { kind: 'other' };
  if (isInjected(payload)) return other;
  try {
    const tPath = transcriptPath(payload);
    if (!tPath) return other;
    const { lines, prompt } = currentTurn(tPath);
    if (!prompt.boundaryFound) return other;
    const opening = JSON.parse(lines[prompt.index]);
    let text = prompt.text;
    let origin = opening.origin;
    let background = opening.sessionKind === 'bg';
    for (const line of lines.slice(prompt.index + 1)) {
      let entry: Json;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type === 'attachment' && entry.attachment?.type === 'queued_command') {
        const attachment = entry.attachment;
        text = typeof attachment.prompt === 'string' ? attachment.prompt : '';
        origin = attachment.origin;
        background ||= entry.sessionKind === 'bg' || attachment.sessionKind === 'bg';
      }
    }
    const config = readConfigOrNull(dir);
    const envelope = parseChannelEnvelope(text, config);
    if (envelope) {
      const sender: Sender = { ...senderOf(envelope), alone: true };
      // A peer can post a forged envelope; only a real channel delivery counts.
      return { kind: origin?.kind === 'channel' && !background ? 'chat' : 'other', sender };
    }
    if (origin?.kind !== 'human' || background || (text === prompt.text && isStartTurn(tPath, prompt, opening, dir))) return other;
    const parsed = /^<command-message>[^<]*<\/command-message>\n<command-name>\/([^<\s]+)<\/command-name>(?:\n<command-args>([\s\S]*?)<\/command-args>)?/.exec(text);
    const command = parsed?.[1];
    const args = command ? (parsed?.[2]?.trim() ?? '') : undefined;
    return { kind: 'typed', command, args };
  } catch { return other; }
}

export type SenderClaim = { key: string; user: string };
export type TurnSender = SenderClaim & { sender: Sender };

export function turnChannelSenders(payload: Json): TurnSender[] | null {
  if (isInjected(payload)) return null;
  try {
    const tPath = transcriptPath(payload);
    if (!tPath) return null;
    const { lines, prompt } = currentTurn(tPath);
    if (!prompt.boundaryFound) return null;
    const config = readConfigOrNull(hermitDir());
    const senders: TurnSender[] = [];
    const add = (text: string) => {
      const env = parseChannelEnvelope(text, config);
      if (env?.userId) senders.push({ key: conversationKey(env.sourceKey, env.chatId, env.thread), user: env.userId, sender: { ...senderOf(env), alone: true } });
    };
    add(prompt.text);
    for (const line of lines.slice(prompt.index + 1)) {
      let entry: Json;
      try { entry = JSON.parse(line); } catch { continue; }
      const attachment = entry?.attachment;
      if (entry?.type === 'attachment' && attachment?.type === 'queued_command'
          && attachment.origin?.kind === 'channel' && typeof attachment.prompt === 'string') {
        add(attachment.prompt);
      }
    }
    return senders;
  } catch {
    return null;
  }
}
