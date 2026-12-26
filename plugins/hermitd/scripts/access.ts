#!/usr/bin/env bun
// Who may do what in chat and where the agent's own messages go. All but `run` only read.
//   access <hermit-dir> show <conversation>   each rule in force there, where it comes from, and who a list names but the channel does not admit
//   access <hermit-dir> routes                each kind of message and the chats it reaches
//   access <hermit-dir> run <action> [args]   the reviewed script the lab registered for one of its own actions
// `lib/access.ts` decides. `run` takes no identity: settings-gate.ts checks who asked before the call starts.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { ACTIONS, accessPolicy, admitted, commandAction, heldRoutes, isChat, membersOnly, routesFor, routeTarget, ruleFor, SEND_KINDS, type AccessPolicy, type Place } from './lib/access';
import { parentChat } from './lib/channel-chats';
import { pinStateDirOrExit } from './lib/cc-compat';
import { failJson, isHelp, printJson, printUsage } from './lib/cli';
import { chatCommands, enabledAddedCommands } from './lib/chat-commands';
import { readSettledConfig } from './lib/config-read';
import { parseKey } from './lib/conversation-key';
import { pinKey, pinState } from './lib/script-pins';

type Json = any;

/** What the config is running on, when it is not simply the lab's own keys. */
function standing(policy: AccessPolicy) {
  return {
    state: policy.state,
    ...(policy.locked.size ? { locked: [...policy.locked] } : {}),
  };
}

async function show(dir: string, key: string): Promise<Json> {
  if (!isChat(key)) throw new Error('invalid_key');
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  const { source, chat } = parseKey(key);
  if (!config.channels?.[source]) return { status: 'none', reason: 'no_channel' };
  const place: Place = { source, conversation: key, chatId: chat, parent: await parentChat(dir, config, source, chat, { cacheResult: false }) };
  const off = Object.entries(chatCommands(config)).filter(([, entry]) => entry?.enabled === false).map(([name]) => name);
  const closed = new Set(off.map(commandAction));
  const actions = [...[...ACTIONS.keys()].filter(action => !closed.has(action)), ...enabledAddedCommands(config).map(([name]) => `command:${name}`), ...new Set(Object.values(policy.skill_actions).map(name => `skill:${name}`))];
  const rows = new Map<string, { who: string[]; from: string; actions: string[] }>();
  const people = new Set<string>();
  for (const action of actions) {
    const { lists, source: from } = ruleFor(config, policy, place, action);
    // Everyone in every list; a list that opens it to members leaves the narrower ones to say who.
    const narrow = lists?.filter(list => !list.includes('members')) ?? [];
    const who = lists === null ? ['host'] : narrow.length === 0 ? ['members'] : narrow.some(list => !list.length) ? ['host']
      : narrow.length === 1 ? narrow[0] : [narrow.map(list => list.join(' or ')).join(' and ')];
    for (const item of narrow.flat()) {
      if (item === 'operators') policy.operators[source]?.forEach(id => people.add(`${source}:${id}`));
      else for (const person of item.includes(':') ? [item] : policy.groups[item] ?? []) people.add(person);
    }
    const id = `${from} ${JSON.stringify(who)}`;
    if (!rows.has(id)) rows.set(id, { who, from: lists === null ? 'locked' : from, actions: [] });
    rows.get(id)!.actions.push(action);
  }
  const here = [...people].filter(person => parseKey(person).source === source);
  const excluded = here.filter(person => !admitted(config, source, person.slice(source.length + 1)));
  return {
    conversation: key, ...standing(policy),
    ...(place.parent.status === 'none' ? {} : { thread_of: 'key' in place.parent ? place.parent.key : 'unknown' }),
    ...(membersOnly(config, source) ? { members_only: true } : {}),
    operators: policy.operators[source]?.length ?? 0,
    groups: Object.fromEntries(Object.entries(policy.groups).map(([name, list]) => [name, list.length])),
    rules: [...rows.values()],
    ...(off.length ? { commands_off: off } : {}),
    ...(excluded.length ? { not_admitted: excluded } : {}),
  };
}

function routes(dir: string): Json {
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  const held = heldRoutes(config, policy);
  const kinds = [...new Set([...SEND_KINDS.keys(), ...Object.keys(policy.send)])];
  return {
    ...standing(policy),
    sends: Object.fromEntries(kinds.map(kind => [kind, routesFor(policy, kind).map(name => {
      const target = routeTarget(config, policy, name);
      return { route: name, to: target?.to ?? 'host', ...(target?.private ? { private: true } : {}) };
    })])),
    ...(held.length ? { not_moved_to_primary: held } : {}),
    approval_chat: policy.approval_chat,
    dashboard_detail: policy.dashboard_detail,
  };
}

/** Runs the script `skill_actions` names for `action`, only while its text is the reviewed one. */
function run(dir: string, action: string, args: string[]): never {
  const { skill_actions } = accessPolicy(readSettledConfig(dir));
  const [script, ...others] = Object.keys(skill_actions).filter(name => skill_actions[name] === action);
  if (!script) throw new Error('unknown_action');
  if (others.length) throw new Error('ambiguous_action');
  const key = pinKey(dir, script);
  if (!key || pinState(dir, key).state !== 'pinned') throw new Error('script_not_reviewed');
  const root = path.dirname(path.resolve(dir));
  const child = spawnSync(path.join(root, key), args, { cwd: root, stdio: 'inherit' });
  if (child.error) throw new Error(`script_failed:${(child.error as NodeJS.ErrnoException).code ?? 'error'}`);
  process.exit(child.status ?? 1);
}

const USAGE = [
  'access <hermit-dir> show <conversation>   each rule in force in that chat and where it comes from',
  'access <hermit-dir> routes   where each kind of message goes',
  'access <hermit-dir> run <action> [args]   run the reviewed script of a lab action',
];

if (import.meta.main) {
  if (isHelp(process.argv[2])) { printUsage(USAGE); process.exit(0); }
  const [dir, verb, key, ...rest] = process.argv.slice(2);
  try {
    if (dir && verb === 'show' && key) printJson(await show(dir, key));
    else if (dir && verb === 'routes') printJson(routes(dir));
    else if (dir && verb === 'run' && key) run(pinStateDirOrExit(dir), key, rest);
    else throw new Error('usage');
  } catch (error) { failJson(error); }
}
