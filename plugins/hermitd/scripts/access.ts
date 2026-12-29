#!/usr/bin/env bun
// Who may do what in chat and where the agent's own messages go. All but `run` only read.
//   access <hermit-dir> show <conversation>   each rule in force there, where it comes from, and who a list names but the channel does not admit
//   access <hermit-dir> show <conversation> <right|!command> [<channel>:<user id>]   whether that person may, or who may, and which rule says so
//   access <hermit-dir> routes                each kind of message and the chats it reaches
//   access <hermit-dir> people [--table]      everyone the settings name, each list they are on, and what could not be read
//   access <hermit-dir> run <action> [args]   the reviewed script the lab registered for one of its own actions
// `lib/access.ts` decides. `run` takes no identity: settings-gate.ts checks who asked before the call starts.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ACTIONS, accessPolicy, admitted, commandAction, commandRight, hostRules, isChat, isPerson, may, openTo, registered, routesFor, routeTarget, ruleFor, SEND_KINDS, toolGrants, type AccessPolicy, type Place } from './lib/access';
import { parentChat } from './lib/channel-chats';
import { pinStateDirOrExit } from './lib/cc-compat';
import { failJson, isHelp, printJson, printUsage } from './lib/cli';
import { peopleTable, readPeople } from './lib/access-people';
import { chatCommands, enabledAddedCommands } from './lib/chat-commands';
import { readSettledConfig } from './lib/config-read';
import { parseKey } from './lib/conversation-key';
import { pinKey, pinState } from './lib/script-pins';

type Json = any;

async function show(dir: string, key: string, asked?: string, person?: string): Promise<Json> {
  if (!isChat(key)) throw new Error('invalid_key');
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  const { source, chat } = parseKey(key);
  if (!config.channels?.[source]) return { status: 'none', reason: 'no_channel' };
  const place: Place = { source, conversation: key, chatId: chat, parent: await parentChat(dir, config, source, chat, { cacheResult: false }) };
  const off = Object.entries(chatCommands(config)).filter(([, entry]) => entry?.enabled === false).map(([name]) => name);
  const closed = new Set(off.map(commandAction));
  if (asked !== undefined) return showOne(config, policy, place, commandRight(asked), { person, off: asked.startsWith('!') && closed.has(commandRight(asked)) });
  const actions = [...[...new Set([...ACTIONS.keys(), ...hostRules(policy), ...toolGrants(policy)])].filter(action => !closed.has(action)), ...enabledAddedCommands(config).map(([name]) => `command:${name}`), ...new Set(Object.values(policy.skill_actions).map(name => `skill:${name}`))];
  const rows = new Map<string, { who: string[]; from: string; actions: string[] }>();
  const people = new Set<string>();
  for (const action of actions) {
    const { lists, source: from } = ruleFor(config, policy, place, action);
    // Everyone in every list; a list that opens it to members leaves the narrower ones to say who.
    const narrow = lists.filter(list => !list.includes('members'));
    const who = narrow.length === 0 ? ['members'] : narrow.some(list => !list.length) ? ['host']
      : narrow.length === 1 ? narrow[0] : [narrow.map(list => list.join(' or ')).join(' and ')];
    for (const item of narrow.flat()) {
      if (item === 'operators') policy.operators[source]?.forEach(id => people.add(`${source}:${id}`));
      else for (const person of item.includes(':') ? [item] : policy.groups[item] ?? []) people.add(person);
    }
    const id = `${from} ${JSON.stringify(who)}`;
    if (!rows.has(id)) rows.set(id, { who, from, actions: [] });
    rows.get(id)!.actions.push(action);
  }
  const here = [...people].filter(person => parseKey(person).source === source);
  const excluded = here.filter(person => !admitted(config, source, person.slice(source.length + 1)));
  return {
    conversation: key, state: policy.state,
    ...(place.parent.status === 'none' ? {} : { thread_of: 'key' in place.parent ? place.parent.key : 'unknown' }),
    operators: policy.operators[source]?.length ?? 0,
    groups: Object.fromEntries(Object.entries(policy.groups).map(([name, list]) => [name, list.length])),
    rules: [...rows.values()],
    ...(off.length ? { commands_off: off } : {}),
    ...(excluded.length ? { not_admitted: excluded } : {}),
  };
}

/** Who holds one right here, and whether `person` does. Names groups only, never another person. `open_to` has more than one entry in a thread whose parent chat narrows the right: each of them has to be met. */
function showOne(config: Json, policy: AccessPolicy, place: Place, right: string, { person, off }: { person?: string; off: boolean }): Json {
  const { source, conversation } = place;
  if (!registered(config, policy, right)) return { status: 'none', reason: 'unknown_right', rights: [...ACTIONS.keys()] };
  if (person !== undefined && (!isPerson(person) || parseKey(person).source !== source)) throw new Error('invalid_person');
  const user = person === undefined ? null : person.slice(source.length + 1);
  const actor = { ...place, user, verified: user, alone: true };
  const verdict = may(config, policy, actor, right);
  const { lists, keys, source: from } = ruleFor(config, policy, place, right);
  const rule = (person === undefined ? null : verdict.rule) ?? keys[0] ?? 'default';
  // `!clear`, `!model` and `!effort` act on the task there, not on the agent.
  const inTask = ruleFor(config, policy, place, right, true).lists;
  return {
    conversation, right,
    ...(off ? { command_off: true } : {}),
    ...(person === undefined ? {} : { person, allowed: verdict.allowed && !off, ...(verdict.reason ? { reason: verdict.reason } : {}) }),
    // In a thread of an unknown chat the rule can be any chat's, and that one is not this reader's to see.
    from, rule: place.parent.status === 'unresolved' && keys.indexOf(rule) > 0 ? 'chat_grants' : rule,
    open_to: lists.map(list => openTo(policy, source, list)),
    ...(isDeepStrictEqual(inTask, lists) ? {} : { in_task_thread_open_to: inTask.map(list => openTo(policy, source, list)) }),
  };
}

function routes(dir: string): Json {
  const config = readSettledConfig(dir);
  const policy = accessPolicy(config);
  const kinds = [...new Set([...SEND_KINDS.keys(), ...Object.keys(policy.send)])];
  return {
    state: policy.state,
    sends: Object.fromEntries(kinds.map(kind => [kind, routesFor(policy, kind).map(name => {
      const target = routeTarget(config, policy, name);
      return { route: name, to: target?.to ?? 'host' };
    })])),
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
  'access <hermit-dir> show <conversation> <right|!command> [<channel>:<user id>]   whether that person may, or who may, and which rule says so',
  'access <hermit-dir> routes   where each kind of message goes',
  'access <hermit-dir> people [--table]   everyone the settings name and each list they are on, as JSON or a Markdown table',
  'access <hermit-dir> run <action> [args]   run the reviewed script of a lab action',
];

if (import.meta.main) {
  if (isHelp(process.argv[2])) { printUsage(USAGE); process.exit(0); }
  const [dir, verb, key, ...rest] = process.argv.slice(2);
  try {
    if (dir && verb === 'show' && key && rest.length <= 2) printJson(await show(dir, key, ...rest));
    else if (dir && verb === 'routes') printJson(routes(dir));
    else if (dir && verb === 'people' && !rest.length && (key === undefined || key === '--table')) {
      const people = readPeople(dir);
      if (key) console.log(peopleTable(people)); else printJson(people);
    } else if (dir && verb === 'run' && key) run(pinStateDirOrExit(dir), key, rest);
    else throw new Error('usage');
  } catch (error) { failJson(error); }
}
