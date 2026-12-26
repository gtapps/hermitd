// PreToolUse hook (matcher "Bash|Edit|Write"): raises Claude Code's native
// permission prompt for execution-adjacent hermit settings, channel enrollment,
// and direct config.json edits. Everyday settings apply without a prompt.
//
// A matching write prints one permissionDecision: "ask" line and exits 0;
// everything else prints nothing and exits 0. A failure of the gate itself blocks
// (exit 2 here, `onFailure: "block"` in hooks.json for a timeout or a missing
// runtime): the owner's terminal and Claude Code's `!` shell run no hooks, so they
// still work then. It also runs on PreSkillShellCommand, for the commands a skill
// injects as it loads: PreToolUse never sees those, and an ask is a refusal there,
// so every ask is printed as a denial. The dialog is delivered to the
// channel plugin's allowFrom DMs, or shown in the terminal pane. A No is the
// operator's answer: never retry or route around it, and never edit
// config.json directly. The authoritative list is this file.
//
// This is a policy guard over the command text, not a filesystem boundary: a
// write staged through `bash -c`, `eval`, or a script the hook cannot read is
// invisible here and stays classifier-watched (docs/security.md § Settings from
// chat). What the text does show is judged strictly: a target the shell would
// expand at run time is asked, because the hook cannot know what it names.

import { ACCESS_RECORD, accessPolicy, accessRecord, ACTIONS, admitted, commandAction, destinationsFor, may, membersOnly, openToWords, readAccessRecord, type AccessPolicy, type Sender, type Verdict } from './lib/access';
import { chatCommandEntry, chatCommands, isChatCommandAllow } from './lib/chat-commands';
import { PROTECTED_FILES, PROTECTED_FOLDERS } from './lib/settings/protected-files';
import { parseDecideArgs, canonicalDecideCommand } from './lib/task-decide-args';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getPath, applyEdit, WRITE_VERBS, TAKES_VALUE } from './settings-edit';
import { isPlainObject, readConfigOrNull, withDefaults } from './lib/config-read';
import { byArg } from './lib/settings/registry';
import { askPathRegex } from './lib/settings/protected-paths';
import { runHook } from './lib/hook-input';
import { isSecretPath } from './lib/config-audit';
import { approvalConsole, isApprover } from './lib/approvers';
import { cachedChat, cachedParentChat, isThreadChannelType } from './lib/channel-chats';
import { sha256 } from './lib/hash';
import { conversationKey, coversChat, isKey, parseKey } from './lib/conversation-key';
import { parseChannelEnvelope, type ChannelEnvelope } from './lib/channel-envelope';
import { agentId, hermitDir as resolveHermitDir, resolveProjection, readTurn, readWideTurn, transcriptPath, dispatchIndex, dispatchTool, turnPromptText } from './lib/cc-compat';
import { notificationKind, wakeOwners } from './lib/trigger-source';
import { channelStateDirs } from './lib/channel-config';
import { BYPASS_KEY } from './lib/bypass-acceptance';
import { accessScript } from './lib/plugin-access';
import { isContainer } from './lib/container';
import { PROJECT_ENV_FILES } from './lib/project-env';
import { clip, safeForLLM } from './lib/sanitize';

type Json = any;

/** Static protected subtrees. Parent replacements compare only this content. */
const ASK_PATH = askPathRegex();

/** Only these unprotected parents can replace protected content. */
const ASK_CONTAINER = /^(voice|channels|telemetry_export|artifacts|docker|doctor)$|^channels\.[^.]+$/;

/** One channel entry, whose existence is itself enrollment. */
const CHANNEL_ENTRY = /^channels\.[^.]+$/;

function protectedChanges(before: Json, after: Json, dotted: string): string[] {
  if (isDeepStrictEqual(before, after)) return [];
  if (ASK_PATH.test(dotted)) return [dotted];
  if (!ASK_CONTAINER.test(dotted)) return [];
  // A new channel entry enrolls a channel whatever keys it carries: absent
  // `enabled` means enabled and absent `allowed_users` means accept-all, so a
  // bare `{}` names no protected key and would otherwise apply silently.
  // Dropping an entry is de-escalation and keeps naming what it removes.
  if (before == null && after != null && CHANNEL_ENTRY.test(dotted)) return [dotted];
  const keys = new Set([
    ...Object.keys(before && typeof before === 'object' ? before : {}),
    ...Object.keys(after && typeof after === 'object' ? after : {}),
  ]);
  return [...keys].flatMap(key => protectedChanges(before?.[key], after?.[key], `${dotted}.${key}`));
}

/** A config file token the shell may rewrite before settings-edit sees it. */
const OPAQUE_FILE = /[$`~\\*?\[\]{}]/;

/** Does the shell rewrite this value token before settings-edit sees it? */
function opaqueValue(token: string): boolean {
  const raw = stripQuotes(token);
  // An unquoted `{…,…}` is brace-expanded before settings-edit sees it, so the
  // value it writes is not the JSON this text shows: opaque, like a `$`.
  const braceExpands = !/^['"]/.test(token) && /\{[^{}]*,/.test(raw);
  // `--value-stdin` takes the value from stdin, which the token does not show.
  return /[$`\\]/.test(raw) || braceExpands || raw === '--value-stdin';
}

/**
 * Run settings-edit's own write step on a copy of the config and return the
 * config after it with the protected paths it changed. Null when the outcome is
 * unknown (an unreadable file, a refused edit); callers ask then.
 */
function simulatedEdit(file: string, cwd: string, verb: string, args: string[]): { after: Json; changed: string[] } | null {
  try {
    const named = path.resolve(cwd, file);
    // settings-edit writes the main config when a worktree's projected copy is named.
    const target = path.join(resolveProjection(path.dirname(named)), path.basename(named));
    let before: Json = {};
    try {
      const text = fs.readFileSync(target, 'utf8');
      before = text.trim() ? JSON.parse(text) : {};
    } catch (err: any) {
      if (err.code !== 'ENOENT') return null;
    }
    if (!before || typeof before !== 'object' || Array.isArray(before)) return null;
    const after = structuredClone(before);
    applyEdit(after, verb, args, path.dirname(target));
    // Dropping or writing a tunable at its default changes nothing; a malformed write still does.
    const [was, now] = [withDefaults(before), withDefaults(after)];
    const keys = new Set([...Object.keys(was), ...Object.keys(now)]);
    return { after, changed: [...keys].flatMap(key => protectedChanges(was[key], now[key], key)) };
  } catch {
    return null;
  }
}

/** An uncertain parent write must not silently discard protected content. */
function containerChanges(file: string, cwd: string, dotted: string, verb: string, target: string, token: string): string[] {
  if (opaqueValue(token)) return [dotted];
  const edit = simulatedEdit(file, cwd, verb, TAKES_VALUE.has(verb) ? [target, stripQuotes(token)] : [target]);
  if (!edit) return [dotted];
  // A parent replaced by a scalar or an array is not compared field by field.
  const value = getPath(edit.after, dotted);
  if (value != null && (typeof value !== 'object' || Array.isArray(value))) return [dotted];
  return edit.changed;
}

/**
 * The literal words of a `migrate` call up to the end of its shell command, or
 * null when one is quoted or expanded and so not read here.
 */
function migrateArgs(call: RegExpExecArray, command: string): string[] | null {
  const start = call.indices?.[3]?.[0];
  const text = start === undefined ? '' : command.slice(start);
  // A redirect's fd number (`2>&1`) and a trailing `# comment` are shell, not arguments.
  const words = text.split(/\s(?:\d*[<>]|#)|[;&|\n<>]/)[0].split(/\s+/).filter(Boolean);
  return words.some(word => /[$`\\'"*?~{}\[\]]/.test(word)) ? null : words;
}

/**
 * The container spellings judged by value: the whole array, and one indexed entry.
 * `setPath` splits on `.` and indexes arrays, so `set routines.0 '<object>'`
 * replaces a whole routine, chat binding included, without ever naming the field, which
 * a leaf-only rule would wave through without a prompt.
 */
const ROUTINES_CONTAINER = /^routines(\.\d+)?$/;

/**
 * A routines container value as an array of routine objects, or null when it is
 * not one. A lone routine object (the `routines.<n>` spelling) is judged as an
 * array of one. It has to carry an `id` to be read that way: anything else is not
 * a routine write the value rules can reason about, so they take the strict answer.
 */
function parseRoutineWrite(value: string): Json[] | null {
  let parsed: Json;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? parsed
    : (parsed && typeof parsed === 'object' && parsed.id) ? [parsed]
    : null;
}

/** `routines.<n>.chat`: a direct write of one routine's owning chat. */
const ROUTINE_CHAT_LEAF = /^routines\.(\d+)\.chat$/;

/**
 * Does this write point any routine at a chat other than the one asking?
 *
 * Silent only when each added or changed `chat` is the conversation the current
 * turn arrived from, or the parent chat of its thread, and its routine is new. A
 * member may have a routine post back into the chat they are in, but never pull an
 * existing routine (the operator's own brief, another chat's digest) into it.
 * Removing a binding sends output home, which exposes nothing, so it stays silent.
 */
export function chatBindingChanged(next: Json[], current: Json[], turn: () => string | null): boolean {
  const before = new Map<string, Json>();
  for (const r of Array.isArray(current) ? current : []) {
    if (r && r.id) before.set(String(r.id), r.chat ?? null);
  }
  for (const r of next) {
    const chat = r?.chat ?? null;
    if (chat === null) continue;
    const prior = r?.id ? before.get(String(r.id)) : undefined;
    if (prior === chat) continue;
    if (prior !== undefined) return true;
    const asking = turn();
    if (!ownsChat(chat, asking)) return true;
  }
  return false;
}

/** One gate decision, reset per call so a test process can decide many payloads in-process. */
export type GateDecision = { decision: 'ask' | 'deny'; reason: string };
let call: { dir?: string; pluginRoot?: string; decision: GateDecision | null; access?: { config: Json; policy: AccessPolicy }; refusal?: string } = { decision: null };
const hermitDir = (): string => call.dir ?? resolveHermitDir();

// One transcript read per hook run: a task command that also writes routines needs both the senders and the origin.
let turnRead: { tPath: string; turn: ReturnType<typeof readTurn> } | undefined;
function currentTurn(tPath: string): ReturnType<typeof readTurn> {
  if (turnRead?.tPath !== tPath) turnRead = { tPath, turn: readTurn(tPath) };
  return turnRead.turn;
}

/** A command a skill or slash command runs as it loads, with no tool call behind it. */
const isInjected = (payload: Json): boolean => payload?.hook_event_name === 'PreSkillShellCommand';

type RoutineOrigin = { kind: 'terminal'; proven: boolean }
  | { kind: 'unknown' }
  | { kind: 'channel'; key: string; proven: boolean; requester?: string;
    /** Who asked and where, for an access decision; none on a wake bound to a chat. What they may do is read from the config each time. */
    sender?: Sender;
    /** Read from a wake (a fire, a watch event, a hand-back), not from a message a sender wrote in this turn. */
    wake?: true;
    /** Opened by a Monitor the agent armed, or by work such a turn handed off. */
    watched?: true };

type TurnPrompt = ReturnType<typeof readTurn>['prompt'];
const UNLINKED: RoutineOrigin = { kind: 'terminal', proven: false };
/** Completion notifications followed back to the turn that started the work, at most. */
const DISPATCH_HOPS = 3;

const senderOf = (env: ChannelEnvelope): Omit<Sender, 'alone'> => ({ source: env.sourceKey,
  conversation: conversationKey(env.sourceKey, env.chatId, env.thread), chatId: env.chatId,
  parent: cachedParentChat(hermitDir(), env.sourceKey, env.chatId), user: env.userId, verified: env.verifiedUserId });

/** The config and its access policy, read once per gate decision. */
function access(): { config: Json; policy: AccessPolicy } {
  if (call.access) return call.access;
  const config = readConfigOrNull(hermitDir());
  return call.access = { config, policy: accessPolicy(config) };
}

/** What the lab's rules say about the person behind a chat turn; null when no person is. Whether the turn proves they asked is the caller's check. */
const verdictOf = (o: RoutineOrigin, action: string, { config, policy } = access()): Verdict | null =>
  o.kind === 'channel' && o.sender ? may(config, policy, { ...o.sender, alone: true }, action) : null;

/** May whoever this turn runs for do `action`? The terminal always may. */
export function originMay(o: RoutineOrigin, action: string, config: Json = undefined): boolean {
  return o.kind === 'terminal' || verdictOf(o, action, config === undefined ? access() : { config, policy: accessPolicy(config) })?.allowed === true;
}

/** The same, for a change that needs one person shown to have asked: a turn another message or wake joined does not. */
const holds = (o: RoutineOrigin, action: string): boolean => o.kind === 'terminal' || (o.kind !== 'unknown' && o.proven && originMay(o, action));

/** Turns only someone holding the right may ask for, whatever the prompt's answer would be. */
const HOLDERS_ONLY = new Set(['grants_manage', 'routes_manage', 'learned_skill_manage']);

/**
 * Notes that this change needs one of `actions`. When a chat turn's sender has none and the lab's own rule says so, the
 * command is refused with who it is open to, instead of raising a prompt for someone to approve on their behalf.
 * Where only the built-in default closes it, the native prompt stays the answer, except for `HOLDERS_ONLY`
 * once anybody is named who could hold them. `strict` names a write that only the new access keys take.
 */
function need(o: RoutineOrigin, actions: string[], strict = false): void {
  if (o.kind !== 'channel' || !o.sender || o.wake) return;
  if (actions.some(action => originMay(o, action))) {
    if (strict && !o.proven) call.refusal ??= NOT_ALONE;
    return;
  }
  const named = Object.values(access().policy.operators).some(list => list.length > 0);
  for (const action of actions) {
    const { source, who, reason } = verdictOf(o, action)!;
    if (reason === 'not_admitted' || (source === 'default' && !(strict && named && HOLDERS_ONLY.has(action)))) continue;
    call.refusal ??= closedTo(action, who);
    return;
  }
}

const NOT_ALONE = 'Another message joined this turn, so nothing here shows one person asking for this. Nothing was changed. Ask them to send the request again on its own, in their language.';
const closedTo = (action: string, who: string[]): string =>
  `This sender may not do this (${action}): ${openToWords(who)}. Nothing was changed. Tell them in one line, in their language.`;

/** Do the people who set up this chat's own work still have the right to it there? Work that names nobody keeps running as its chat. */
function creatorsStand(owners: { routines: string[]; watches: string[] }, config: Json): boolean {
  const policy = accessPolicy(config);
  const stands = (list: unknown, ids: string[], actions: string[]) => (Array.isArray(list) ? list : [])
    .filter((item: Json) => ids.includes(item?.id) && item.creator != null)
    .every((item: Json) => {
      const { source, chat } = parseKey(String(item.chat));
      const [by, user] = [String(item.creator).split(':')[0], String(item.creator).slice(String(item.creator).indexOf(':') + 1)];
      const creator = { source, conversation: item.chat, chatId: chat, parent: cachedParentChat(hermitDir(), source, chat), user, verified: user, alone: true };
      return by === source && actions.some(action => may(config, policy, creator, action).allowed);
    });
  return stands(config?.routines, owners.routines, ['routine', 'routine_global']) && stands(config?.monitors, owners.watches, ['watch', 'watch_global']);
}

/**
 * Why a write of standing work names its creator wrongly, or null. A chat's new routine or watch records who asked for it,
 * so it stops acting for them when their right to it ends, and no chat turn rewrites that afterwards.
 */
function creatorProblem(o: RoutineOrigin, list: 'routines' | 'monitors', dotted: string, value: string): string | null {
  if (o.kind !== 'channel') return null;
  if (/\.creator$/.test(dotted)) return 'Who set up a routine or watch is recorded when it is added and is not changed from chat. Nothing was changed.';
  let parsed: Json;
  try { parsed = JSON.parse(value); } catch { return null; }
  const current: Json[] = Array.isArray(access().config?.[list]) ? access().config[list] : [];
  const me = o.sender && !o.wake && o.proven && o.sender.verified !== null ? `${o.sender.source}:${o.sender.verified}` : null;
  for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isPlainObject(entry)) continue;
    const at = /^\w+\.(\d+)$/.exec(dotted)?.[1];
    const prior = (at === undefined ? undefined : current[Number(at)]) ?? current.find(item => item?.id === entry.id);
    // Work for another chat or for nobody's chat takes an approval of its own, and may name who asked.
    const wanted = prior ? prior.creator : ownsChat(entry.chat, o.key) || entry.creator === me ? me : null;
    if ((entry.creator ?? null) === (wanted ?? null)) continue;
    return wanted ? `Set "creator":${JSON.stringify(wanted)} on ${JSON.stringify(String(entry.id))} and run it again: it records who asked for this. Nothing was changed.`
      : `Leave "creator" out of ${JSON.stringify(String(entry.id))} and run it again: nobody who asked is recorded for it. Nothing was changed.`;
  }
  return null;
}

/** Why a chat turn may not leave this lab action to run unattended, or null. A wake shows nobody who may. */
function unattendedProblem(o: RoutineOrigin, action: string): string | null {
  if (o.kind !== 'channel' || (o.sender && !o.wake && holds(o, action))) return null;
  return o.sender ? closedTo(action, verdictOf(o, action)!.who) : `This turn does not show a person who may do this (${action}). Nothing was changed. Ask whoever wants it to send that request in a message of its own.`;
}

/** A routine's precheck runs its script unattended, so putting one of the lab's own scripts there takes the right to that action. */
function precheckProblem(o: RoutineOrigin, dotted: string, value: string): string | null {
  const actions = Object.entries(access().policy.skill_actions);
  if (!actions.length || o.kind !== 'channel') return null;
  const leaf = /\.precheck$/.test(dotted);
  if (leaf && (value === '--value-stdin' || /\$[\w({]|`/.test(value))) return 'Write the script\'s path in the command itself and run it again. Nothing was changed.';
  let parsed: Json = value;
  try { parsed = JSON.parse(value); } catch { /* a bare path */ }
  const pins = require('./lib/script-pins') as typeof import('./lib/script-pins');
  const key = (script: unknown) => typeof script === 'string' && script.trim() ? pins.pinKey(hermitDir(), stripQuotes(script)) : null;
  const current = currentRoutines();
  for (const entry of leaf ? [{ precheck: parsed }] : Array.isArray(parsed) ? parsed : [parsed]) {
    const wanted = key(entry?.precheck);
    const at = /^\w+\.(\d+)/.exec(dotted)?.[1];
    // One that was there before is no new use of it.
    if (wanted === null || wanted === key((at === undefined ? current.find(item => item?.id === entry.id) : current[Number(at)])?.precheck)) continue;
    for (const [script, action] of actions) {
      const problem = key(script) === wanted ? unattendedProblem(o, `skill:${action}`) : null;
      if (problem) return problem;
    }
  }
  return null;
}

/** The same for a watch that is on: its check runs again and again with nobody asking. */
function watchedProblem(o: RoutineOrigin, dotted: string, verb: string, value: string): string | null {
  const { config, policy } = access();
  if (!Object.keys(policy.skill_actions).length || o.kind !== 'channel' || verb === 'unset') return null;
  const [, at, field] = /^monitors(?:\.(\d+))?(?:\.(\w+))?$/.exec(dotted) ?? [];
  const current: Json[] = Array.isArray(config?.monitors) ? config.monitors : [];
  let parsed: Json = value;
  try { parsed = JSON.parse(value); } catch { /* a bare word */ }
  const entries: Json[] = field ? [{ ...current[Number(at)], [field]: parsed }] : Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of entries) {
    // One that was on before is no new use of it.
    const prior = at !== undefined ? current[Number(at)] : verb === 'append' ? undefined : current.find(item => item?.id === entry?.id);
    if (typeof entry?.command !== 'string' || entry.enabled === false || (prior && prior.enabled !== false && prior.command === entry.command)) continue;
    for (const action of labActions(shellRuns(entry.command), policy)) {
      const problem = unattendedProblem(o, action);
      if (problem) return problem;
    }
  }
  return null;
}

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
  if (key === null) return UNLINKED;
  return isKey(key) ? { kind: 'channel', key, proven: !joined && creatorsStand(owners, config), wake: true } : { kind: 'unknown' };
}

/** An earlier turn's origin as read from a later one: not the typed turn itself, and a prompt that joined unproves a chat. */
function handedBack(origin: RoutineOrigin, joined: boolean): RoutineOrigin {
  if (origin.kind === 'terminal') return UNLINKED;
  return origin.kind === 'channel' ? { ...origin, proven: origin.proven && !joined, wake: true } : origin;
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
  if (!prompt.boundaryFound) return { kind: 'unknown' };
  const env = parseChannelEnvelope(prompt.text, config);
  if (env) {
    if (!admitted(config, env.sourceKey, env.userId)) return { kind: 'unknown' };
    return { kind: 'channel', key: conversationKey(env.sourceKey, env.chatId, env.thread),
      sender: { ...senderOf(env), alone: !prompt.joined },
      // A display name is sender-chosen, so the ID that sent it rides along.
      requester: env.userName ? clip(safeForLLM(env.userName).trim(), 100) : undefined,
      proven: !prompt.joined };
  }
  if (prompt.typed) return { kind: 'terminal', proven: !prompt.joined };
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
    const armed = request.boundaryFound ? originAt(lines, request, config, hops, last) ?? (last ? UNLINKED : null) : null;
    return armed && handedBack(armed.kind === 'channel' ? { ...armed, watched: true } : armed, prompt.joined);
  }
  let opener: Json;
  try { opener = JSON.parse(lines[prompt.index]); } catch {}
  const owners = wakeOwners(prompt.text, opener);
  // An event is from one of the plugin's own monitors only when the wider read finds no call that armed it either.
  if (notice === 'event' && !last) return null;
  if (owners) return wakeOrigin(owners, config, prompt.joined);
  if (notice !== 'completion') return UNLINKED;
  // A starting call not in `lines` may be that Monitor's, so the wider read looks before the limit applies.
  if (hops === 0) return tool === null ? null : UNLINKED;
  const at = dispatchIndex(lines, prompt);
  const earlier = at === null ? null : turnPromptText(lines, at);
  if (!earlier?.boundaryFound) return null;
  const origin = originAt(lines, earlier, config, hops - 1, last);
  return origin && handedBack(origin, prompt.joined);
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
    if (!tPath) return { kind: 'unknown' };
    const { lines, prompt } = currentTurn(tPath);
    if (!prompt.boundaryFound) return { kind: 'unknown' };
    const config = readConfigOrNull(hermitDir());
    // A dispatch older than the tail is looked for once more at the cap, as readTurn does for a boundary.
    const origin = originAt(lines, prompt, config, DISPATCH_HOPS);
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
    return { kind: 'unknown' };
  }
}

export type ApprovalTurn = { kind: 'typed' | 'admin_chat' | 'other'; channel: boolean; conversation?: string; command?: string; args?: string };

function isLaunchPrompt(text: string, launch: unknown): boolean {
  if (typeof launch !== 'string' || !launch) return false;
  if (text === launch) return true;
  const command = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(launch);
  if (!command) return false;
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim().replace(/^\//, '');
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? '';
  return name === command[1] && args === (command[2] ?? '').trim();
}

/** Approval provenance follows only the latest prompt, never an earlier eligible sender. */
export function approvalTurn(payload: Json, dir = hermitDir()): ApprovalTurn {
  const other: ApprovalTurn = { kind: 'other', channel: false };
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
      const conversation = conversationKey(envelope.sourceKey, envelope.chatId, envelope.thread);
      const console = approvalConsole(dir, config);
      // A peer can post a forged envelope; only a real channel delivery counts.
      const approver = origin?.kind === 'channel' && isApprover(console, envelope.sourceKey, envelope.userId);
      // `approval_chats: "console"` keeps the prompt in the console's own top level; by
      // default an approver's own message in any chat on the console's channel can raise it.
      const admin = approver && (config?.approval_chats !== 'console'
        || (!envelope.thread && envelope.chatId === console!.chat));
      return { kind: admin && !background ? 'admin_chat' : 'other', channel: true, conversation };
    }
    const runtime = JSON.parse(fs.readFileSync(path.join(dir, 'state/runtime.json'), 'utf8'));
    if (origin?.kind !== 'human' || background || isLaunchPrompt(text, runtime.launch_prompt)) return other;
    const parsed = /^<command-message>[^<]*<\/command-message>\n<command-name>\/([^<\s]+)<\/command-name>(?:\n<command-args>([\s\S]*?)<\/command-args>)?/.exec(text);
    const command = parsed?.[1];
    const args = command ? (parsed?.[2]?.trim() ?? '') : undefined;
    return { kind: 'typed', channel: false, command, args };
  } catch { return other; }
}

type SenderClaim = { key: string; user: string };
type TurnSender = SenderClaim & { sender: Sender };

function turnChannelSenders(payload: Json): TurnSender[] | null {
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

/** What stands before the program a command runs: assignments, wrappers and interpreters, with their flags. */
const RUNNERS = /^(?:\w+=[\s\S]*|-\S*|(?:\S*\/)?(?:bash|sh|dash|zsh|bun|uv|run|node|deno|python[\d.]*|perl|ruby|php|env|exec|nohup|time|timeout|nice|sudo|command|source|xargs|setsid)|\.|\d*\.?\d+[smhd]?|[{!]|then|do|else|elif|if|while|until)$/;
/** The flags of each wrapper whose value is a word of its own: `timeout -s KILL`, but not `sudo -n`. */
const RUNNER_VALUES = new Map([
  ['timeout', /^(?:-[sk]|--signal|--kill-after)$/], ['sudo', /^(?:-[ugpCDRrTtU]|--user|--group)$/], ['nice', /^(?:-n|--adjustment)$/],
  ['env', /^(?:-[uC]|--unset|--chdir)$/], ['xargs', /^-[IndaLPsE]$/],
]);

/** The programs whose `-c` takes a command to run. */
const TAKES_COMMAND = /^(?:\S*\/)?(?:(?:ba|z|da|k)?sh|su|flock|script)$/;

const unquoted = (word: string): string => word.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
  (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped);

/** The words of each simple command, as the shell splits and unquotes them, with those of quoted text a shell runs or a substitution holds. */
function simpleCommands(text: string, depth = 0, shell = RUNS_SHELL_TEXT.test(text.replace(/[\w-]\.sh\b/g, ''))): string[][] {
  const source = text.replace(/\\\n|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|`|(?<![^\s;&|()])#[^\n]*/g,
    part => part === '\\\n' ? ' ' : part === '`' ? ';' : part[0] === '#' ? '' : part);
  const found: string[][] = [[]];
  const nested: string[][] = [];
  let end = 0;
  for (const [piece, , , , separator, word] of source.matchAll(SHELL_PIECES)) {
    end += piece.length;
    if (separator) found.push([]);
    if (!word) continue;
    const words = found.at(-1)!;
    const bare = unquoted(word);
    // A shell's `-c` takes a command; `grep -c` counts. Text piped or passed to a shell counts wherever it is quoted.
    const last = words.at(-1) ?? '';
    const runs = last === 'eval' || (/^-\w*c$/.test(last) && words.some(before => TAKES_COMMAND.test(before)));
    const spliced = COMMAND_SUBSTITUTION.test(word.replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g, part => part[0] === "'" ? '' : part));
    if (depth < 3 && (runs || spliced || (shell && /\s/.test(bare)))) nested.push(...simpleCommands(bare, depth + 1, shell));
    words.push(bare);
  }
  // A quote left open: the words are not known, so every one of them counts.
  if (end !== source.length) return source.replace(/['"\\]/g, '').split(/[\n;&|()]/).map(part => part.trim().split(/\s+/));
  return [...found, ...nested];
}

type ShellRun = { program: string; calls: { name: string; args: string[] }[] };

/** The program each simple command runs, and the hermitd script it calls with its arguments, whichever launcher it goes through. */
function shellRuns(text: string, depth = 0): ShellRun[] {
  return simpleCommands(text).flatMap((words): ShellRun[] => {
    let at = 0;
    let values: RegExp | undefined;
    while (at < words.length && RUNNERS.test(words[at])) {
      values = RUNNER_VALUES.get(path.posix.basename(words[at])) ?? values;
      at += values?.test(words[at]) ? 2 : 1;
    }
    if (at >= words.length) return [];
    // A launcher runs its script whatever stands before it (`find -exec`, `flock`); a script of its own counts under a `scripts` folder, or by its bare file name.
    const calls = words.flatMap((word, i) => {
      const name = path.posix.basename(word).replace(/\.ts$/, '');
      const call = (from: number) => words.length > from ? [{ name: words[from], args: words.slice(from + 1) }] : [];
      if (name === 'hermitd-run' || name === 'hermitd-exec.sh') return call(i + 1);
      // `hermitd run [agent] <script>`
      if ((name === 'hermitd' || name === 'hermitd-cli') && words[i + 1] === 'run') return [...call(i + 2), ...call(i + 3)];
      return (i === at && /^(?:[^\n]*\/)?scripts\/[^/]+$|^[^/]+\.ts$/.test(word)) || (i > at && /\/scripts\/[\w-]+(?:\.ts)?$/.test(word) && /^(?:\S*\/)?(?:bun|run)$/.test(words[i - 1])) ? [{ name, args: words.slice(i + 1) }] : [];
    });
    // A watch runs the check it is given.
    const checks = calls.flatMap(({ name: called, args }) => depth < 3 && called === 'watch-poll' && args.includes('--') ? shellRuns(args.slice(args.indexOf('--') + 1).join(' '), depth + 1) : []);
    return [{ program: path.posix.normalize(words[at]), calls }, ...checks];
  });
}

/** Text in a quoted heredoc is data, unless a substitution could splice it back in. */
function runText(command: string): string {
  const blanked = literalShellText(command);
  return COMMAND_SUBSTITUTION.test(blanked) ? command : blanked;
}

/** The lab's own actions a command does: a script registered in `skill_actions`, through `access <dir> run <action>` or by its own path. */
function labActions(runs: ShellRun[], policy: AccessPolicy): string[] {
  const lab = Object.entries(policy.skill_actions);
  return runs.flatMap(({ program, calls }) => [
    ...calls.filter(({ name, args }) => name === 'access' && args[1] === 'run').map(({ args }) => `skill:${args[2] ?? ''}`),
    ...lab.filter(([script]) => program === script || script.endsWith(`/${program}`) || program.endsWith(`/${script}`)).map(([, action]) => `skill:${action}`),
  ]);
}

/**
 * Why this command may not run for whoever asked, when it does what a chat action covers: the saved model or
 * effort, a queued harness command, or a script the lab registered in `skill_actions`, called through `access run` or by its own path.
 * A person at the terminal always may. A turn that cannot show one admitted person asking may not.
 */
function actionRefusal(command: string, settingsText: string, origin: () => RoutineOrigin, joined: () => boolean): string | null {
  const wanted = new Set<string>();
  // Writing the saved model or effort is the change `!model` and `!effort` make.
  for (const [, verb, target = ''] of settingsText.includes('model') || settingsText.includes('effort') || /['"\\]/.test(settingsText)
    ? unspliced(withoutReads(settingsText)).matchAll(SETTINGS_EDIT_WORDS) : []) {
    const [plainVerb, name] = [verb, target].map(word => word.replace(/['"\\]/g, ''));
    if (WRITE_VERBS.has(plainVerb) && /^(?:model|effort)$/.test(resolveTarget(plainVerb, name))) wanted.add(resolveTarget(plainVerb, name));
  }
  const config = readConfigOrNull(hermitDir());
  const policy = accessPolicy(config);
  if (Object.keys(policy.skill_actions).length || /access|harness-request/.test(command.replace(/['"\\]/g, ''))) {
    const runs = shellRuns(runText(command));
    // `harness-request <command> [--then <command>]` queues what the chat commands of those names do.
    for (const { name, args } of runs.flatMap(run => run.calls)) {
      if (name === 'harness-request') for (const arg of args) if (arg.startsWith('/') && ACTIONS.has(commandAction(arg.slice(1)))) wanted.add(commandAction(arg.slice(1)));
    }
    for (const action of labActions(runs, policy)) wanted.add(action);
  }
  if (!wanted.size) return null;
  const o = origin();
  for (const action of wanted) {
    // The agent's own upkeep may change the model or effort; a lab's script always needs a person.
    if (o.kind === 'terminal' && (o.proven || (!action.startsWith('skill:') && !joined()))) continue;
    if (o.kind === 'channel' && o.sender && !o.wake && o.proven) {
      const { allowed, who } = may(config, policy, o.sender, action);
      if (allowed) continue;
      return `This sender may not do this (${action}). ${who.includes('host') ? 'Only the owner can, on the host.' : `Open to: ${who.join(', ')}.`} Tell them in one line, in their language.`;
    }
    return `This turn does not show one person asking for this (${action}), so it did not run. Ask whoever wants it to send that request in a message of its own.`;
  }
  return null;
}

/** `routines`, or one routine and any of its fields: `routines.<n>[.<field>]`. */
const ROUTINE_PATH = /^routines(?:\.(\d+)(?:\..+)?)?$/;

/**
 * The parent chat id of a Discord thread, else null. A Discord thread arrives under
 * its own chat id; the prompt stage cached its parent on arrival. Cache-only, so the
 * gate stays synchronous; a missing or errored entry is not a thread.
 */
function discordThreadParent(key: string): string | null {
  const { source, chat } = parseKey(key);
  if (source !== 'discord' || key.slice(source.length + 1) !== chat) return null;
  const cached = cachedChat(hermitDir(), chat);
  const parent = isThreadChannelType(cached) ? cached?.parent_id : null;
  return parent || null;
}

/** Does a saved chat own the asking conversation? A Discord thread counts as a thread of its parent. */
function ownsChat(saved: unknown, asking: string | null): boolean {
  if (coversChat(saved, asking)) return true;
  const parent = asking === null ? null : discordThreadParent(asking);
  return parent !== null && coversChat(saved, `${parseKey(asking!).source}:${parent}`);
}

/** Is `key` a chat where a change of the agent's own work needs no extra prompt, or a thread of one? A place, never a right. */
function operatorChat(key: string): boolean {
  const { config, policy } = access();
  const { source } = parseKey(key);
  if (membersOnly(config, source)) return false;
  const chats = policy.record.approval_locations;
  // Matched against the id as recorded, since a chat id may itself hold a `~`.
  if (chats.some(chat => key === chat || key.startsWith(`${chat}~`))) return true;
  const parent = discordThreadParent(key);
  return parent !== null && chats.includes(`${source}:${parent}`);
}

/** Routine fields that pick what a run pays for; `!model` and `!effort` are operator commands too. */
const MEMBER_ASK_FIELDS = ['model', 'effort'];

/**
 * Does a member's write reach past the chat they are in? A chat's standing work
 * belongs to the chat, so an admitted member there, or in one of its threads, creates,
 * edits, retimes, enables, disables and removes one routine bound to it. Asks for a
 * whole-array write, a routine with no chat or another chat's, moving or clearing a
 * binding, renaming a routine in place (fires, pauses and history find a routine by
 * id), and setting `model` or `effort`. The scope rules ask on their
 * own; the binding rule already asks for an entry that takes another chat's id.
 * `dotted` is the routine's index path, an append already resolved to it.
 */
function memberRoutineWriteAsks(dotted: string, verb: string, value: string, asking: string): boolean {
  const m = /^routines\.(\d+)(?:\.([^.]+))?/.exec(dotted);
  if (!m) return true;
  const routines = currentRoutines();
  const index = Number(m[1]);
  const prior = routines[index];
  const field = m[2];
  if (field === undefined && verb === 'unset') return !prior || !ownsChat(prior.chat, asking);
  if (field !== undefined) {
    if (!prior || !ownsChat(prior.chat, asking) || field === 'chat' || field === 'id') return true;
    return MEMBER_ASK_FIELDS.includes(field) && verb !== 'unset' && value !== 'none' && value !== 'clear';
  }
  if (verb !== 'set' && verb !== 'append') return true;
  let entry: Json;
  try { entry = JSON.parse(value); } catch { return true; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !entry.id) return true;
  if (MEMBER_ASK_FIELDS.some(f => entry[f] != null && entry[f] !== prior?.[f])) return true;
  if (!prior) return index !== routines.length || !ownsChat(entry.chat, asking);
  return !ownsChat(prior.chat, asking) || entry.chat !== prior.chat;
}

/**
 * From a channel turn, does this write reach a routine the asking chat does not
 * own? A chat changes only the routines bound to it. Routines with no `chat` are
 * the operator's and change silently only from the home or maintainer chat; so
 * does a whole-array write, which can touch any routine. Appending at the first
 * free index reaches no existing routine. The origin rule (originAsks) asks separately for unknown origins and members.
 */
function routineScopeAsks(dotted: string, turn: () => string | null): boolean {
  const m = ROUTINE_PATH.exec(dotted);
  if (!m) return false;
  const asking = turn();
  if (asking === null) return false;
  if (m[1] === undefined) return !operatorChat(asking);
  const routine = currentRoutines()[Number(m[1])];
  if (!routine) return false;
  const owner = routine.chat ?? null;
  return owner === null ? !operatorChat(asking) : !ownsChat(owner, asking);
}

/** A routines container write that binds a chat. An opaque value asks, as a legible one could. */
function routinesWriteAsks(value: string, turn: () => string | null): boolean {
  const next = parseRoutineWrite(value);
  return !next || chatBindingChanged(next, currentRoutines(), turn);
}

/** `script-save <sub> [<target>]`, the reviewed write of a gate or send script. */
const SCRIPT_SAVE = /\bscript-save(?:\.ts)?["']?\s+([a-z-]+)(?:[ \t]+('[^']*'|"[^"]*"|[^\s;&|<>]+))?/g;

/** `proposal.ts routine`, which upserts one routine by id from a heredoc entry. */
const PROPOSAL_ROUTINE = /proposal(?:\.ts)?["']?\s+routine\b/g;
const HEREDOC_BODY = /^[^\n]*<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?:\n|$)/;

/**
 * An accepted routine proposal is a routine write like any other, so it gets the
 * same origin, binding and scope rules at the index it lands on. An
 * entry the hook cannot read asks, as an opaque write does.
 */
function proposalRoutineAsks(
  rest: string, turn: () => string | null, originAsks: (dotted: string, verb: string, value: string, lone: boolean) => boolean,
): string | null {
  const body = HEREDOC_BODY.exec(rest)?.[3];
  const entry = body === undefined ? null : parseRoutineWrite(body);
  if (!entry || entry.length !== 1) return 'routines';
  const current = currentRoutines();
  const index = current.findIndex(r => r && r.id === entry[0].id);
  const dotted = `routines.${index >= 0 ? index : current.length}`;
  // An upsert finds its routine by id, so no earlier write can shift what it reaches.
  return originAsks(dotted, 'set', body!, true)
    || chatBindingChanged(entry, current, turn) || routineScopeAsks(dotted, turn) ? dotted : null;
}

/** `set routines.<n>.chat <value>`, judged against that routine as it stands on disk. */
function chatLeafChanged(dotted: string, value: string, turn: () => string | null): boolean {
  if (value === 'none' || value === 'clear') return false;
  const routine = currentRoutines()[Number(ROUTINE_CHAT_LEAF.exec(dotted)![1])];
  if (!routine) return true;
  let chat: Json;
  try {
    chat = JSON.parse(value);
  } catch {
    chat = value;
  }
  return chatBindingChanged([{ ...routine, chat }], [routine], turn);
}

/**
 * `apply-known`'s registry arg name resolved to its dotted config path; every
 * other verb's target is already dotted and passes through so ASK_PATH matches.
 */
function resolveTarget(verb: string, target: string): string {
  return verb === 'apply-known' ? (byArg(target)?.path ?? target) : target;
}

export { PROTECTED_FILES };
// A nested file's directory is optional so `$STATE/<basename>` matches the way
// `$DIR/config.json` does: the hook cannot tell which directory a variable names.
const PROTECTED_FILE_ALT = PROTECTED_FILES
  .map((n) => n.replace(/\./g, String.raw`\.`).replace(/^(.+\/)/, '(?:$1)?'))
  .concat(PROTECTED_FOLDERS.map(folder => String.raw`${folder.slice(0, -1)}(?:\/[^\s"']*)?(?![\w.-])`))
  .join('|');

function targetsConfigFile(p: string): string | undefined {
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  return PROTECTED_FOLDERS.find((folder) => normalized.includes(`.hermit/${folder}`))
    ?? PROTECTED_FILES.find((name) => normalized.endsWith(`.hermit/${name}`));
}

type ConfigScript = { path: string; setting: string; display: string };

function configScripts(): ConfigScript[] {
  const dir = hermitDir();
  const config = readConfigOrNull(dir);
  if (!config) return [];
  let root: string;
  try { root = fs.realpathSync(path.dirname(dir)); } catch { return []; }
  const scripts: ConfigScript[] = [];
  for (const script of Object.keys(accessPolicy(config).skill_actions)) {
    scripts.push({ path: resolvedTarget(script, root), setting: 'skill_actions', display: script });
  }
  if (Array.isArray(config.monitors)) {
    config.monitors.forEach((monitor: Json, index: number) => {
      if (typeof monitor?.command !== 'string') return;
      for (const word of monitor.command.split(/\s+/)) {
        if (!word) continue;
        const expanded = stripQuotes(word).replaceAll('${CLAUDE_PROJECT_DIR}', root)
          .replaceAll('${CLAUDE_PLUGIN_ROOT}', call.pluginRoot ?? process.env.CLAUDE_PLUGIN_ROOT ?? path.resolve(import.meta.dir, '..'));
        try {
          const real = fs.realpathSync(path.resolve(root, expanded));
          if (real.startsWith(root + path.sep) && fs.statSync(real).isFile()) {
            scripts.push({ path: real, setting: `monitors[${index}].command`, display: word });
          }
        } catch { /* Not an existing project file. */ }
      }
    });
  }
  return scripts;
}

function resolvedTarget(target: string, cwd: string): string {
  const absolute = path.resolve(cwd, target);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(resolvedTarget(parent, cwd), path.basename(absolute));
  }
}

function scriptWriteLabel(target: string, cwd: string, scripts: ConfigScript[]): string | undefined {
  const real = resolvedTarget(target, cwd);
  const script = scripts.find(entry => entry.path === real);
  return script && `script run by ${script.setting} (${script.display})`;
}

// A pin can serve several command names. Every audience must belong to this chat.
function commandOwnersAsk(config: Json, dir: string, key: string, asking: string, sender: Sender | undefined): boolean {
  const pins = require('./lib/script-pins') as typeof import('./lib/script-pins');
  const policy = accessPolicy(config);
  for (const [name, entry] of Object.entries(chatCommands(config))) {
    if (typeof entry?.script !== 'string' || pins.pinKey(dir, entry.script) !== key) continue;
    if (policy.state !== 'legacy') {
      const action = `command:${name}`;
      const chats = Object.keys(policy.chat_grants).filter(chat => Object.hasOwn(policy.chat_grants[chat], action));
      if ((policy.grants[action] ?? []).some(item => item !== 'operators') || [...policy.locked].some(rule => rule === action || rule.endsWith(` ${action}`))
        || !chats.length || chats.some(chat => !ownsChat(chat, asking)) || !sender || !may(config, policy, sender, action).allowed) return true;
      continue;
    }
    const allow = entry.allow;
    if (!Array.isArray(allow)) return true;
    const bindings = allow.filter(item => item !== 'operators');
    if (!bindings.length || bindings.some(item => !isChatCommandAllow(item)
      || !item.startsWith('chat:') || !ownsChat(item.slice(5), asking))) return true;
  }
  return false;
}

/**
 * The routines array as it stands on disk, for the value-aware routine rules.
 * An unreadable config yields an empty baseline, which makes every routine in
 * the incoming write look new: the strict direction.
 */
function currentRoutines(): Json[] {
  let config: Json = null;
  try {
    config = readConfigOrNull(hermitDir());
  } catch {
    config = null;
  }
  const routines = config?.routines;
  return Array.isArray(routines) ? routines : [];
}

function watchShape(entry: Json): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)
    || typeof entry.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(entry.id)
    || typeof entry.command !== 'string') return false;
  const command = /^\.hermit\/bin\/hermitd-run watch-poll ([a-z0-9][a-z0-9-]*)(?: --every \S+)?(?: --timeout \S+)? -- (\S[\s\S]*)$/.exec(entry.command);
  return command !== null && command[1] === entry.id;
}

const WATCH_EDIT_PREFIX = /^(?:\.hermit\/bin\/hermitd-run settings-edit|bun (?:\/[^\s'"]+|[^\s'"]+)\/scripts\/settings-edit\.ts) \.hermit\/config\.json /;

/**
 * A single-quoted-tag heredoc feeding `--value-stdin`: the shell passes its body unchanged.
 * Stricter than HEREDOC_BODY on purpose: a silent write needs a quoted tag and nothing after it.
 */
const STDIN_ENTRY = /^append monitors --value-stdin <<'([A-Za-z_]\w*)'\n([\s\S]*)\n\1\n?$/;

/** A heredoc that directly follows a `--value-stdin` token, for the prompt label only. */
const STDIN_HEREDOC = /^[ \t]*<<[ \t]*(['"]?)([A-Za-z_]\w*)\1[ \t]*\n([\s\S]*?)\n\2(?:\n|$)/;

/**
 * The JSON text of an appended watch entry when the call is exactly one
 * single-quoted argument or one quoted heredoc on stdin, else null. A body
 * holding its own terminator line would end the heredoc early and run the rest.
 */
function watchEntryText(tail: string, token: string): string | null {
  if (/^'[^']*'$/.test(token)) return tail === `append monitors ${token}` ? token.slice(1, -1) : null;
  const heredoc = STDIN_ENTRY.exec(tail);
  if (!heredoc || heredoc[2].split('\n').includes(heredoc[1])) return null;
  return heredoc[2];
}

/**
 * The right a watch write takes: `watch` for one watch of the asking chat, added off, stopped or removed, else
 * `watch_global`. `plain` says it is a literal, isolated settings-edit call on a watch this turn may reach, the only
 * kind that can apply without a prompt.
 */
function watchWrite(command: string, verb: string, dotted: string, token: string, origin: RoutineOrigin): { right: string; plain: boolean } {
  const wider = { right: 'watch_global', plain: false };
  const own = { right: 'watch', plain: true };
  const match = WATCH_EDIT_PREFIX.exec(command);
  if (!match || origin.kind === 'unknown') return wider;
  const tail = command.slice(match[0].length);
  const config = readConfigOrNull(hermitDir());
  if (!config || (config.monitors !== undefined && !Array.isArray(config.monitors))) return wider;
  const monitors: Json[] = config.monitors ?? [];
  const inChat = (chat: unknown) => origin.kind === 'channel' && ownsChat(chat, origin.key);
  const owning = (entry: Json) => entry.chat == null
    ? origin.kind === 'terminal' || operatorChat(origin.key)
    : inChat(entry.chat);

  if (verb === 'append' && dotted === 'monitors') {
    const text = watchEntryText(tail, token);
    if (text === null) return wider;
    let entry: Json;
    try { entry = JSON.parse(text); } catch { return wider; }
    if (!watchShape(entry) || typeof entry.description !== 'string'
      || (entry.chat !== undefined && typeof entry.chat !== 'string')
      || monitors.some(item => item?.id === entry.id)) return wider;
    if (entry.enabled === false && inChat(entry.chat)) return own;
    return { right: 'watch_global', plain: entry.enabled === true && owning(entry) };
  }
  const indexed = /^monitors\.(0|[1-9]\d*)(?:\.enabled)?$/.exec(dotted);
  if (!indexed) return wider;
  const entry = monitors[Number(indexed[1])];
  if (!entry || !owning(entry)) return wider;
  if (verb === 'unset' && dotted === `monitors.${indexed[1]}`) return { ...own, plain: tail === `unset ${dotted}` };
  if (verb !== 'set' || dotted !== `monitors.${indexed[1]}.enabled`) return wider;
  if (tail === `set ${dotted} false`) return own;
  return { right: 'watch_global', plain: tail === `set ${dotted} true` && watchShape(entry) };
}

/** A watch write that applies without a prompt: auto mode, a plain call, and one person shown to have asked who has the right. */
function silentWatchWrite(command: string, verb: string, dotted: string, token: string, mode: string, origin: RoutineOrigin): boolean {
  const { right, plain } = watchWrite(command, verb, dotted, token, origin);
  need(origin, right === 'watch' ? ['watch', 'watch_global'] : ['watch_global']);
  if (mode !== 'auto' || !plain || origin.kind === 'unknown' || !origin.proven) return false;
  if (origin.kind === 'terminal') return true;
  // A chat's own watch or fire carries the chat; a monitor the agent armed never turns another watch on.
  if (right === 'watch') return !origin.sender || originMay(origin, 'watch') || originMay(origin, 'watch_global');
  return !origin.watched && originMay(origin, 'watch_global');
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, '');
}

/**
 * Display stand-in for a credential value: what it became, never what it was.
 * The same two words as the audit ledger's marker (`presence` in
 * lib/config-audit.ts, keyed on the on-disk null) so a settings-history line and
 * a permission prompt read alike; `none` and `clear` are settings-edit's
 * spellings for a null write.
 */
function presenceOf(value: string): string {
  const v = stripQuotes(value);
  return v === '' || v === 'none' || v === 'clear' ? '[cleared]' : '[set]';
}

/**
 * A bare integer is not a credential, and the env knobs this plugin
 * documents (`MAX_THINKING_TOKENS`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`) are all
 * integers. Withholding those would cost the operator the only thing the ask is
 * for (`=[set]` reads identically for `20000` and `200`) and buy nothing, since
 * the redaction exists to keep secrets out of the chat, not numbers.
 */
const BARE_INTEGER = /^\d+$/;

/**
 * What the operator is shown for one write, with any value config-audit refuses
 * to log withheld.
 *
 * A container write (`set env '{"A":"x"}'`) is expanded to one marker per key it
 * sets: redacting it whole yields a bare `env=[set]`, which names no key at all.
 */
function displayFor(dotted: string, value: string): string {
  if (!isSecretPath(dotted)) return `${dotted}=${value}`;
  const bare = stripQuotes(value);
  if (BARE_INTEGER.test(bare)) return `${dotted}=${bare}`;
  let parsed: Json;
  try {
    parsed = JSON.parse(bare);
  } catch {
    return `${dotted}=${presenceOf(value)}`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return `${dotted}=${presenceOf(value)}`;
  }
  const keys = Object.keys(parsed);
  if (keys.length === 0) return `${dotted}=[cleared]`;
  return keys.map((k) => `${dotted}.${k}=${presenceOf(String(parsed[k] ?? ''))}`).join(', ');
}

/** Opens the reason for answering, closing or dismissing a task as the operator. */
const ADMIN_DECISION = 'Admin decision:';

/** What opens a turn with no person behind it, as Claude Code stamps it. */
const WAKE_STAMPS = ['task-notification', 'peer', 'plugin'];

/**
 * Did something other than a person open this turn? Only proof counts: an opener with an
 * unknown stamp or none, or one this hook cannot read, may be a person and keeps the native
 * prompt. A routine's own line is proof without a stamp, since a cron prompt has none.
 */
function openedByNobody(payload: Json): boolean {
  try {
    const { lines, prompt } = currentTurn(transcriptPath(payload)!);
    if (!prompt.boundaryFound) return false;
    const opener = JSON.parse(lines[prompt.index]);
    const stamp = opener.origin?.kind;
    if (stamp === undefined) return !!wakeOwners(prompt.text, opener)?.routines.length;
    if (stamp !== 'human') return WAKE_STAMPS.includes(stamp);
    const runtime = JSON.parse(fs.readFileSync(path.join(hermitDir(), 'state/runtime.json'), 'utf8'));
    if (!isLaunchPrompt(prompt.text, runtime.launch_prompt)) return false;
    // The same text again after the first prompt since the launch is a person typing it.
    const launchedAt = Date.parse(runtime.launched_at);
    const openedAt = Date.parse(opener.timestamp);
    return !readWideTurn(transcriptPath(payload)!).lines.some(line => {
      try {
        const entry = JSON.parse(line);
        const at = Date.parse(entry.timestamp);
        return entry.type === 'user' && !entry.isMeta && at >= launchedAt && at < openedAt;
      } catch { return false; }
    });
  } catch {
    return false;
  }
}

/** The always-on agent's own session, or a background one. In a session a person opened by hand, they can answer a prompt. */
const unattendedSession = (): boolean => process.env.HERMIT_MANAGED === '1' || !!process.env.CLAUDE_JOB_DIR;

/** The same change gives the same key on every wake: list entries go by id, since their index moves. */
function questionKey(reason: string, config: Json): string {
  const stable = reason.replace(/\b(routines|monitors)\.(\d+)/g, (path, list, n) => {
    const id = config?.[list]?.[Number(n)]?.id;
    return id ? `${list}.${id}` : path;
  });
  return `settings:${sha256(stable).slice(0, 12)}`;
}

/**
 * Why a change that needs approval is refused in a turn nobody started, and how to ask for it:
 * a prompt would hold the whole agent until someone answers. The question is one admin decision
 * on a task record, so `task answer` checks who replies and a later wake finds it already asked.
 */
function unattendedRefusal(payload: Json, reason: string): string {
  const refused = `Refused, nothing in this command ran: ${reason}. No person started this turn, so nobody can approve it here, not even someone who writes while it runs. Do not retry or reword it. `;
  if (agentId(payload) != null) {
    return refused + 'You are a subagent: do not ask anyone. Record the step as deferred when your instructions have a way to, otherwise report the exact change and why it is needed.';
  }
  // The decision has a record already; a question about answering it would be a second one.
  if (reason.startsWith(ADMIN_DECISION)) return refused + 'The task already holds that decision: leave it as it is and open no other question about it.';
  const dir = hermitDir();
  const config = readConfigOrNull(dir);
  const key = questionKey(reason, config);
  const turn = turnConversation(payload);
  // A turn something else joined may be doing that work, which can belong to another chat.
  const several = turn.kind === 'unknown' || (turn.kind === 'channel' && !turn.proven) || currentTurn(transcriptPath(payload)!).prompt.joined;
  const policy = accessPolicy(config);
  const { chats } = destinationsFor(config, policy, 'operator_question');
  // The record names the chat the change came up in, unless that chat is where these questions go. A turn for
  // several chats must name one where a chat's work may be closed to the chat that gets the question.
  const mayBeClosed = !!readAccessRecord(config)?.settings_hold || Object.values(policy.routes).some(route => route.private === true);
  const own = turn.kind === 'channel' && !several ? (chats.some(chat => chat.key === turn.key) ? null : turn.key)
    : several && mayBeClosed ? '<channel:chat id the change belongs to>' : null;
  let earlier = '';
  try {
    const { readTasks } = require('./lib/tasks') as typeof import('./lib/tasks');
    const asked = readTasks(dir).filter(task => task.dedupe_key === key);
    const open = asked.find(task => task.status === 'open');
    const declined = asked.findLast(task => task.closed_reason === 'Answered: no');
    const found = open ?? declined;
    // Its title may tell of another chat's work.
    const name = found && ((found.conversation ?? null) === own ? `${JSON.stringify(clip(safeForLLM(found.title), 200))} (${found.id})` : found.id);
    if (open) earlier = `Already asked and still open: ${name}. For that same change, stop here and do not ask again. For a different one, add a suffix of its own to the dedupe key. `;
    else if (declined) earlier = `An admin already said no to ${name}. For that same change, stop here and do not ask again. Otherwise: `;
  } catch { /* an unreadable record costs only this hint; opening the question reports it */ }

  const decision = '{"purpose":"input","authority":"admin","generation":1,"closes_on":["no"],"resume":"<the exact change to make, in words, not as a command>"}';
  const open = `Save one question for an admin: \`.hermit/bin/hermitd-run task open .hermit --title '<the change and why, as a yes or no question>' --done 'Answered, and the change made or dropped' --requester agent${own ? ` --conversation '${own}'` : ''} --waiting-on admin --dedupe-key '${key}' --decision '${decision}'\`. `;
  const send = `Only if it prints "created":true, run \`.hermit/bin/hermitd-run channel-send .hermit --notice --task <id>\` once with {"maintainer":"<the question with the details>","fallback":"primary"} on stdin. It asks where admin questions go${own ? ' and tells the chat the change came from only that an answer is awaited' : ''}; put the question in no chat yourself. `
    + (chats.length ? '' : 'No chat gets these questions: it waits on the host, where the operator types /hermitd:task-decide <id> yes or no in a terminal or the Claude app. ');
  return refused + earlier + open + send + (several ? 'Do not mention other chats or their events. ' : '') + 'Make the change only in the turn where an admin\'s yes is recorded.';
}

function ask(reason: string): void {
  call.decision ??= { decision: 'ask', reason };
}

/** Agent management scripts, and the typed commands (plus required flag, if any) that may run each. */
const MANAGEMENT_COMMANDS: Record<string, Array<{ command: string; flag?: string }>> = {
  'request-restart': [{ command: 'hermitd:hermit-restart' }, { command: 'hermitd:channel-setup' }],
  'self-update': [{ command: 'hermitd:hermit-update' }],
  'doctor-fix': [{ command: 'hermitd:hermit-doctor', flag: '--fix' }],
};
const MANAGEMENT_NAMES = Object.keys(MANAGEMENT_COMMANDS).join('|');
const MANAGEMENT_MENTION = new RegExp(MANAGEMENT_NAMES);
/** A run of one, not a mention. */
const MANAGEMENT_PREFIX = String.raw`\b(?:bun(?:\s+run)?|hermitd-run|hermitd-exec\.sh|hermitd\s+run(?:\s+\S+)?)\s+\S*\b`;
const MANAGEMENT_RUN = new RegExp(String.raw`${MANAGEMENT_PREFIX}(${MANAGEMENT_NAMES})(?:\.ts)?(?=["'\s]|$)`);
const RC_RUN = new RegExp(String.raw`${MANAGEMENT_PREFIX}rc-server(?:\.ts)?\s+(start|status|stop|cleanup|gc)(?=[\s;&|)]|$)`, 'g');

/** A run of mod-install or mod-remove and its first argument (a mod name or a subcommand). */
const MOD_RUN = /\b(?:bun(?:\s+run)?|hermitd-run|hermitd-exec\.sh|hermitd\s+run(?:\s+\S+)?)\s+\S*\bmod-(install|remove)(?:\.ts)?(?:\s+(\S+))?/g;

/** A step of a sign-in that shows its link or takes its code. */
const MINT_STEP = /\b(?:bun(?:\s+run)?|hermitd-run|hermitd-exec\.sh|hermitd\s+run(?:\s+\S+)?)\s+\S*\bsetup-token-mint(?:\.ts)?\s+(?:start|await-url|submit-code|await-token-and-install|terminal)\b/;

function deny(reason: string): void {
  call.decision ??= { decision: 'deny', reason };
}

/**
 * A shell write that lands on config.json without going through settings-edit:
 * a redirect, `cp`/`mv` with it as the destination (the last argument), `tee`
 * onto it, `sed -i` over it, or `rm`/`unlink`/`mv` taking it away. The path is matched by its
 * `.hermit/config.json` tail, or by a `$`-expanded prefix ending in
 * `config.json`, since the hook cannot resolve the variable.
 */
const fileWritePattern = (prefix: string) => {
  const CONFIG_FILE_PATH = String.raw`${prefix}(?:${PROTECTED_FILE_ALT})(?![\w.-])["']*`;
  return new RegExp(
    String.raw`>&?\s*["']?${CONFIG_FILE_PATH}`
    + String.raw`|\b(?:cp|mv|ln|(?<!\b(?:npm|pnpm|yarn|bun|pip|uv|apt|apt-get|brew|cargo)\s+)install|rsync)\s[^|;&\n]*?\s["']?${CONFIG_FILE_PATH}(?=\s*(?:[|;&<>()#]|\d>|$))`
    + String.raw`|\b(?:tee|truncate|(?:sed|perl)\s+(?:-\S+\s+)*-(?:(?![MI])\w*i\S*|-in-place\S*))\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`
    + String.raw`|\bsed(?=\s[^|;&\n]*?\s(?:-\w*i|--in-place))\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`
    + String.raw`|\bdd\s[^|;&\n]*?\bof=["']?${CONFIG_FILE_PATH}`
    // Copied into the folder under its own name.
    + String.raw`|\b(?:cp|mv|install|rsync)\s[^|;&\n]*?(?<![\w.-])(?:${PROTECTED_FILE_ALT})["']?\s+(?:[^|;&<>\n]*?\s)?["']?(?:[^\s"'|;&]*\/)?\.hermit\/*["']?(?=\s*(?:[|;&<>()#]|\d>|$))`
    // Removing or moving one away counts too: a missing pin store, for one, re-adopts every script as approved.
    + String.raw`|\b(?:rm|unlink|mv)\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`,
    'm',
  );
};
const CONFIG_FILE_WRITE = fileWritePattern(String.raw`(?:\S*\.hermit\/(?:\.?\/)*|\$\S*\/)`);
/** The same writes by bare name, for a command that runs inside `.hermit`. */
const CONFIG_FILE_WRITE_INSIDE = fileWritePattern(String.raw`(?<![\w./-])(?:\.\/+)?`);
const ENTERS_HERMIT = /\b(?:cd|pushd)\s+(?:--\s+)?["']?(?:[^\s"';&|]*\/)?\.hermit\/*["']?\s*(?:[;&|\n)]|$)/g;
/** A `cd` out of the folder, to one whose path does not name `.hermit`. */
const LEAVES = /^(?:cd|pushd)\s+(?:--\s+)?["']?(?![^\s"';&|]*\.hermit)(?:\.\.|\/|~|-(?=\s|$))/;

/** The text from `start` on, up to where a subshell opened before it closes: a `cd` in one ends with it. */
function insideSubshell(text: string, start: number): string {
  const shown = text.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, quoted => quoted.replace(/[()]/g, ' '));
  let depth = 0;
  for (const ch of shown.slice(0, start)) depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
  if (depth <= 0) return text.slice(start);
  for (let i = start, open = 0; i < text.length; i++) {
    if (shown[i] === '(') open++;
    else if (shown[i] === ')' && open-- === 0) return text.slice(start, i);
  }
  return text.slice(start);
}

/** The parts of a command that run inside `.hermit`, where its files go by bare name. */
function insideHermit(text: string, cwd: string): string[] {
  const starts = [...(path.basename(cwd) === '.hermit' ? [0] : []), ...[...text.matchAll(ENTERS_HERMIT)].map(match => match.index + match[0].length)];
  if (starts.length > 20) return [text.slice(starts[0])];
  return starts.map((start) => {
    const rest = insideSubshell(text, start);
    // Only the next `cd` counts, and not one a subshell may undo.
    const next = /\b(?:cd|pushd)\s/.exec(rest);
    return next && !rest.slice(0, next.index).includes('(') && LEAVES.test(rest.slice(next.index)) ? rest.slice(0, next.index) : rest;
  });
}

/** Programs that only read the files they name. */
const READS = /^(?:rg|[ef]?grep|ag|cat|head|tail|less|wc|jq|diff|ls|stat)$/;
/** One word as the shell pairs its quotes and escapes, then a redirect, the end of a simple command, or space. */
const SHELL_PIECE = String.raw`(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s;&|<>()'"\\])+`;
const SHELL_PIECES = new RegExp(String.raw`(\d*<<-?|\d*<<<)|((?:\d*|&)>>?[|&]?[ \t]*(?:${SHELL_PIECE})?)|(\d*<&?[ \t]*(?:${SHELL_PIECE})?)|([;&|\n()])|(${SHELL_PIECE})|([^\S\n]+)`, 'gy');

/**
 * The command without the words that write nothing: what a reading program is given, where input is
 * redirected from, and what `rsync` leaves out. Output redirects stay. Text a shell may run is kept whole.
 */
function withoutReads(text: string): string {
  // An apostrophe in a comment pairs with a later quote, so the parts of a commented command are not known.
  if (COMMAND_SUBSTITUTION.test(text) || /(?:^|[\s;&|()])#|\$'/.test(text)) return text;
  let kept = '';
  let end = 0;
  let program: string | null = null;
  let raw = '';
  let part = '';
  let whole = false;
  const close = (separator: string) => { kept += (whole ? raw : part) + separator; program = null; raw = part = ''; whole = false; };
  for (const [piece, heredoc, output, input, separator, word] of text.matchAll(SHELL_PIECES)) {
    end += piece.length;
    if (separator) { close(piece); continue; }
    raw += piece;
    if (word && program === null && !/^\w+=/.test(word)) program = word;
    // `--pre` hands each file to a program of its own.
    if (word?.startsWith('--pre')) whole = true;
    const reading = program !== null && READS.test(program);
    if (output) part += piece.replace(/^(\S*?>)\|/, '$1 ');
    else if (input ? !input.includes('&') : word && reading && word !== program) part += ' ';
    else part += piece;
    if (heredoc && reading) whole = true;
  }
  if (end !== text.length) return text;
  close('');
  kept = kept.replace(new RegExp(String.raw`\s--(?:exclude|include)(?:-from)?[= ]\s*${SHELL_PIECE}`, 'g'), ' ');
  return RUNS_SHELL_TEXT.test(kept) ? text : kept;
}

/** Quote and escape splices inside a word undone (`con''fig.json`, `con\\fig.json`), so a path reads as the shell reads it. */
const unspliced = (text: string) => text.replace(/\\\n/g, ' ').replace(/>\|/g, '> ')
  .replace(/(?<=[\w./])(['"])([\w./-]*)\1|(['"])([\w./-]*)\3(?=[\w./])/g, '$2$4').replace(/\\([\w./-])/g, '$1');

/** One shell word, whatever its quoting. */
const SHELL_WORD = String.raw`(?:'[^']*'|"[^"]*"|\\[^\n]|[^\s;&|<>'"\\])+`;
const WORD_GAP = String.raw`(?:[ \t]|\\\n)+`;
const SETTINGS_EDIT_WORDS = new RegExp(String.raw`settings-edit(?:\.ts)?["']?${WORD_GAP}${SHELL_WORD}${WORD_GAP}(${SHELL_WORD})(?:${WORD_GAP}(${SHELL_WORD}))?`, 'g');

/**
 * The settings a settings-edit call names in a spelling the main reader below does not take: a quoted
 * verb, a spliced or escaped word, a continued line, or arguments that arrive through `xargs`.
 */
function disguisedEdits(text: string): string[] {
  if (!text.replace(/['"\\]/g, '').includes('settings-edit')) return [];
  const found: string[] = [];
  const named = unspliced(withoutReads(text));
  // `xargs` supplies whatever the text does not show, unless the call already names a verb that only reads.
  const fed = /\bxargs\b([^;&|\n]*?)\bsettings-edit(?:\.ts)?["']?(?:\s+[^\s;&|<>]+\s+["']?([a-z-]+))?/.exec(named);
  if (fed && !/^\s+(?:-\S+\s+(?:\d+\s+)?)*(?:rg|[ef]?grep|ag|cat|head|tail|wc|ls|stat)\s/.test(fed[1]) && (!fed[2] || WRITE_VERBS.has(fed[2]))) return ['settings-edit through xargs'];
  for (const [call, verb, target = ''] of named.matchAll(SETTINGS_EDIT_WORDS)) {
    const words = [verb, target].map(word => word.replace(/['"\\]/g, ''));
    if (SHELL_EXPANDS.test(verb) || /[{*?[]/.test(verb)) { found.push('settings-edit with an unreadable verb'); continue; }
    if (!WRITE_VERBS.has(words[0])) continue;
    const plain = verb === words[0] && stripQuotes(target) === words[1] && text.includes(call);
    if (plain) continue;
    const dotted = resolveTarget(words[0], words[1]);
    if (SHELL_EXPANDS.test(target) || ASK_PATH.test(dotted) || ASK_CONTAINER.test(dotted) || /^routines(?:\.|$)/.test(dotted)) found.push(dotted);
  }
  return found;
}

/** Command substitution, which still runs inside double quotes and unquoted-tag heredocs. */
const COMMAND_SUBSTITUTION = /\$\(|`/;
const SETTINGS_SCRIPT_MENTION = /\b(?:channel-access|settings-edit|proposal|script-save)\b/;
/** Text that re-runs quoted or heredoc text as code: a shell, an interpreter, or a command runner. */
const RUNS_SHELL_TEXT = /\b(?:(?:ba|z|da|k|c|tc|a|mk|ya|pw)?sh|fish|eval|source|[gnm]?awk|perl|python[\d.]*|ruby|php|node|deno|tmux|screen|watch|ssh|su|script|parallel|xargs)\b|\bbun\s+(?:-\S+\s+)*(?:(?:-e|--eval|-p|--print)\b|run\s+-(?!\S))|(?:^|[;&|]\s*)\.\s/m;

/** A run of a script whose arguments are ids and flags and whose stdin is message data: it re-runs neither. */
const DATA_SCRIPT_RUN = /^\s*(?:bun\s+(?!-)[^\s'"`<>]*\/|(?:\.hermit\/bin\/)?hermitd-run\s+)(?:channel-send|doctor-check|routines)(?:\.ts)?\s(?![\s\S]*(?:\$\(|`|[<>]\())/;

/**
 * The command with literal text blanked so CONFIG_FILE_WRITE sees only real
 * redirects: `>` inside single quotes, `>` inside double quotes with no command
 * substitution, and heredoc bodies (an unquoted tag keeps a body that substitutes).
 * One left-to-right pass, so a quoted `<<` opens no heredoc and a heredoc body
 * pairs no quotes. A comment pairs no quotes either. An unterminated heredoc, a
 * heredoc tag the scan cannot read exactly, or text a shell would run, keeps the
 * raw command.
 */
function literalShellText(command: string, conservative = true): string {
  let out = '';
  let i = 0;
  let escaped = -1;
  const pending: { tag: string; tabs: boolean; quoted: boolean }[] = [];
  const cuts = [0];
  while (i < command.length) {
    const ch = command[i];
    if (ch === '\\') { out += command.slice(i, i + 2); escaped = i + 1; i += 2; continue; }
    if (ch === '#' && (i === 0 || /[\s;&|()]/.test(command[i - 1]))) {
      const eol = command.indexOf('\n', i);
      const end = eol < 0 ? command.length : eol;
      out += command.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let end = i + 1;
      if (ch === "'" && command[i - 1] === '$' && escaped !== i - 1) {
        // ANSI-C quoting: a backslash escapes the next character, `\'` included.
        while (end < command.length && command[end] !== "'") end += command[end] === '\\' ? 2 : 1;
        if (end >= command.length) end = -1;
      } else if (ch === "'") end = command.indexOf("'", end);
      else {
        while (end < command.length && command[end] !== '"') end += command[end] === '\\' ? 2 : 1;
        if (end >= command.length) end = -1;
      }
      if (end < 0) return command;
      const span = command.slice(i, end + 1);
      out += ch === "'" || !COMMAND_SUBSTITUTION.test(span) ? span.replaceAll('>', ' ') : span;
      i = end + 1;
      continue;
    }
    if (ch === '<' && command[i + 1] === '<' && command[i - 1] !== '<' && command[i + 2] !== '<') {
      // The tag must end where the shell's delimiter word ends (`<<EOF-1`, `<<E"OF"` do not).
      const heredoc = /^<<(-?)\s*(['"]?)([A-Za-z_]\w*)\2(?![^\s;&|<>()])/.exec(command.slice(i));
      if (!heredoc) return command;
      pending.push({ tag: heredoc[3], tabs: heredoc[1] === '-', quoted: heredoc[2] !== '' });
      out += heredoc[0];
      i += heredoc[0].length;
      continue;
    }
    out += ch;
    i++;
    if (/[;&|\n()]/.test(ch)) cuts.push(out.length);
    if (ch !== '\n') continue;
    for (const { tag, tabs, quoted } of pending.splice(0)) {
      const close = new RegExp(`^${tabs ? String.raw`\t*` : ''}${tag}$`, 'm').exec(command.slice(i));
      if (!close) return command;
      const body = command.slice(i, i + close.index);
      out += (quoted || !COMMAND_SUBSTITUTION.test(body) ? body.replace(/[^\n]/g, ' ') : body) + close[0];
      i += close.index + close[0].length;
    }
  }
  if (!conservative || !RUNS_SHELL_TEXT.test(out)) return out;
  // A runner name among a data script's arguments (`--watch`, `script-pins`, `node-health`) re-runs nothing.
  // Cuts fall only on unquoted separators, so quoted text cannot open a segment.
  const scanned = cuts.map((start, n) => out.slice(start, cuts[n + 1]))
    .map(part => DATA_SCRIPT_RUN.test(part) ? part.replace(/[^\n;&|]/g, ' ') : part).join('');
  return RUNS_SHELL_TEXT.test(scanned) ? command : out;
}

function settingsScriptText(command: string, taskBlanked = ''): string {
  if (!SETTINGS_SCRIPT_MENTION.test(command.replace(/['"\\]/g, ''))) return command;
  const blanked = taskBlanked || literalShellText(command);
  return COMMAND_SUBSTITUTION.test(blanked) ? command : blanked;
}

function shellWriteTargets(command: string): string[] {
  if (!/>|\b(?:cp|mv|tee|sed)\s/.test(command)) return [];
  const targets: string[] = [];
  const text = literalShellText(command, false);
  const writes = />(?:\||&(?![\d-]))?\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)|\b(cp|mv|tee|sed)\s+([^|;&<>\n]*)/g;
  for (const match of text.matchAll(writes)) {
    if (match[1]) {
      targets.push(stripQuotes(match[1]));
      continue;
    }
    const words = (match[3].match(/(?:[^\s"'\\]+|\\.|"[^"]*"|'[^']*')+/g) ?? []).map(stripQuotes);
    if (match[2] === 'cp' || match[2] === 'mv') {
      if (words.length >= 2) targets.push(words[words.length - 1]);
    } else if (match[2] === 'tee') {
      targets.push(...words.filter(word => !word.startsWith('-')));
    } else if (words.some(word => /^-.*i/.test(word))) {
      targets.push(...words.filter(word => !word.startsWith('-')));
    }
  }
  return targets;
}

/** A token the shell would still expand: the hook cannot know what it names. */
const SHELL_EXPANDS = /[$`]/;

// Split commands without treating separators inside quotes as shell syntax.
const SHELL_COMMAND_PARTS = /(?:'[^']*'|"[^"]*"|\\[\s\S]|[^;&|\n])+/g;

const BYPASS_ACCEPT_DENIAL = 'Only a person at a terminal on the host can accept bypass mode: ask the operator to run `hermitd restart` there and accept it. Do not write this key another way.';
const NATIVE_SETTINGS_FILE = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i;

const ACCEPTANCE_FILE = /(?:^|\/)(?:\.claude\/settings(?:\.local)?|\.hermit\/claude-settings)\.json$|^\$.*\/claude-settings\.json$/i;

/** A shell command that names the acceptance key and writes a settings file Claude Code reads it from.
 *  This refuses, so it goes by the exact files written, not by CONFIG_FILE_WRITE's looser match for asking. */
function shellAcceptsBypass(command: string): boolean {
  if (!command.replace(/['"\\]/g, '').includes(BYPASS_KEY)) return false;
  // `mv a b 2>/dev/null`: the 2 is no file.
  const plain = command.replace(/\s\d+(?=>)/g, '');
  // Also with `"$DIR"/file` joined, and with quoted or heredoc text opened when a shell may run it (`bash -c "..."`).
  const forms = [plain, plain.replace(/(["'])([^\s"'\\]*)\1/g, '$2')];
  if (RUNS_SHELL_TEXT.test(plain)) forms.push(plain.replace(/['"\\]|<</g, ''));
  return forms.flatMap(shellWriteTargets).some(target => ACCEPTANCE_FILE.test(target.replace(/[)`}]+$/, '')));
}

/** A file's text before and after an Edit or Write. */
function editedText(file: string, input: Json): { before: string; after: string } {
  let before = '';
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* a new file */ }
  const { content, old_string: from, new_string: to } = input;
  const after = typeof content === 'string' ? content
    : typeof from !== 'string' || typeof to !== 'string' ? ''
      : input.replace_all ? before.replaceAll(from, () => to) : before.replace(from, () => to);
  return { before, after };
}

/** An Edit or Write whose result accepts bypass mode where the file did not before. */
function editAcceptsBypass(file: string, input: Json): boolean {
  const accepts = (text: string) => {
    try { return JSON.parse(text)?.[BYPASS_KEY] === true; } catch { return text.includes(BYPASS_KEY); }
  };
  const { before, after } = editedText(file, input);
  return accepts(after) && !accepts(before);
}

/** An Edit or Write of config.json that changes the access record, or makes it unreadable. */
function editChangesAccessRecord(file: string, input: Json): boolean {
  const record = (text: string) => { try { return accessRecord(JSON.parse(text)); } catch { return text.includes(ACCESS_RECORD) ? null : undefined; } };
  const { before, after } = editedText(file, input);
  return !isDeepStrictEqual(record(before), record(after));
}

/** The protected settings an Edit or Write of config.json changes; an unreadable result counts as the access keys. */
function editedSettings(file: string, input: Json): string[] {
  const { before, after } = editedText(file, input);
  try {
    const [was, now] = [before.trim() ? JSON.parse(before) : {}, JSON.parse(after)];
    return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap(key => protectedChanges(was[key], now[key], key));
  } catch {
    return ['grants'];
  }
}

const CHANNEL_FILE_BYPASS_DENIAL = 'Channel access and .env file changes from chat are refused in bypass mode; use a normal session or edit from the terminal.';

/** Writes into a channel state folder or onto the project `.env` files the next start reads; Docker reads only `.env`, at container creation. */
function channelFileLabels(targets: string[], cwd: string, origin: () => RoutineOrigin, shell = true): string[] {
  // Edit/Write paths are literal; only a shell target can still expand.
  const literalTargets = targets.filter(target => target && !(shell && SHELL_EXPANDS.test(target)));
  if (!literalTargets.length) return [];
  const dir = hermitDir();
  const paths = literalTargets.map(target => resolvedTarget(target, cwd));
  const projectEnv = (isContainer() ? ['.env'] : PROJECT_ENV_FILES).map(file => resolvedTarget(path.join(path.dirname(dir), file), cwd));
  const channels = [...channelStateDirs(dir, readConfigOrNull(dir))];
  const labels = paths.some(target => projectEnv.includes(target)) ? ['project .env'] : [];
  labels.push(...channels.flatMap(([name, folder]) => {
    const root = resolvedTarget(folder, cwd);
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    const inbox = path.join(root, 'inbox');
    // A `cp`/`mv` onto the folder itself lands inside it.
    return paths.some(target => (target === root || target.startsWith(prefix))
      && target !== inbox && !target.startsWith(inbox + path.sep))
      ? [`channel access files (${name})`] : [];
  }));
  if (!labels.length) return [];
  const value = origin();
  return value.kind === 'terminal' && value.proven ? [] : labels;
}

const CHANNEL_ACCESS_WRITES = new Set(['pair', 'policy', 'unpair', 'group-remove', 'group-allow', 'group-add']);

/**
 * Why this turn may not change a list the channel's plugin keeps, or null when it may. Being on that
 * list can open every chat on a connection, so only the channel's named admin decides, by a message
 * of their own, alone in the turn, in its home or maintainer chat. The terminal keeps its prompt.
 */
function pluginListRefusal(payload: Json, turn: RoutineOrigin): string | null {
  if (turn.kind === 'terminal' && turn.proven) return null;
  const refused = (why: string) => `Changing who may write on this channel is refused: ${why}`;
  let delivered = false;
  try {
    const { lines, prompt } = currentTurn(transcriptPath(payload)!);
    delivered = JSON.parse(lines[prompt.index]).origin?.kind === 'channel';
  } catch { /* not a delivery */ }
  if (turn.kind !== 'channel' || turn.wake || !delivered) {
    return refused('it needs a chat message from the channel\'s named admin. Nothing was changed.');
  }
  const { source } = parseKey(turn.key);
  const { config, policy } = access();
  if (!originMay(turn, 'channel_access')) {
    if (membersOnly(config, source)) {
      return refused(`${source} is members-only, so nobody is an admin there. The admin must ask from the home or maintainer chat of another channel.`);
    }
    const verdict = verdictOf(turn, 'channel_access')!;
    if (verdict.source !== 'default') return refused(`${openToWords(verdict.who)}. Tell the sender in one line, in their language.`);
    return refused(policy.operators[source]?.length
      ? 'the sender is not the named admin. Ask the admin in their chat to send this request themselves; a relayed yes does not count.'
      : `${source} has no named admin. Tell the sender that the operator must first set channels.${source}.operators.`);
  }
  if (!operatorChat(turn.key)) return refused('the admin must send this request in the home or maintainer chat.');
  if (!turn.proven) return refused('another message joined this turn. Ask the admin to send the request again on its own.');
  return null;
}

/** Does the plugin of this configured channel keep the list `group-allow` changes? */
function pluginKeepsList(channel: string): boolean {
  const entry = readConfigOrNull(hermitDir())?.channels?.[channel];
  return isPlainObject(entry) && accessScript(hermitDir(), channel, entry) !== null;
}

/** Label recognized channel writes; shell expansions remain opaque. `pluginList` says one changes a list a plugin keeps. */
function channelAccessAsks(command: string, settingsText: string, mode: string, origin: () => RoutineOrigin): { labels: string[]; pluginList: boolean } {
  let pluginList = false;
  // Letting in someone the channel already admits is narrower than changing who it admits. A right one chat gives covers that chat alone.
  const rightsFor = (verb: string, channel: string, option: string, ids: string): string[] => {
    const known = access().config?.channels?.[channel]?.allowed_users;
    return verb === 'group-add' ? ['enroll_chat'] : verb === 'unpair' ? ['unpair']
      : verb === 'group-allow' && option !== '--open' && !pluginKeepsList(channel)
        && (option === '--remove' || !Array.isArray(known) || ids.split(',').every(id => known.includes(id))) ? ['channel_access', 'admit'] : ['channel_access'];
  };
  const reaches = (turn: RoutineOrigin, right: string, target: string) => turn.kind === 'channel' && originMay(turn, right)
    && (verdictOf(turn, right)?.source !== 'chat' || ownsChat(target, turn.key));
  if (!/channel-access(?:\.ts)?\b/.test(command)) return { labels: [], pluginList };
  // Match a whole literal invocation before the more permissive label parser strips quoting.
  if (mode === 'auto' && !/[\n\r$`\\]/.test(command)) {
    const words = command.trim().match(/'[^']*'|"[^"]*"|[^ \t]+/g) ?? [];
    const literal = words.join(' ') === command.trim().replace(/[ \t]+/g, ' ')
      && words.every(word => /^(?:[\w./,@+:=-]+|'[^']+'|"[^"]+")$/.test(word));
    const [runner, script, state, verb, channel, chat, ...flags] = words.map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
    const direct = (runner === 'bun' && /(?:^|\/)channel-access\.ts$/.test(script))
      || (/(?:^|\/)hermitd-run$/.test(runner) && script === 'channel-access');
    const options = flags.filter((_, i) => i % 2 === 0);
    const enroll = verb === 'group-add' && flags.length % 2 === 0 && options.includes('--shared')
      && options.every((option, i) => option === '--shared'
        ? flags[2 * i + 1] === 'no'
        : ['--mention', '--allow', '--passive'].includes(option));
    const senders = verb === 'group-allow' && (flags.length === 1 && flags[0] === '--open'
      || flags.length === 2 && ['--add', '--remove'].includes(flags[0]));
    if (direct && literal && state && channel && chat && (enroll || senders)) {
      const turn = origin();
      if (turn.kind === 'channel' && turn.proven && !turn.wake
        && rightsFor(verb, channel, flags[0], flags[1] ?? '').some(right => reaches(turn, right, `${channel}:${chat}`))) {
        const { config } = access();
        if (config && config.enroll_chats !== 'prompt') return { labels: [], pluginList: senders && pluginKeepsList(channel) };
      }
    }
  }
  const labels: string[] = [];
  // Split the blanked text so an apostrophe in a heredoc body cannot join a real call to the body.
  for (const { 0: text, index } of settingsText.matchAll(SHELL_COMMAND_PARTS)) {
    // A backslash-newline continues the command. Keep offsets when normalizing it.
    const part = command.slice(index, index + text.length).replace(/\\\n/g, '  ');
    const call = /(channel-access(?:\.ts)?)['"]?\s+(?:'[^']*'|"[^"]*"|\S+)\s+(\S+)(?:\s+(.*))?/.exec(part);
    if (!call || !settingsText.startsWith(call[1], index + call.index)) continue;
    const verb = call[2].replace(/['"\\]/g, '');
    if (verb === 'show' || verb === 'ensure-defaults') continue;
    // Read before the expansion check, so a variable elsewhere does not turn a refusal into a prompt.
    if (verb === 'group-allow') pluginList ||= pluginKeepsList((call[3] ?? '').replace(/['"\\]/g, '').split(/\s/)[0]);
    // Single-quoted text is literal, so a nickname regex's `$` anchor stays readable.
    if (SHELL_EXPANDS.test(part.replace(/'[^']*'/g, ''))) {
      labels.push('channel-access');
      continue;
    }
    const args = (call[3] ?? '').replace(/['"\\]/g, '').match(/^(\S+)\s+(\S+)(.*)/);
    if (!args) {
      if (CHANNEL_ACCESS_WRITES.has(verb)) labels.push('channel-access');
      continue;
    }
    const [, channel, value, flags] = args;
    if (['group-add', 'group-allow', 'group-remove', 'unpair'].includes(verb)) {
      const change = /(?:^|\s)(--(?:add|remove|open))(?:\s+(\S+))?/.exec(flags);
      need(origin(), rightsFor(verb, channel, change?.[1] ?? '--open', change?.[2] ?? ''));
    }
    if (verb === 'pair') labels.push(`pair ${channel} code ${value} (home chat if unset)`);
    if (verb === 'policy') labels.push(`policy ${channel} ${value}`);
    if (verb === 'unpair') labels.push(`remove approver ${value} on ${channel}`);
    if (verb === 'group-remove') labels.push(`stop listening in ${channel} chat ${value}`);
    if (verb === 'group-allow') {
      const change = /(?:^|\s)--(add|remove)\s+(\S+)/.exec(flags);
      const action = change ? `${change[1]} ${change[2]}`
        : /(?:^|\s)--open(?:\s|$)/.test(flags) ? 'open to everyone' : 'change senders';
      labels.push(`let in ${channel} chat ${value}: ${action}`);
    }
    if (verb === 'group-add') {
      const option = (name: string) => flags.match(new RegExp(`(?:^|\\s)--${name}\\s+(\\S+)`))?.[1] ?? '?';
      const allow = option('allow');
      labels.push(`listen in ${channel} chat ${value}: mention=${option('mention')} allow=${allow === 'none' ? 'anyone' : allow} shared=${option('shared')} passive=${option('passive')}`
        + (/--nicknames(?:\s|$)/.test(flags) ? ' + nickname triggers (channel-wide)' : '')
        + (/--ack-off(?:\s|$)/.test(flags) ? ' + seen-emoji off (channel-wide)' : ''));
    }
  }
  return { labels, pluginList };
}

/**
 * Labels a local answer for the ask shown off a typed terminal turn (main decides by origin).
 * Expansions are opaque and always ask rather than claiming a specific reply.
 */
function localAnswerAsks(command: string): string[] {
  if (!/\btask(?:\.ts)?\b/.test(command) || !/--local\b/.test(command)) return [];
  const plain = command.replace(/['"\\]/g, '');
  const fallback = /\btask(?:\.ts)?\s+close\b/.test(plain) && !/\btask(?:\.ts)?\s+answer\b/.test(plain)
    ? 'task close --local' : 'task answer --local';
  if (SHELL_EXPANDS.test(command.replace(/'[^']*'/g, ''))) return [fallback];
  const commands = command.match(SHELL_COMMAND_PARTS) ?? [];
  const labels = commands.flatMap(part => {
    const tokens = (part.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? []).map(stripQuotes);
    const at = tokens.findIndex(token => /(?:^|\/)task(?:\.ts)?$/.test(token));
    if (at < 0 || !['answer', 'close'].includes(tokens[at + 1]) || !tokens.includes('--local')) return [];
    const id = tokens.slice(at + 2).find(token => /^T-\d{8}-\d{6}(?:-[a-z0-9])?$/.test(token));
    if (tokens[at + 1] === 'close') return [`close ${id ?? 'the pending decision'} as admin`];
    const replyAt = tokens.indexOf('--reply');
    const contentAt = tokens.indexOf('--content');
    const reply = contentAt >= 0 ? tokens[contentAt + 1] ?? '?' : replyAt < 0 ? '?' : tokens[replyAt + 1] ?? '?';
    return [`answer ${id ?? 'the pending decision'} ${JSON.stringify(reply)} as admin`];
  });
  // A form the parser cannot read (`bash -c '...'`, split quoting) stays opaque and asks.
  return labels.length ? labels : [fallback];
}

/** Quoting cannot hide a task decision call that names, or could be fed, a sender. */
function claimsSender(text: string): boolean {
  const plain = text.replace(/['"\\]/g, '');
  return /\btask(?:\.ts)?\s+(?:answer|close|cancel|note)\b/.test(plain) && /--user\b|--chat\b|\bxargs\b/.test(plain);
}

function taskSenderClaims(command: string): SenderClaim[] | null {
  if (!claimsSender(command)) return [];
  const commands = command.match(SHELL_COMMAND_PARTS) ?? [];
  // Only expansions that can reach a task invocation or a --user flag are opaque; piped text such as `echo "$5"` is not.
  if (commands.some(part => /\btask(?:\.ts)?\b|--user\b/.test(part.replace(/['"\\]/g, ''))
    && SHELL_EXPANDS.test(part.replace(/'[^']*'/g, '')))) return null;
  const claims: SenderClaim[] = [];
  for (const part of commands) {
    if (!claimsSender(part)) continue;
    const raw = part.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? [];
    // A quoted heredoc delimiter (`<<'EOF'`) is a redirection, not a spliced word.
    if (raw.some(token => !/^(?:'[^']*'|"[^"]*"|[^\s'"\\]+|\d*<<-?(?:'\w+'|"\w+"))$/.test(token))) return null;
    const tokens = raw.map(stripQuotes);
    const taskIndexes = tokens.flatMap((token, index) => /(?:^|\/)task(?:\.ts)?$/.test(token) ? [index] : []);
    if (!taskIndexes.length) return null;
    // xargs, or a --chat with no visible --user, can hand task.ts a sender this text never shows.
    if (tokens.slice(0, taskIndexes[0]).some(token => /(?:^|\/)xargs$/.test(token))) return null;
    for (let i = 0; i < taskIndexes.length; i++) {
      const args = tokens.slice(taskIndexes[i] + 1, taskIndexes[i + 1]);
      const chat = args.indexOf('--chat');
      const user = args.indexOf('--user');
      if (chat < 0) continue;
      if (user < 0) return null;
      const key = args[chat + 1];
      const sender = args[user + 1];
      if (!key || !sender || key.startsWith('--') || sender.startsWith('--')) return null;
      claims.push({ key, user: sender });
    }
  }
  return claims;
}

/** The right each protected setting takes; the rest keep their native prompt alone. The last field is `need`'s `strict`. */
const SETTING_RIGHTS: [RegExp, string, boolean][] = [
  [/^(?:groups|grants|chat_grants|skill_actions)(?:[.=]|$)/, 'grants_manage', true],
  [/^channels\.[^.=]+(?:\.(?:operators|proposal_deciders)(?:[.=]|$)|=|$)/, 'grants_manage', true],
  [/^chat_commands(?:\.[^.=]+\.allow(?:[.=]|$)|[^=]*=.*"allow")/s, 'grants_manage', true],
  [/^(?:routes|send|approval_chat|dashboard_detail)(?:[.=]|$)/, 'routes_manage', true],
  [/^channels\.(?:primary|[^.=]+\.(?:default_chat_id|maintainer_channel_id))(?:[.=]|$)/, 'routes_manage', false],
  [/^chat_commands(?:[.=]|$)/, 'command_manage', false],
  [/^channels\.[^.=]+\.instructions(?:[.=]|$)/, 'chat_instructions', false],
  [/^channels\.[^.=]+\.passive_chats(?:[.=]|$)/, 'chat_behavior', false],
  [/^channels\.[^.=]+\.shared_chats(?:[.=]|$)/, 'share_chat', false],
  [/^channels\.[^.=]+\.allowed_users(?:[.=]|$)/, 'channel_access', false],
  [/^channels\.[^.=]+\.send_script(?:[.=]|$)/, 'send_script_manage', false],
  [/^doctor\.checks(?:[.=]|$)/, 'script_manage', false],
  [/^claude-settings\.json$/, 'agent_rules', false],
];

function needForLabel(o: RoutineOrigin, label: string): void {
  const row = SETTING_RIGHTS.find(([pattern]) => pattern.test(label));
  if (row) need(o, [row[1]], row[2]);
}

const READ_MENTION = /cost-report|settings-edit|\baccess\b|doctor-check|\bsearch\b|\bskills\b/;

/**
 * Why a chat turn may not run a command that shows more than its sender may see, or null. The scripts take no identity,
 * so the check is here: spending, the agent's own setup, and what other chats said. A bound fire or watch event reads for its chat.
 */
function readRefusal(command: string, origin: () => RoutineOrigin): string | null {
  if (!READ_MENTION.test(command)) return null;
  for (const { name, args } of shellRuns(runText(command)).flatMap(run => run.calls)) {
    const [, verb, target] = args;
    const rights = name === 'cost-report' ? ['see_costs']
      : name === 'doctor-check' ? ['technical_detail', 'doctor']
      : name === 'settings-edit' ? (verb === 'access-setup' ? ['grants_manage', 'routes_manage'] : verb === 'show' || (verb === 'get' && !/^[\w-]/.test(target ?? '')) ? ['technical_detail'] : null)
      : name === 'access' ? (verb === 'show' || verb === 'routes' ? ['technical_detail'] : null)
      : name === 'skills' ? (args.some(arg => /^(?:pin|unpin|rollback)$/.test(arg)) ? ['learned_skill_manage'] : null)
      : name === 'search' ? ['recall_all'] : null;
    if (!rights) continue;
    const o = origin();
    if (o.kind !== 'channel' || !o.sender || o.wake || rights.some(right => holds(o, right))) continue;
    if (name === 'search') {
      const chats = args.filter(arg => arg.startsWith('--chat=')).map(arg => arg.slice('--chat='.length));
      if (chats.length && chats.every(chat => ownsChat(chat, o.key))) continue;
      return `A chat turn searches its own chat only. Run it again with --chat=${o.key}`;
    }
    return rights.some(right => originMay(o, right)) ? NOT_ALONE : closedTo(rights[0], verdictOf(o, rights[0])!.who);
  }
  return null;
}

/** A quoted heredoc that is this call's stdin: the shell passes its body unchanged. */
const SETUP_HEREDOC = /^(?:[^\n;&|<>]*[ \t])?<<[ \t]*(['"])([A-Za-z_]\w*)\1[ \t]*\n([\s\S]*?)\n\2(?:\n|$)/;

/**
 * Every entry an `access-setup apply` proposal would change, so each takes its own right and the prompt shows it whole.
 * A proposal that cannot be read here counts as a change of all it could hold. `file` is null when the config may differ by the time it runs.
 */
function setupLabels(rest: string, file: string | null): string[] {
  const { parseProposal, setupChanges, SETUP_KEYS } = require('./lib/access-setup') as typeof import('./lib/access-setup');
  try {
    const proposal = parseProposal(SETUP_HEREDOC.exec(rest)![3].trim());
    const config = file ? readConfigOrNull(resolveProjection(path.dirname(file))) : null;
    const changes = setupChanges(config, proposal);
    // Naming the chat for the agent's questions again ends the hold the upgrade kept on them, so it is a change too.
    const again = proposal.send.operator_question;
    if (Array.isArray(again) && !changes.some(change => change.path === 'send.operator_question')) changes.push({ path: 'send.operator_question', before: again, after: again });
    return changes.map(({ path: name, after }) => after === null ? `${name} removed` : `${name}=${JSON.stringify(after)}`);
  } catch {
    return [...SETUP_KEYS];
  }
}

/** A saved standing rule is one memory file: `feedback_role_<channel>_<chat>_…` for one chat, `feedback_role_…` for everywhere. */
function roleFileNeed(file: string, origin: () => RoutineOrigin): void {
  const base = path.basename(file);
  if (!/^feedback_role_.*\.md$/.test(base)) return;
  const o = origin();
  if (o.kind !== 'channel' || !o.sender || o.wake) return;
  const { source, chatId, parent } = o.sender;
  const own = [o.key, `${source}:${chatId}`, ...('key' in parent ? [parent.key] : [])]
    .some(chat => new RegExp(`^feedback_role_${chat.replace(/[^A-Za-z0-9]+/g, '[^A-Za-z0-9]+')}(?![A-Za-z0-9])`).test(base));
  const right = own ? 'chat_memory' : 'agent_rules';
  if (originMay(o, right)) return;
  call.refusal ??= closedTo(right, verdictOf(o, right)!.who)
    + (own ? '' : ' A rule for this chat alone goes in feedback_role_<channel>_<chat id>_<name>.md.');
}

/**
 * Does this Bash command mutate an asked hermit setting?
 *
 * Matches both invocation forms, the script path
 * (`bun .../scripts/settings-edit.ts <file> set permission_mode auto`) and the
 * resolver (`.hermit/bin/hermitd-run settings-edit <file> set ...`),
 * plus direct shell writes onto config.json and `proposal.ts routine` upserts. Returns null when the command
 * isn't a settings mutation at all, or when every write is off the ask list.
 *
 * EVERY settings-edit invocation in the command is judged, not just the first:
 * one Bash call can chain several (`... set model haiku && ... set
 * permission_mode bypassPermissions`), and a leading safe write must not
 * launder a protected one behind it.
 */
export function protectedMutation(
  command: string, cwd: string, origin: () => RoutineOrigin, mode: string,
  listen?: string[], inspectedWrites?: { targets: string[]; channelFiles: string[] },
  settingsText = settingsScriptText(command),
): string[] | null {
  listen ??= channelAccessAsks(command, settingsText, mode, origin).labels;
  const turn = () => { const value = origin(); return value.kind === 'channel' ? value.key : null; };
  // A member alone in the turn manages the routines of the chat they are in; anything wider asks.
  // `lone` says no earlier write in the command can shift the index judged against the file.
  const originAsks = (dotted: string, verb: string, value: string, lone: boolean) => {
    const o = origin();
    if (o.kind === 'unknown') return true;
    if (o.kind !== 'channel') return false;
    const wider = memberRoutineWriteAsks(dotted, verb, value, o.key);
    need(o, wider ? ['routine_global'] : ['routine', 'routine_global']);
    const problem = creatorProblem(o, 'routines', dotted, value) ?? (value === '--value-stdin' ? null : precheckProblem(o, dotted, value));
    if (problem) call.refusal ??= problem;
    if (holds(o, 'routine_global')) return false;
    // A bound fire has no sender: it keeps the reach of its own chat.
    return !o.proven || !lone || wider || (!!o.sender && !originMay(o, 'routine'));
  };
  const targets = inspectedWrites?.targets ?? shellWriteTargets(command);
  const channelFiles = inspectedWrites?.channelFiles ?? channelFileLabels(targets, cwd, origin);

  // An opaque write of the whole file can replace any asked path, so it
  // raises the native prompt regardless of what it happens to contain.
  // Blanking only removes matches, so a command the raw scan clears needs no second pass.
  const written = unspliced(command);
  const maybeInside = insideHermit(written, cwd).some(part => CONFIG_FILE_WRITE_INSIDE.test(part));
  const real = maybeInside || CONFIG_FILE_WRITE.test(written) ? unspliced(withoutReads(literalShellText(command))) : '';
  const fileWrite = CONFIG_FILE_WRITE.exec(real)
    ?? (maybeInside ? insideHermit(real, cwd).map(part => CONFIG_FILE_WRITE_INSIDE.exec(part)).find(Boolean) : null);
  if (fileWrite) {
    // The file being WRITTEN is the last path in the match — `cp <src> <dest>`
    // and `tee`/`sed -i <file>` both put it at the end, and the redirect
    // alternative starts at `>` so it holds only one. Taking the first would
    // name the source of `cp .../config.json .../claude-settings.json` in the prompt.
    const names = fileWrite[0].match(new RegExp(PROTECTED_FILE_ALT, 'g'));
    const name = names ? names[names.length - 1] : 'config.json';
    // What a raw write puts in config.json is not read, so it counts as a change of the access keys.
    if (name === 'config.json') need(origin(), ['grants_manage'], true);
    else needForLabel(origin(), name);
    return [...listen, ...channelFiles, name];
  }

  const shown: string[] = [...listen, ...channelFiles, ...disguisedEdits(settingsText)];
  const finish = () => {
    for (const label of shown) needForLabel(origin(), label);
    return shown.length ? shown.sort() : null;
  };
  if (targets.length) {
    const scripts = configScripts();
    for (const target of targets) {
      const label = scriptWriteLabel(target, cwd, scripts);
      if (label && !shown.includes(label)) shown.push(label);
    }
  }

  // The script path and the config path may each be quoted (a plugin root or
  // project under a directory with a space), so both accept a quoted token
  // before the bare-word form. The value alternation does the same: a routines
  // write carries a JSON array, which has spaces in it, and a bare `\S+` would
  // capture only up to the first one. That truncation is not merely cosmetic
  // for the prompt label: the chat-binding rule would then parse a fragment, fail,
  // and raise a prompt for every routine add. A single-quoted value may splice
  // apostrophes as `'\''`, so the label keeps the text after one.
  for (const m of command.matchAll(PROPOSAL_ROUTINE)) {
    if (!settingsText.startsWith('proposal', m.index)) continue;
    const asked = proposalRoutineAsks(command.slice(m.index + m[0].length), turn, originAsks);
    if (asked && !shown.includes(asked)) shown.push(asked);
  }

  // Script saves (lib/script-pins.ts). The text rides the call, so the classifier reviews it;
  // the ask is about who may change what runs unattended. A gate follows its routine's
  // owner, a send script and a doctor check are the operator's, a review commit and an undo are silent, and
  // approving or pinning text nothing reviewed asks.
  for (const m of settingsText.matchAll(SCRIPT_SAVE)) {
    const sub = m[1];
    const target = stripQuotes(m[2] ?? '');
    const gateAsks = (index: number) => index < 0
      || originAsks(`routines.${index}.precheck`, 'set', '', true) || routineScopeAsks(`routines.${index}`, turn);
    const rightAsks = (right: string) => { const o = origin(); need(o, [right]); return !holds(o, right); };
    const pins = require('./lib/script-pins') as typeof import('./lib/script-pins');
    const dir = hermitDir();
    const sharesCommand = (config: Json, key: string) => Object.values(chatCommands(config))
      .some(entry => typeof entry?.script === 'string' && pins.pinKey(dir, entry.script) === key);
    // A doctor check's script, or one of the lab's own actions, is the operator's, whatever other kind shares its path.
    const sharesOperators = (config: Json, key: string) => [...pins.doctorChecks(config).map(check => check.script), ...Object.keys(accessPolicy(config).skill_actions)]
      .some(script => pins.pinKey(dir, script) === key);
    // Blank only stdin data. Shell work before or alongside the writer can redirect its target.
    const rest = literalShellText(command, false).slice(m.index + m[0].length);
    const saveArgs = /^[ \t]+(?:--chat[ \t]+('[^']+'|"[^"]+"|[^\s;&|<>]+)[ \t]+)?--script-stdin[ \t]*<<[ \t]*'([A-Za-z_]\w*)'[ \t]*\n\s*\2\s*$/.exec(rest);
    const commandAsks = (name: string) => {
      const o = origin();
      if (o.kind === 'unknown') return true;
      if (o.kind === 'terminal') return false;
      if (holds(o, 'command_manage')) {
        // A new command opened to another chat is a change of who may use it.
        const target = stripQuotes(saveArgs?.[1] ?? '');
        const config = readConfigOrNull(dir) ?? {};
        const entry = chatCommandEntry(config, name);
        const key = pins.pinKey(dir, typeof entry?.script === 'string' ? entry.script : `.hermit/commands/${name}`);
        if (key && sharesOperators(config, key) && rightAsks('script_manage')) return true;
        return !!target && !ownsChat(target, o.key) && rightAsks('grants_manage');
      }
      need(o, ['command_manage']);
      if (!o.proven || !saveArgs || !/^[a-z0-9_-]+$/.test(name)) return true;
      const chat = stripQuotes(saveArgs[1] ?? '');
      if (chat && (!isKey(chat) || !ownsChat(chat, o.key))) return true;
      const config = readConfigOrNull(dir);
      if (!config || (config.chat_commands !== undefined && !isPlainObject(config.chat_commands))) return true;
      const entry = chatCommandEntry(config, name);
      if (entry === undefined ? !chat : typeof entry?.script !== 'string') return true;
      const defaultPath = `.hermit/commands/${name}`;
      const key = pins.pinKey(dir, entry?.script ?? defaultPath);
      // A new name does not establish ownership of a redirected target.
      if (!key || (!entry && key !== defaultPath)) return true;
      const kind = pins.configuredScripts(config, dir).get(key);
      return (kind !== undefined && kind !== 'command') || sharesOperators(config, key) || commandOwnersAsk(config, dir, key, o.key, o.sender);
    };
    let asks = true;
    if (sub === 'review-commit') asks = false;
    else if (sub === 'gate') {
      const routines = currentRoutines();
      const index = routines.findIndex(r => r?.id === target);
      asks = gateAsks(index);
      const o = origin();
      if (!asks && !holds(o, 'script_manage')) {
        const key = pins.pinKey(dir, String(routines[index]?.precheck));
        const config = readConfigOrNull(dir) ?? {};
        if (key && (sharesCommand(config, key) || sharesOperators(config, key))) asks = true;
      }
    }
    else if (sub === 'send' || sub === 'check') asks = rightAsks(sub === 'send' ? 'send_script_manage' : 'script_manage');
    else if (sub === 'command') asks = commandAsks(target);
    else if (sub === 'restore') {
      // Putting back the approved text undoes an unreviewed change, open to anyone. Rolling the
      // approved text back to the one before it is a save, so it follows the save's owner.
      const key = pins.pinKey(dir, target);
      if (key && pins.pinState(dir, key).state !== 'pinned') asks = false;
      else if (key) {
        const config = readConfigOrNull(dir);
        const kind = pins.configuredScripts(config ?? {}, dir).get(key);
        const hasCommand = kind === 'command' || sharesCommand(config ?? {}, key);
        const o = origin();
        if (sharesOperators(config ?? {}, key)) asks = rightAsks('script_manage');
        else if (hasCommand) {
          need(o, ['command_manage']);
          asks = o.kind === 'unknown' || (o.kind === 'channel' && !holds(o, 'command_manage')
            && (!o.proven || kind !== 'command' || commandOwnersAsk(config ?? {}, dir, key, o.key, o.sender)));
        } else asks = kind === 'send' ? rightAsks('send_script_manage')
          : kind === 'gate' ? gateAsks(currentRoutines().findIndex(r => r?.precheck != null && pins.pinKey(dir, String(r.precheck)) === key))
          : kind === 'mod' || kind === 'check' ? rightAsks(kind === 'mod' ? 'mods_manage' : 'script_manage')
          : true;
      }
    }
    if (!asks && (sub === 'command' || sub === 'gate' || sub === 'restore')) {
      const o = origin();
      if (!holds(o, sub === 'gate' ? 'routine_global' : 'command_manage')) {
        const prefix = command.slice(0, m.index).trim();
        const standalone = sub === 'restore' ? !rest.trim() : saveArgs && (sub === 'command' || !saveArgs[1]);
        asks = prefix !== '.hermit/bin/hermitd-run' || !standalone || /[$`\\*?\[\]{}]/.test(target);
      }
    }
    const label = `script-save ${sub}${target ? ` ${target}` : ''}`;
    if (asks && !shown.includes(label)) shown.push(label);
  }

  // Calls are found in the blanked text, so a heredoc mention cannot swallow the call after it;
  // the arguments are read from the raw command at the same offset.
  const settingsEdit = String.raw`(?:settings-edit(?:\.ts)?)["']?\s+('[^']*'|"[^"]*"|\S+)\s+([a-z-]+)(?:[ \t]+([^\s;&|<>]+))?(?:[ \t]+('(?:[^']|'\\'')*'|"[^"]*"|[^\s;&|<>]+))?`;
  const rawCall = new RegExp(settingsEdit, 'yd');
  const matches = [...settingsText.matchAll(new RegExp(settingsEdit, 'g'))].flatMap(found => {
    rawCall.lastIndex = found.index;
    const m = rawCall.exec(command);
    return m ? [m] : [];
  });
  if (matches.length === 0) return finish();
  const writes = matches.filter(call => WRITE_VERBS.has(call[2])).length;

  for (const m of matches) {
    const verb = m[2];
    if (!WRITE_VERBS.has(verb)) continue;
    const t = stripQuotes(m[3] ?? '');
    // `unset` and `toggle` take a path and nothing else, so the token after
    // theirs belongs to the shell (a `&&`, a redirect), not to the setting.
    const token = TAKES_VALUE.has(verb) ? (m[4] ?? '') : '';
    const value = stripQuotes(token);
    // A preceding shell command can change cwd or the comparison baseline, so a
    // call after one is opaque rather than simulated against the file as it is now.
    const file = stripQuotes(m[1]);
    const simulable = !/[;&|\n]/.test(command.slice(0, m.index)) && !OPAQUE_FILE.test(file);
    if (verb === 'channel-register') {
      // Naming a channel entry enrolls it, so it asks whatever the payload holds.
      shown.push(`channels.${t || '<unknown>'}`);
      // Only a single-quoted literal is read whole: the double-quoted capture stops at an escaped quote,
      // and a spliced `'\''` reaches settings-edit as a bare quote, so it is not simulated either.
      const edit = simulable && token.startsWith("'") && !SHELL_EXPANDS.test(token) && !token.includes("'\\''")
        ? simulatedEdit(file, cwd, verb, [t, value]) : null;
      const entry = `channels.${t}`;
      const others = edit
        ? edit.changed.filter(field => field !== entry && !field.startsWith(`${entry}.`))
        : ['docker.recommended_plugins'];
      for (const field of others) if (!shown.includes(field)) shown.push(field);
      continue;
    }
    if (verb === 'access-setup') {
      // The preview only answers; `readRefusal` checks who may see it.
      if (t === 'preview') continue;
      for (const field of setupLabels(command.slice(m.index + m[0].length), simulable ? path.resolve(cwd, file) : null)) if (!shown.includes(field)) shown.push(field);
      continue;
    }
    if (SHELL_EXPANDS.test(t)) {
      if (!shown.includes(t)) shown.push(t);
      continue;
    }
    if (verb === 'migrate') {
      // A migration asks when it would change a protected path on this config.
      const args = simulable ? migrateArgs(m, command) : null;
      const edit = args ? simulatedEdit(file, cwd, verb, args) : null;
      for (const field of edit ? edit.changed : [t]) if (!shown.includes(field)) shown.push(field);
      continue;
    }
    const dotted = resolveTarget(verb, t);
    if (/^monitors(?:\.|$)/.test(dotted)) {
      const typed = value === '--value-stdin' ? STDIN_HEREDOC.exec(command.slice(m.index + m[0].length))?.[3] ?? value : value;
      const problem = creatorProblem(origin(), 'monitors', dotted, typed) ?? watchedProblem(origin(), dotted, verb, typed);
      if (problem) call.refusal ??= problem;
    }
    if ((dotted === 'monitors' || dotted.startsWith('monitors.'))
      && silentWatchWrite(command, verb, dotted, token, mode, origin())) continue;
    if (!ASK_PATH.test(dotted) && ASK_CONTAINER.test(dotted)) {
      const changed = simulable ? containerChanges(file, cwd, dotted, verb, t, token) : [dotted];
      for (const field of changed) if (!shown.includes(field)) shown.push(field);
      continue;
    }
    const scopePath = verb === 'append' && dotted === 'routines'
      ? `routines.${currentRoutines().length}` : dotted;
    if (ROUTINE_PATH.test(dotted) && value === '--value-stdin') {
      const problem = precheckProblem(origin(), scopePath, STDIN_HEREDOC.exec(command.slice(m.index + m[0].length))?.[3] ?? value);
      if (problem) call.refusal ??= problem;
    }
    const needsAsk = (ROUTINE_PATH.test(dotted) && originAsks(scopePath, verb, value, simulable && writes === 1))
      || ASK_PATH.test(dotted)
      || (ROUTINES_CONTAINER.test(dotted) && value !== ''
        && routinesWriteAsks(value, turn))
      || (verb === 'set' && ROUTINE_CHAT_LEAF.test(dotted) && chatLeafChanged(dotted, value, turn))
      || routineScopeAsks(scopePath, turn);
    if (!needsAsk) continue;
    // A heredoc right after `--value-stdin` is the value settings-edit writes: show it, not the flag.
    const shownValue = value === '--value-stdin'
      ? (STDIN_HEREDOC.exec(command.slice(m.index + m[0].length))?.[3] ?? value) : value;
    const label = shownValue ? displayFor(dotted, shownValue) : dotted;
    if (!shown.includes(label)) shown.push(label);
  }
  return finish();
}

function main(payload: any): void {
  const tool = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  if (!tool) throw new Error('unreadable_payload');
  if (tool !== 'Bash' && tool !== 'Edit' && tool !== 'Write') return; // defensive

  // Pure string matching first, no I/O: this hook fires on every Bash, Edit
  // and Write, and almost none of them are settings mutations.
  const input = payload?.tool_input ?? {};
  if (typeof (tool === 'Bash' ? input.command : input.file_path) !== 'string') throw new Error('unreadable_payload');
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
  let turn: RoutineOrigin | undefined;
  const origin = () => (turn === undefined ? (turn = turnConversation(payload)) : turn);
  let asked: string[] | null = null;
  let localAnswers: string[] = [];
  let decideHint = '<id> <token>';
  let requester: string | undefined;

  if (tool === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    if (/\b(?:hermitd-run\s+upgrade-attempt|bun\s+[^\n]*?\/scripts\/upgrade-attempt\.ts)\s+restore\b/
      .test(literalShellText(command).replace(/['"\\]/g, ''))) {
      ask('Restore operator files from the upgrade snapshot');
      return;
    }
    if (shellAcceptsBypass(command)) {
      deny(BYPASS_ACCEPT_DENIAL);
      return;
    }
    // A surviving Bash grant is not operator intent. Leave internal routine verbs separate.
    if (command.includes('rc-server')) {
      const runs = literalShellText(command).replace(/['"\\]/g, '').matchAll(RC_RUN);
      for (const [, action] of runs) {
        const verb = action === 'gc' ? 'cleanup' : action;
        const turn = approvalTurn(payload);
        if (turn.kind !== 'typed' || turn.command !== 'hermitd:rc-gate' || turn.args?.trim() !== verb) {
          deny(`Only the operator can run this: ask them to type /hermitd:rc-gate ${verb} in a terminal or the Claude app.`);
          return;
        }
      }
    }
    if (MANAGEMENT_MENTION.test(command)) {
      const managed = MANAGEMENT_RUN.exec(literalShellText(command).replace(/['"\\]/g, ''))?.[1];
      if (managed) {
        const turn = approvalTurn(payload);
        const allowed = MANAGEMENT_COMMANDS[managed]!;
        const argTokens = (turn.args ?? '').split(/\s+/).filter(Boolean);
        const matches = turn.kind === 'typed' && Boolean(turn.command) && allowed.some(rule =>
          rule.command === turn.command && (!rule.flag || argTokens.includes(rule.flag)),
        );
        if (!matches) {
          const first = allowed[0]!;
          const typed = first.flag ? `${first.command} ${first.flag}` : first.command;
          deny(`Only the operator can run this: ask them to type /${typed} in a terminal or the Claude app. If the command only mentions it, reword that text.`);
          return;
        }
      }
    }
    // The agent's own mods (scripts/mod-install.ts, mod-remove.ts) are code it loads into its own
    // session: only the operator's own turn installs, pins or removes one, with no prompt either
    // way. The headless review's commit is the review itself, so it stays silent.
    if (/\bmod-(?:install|remove)\b/.test(command)) {
      const runs = [...literalShellText(command).replace(/['"\\]/g, '').matchAll(MOD_RUN)];
      if (runs.some(run => run[2] !== 'review-commit')) {
        const value = origin();
        const manager = value.kind !== 'unknown' && value.proven && !(value.kind === 'channel' && value.wake) && originMay(value, 'mods_manage');
        if (!manager) {
          const verdict = verdictOf(value, 'mods_manage');
          deny(verdict && !verdict.allowed && verdict.source !== 'default' ? closedTo('mods_manage', verdict.who)
            : 'Only the operator can install, pin or remove the agent\'s mods, from the terminal or their own chat. Tell them what you would install and why.');
          return;
        }
      }
    }
    // The agent's own Claude sign-in: a turn from chat never handles the link or the code. `ask` puts the request where the
    // lab sends it, and the script itself checks who replies.
    if (/\bsetup-token-mint\b/.test(command) && MINT_STEP.test(literalShellText(command).replace(/['"\\]/g, ''))) {
      const value = origin();
      if (value.kind !== 'terminal' || !value.proven) {
        deny("Only someone at the agent's terminal signs it in step by step. Run setup-token-mint.ts ask instead: it asks where the lab sends sign-in requests and finishes on its own.");
        return;
      }
    }
    // Quoted heredoc bodies are stdin data: a note that mentions a decision call answers nothing.
    // Only a command that could reach task.ts pays for the scan (quotes cannot hide the name).
    // A substitution left after blanking can splice a blanked body back in as arguments, so it keeps the raw command.
    const blanked = /\btask(?:\.ts)?\b/.test(command.replace(/['"\\]/g, '')) ? literalShellText(command) : '';
    const taskText = COMMAND_SUBSTITUTION.test(blanked) ? command : blanked;
    const settingsText = settingsScriptText(command, blanked);
    if (/\btask(?:\.ts)?\s+decide\b/.test(command.replace(/['"\\]/g, ''))) {
      const value = origin();
      const tPath = transcriptPath(payload);
      const boundary = value.kind === 'terminal' && value.proven && tPath
        ? currentTurn(tPath).prompt.text.match(/^<command-message>hermitd:task-decide<\/command-message>\n<command-name>\/hermitd:task-decide<\/command-name>(?:\n<command-args>([^\n]*)<\/command-args>)?$/) : null;
      if (!boundary) deny('Only the operator can run this: ask them to type /hermitd:task-decide <id> <token>. If the command only mentions it, reword that text.');
      else {
        const parsed = parseDecideArgs(boundary[1]?.trim().split(/\s+/) ?? []);
        if (!parsed) deny('The typed arguments are not valid: /hermitd:task-decide [<id>] yes|no|<n>|close|cancel');
        else if (command !== canonicalDecideCommand(parsed)) deny(`Run exactly: ${canonicalDecideCommand(parsed)}`);
      }
      return;
    }
    const claims = taskSenderClaims(taskText);
    if (!claims) {
      deny('The task call\'s --chat/--user claim could not be read; rerun it as one plain task command with literal values.');
      return;
    }
    const senders = claims.length ? turnChannelSenders(payload) : [];
    if (!senders || claims.some(claim =>
      !senders.some(sender => sender.key === claim.key && sender.user === claim.user))) {
      deny('The named sender did not write in this turn or could not be verified; they must reply themselves.');
      return;
    }
    // task.ts takes the claim as it stands, so an answer that needs a right needs an id the channel vouches for.
    if (claims.some(claim => senders.filter(({ key, user }) => key === claim.key && user === claim.user).every(({ sender }) => sender.verified === null
      && ['decide', 'offer_agent', 'offer_chat'].some(action => {
        const { config, policy } = access();
        return may(config, policy, { ...sender, verified: sender.user }, action).allowed && !may(config, policy, sender, action).allowed;
      })))) {
      deny('The channel gave a display name but no user id for this sender, so their right to answer cannot be shown. The owner can answer on the host with /hermitd:task-decide.');
      return;
    }
    const labels = localAnswerAsks(taskText);
    const answers = labels.filter(label => !label.startsWith('close ') && label !== 'task close --local');
    // `task dismiss` can only cancel a proposal (task.ts enforces that), so it needs no parsing:
    // the match is deliberately coarse. Like the rest of this hook it guards the agent's normal
    // path, not the records; a disguised spelling is not caught. The origin proves who typed the
    // turn, not what they asked for: the classifier and native rules still judge the command.
    const closes = /\btask(?:\.ts)?\s+close\b/.test(taskText.replace(/['"\\]/g, '')) && /--local\b/.test(taskText);
    const dismisses = /\btask(?:\.ts)?\s+dismiss\b/.test(taskText.replace(/['"\\]/g, ''));
    // A form the parser could not read (`git config --local` near a `task` word, `bash -c`) is
    // not known to be a local answer, so a chat turn asks for it as before rather than steering.
    const opaque = answers.length > 0 && answers.every(label => label === 'task answer --local');
    if (answers.length || dismisses || closes) {
      const value = origin();
      const bypass = payload.permission_mode === 'bypassPermissions';
      const operator = value.kind === 'terminal' && value.proven;
      // Only a turn a sender opened has someone to point at; a bound fire or a hand-back asks below.
      const senderTurn = value.kind === 'channel' && !value.wake;
      if (senderTurn && (dismisses || closes || !opaque)) {
        // A deny reason reaches the model, which retries on the sender-attributed path.
        deny(`On a chat turn the sender decides, not the operator: ${[
          ...(answers.length ? ['answer with `task answer [<id>] --chat <key> --user <sender-id> --reply <token>`'] : []),
          ...(closes ? ['close with `task close <id> --chat <key> --user <sender-id> --by confirmed [--result-rev <current>] --reason \'<quote>\'`'] : []),
          ...(dismisses ? ['decline a pending proposal with `task answer <id> --chat <key> --user <sender-id> --reply no`, or cancel an accepted one with `task cancel <id> --actor <source>:<user-id> --chat <key> --user <sender-id> --reason-stdin`'] : []),
        ].join('; ')}. If the command only mentions these, reword that text.`);
        return;
      }
      // On the operator's typed turn a dismissal only cancels; a local answer can grant, and in
      // bypass nothing else would check it.
      if (bypass && (answers.length || !operator)) {
        deny(answers.length
          ? 'Answering a decision as admin is refused in bypass mode; the operator can type /hermitd:task-decide <id> <token>.'
          : closes
            ? 'A command naming `task close --local` runs in bypass mode only on the operator\'s own typed terminal turn; the operator can type /hermitd:task-decide <id> close.'
            : 'A command naming `task dismiss` runs in bypass mode only on the operator\'s own typed terminal turn; leave the proposal for the operator.');
        return;
      }
      if (!operator) {
        localAnswers = [...labels, ...(dismisses ? ['dismiss a proposal'] : [])];
        const match = labels[0]?.match(/^(?:answer (T-\d{8}-\d{6}(?:-[a-z0-9])?) "(yes|no|[1-9]\d*)"|close (T-\d{8}-\d{6}(?:-[a-z0-9])?)) as admin$/);
        const parsed = match && parseDecideArgs([match[1] ?? match[3], match[2] ?? 'close']);
        if (parsed) decideHint = `${parsed.id} ${parsed.token}`;
      }
    }
    const read = readRefusal(command, origin);
    if (read) {
      deny(read);
      return;
    }
    const { labels: channelAccess, pluginList } = channelAccessAsks(command, settingsText, payload.permission_mode, origin);
    if (payload.permission_mode === 'bypassPermissions' && channelAccess.length) {
      deny('Channel access changes are refused in bypass mode; use a normal session.');
      return;
    }
    const refusal = pluginList && readConfigOrNull(hermitDir())?.enroll_chats !== 'prompt' ? pluginListRefusal(payload, origin()) : null;
    if (refusal) {
      deny(refusal);
      return;
    }
    let inspectedWrites: { targets: string[]; channelFiles: string[] } | undefined;
    if (payload.permission_mode === 'bypassPermissions') {
      const targets = shellWriteTargets(command);
      const channelFiles = channelFileLabels(targets, cwd, origin);
      if (channelFiles.length) {
        deny(CHANNEL_FILE_BYPASS_DENIAL);
        return;
      }
      inspectedWrites = { targets, channelFiles };
    }
    if (channelAccess.length) {
      const value = origin();
      if (value.kind === 'channel') requester = value.requester;
    }
    const action = actionRefusal(command, settingsText, origin, () => {
      const tPath = transcriptPath(payload);
      return !tPath || currentTurn(tPath).prompt.joined === true;
    });
    if (action) {
      deny(action);
      return;
    }
    asked = protectedMutation(command, cwd, origin, payload.permission_mode, channelAccess, inspectedWrites, settingsText);
  } else {
    const fp = typeof input.file_path === 'string' ? input.file_path : '';
    const match = targetsConfigFile(fp);
    const nativePermissions = NATIVE_SETTINGS_FILE.test(fp.replace(/\\/g, '/'));
    if ((match === 'claude-settings.json' || nativePermissions) && editAcceptsBypass(path.resolve(cwd, fp), input)) {
      deny(BYPASS_ACCEPT_DENIAL);
      return;
    }
    const channelFiles = channelFileLabels([fp], cwd, origin, false);
    // Only a proven terminal turn is the operator; a wake, a joined sender or an unreadable turn is not.
    const notOperator = () => { const value = origin(); return !(value.kind === 'terminal' && value.proven); };
    if (payload.permission_mode === 'bypassPermissions' && channelFiles.length) {
      deny(CHANNEL_FILE_BYPASS_DENIAL);
      return;
    }
    if (payload.permission_mode === 'bypassPermissions'
      && (match === 'claude-settings.json' || nativePermissions) && notOperator()) {
      deny('Permission settings changes from chat are refused in bypass mode; use a normal session or edit from the terminal.');
      return;
    }
    if (match === 'config.json' && notOperator() && editChangesAccessRecord(path.resolve(cwd, fp), input)) {
      deny('The access record in config.json is kept by the upgrade on the host and is never edited from chat. Change the setting itself with settings-edit.');
      return;
    }
    const script = fp && !match ? scriptWriteLabel(fp, cwd, configScripts()) : undefined;
    asked = match ? [match] : script ? [script] : null;
    if (match === 'config.json') for (const label of editedSettings(path.resolve(cwd, fp), input)) needForLabel(origin(), label);
    else if (match) needForLabel(origin(), match);
    else roleFileNeed(fp, origin);
    if (channelFiles.length) asked = [...(asked ?? []), ...channelFiles];
    if (nativePermissions && notOperator()) asked = [...(asked ?? []), 'native permissions'];
  }

  if (call.refusal) {
    deny(call.refusal);
    return;
  }
  if (localAnswers.length) {
    ask(`${ADMIN_DECISION} ${localAnswers.join(', ')}${asked ? '; Hermit setting: ' + asked.join(', ') : ''}. Or the operator types /hermitd:task-decide ${decideHint}`);
    return;
  }
  if (!asked) return;
  ask(`Hermit setting: ${asked.join(', ')}${requester ? `, asked by ${requester}` : ''}`);
}

/**
 * The gate's verdict for one PreToolUse payload, or null to stay silent. `dir`
 * and `pluginRoot` replace the resolved `.hermit/` and plugin root.
 */
export function decideSettingsGate(payload: Json, opts: { dir?: string; pluginRoot?: string } = {}): GateDecision | null {
  call = { ...opts, decision: null };
  turnRead = undefined;
  try {
    main(payload);
    if (call.decision?.decision === 'ask' && isInjected(payload)) {
      return { decision: 'deny', reason: `${call.decision.reason}. A command a skill runs while it loads cannot be approved: run it as an ordinary command instead` };
    }
    if (call.decision?.decision === 'ask' && unattendedSession() && openedByNobody(payload)) {
      return { decision: 'deny', reason: unattendedRefusal(payload, call.decision.reason) };
    }
    return call.decision;
  } finally {
    call = { decision: null };
  }
}

function print(d: GateDecision | null, event = 'PreToolUse'): void {
  if (!d) return;
  fs.writeSync(1, JSON.stringify({
    hookSpecificOutput: { hookEventName: event, permissionDecision: d.decision, permissionDecisionReason: d.reason },
  }) + '\n');
}

if (import.meta.main) runHook((payload) => print(decideSettingsGate(payload), isInjected(payload) ? payload.hook_event_name : undefined), () => {
  print({ decision: 'ask', reason: 'Hermit setting: tool call too large to inspect' });
}, 'The settings check could not read this call, so it did not run. If ordinary commands keep failing this way, the owner checks the installation on the host.');
