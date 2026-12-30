// The one-time move from the old access settings to the lab's own (`lib/access.ts`). Only the upgrade runs it, as
// `settings-edit .hermit/config.json migrate lab-access`. It moves what has one clear new form and never widens a
// right or a chat's reach; anything else keeps the new default and goes on the list the upgrade tells the lab about.

import fs from 'node:fs';
import path from 'node:path';
import { ACCESS_KEYS, ACCESS_MARK, ACTIONS, commandAction, isActionName, isChat, isConverted, isPerson, OLD_CHANNEL_KEYS } from './access';
import { isDict, iterChannelConfigs } from './channel-config';
import { directPerson, lookupChat } from './channel-chats';
import { readJson } from './cli';
import { isPlainObject } from './config-read';
import { isKey } from './conversation-key';
import { writeFileAtomic } from './md-write';
import { RECORD_FILE as ONE_BEHAVIOR_RECORD } from './one-behavior-migrate';

type Json = any;

export const BACKUP_FILE = 'state/config-before-access-upgrade.json';
export const REPORT_FILE = 'state/access-upgrade.json';
export const HOST_COMMANDS_RECORD = 'state/host-commands-upgrade.json';
/** The host commands earlier releases seeded as prompts. A rule added later was never asked about, so its absence says nothing. */
export const ASKED_COMMANDS = ['Bash(docker *)', 'Bash(kubectl *)', 'Bash(ssh *)', 'Bash(git push origin main*)', 'Bash(*--no-verify*)',
  'Bash(git push --force*)', 'Bash(git reset --hard*)', 'Bash(npm publish*)'];

export type AccessUpgradeReport = {
  /** Chats that could search everything the agent keeps, and still can. */
  'search:everything': string[];
  /** Old settings with no clear new form, by the name they had. The backup holds the whole old config. */
  not_carried: { setting: string; value?: unknown }[];
};

const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

/** Converts `config` in place. `directPersonOf` proves whose private chat a chat is, or null. */
export function convertAccess(config: Json, directPersonOf: (source: string, chat: string) => string | null): AccessUpgradeReport | undefined {
  if (isConverted(config)) return;
  if (Array.isArray(config.chat_commands)) throw new Error('chat_commands_not_migrated');
  const report: AccessUpgradeReport = { 'search:everything': [], not_carried: [] };
  const left = (setting: string, value?: unknown) => { report.not_carried.push({ setting, ...(value === undefined ? {} : { value }) }); };
  const client = config.operator_profile === 'non-technical';

  // Older versions did not protect these names, so whatever stands there was not approved as an access setting.
  for (const key of [...ACCESS_KEYS, 'approval_chat']) {
    const value = config[key];
    if (value !== undefined && value !== null && !(isPlainObject(value) && !Object.keys(value).length)) left(key, value);
    delete config[key];
  }
  const grants: Record<string, string[]> = {};
  const chatGrants: Record<string, Record<string, string[]>> = {};
  const give = (chat: string, action: string, list: string[]) => { (chatGrants[chat] ??= {})[action] = list; };
  const routes: Record<string, Json> = {};
  const send: Record<string, string[]> = {};

  const channels = [...iterChannelConfigs(config)].filter(([name, entry]) => name !== 'primary' && isDict(entry)) as [string, Json][];
  /** The chat a channel's old pin names. An id no route can hold goes on the list. */
  const chatOf = (name: string, entry: Json, key: string): string | null => {
    const id = entry[key];
    if (id === undefined || id === null || id === '' || entry.members_only === true) return null;
    // An id written as a number never gave its chat the search or messages a route does.
    if (typeof id === 'string' && isChat(`${name}:${id}`)) return `${name}:${id}`;
    left(`channels.${name}.${key}`, id);
    return null;
  };
  const chats = channels.map(([name, entry]) => ({ name, entry, home: chatOf(name, entry, 'default_chat_id'), lab: chatOf(name, entry, 'maintainer_channel_id') }));
  // The primary channel's chat first, then config order, among those the agent wrote to.
  const primary = config.channels?.primary;
  const main = (kind: 'home' | 'lab') => [...chats].sort((a, b) => Number(b.name === primary) - Number(a.name === primary))
    .find(row => row[kind] && row.entry.enabled !== false && (kind === 'lab' || row.entry.allowed_users?.length !== 0));
  const [mainHome, mainLab] = [main('home'), main('lab')];
  // One home and one lab chat. With every channel off the first still holds, for when it is on again.
  const kept = (kind: 'home' | 'lab') => (kind === 'home' ? mainHome : mainLab) ?? chats.find(row => row[kind] && row.entry.enabled === false);
  for (const [kind, key] of [['home', 'default_chat_id'], ['lab', 'maintainer_channel_id']] as const) {
    const row = kept(kind);
    if (row) routes[kind] = { to: row[kind] };
    for (const other of chats) if (other[kind] && other !== row) left(`channels.${other.name}.${key}`, other.entry[key]);
  }

  /** Home chats whose members controlled the agent only by being there. */
  const openHomes: string[] = [];
  for (const row of chats) {
    const { name, entry, home, lab } = row;
    for (const chat of new Set([lab, client ? null : home])) {
      if (!chat) continue;
      give(chat, 'search:everything', ['members']);
      report['search:everything'].push(chat);
    }
    if (entry.members_only !== true && entry.operators === undefined) {
      const first = ids(entry.allowed_users)[0];
      if (first && !client) entry.operators = [first];
      else {
        if (first || home || lab) left(`channels.${name}.operators`, first);
        if (home && !Array.isArray(entry.allowed_users)) openHomes.push(home);
      }
    }
    // Any member may accept an offer unless a rule says otherwise, so who could not before still cannot.
    if (home && home !== lab && entry.proposal_deciders !== undefined) {
      give(home, 'answer:proposals', ['operators', ...ids(entry.proposal_deciders).map(id => `${name}:${id}`).filter(isPerson)]);
    }
    if (lab && (entry.operators !== undefined || Array.isArray(entry.allowed_users))) give(lab, 'answer:proposals', ['operators']);
    // Nobody ran the agent from a members-only channel. The people its list already names do now, so the lab hears it.
    if (entry.members_only === true && ids(entry.operators).length) left(`channels.${name}.members_only`, true);
    for (const key of OLD_CHANNEL_KEYS) delete entry[key];
  }

  const commands: Record<string, Json> = isPlainObject(config.chat_commands) ? config.chat_commands : {};
  const forOperators = (name: string): boolean => {
    const entry = commands[name];
    return entry?.enabled !== false && (entry?.allow === undefined ? ACTIONS.get(commandAction(name)) !== 'members' : ids(entry.allow).includes('operators'));
  };
  for (const home of openHomes) for (const name of ['pause', 'stop', 'resume']) if (forOperators(name)) give(home, commandAction(name), ['members']);
  for (const [name, entry] of Object.entries(commands)) {
    if (!isPlainObject(entry) || name === ACCESS_MARK) continue;
    const action = commandAction(name);
    if (openHomes.length && action.startsWith('command:') && forOperators(name)) left(`chat_commands.${name}`);
    // A command with a name that cannot be used does not run, whatever its list says.
    if (!isActionName(action)) {
      left(`chat_commands.${name}.allow`, entry.allow);
      delete entry.allow;
      continue;
    }
    if (entry.allow === undefined) continue;
    grants[action] = [];
    for (const item of Array.isArray(entry.allow) ? entry.allow : []) {
      if (item === 'operators' || item === 'members') grants[action].push(item);
      // The old lists never matched an id with a colon in it.
      else if (typeof item === 'string' && /^user:[\w-]+:[^\s:<>]+$/.test(item)) grants[action].push(item.slice(5));
      // A chat's rule stands alone there, and everyone admitted in it could run the command.
      else if (typeof item === 'string' && item.startsWith('chat:') && isKey(item.slice(5)) && isChat(item.slice(5))) give(item.slice(5), action, ['members']);
      else left(`chat_commands.${name}.allow`, item);
    }
    delete entry.allow;
  }
  if (commands['permission-mode']?.enabled !== false && !grants['security:permission-mode']) left('chat_commands.permission-mode');

  // Sign-in requests went to the home chat, whoever was in it. They stay in chat only when that is also the lab's own.
  if (mainLab && mainLab.lab === mainHome?.home) send.agent_login = ['lab'];
  else if (mainHome) left('send.agent_login');
  if (mainLab) Object.assign(send, { technical: ['lab'], spend: ['lab'], operator_question: ['lab'] });
  else if (mainHome) {
    if (!client) Object.assign(send, { technical: ['home'], spend: ['home'] });
    // A question may be about another chat's work, so it stays in a home chat only when that is one operator's own.
    const id = mainHome.home!.slice(mainHome.name.length + 1);
    const person = client ? null : directPersonOf(mainHome.name, id);
    if (person !== null && ids(mainHome.entry.operators).includes(person)) send.operator_question = ['home'];
    else left('send.operator_question');
  }
  if (mainHome) send.maintenance = ['home'];
  if (client) grants['detail:costs'] = [];
  else config.dashboard_detail = 'full';
  // Read and removed by the next step, `migrate one-behavior`.
  if (mainLab) config.approval_chat = mainLab.lab;
  delete config.operator_profile;

  for (const [key, value] of Object.entries({ grants, chat_grants: chatGrants, routes, send })) if (Object.keys(value).length) config[key] = value;
  config.chat_commands = { ...commands, [ACCESS_MARK]: 1 };
  return report;
}

/** Before the config changes: ask the channel whose chat the home chat is, keep the old config, and write the list. */
export async function prepareAccessUpgrade(dir: string): Promise<void> {
  const old = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
  const config = JSON.parse(old);
  if (isConverted(config)) return;
  const home = config.channels?.discord?.default_chat_id;
  if (typeof home === 'string' && home) await lookupChat(dir, config, home, Date.now());
  const report = convertAccess(config, (source, chat) => directPerson(dir, source, chat));
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  writeFileAtomic(path.join(dir, BACKUP_FILE), old, 0o600, { enforceMode: true });
  writeFileAtomic(path.join(dir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
  // The steps after this one run only once the config has moved. A record of theirs is from an upgrade the agent went
  // back from, and would make them do nothing. What `host-commands` opened then stays the most it may open now, because
  // the old permission rules may not have been put back.
  fs.rmSync(path.join(dir, ONE_BEHAVIOR_RECORD), { force: true });
  const record = path.join(dir, HOST_COMMANDS_RECORD);
  if (!fs.existsSync(record)) return;
  const earlier = readJson(record);
  writeFileAtomic(record, JSON.stringify({ earlier_opened: earlier?.earlier_opened ?? earlier?.opened ?? [] }, null, 2) + '\n');
}
