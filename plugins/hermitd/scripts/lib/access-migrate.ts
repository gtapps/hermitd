// The one-time move from the old access settings to the lab's own (`lib/access.ts`). Only the upgrade runs it, as
// `settings-edit .hermit/config.json migrate lab-access`. It moves what has one clear new form and never widens a
// right or a chat's reach; anything else keeps the new default and goes on the list the upgrade tells the lab about.

import fs from 'node:fs';
import path from 'node:path';
import { ACCESS_KEYS, ACCESS_MARK, ACTIONS, commandAction, isActionName, isChat, isConverted, isPerson, pinName } from './access';
import { isDict, iterChannelConfigs } from './channel-config';
import { directPerson, lookupChat } from './channel-chats';
import { isPlainObject } from './config-read';
import { coversChat, isKey } from './conversation-key';
import { writeFileAtomic } from './md-write';

type Json = any;

export const BACKUP_FILE = 'state/config-before-access-upgrade.json';
export const REPORT_FILE = 'state/access-upgrade.json';

export type AccessUpgradeReport = {
  /** Chats that could search everything the agent keeps, and still can. */
  recall_all: string[];
  /** Old settings with no clear new form, by the name they had. The backup holds the whole old config. */
  not_carried: { setting: string; value?: unknown }[];
};

const pin = (value: unknown): string | null => value === undefined || value === null || value === '' ? null : String(value);
const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];

/** Converts `config` in place. `directPersonOf` proves whose private chat a chat is, or null. */
export function convertAccess(config: Json, directPersonOf: (source: string, chat: string) => string | null): AccessUpgradeReport | undefined {
  if (isConverted(config)) return;
  if (Array.isArray(config.chat_commands)) throw new Error('chat_commands_not_migrated');
  const report: AccessUpgradeReport = { recall_all: [], not_carried: [] };
  const left = (setting: string, value?: unknown) => { report.not_carried.push({ setting, ...(value === undefined ? {} : { value }) }); };
  const client = config.operator_profile === 'non-technical';

  // Older versions did not protect these names, so whatever stands there was not approved as an access setting.
  for (const key of ACCESS_KEYS) {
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
    const id = pin(entry[key]);
    if (id === null || entry.members_only === true) return null;
    if (isChat(`${name}:${id}`)) return `${name}:${id}`;
    left(`channels.${name}.${key}`, id);
    return null;
  };
  const chats = channels.map(([name, entry]) => ({ name, entry, home: chatOf(name, entry, 'default_chat_id'), lab: chatOf(name, entry, 'maintainer_channel_id') }));
  // The primary channel's chat first, then config order, among those the agent wrote to.
  const primary = config.channels?.primary;
  const main = (kind: 'home' | 'lab') => [...chats].sort((a, b) => Number(b.name === primary) - Number(a.name === primary))
    .find(row => row[kind] && row.entry.enabled !== false && (kind === 'lab' || row.entry.allowed_users?.length !== 0));
  const [mainHome, mainLab] = [main('home'), main('lab')];
  const shared = new Set(channels.flatMap(([name, entry]) => (Array.isArray(entry.shared_chats) ? entry.shared_chats : []).map((id: unknown) => `${name}:${id}`)));

  /** Home chats whose members controlled the agent only by being there. */
  const openHomes: string[] = [];
  for (const row of chats) {
    const { name, entry, home, lab } = row;
    if (home) routes[row === mainHome ? 'home' : pinName('home', name)] = { to: home };
    if (lab) routes[row === mainLab ? 'lab' : pinName('lab', name)] = { to: lab, ...(shared.has(lab) ? {} : { private: true }) };
    // A thread shared out of a lab chat that was not shared itself: the chat stays private, and so does the thread.
    if (lab && !shared.has(lab) && Array.isArray(entry.shared_chats)) {
      const inside = entry.shared_chats.filter((id: unknown) => coversChat(lab, `${name}:${id}`));
      if (inside.length) {
        entry.shared_chats = entry.shared_chats.filter((id: unknown) => !inside.includes(id));
        for (const id of inside) left(`channels.${name}.shared_chats`, id);
      }
    }
    for (const chat of new Set([lab, client ? null : home])) {
      if (!chat) continue;
      give(chat, 'recall_all', ['members']);
      report.recall_all.push(chat);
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
      give(home, 'offer_chat', ['operators', ...ids(entry.proposal_deciders).map(id => `${name}:${id}`).filter(isPerson)]);
    }
    if (lab && (entry.operators !== undefined || Array.isArray(entry.allowed_users))) give(lab, 'offer_chat', ['operators']);
    // Nobody ran the agent from a members-only channel. The people its list already names do now, so the lab hears it.
    if (entry.members_only === true && ids(entry.operators).length) left(`channels.${name}.members_only`, true);
    for (const key of ['default_chat_id', 'maintainer_channel_id', 'proposal_deciders', 'members_only']) delete entry[key];
  }

  const commands: Record<string, Json> = isPlainObject(config.chat_commands) ? config.chat_commands : {};
  const forOperators = (name: string): boolean => {
    const entry = commands[name];
    return entry?.enabled !== false && (entry?.allow === undefined ? ACTIONS.get(commandAction(name)) !== 'members' : ids(entry.allow).includes('operators'));
  };
  for (const home of openHomes) for (const name of ['pause', 'stop', 'resume']) if (forOperators(name)) give(home, name, ['members']);
  for (const [name, entry] of Object.entries(commands)) {
    if (!isPlainObject(entry) || name === ACCESS_MARK) continue;
    const action = commandAction(name);
    if (openHomes.length && action.startsWith('command:') && forOperators(name)) left(`chat_commands.${name}`);
    if (entry.allow === undefined) continue;
    // A command with a name that cannot be used does not run, whatever its list says.
    if (!isActionName(action)) {
      left(`chat_commands.${name}.allow`, entry.allow);
      delete entry.allow;
      continue;
    }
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
  if (commands['permission-mode']?.enabled !== false && !grants['permission-mode']) left('chat_commands.permission-mode');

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
  if (client) grants.see_costs = [];
  else config.dashboard_detail = 'full';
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
  const home = pin(config.channels?.discord?.default_chat_id);
  if (home) await lookupChat(dir, config, home, Date.now());
  const report = convertAccess(config, (source, chat) => directPerson(dir, source, chat));
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  writeFileAtomic(path.join(dir, BACKUP_FILE), old, 0o600, { enforceMode: true });
  writeFileAtomic(path.join(dir, REPORT_FILE), JSON.stringify(report, null, 2) + '\n');
}
