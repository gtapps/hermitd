// Who may do what in chat, and where the agent's own messages go. Pure: every caller passes the
// config and the facts it verified, and gets one verdict per action. The lab decides through
// `groups`, `grants`, `chat_grants`, `routes` and `send`; an action nobody named keeps the default below.
//
// A config the host has not converted yet has no access record. Its old keys are read as the
// narrower rights `legacyPolicy` projects, never as the new keys, which are then only reported as pending.

import { isDeepStrictEqual } from 'node:util';
import { isPlainObject } from './config-read';
import { sha256 } from './hash';
import { isDict, iterChannelConfigs } from './channel-config';
import { baseChat, conversationKey, coversChat, isKey, parseKey } from './conversation-key';
import { resolve as resolveOldHome, resolveMaintainerTarget } from '../resolve-outbound-channel';

type Json = any;

// --- The actions ---------------------------------------------------------------------------

type Default = 'members' | 'operators' | 'nobody';

const named = (names: string, def: Default) => names.split(' ').map(name => [name, def] as const);

/** Every core action and who may do it when the lab says nothing. `checkup` is `doctor`. */
export const ACTIONS: ReadonlyMap<string, Default> = new Map([
  ...named('help mute unmute restart status scheduled work steer task_own task_chat routine watch offer_chat chat_memory', 'members'),
  ...named('status_detail scheduled_detail pause stop resume snooze release cancel clear compact model effort advisor doctor mcp context reload-plugins', 'operators'),
  ...named('routine_global watch_global admit enroll_chat channel_access unpair share_chat chat_instructions chat_behavior', 'operators'),
  ...named('grants_manage routes_manage command_manage script_manage send_script_manage mods_manage decide offer_agent', 'operators'),
  ...named('agent_login mcp_login see_costs technical_detail agent_rules learned_skill_manage', 'operators'),
  ...named('permission-mode recall_all', 'nobody'),
]);

/** Changing these reaches every chat, so a right given in one chat only does not cover them. */
const AGENT_WIDE = new Set(['grants_manage', 'routes_manage', 'channel_access', 'unpair']);

/** Commands that act on the thread's own worker or helper when sent there, which any member may do. */
const LOCAL_COMMANDS = new Set(['clear', 'model', 'effort']);

/** The action a chat command needs: its own name when built in, else `command:<name>`. */
export function commandAction(name: string): string {
  if (name === 'checkup') return 'doctor';
  return BUILT_IN_COMMANDS.has(name) ? name : `command:${name}`;
}

const BUILT_IN_COMMANDS = new Set(('help mute unmute restart status scheduled pause stop resume snooze release cancel clear compact model effort '
  + 'advisor doctor mcp context reload-plugins permission-mode').split(' '));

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
/** A user or chat in the old `allow` lists, by the grammar that read them. */
const OLD_USER = /^user:[\w-]+:[^\s:<>]+$/;

const isActionName = (name: string): boolean => ACTIONS.has(name)
  || (name.startsWith('command:') && COMMAND_NAME.test(name.slice(8)) && !BUILT_IN_COMMANDS.has(name.slice(8)))
  || (name.startsWith('skill:') && NAME.test(name.slice(6)));

/** Kinds of message the agent sends on its own, and the route each uses when the lab says nothing. */
export const SEND_KINDS: ReadonlyMap<string, string[]> = new Map([
  ['briefing', ['home']], ['technical', ['host']], ['spend', ['host']], ['operator_question', ['host']], ['maintenance', ['host']], ['agent_login', ['host']],
]);

// --- The host's conversion record --------------------------------------------------------------

/** Kept in `chat_commands`, which only the host writes. `$` cannot start a command name. */
export const ACCESS_RECORD = '$access';

export type LegacyMatch = { chat: string; action: string; match: 'key' | 'raw' };
export type SettingsHold = { source: string; home: string; shared: string[]; channel_wide: boolean };
export type AccessRecord = {
  version: 1;
  /** Settings questions the old home chat could not see stay on the host until the lab picks a route. */
  settings_hold: SettingsHold | null;
  /** The old home and maintainer chats, where a routine change still needs no extra prompt. Never a right. */
  approval_locations: string[];
  /** Converted chat grants that keep the matching they had: `key` covers encoded threads, `raw` the sender's chat id. */
  legacy_matches: LegacyMatch[];
  /** `<task>:<generation>` questions already pending under the old rule. */
  held_questions: string[];
  /** Access settings found before the conversion. They do nothing until the owner adopts them on the host. */
  pending_keys: string[];
};

export function accessRecord(config: Json): unknown {
  const commands = config?.chat_commands;
  return isPlainObject(commands) && Object.hasOwn(commands, ACCESS_RECORD) ? commands[ACCESS_RECORD] : undefined;
}

export const freshAccessRecord = (approval_locations: string[] = []): AccessRecord =>
  ({ version: 1, settings_hold: null, approval_locations, legacy_matches: [], held_questions: [], pending_keys: [] });

const strings = (value: unknown, check: (item: string) => boolean = () => true): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && check(item));

/** The record when its shape is exact, `null` when it is damaged, `undefined` when there is none. */
export function readAccessRecord(config: Json): AccessRecord | null | undefined {
  const value: Json = accessRecord(config);
  if (value === undefined) return undefined;
  if (!isPlainObject(value) || value.version !== 1) return null;
  const fields = ['version', 'settings_hold', 'approval_locations', 'legacy_matches', 'held_questions', 'pending_keys'];
  if (Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) return null;
  const hold = value.settings_hold;
  const holdOk = hold === null || (isPlainObject(hold) && Object.keys(hold).length === 4 && typeof hold.source === 'string'
    && typeof hold.home === 'string' && strings(hold.shared, isChat) && typeof hold.channel_wide === 'boolean');
  const matchesOk = Array.isArray(value.legacy_matches) && value.legacy_matches.every((row: Json) => isPlainObject(row)
    && Object.keys(row).length === 3 && isChat(row.chat) && typeof row.action === 'string' && isActionName(row.action)
    && (row.match === 'key' || row.match === 'raw'));
  return holdOk && matchesOk && strings(value.approval_locations, isChat) && strings(value.held_questions)
    && strings(value.pending_keys, key => NEW_KEYS.includes(key)) ? value as AccessRecord : null;
}

// --- The policy -------------------------------------------------------------------------------

type Rules = Record<string, string[]>;
export type Route = { to: string; private?: boolean };

export type AccessPolicy = {
  /** `configured`: the lab's keys decide. `legacy`: not converted. `damaged`: only member defaults and the host. */
  state: 'configured' | 'legacy' | 'damaged';
  operators: Record<string, string[]>;
  groups: Record<string, string[]>;
  grants: Rules;
  chat_grants: Record<string, Rules>;
  routes: Record<string, Route>;
  send: Record<string, string[]>;
  approval_chat: string | null;
  dashboard_detail: 'summary' | 'full';
  skill_actions: Record<string, string>;
  record: AccessRecord;
  /** Actions with a rule that cannot be read, agent-wide or in one chat (`<chat> <action>`): only the host does them. */
  locked: Set<string>;
};

const NEW_KEYS: readonly string[] = ['groups', 'grants', 'chat_grants', 'routes', 'send', 'approval_chat', 'dashboard_detail', 'skill_actions'];

const channelsOf = (config: Json): [string, Json][] =>
  isDict(config) ? [...iterChannelConfigs(config)].filter(([name]) => name !== 'primary') : [];

/** A channel every sender of which stays a plain member. */
export const membersOnly = (config: Json, source: string): boolean => config?.channels?.[source]?.members_only === true;

function namedOperators(config: Json): Record<string, string[]> {
  return Object.fromEntries(channelsOf(config).map(([name, entry]) => [name, strings(entry.operators) ? entry.operators : []]));
}

/** What decides access and delivery for this config. */
export function accessPolicy(config: Json, facts: LegacyFacts = {}): AccessPolicy {
  const record = readAccessRecord(config);
  if (record === undefined) return legacyPolicy(config, facts);
  if (record === null) {
    return { state: 'damaged', operators: {}, groups: {}, grants: {}, chat_grants: {}, routes: {}, send: {}, approval_chat: null,
      dashboard_detail: 'summary', skill_actions: {}, record: freshAccessRecord(), locked: new Set() };
  }
  const locked = new Set<string>();
  const live = (key: string): Json => record.pending_keys.includes(key) ? undefined : config[key];
  const map = (key: string): Record<string, Json> => { const value = live(key); return isPlainObject(value) ? value : {}; };

  const groups: Record<string, string[]> = {};
  for (const [name, people] of Object.entries(map('groups'))) if (isGroupName(name) && strings(people, isPerson)) groups[name] = people;
  const readable = (list: unknown): list is string[] => strings(list, item =>
    item === 'members' || item === 'operators' || (item.includes(':') ? isPerson(item) : Object.hasOwn(groups, item)));
  const rules = (raw: Json, prefix = ''): Rules => {
    const out: Rules = {};
    for (const [action, list] of Object.entries(isPlainObject(raw) ? raw : {})) {
      if (readable(list)) out[action] = list;
      else locked.add(prefix + action);
    }
    return out;
  };
  const grants = rules(map('grants'));
  const chat_grants: Record<string, Rules> = {};
  for (const [chat, raw] of Object.entries(map('chat_grants'))) if (isChat(chat)) chat_grants[chat] = rules(raw, `${chat} `);

  // An old key an older tool wrote back confers nothing. Where ignoring it would open what it closed, the action waits for the owner.
  for (const [name, entry] of Object.entries(isPlainObject(config.chat_commands) ? config.chat_commands : {})) {
    if (name !== ACCESS_RECORD && isPlainObject(entry) && Object.hasOwn(entry, 'allow')) locked.add(commandAction(name));
  }
  if (config.operator_profile === 'non-technical') locked.add('see_costs');
  if (channelsOf(config).some(([, entry]) => entry.proposal_deciders !== undefined)) locked.add('offer_chat');

  const routes: Record<string, Route> = {};
  for (const [name, route] of Object.entries(map('routes'))) {
    if (isGroupName(name) && isPlainObject(route) && isChat(route.to) && (route.private === undefined || typeof route.private === 'boolean')) routes[name] = route as Route;
  }
  const send: Record<string, string[]> = {};
  for (const [kind, names] of Object.entries(map('send'))) {
    // One bad name voids the whole list: the message stays on the host instead of reaching part of it.
    send[kind] = strings(names, name => name === 'host' || name === 'home' || Object.hasOwn(routes, name)) ? names : [];
  }
  const skill_actions = Object.fromEntries(Object.entries(map('skill_actions')).filter(([, action]) => typeof action === 'string')) as Record<string, string>;
  // Two scripts for one action, or a name or path that cannot be read: which one a rule means is not known.
  const names = Object.values(map('skill_actions'));
  for (const [script, action] of Object.entries(skill_actions)) {
    if (!NAME.test(action) || !SCRIPT_PATH.test(script) || names.filter(name => name === action).length > 1) locked.add(`skill:${action}`);
  }
  const approval = live('approval_chat');
  return { state: 'configured', operators: namedOperators(config), groups, grants, chat_grants, routes, send,
    approval_chat: isChat(approval) ? approval : null,
    dashboard_detail: live('dashboard_detail') === 'full' && config.operator_profile !== 'non-technical' ? 'full' : 'summary',
    skill_actions, record, locked };
}

// --- An installation the host has not converted --------------------------------------------------

export type LegacyFacts = {
  /** The one person the old home chat is a verified private chat with, when that could be established. */
  homeDmOwner?: string | null;
  /** `<task>:<generation>` settings questions pending in a chat the old home could not see. */
  heldQuestions?: string[];
};

/** Whether this old channel let the chat itself make its senders operators: neither list named anybody. */
const openChannel = (entry: Json): boolean => entry.operators === undefined && !Array.isArray(entry.allowed_users);

const pin = (value: unknown): string | null => value === undefined || value === null || value === '' ? null : String(value);

/**
 * The old keys as the new policy, never wider than what they allowed. Rights that came only from being
 * in the home or maintainer chat end here, except the few written out below for a client's home chat.
 */
export function legacyPolicy(config: Json, facts: LegacyFacts = {}): AccessPolicy {
  const clientProfile = config?.operator_profile === 'non-technical';
  const record = freshAccessRecord();
  const grants: Rules = {};
  const chat_grants: Record<string, Rules> = {};
  const give = (chat: string, action: string, list: string[], match: LegacyMatch['match']) => {
    if (!isChat(chat)) return;
    (chat_grants[chat] ??= {})[action] = list;
    record.legacy_matches = record.legacy_matches.filter(row => row.chat !== chat || row.action !== action);
    record.legacy_matches.push({ chat, action, match });
  };

  const operators: Record<string, string[]> = {};
  const channels = channelsOf(config);
  for (const [name, entry] of channels) {
    if (entry.operators !== undefined) operators[name] = strings(entry.operators) ? entry.operators : [];
    else if (!clientProfile && Array.isArray(entry.allowed_users) && typeof entry.allowed_users[0] === 'string') operators[name] = [entry.allowed_users[0]];
    else operators[name] = [];
  }

  // A client's home chat on a channel with neither list ran these.
  const clientHomes = channels.flatMap(([name, entry]) => {
    const home = pin(entry.default_chat_id);
    return clientProfile && openChannel(entry) && entry.members_only !== true && home !== null && home !== pin(entry.maintainer_channel_id)
      ? [conversationKey(name, home)] : [];
  });
  const entries: Record<string, Json> = isPlainObject(config?.chat_commands) ? config.chat_commands : {};
  for (const name of new Set([...BUILT_IN_COMMANDS, ...Object.keys(entries)])) {
    if (name === ACCESS_RECORD || name === 'checkup' || !COMMAND_NAME.test(name)) continue;
    const entry = isPlainObject(entries[name]) ? entries[name] : {};
    const action = commandAction(name);
    const items: string[] = entry.allow === undefined ? [] : Array.isArray(entry.allow) ? entry.allow.filter((item: unknown) => typeof item === 'string') : [];
    const forOperators = entry.allow === undefined ? ACTIONS.get(action) !== 'members' : items.includes('operators');
    if (forOperators && entry.enabled !== false && (['pause', 'stop', 'resume'].includes(action) || action.startsWith('command:'))) {
      for (const home of clientHomes) give(home, action, ['members'], 'raw');
    }
    if (entry.allow === undefined) {
      if (action === 'permission-mode') grants[action] = [];
      continue;
    }
    grants[action] = [...new Set(items.flatMap(item => item === 'operators' || item === 'members' ? [item]
      : OLD_USER.test(item) ? [item.slice(5)] : []))];
    // A chat's list stands alone, and everyone admitted there could run it.
    for (const item of items) if (item.startsWith('chat:') && isKey(item.slice(5))) give(item.slice(5), action, ['members'], 'key');
  }

  const routes: Record<string, Route> = {};
  const oldHome = resolveOldHome(config?.channels);
  const oldLab = resolveMaintainerTarget(config?.channels);
  for (const [name, entry] of channels) {
    const home = pin(entry.default_chat_id);
    const lab = pin(entry.maintainer_channel_id);
    if (home !== null) {
      routes[oldHome?.id === name ? 'home' : pinName('home', name)] = { to: conversationKey(name, home) };
    }
    if (lab !== null) {
      routes[oldLab?.id === name ? 'lab' : pinName('lab', name)] = { to: conversationKey(name, lab), private: true };
    }
    if (entry.members_only === true) continue;
    record.approval_locations.push(...[...new Set([home, lab])].flatMap(id => id !== null && isChat(conversationKey(name, id)) ? [conversationKey(name, id)] : []));
    if (lab !== null) (chat_grants[conversationKey(name, lab)] ??= {}).recall_all = ['members'];
    if (home !== null && home !== lab && entry.proposal_deciders !== undefined) {
      const people = strings(entry.proposal_deciders) ? entry.proposal_deciders.map((id: string) => `${name}:${id}`).filter(isPerson) : [];
      give(conversationKey(name, home), 'offer_chat', ['operators', ...people], 'raw');
    }
    if (lab !== null && !openChannel(entry)) give(conversationKey(name, lab), 'offer_chat', ['operators'], 'raw');
  }
  if (clientProfile) grants.see_costs = [];

  const send: Record<string, string[]> = {};
  // The agent asks for its own Claude login only in the lab's own chat; a home chat never keeps that.
  if (oldLab) Object.assign(send, { technical: ['lab'], spend: ['lab'], operator_question: ['lab'], agent_login: ['lab'] });
  else if (oldHome) {
    if (!clientProfile) Object.assign(send, { technical: ['home'], spend: ['home'] });
    if (facts.homeDmOwner && operators[oldHome.id]?.includes(facts.homeDmOwner)) send.operator_question = ['home'];
    if (clientProfile) {
      record.settings_hold = {
        source: oldHome.id, home: String(oldHome.chat_id), channel_wide: config.channels[oldHome.id].isolate_chats === false,
        shared: channels.flatMap(([name, entry]) => Array.isArray(entry.shared_chats) ? entry.shared_chats.map((id: unknown) => `${name}:${id}`).filter(isChat) : []),
      };
    }
  }
  if (oldHome) send.maintenance = ['home'];
  record.held_questions = facts.heldQuestions ?? [];
  // An empty map and the defaults say nothing, so a config filled with defaults reads the same as the file.
  record.pending_keys = NEW_KEYS.filter(key => {
    const value = config?.[key];
    return isPlainObject(value) ? Object.keys(value).length > 0 : value !== undefined && value !== null && value !== 'summary';
  });

  return { state: 'legacy', operators, groups: {}, grants, chat_grants, routes, send,
    approval_chat: oldLab ? conversationKey(oldLab.id, String(oldLab.chat_id)) : null,
    dashboard_detail: clientProfile ? 'summary' : 'full', skill_actions: {}, record, locked: new Set() };
}

/**
 * The route name of a channel's own home or lab chat. Only this exact name is one, so no other route the lab
 * names is ever picked for it. A channel name that has to be changed to fit, or that ends like one that was, gets a
 * hash, so two never share one.
 */
function pinName(kind: string, channel: string): string {
  const plain = channel.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 40);
  return `${kind}_${plain === channel && !/-[0-9a-f]{12}$/.test(plain) ? plain : `${plain}-${sha256(channel).slice(0, 12)}`}`;
}

/** A channel's own pin, when the route by that name is a chat on that channel. */
function pinOf(routes: Record<string, Route>, kind: string, channel: string): Route | undefined {
  const name = pinName(kind, channel);
  return Object.hasOwn(routes, name) && parseKey(routes[name].to).source === channel ? routes[name] : undefined;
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
  reason?: 'not_admitted' | 'not_alone' | 'not_granted' | 'locked' | 'unknown_action';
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

const legacyMatch = (policy: AccessPolicy, chat: string, action: string) =>
  policy.record.legacy_matches.find(row => row.chat === chat && row.action === action)?.match;

type ChatRule = { chat: string; list: string[] | null };

/** The rule of one chat: `null` for a list that cannot be read, `undefined` when it has none. */
function ruleAt(policy: AccessPolicy, chat: string, action: string): ChatRule | undefined {
  if (policy.locked.has(`${chat} ${action}`)) return { chat, list: null };
  const rules = policy.chat_grants[chat];
  return rules && Object.hasOwn(rules, action) ? { chat, list: rules[action] } : undefined;
}

/** The first chat rule that covers the actor: a converted rule by its own matcher, then this conversation, then its public parent. */
function chatRule(policy: AccessPolicy, actor: Place, action: string): ChatRule | undefined {
  const own = legacyMatch(policy, actor.conversation, action) ? undefined : ruleAt(policy, actor.conversation, action);
  if (own) return own;
  const converted = policy.record.legacy_matches
    .filter(row => row.action === action && (row.match === 'key' ? coversChat(row.chat, actor.conversation) : row.chat === conversationKey(actor.source, actor.chatId)))
    .sort((a, b) => b.chat.length - a.chat.length)
    .map(row => ruleAt(policy, row.chat, action)).find(Boolean);
  if (converted) return converted;
  const parents = [baseChat(actor.conversation), ...(actor.parent.status === 'public' ? [actor.parent.key] : [])];
  return parents.filter(chat => chat !== actor.conversation && !legacyMatch(policy, chat, action))
    .map(chat => ruleAt(policy, chat, action)).find(Boolean);
}

/** Rules that may only narrow: those of a private thread's parent, or of any chat this unresolved thread could belong to. */
function narrowingRules(policy: AccessPolicy, actor: Place, action: string): ChatRule[] {
  const { parent } = actor;
  if (parent.status !== 'private' && parent.status !== 'unresolved') return [];
  const chats = parent.status === 'private' ? [parent.key]
    : [...new Set([...Object.keys(policy.chat_grants), ...[...policy.locked].filter(key => key.includes(' ')).map(key => key.split(' ')[0])])]
      .filter(chat => parseKey(chat).source === actor.source);
  return chats.filter(chat => !legacyMatch(policy, chat, action)).flatMap(chat => ruleAt(policy, chat, action) ?? []);
}

function includes(policy: AccessPolicy, config: Json, actor: Sender, list: string[]): boolean {
  if (list.includes('members')) return true;
  const id = actor.verified;
  if (id === null || membersOnly(config, actor.source)) return false;
  const person = `${actor.source}:${id}`;
  return list.some(item => item === 'operators' ? policy.operators[actor.source]?.includes(id) === true
    : item.includes(':') ? item === person : policy.groups[item]?.includes(person) === true);
}

/** Whether the sender is one of the channel's operators, and the lab's own groups that name them. */
export function standingOf(config: Json, policy: AccessPolicy, actor: Pick<Sender, 'source' | 'verified'>): { operator: boolean; groups: string[] } {
  const { source, verified } = actor;
  if (verified === null || membersOnly(config, source)) return { operator: false, groups: [] };
  return { operator: policy.operators[source]?.includes(verified) === true,
    groups: Object.keys(policy.groups).filter(name => policy.groups[name].includes(`${source}:${verified}`)) };
}

const defaultList = (action: string, local: boolean): string[] | undefined => {
  if (action.startsWith('command:') || action.startsWith('skill:')) return ['operators'];
  const def = local && LOCAL_COMMANDS.has(action) ? 'members' : ACTIONS.get(action);
  return def === undefined ? undefined : def === 'nobody' ? [] : [def];
};

/** What a members-only channel can still open to its members: commands, the lab's own actions and what any member may do. */
const openToMembers = (action: string): boolean =>
  action.includes(':') || BUILT_IN_COMMANDS.has(action) || ACTIONS.get(action) === 'members';

const registered = (config: Json, policy: AccessPolicy, action: string): boolean =>
  action.startsWith('command:') ? isPlainObject(config?.chat_commands) && Object.hasOwn(config.chat_commands, action.slice(8)) && isActionName(action)
    : action.startsWith('skill:') ? Object.values(policy.skill_actions).includes(action.slice(6)) : ACTIONS.has(action);

/**
 * The rule for `action` in one place. Each of `lists` must include the actor; null means only the host does it.
 * `local` is a command acting on the thread's own worker or helper.
 */
export function ruleFor(config: Json, policy: AccessPolicy, place: Place, action: string, local = false): { lists: string[][] | null; source: Verdict['source'] } {
  const fallback = defaultList(action, local);
  if (!fallback || !registered(config, policy, action) || policy.locked.has(action)
    || (policy.state === 'damaged' && !fallback.includes('members'))) return { lists: null, source: 'none' };
  const own = Object.hasOwn(policy.grants, action);
  const agentList = own ? policy.grants[action] : fallback;
  const chat = chatRule(policy, place, action);
  const narrowing = narrowingRules(policy, place, action);
  if (chat?.list === null || narrowing.some(rule => rule.list === null)) return { lists: null, source: 'none' };
  // One chat's rule cannot hand out an agent-wide right, only take it away there.
  const lists = [...(AGENT_WIDE.has(action) && chat ? [agentList, chat.list] : [chat?.list ?? agentList]), ...narrowing.map(rule => rule.list!)];
  return { lists: membersOnly(config, place.source) && !openToMembers(action) ? lists.map(list => list.filter(item => item !== 'members')) : lists, source: chat ? 'chat' : own ? 'agent' : 'default' };
}

/** May `actor` do `action`? The owner at the host always may. The caller still applies its ownership, approval and review checks. */
export function may(config: Json, policy: AccessPolicy, actor: Actor, action: string, { local = false }: { local?: boolean } = {}): Verdict {
  if (actor === 'host') return { allowed: true, source: 'host', who: [] };
  if (!admitted(config, actor.source, actor.user)) return { allowed: false, source: 'none', reason: 'not_admitted', who: [] };
  if (!registered(config, policy, action)) return { allowed: false, source: 'none', reason: 'unknown_action', who: ['host'] };
  const { lists, source } = ruleFor(config, policy, actor, action, local);
  if (lists === null) return { allowed: false, source, reason: 'locked', who: ['host'] };
  const failed = lists.find(list => !includes(policy, config, actor, list));
  if (failed) {
    const groups = failed.filter(item => !item.includes(':'));
    return { allowed: false, source, reason: 'not_granted', who: groups.length ? groups : failed.length ? ['named_people'] : ['host'] };
  }
  return actor.alone ? { allowed: true, source, who: [] } : { allowed: false, source, reason: 'not_alone', who: [] };
}

/** Who a refused action is open to, in words the model passes on. Never a person's name. */
export const openToWords = (who: string[]): string => who.includes('host') ? 'only the owner can do it, on the host'
  : who.includes('named_people') ? 'it is open only to people the lab named'
  : who.length ? `it is open only to ${who.join(', ')}` : 'it is not open to this sender';

// --- Destinations -----------------------------------------------------------------------------

/** Whether the agent may start a message on this route's channel. */
function routeOpen(config: Json, route: Route): boolean {
  const { source } = parseKey(route.to);
  const entry = config?.channels?.[source];
  return isDict(entry) && entry.enabled !== false && !membersOnly(config, source)
    && !(route.private !== true && Array.isArray(entry.allowed_users) && entry.allowed_users.length === 0);
}

/**
 * The chat a route names, or null for the host. `home` and `lab` stand for one chat each: when the chosen
 * one's channel is off, another channel's own pin (`home_<channel>`) takes its place, the primary channel's first.
 */
export function routeTarget(config: Json, policy: AccessPolicy, name: string): Route | null {
  if (name === 'host') return null;
  const direct = Object.hasOwn(policy.routes, name) ? policy.routes[name] : undefined;
  if (direct && routeOpen(config, direct)) return direct;
  if (name !== 'home' && name !== 'lab') return null;
  const primary = config?.channels?.primary;
  const pins = channelsOf(config).map(([channel]) => channel).sort((a, b) => Number(b === primary) - Number(a === primary))
    .flatMap(channel => pinOf(policy.routes, name, channel) ?? []);
  return pins.find(route => routeOpen(config, route)) ?? null;
}

/**
 * A write that picks another primary channel moves `home` and `lab` to that channel's own pin, and keeps the
 * chat each had as its channel's pin. A route the same write sets, or a primary with no pin, changes nothing.
 * When the lab already uses that pin's name for another chat, the route stays where it was (`heldRoutes` says so).
 */
export function followPrimary(before: Json, after: Json): Json {
  const primary = after?.channels?.primary;
  if (!readAccessRecord(after) || typeof primary !== 'string' || before?.channels?.primary === primary) return after;
  const { routes } = accessPolicy(after);
  const next: Record<string, Json> = { ...after.routes };
  for (const kind of ['home', 'lab']) {
    const pin = pinOf(routes, kind, primary);
    const old = Object.hasOwn(routes, kind) ? routes[kind] : undefined;
    const from = old && parseKey(old.to).source;
    if (!pin || from === primary || !routeOpen(after, pin) || !isDeepStrictEqual(before?.routes?.[kind], after.routes[kind])) continue;
    if (from && old) {
      if (pinTaken(after, pinName(kind, from), old)) continue;
      next[pinName(kind, from)] = old;
    }
    next[kind] = pin;
  }
  return isDeepStrictEqual(next, after.routes) ? after : { ...after, routes: next };
}

/** Whether the lab uses this route name for something other than `chat`. A name only `send` mentions counts. */
const pinTaken = (config: Json, name: string, chat: Route): boolean =>
  Object.hasOwn(config.routes, name) ? !isDeepStrictEqual(accessPolicy(config).routes[name], chat)
    : Object.values(isPlainObject(config.send) ? config.send : {}).some(names => Array.isArray(names) && names.includes(name));

/** `home` and `lab` routes a change of primary channel cannot move, because the name that would keep their chat is taken. */
export function heldRoutes(config: Json, policy: AccessPolicy): { route: string; to: string; primary: string; taken: string }[] {
  const primary = config?.channels?.primary;
  if (policy.state !== 'configured' || typeof primary !== 'string') return [];
  return ['home', 'lab'].flatMap(route => {
    const chat = Object.hasOwn(policy.routes, route) ? policy.routes[route] : undefined;
    const from = chat && parseKey(chat.to).source;
    const pin = pinOf(policy.routes, route, primary);
    if (!chat || !from || from === primary || !pin || !routeOpen(config, pin)) return [];
    const taken = pinName(route, from);
    return pinTaken(config, taken, chat) ? [{ route, to: chat.to, primary, taken }] : [];
  });
}

/** The chats where the agent's admin questions are asked, which are also where they are answered: a location, never a right. */
export function questionChats(config: Json, policy: AccessPolicy): string[] {
  return [...new Set([...pinnedChats(config, policy, 'lab'),
    ...routesFor(policy, 'operator_question').flatMap(name => routeTarget(config, policy, name)?.to ?? [])])]
    .filter(chat => !membersOnly(config, parseKey(chat).source));
}

/** Is this conversation one where an admin question may be answered: a question chat, a home chat, or a thread of one? */
export const decidesHere = (config: Json, policy: AccessPolicy, conversation: string): boolean =>
  !membersOnly(config, parseKey(conversation).source)
    && [...questionChats(config, policy), ...pinnedChats(config, policy, 'home')].some(chat => coversChat(chat, conversation));

/** `home` or `lab`, and each channel's own pin of it. */
const pinnedChats = (config: Json, policy: AccessPolicy, kind: 'home' | 'lab'): string[] =>
  [Object.hasOwn(policy.routes, kind) ? policy.routes[kind] : undefined, ...channelsOf(config).map(([name]) => pinOf(policy.routes, kind, name))]
    .flatMap(route => route?.to ?? []);

/** The chat the agent's own briefings go to when nothing else owns them. */
export const homeRoute = (config: Json, policy: AccessPolicy = accessPolicy(config)): Route | null => routeTarget(config, policy, 'home');

/** A channel's own lab chat, when the agent may write there. */
export function labOf(config: Json, policy: AccessPolicy, channel: string): Route | null {
  const main = channelChat(policy, 'lab', channel);
  return main && routeOpen(config, main) ? main : null;
}

/** A channel's own home or lab chat as saved, whether or not the agent may write there now. */
export const channelChat = (policy: AccessPolicy, kind: 'home' | 'lab', channel: string): Route | undefined =>
  Object.hasOwn(policy.routes, kind) && parseKey(policy.routes[kind].to).source === channel ? policy.routes[kind] : pinOf(policy.routes, kind, channel);

/** Why a chat cannot be this channel's home. Only `pinned` gives way to an explicit choice. */
export type HomeBlock = 'pinned' | 'lab_chat' | 'members_only' | 'name_taken' | 'locked' | 'invalid_chat';

/** Where this channel's home chat is saved: `home` unless another channel's chat holds it, then the channel's own pin. */
const homeName = (config: Json, policy: AccessPolicy, channel: string): string =>
  !Object.hasOwn(config.routes ?? {}, 'home') || parseKey(policy.routes.home?.to ?? '').source === channel ? 'home' : pinName('home', channel);

/** Why the first chat seen on a channel does not become its home, or null when it does. */
export function homeBlock(config: Json, channel: string, id: string): HomeBlock | null {
  if (membersOnly(config, channel)) return 'members_only';
  const policy = accessPolicy(config);
  const chat = conversationKey(channel, id);
  if (channelChat(policy, 'home', channel)) return 'pinned';
  if (!isChat(chat)) return 'invalid_chat';
  if (channelChat(policy, 'lab', channel)?.to === chat || privateChat(policy, chat)) return 'lab_chat';
  if (policy.state === 'legacy') return null;
  // Routes the owner has not adopted, or that cannot be read, are never written over.
  if (policy.state === 'damaged' || policy.record.pending_keys.includes('routes')
    || (config.routes !== undefined && !isPlainObject(config.routes))
    || (Object.hasOwn(config.routes ?? {}, 'home') && !policy.routes.home)) return 'locked';
  const name = homeName(config, policy, channel);
  return name !== 'home' && pinTaken({ ...config, routes: config.routes ?? {} }, name, { to: chat }) ? 'name_taken' : null;
}

/**
 * Saves a channel's home chat in place, and says why when it cannot. The first one saved is the agent's home; a chat on
 * another channel after that is that channel's own pin, used while the home channel is off. `moved` is an explicit new choice.
 */
export function setHome(config: Json, channel: string, id: string, { moved = false }: { moved?: boolean } = {}): HomeBlock | null {
  const policy = accessPolicy(config);
  const old = moved ? channelChat(policy, 'home', channel) : undefined;
  const name = old && Object.keys(policy.routes).find(key => policy.routes[key] === old);
  // Judged as if the chat being replaced were not there.
  const block = homeBlock(old ? withoutHome(config, policy, channel, name!) : config, channel, id);
  if (block && !(old && block === 'name_taken')) return block;
  if (policy.state === 'legacy') config.channels[channel].default_chat_id = id;
  else config.routes = { ...config.routes, [name ?? homeName(config, policy, channel)]: { to: conversationKey(channel, id) } };
  return null;
}

function withoutHome(config: Json, policy: AccessPolicy, channel: string, name: string): Json {
  if (policy.state === 'legacy') return { ...config, channels: { ...config.channels, [channel]: { ...config.channels[channel], default_chat_id: null } } };
  const { [name]: _, ...routes } = config.routes;
  return { ...config, routes };
}

/** The private chat a conversation is in, if any: one route calling a chat private is enough, whatever other routes say. */
export const privateChat = (policy: AccessPolicy, conversation: string): string | undefined =>
  Object.values(policy.routes).find(route => route.private === true && coversChat(route.to, conversation))?.to;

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

/** Problems in the access and delivery keys, for `validate-config`. */
export function accessProblems(config: Json): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (readAccessRecord(config) === null) errors.push(`chat_commands.${ACCESS_RECORD}: damaged; the owner restores it on the host`);
  const map = (key: string): [string, Json][] => isPlainObject(config[key]) ? Object.entries(config[key]) : [];
  const channelKnown = (key: string, at: string) => {
    const { source } = parseKey(key);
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
      if (!isActionName(action)) errors.push(`${at}.${action}: unknown action`);
      else if (action.startsWith('command:') && !Object.hasOwn(config.chat_commands ?? {}, action.slice(8))) warnings.push(`${at}.${action}: no such command`);
      if (!Array.isArray(list)) { errors.push(`${at}.${action}: must be an array`); continue; }
      for (const item of list) {
        if (item === 'members' || item === 'operators') continue;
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
    if (!isPlainObject(route) || !isChat(route.to) || Object.keys(route).some(key => key !== 'to' && key !== 'private')
      || (route.private !== undefined && typeof route.private !== 'boolean')) {
      errors.push(`routes.${name}: expected {"to": "<channel>:<chat id>", "private": true or false}`);
    } else channelKnown(route.to, `routes.${name}`);
  }
  // Shared with every chat and private cannot both hold.
  const apart = map('routes').map(([, route]) => route).filter(route => isPlainObject(route) && route.private === true && isChat(route.to));
  for (const [name, entry] of channelsOf(config)) {
    for (const id of Array.isArray(entry.shared_chats) ? entry.shared_chats : []) {
      if (apart.some(route => coversChat(route.to, conversationKey(name, String(id))))) errors.push(`channels.${name}.shared_chats: ${JSON.stringify(id)} is a chat a route calls private`);
    }
  }
  for (const [kind, names] of map('send')) {
    if (!NAME.test(kind)) errors.push(`send.${kind}: invalid name`);
    if (!strings(names)) errors.push(`send.${kind}: expected an array of route names`);
    else for (const name of names) if (!routes.has(name)) errors.push(`send.${kind}: no route named ${JSON.stringify(name)}`);
  }
  if (typeof config.approval_chat === 'string' && !isChat(config.approval_chat)) errors.push('approval_chat: expected a conversation key or null');
  const handlers = new Set<string>();
  for (const [script, action] of map('skill_actions')) {
    if (!SCRIPT_PATH.test(script)) errors.push(`skill_actions.${script}: must be a project-relative path`);
    if (typeof action !== 'string' || !NAME.test(action)) errors.push(`skill_actions.${script}: expected an action name`);
    else if (handlers.has(action)) errors.push(`skill_actions.${script}: "${action}" already has a script`);
    else handlers.add(action);
  }
  return { errors, warnings };
}
