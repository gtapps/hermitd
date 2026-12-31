// Who may do what in chat, and where the agent's own messages go. Pure: every caller passes the
// config and the facts it verified, and gets one verdict per action. The lab decides through
// `groups`, `grants`, `chat_grants`, `routes` and `send`; an action nobody named keeps the default below.
//
// A config the upgrade has not converted yet lacks the mark `isConverted` reads. Until it does, members keep
// their defaults, everything else is the host's, and nothing the config says about access is used.

import { isBashRule } from './bash-rules';
import { isPlainObject } from './config-read';
import { isDict, isChannelTool, iterChannelConfigs } from './channel-config';
import { baseChat, conversationKey, coversChat, isKey, parseKey } from './conversation-key';
import { cmpSemver } from './semver';

type Json = any;

// --- The actions ---------------------------------------------------------------------------

type Default = 'members' | 'operators' | 'nobody';

const area = (name: string, actions: string, def: Default) => actions.split(' ').map(action => [`${name}:${action}`, def] as const);

/** Host commands checked by who asked, each named by its Claude Code permission rule. A lab adds its own in `grants`. */
export const HOST_COMMANDS: [string, Default][] = [
  // Adding a plugin or an MCP server runs somebody else's code on the host, for every chat.
  ...['docker *', 'kubectl *', 'ssh *', 'git push origin main*', '*--no-verify*', 'claude mcp add*', 'claude plugin install*'].map((rule): [string, Default] => [`Bash(${rule})`, 'operators']),
  // An undo cannot reliably bring back what these lose.
  ...['git push --force*', 'git reset --hard*', 'npm publish*'].map((rule): [string, Default] => [`Bash(${rule})`, 'nobody']),
];

/**
 * Every core right, named `area:action`, and who holds it when the lab says nothing. `-any` is for any chat; without it a
 * right covers the chat someone writes in. An `area:*` grant covers what is added to its area later.
 */
export const ACTIONS: ReadonlyMap<string, Default> = new Map([
  ...area('browser', 'control save-logins', 'nobody'),
  ...area('agent', 'restart', 'members'),
  ...area('agent', 'pause stop resume snooze cancel doctor release-browser', 'operators'),
  ...area('session', 'clear compact model effort advisor context mcp reload-plugins', 'operators'),
  ...area('chat', 'help mute unmute status scheduled memory instructions listen', 'members'),
  ...area('chat', 'instructions-any listen-any', 'operators'),
  ...area('work', 'ask steer own-task chat-task permission-prompt', 'members'),
  ...area('answer', 'proposals', 'members'),
  ...area('answer', 'questions proposals-any', 'operators'),
  ...area('routine', 'manage', 'members'),
  ...area('routine', 'manage-any', 'operators'),
  ...area('job', 'manage', 'operators'),
  ...area('watch', 'manage', 'members'),
  ...area('watch', 'manage-any', 'operators'),
  ...area('access', 'admit allowed-users unpair add-chat share-history', 'operators'),
  ...area('grants', 'manage', 'operators'),
  ...area('settings', 'change instructions routes learned-skills', 'operators'),
  ...area('code', 'scripts send-script commands mods', 'operators'),
  ...area('login', 'agent tools', 'operators'),
  ...area('detail', 'costs technical status scheduled', 'operators'),
  ...area('search', 'everything', 'nobody'),
  ...area('security', 'permission-mode permission-rules credentials isolation', 'nobody'),
  ...HOST_COMMANDS,
]);

/** Actions closed to everyone in chat until the lab names someone. Whoever gives one must hold it too. `search:everything` only opens a chat's search, so it is the lab's choice alone. */
export const CLOSED_ACTIONS: readonly string[] = [...ACTIONS].filter(([name, def]) => def === 'nobody' && name !== 'search:everything' && name !== 'browser:control').map(([name]) => name);

/** Does its area's `area:*` cover this right? One that starts with nobody is only ever given by its own name. */
const inArea = (right: string): boolean => ACTIONS.has(right) && ACTIONS.get(right) !== 'nobody' && !isBashRule(right);

/** The rights an `area:*` grant covers. */
export const areaRights = (name: string): string[] => name.endsWith(':*')
  ? [...ACTIONS.keys()].filter(right => inArea(right) && right.startsWith(name.slice(0, -1))) : [];

/** A connected tool as Claude Code names it, `mcp__<server>__<tool>`, or a whole server, `mcp__<server>__*`. */
export const isToolName = (name: string): boolean => /^mcp__[A-Za-z0-9_-]+?__(?:\*|[A-Za-z0-9_-]+)$/i.test(name);

/** Signing a server in keeps its own right, `login:tools`, so a grant for the whole server leaves these two alone. */
const SIGN_IN_TOOL = /__(?:authenticate|complete_authentication)$/i;

/** The entry of `rules` that covers a tool: the longest match, so a tool's own entry beats its server's. Capitals make no difference. */
function toolRule(rules: Record<string, string[]>, tool: string): string | undefined {
  const called = tool.toLowerCase();
  const reach = (name: string) => name.replace(/\*$/, '').length;
  return Object.keys(rules).filter(name => isToolName(name) && (name.toLowerCase() === called
    || (name.endsWith('__*') && called.startsWith(name.slice(0, -1).toLowerCase()) && !SIGN_IN_TOOL.test(called))))
    .sort((a, b) => reach(b) - reach(a))[0];
}

/** The entry of `rules` that decides `action`: its own, else its area's or its server's. */
export function ruleName(rules: Record<string, string[]>, action: string): string | undefined {
  if (Object.hasOwn(rules, action)) return action;
  if (isToolName(action)) return toolRule(rules, action);
  const whole = `${action.slice(0, action.indexOf(':'))}:*`;
  return inArea(action) && Object.hasOwn(rules, whole) ? whole : undefined;
}

/** Commands that act on the thread's own worker or helper when sent there, which any member may do. */
const LOCAL_COMMANDS = new Set(['session:clear', 'session:model', 'session:effort']);

/** The right each built-in chat command needs. `checkup` is `doctor`. */
const BUILT_IN_COMMANDS: ReadonlyMap<string, string> = new Map([
  ...'restart pause stop resume snooze cancel doctor'.split(' ').map(name => [name, `agent:${name}`] as const),
  ...'clear compact model effort advisor context mcp reload-plugins'.split(' ').map(name => [name, `session:${name}`] as const),
  ...'help mute unmute status scheduled'.split(' ').map(name => [name, `chat:${name}`] as const),
  ['checkup', 'agent:doctor'], ['release', 'agent:release-browser'], ['permission-mode', 'security:permission-mode'],
]);

/** The right a chat command needs: the built-in's, else `command:<name>`. */
export const commandAction = (name: string): string => BUILT_IN_COMMANDS.get(name) ?? `command:${name}`;

/** The right someone asks about by its name or as `!command`. */
export const commandRight = (text: string): string => text.startsWith('!') ? commandAction(text.slice(1).toLowerCase()) : text;

// --- Names and shapes ------------------------------------------------------------------------

const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const RESERVED_NAMES = new Set(['members', 'operators', 'host']);
const COMMAND_NAME = /^[a-z0-9_-]{1,64}$/;

export const isGroupName = (name: string): boolean => NAME.test(name) && !RESERVED_NAMES.has(name);

/** `<channel>:<user id>`: the first colon ends the channel, the rest is the id as the channel gives it. */
export const isPerson = (value: unknown): value is string => typeof value === 'string' && /^[\w-]+:[^\s<>]+$/.test(value);

/**
 * A conversation on any channel, written the way that channel writes its ids (Matrix's `!room:example.org`).
 * Wider than `isKey`: these are compared and delivered to, never put into model-facing text as they are.
 */
export const isChat = (value: unknown): value is string => typeof value === 'string' && /^[\w-]+:[^\s<>"'`]+$/.test(value);

/** A project-relative path the shell reads as one literal word. */
const SCRIPT_PATH = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\s\\"'`$;&|<>*?]+$/;
export const isActionName = (name: string): boolean => ACTIONS.has(name)
  || (name.startsWith('command:') && COMMAND_NAME.test(name.slice(8)) && !BUILT_IN_COMMANDS.has(name.slice(8)))
  || (name.startsWith('skill:') && NAME.test(name.slice(6)))
  || isBashRule(name) || isToolName(name);

/** A routine or watch the rule of a host command or a connected tool names, so its own runs may use it. */
export const isNamedWork = (item: string): boolean => /^(?:routine|watch):[^\s<>]+$/.test(item);

/** Kinds of message the agent sends on its own, and the route each uses when the lab says nothing. */
export const SEND_KINDS: ReadonlyMap<string, string[]> = new Map([
  ['briefing', ['home']], ['technical', ['host']], ['spend', ['host']], ['operator_question', ['host']], ['maintenance', ['host']], ['agent_login', ['host']],
]);

// --- The conversion mark -----------------------------------------------------------------------

/** Kept in `chat_commands`, which was already protected when the settings below were not. `$` cannot start a command name. */
export const ACCESS_MARK = '$access';

export function accessMark(config: Json): unknown {
  const commands = config?.chat_commands;
  return isPlainObject(commands) && Object.hasOwn(commands, ACCESS_MARK) ? commands[ACCESS_MARK] : undefined;
}

/** Whether the access settings were written by setup or by the upgrade, so they decide. */
export const isConverted = (config: Json): boolean => accessMark(config) === 1;

/** Channel settings only versions before the lab's own access keys wrote. The upgrade moves them. */
export const OLD_CHANNEL_KEYS = ['default_chat_id', 'maintainer_channel_id', 'proposal_deciders', 'members_only'];
/** Every setting that went away together with the old access settings. Setup wrote at least one on each agent, so one that is left means the upgrade has not finished. */
const OLD_KEYS = ['operator_profile', 'escalation', 'approvals', 'approval_chats', 'enroll_chats', 'unattended_prompts'];
const hasOldAccess = (config: Json): boolean => OLD_KEYS.some(key => config[key] !== undefined) || Array.isArray(config.chat_commands)
  || channelsOf(config).some(([, entry]) => OLD_CHANNEL_KEYS.some(key => entry[key] !== undefined))
  || (isPlainObject(config.chat_commands) && Object.values(config.chat_commands).some(entry => isPlainObject(entry) && entry.allow !== undefined));

/**
 * Whether the upgrade to `version` still has to move this config's access settings. It moves or lists what it finds, and
 * a mark set by hand would make it skip that, so nothing may tell such an agent to set one.
 */
export function upgradeWaiting(config: Json, version: string): boolean {
  if (isConverted(config)) return false;
  const applied = config._hermit_versions?.hermitd;
  return hasOldAccess(config) || (typeof applied === 'string' && cmpSemver(applied, version) < 0);
}

/** The access settings someone wrote that have no effect because the mark is missing, by name. */
export function inactiveAccess(config: Json): string[] {
  if (isConverted(config)) return [];
  const says = (key: string) => key === 'dashboard_detail' ? config[key] === 'full' : isPlainObject(config[key]) && Object.keys(config[key]).length > 0;
  return [...ACCESS_KEYS.filter(says),
    ...channelsOf(config).filter(([, entry]) => Array.isArray(entry.operators) && entry.operators.length).map(([name]) => `channels.${name}.operators`)];
}

const strings = (value: unknown, check: (item: string) => boolean = () => true): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && check(item));

// --- The policy -------------------------------------------------------------------------------

type Rules = Record<string, string[]>;
export type Route = { to: string };

export type AccessPolicy = {
  /** `configured`: the lab's keys decide. `not_converted`: only member defaults and the host. */
  state: 'configured' | 'not_converted';
  operators: Record<string, string[]>;
  groups: Record<string, string[]>;
  grants: Rules;
  chat_grants: Record<string, Rules>;
  routes: Record<string, Route>;
  send: Record<string, string[]>;
  dashboard_detail: 'summary' | 'full';
  skill_actions: Record<string, string>;
};

export const ACCESS_KEYS: readonly string[] = ['groups', 'grants', 'chat_grants', 'routes', 'send', 'dashboard_detail', 'skill_actions'];

const channelsOf = (config: Json): [string, Json][] =>
  isDict(config) ? [...iterChannelConfigs(config)].filter(([name]) => name !== 'primary') : [];

function namedOperators(config: Json): Record<string, string[]> {
  return Object.fromEntries(channelsOf(config).map(([name, entry]) => [name, strings(entry.operators) ? entry.operators : []]));
}

/** What decides access and delivery for this config. */
export function accessPolicy(config: Json): AccessPolicy {
  if (!isConverted(config)) {
    return { state: 'not_converted', operators: {}, groups: {}, grants: {}, chat_grants: {}, routes: {}, send: {},
      dashboard_detail: 'summary', skill_actions: {} };
  }
  const map = (key: string): Record<string, Json> => isPlainObject(config[key]) ? config[key] : {};

  const groups: Record<string, string[]> = {};
  for (const [name, people] of Object.entries(map('groups'))) if (isGroupName(name) && strings(people, isPerson)) groups[name] = people;
  const readable = (list: unknown): list is string[] => strings(list, item =>
    item === 'members' || item === 'operators' || (item.includes(':') ? isPerson(item) : Object.hasOwn(groups, item)));
  // A list that cannot be read names nobody.
  const rules = (raw: Json): Rules => Object.fromEntries(Object.entries(isPlainObject(raw) ? raw : {}).map(([action, list]) => [action, readable(list) ? list : []]));
  const chat_grants: Record<string, Rules> = {};
  for (const [chat, raw] of Object.entries(map('chat_grants'))) if (isChat(chat)) {
    const local = rules(raw);
    for (const key of Object.keys(local)) if (key.startsWith('browser:')) delete local[key];
    chat_grants[chat] = local;
  }

  const routes: Record<string, Route> = {};
  for (const [name, route] of Object.entries(map('routes'))) {
    if (isGroupName(name) && isPlainObject(route) && isChat(route.to)) routes[name] = route as Route;
  }
  const send: Record<string, string[]> = {};
  for (const [kind, names] of Object.entries(map('send'))) {
    // One bad name voids the whole list: the message stays on the host instead of reaching part of it.
    send[kind] = strings(names, name => name === 'host' || name === 'home' || Object.hasOwn(routes, name)) ? names : [];
  }
  const skill_actions = Object.fromEntries(Object.entries(map('skill_actions')).filter(([, action]) => typeof action === 'string')) as Record<string, string>;
  return { state: 'configured', operators: namedOperators(config), groups, grants: rules(map('grants')), chat_grants, routes, send,
    dashboard_detail: config.dashboard_detail === 'full' ? 'full' : 'summary',
    skill_actions };
}

// --- One decision -----------------------------------------------------------------------------

/** The chat a thread belongs to. A private thread's parent only ever narrows what its members may do. */
export type ParentChat = { status: 'none' } | { status: 'public' | 'private'; key: string } | { status: 'unresolved' };

export type Place = {
  /** The channel's key in config.json. */
  source: string;
  /** The conversation the message arrived in, thread included. */
  conversation: string;
  /** The raw chat id, which may itself hold a `~`. */
  chatId: string;
  parent: ParentChat;
};

export type Sender = Place & {
  /** The identity the channel's allowlist is matched against. */
  user: string | null;
  /** The sender id the channel vouches for: never a display name. Null means a plain member at most. */
  verified: string | null;
  /** False when another message or a wake joined the turn, so no one person can be shown to have asked. */
  alone: boolean;
};

export type Actor = 'host' | Sender;

export type Verdict = {
  allowed: boolean;
  /** Which rule answered. */
  source: 'host' | 'default' | 'agent' | 'chat' | 'none';
  /** The setting that rule is written in. Absent for the default. */
  rule?: string;
  reason?: 'not_admitted' | 'not_alone' | 'not_granted' | 'unknown_action';
  /** Group names that may, for a refusal: `host` when nobody in chat may. Never a person. */
  who: string[];
};

/** Admission, as every inbound stage applies it, on an enabled channel. */
export function admitted(config: Json, source: string, user: string | null): boolean {
  const channels = config?.channels;
  const entry = isDict(channels) && Object.hasOwn(channels, source) ? channels[source] : undefined;
  if (entry?.enabled === false) return false;
  return !Array.isArray(entry?.allowed_users) || (user !== null && entry.allowed_users.includes(user));
}

type Named = { list: string[]; key: string };

const ruleIn = (rules: Rules | undefined, action: string, at: string): Named | undefined => {
  const name = rules && ruleName(rules, action);
  return name === undefined ? undefined : { list: rules![name], key: `${at}.${name}` };
};
const ruleAt = (policy: AccessPolicy, chat: string, action: string): Named | undefined =>
  ruleIn(Object.hasOwn(policy.chat_grants, chat) ? policy.chat_grants[chat] : undefined, action, `chat_grants.${chat}`);

/** The first chat rule that covers the actor: this conversation's, then the chat it is a thread of, unless that thread is private. */
function chatRule(policy: AccessPolicy, actor: Pick<Place, 'conversation' | 'parent'>, action: string): Named | undefined {
  const chats = [actor.conversation, baseChat(actor.conversation), ...(actor.parent.status === 'public' ? [actor.parent.key] : [])];
  return chats.map(chat => ruleAt(policy, chat, action)).find(Boolean);
}

/** Rules that may only narrow: those of a private thread's parent, or of any chat this unresolved thread could belong to. */
function narrowingRules(policy: AccessPolicy, actor: Place, action: string): Named[] {
  const { parent } = actor;
  if (parent.status !== 'private' && parent.status !== 'unresolved') return [];
  const chats = parent.status === 'private' ? [parent.key] : Object.keys(policy.chat_grants).filter(chat => parseKey(chat).source === actor.source);
  return chats.flatMap(chat => { const rule = ruleAt(policy, chat, action); return rule ? [rule] : []; });
}

/** Does this list name the actor? */
function includes(policy: AccessPolicy, config: Json, actor: Sender, list: string[]): boolean {
  if (actor.source === 'tailscale' && !config.channels?.tailscale) list = list.filter(name => name !== 'members');
  if (list.includes('members')) return true;
  const id = actor.verified;
  if (id === null) return false;
  const person = `${actor.source}:${id}`;
  return list.some(item => item === 'operators' ? policy.operators[actor.source]?.includes(id) === true
    : item.includes(':') ? item === person : policy.groups[item]?.includes(person) === true);
}

/** Whether the sender is one of the channel's operators, and the lab's own groups that name them. */
export function standingOf(config: Json, policy: AccessPolicy, actor: Pick<Sender, 'source' | 'verified'>): { operator: boolean; groups: string[] } {
  const { source, verified } = actor;
  if (verified === null) return { operator: false, groups: [] };
  return { operator: policy.operators[source]?.includes(verified) === true,
    groups: Object.keys(policy.groups).filter(name => policy.groups[name].includes(`${source}:${verified}`)) };
}

/** Every connected tool or server the lab named, for the agent or for one chat. */
export const toolGrants = (policy: AccessPolicy): string[] =>
  [...new Set([policy.grants, ...Object.values(policy.chat_grants)].flatMap(rules => Object.keys(rules)).filter(isToolName))];

/** Does any grant cover this tool? One that none covers is open to everyone, and one named for a single chat stays with operators elsewhere. */
export const toolGranted = (policy: AccessPolicy, tool: string): boolean =>
  [policy.grants, ...Object.values(policy.chat_grants)].some(rules => ruleName(rules, tool) !== undefined);

const defaultList = (action: string, local: boolean): string[] | undefined => {
  if (action.startsWith('command:') || action.startsWith('skill:')) return ['operators'];
  const def = local && LOCAL_COMMANDS.has(action) ? 'members' : ACTIONS.get(action) ?? (isBashRule(action) ? 'operators' : undefined);
  return def === undefined ? undefined : def === 'nobody' ? [] : [def];
};

/** Every host command rule in force: the defaults and those the lab wrote, for the agent or for one chat. */
export const hostRules = (policy: AccessPolicy): string[] => [...new Set([...HOST_COMMANDS.map(([rule]) => rule),
  ...[policy.grants, ...Object.values(policy.chat_grants)].flatMap(rules => Object.keys(rules)).filter(isBashRule)])];

/** One of the lab's own actions needs exactly one script, at a path the shell reads as it stands. */
export const registered = (config: Json, policy: AccessPolicy, action: string): boolean => {
  if (action.startsWith('command:')) return isPlainObject(config?.chat_commands) && Object.hasOwn(config.chat_commands, action.slice(8)) && isActionName(action);
  if (!action.startsWith('skill:')) return ACTIONS.has(action) || isBashRule(action) || isToolName(action);
  const scripts = Object.keys(policy.skill_actions).filter(script => policy.skill_actions[script] === action.slice(6));
  return isActionName(action) && scripts.length === 1 && SCRIPT_PATH.test(scripts[0]);
};

/**
 * The rule for `action` in one place. Each of `lists` must include the actor, so an empty one leaves it to the host.
 * `keys` names the setting each list comes from, null for the default. `local` is a command acting on the thread's own worker or helper.
 */
export function ruleFor(config: Json, policy: AccessPolicy, place: Place, action: string, local = false): { lists: string[][]; source: Verdict['source']; keys: (string | null)[] } {
  const fallback = isToolName(action) ? [toolGranted(policy, action) ? 'operators' : 'members'] : defaultList(action, local);
  if (!fallback || !registered(config, policy, action) || (policy.state !== 'configured' && !fallback.includes('members'))) return { lists: [[]], source: 'none', keys: [null] };
  const chat = chatRule(policy, place, action);
  const own = chat ?? ruleIn(policy.grants, action, 'grants');
  const narrow = narrowingRules(policy, place, action);
  return { lists: [own?.list ?? fallback, ...narrow.map(rule => rule.list)], keys: [own?.key ?? null, ...narrow.map(rule => rule.key)],
    source: chat ? 'chat' : own ? 'agent' : 'default' };
}

/** The widest rule for a right where no chat has one of its own: a command members may use in their own task thread counts. `key` is null for the default. */
export const agentRule = (policy: AccessPolicy, right: string): { list: string[]; key: string | null } =>
  ruleIn(policy.grants, right, 'grants') ?? { list: defaultList(right, true) ?? [], key: null };

/** Who a list opens an action to on one channel, by group name. */
export function openTo(policy: AccessPolicy, source: string, list: string[]): string[] {
  // A group with nobody in it, or a channel with no operators, opens nothing.
  const groups = list.filter(item => !item.includes(':') && (item === 'members' || (item === 'operators' ? policy.operators[source] : policy.groups[item])?.length));
  return groups.length ? groups : list.some(item => item.includes(':') && !isNamedWork(item)) ? ['named_people'] : ['host'];
}

/** May `actor` do `action`? The owner at the host always may. The caller still applies its ownership, approval and review checks. */
export function may(config: Json, policy: AccessPolicy, actor: Actor, action: string, { local = false }: { local?: boolean } = {}): Verdict {
  if (actor === 'host') return { allowed: true, source: 'host', who: [] };
  if (action.startsWith('browser:') && (!actor.verified || (actor.source === 'tailscale'
    ? !!config.channels?.tailscale : !Object.hasOwn(config.channels ?? {}, actor.source)))) return { allowed: false, source: 'none', reason: 'not_admitted', who: [] };
  if (!admitted(config, actor.source, actor.user)) return { allowed: false, source: 'none', reason: 'not_admitted', who: [] };
  if (!registered(config, policy, action)) return { allowed: false, source: 'none', reason: 'unknown_action', who: ['host'] };
  const { lists, source, keys } = ruleFor(config, policy, actor, action, local);
  const failed = lists.findIndex(list => !includes(policy, config, actor, list));
  const key = keys[Math.max(failed, 0)];
  const rule = key === null ? {} : { rule: key };
  if (failed >= 0) return { allowed: false, source, ...rule, reason: 'not_granted', who: openTo(policy, actor.source, lists[failed]) };
  return actor.alone ? { allowed: true, source, ...rule, who: [] } : { allowed: false, source, ...rule, reason: 'not_alone', who: [] };
}

/** Rights over one chat's own setting. Held for one chat only, they change no setting: nothing shows which chat a write reaches. */
export const ONE_CHAT_RIGHTS: ReadonlySet<string> = new Set(['chat:instructions-any', 'chat:listen-any', 'access:share-history']);

/** For these the gate does see which chat a change reaches: the right for the chat someone writes in, by the one for any chat. */
export const OWN_CHAT_RIGHTS: ReadonlyMap<string, string> = new Map([['chat:instructions-any', 'chat:instructions'], ['chat:listen-any', 'chat:listen']]);

/** Is one of `chats` neither this chat nor the one it is a thread of? */
const reachesPast = ({ conversation, parent }: Pick<Place, 'conversation' | 'parent'>, chats: string[]): boolean =>
  chats.some(chat => !coversChat(chat, conversation) && !('key' in parent && coversChat(chat, parent.key)));

/** The rights any one of which allows a change from here: another chat takes the one for any chat, this chat takes either. */
function waysTo(action: string, wide: boolean): string[] {
  const any = [...OWN_CHAT_RIGHTS].find(([, own]) => own === action)?.[0];
  return !any ? [action] : wide ? [any] : [action, any];
}

/** `may`, for a change of settings: a right over one chat's own setting has to be held for the whole agent, and so has any right when a chat the change `reaches` is not this one. */
export function mayChange(config: Json, policy: AccessPolicy, actor: Sender, action: string, reaches: string[] = []): Verdict {
  const wide = reachesPast(actor, reaches);
  const verdicts = waysTo(action, wide).map(way => {
    const here = may(config, policy, actor, way);
    return here.allowed && (wide || ONE_CHAT_RIGHTS.has(way)) ? may(config, { ...policy, chat_grants: {} }, actor, way) : here;
  });
  return verdicts.find(verdict => verdict.allowed) ?? verdicts[0];
}

/** Does one person on this chat's channel hold every one of `actions` there, to change a setting? `reaches` as in `mayChange`. */
export function heldOn(config: Json, policy: AccessPolicy, place: Place, actions: string[], reaches: string[] = []): boolean {
  const wide = reachesPast(place, reaches);
  const agentWide = { ...policy, chat_grants: {} };
  // Per action, the ways to hold it. Each way is the lists a person has to be on.
  const needs = actions.map(action => waysTo(action, wide).map(way => [...ruleFor(config, policy, place, way).lists,
    ...(wide || ONE_CHAT_RIGHTS.has(way) ? ruleFor(config, agentWide, place, way).lists : [])]));
  const met = (on: (list: string[]) => boolean) => needs.every(ways => ways.some(lists => lists.every(on)));
  // A channel that is off, or whose list of people is empty, admits nobody.
  const channel = config?.channels?.[place.source];
  if (met(list => list.includes('members')) && channel?.enabled !== false && channel?.allowed_users?.length !== 0) return true;
  const start = `${place.source}:`;
  const ids = new Set([...policy.operators[place.source] ?? [],
    ...[...Object.values(policy.groups), ...needs.flat(2)].flat().filter(item => item.startsWith(start)).map(item => item.slice(start.length))]);
  return [...ids].some(id => admitted(config, place.source, id)
    && met(list => includes(policy, config, { ...place, user: id, verified: id, alone: true }, list)));
}

/**
 * The closed actions a change would give to someone who does not hold them, for the whole agent or in a chat with rules
 * of its own. It goes by who the lab names, so letting a named person write again gives nothing. `parentOf` is the chat a thread belongs to.
 */
export function newlyHeld(before: Json, after: Json, parentOf: (chat: string) => ParentChat = () => ({ status: 'none' })): string[] {
  const [was, now] = [accessPolicy(before), accessPolicy(after)];
  const chats = [undefined, ...new Set([...Object.keys(was.chat_grants), ...Object.keys(now.chat_grants)])];
  const parents = new Map(chats.map(chat => [chat, chat === undefined ? undefined : parentOf(chat)]));
  const holders = (policy: AccessPolicy, action: string, chat?: string): Set<string> => {
    const list = (chat === undefined ? undefined : chatRule(policy, { conversation: chat, parent: parents.get(chat)! }, action))?.list ?? policy.grants[action] ?? [];
    return new Set(list.flatMap(item => item === 'operators' ? Object.entries(policy.operators).flatMap(([source, ids]) => ids.map(id => `${source}:${id}`))
      : item === 'members' || item.includes(':') ? [item] : policy.groups[item] ?? []));
  };
  return CLOSED_ACTIONS.filter(action => chats.some(chat => {
    const had = holders(was, action, chat);
    return [...holders(now, action, chat)].some(who => !had.has(who) && (!had.has('members') || (action === 'browser:save-logins' && who.startsWith('tailscale:'))));
  }));
}

/** Who a refused action is open to, in words the model passes on. Never a person's name. */
export const openToWords = (who: string[]): string => who.includes('host') ? 'only the owner can do it, on the host'
  : who.includes('named_people') ? 'it is open only to people the lab named'
  : who.length ? `it is open only to ${who.join(', ')}` : 'it is not open to this sender';

// --- Destinations -----------------------------------------------------------------------------

/** The chat a route names, or null for the host and for a chat whose channel is off or missing. */
export function routeTarget(config: Json, policy: AccessPolicy, name: string): Route | null {
  const route = Object.hasOwn(policy.routes, name) ? policy.routes[name] : undefined;
  const entry = route && config?.channels?.[parseKey(route.to).source];
  return route && isDict(entry) && entry.enabled !== false ? route : null;
}

/** The chat the agent's own briefings go to when nothing else owns them. */
export const homeRoute = (config: Json, policy: AccessPolicy = accessPolicy(config)): Route | null => routeTarget(config, policy, 'home');

/** The chats where the agent's admin questions are asked, which are also where they are answered: a location, never a right. */
export const questionChats = (config: Json, policy: AccessPolicy): string[] => destinationsFor(config, policy, 'operator_question').chats.map(chat => chat.key);

/** Is this conversation the home chat, one that gets the agent's questions, or a thread of one? A place, never a right. */
export const decidesHere = (config: Json, policy: AccessPolicy, conversation: string): boolean =>
  [...questionChats(config, policy), ...(policy.routes.home ? [policy.routes.home.to] : [])].some(chat => coversChat(chat, conversation));

/** Why a chat cannot become the home chat. Only `pinned` gives way to an explicit choice. */
export type HomeBlock = 'pinned' | 'locked' | 'invalid_chat';

/** Why this chat does not become the home chat, or null when it does. `moved` is an explicit new choice, which replaces the one there is. */
export function homeBlock(config: Json, channel: string, id: string, moved = false): HomeBlock | null {
  const policy = accessPolicy(config);
  if (policy.routes.home && !moved) return 'pinned';
  if (!isChat(conversationKey(channel, id))) return 'invalid_chat';
  // Routes that cannot be read are never written over.
  return policy.state !== 'configured' || (config.routes !== undefined && !isPlainObject(config.routes))
    || (Object.hasOwn(config.routes ?? {}, 'home') && !policy.routes.home) ? 'locked' : null;
}

/** Saves the home chat in place, and says why when it cannot. */
export function setHome(config: Json, channel: string, id: string, { moved = false }: { moved?: boolean } = {}): HomeBlock | null {
  const block = homeBlock(config, channel, id, moved);
  if (!block) config.routes = { ...config.routes, home: { to: conversationKey(channel, id) } };
  return block;
}

export type Destination = { route: string; key: string };

/** Where a kind of message goes: chats once each, whether the host keeps it, and the routes whose chat cannot be written to. */
export function destinationsFor(config: Json, policy: AccessPolicy, kind: string): { chats: Destination[]; host: boolean; closed: string[] } {
  const chats: Destination[] = [];
  const closed: string[] = [];
  const names = routesFor(policy, kind);
  for (const route of names) {
    if (route === 'host') continue;
    const key = routeTarget(config, policy, route)?.to;
    if (!key) closed.push(route);
    else if (!chats.some(chat => chat.key === key)) chats.push({ route, key });
  }
  return { chats, host: names.includes('host'), closed };
}

/** The routes a kind of message uses. `host` as a kind is the host itself, whatever the lab names. */
export const routesFor = (policy: AccessPolicy, kind: string): string[] => {
  if (kind === 'host') return ['host'];
  const names = Object.hasOwn(policy.send, kind) ? policy.send[kind] : SEND_KINDS.get(kind) ?? ['host'];
  return names.length ? names : ['host'];
};

// --- Validation -------------------------------------------------------------------------------

/** What is wrong with a name that starts like a connected tool's, in words for whoever wrote it; null when it can be used. */
function toolNameProblem(config: Json, name: string): string | null {
  if (!isToolName(name)) {
    const spelled = name.replace(/[^\w*-]/g, '_');
    if (isToolName(spelled)) return `Claude Code writes every other character in a tool's name as _: use ${spelled}`;
    const [, server] = /^mcp__([^*]+?)__.*\*/i.exec(spelled) ?? [];
    return server ? `* stands for a whole server only: name each tool, or use mcp__${server}__*` : 'name one tool, mcp__<server>__<tool>, or a whole server, mcp__<server>__*';
  }
  return isChannelTool(config, name) ? 'this is the agent\'s own channel, which it needs to answer anyone: no grant applies to it' : null;
}

/** Problems in the access and delivery keys, for `validate-config`. */
export function accessProblems(config: Json): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const map = (key: string): [string, Json][] => isPlainObject(config[key]) ? Object.entries(config[key]) : [];
  const channelKnown = (key: string, at: string) => {
    const { source } = parseKey(key);
    if (source === 'tailscale' && !config.channels?.tailscale) return;
    if (!isDict(config.channels?.[source])) warnings.push(`${at}: channel "${source}" is not set up`);
  };
  const groups = new Set<string>();
  for (const [name, people] of map('groups')) {
    groups.add(name);
    if (!isGroupName(name)) errors.push(`groups.${name}: use lowercase letters, digits, _ and -, starting with a letter; members, operators and host are taken`);
    if (!strings(people, isPerson)) errors.push(`groups.${name}: expected an array of "<channel>:<user id>"`);
    else for (const person of people) channelKnown(person, `groups.${name}`);
  }
  const rules = (raw: Json, at: string) => {
    if (!isPlainObject(raw)) { errors.push(`${at}: must be an object`); return; }
    for (const [action, list] of Object.entries(raw)) {
      if (action.startsWith('browser:') && at !== 'grants') errors.push(`${at}.${action}: use agent-wide grants`);
      if (action.endsWith(':*') && !isBashRule(action)) {
        if (!areaRights(action).length) errors.push(`${at}.${action}: no area to give whole; name each right`);
      } else if (/^mcp__/i.test(action)) {
        const problem = toolNameProblem(config, action);
        if (problem) errors.push(`${at}.${action}: ${problem}`);
        else if (Object.keys(raw).some(other => other < action && other.toLowerCase() === action.toLowerCase())) errors.push(`${at}.${action}: this tool is named twice; keep one`);
      } else if (!isActionName(action)) errors.push(`${at}.${action}: unknown right`);
      else if (action.startsWith('command:') && !Object.hasOwn(config.chat_commands ?? {}, action.slice(8))) warnings.push(`${at}.${action}: no such command`);
      if (!Array.isArray(list)) { errors.push(`${at}.${action}: must be an array`); continue; }
      if (action === 'search:everything' && list.some(item => item !== 'members')) {
        warnings.push(`${at}.search:everything: a search shows its results to the whole chat, so naming a person or a group opens none. To let one chat search everything, set chat_grants."<channel>:<chat id>".search:everything to ["members"]`);
      }
      for (const item of list) {
        if (item === 'members' || item === 'operators') continue;
        if ((isBashRule(action) || isToolName(action)) && isNamedWork(item)) {
          const [, kind, id] = /^(\w+):(.*)$/.exec(item)!;
          const saved = kind === 'routine' ? config.routines : config.monitors;
          if (!(Array.isArray(saved) && saved.some((entry: Json) => entry?.id === id))) warnings.push(`${at}.${action}: no ${kind} named "${id}"`);
          continue;
        }
        if (isPerson(item)) channelKnown(item, `${at}.${action}`);
        else if (typeof item !== 'string' || !groups.has(item)) errors.push(`${at}.${action}: ${JSON.stringify(item)} is not members, operators, a group or a "<channel>:<user id>"`);
      }
    }
  };
  if (isPlainObject(config.grants)) rules(config.grants, 'grants');
  for (const [chat, raw] of map('chat_grants')) {
    if (!isChat(chat)) errors.push(`chat_grants.${chat}: expected a conversation key "<channel>:<chat id>"`);
    else channelKnown(chat, `chat_grants.${chat}`);
    rules(raw, `chat_grants.${chat}`);
  }
  const routes = new Set<string>(['host', 'home']);
  for (const [name, route] of map('routes')) {
    routes.add(name);
    if (!isGroupName(name)) errors.push(`routes.${name}: use lowercase letters, digits, _ and -, starting with a letter; host is built in`);
    if (!isPlainObject(route) || !isChat(route.to) || Object.keys(route).some(key => key !== 'to')) {
      errors.push(`routes.${name}: expected {"to": "<channel>:<chat id>"}`);
    } else channelKnown(route.to, `routes.${name}`);
  }
  for (const [kind, names] of map('send')) {
    if (!NAME.test(kind)) errors.push(`send.${kind}: invalid name`);
    if (!strings(names)) errors.push(`send.${kind}: expected an array of route names`);
    else for (const name of names) if (!routes.has(name)) errors.push(`send.${kind}: no route named ${JSON.stringify(name)}`);
  }
  const handlers = new Set<string>();
  for (const [script, action] of map('skill_actions')) {
    if (!SCRIPT_PATH.test(script)) errors.push(`skill_actions.${script}: must be a project-relative path`);
    if (typeof action !== 'string' || !NAME.test(action)) errors.push(`skill_actions.${script}: expected an action name`);
    else if (handlers.has(action)) errors.push(`skill_actions.${script}: "${action}" already has a script`);
    else handlers.add(action);
  }
  return { errors, warnings };
}
