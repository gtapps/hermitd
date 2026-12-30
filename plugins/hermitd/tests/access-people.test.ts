// `access people`: everyone the settings name, every list each is on, and a source that cannot be read is never an empty one.
//
// Usage: bun run test hermitd -- access-people.test.ts   (from the repo root)

import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';

const FAKE = 'FAKE-SECRET-VALUE';
const base = {
  channels: { discord: { enabled: true, allowed_users: ['101', '102', '103'], operators: ['101'], passive_chats: ['800'], state_dir: '.claude.local/channels/discord' } },
  groups: { finance: ['discord:102'] },
  grants: { 'detail:costs': ['operators', 'finance', 'discord:103'], 'Bash(docker *)': ['operators', 'routine:nightly'] },
  chat_grants: { 'discord:700': { 'agent:pause': ['discord:102'] } },
  browser: { admins: [{ login: 'desk', mentions: { discord: '<@102>' } }, { login: 'reception', mentions: { discord: 'reception' } }] },
  chat_commands: { $access: 1 },
};
const access = { dmPolicy: 'allowlist', allowFrom: ['101', '102'], groups: { 700: { requireMention: true, allowFrom: ['102', '104'] }, 800: { requireMention: false, allowFrom: [] } } };

async function people(config: any, { file = access, args = [], raw, extra = {} }: { file?: unknown; args?: string[]; raw?: string; extra?: Record<string, string> } = {}) {
  const { dir, cleanup } = setupWorkdir();
  try {
    const hermit = path.join(dir, '.hermit');
    const state = path.join(dir, '.claude.local/channels/discord');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(hermit, 'config.json'), raw ?? JSON.stringify(config));
    if (file !== null) fs.writeFileSync(path.join(state, 'access.json'), typeof file === 'string' ? file : JSON.stringify(file));
    for (const [name, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), text);
    const before = fs.readdirSync(dir, { recursive: true });
    const { stdout } = await runScript('access.ts', { args: [hermit, 'people', ...args], cwd: dir });
    expect(fs.readdirSync(dir, { recursive: true })).toEqual(before);
    return stdout;
  } finally { cleanup(); }
}
const read = async (...args: Parameters<typeof people>) => JSON.parse(await people(...args));
const one = (view: any, person: string) => view.people.find((row: any) => row.person === person);

test('a person appears once, with every list that names them', async () => {
  const view = await read(base);
  expect(one(view, 'discord:102')).toEqual({ person: 'discord:102', writes: 'yes', approves: 'yes',
    lists: ['group finance', 'right agent:pause in discord:700', 'allowed_users', 'paired approver', 'senders of discord:700', 'browser.admins'] });
  expect(one(view, 'discord:103')).toMatchObject({ lists: ['right detail:costs', 'allowed_users'], writes: 'open_chats', approves: 'no' });
  expect(view.people.map((row: any) => row.person)).not.toContain('routine:nightly');
  expect(view).toMatchObject({ browser_only: ['reception'], unknown: [] });
  expect(view.channels).toEqual([{ channel: 'discord', enabled: true, drops_all: false, allowed_users: 3, approvers: 2,
    chats: [{ chat: '700', senders: 2, passive: false }, { chat: '800', senders: 'anyone', passive: true }] }]);
});

test('someone taken off allowed_users cannot write but still approves until unpaired', async () => {
  const view = await read({ ...base, channels: { discord: { ...base.channels.discord, allowed_users: ['101', '103'] } } });
  expect(one(view, 'discord:102')).toMatchObject({ writes: 'no', approves: 'yes' });
  // On the channel's own list only: the agent does not answer them.
  expect(one(view, 'discord:104')).toMatchObject({ lists: ['senders of discord:700'], writes: 'no', approves: 'no' });
});

test('an absent allowed_users leaves it to the channel, and a channel that is off lets nobody write', async () => {
  const { allowed_users: _list, ...open } = base.channels.discord;
  const view = await read({ ...base, channels: { discord: open } });
  expect(view.channels[0].allowed_users).toBe('not_set');
  expect(one(view, 'discord:104').writes).toBe('yes');
  const off = await read({ ...base, channels: { discord: { ...open, enabled: false } } });
  expect(one(off, 'discord:104')).toMatchObject({ writes: 'no', approves: 'no' });
  // The pairing stays in the file, so it is back when the channel is.
  expect(one(off, 'discord:102')).toMatchObject({ writes: 'no', approves: 'channel_off', lists: expect.arrayContaining(['paired approver']) });
});

test('a channel whose policy is disabled drops group messages too, and its approvers stay', async () => {
  const file = { ...access, dmPolicy: 'disabled' };
  const view = await read(base, { file });
  expect(view.people.map((row: any) => row.writes)).toEqual(view.people.map(() => 'no'));
  expect(one(view, 'discord:102').approves).toBe('yes');
  expect(await people(base, { file, args: ['--table'] })).toContain('Nobody, the channel drops every message');
  expect(await people(base, { args: ['--table'] })).toContain('anyone it lets into a group can also approve a request by typing its code');
});

test('a browser admin is matched on every channel they are named on', async () => {
  const view = await read({ ...base, browser: { admins: [{ login: 'desk', mentions: { discord: '<@102>', telegram: 'tg://user?id=222' } }] } });
  for (const person of ['discord:102', 'telegram:222']) expect(one(view, person).lists).toContain('browser.admins');
  const mixed = await read({ ...base, browser: { admins: [{ login: 'desk', mentions: { discord: 'tg://user?id=222' } }] } });
  expect(one(mixed, 'discord:222')).toBeUndefined();
  expect(mixed.browser_only).toEqual(['desk']);
});

test('a channel access file that is missing, damaged or in another format is not known', async () => {
  for (const [file, reason] of [[null, 'no_access_file'], ['{', 'access_format_unsupported'], [{ version: 9, users: ['101'] }, 'access_format_unsupported']] as const) {
    const view = await read(base, { file });
    expect(view.unknown).toEqual([{ source: 'who discord lets in and who can approve there', reason }]);
    expect(one(view, 'discord:102')).toMatchObject({ writes: 'unknown', approves: 'unknown' });
    expect(view.channels[0]).toMatchObject({ approvers: 'unknown', chats: [{ chat: '800', senders: 'unknown', passive: true }] });
    const table = await people(base, { file, args: ['--table'] });
    expect(table).toContain("check in the channel's plugin");
    expect(table).toContain('`discord:102` | Not known | Not known');
  }
});

test('a setting that cannot be read is not known, and the ones beside it stay', async () => {
  const sources = async (change: object) => (await read({ ...base, ...change })).unknown.map((row: any) => row.source);
  expect(await sources({ groups: 'x' })).toContain('groups');
  // A list that names a group it cannot follow gives nobody the right.
  expect(await sources({ groups: { finance: ['no-channel'] } })).toEqual(['a group', 'right detail:costs']);
  expect(await sources({ grants: [] })).toEqual(['grants']);
  expect(await sources({ grants: { 'agent:pause': 'discord:102' } })).toEqual(['right agent:pause']);
  expect(await sources({ chat_grants: { 'discord:700': 'x' } })).toEqual(['rights in discord:700']);
  expect(await sources({ browser: { admins: 'x' } })).toEqual(['browser.admins']);
  expect(await sources({ channels: { ...base.channels, other: 'x' } })).toEqual(['channel other']);
  expect(await sources({ channels: { discord: { ...base.channels.discord, operators: '101' } } })).toEqual(['operators of discord']);
  const list = await read({ ...base, channels: { discord: { ...base.channels.discord, allowed_users: '101' } } });
  expect(list.channels[0].allowed_users).toBe('unknown');
  expect(one(list, 'discord:102').writes).toBe('unknown');
  const old = await read({ ...base, chat_commands: {} });
  expect(old.unknown).toEqual([{ source: 'operators, groups and grants', reason: 'not_converted' }]);
  expect(one(old, 'discord:102').approves).toBe('yes');
});

test('settings that cannot be read at all never look like an agent nobody is named on', async () => {
  for (const raw of ['{', '[]', '{}']) {
    expect(await read(null, { raw })).toMatchObject({ people: [], unknown: [{ source: 'config.json', reason: 'unreadable' }] });
    const table = await people(null, { raw, args: ['--table'] });
    expect(table).toContain('### Not known');
    expect(table).not.toMatch(/Nobody is named|No channel is connected/);
  }
  const empty = await people({ channels: {}, chat_commands: { $access: 1 } }, { args: ['--table'] });
  expect(empty).toContain('Nobody is named.');
  expect(empty).toContain('No channel is connected.');
  expect(empty).not.toContain('typing its code');
  expect(empty).not.toContain('Not known');
});

test('people paired through the connector are on the host', async () => {
  const table = await people({ channels: { connector: { enabled: true } }, chat_commands: { $access: 1 } }, { args: ['--table'] });
  expect(table).toContain('hermitd connector list');
});

test('no secret in a file it reads or beside one is printed', async () => {
  const planted = {
    ...base, env: { API_KEY: FAKE }, agent_name: FAKE,
    channels: { discord: { ...base.channels.discord, instructions: [{ chat_id: '700', text: FAKE }], send_script: `send ${FAKE}`, token: FAKE } },
    grants: { [`Bash(curl -H ${FAKE} *)`]: ['discord:102'], [`Bash(KEY=${FAKE} deploy *)`]: ['discord:102'], [`typo ${FAKE}`]: ['discord:102'], [`bad ${FAKE}`]: 7 },
    groups: { ...base.groups, [`Bad ${FAKE}`]: ['discord:102'] },
    chat_grants: { [`bad ${FAKE}`]: { 'agent:pause': ['discord:102'] } },
    browser: { admins: [{ login: 'desk', mentions: { discord: '<@102>' }, note: FAKE }], options: { proxy: `http://${FAKE}@proxy.invalid` } },
  };
  const options = { file: { ...access, token: FAKE, pending: { [FAKE]: { senderId: '9', chatId: '9', expiresAt: 1 } }, mentionPatterns: [FAKE] },
    extra: { '.env': `TOKEN=${FAKE}`, '.mcp.json': JSON.stringify({ mcpServers: { x: { url: `https://x.invalid/?k=${FAKE}`, args: [FAKE], headers: { A: FAKE } } } }) } };
  const json = await people(planted, options);
  const table = await people(planted, { ...options, args: ['--table'] });
  expect(json + table).not.toContain(FAKE);
  expect(one(JSON.parse(json), 'discord:102').lists).toEqual(expect.arrayContaining(['right Bash(curl …)', 'right Bash(…)', 'right unknown']));
});

test('the table keeps its shape whatever an id holds, and bad arguments fail', async () => {
  const table = await people({ ...base, channels: { discord: { ...base.channels.discord, allowed_users: ['a|b`c\n| x'] } } }, { args: ['--table'] });
  expect(table).toContain("| `discord:a\\|b'c \\| x` | Only in chats open to everyone there |");
  expect(await read(base, { args: ['--full'] })).toEqual({ error: 'usage' });
});
