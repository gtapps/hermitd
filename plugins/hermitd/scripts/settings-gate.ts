// PreToolUse hook (matcher "Bash|Edit|Write"): decides who may change the agent's own settings, its
// channels' access and its protected files. Everyday settings are nobody's to refuse here.
//
// Two answers, never a native permission prompt: print nothing and exit 0, so Claude Code judges the call as it
// judges any other, or print one permissionDecision: "deny" that says who can do it. A prompt would hold the whole
// agent until someone answered. Someone who holds the right and asks for the change in a message of their own has
// said yes, and so has whoever types at the terminal; `settle` decides that once for everything a call changes.
// A failure of the gate itself blocks (exit 2 here, `onFailure: "block"` in hooks.json for a timeout or a missing
// runtime): the owner's terminal and Claude Code's `!` shell run no hooks, so they still work then. It also runs on
// PreSkillShellCommand, for the commands a skill injects as it loads: PreToolUse never sees those.
//
// This is a policy guard over the command text, not a filesystem boundary: a
// write staged through `bash -c`, `eval`, or a script the hook cannot read is
// invisible here and stays classifier-watched (docs/security.md § Settings from
// chat). What the text does show is judged strictly: a target the shell would
// expand at run time is refused, because the hook cannot know what it names.

import { accessMark, accessPolicy, ACTIONS, CLOSED_ACTIONS, commandAction, may, newlyHeld, ONE_CHAT_RIGHTS, openToWords, OWN_CHAT_RIGHTS, type AccessPolicy, type Sender, type Verdict } from './lib/access';
import { chatCommandEntry, chatCommands } from './lib/chat-commands';
import { FILE_RIGHTS, PROTECTED_FILES, PROTECTED_FOLDERS } from './lib/settings/protected-files';
import { parseDecideArgs, canonicalDecideCommand } from './lib/task-decide-args';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { applyEdit, WRITE_VERBS, TAKES_VALUE } from './settings-edit';
import { isPlainObject, readConfigOrNull, withDefaults } from './lib/config-read';
import { byArg } from './lib/settings/registry';
import { jobChat, LearnedSkills } from './lib/learned-skills';
import { skillTarget } from './skill-guard';
import { rightForPath, rightsUnder } from './lib/settings/protected-paths';
import { runHook } from './lib/hook-input';
import { cachedChat, cachedParentChat, isThreadChannelType } from './lib/channel-chats';
import { sha256 } from './lib/hash';
import { coversChat, isKey, parseKey } from './lib/conversation-key';
import { agentId, resolveProjection, transcriptPath } from './lib/cc-compat';
import { access, approvalTurn, currentTurn, hermitDir, isInjected, originMay, othersWrote, startCall, turnChannelSenders, turnConversation, verdictOf, type RoutineOrigin, type SenderClaim } from './lib/turn-origin';
import { channelStateDirs } from './lib/channel-config';
import { BYPASS_KEY } from './lib/bypass-acceptance';
import { accessScript } from './lib/plugin-access';
import { isContainer } from './lib/container';
import { hostRefusal, serverFileRefusal, standingWorkRights, type HostRefusal } from './lib/host-commands';
import { isWatchKey } from './lib/watch-text';
import { PROJECT_ENV_FILES } from './lib/project-env';
import { clip, safeForLLM } from './lib/sanitize';

type Json = any;

/**
 * One thing a call would change: its name, never a value, and every right it takes. `a|b` is either of two. `instead` is
 * what to say when a right is missing or nobody asked, `chat` the one chat it reaches, `gives` that it makes someone a
 * holder of its right, `host` that no right in chat covers it, and `onHost` the command that does it on the host.
 */
export type Change = { what: string; rights: string[]; instead?: string; chat?: string; gives?: true; host?: true; onHost?: string };

/** How a command starts one of hermitd's own scripts. */
const RUNNER = String.raw`\b(?:bun(?:\s+run)?|hermitd-run|hermitd-exec\.sh|hermitd\s+run(?:\s+\S+)?)`;

/** One channel entry, whose existence is itself enrollment. */
const CHANNEL_ENTRY = /^channels\.[^.]+$/;

/** Settings that say who holds a right, so a write to one is compared before and after. */
const NAMES_HOLDERS = /^(?:groups|grants|chat_grants|channels|chat_commands)(?:\.|$)/;

const WRITE_OUT = 'This change could not be read from the command, so nothing was changed. Run it on its own, as one plain command in the foreground, with the path and the value written out in single quotes or in one quoted heredoc.';
const ONE_CALL = 'Run this change on its own, as one plain command and nothing else in the call. Nothing was changed.';

/** A change this hook cannot work out takes every right it could need. */
const unreadable = (what: string): Change => ({ what, rights: [...new Set([...rightsUnder(), ...CLOSED_ACTIONS])], instead: WRITE_OUT });

/**
 * The chats whose own entries differ between two lists of chat ids or of `{chat_id}` entries, or null when either is no
 * such list. Every entry of an id counts, so a second one for the same chat cannot hide behind the first.
 */
function chatsChanged(before: Json, after: Json): string[] | null {
  const [was, now] = [before ?? [], after ?? []];
  if (!Array.isArray(was) || !Array.isArray(now)) return null;
  const idOf = (entry: Json) => typeof entry === 'string' ? entry : entry?.chat_id;
  const ids = [...new Set([...was, ...now].map(idOf))];
  if (ids.some(id => typeof id !== 'string' || !id)) return null;
  const entriesOf = (list: Json[], id: string) => list.filter(entry => idOf(entry) === id);
  return ids.filter(id => !isDeepStrictEqual(entriesOf(was, id), entriesOf(now, id)));
}

function protectedChanges(before: Json, after: Json, dotted: string): Change[] {
  if (isDeepStrictEqual(before, after)) return [];
  if (dotted === 'browser' && after?.chrome_save_passwords === true && before?.chrome_save_passwords !== true)
    return [{ what: 'Chrome password saving', rights: ['settings:change', 'security:credentials'] }];
  const right = rightForPath(dotted);
  if (right) {
    const chats = OWN_CHAT_RIGHTS.has(right) ? chatsChanged(before, after) : null;
    return chats?.map(id => ({ what: dotted, rights: [right], chat: `${dotted.split('.')[1]}:${id}` })) ?? [{ what: dotted, rights: [right] }];
  }
  if (!rightsUnder(dotted).length) return [];
  if (CHANNEL_ENTRY.test(dotted)) {
    if (after == null) return [{ what: dotted, rights: ['grants:manage'] }];
    // A new channel entry enrolls a channel whatever keys it carries: absent `enabled` means enabled and absent
    // `allowed_users` means everyone may write. The folder registration itself picks is no choice of the sender's.
    if (before == null) {
      const fields = Object.keys(isPlainObject(after) ? after : {})
        .filter(key => key !== 'state_dir' || after.state_dir !== `.claude.local/channels/${dotted.slice('channels.'.length)}`);
      const taken = fields.map(key => rightForPath(`${dotted}.${key}`)).filter(item => item !== null);
      return [{ what: dotted, rights: [...new Set(['settings:change', 'access:allowed-users', ...taken])] }];
    }
  }
  const keys = new Set([
    ...Object.keys(before && typeof before === 'object' ? before : {}),
    ...Object.keys(after && typeof after === 'object' ? after : {}),
  ]);
  return [...keys].flatMap(key => protectedChanges(before?.[key], after?.[key], `${dotted}.${key}`));
}

/** What a change of who may do what gives: each closed right someone gains, which only one of its holders can hand on. */
function givenRights(before: Json, after: Json, what: string): Change[] {
  const parentOf = (chat: string) => {
    const { source, chat: id } = parseKey(chat);
    return cachedParentChat(hermitDir(), source, id);
  };
  return newlyHeld(before, after, parentOf).map(right => ({ what, rights: [right], gives: true }));
}

/** A config file token the shell may rewrite before settings-edit sees it. */
const OPAQUE_FILE = /[$`~\\*?\[\]{}]/;

/** A setting's path or a value word the shell may still rewrite: an expansion, a glob, or a quote that splices words. */
const REWRITTEN = /[$`\\'"*?~{}\[\]]/;

/** One quoted word the shell passes on unchanged, such as a path that names `Bash(docker *)`. */
const WHOLE_QUOTED = String.raw`(?:'[^']*'|"[^"$\x60\\]*")(?=[\s;&|<>]|$)`;
const WHOLE_QUOTED_ONLY = new RegExp(`^${WHOLE_QUOTED}$`);

/** The value settings-edit gets from this token, or null when the text does not show it. `rest` is what follows the token. */
function writtenValue(token: string, rest: string): string | null {
  if (stripQuotes(token) === '--value-stdin') {
    const heredoc = STDIN_HEREDOC.exec(rest);
    return heredoc && (heredoc[1] || !/[$`\\]/.test(heredoc[3])) ? heredoc[3] : null;
  }
  // Text joined to the token is part of the same word.
  if (rest && !/^[\s;&|<>)]/.test(rest)) return null;
  if (token.startsWith("'")) return token.slice(1, -1).replaceAll("'\\''", "'");
  if (token.startsWith('"')) return /[$`\\]/.test(token) ? null : token.slice(1, -1);
  return /^(?:\[\]|\{\})$/.test(token) || !REWRITTEN.test(token) ? token : null;
}

/**
 * Run settings-edit's own write step on a copy of the config and return what it changes, the closed rights it would
 * give included. Null when the outcome is unknown (an unreadable file, a refused edit).
 */
function simulatedEdit(file: string, cwd: string, verb: string, args: string[], what = args[0]): Change[] | null {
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
    return [...[...keys].flatMap(key => protectedChanges(was[key], now[key], key)),
      // The record that the lab's access settings are in force.
      ...(isDeepStrictEqual(accessMark(before), accessMark(after)) ? [] : [{ what: 'chat_commands', rights: ['grants:manage'] }]),
      ...givenRights(before, after, what)];
  } catch {
    return null;
  }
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
 * a leaf-only rule would wave through.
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
export type GateDecision = { decision: 'deny'; reason: string };
let call: { pluginRoot?: string; decision: GateDecision | null; refusal?: string; background?: boolean } = { decision: null };

/** `originMay` for a change that needs one person shown to have asked: a turn another message or wake joined does not. */
const holds = (o: RoutineOrigin, action: string): boolean => o.kind === 'terminal' ? !besideChat(o) : o.kind === 'channel' && o.proven && originMay(o, action);

/** Did a chat message reach the agent in the same turn as text typed at the terminal? Either may be the request, so the terminal's rights do not count. */
const besideChat = (o: RoutineOrigin): boolean => o.kind === 'terminal' && o.joined === 'message';

/** The verdict when the lab's own rule, not the default, closes `action` to this sender. */
const labCloses = (o: RoutineOrigin, action: string): Verdict | null => {
  const verdict = verdictOf(o, action);
  return verdict && !verdict.allowed && verdict.source !== 'default' ? verdict : null;
};

const NOT_ALONE = 'Another message joined this turn, so nothing here shows one person asking for this. Nothing was changed. Ask them to send the request again on its own, in their language.';
const SENDER_LOST = 'The message that started this turn can no longer be read, so nothing here shows who asked. Nothing was shown or changed. Ask them to send the request again, in their language.';
const NOT_DELIVERED = 'This message did not come through the channel, so nothing here shows a person asking for this. Nothing was changed. They must send the request in the chat themselves.';
const closedTo = (action: string, who: string[]): string =>
  `This sender may not do this (${action}): ${openToWords(who)}. Nothing was changed. Tell them in one line, in their language.`;

/** The rights `a|b` lets someone choose from. A host command's rule is one right, whatever it holds. */
const eitherOf = (right: string): string[] => right.startsWith('Bash(') ? [right] : right.split('|');

/** Why the sender may not make this change, or null when they hold `right`, one or either of two. */
function missingRight(o: RoutineOrigin & { kind: 'channel' }, { chat, gives }: Change, right: string): string | null {
  const { config, policy } = access();
  const actions = eitherOf(right);
  let here = false;
  for (const action of actions) {
    if (!originMay(o, action)) continue;
    const everywhere = may(config, { ...policy, chat_grants: {} }, { ...o.sender!, alone: true }, action).allowed;
    if (everywhere || (!ONE_CHAT_RIGHTS.has(action) && (!chat || ownsChat(chat, o.key)))) return null;
    here = true;
  }
  if (here) return `The lab gave this sender this right (${actions[0]}) in this chat only, and this change is not limited to it. Nothing was changed. Someone who holds it for the whole agent can ask for it, or the owner does it on the host. Tell them in one line, in their language.`;
  const { who } = verdictOf(o, actions[0])!;
  return gives ? `This would give ${right} to someone who does not hold it, and only someone who holds it can hand it on: ${openToWords(who)}. Nothing was changed. Tell them in one line, in their language.`
    : closedTo(actions[0], who) + (actions[0] === 'chat:instructions' && originMay(o, 'chat:memory')
      ? ' If they only asked how to work in this chat, save it as this chat\'s remembered rule and say so instead. If they asked to change the instructions themselves, save nothing.' : '');
}

/**
 * The one decision on everything a call changes. Silent when the terminal's own turn makes it, or one person asked in a
 * message the channel delivered and holds every right it takes. Anything else is refused: with who can do it for a
 * person, with how to ask for a turn nobody started.
 */
function settle(payload: Json, changes: Change[], o: RoutineOrigin): void {
  if (o.kind === 'terminal' && o.proven) return;
  const what = [...new Set(changes.map(change => change.what))].sort().join(', ');
  if (isInjected(payload)) return deny(`Refused: ${what}. A command a skill runs while it loads cannot be approved: run it as an ordinary command instead`);
  const byHand = changes.find(change => change.host);
  if (byHand) return deny(byHand.instead!);
  if (othersWrote(o)) return deny(NOT_ALONE);
  if (o.kind === 'channel' && o.sender && !o.wake) {
    for (const change of changes) for (const right of change.rights) {
      const missing = missingRight(o, change, right);
      if (missing) return deny(change.instead ?? (change.onHost ? `${missing} Add the command that does it on the host, filled in and never with a password: \`${change.onHost}\`` : missing));
    }
    if (!o.proven) deny(o.forged ? NOT_DELIVERED : NOT_ALONE);
    return;
  }
  if (o.kind === 'terminal' && o.joined) return deny(NOT_ALONE);
  const unread = changes.find(change => change.instead);
  if (unread) return deny(unread.instead!);
  deny(unattendedRefusal(payload, what, changes, o));
}

/**
 * Why a write of standing work names its creator wrongly, or null. A chat's new routine or watch records who asked for it,
 * and no chat turn rewrites that afterwards.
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

/** The hermitd scripts a chat turn may run only with a right, and their arguments. */
const RIGHTS_SCRIPT = new RegExp(String.raw`${RUNNER}["']?\s+(?:["'][^"'\n]*|\S*)(?<![\w-])(access|cost-report|doctor-check|harness-request|mcp-login|search|settings-edit|skills)(?:\.ts)?["']?(?=[\s;&|)]|$)((?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^;&|\n'"])*)`, 'g');
const rightsScripts = (command: string): { name: string; args: string[] }[] => [...literalShellText(command).matchAll(RIGHTS_SCRIPT)]
  .map(([, name, rest]) => ({ name, args: (rest.match(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s'"])+/g) ?? []).map(arg => arg.replace(/[)`]+$/, '').replace(/['"]/g, '')) }));

/** Programs that show or store a file they are given without running it. */
const READS_FILES = /^(?:\S*\/)?(?:git|cat|head|tail|less|sed|jq|diff|wc|ls|stat|chmod|[ef]?grep|rg)$/;

/**
 * The lab's own actions this command does: a script registered in `skill_actions`, run through `access <dir> run <action>`
 * or by its path, or named in a change of what the agent runs on its own.
 */
function labActions(command: string, policy: AccessPolicy): string[] {
  const actions = rightsScripts(command).filter(({ name, args }) => name === 'access' && args[1] === 'run').map(({ args }) => `skill:${args[2] ?? ''}`);
  const settings = /\b(?:settings-edit|proposal|script-save)\b/.test(command);
  const parts = (literalShellText(command).match(SHELL_COMMAND_PARTS) ?? []).map(part => part.replace(/['"`$(){}]/g, ' ').trim().split(/\s+/));
  for (const [script, action] of Object.entries(policy.skill_actions)) {
    const names = (word: string) => { const file = path.posix.normalize(word); return file === script || file.endsWith(`/${script}`) || (/[./]/.test(word) && script.endsWith(`/${file}`)); };
    const runs = parts.some((words) => { const at = words.findIndex(names); return at >= 0 && !words.slice(0, at).some(word => READS_FILES.test(word)); });
    if (runs || (settings && command.includes(script))) actions.push(`skill:${action}`);
  }
  return actions;
}

/**
 * Why this command may not run for whoever asked, when it does what a chat action covers: the saved model or
 * effort, a queued harness command, or a script the lab registered in `skill_actions`, see `labActions`.
 * A person at the terminal always may. A turn that cannot show one admitted person asking may not.
 */
function actionRefusal(command: string, settingsText: string, origin: () => RoutineOrigin, joined: () => boolean): string | null {
  const wanted = new Set<string>();
  const config = readConfigOrNull(hermitDir());
  const policy = accessPolicy(config);
  // Writing the saved model or effort is the change `!model` and `!effort` make. Turning a saved watch or routine on runs its script.
  for (const [, verb, target, value] of settingsText.matchAll(/settings-edit(?:\.ts)?["']?\s+(?:'[^']*'|"[^"]*"|\S+)\s+([a-z-]+)\s+([^\s;&|<>]+)[ \t]*([^\s;&|<>]*)/g)) {
    const name = resolveTarget(verb, stripQuotes(target));
    if (!WRITE_VERBS.has(verb)) continue;
    if (/^(?:model|effort)$/.test(name)) wanted.add(commandAction(name));
    const [, list, index] = /^(monitors|routines)\.(\d+)\.enabled$/.exec(name) ?? [];
    const saved = list && config?.[list]?.[index];
    const runs = list === 'monitors' ? saved?.command : saved?.precheck;
    if (typeof runs === 'string' && saved.enabled !== true && stripQuotes(value) !== 'false') {
      for (const action of labActions(runs, policy)) wanted.add(action);
    }
  }
  // `harness-request <command> [--then <command>]` queues what the chat commands of those names do.
  for (const { name, args } of rightsScripts(command)) {
    if (name === 'harness-request') for (const arg of args) if (arg.startsWith('/') && ACTIONS.has(commandAction(arg.slice(1)))) wanted.add(commandAction(arg.slice(1)));
  }
  for (const action of labActions(command, policy)) wanted.add(action);
  if (!wanted.size) return null;
  const o = origin();
  for (const action of wanted) {
    // The agent's own upkeep may change the model or effort; a lab's script always needs a person.
    if (o.kind === 'terminal' && (o.proven || (!action.startsWith('skill:') && !joined()))) continue;
    if (othersWrote(o)) return NOT_ALONE;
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

/** Routine fields that pick what a run pays for; `!model` and `!effort` are operator commands too. */
const MEMBER_ASK_FIELDS = ['model', 'effort'];

/**
 * Does a member's write reach past the chat they are in? A chat's standing work
 * belongs to the chat, so an admitted member there, or in one of its threads, creates,
 * edits, retimes, enables, disables and removes one routine bound to it. A
 * whole-array write, a routine with no chat or another chat's, moving or clearing a
 * binding, renaming a routine in place (fires, pauses and history find a routine by
 * id), and setting `model` or `effort` take the wider right. So do the scope and binding rules.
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
 * own? A chat changes only the routines bound to it. Routines with no `chat`, and a whole-array write, take the
 * right to change any routine, which `routineChange` checks. Appending at the first
 * free index reaches no existing routine.
 */
function routineScopeAsks(dotted: string, turn: () => string | null): boolean {
  const m = ROUTINE_PATH.exec(dotted);
  const owner = m?.[1] === undefined ? null : currentRoutines()[Number(m[1])]?.chat ?? null;
  if (owner === null) return false;
  const asking = turn();
  return asking !== null && !ownsChat(owner, asking);
}

/** A routines container write that binds a chat, as an opaque value could. */
function routinesWriteAsks(value: string, turn: () => string | null): boolean {
  const next = parseRoutineWrite(value);
  return !next || chatBindingChanged(next, currentRoutines(), turn);
}

/** `script-save <sub> [<target>]`, the reviewed write of a gate or send script. */
const SCRIPT_SAVE = /\bscript-save(?:\.ts)?["']?\s+([a-z-]+)(?:[ \t]+('[^']*'|"[^"]*"|[^\s;&|<>]+))?/g;

/** What a write of one routine takes, or null when this turn may make it. `lone` says no earlier write in the call can shift its index. */
type RoutineChange = (dotted: string, verb: string, value: string, lone: boolean) => Change | null;

/** `proposal.ts routine`, which upserts one routine by id from a heredoc entry. */
const PROPOSAL_ROUTINE = /proposal(?:\.ts)?["']?\s+routine\b/g;
const HEREDOC_BODY = /^[^\n]*<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?:\n|$)/;

/**
 * An accepted routine proposal is a routine write like any other, so it gets the
 * same origin, binding and scope rules at the index it lands on. An
 * entry the hook cannot read takes the right to change any routine.
 */
function proposalRoutineChange(rest: string, turn: () => string | null, routineChange: RoutineChange): Change | null {
  const body = HEREDOC_BODY.exec(rest)?.[3];
  const entry = body === undefined ? null : parseRoutineWrite(body);
  if (!entry || entry.length !== 1) return { what: 'routines', rights: ['routine:manage-any'] };
  const current = currentRoutines();
  const index = current.findIndex(r => r && r.id === entry[0].id);
  const dotted = `routines.${index >= 0 ? index : current.length}`;
  // An upsert finds its routine by id, so no earlier write can shift what it reaches.
  return routineChange(dotted, 'set', body!, true)
    ?? (chatBindingChanged(entry, current, turn) || routineScopeAsks(dotted, turn) ? { what: dotted, rights: ['routine:manage-any'] } : null);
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
 * other verb's target is already dotted and passes through.
 */
function resolveTarget(verb: string, target: string): string {
  return verb === 'apply-known' ? (byArg(target)?.path ?? target) : target;
}

export { PROTECTED_FILES };
const FILE_NAME = (name: string) => `${name.replace(/\./g, String.raw`\.`)}(?![\\w.-])`;
// A nested file's directory is optional so `$STATE/<basename>` matches the way
// `$DIR/config.json` does: the hook cannot tell which directory a variable names.
const PROTECTED_FILE_ALT = PROTECTED_FILES
  .map((n) => FILE_NAME(n).replace(/^(.+\/)/, '(?:$1)?'))
  .concat(PROTECTED_FOLDERS.map(folder => String.raw`${folder.slice(0, -1)}(?:\/[^\s"']*)?(?![\w.-])`))
  .join('|');
/** The operator's own files, whose names are common elsewhere, so only a path into `.hermit/` names them. */
const OWN_FILES = Object.keys(FILE_RIGHTS).filter(name => !PROTECTED_FILES.includes(name));

function targetsConfigFile(p: string): string | undefined {
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  return PROTECTED_FOLDERS.find((folder) => normalized.includes(`.hermit/${folder}`))
    ?? [...PROTECTED_FILES, ...OWN_FILES].find((name) => normalized.endsWith(`.hermit/${name}`));
}

/**
 * An edit of the `.mcp.json` in the agent's own folder, whose servers are approved as a whole (lib/project-servers.ts), so it adds one.
 * Only who asked is checked here. Auto mode reviews every write of this file, a shell command's too:
 * https://code.claude.com/docs/en/permission-modes#protected-paths
 */
function editsServerFile(file: string, cwd: string): boolean {
  const dir = hermitDir();
  return path.basename(file) === '.mcp.json' && readConfigOrNull(dir)?.backup?.folder === 'agent'
    && resolvedTarget(file, cwd) === resolvedTarget(path.join(path.dirname(dir), '.mcp.json'), cwd);
}

/** What a write of this protected file by hand takes. */
function fileChange(name: string): Change {
  const right = FILE_RIGHTS[name];
  if (right) return { what: name, rights: [right] };
  return { what: name, rights: [], host: true, instead: name === 'config.json'
    ? 'config.json is never written by hand here, because that skips the checks and the history. Nothing was changed. Use `.hermit/bin/hermitd-run settings-edit .hermit/config.json set <path> <value>`, or the settings skill.'
    : `Only the agent's own commands write ${name}. Nothing was changed. Use the command that owns it; by hand it is changed on the host.` };
}

type ConfigScript = { path: string; right: string; display: string };

function configScripts(): ConfigScript[] {
  const dir = hermitDir();
  const config = readConfigOrNull(dir);
  if (!config) return [];
  let root: string;
  try { root = fs.realpathSync(path.dirname(dir)); } catch { return []; }
  const scripts: ConfigScript[] = [];
  for (const script of Object.keys(accessPolicy(config).skill_actions)) {
    scripts.push({ path: resolvedTarget(script, root), right: 'code:scripts', display: script });
  }
  if (Array.isArray(config.monitors)) {
    config.monitors.forEach((monitor: Json) => {
      if (typeof monitor?.command !== 'string') return;
      for (const word of monitor.command.split(/\s+/)) {
        if (!word) continue;
        const expanded = stripQuotes(word).replaceAll('${CLAUDE_PROJECT_DIR}', root)
          .replaceAll('${CLAUDE_PLUGIN_ROOT}', call.pluginRoot ?? process.env.CLAUDE_PLUGIN_ROOT ?? path.resolve(import.meta.dir, '..'));
        try {
          const real = fs.realpathSync(path.resolve(root, expanded));
          if (real.startsWith(root + path.sep) && fs.statSync(real).isFile()) {
            scripts.push({ path: real, right: 'watch:manage-any', display: word });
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

/** A write of a script a watch or one of the lab's own actions runs. */
function scriptChanges(target: string, cwd: string, scripts: ConfigScript[]): Change[] {
  const real = resolvedTarget(target, cwd);
  return scripts.filter(entry => entry.path === real).map(({ right, display }) => ({ what: `script ${display}`, rights: [right] }));
}

// A pin can serve several command names. Every audience must belong to this chat.
function commandOwnersAsk(config: Json, dir: string, key: string, asking: string, sender: Sender | undefined): boolean {
  const pins = require('./lib/script-pins') as typeof import('./lib/script-pins');
  const policy = accessPolicy(config);
  for (const [name, entry] of Object.entries(chatCommands(config))) {
    if (typeof entry?.script !== 'string' || pins.pinKey(dir, entry.script) !== key) continue;
    const action = `command:${name}`;
    const chats = Object.keys(policy.chat_grants).filter(chat => Object.hasOwn(policy.chat_grants[chat], action));
    if ((policy.grants[action] ?? []).some(item => item !== 'operators')
      || !chats.length || chats.some(chat => !ownsChat(chat, asking)) || !sender || !may(config, policy, sender, action).allowed) return true;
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

/** A heredoc that directly follows a `--value-stdin` token. */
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
 * The right a watch write takes: `watch` for one watch of the asking chat, added, turned on, stopped or removed, else
 * `watch:manage-any`. A turn nobody wrote adds one switched off and turns none on with it. `plain` says it is a literal, isolated settings-edit call on a watch this turn may reach, the only
 * kind a turn nobody wrote may make.
 */
function watchWrite(command: string, verb: string, dotted: string, token: string, origin: RoutineOrigin): { right: string; plain: boolean } {
  const wider = { right: 'watch:manage-any', plain: false };
  const own = { right: 'watch:manage', plain: true };
  const match = WATCH_EDIT_PREFIX.exec(command);
  if (!match || origin.kind === 'unknown') return wider;
  const tail = command.slice(match[0].length);
  const config = readConfigOrNull(hermitDir());
  if (!config || (config.monitors !== undefined && !Array.isArray(config.monitors))) return wider;
  const monitors: Json[] = config.monitors ?? [];
  const inChat = (chat: unknown) => origin.kind === 'channel' && ownsChat(chat, origin.key);
  const owning = (entry: Json) => entry.chat == null || inChat(entry.chat);
  const asked = origin.kind === 'channel' && !!origin.sender && !origin.wake;

  if (verb === 'append' && dotted === 'monitors') {
    const text = watchEntryText(tail, token);
    if (text === null) return wider;
    let entry: Json;
    try { entry = JSON.parse(text); } catch { return wider; }
    if (!watchShape(entry) || typeof entry.description !== 'string'
      || (entry.chat !== undefined && typeof entry.chat !== 'string')
      || monitors.some(item => item?.id === entry.id)) return wider;
    if (inChat(entry.chat) && (entry.enabled === false || (entry.enabled === true && asked))) return own;
    return { right: 'watch:manage-any', plain: entry.enabled === true && owning(entry) };
  }
  const indexed = /^monitors\.(0|[1-9]\d*)(?:\.enabled)?$/.exec(dotted);
  if (!indexed) return wider;
  const entry = monitors[Number(indexed[1])];
  if (!entry || !owning(entry)) return wider;
  // One that belongs to no chat takes the wider right, whatever the change.
  const right = origin.kind === 'terminal' || inChat(entry.chat) ? 'watch:manage' : 'watch:manage-any';
  if (verb === 'unset' && dotted === `monitors.${indexed[1]}`) return { right, plain: tail === `unset ${dotted}` };
  if (verb !== 'set' || dotted !== `monitors.${indexed[1]}.enabled`) return wider;
  if (tail === `set ${dotted} false`) return { right, plain: true };
  const plain = tail === `set ${dotted} true` && watchShape(entry);
  return { right: plain && asked && inChat(entry.chat) ? 'watch:manage' : 'watch:manage-any', plain };
}

/** One settings-edit call without what is chained around it: its runner before `at`, and its heredoc after `end`. */
function callAlone(command: string, at: number, end: number): string {
  const runner = /(?:\.hermit\/bin\/hermitd-run |bun \S+\/scripts\/)$/.exec(command.slice(0, at))?.[0] ?? '';
  const heredoc = /--value-stdin$/.test(command.slice(at, end)) ? STDIN_HEREDOC.exec(command.slice(end))?.[0].trimEnd() ?? '' : '';
  return command.slice(at - runner.length, end) + heredoc;
}

/** What a watch write takes, or null when a chat's own fire, watch or handed-back work may make it. */
function watchChange(command: string, verb: string, dotted: string, token: string, origin: RoutineOrigin, alone: string): Change | null {
  const { right, plain } = watchWrite(command, verb, dotted, token, origin);
  if (plain && origin.kind === 'channel' && origin.proven && (origin.wake || !origin.sender)) {
    const stops = verb === 'unset' || stripQuotes(token) === 'false';
    // A chat's own watch or fire carries the chat; a monitor the agent armed never turns another watch on.
    if (right === 'watch:manage' ? !origin.sender || originMay(origin, 'watch:manage') || originMay(origin, 'watch:manage-any')
      : (stops || !origin.watched) && originMay(origin, 'watch:manage-any')) return null;
  }
  if (right === 'watch:manage') return { what: dotted, rights: ['watch:manage|watch:manage-any'] };
  const chained = origin.kind === 'channel' && !!origin.sender && !origin.wake && originMay(origin, 'watch:manage')
    && watchWrite(alone, verb, dotted, token, origin).right === 'watch:manage';
  return { what: dotted, rights: [right], ...chained && { instead: ONE_CALL } };
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, '');
}

/** The same change gives the same key on every wake: list entries go by id, since their index moves. */
function questionKey(reason: string, config: Json): string {
  const stable = reason.replace(/\b(routines|monitors)\.(\d+)/g, (path, list, n) => {
    const id = config?.[list]?.[Number(n)]?.id;
    return id ? `${list}.${id}` : path;
  });
  return `settings:${sha256(stable).slice(0, 12)}`;
}

/** `Bash(*...)` rules also match words a command only passes on as text. A heredoc's text is never read as a command, so a note that names one still gets through. */
const asText = (rights: string[]): string => rights.every(right => right.startsWith('Bash(*'))
  ? 'The one exception: if the command only passes these words as text to one of the agent\'s own scripts, such as a note or a notice, run that script again with the text on stdin in one quoted heredoc. ' : '';

/**
 * Why a change is refused in a turn nobody started, and how to ask for it. The question is one decision on a task
 * record that names the rights it takes, so `task answer` checks who replies and a later wake finds it already asked.
 */
function unattendedRefusal(payload: Json, what: string, changes: Change[], turn: RoutineOrigin): string {
  const rights = [...new Set(changes.flatMap(change => change.rights.map(right => eitherOf(right)[0])))];
  const refused = `Refused, nothing in this command ran: ${what} (needs ${rights.join(' and ')}). No person started this turn, so nobody can approve it here, not even someone who writes while it runs. Do not retry or reword it. ${asText(rights)}`;
  if (agentId(payload) != null) {
    return refused + 'You are a subagent: do not ask anyone. Record the step as deferred when your instructions have a way to, otherwise report the exact change and why it is needed.';
  }
  if (rights.length > 2) return refused + 'It takes more rights than one question can ask for: split it into changes that need one or two each.';
  const dir = hermitDir();
  const { config, policy } = access();
  const key = questionKey(what, config);
  // A turn something else joined may be doing that work, which can belong to another chat.
  const tPath = transcriptPath(payload);
  const several = turn.kind === 'unknown' || (turn.kind === 'channel' && !turn.proven) || !tPath || currentTurn(tPath).prompt.joined;
  // The chats the change is about: a right held in one chat only covers that chat.
  const reaches = [...new Set(changes.flatMap(change => change.chat ?? []))];
  const { chatsHolding, heldIn } = require('./lib/decisions') as typeof import('./lib/decisions');
  const chats = chatsHolding(dir, rights, reaches);
  // The record names the chat the change came up in, unless that chat is where these questions go.
  const own = turn.kind === 'channel' && !several && !chats.includes(turn.key) ? turn.key : null;
  // The question itself goes there only when the lab chose no other place and someone there can say yes.
  const inChat = own !== null && !Object.hasOwn(policy.send, 'operator_question') && heldIn(dir, own, rights, reaches);
  const answered = inChat || chats.length > 0;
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
    else if (declined) earlier = `Someone who may decide it already said no to ${name}. For that same change, stop here and do not ask again. Otherwise: `;
  } catch { /* an unreadable record costs only this hint; opening the question reports it */ }

  const decision = JSON.stringify({ purpose: 'input', authority: inChat ? 'chat' : 'admin', rights, ...(reaches.length && { reaches }), generation: 1, closes_on: ['no'], resume: '<the exact change to make, in words, not as a command>' }).replaceAll("'", "'\\''");
  const open = `Save one question for someone who may decide it: \`.hermit/bin/hermitd-run task open .hermit --title '<the change and why, as a yes or no question>' --done 'Answered, and the change made or dropped' --requester agent${own ? ` --conversation '${own}'` : ''} --waiting-on admin --dedupe-key '${key}' --decision '${decision}'\`. `;
  const notice = 'Only if it prints "created":true, run `.hermit/bin/hermitd-run channel-send .hermit --notice --task <id>` once with ';
  const send = inChat ? `${notice}{"client":"<the question with the details, in the language of that chat>"} on stdin. It asks in that chat, where someone holds this right; put the question in no other chat. `
    : `${notice}{"maintainer":"<the question with the details>","fallback":"primary"} on stdin. It asks where admin questions go; put the question in no chat yourself. `
      + (chats.length ? '' : 'No chat gets these questions: it waits on the host, where the operator types /hermitd:task-decide <id> yes or no in a terminal or the Claude app. ');
  return refused + earlier + open + send + (several ? 'Do not mention other chats or their events. ' : '')
    + `Make the change only in the turn where ${answered ? 'someone who holds this right says yes' : 'that yes is recorded on the host'}.`;
}

/** A refused host command or connected tool, in words: its own reason, or the one question that asks for it. */
export const refusalText = (payload: Json, { rules, what, reason, standing }: HostRefusal, turn: RoutineOrigin): string =>
  reason !== undefined ? `${reason} ${asText(rules)}`.trim() : unattendedRefusal(payload, what, [{ what, rights: rules }], turn) + (agentId(payload) == null ? standing ?? '' : '');

/** Agent management scripts, and the typed commands (plus required flag, if any) that may run each. */
const MANAGEMENT_COMMANDS: Record<string, Array<{ command: string; flag?: string }>> = {
  'request-restart': [{ command: 'hermitd:hermit-restart' }, { command: 'hermitd:channel-setup' }],
  'self-update': [{ command: 'hermitd:hermit-update' }],
  'doctor-fix': [{ command: 'hermitd:hermit-doctor', flag: '--fix' }],
};
const MANAGEMENT_NAMES = Object.keys(MANAGEMENT_COMMANDS).join('|');
const MANAGEMENT_MENTION = new RegExp(MANAGEMENT_NAMES);
/** A run of one, not a mention. */
const MANAGEMENT_PREFIX = String.raw`${RUNNER}\s+\S*\b`;
const MANAGEMENT_RUN = new RegExp(String.raw`${MANAGEMENT_PREFIX}(${MANAGEMENT_NAMES})(?:\.ts)?(?=["'\s]|$)`);
const RC_RUN = new RegExp(String.raw`${MANAGEMENT_PREFIX}rc-server(?:\.ts)?\s+(start|status|stop|cleanup|gc)(?=[\s;&|)]|$)`, 'g');

/** A run of mod-install or mod-remove and its first argument (a mod name or a subcommand). */
const MOD_RUN = new RegExp(String.raw`${RUNNER}\s+\S*\bmod-(install|remove)(?:\.ts)?(?:\s+(\S+))?`, 'g');

/** A step of a sign-in that shows its link or takes its code. */
const MINT_STEP = new RegExp(String.raw`${RUNNER}\s+\S*\bsetup-token-mint(?:\.ts)?\s+(?:start|await-url|submit-code|await-token-and-install|terminal)\b`);

function deny(reason: string): void {
  call.decision ??= { decision: 'deny', reason };
}

/**
 * A shell write that lands on config.json without going through settings-edit:
 * a redirect, `cp`/`mv` with it as the destination (the last argument), `tee`
 * onto it, `sed -i` over it, or `rm`/`unlink`/`mv` taking it away. The path is matched by its
 * `.hermit/config.json` tail, or by a `$`-expanded prefix ending in
 * `config.json`, since the hook cannot resolve the variable. The other protected files match the same way.
 */
const CONFIG_FILE_PATH = String.raw`(?:\S*\.hermit\/(?:${PROTECTED_FILE_ALT}|${OWN_FILES.map(FILE_NAME).join('|')})|\$\S*\/(?:${PROTECTED_FILE_ALT}))["']?`;
const CONFIG_FILE_WRITE = new RegExp(
  String.raw`>\s*["']?${CONFIG_FILE_PATH}`
  + String.raw`|\b(?:cp|mv)\s[^|;&\n]*?\s["']?${CONFIG_FILE_PATH}(?=\s*(?:[|;&]|$))`
  + String.raw`|\b(?:tee|sed\s+(?:-\S+\s+)*-i\S*)\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`
  // Removing or moving one away counts too: a missing pin store, for one, re-adopts every script as approved.
  + String.raw`|\b(?:rm|unlink|mv)\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`
  // So does bringing an older version back.
  + String.raw`|\bgit(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+(?:checkout|restore(?![^|;&\n]*\s(?:-S|--staged)\b))\s[^|;&\n]*?["']?${CONFIG_FILE_PATH}`,
  'gm',
);
const PROTECTED_NAME = new RegExp([PROTECTED_FILE_ALT, ...OWN_FILES.map(FILE_NAME)].join('|'), 'g');

/** Do these git options leave the file itself alone? */
const indexOnly = (args: string[]): boolean => args.some(arg => /^(?:-[qpmW]*S|--staged$|--cached$)/.test(arg))
  && !args.some(arg => /^(?:-[qpmS]*W|--w)/.test(arg));

/** Protected files an older version of which these git commands bring back without naming them: a folder, a glob or a whole commit. */
function gitRestoredFiles(command: string, cwd: string): string[] {
  if (!/\bgit\b[\s\S]*\b(?:checkout|switch|restore|revert)\b/.test(command)) return [];
  const { git } = require('./lib/backup') as typeof import('./lib/backup');
  const { commandsIn } = require('./lib/bash-rules') as typeof import('./lib/bash-rules');
  const found: string[] = [];
  const state = fs.realpathSync(hermitDir());
  let at = cwd;
  let repeated = false;
  for (const line of commandsIn(command)) {
    // A git command with options comes a second time without them.
    if (repeated) { repeated = false; continue; }
    const words = (line.match(SHELL_WORDS) ?? []).map(stripQuotes);
    if (words[0] === 'cd' && words[1]) { at = path.resolve(at, words[1]); continue; }
    if (words[0] !== 'git') continue;
    let dir = at;
    let i = 1;
    for (; words[i]?.startsWith('-'); i++) {
      repeated = true;
      if (words[i] === '-C') dir = path.resolve(dir, words[i + 1] ?? '');
      if (['-C', '-c'].includes(words[i])) i++;
    }
    const [verb, ...args] = words.slice(i);
    // The name of a new branch is no older version.
    const names = args.filter((arg, n) => !arg.startsWith('-') && !/^(?:-[bBcC]|--orphan|--create)$/.test(args[n - 1] ?? ''));
    if (!names.length || !['checkout', 'switch', 'restore', 'revert'].includes(verb)) continue;
    const top = git(dir, ['rev-parse', '--show-toplevel']).stdout.trim();
    const folder = top && path.relative(top, state);
    if (!folder || folder.startsWith('..')) continue;

    const within = ['--', `:(top,literal)${folder}`];
    const changedSince = (commit: string) => ['diff', '--name-only', '--no-renames', '-z', commit, ...within];
    const from = verb === 'checkout' ? names[0]
      : args.flatMap((arg, n) => arg.match(/^--source=(.+)/)?.[1] ?? (/^(?:-s|--source)$/.test(args[n - 1] ?? '') ? arg : []))[0];
    // With the files only the older version has.
    const listed = [[], ...(from ? [[`--with-tree=${from}`]] : [])].map(tree => ['ls-files', '--full-name', '-z', ...tree, '--', ...names]);
    const queries: string[][] = [];
    if (verb === 'revert') for (const name of names) queries.push([name.includes('..') ? 'log' : 'show', '--format=', '--name-only', '--no-renames', '-m', '-z', name, ...within]);
    if (verb === 'switch') queries.push(changedSince(names[0]));
    if (verb === 'checkout') queries.push(...listed, ...(args.includes('--') ? [] : [changedSince(names[0])]));
    if (verb === 'restore' && !indexOnly(args)) queries.push(...listed);
    for (const rel of queries.flatMap(query => git(dir, query).stdout.split('\0')).map(rel => rel.trim())) {
      const name = rel.startsWith(`${folder}/`) && targetsConfigFile(`.hermit/${rel.slice(folder.length + 1)}`);
      if (name) found.push(name);
    }
  }
  return found;
}

/** Every protected file this command writes, moves or removes. */
function writtenFiles(command: string, targets: string[], cwd: string): string[] {
  const names = [...targets.map(targetsConfigFile).filter(name => name !== undefined), ...gitRestoredFiles(command, cwd)];
  // Blanking only removes matches, so a command the raw scan clears needs no second pass.
  if (command.search(CONFIG_FILE_WRITE) < 0) return [...new Set(names)];
  const text = literalShellText(command);
  for (const match of text.matchAll(CONFIG_FILE_WRITE)) {
    // A redirect or a `cp` names what it writes last; the others touch every file they are given.
    const last = /^(?:>|cp\b)/.test(match[0]);
    const found = (last ? match[0] : text.slice(match.index).split(/[|;&\n]/)[0]).match(PROTECTED_NAME) ?? [];
    names.push(...(last ? found.slice(-1) : found).map(name => [...PROTECTED_FILES, ...OWN_FILES].find(file => file === name || file.endsWith(`/${name}`)) ?? name));
  }
  return [...new Set(names)];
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
  // `mv a b 2>/dev/null`: the 2 is no file.
  const text = literalShellText(command, false).replace(/(\s)\d+(?=>)/g, '$1');
  const writes = />(?:\||&(?![\d-]))?\s*((?:"[^"]*"|'[^']*'|[^\s;&|<>"'])+)|\b(cp|mv|tee|sed)\s+((?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^|;&<>\n"'\\])*)/g;
  for (let match: RegExpExecArray | null; (match = writes.exec(text));) {
    // Continue from the first separator in what was read, also one inside quotes.
    const read = match[1] ?? match[3];
    writes.lastIndex += read.search(/[|;&<>\n]|$/) - read.length;
    if (match[1]) {
      targets.push(match[1]);
      continue;
    }
    const raw = match[3].match(SHELL_WORDS) ?? [];
    const comment = raw.findIndex(word => word.startsWith('#'));
    const words = raw.slice(0, comment < 0 ? undefined : comment).map(word => word.replace(/["']/g, ''));
    const files = words.filter(word => !word.startsWith('-'));
    if (match[2] === 'cp' || match[2] === 'mv') {
      if (words.length >= 2) targets.push(...files.slice(-1));
    } else if (match[2] === 'tee') {
      targets.push(...files);
    } else if (words.some(word => /^(?:-[abnErsuz]*i|--i)/.test(word))) {
      // Only options without a value can stand before the `i`: in `-ffilter.sed` it is part of a name.
      targets.push(...files);
    }
  }
  // Without quotes, and without the end of a subshell the path closes.
  return [...new Set(targets.map(target => target.replace(/["']/g, '').replace(/[)`}]+$/, '')))];
}

/** A token the shell would still expand: the hook cannot know what it names. */
const SHELL_EXPANDS = /[$`]/;

const SHELL_WORDS = /(?:[^\s"'\\]+|\\.|"[^"]*"|'[^']*')+/g;

// Split commands without treating separators inside quotes as shell syntax.
const SHELL_COMMAND_PARTS = /(?:'[^']*'|"[^"]*"|\\[\s\S]|[^;&|\n])+/g;

const BYPASS_ACCEPT_DENIAL = 'Only a person at a terminal on the host can accept bypass mode: ask the operator to run `hermitd restart` there and accept it. Do not write this key another way.';
const NATIVE_SETTINGS_FILE = /(?:^|\/)\.claude\/settings(?:\.local)?\.json$/i;

const ACCEPTANCE_FILE = /(?:^|\/)(?:\.claude\/settings(?:\.local)?|\.hermit\/claude-settings)\.json$|^\$.*\/claude-settings\.json$/i;

/** A shell command that names the acceptance key and writes a settings file Claude Code reads it from.
 *  This refuses, whoever asked, so it goes by the exact files written, not by CONFIG_FILE_WRITE's looser match. */
function shellAcceptsBypass(command: string): boolean {
  if (!command.replace(/['"\\]/g, '').includes(BYPASS_KEY)) return false;
  // Also with `"$DIR"/file` joined, and with quoted or heredoc text opened when a shell may run it (`bash -c "..."`).
  const forms = [command, command.replace(/(["'])([^\s"'\\]*)\1/g, '$2')];
  if (RUNS_SHELL_TEXT.test(command)) forms.push(command.replace(/['"\\]|<</g, ''));
  return forms.flatMap(shellWriteTargets).some(target => ACCEPTANCE_FILE.test(target));
}

/** A write of Claude Code's own settings files. In a shell command also one that deletes, moves away or restores a file by name. */
function nativeSettingsChanges(targets: string[], cwd: string, command = ''): Change[] {
  const named = (word: string) => NATIVE_SETTINGS_FILE.test(path.resolve(cwd, word.replace(/["']/g, '').replace(/\\/g, '/')));
  const takenAway = () => {
    if (!/settings(?:\.local)?\.json/i.test(command)) return false;
    const { commandsIn } = require('./lib/bash-rules') as typeof import('./lib/bash-rules');
    return commandsIn(command).some(line => {
      const [program = '', ...words] = line.match(SHELL_WORDS) ?? [];
      return (/^(?:rm|unlink|mv)$/.test(program) || (program === 'git' && /^(?:checkout|restore|rm|mv)$/.test(words[0]) && !indexOnly(words))) && words.some(word => named(word.replace(/[<>].*$/, '')));
    });
  };
  return targets.some(named) || takenAway() ? [{ what: 'permission rules', rights: ['security:permission-rules'] }] : [];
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

/** Writes into a channel state folder or onto the project `.env` files the next start reads; Docker reads only `.env`, at container creation. */
function channelFileChanges(targets: string[], cwd: string, shell = true): Change[] {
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
  return labels.map(what => ({ what, rights: ['security:credentials'] }));
}

const CHANNEL_ACCESS_WRITES = new Set(['pair', 'policy', 'unpair', 'group-remove', 'group-allow', 'group-add', 'group-listen']);

/** Does the plugin of this configured channel keep the list `group-allow` changes? */
function pluginKeepsList(channel: string): boolean {
  const entry = readConfigOrNull(hermitDir())?.channels?.[channel];
  return isPlainObject(entry) && accessScript(hermitDir(), channel, entry) !== null;
}

/** The rights a channel-access write takes. Letting in someone the channel already admits is narrower than changing who it admits. */
function accessRights(verb: string, channel: string, flags: string): string[] {
  if (verb === 'group-add') {
    const shared = [...flags.matchAll(/(?:^|\s)--shared(?:\s+(\S+))?/g)];
    return ['access:add-chat', ...(shared.length && shared.every(([, value]) => value === 'no') ? [] : ['access:share-history']),
      // Nicknames and the seen mark work in every chat of the channel.
      ...(/(?:^|\s)--(?:nicknames|ack-off)(?=\s|$)/.test(flags) ? ['settings:change'] : [])];
  }
  if (verb === 'group-listen') return ['chat:listen-any'];
  if (verb === 'unpair') return ['access:unpair'];
  if (verb === 'pair' || verb === 'policy') return ['security:permission-rules'];
  if (verb === 'group-allow' && !pluginKeepsList(channel) && !/(?:^|\s)--open(?=\s|$)/.test(flags)) {
    const known = access().config?.channels?.[channel]?.allowed_users;
    const [, option, ids] = /(?:^|\s)--(add|remove)\s+(\S+)/.exec(flags) ?? [];
    if (option === 'remove' || (option === 'add' && (!Array.isArray(known) || ids.split(',').every(id => known.includes(id))))) return ['access:allowed-users|access:admit'];
  }
  return ['access:allowed-users'];
}

/** What the channel-access writes in this command change. */
function channelAccessChanges(command: string, settingsText: string): Change[] {
  if (!/channel-access(?:\.ts)?\b/.test(command)) return [];
  const changes: Change[] = [];
  // Split the blanked text so an apostrophe in a heredoc body cannot join a real call to the body.
  for (const { 0: text, index } of settingsText.matchAll(SHELL_COMMAND_PARTS)) {
    // A backslash-newline continues the command. Keep offsets when normalizing it.
    const part = command.slice(index, index + text.length).replace(/\\\n/g, '  ');
    const call = /(channel-access(?:\.ts)?)['"]?\s+(?:'[^']*'|"[^"]*"|\S+)\s+(\S+)(?:\s+(.*))?/.exec(part);
    if (!call || !settingsText.startsWith(call[1], index + call.index)) continue;
    const verb = call[2].replace(/['"\\]/g, '');
    if (verb === 'show' || verb === 'ensure-defaults') continue;
    // Single-quoted text is literal, so a nickname regex's `$` anchor stays readable.
    if (SHELL_EXPANDS.test(part.replace(/'[^']*'/g, ''))) {
      changes.push(unreadable('channel-access'));
      continue;
    }
    const args = (call[3] ?? '').replace(/['"\\]/g, '').match(/^(\S+)\s+(\S+)(.*)/);
    if (!CHANNEL_ACCESS_WRITES.has(verb)) continue;
    if (!args) {
      changes.push(unreadable('channel-access'));
      continue;
    }
    const [, channel, value, flags] = args;
    const what = `channel access (${verb} ${channel}${/^group-/.test(verb) ? ` ${value}` : ''})`;
    changes.push({ what, rights: accessRights(verb, channel, flags), ...(/^group-/.test(verb) ? { chat: `${channel}:${value}` } : {}) });
  }
  return changes;
}

const BROWSER_LINK = /(?<![\w-])browser(?:\.ts)?\s+link\s/;

/** Quoting cannot hide a task decision or a tool's sign-in that names, or could be fed, a sender. */
function claimsSender(text: string): boolean {
  const plain = text.replace(/['"\\]/g, '');
  return (BROWSER_LINK.test(plain) || /\btask(?:\.ts)?\s+(?:answer|close|cancel|note)\b|\bmcp-login(?:\.ts)?\s/.test(plain))
    && /--(?:user|chat)(?![\w-])|\bxargs\b/.test(plain);
}

function taskSenderClaims(command: string): SenderClaim[] | null {
  if (!claimsSender(command)) return [];
  const commands = command.match(SHELL_COMMAND_PARTS) ?? [];
  // Only expansions that can reach a task invocation or a --user flag are opaque; piped text such as `echo "$5"` is not.
  for (const part of commands) {
    const plain = part.replace(/['"\\]/g, '');
    const sensitive = BROWSER_LINK.test(plain) || /\b(?:task|mcp-login)(?:\.ts)?\b|--user(?![\w-])/.test(plain);
    if (sensitive && SHELL_EXPANDS.test(part.replace(/'[^']*'/g, ''))) return null;
  }
  const claims: SenderClaim[] = [];
  for (const part of commands) {
    if (!claimsSender(part)) continue;
    const raw = part.match(/'[^']*'|"[^"]*"|[^\s]+/g) ?? [];
    // A quoted heredoc delimiter (`<<'EOF'`) is a redirection, not a spliced word.
    if (raw.some(token => !/^(?:'[^']*'|"[^"]*"|[^\s'"\\]+|\d*<<-?(?:'\w+'|"\w+"))$/.test(token))) return null;
    const tokens = raw.map(stripQuotes);
    const taskIndexes = tokens.flatMap((token, index) =>
      /(?:^|\/)(?:task|mcp-login)(?:\.ts)?$/.test(token)
      || (/(?:^|\/)browser(?:\.ts)?$/.test(token) && tokens[index + 1] === 'link') ? [index] : []);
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

/**
 * Why a chat turn may not run a command that shows more than its sender may see, or null. The scripts take no identity,
 * so the check is here: spending, the agent's own setup, and what other chats said. A bound fire or watch event reads for its chat.
 */
function readRefusal(command: string, origin: () => RoutineOrigin): string | null {
  for (const { name, args } of rightsScripts(command)) {
    const [, verb, target] = args;
    const rights = name === 'cost-report' ? ['detail:costs']
      : name === 'doctor-check' ? ['detail:technical', 'agent:doctor']
      : name === 'settings-edit' ? (verb === 'access-setup' ? ['grants:manage', 'settings:routes'] : verb === 'show' || (verb === 'get' && !/^[\w-]/.test(target ?? '')) ? ['detail:technical'] : null)
      : name === 'access' ? (verb === 'show' || verb === 'routes' ? ['detail:technical'] : null)
      : name === 'skills' ? (args.some(arg => /^(?:pin|unpin|rollback)$/.test(arg)) ? ['settings:learned-skills'] : null)
      : name === 'search' ? [] : null;
    if (!rights) continue;
    const o = origin();
    if (o.kind === 'unknown' && o.lost) return SENDER_LOST;
    if (besideChat(o)) return NOT_ALONE;
    if (o.kind !== 'channel' || !o.sender || o.wake || rights.some(right => holds(o, right))) continue;
    // Anyone may ask who holds one right in their own chat, and whether they do themselves. The answer names groups only.
    if (name === 'access' && verb === 'show' && o.proven && (args.length === 4 || args.length === 5) && ownsChat(target, o.key)
      && (args[4] === undefined || args[4] === `${o.sender.source}:${o.sender.verified}`)) continue;
    if (name === 'search') {
      const chats = args.filter(arg => arg.startsWith('--chat=')).map(arg => arg.slice('--chat='.length));
      if (chats.length && chats.every(chat => ownsChat(chat, o.key))) continue;
      return `A chat turn searches its own chat only. Run it again with --chat=${o.key}`;
    }
    return othersWrote(o) || rights.some(right => originMay(o, right)) ? NOT_ALONE : closedTo(rights[0], verdictOf(o, rights[0])!.who);
  }
  return null;
}

/** A quoted heredoc that is this call's stdin: the shell passes its body unchanged. */
const SETUP_HEREDOC = /^(?:[^\n;&|<>]*[ \t])?<<[ \t]*(['"])([A-Za-z_]\w*)\1[ \t]*\n([\s\S]*?)\n\2(?:\n|$)/;

/** What an `access-setup apply` proposal would change. `file` is null when the config may differ by the time it runs. */
function setupEdit(rest: string, file: string | null): Change[] {
  try {
    const { parseProposal, setupChanges, withSetup } = require('./lib/access-setup') as typeof import('./lib/access-setup');
    const proposal = parseProposal(SETUP_HEREDOC.exec(rest)![3].trim());
    const config = readConfigOrNull(resolveProjection(path.dirname(file!)));
    if (!config) return [unreadable('access-setup')];
    const changes = setupChanges(config, proposal);
    return [...changes.map(({ path: name }) => ({ what: name, rights: [rightForPath(name)!] })), ...givenRights(config, withSetup(config, changes), 'access-setup')];
  } catch {
    return [unreadable('access-setup')];
  }
}

/** A saved standing rule is one memory file: `feedback_role_<channel>_<chat>_…` for one chat, `feedback_role_…` for everywhere. */
function roleFileChanges(file: string, origin: () => RoutineOrigin): Change[] {
  const base = path.basename(file);
  if (!/^feedback_role_.*\.md$/.test(base)) return [];
  const o = origin();
  if ((o.kind === 'unknown' && o.lost) || besideChat(o)) return [{ what: base, rights: ['settings:instructions'] }];
  if (o.kind !== 'channel' || !o.sender || o.wake) return [];
  const { source, chatId, parent } = o.sender;
  const own = [o.key, `${source}:${chatId}`, ...('key' in parent ? [parent.key] : [])]
    .some(chat => new RegExp(`^feedback_role_${chat.replace(/[^A-Za-z0-9]+/g, '[^A-Za-z0-9]+')}(?![A-Za-z0-9])`).test(base));
  if (own) return originMay(o, 'chat:memory') ? [] : [{ what: base, rights: ['chat:memory'] }];
  return [{ what: base, rights: ['settings:instructions'], ...(originMay(o, 'settings:instructions') ? {} : {
    instead: `${closedTo('settings:instructions', verdictOf(o, 'settings:instructions')!.who)} A rule for this chat alone goes in feedback_role_<channel>_<chat id>_<name>.md.` }) }];
}

/** A change to a skill that is a job in any of these texts takes `job:manage`: for the whole agent, unless the job names this chat. */
function jobChanges(skill: string, texts: string[], origin: () => RoutineOrigin): Change[] {
  const chats = texts.map(jobChat).filter(chat => chat !== null);
  if (!chats.length) return [];
  const o = origin();
  const here = o.kind === 'channel' && o.proven && chats.every(chat => ownsChat(chat, o.key));
  const [before, after] = texts;
  const status = (text: string, to: string) => text.replace(/^Status: .*$/m, () => `Status: ${to}`);
  const pauses = (by: string, from: string, to: string) => /^Status: running$/m.test(from) && status(from, `paused by ${by}`) === to;
  // On its own run the agent may only end or pause a job: what it read there never widens one or starts it again.
  const own = o.kind === 'terminal' ? !o.proven && !o.joined : here && !!o.wake;
  // Anyone in its chat may pause it, and start again one that they or the agent paused.
  const me = here && !o.wake && o.sender ? `${o.sender.source}:${o.sender.verified}` : null;
  const free = own ? before !== after && (status(before, 'stopped') === after || pauses('agent', before, after))
    : me !== null && (pauses(me, before, after) || pauses(me, after, before) || pauses('agent', after, before));
  return free ? [] : chats.map(chat => ({ what: `job ${skill}`, chat, rights: ['job:manage'] }));
}

/** The jobs a write into a skill folder, or `skills archive|restore|rollback`, changes. */
function writtenJob(payload: Json, origin: () => RoutineOrigin): Change[] {
  const target = skillTarget(payload, hermitDir());
  if (!target) return [];
  const { before, after } = editedText(path.join(path.dirname(hermitDir()), '.claude/skills', target.skill, 'SKILL.md'), target.relative === 'SKILL.md' ? payload.tool_input : {});
  return jobChanges(target.skill, [before, after], origin);
}
function movedJobs(command: string, origin: () => RoutineOrigin): Change[] {
  return rightsScripts(command).filter(({ name }) => name === 'skills').flatMap(({ args }) => {
    const at = args.findIndex(arg => /^(?:archive|restore|rollback)$/.test(arg));
    const skill = args[at + 1];
    if (at < 0 || !skill) return [];
    const saved = args[at] === 'rollback' ? new LearnedSkills(hermitDir()).rollbackTarget(skill) : undefined;
    const folders = [path.join(path.dirname(hermitDir()), '.claude/skills', skill), path.join(hermitDir(), 'state/skill-archive', skill),
      ...(saved ? [saved] : [])];
    return jobChanges(skill, folders.map(folder => editedText(path.join(folder, 'SKILL.md'), {}).before), origin);
  });
}

/**
 * What this Bash command changes among the agent's protected settings, or null when it changes none.
 *
 * Matches both invocation forms, the script path
 * (`bun .../scripts/settings-edit.ts <file> set permission_mode auto`) and the
 * resolver (`.hermit/bin/hermitd-run settings-edit <file> set ...`),
 * plus direct shell writes onto config.json and `proposal.ts routine` upserts.
 *
 * EVERY settings-edit invocation in the command is judged, not just the first:
 * one Bash call can chain several (`... set model haiku && ... set
 * permission_mode bypassPermissions`), and a leading safe write must not
 * launder a protected one behind it.
 */
export function protectedMutation(command: string, cwd: string, origin: () => RoutineOrigin, settingsText = settingsScriptText(command)): Change[] | null {
  const turn = () => { const value = origin(); return value.kind === 'channel' ? value.key : null; };
  // A member alone in the turn manages the routines of the chat they are in; anything wider takes `routine:manage-any`.
  // `lone` says no earlier write in the command can shift the index judged against the file.
  const routineChange: RoutineChange = (dotted, verb, value, lone) => {
    const o = origin();
    const any = { what: dotted, rights: ['routine:manage-any'] };
    if (o.kind === 'unknown') return any;
    if (o.kind !== 'channel') return besideChat(o) ? any : null;
    const problem = creatorProblem(o, 'routines', dotted, value);
    if (problem) call.refusal ??= problem;
    if (holds(o, 'routine:manage-any')) return null;
    if (memberRoutineWriteAsks(dotted, verb, value, o.key)) return any;
    if (!lone) return { ...any, instead: ONE_CALL };
    // A bound fire has no sender: it keeps the reach of its own chat.
    return !o.proven || (!!o.sender && !originMay(o, 'routine:manage')) ? { what: dotted, rights: ['routine:manage|routine:manage-any'] } : null;
  };
  const targets = shellWriteTargets(command);
  const changes: Change[] = [...channelAccessChanges(command, settingsText), ...movedJobs(command, origin), ...channelFileChanges(targets, cwd), ...writtenFiles(command, targets, cwd).map(fileChange),
    ...nativeSettingsChanges(targets, cwd, command)];
  // A change that reaches only the chat it was asked in takes that chat's own right.
  const ownRight = (chat: string | undefined, right: string): string => {
    const own = OWN_CHAT_RIGHTS.get(right);
    return own && chat && ownsChat(chat, turn()) ? `${own}|${right}` : right;
  };
  const finish = () => changes.length ? changes.map(change => ({ ...change, rights: change.rights.map(right => ownRight(change.chat, right)) })) : null;
  // A routine or watch that may run host commands is changed only by someone who may.
  const addStanding = (...work: Parameters<typeof standingWorkRights>) => {
    const rights = standingWorkRights(...work);
    if (rights.length) changes.push({ what: work[2], rights });
  };
  if (targets.length) {
    const scripts = configScripts();
    for (const target of targets) changes.push(...scriptChanges(target, cwd, scripts));
  }

  // The script path and the config path may each be quoted (a plugin root or
  // project under a directory with a space), so both accept a quoted token
  // before the bare-word form. The value alternation does the same: a routines
  // write carries a JSON array, which has spaces in it, and a bare `\S+` would
  // capture only up to the first one, so the chat-binding rule would parse a
  // fragment, fail, and refuse every routine add. A single-quoted value may
  // splice apostrophes as `'\''`, so the value keeps the text after one.
  for (const m of command.matchAll(PROPOSAL_ROUTINE)) {
    if (!settingsText.startsWith('proposal', m.index)) continue;
    const change = proposalRoutineChange(command.slice(m.index + m[0].length), turn, routineChange);
    if (change) changes.push(change);
    addStanding('routine', 'append', 'routines', HEREDOC_BODY.exec(command.slice(m.index + m[0].length))?.[3] ?? '', true);
  }

  // Script saves (lib/script-pins.ts). The text rides the call, so the classifier reviews it;
  // this is about who may change what runs unattended. A gate follows its routine's
  // owner, a send script and a doctor check are the operator's, a review commit and an undo are silent, and
  // approving or pinning text nothing reviewed takes the right to change scripts.
  for (const m of settingsText.matchAll(SCRIPT_SAVE)) {
    const sub = m[1];
    const target = stripQuotes(m[2] ?? '');
    const needs = (right: string): string | null => holds(origin(), right) ? null : right;
    const gateRight = (index: number): string | null => index < 0 ? 'routine:manage-any'
      : routineChange(`routines.${index}.precheck`, 'set', '', true)?.rights[0] ?? (routineScopeAsks(`routines.${index}`, turn) ? 'routine:manage-any' : null);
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
    const commandRight = (name: string): string | null => {
      const o = origin();
      if (o.kind === 'unknown') return 'code:commands';
      if (o.kind === 'terminal') return besideChat(o) ? 'code:commands' : null;
      if (holds(o, 'code:commands')) {
        // A new command opened to another chat is a change of who may use it.
        const target = stripQuotes(saveArgs?.[1] ?? '');
        const config = readConfigOrNull(dir) ?? {};
        const entry = chatCommandEntry(config, name);
        const key = pins.pinKey(dir, typeof entry?.script === 'string' ? entry.script : `.hermit/commands/${name}`);
        return (key && sharesOperators(config, key) ? needs('code:scripts') : null)
          ?? (target && !ownsChat(target, o.key) ? needs('grants:manage') : null);
      }
      // The lab's own rule closes this for the sender. Its absence leaves a chat's own command to that chat.
      if (labCloses(o, 'code:commands')) return 'code:commands';
      if (!o.proven || !saveArgs || !/^[a-z0-9_-]+$/.test(name)) return 'code:commands';
      const chat = stripQuotes(saveArgs[1] ?? '');
      if (chat && (!isKey(chat) || !ownsChat(chat, o.key))) return 'code:commands';
      const config = readConfigOrNull(dir);
      if (!config || (config.chat_commands !== undefined && !isPlainObject(config.chat_commands))) return 'code:commands';
      const entry = chatCommandEntry(config, name);
      if (entry === undefined ? !chat : typeof entry?.script !== 'string') return 'code:commands';
      const defaultPath = `.hermit/commands/${name}`;
      const key = pins.pinKey(dir, entry?.script ?? defaultPath);
      // A new name does not establish ownership of a redirected target.
      if (!key || (!entry && key !== defaultPath)) return 'code:commands';
      const kind = pins.configuredScripts(config, dir).get(key);
      return (kind !== undefined && kind !== 'command') || sharesOperators(config, key) || commandOwnersAsk(config, dir, key, o.key, o.sender) ? 'code:commands' : null;
    };
    let right: string | null = 'code:scripts';
    if (sub === 'review-commit') right = null;
    else if (sub === 'approve' && isWatchKey(target)) right = 'watch:manage-any';
    else if (sub === 'gate') {
      const routines = currentRoutines();
      const index = routines.findIndex(r => r?.id === target);
      right = gateRight(index);
      if (index >= 0) addStanding('routine', 'set', `routines.${index}.precheck`, '', true);
      if (!right) {
        const key = pins.pinKey(dir, String(routines[index]?.precheck));
        const config = readConfigOrNull(dir) ?? {};
        if (key && (sharesCommand(config, key) || sharesOperators(config, key))) right = needs('code:scripts');
      }
    }
    else if (sub === 'send' || sub === 'check') right = needs(sub === 'send' ? 'code:send-script' : 'code:scripts');
    else if (sub === 'command') right = commandRight(target);
    else if (sub === 'restore') {
      // Putting back the approved text undoes an unreviewed change, open to anyone. Rolling the
      // approved text back to the one before it is a save, so it follows the save's owner.
      const key = pins.pinKey(dir, target);
      if (key && pins.pinState(dir, key).state !== 'pinned') right = null;
      else if (key) {
        const config = readConfigOrNull(dir) ?? {};
        const kind = pins.configuredScripts(config, dir).get(key);
        const o = origin();
        if (sharesOperators(config, key)) right = needs('code:scripts');
        else if (kind === 'command' || sharesCommand(config, key)) {
          right = o.kind === 'unknown' || labCloses(o, 'code:commands') || (o.kind === 'channel' && !holds(o, 'code:commands')
            && (!o.proven || kind !== 'command' || commandOwnersAsk(config, dir, key, o.key, o.sender))) ? 'code:commands' : null;
        } else if (kind === 'send') right = needs('code:send-script');
        else if (kind === 'gate') right = gateRight(currentRoutines().findIndex(r => r?.precheck != null && pins.pinKey(dir, String(r.precheck)) === key));
        else if (kind === 'mod' || kind === 'check') right = needs(kind === 'mod' ? 'code:mods' : 'code:scripts');
      }
    }
    const what = `script-save ${sub}${target ? ` ${target}` : ''}`;
    if (right) changes.push({ what, rights: [right] });
    else if (sub === 'command' || sub === 'gate' || sub === 'restore') {
      const wide = sub === 'gate' ? 'routine:manage-any' : 'code:commands';
      if (!holds(origin(), wide)) {
        const prefix = command.slice(0, m.index).trim();
        const standalone = sub === 'restore' ? !rest.trim() : saveArgs && (sub === 'command' || !saveArgs[1]);
        if (prefix !== '.hermit/bin/hermitd-run' || !standalone || /[$`\\*?\[\]{}]/.test(target)) changes.push({ what, rights: [wide], instead: ONE_CALL });
      }
    }
  }

  // Calls are found in the blanked text, so a heredoc mention cannot swallow the call after it;
  // the arguments are read from the raw command at the same offset.
  const settingsEdit = String.raw`(?:settings-edit(?:\.ts)?)["']?\s+('[^']*'|"[^"]*"|\S+)\s+([a-z-]+)(?:[ \t]+(${WHOLE_QUOTED}|[^\s;&|<>]+))?(?:[ \t]+('(?:[^']|'\\'')*'|"[^"]*"|[^\s;&|<>]+))?`;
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
    const word = m[3] ?? '';
    const t = stripQuotes(word);
    // `unset` and `toggle` take a path and nothing else, so the token after
    // theirs belongs to the shell (a `&&`, a redirect), not to the setting.
    const token = TAKES_VALUE.has(verb) ? (m[4] ?? '') : '';
    const rest = command.slice(m.index + m[0].length);
    const written = TAKES_VALUE.has(verb) ? writtenValue(token, rest) : '';
    // A preceding shell command can change cwd or the comparison baseline, and one in the background is still
    // running when the next call is checked, so such a call is not simulated against the file as it is now.
    const file = stripQuotes(m[1]);
    const alone = !/[;&|\n]/.test(command.slice(0, m.index)) && !OPAQUE_FILE.test(file);
    const simulable = alone && !call.background;
    if (verb === 'access-setup') {
      // The preview only answers; `readRefusal` checks who may see it.
      if (t !== 'preview') changes.push(...setupEdit(rest, simulable ? path.resolve(cwd, file) : null));
      continue;
    }
    if (!WHOLE_QUOTED_ONLY.test(word) && REWRITTEN.test(word)) {
      changes.push(unreadable('a setting'));
      continue;
    }
    if (verb === 'channel-register' || verb === 'migrate') {
      // A migration changes what it would change on this config.
      const args = verb === 'migrate' ? migrateArgs(m, command) : written === null ? null : [t, written];
      const what = verb === 'migrate' ? `migrate ${t}` : `channels.${t || '<unknown>'}`;
      changes.push(...(simulable && args ? simulatedEdit(file, cwd, verb, args, what) : null) ?? [unreadable(what)]);
      continue;
    }
    const dotted = resolveTarget(verb, t);
    const value = written ?? stripQuotes(token);
    if (ROUTINE_PATH.test(dotted)) {
      const at = verb === 'append' && dotted === 'routines' ? `routines.${currentRoutines().length}` : dotted;
      const change = routineChange(at, verb, value, alone && writes === 1)
        ?? ((ROUTINES_CONTAINER.test(dotted) && value !== '' && routinesWriteAsks(value, turn))
          || (verb === 'set' && ROUTINE_CHAT_LEAF.test(dotted) && chatLeafChanged(dotted, value, turn))
          || routineScopeAsks(at, turn) ? { what: dotted, rights: ['routine:manage-any'] } : null);
      if (change) changes.push(change);
      addStanding('routine', verb, dotted, value, alone && writes === 1);
      continue;
    }
    const right = rightForPath(dotted);
    if (!right && !rightsUnder(dotted).length) continue;
    if (written === null) {
      changes.push(unreadable(dotted));
      continue;
    }
    if (/^monitors(?:\.|$)/.test(dotted)) {
      const problem = creatorProblem(origin(), 'monitors', dotted, value);
      if (problem) call.refusal ??= problem;
      const change = watchChange(command, verb, dotted, token, origin(), callAlone(command, m.index, m.index + m[0].length));
      if (change) changes.push(change);
      addStanding('watch', verb, dotted, value, alone && writes === 1);
    } else if (/^browser(?:\.chrome_save_passwords)?$/.test(dotted)) {
      changes.push({ what: dotted, rights: ['settings:change'] },
        ...(simulable ? simulatedEdit(file, cwd, verb, TAKES_VALUE.has(verb) ? [t, written] : [t], dotted) : null) ?? [unreadable(dotted)]);
    } else if (right && !NAMES_HOLDERS.test(dotted)) changes.push({ what: dotted, rights: [right] });
    else changes.push(...(simulable ? simulatedEdit(file, cwd, verb, TAKES_VALUE.has(verb) ? [t, written] : [t], dotted) : null) ?? [unreadable(dotted)]);
  }
  return finish();
}

/** Core commands that change how the agent works without going through settings-edit, and the right each takes. */
const COMMAND_RIGHTS: [RegExp, Change][] = [
  [/\supgrade-attempt(?:\.ts)?\s+restore\b/, { what: 'files kept from before the upgrade', rights: ['settings:change'] }],
  [/\smessages(?:\.ts)?\s+(?:set|reset)\b/, { what: 'fixed notice texts', rights: ['settings:change'] }],
  [/\strust-workspace(?:\.ts)?\s+apply\b/, { what: 'trust of a repository', rights: ['settings:change'] }],
  [/\sbrowser-agent(?:\.ts)?\s+save-login\b/, { what: 'saved browser logins', rights: ['security:credentials'], onHost: "hermitd run browser-agent save-login <name> --url '<login-url>' --username '<user>'" }],
  [/\sbrowser-agent(?:\.ts)?\s+delete-login\b/, { what: 'saved browser logins', rights: ['security:credentials'], onHost: 'hermitd run browser-agent delete-login <name>' }],
  [/\shatch-config(?:\.ts)?(?=\s|$)/, { what: 'config.json', rights: [], host: true, instead: 'Only setup writes the settings this way, and setup is typed on the host. Nothing was changed. Change one setting with the settings skill instead.' }],
];
/** Every word of a run: after `hermitd run`, the first one can name the agent or be the script itself. */
const CORE_RUN = new RegExp(String.raw`(?:\bhermitd\s+run|${RUNNER})(\s+[^;&|\n]*)`, 'g');
/** The container's `agent-browser` runs core's browser script, so its login commands count too. */
const BROWSER_RUN = /\bagent-browser(\s+[^;&|\n]*)/g;

/** What a run of one of those commands changes. */
function commandChanges(command: string): Change[] {
  if (!/\b(?:upgrade-attempt|messages|trust-workspace|hatch-config|(?:save|delete)-login)\b/.test(command.replace(/['"\\]/g, ''))) return [];
  const text = literalShellText(command).replace(/['"\\]/g, '');
  const runs = [...text.matchAll(CORE_RUN)].map(([, words]) => words.replace(/\s\S*\//g, ' '));
  for (const [, words] of text.matchAll(BROWSER_RUN)) runs.push(` browser-agent${words}`);
  return COMMAND_RIGHTS.filter(([pattern]) => runs.some(words => pattern.test(words))).map(([, change]) => change);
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
  const changes: Change[] = [];

  if (tool === 'Bash') {
    // A backslash-newline continues the command. Two spaces keep every offset.
    const command = typeof input.command === 'string' ? input.command.replace(/\\\n/g, '  ') : '';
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
    // session: only the turn of someone with that right installs, pins or removes one. The headless review's commit is the review itself, so it stays silent.
    if (/\bmod-(?:install|remove)\b/.test(command)) {
      const runs = [...literalShellText(command).replace(/['"\\]/g, '').matchAll(MOD_RUN)];
      if (runs.some(run => run[2] !== 'review-commit')) {
        const value = origin();
        const manager = value.kind !== 'unknown' && value.proven && !(value.kind === 'channel' && value.wake) && originMay(value, 'code:mods');
        if (!manager) {
          const closed = labCloses(value, 'code:mods');
          deny(othersWrote(value) ? NOT_ALONE : closed ? closedTo('code:mods', closed.who)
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
    const blanked = /\b(?:task|mcp-login|browser)(?:\.ts)?\b/.test(command.replace(/['"\\]/g, '')) ? literalShellText(command) : '';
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
      deny('The --chat/--user claim could not be read; rerun it as one plain command with literal values.');
      return;
    }
    const plainLink = blanked.replace(/['"\\]/g, '');
    const here = BROWSER_LINK.test(plainLink) && plainLink.includes('--here');
    if (here) {
      const o = origin();
      if (!(o.kind === 'terminal' && o.proven) && !(o.kind === 'channel' && o.proven && !o.wake && o.sender?.verified
        && claims.length === 1 && claims[0].key === o.key && claims[0].user === o.sender.verified && /--here\s+--chat\s+/.test(blanked))) {
        deny('Only the verified recipient can ask here.');
      }
    }
    const senders = claims.length ? turnChannelSenders(payload) : [];
    if (!senders || claims.some(claim =>
      !senders.some(sender => sender.key === claim.key && sender.user === claim.user))) {
      deny('The named sender did not write in this turn or could not be verified; they must reply themselves.');
      return;
    }
    // task.ts takes the claim as it stands, so an answer that needs a right needs an id the channel vouches for.
    if (claims.some(claim => senders.filter(({ key, user }) => key === claim.key && user === claim.user).every(({ sender }) => sender.verified === null
      && [...ACTIONS.keys()].some(action => {
        const { config, policy } = access();
        return may(config, policy, { ...sender, verified: sender.user }, action).allowed && !may(config, policy, sender, action).allowed;
      })))) {
      deny('The channel gave a display name but no user id for this sender, so their right to answer cannot be shown. The owner can answer on the host with /hermitd:task-decide.');
      return;
    }
    // The script checks the right of the person it names, so here they only have to have written in this turn.
    if (!claims.length && rightsScripts(command).some(({ name }) => name === 'mcp-login')) {
      deny('A sign-in starts for the person who asks for it in chat: run mcp-login <server> --chat <key> --user <their id>. At the terminal they use /mcp.');
      return;
    }
    // `task dismiss` can only cancel a proposal (task.ts enforces that), so it needs no parsing:
    // the match is deliberately coarse. Like the rest of this hook it guards the agent's normal
    // path, not the records; a disguised spelling is not caught. The origin proves who typed the
    // turn, not what they asked for: the classifier and native rules still judge the command.
    const plainTask = taskText.replace(/['"\\]/g, '');
    const local = /--local\b/.test(plainTask);
    const answers = local && /\btask(?:\.ts)?\s+(?:answer\b|[$`])/.test(plainTask);
    const closes = local && /\btask(?:\.ts)?\s+close\b/.test(plainTask);
    const dismisses = /\btask(?:\.ts)?\s+dismiss\b/.test(plainTask);
    if (answers || closes || dismisses) {
      const value = origin();
      // Only a turn a sender opened has someone to point at.
      if (value.kind === 'channel' && !value.wake) {
        // A deny reason reaches the model, which retries on the sender-attributed path.
        deny(`On a chat turn the sender decides, not the operator: ${[
          ...(answers ? ['answer with `task answer [<id>] --chat <key> --user <sender-id> --reply <token>`'] : []),
          ...(closes ? ['close with `task close <id> --chat <key> --user <sender-id> --by confirmed [--result-rev <current>] --reason \'<quote>\'`'] : []),
          ...(dismisses ? ['decline a pending proposal with `task answer <id> --chat <key> --user <sender-id> --reply no`, or cancel an accepted one with `task cancel <id> --actor <source>:<user-id> --chat <key> --user <sender-id> --reason-stdin`'] : []),
        ].join('; ')}. If the command only mentions these, reword that text.`);
        return;
      }
      if (value.kind !== 'terminal' || !value.proven) {
        deny('Nobody answers, closes or dismisses a decision for the person it was put to, and no person started this turn. Leave the task as it is and open no other question about it. They answer in their chat in their own name, or type /hermitd:task-decide <id> yes|no|<n>|close|cancel in a terminal or the Claude app. If the command only mentions this, reword that text.');
        return;
      }
    }
    const read = readRefusal(command, origin);
    if (read) {
      deny(read);
      return;
    }
    const action = actionRefusal(command, settingsText, origin, () => {
      const tPath = transcriptPath(payload);
      return !tPath || currentTurn(tPath).prompt.joined === true;
    });
    if (action) {
      deny(action);
      return;
    }
    const host = hostRefusal(command, payload, origin);
    if (host) {
      deny(refusalText(payload, host, origin()));
      return;
    }
    changes.push(...commandChanges(command), ...protectedMutation(command, cwd, origin, settingsText) ?? []);
  } else {
    const fp = typeof input.file_path === 'string' ? input.file_path : '';
    const server = editsServerFile(fp, cwd) ? serverFileRefusal(payload, origin) : null;
    if (server) {
      deny(refusalText(payload, server, origin()));
      return;
    }
    const match = targetsConfigFile(fp);
    const native = nativeSettingsChanges([fp], cwd);
    if ((match === 'claude-settings.json' || native.length) && editAcceptsBypass(path.resolve(cwd, fp), input)) {
      deny(BYPASS_ACCEPT_DENIAL);
      return;
    }
    changes.push(...channelFileChanges([fp], cwd, false), ...match ? [fileChange(match)] : [...scriptChanges(fp, cwd, configScripts()), ...roleFileChanges(fp, origin), ...writtenJob(payload, origin)], ...native);
  }

  // Almost no call changes anything here, so the transcript is read only for one that does.
  if (changes.length) settle(payload, changes, origin());
  if (call.refusal) deny(call.refusal);
}

/**
 * The gate's verdict for one PreToolUse payload, or null to stay silent. `dir`
 * and `pluginRoot` replace the resolved `.hermit/` and plugin root.
 */
export function decideSettingsGate(payload: Json, opts: { dir?: string; pluginRoot?: string } = {}): GateDecision | null {
  call = { pluginRoot: opts.pluginRoot, decision: null, background: payload?.tool_input?.run_in_background === true };
  startCall(opts.dir);
  try {
    main(payload);
    return call.decision;
  } finally {
    call = { decision: null };
    startCall();
  }
}

function print(d: GateDecision | null, event = 'PreToolUse'): void {
  if (!d) return;
  fs.writeSync(1, JSON.stringify({
    hookSpecificOutput: { hookEventName: event, permissionDecision: d.decision, permissionDecisionReason: d.reason },
  }) + '\n');
}

if (import.meta.main) runHook((payload) => print(decideSettingsGate(payload), isInjected(payload) ? payload.hook_event_name : undefined), () => {
  print({ decision: 'deny', reason: 'This call is too large for the settings check to read, so it did not run. Split it into smaller calls, or have the owner run it on the host.' });
}, 'The settings check could not read this call, so it did not run. If ordinary commands keep failing this way, the owner checks the installation on the host.');
