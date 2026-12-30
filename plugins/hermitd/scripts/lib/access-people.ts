// Everyone the agent's own settings and its channels' access files name, and every list each is on. `access people` prints it.
// Reads files only. A list that cannot be read is reported in `unknown`: missing from the output would read as "nobody".
// Free text stays out (names, notes, addresses, command arguments), because it can hold a secret.

import path from 'node:path';
import { pluginAccessNote, readAccess } from '../channel-access';
import { accessPolicy, admitted, areaRights, isActionName, isNamedWork, isPerson } from './access';
import { isBashRule } from './bash-rules';
import { isDict } from './channel-config';
import { channelStateDir } from './channel-token';
import { readConfigRaw } from './config-read';

type Json = any;

export type Person = {
  person: string;
  lists: string[];
  /** `open_chats`: only in chats open to everyone there. */
  writes: 'yes' | 'open_chats' | 'no' | 'unknown';
  /** `channel_off`: paired on a channel the settings turn off, so it comes back with the channel. */
  approves: 'yes' | 'channel_off' | 'no' | 'unknown';
};
type Chat = { chat: string; senders: 'anyone' | number | 'unknown'; passive: boolean };
type Channel = { channel: string; enabled: boolean; drops_all: boolean; allowed_users: 'not_set' | number | 'unknown'; chats: Chat[]; approvers: number | 'unknown' };
type Unknown = { source: string; reason: string };
export type People = { people: Person[]; browser_only: string[]; channels: Channel[]; unknown: Unknown[] };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

/** A right's name without the arguments of a host command. */
function rightName(right: string): string {
  if (!isActionName(right) && !areaRights(right).length) return 'unknown';
  if (!isBashRule(right)) return right;
  const command = right.slice('Bash('.length, -1).split(/\s/)[0];
  return /^[\w.*-]+$/.test(command) ? `Bash(${command} …)` : 'Bash(…)';
}

export function readPeople(dir: string): People {
  const unknown: Unknown[] = [];
  const lists = new Map<string, Set<string>>();
  const add = (person: string, list: string) => lists.set(person, (lists.get(person) ?? new Set()).add(list));
  // As written: settled defaults would turn a damaged setting into an empty one.
  const config: Json = readConfigRaw(dir);
  if (!isDict(config?.channels)) return { people: [], browser_only: [], channels: [], unknown: [{ source: 'config.json', reason: 'unreadable' }] };

  const policy = accessPolicy(config);
  if (policy.state !== 'configured') unknown.push({ source: 'operators, groups and grants', reason: 'not_converted' });
  else {
    for (const key of ['groups', 'grants', 'chat_grants']) if (config[key] != null && !isDict(config[key])) unknown.push({ source: key, reason: 'unreadable' });
    for (const [name, people] of Object.entries(isDict(config.groups) ? config.groups : {})) {
      if (Object.hasOwn(policy.groups, name)) for (const person of people as string[]) add(person, `group ${name}`);
      else unknown.push({ source: 'a group', reason: 'unreadable' });
    }
    const rights = (raw: Json, read: Record<string, string[]> | undefined, where: string) => {
      if (!isDict(raw) || !read) { unknown.push({ source: `rights${where}`, reason: 'unreadable' }); return; }
      for (const [right, people] of Object.entries(read)) {
        // The policy reads a list it cannot follow as an empty one.
        if (!Array.isArray(raw[right]) || raw[right].length !== people.length) unknown.push({ source: `right ${rightName(right)}${where}`, reason: 'unreadable' });
        for (const item of people) if (isPerson(item) && !isNamedWork(item)) add(item, `right ${rightName(right)}${where}`);
      }
    };
    if (isDict(config.grants)) rights(config.grants, policy.grants, '');
    for (const [chat, raw] of Object.entries(isDict(config.chat_grants) ? config.chat_grants : {})) {
      const read = Object.hasOwn(policy.chat_grants, chat) ? policy.chat_grants[chat] : undefined;
      rights(raw, read, read ? ` in ${chat}` : ' in a chat');
    }
  }

  const channels: Channel[] = [];
  const access = new Map<string, { paired: string[]; open: boolean; named: Set<string> } | null>();
  for (const [name, entry] of Object.entries(config.channels as Record<string, Json>)) {
    if (name === 'primary') continue;
    if (!isDict(entry)) { unknown.push({ source: `channel ${name}`, reason: 'unreadable' }); continue; }
    const row: Channel = { channel: name, enabled: entry.enabled !== false, drops_all: false, allowed_users: 'not_set', chats: [], approvers: 'unknown' };
    channels.push(row);
    for (const key of ['allowed_users', 'operators', 'passive_chats']) {
      if (entry[key] != null && !strings(entry[key])) {
        unknown.push({ source: `${key} of ${name}`, reason: 'unreadable' });
        if (key === 'allowed_users') row.allowed_users = 'unknown';
      }
    }
    if (strings(entry.allowed_users)) {
      row.allowed_users = entry.allowed_users.length;
      for (const user of entry.allowed_users) add(`${name}:${user}`, 'allowed_users');
    }
    for (const user of policy.operators[name] ?? []) add(`${name}:${user}`, 'operators');
    const passive: string[] = strings(entry.passive_chats) ? entry.passive_chats : [];

    let reason = name === 'connector' ? 'connector' : null;
    try {
      reason ??= pluginAccessNote(dir, name, entry)?.reason ?? null;
      if (reason === null) {
        const file = readAccess(path.join(channelStateDir(dir, name, entry), 'access.json'));
        const groups = Object.entries(file.groups ?? {});
        const paired = file.allowFrom ?? [];
        row.approvers = paired.length;
        // The plugins drop every message then, groups too. An approval button still works for who is paired.
        row.drops_all = file.dmPolicy === 'disabled';
        for (const user of paired) add(`${name}:${user}`, 'paired approver');
        for (const [chat, { allowFrom = [] }] of groups) {
          row.chats.push({ chat, senders: allowFrom.length || 'anyone', passive: passive.includes(chat) });
          for (const user of allowFrom) add(`${name}:${user}`, `senders of ${name}:${chat}`);
        }
        access.set(name, { paired, open: groups.some(([, group]) => !group.allowFrom?.length), named: new Set(groups.flatMap(([, group]) => group.allowFrom ?? [])) });
      }
    } catch { reason = 'unreadable'; }
    if (reason) unknown.push({ source: `who ${name} lets in and who can approve there`, reason });
    for (const chat of passive) if (!row.chats.some(known => known.chat === chat)) row.chats.push({ chat, senders: 'unknown', passive: true });
  }

  const browser_only: string[] = [];
  const admins = config.browser?.admins ?? [];
  if (!Array.isArray(admins)) unknown.push({ source: 'browser.admins', reason: 'unreadable' });
  else for (const admin of admins) {
    const ids = Object.entries(isDict(admin?.mentions) ? admin.mentions : {}).flatMap(([channel, handle]) => {
      const id = typeof handle === 'string' ? (channel === 'telegram' ? /^(?:tg:\/\/user\?id=)?()(\d+)$/ : /^(?:<@!?([^<>\s]+)>|(\d+))$/).exec(handle.trim()) : null;
      return id ? [`${channel}:${id[1] || id[2]}`] : [];
    });
    for (const person of ids) add(person, 'browser.admins');
    if (ids.length) continue;
    if (typeof admin?.login === 'string') browser_only.push(admin.login);
    else unknown.push({ source: 'an entry of browser.admins', reason: 'unreadable' });
  }

  const people = [...lists].map(([person, on]): Person => {
    const at = person.indexOf(':');
    const [source, user] = [person.slice(0, at), person.slice(at + 1)];
    const row = channels.find(channel => channel.channel === source);
    const rules = access.get(source);
    const blocked = !row?.enabled || row.drops_all || !admitted(config, source, user);
    const writes = blocked ? 'no' : row.allowed_users === 'unknown' || !rules ? 'unknown'
      : rules.paired.includes(user) || rules.named.has(user) ? 'yes' : rules.open ? 'open_chats' : 'no';
    return { person, lists: [...on], writes, approves: !row ? 'no' : !rules ? 'unknown' : !rules.paired.includes(user) ? 'no' : row.enabled ? 'yes' : 'channel_off' };
  });
  return { people, browser_only, channels, unknown };
}

const code = (text: string) => `\`${text.replace(/[\s\p{C}]+/gu, ' ').replaceAll('`', "'").replaceAll('|', '\\|')}\``;
const WRITES = { yes: 'Yes', open_chats: 'Only in chats open to everyone there', no: 'No', unknown: 'Not known' };
const APPROVES = { yes: 'Yes', channel_off: 'Only when the channel runs; the settings turn it off', no: 'No', unknown: 'Not known' };
const ASK: Record<string, string> = {
  connector: 'run `hermitd connector list` on the host',
  not_converted: 'finish the upgrade on the host first',
  unreadable: 'the setting or file could not be read; check it on the host',
};

/** The same as Markdown, ready to append to a page. The model never retypes it. */
export function peopleTable({ people, browser_only, channels, unknown }: People): string {
  const chats = (list: Chat[]) => list.map(({ chat, senders, passive }) => `${code(chat)}: ${senders === 'unknown' ? 'who may write is not known' : senders === 'anyone' ? 'anyone there' : `${senders} named`}`
    + (passive ? ', may record messages it does not answer' : '')).join('<br>');
  const admits = ({ enabled, drops_all, allowed_users: list }: Channel) => !enabled ? 'Nobody, the channel is off' : drops_all ? 'Nobody, the channel drops every message' : list === 'unknown' ? 'Not known'
    : list === 'not_set' ? 'Everyone the channel lets in' : `${list} named, if the channel lets them in too`;
  return [
    '### People named in the settings', '',
    ...(people.length ? ['| Person | Can write to the agent | Can approve tool use | Listed in |', '|---|---|---|---|',
      ...people.map(row => `| ${code(row.person)} | ${WRITES[row.writes]} | ${APPROVES[row.approves]} | ${row.lists.map(code).join(', ')} |`)]
      : [unknown.length ? 'None found in the lists that could be read.' : 'Nobody is named.']),
    ...(channels.length ? ['', 'Depending on the channel, anyone it lets into a group can also approve a request by typing its code.'] : []),
    ...(browser_only.length ? ['', `Can also take over the browser, with no chat id on record: ${browser_only.map(code).join(', ')}`] : []),
    '', '### Channels', '',
    ...(channels.length ? ['| Channel | Who the agent accepts | Chats | Can approve tool use |', '|---|---|---|---|',
      ...channels.map(row => `| ${code(row.channel)} | ${admits(row)} | ${chats(row.chats) || (row.approvers === 'unknown' ? 'Not known' : 'Direct messages only')} | ${row.approvers === 'unknown' ? 'Not known' : `${row.approvers} paired`} |`)]
      : [unknown.length ? 'None found in the settings that could be read.' : 'No channel is connected.']),
    ...(unknown.length ? ['', '### Not known', '', ...unknown.map(({ source, reason }) => `- ${code(source)}: ${ASK[reason] ?? "check in the channel's plugin"}`)] : []),
  ].join('\n');
}
