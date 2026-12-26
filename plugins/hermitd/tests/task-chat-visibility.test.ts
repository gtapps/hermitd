import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { seedTask, taskFixture } from './helpers/tasks';
import { upgraded } from './helpers/access';

const EVERY = ['HOME', 'THREAD', 'PRIVATE', 'CLIENT', 'OTHER', 'topic', 'elsewhere', 'unbound'];
const from = (key: string, user = 'u1') => ['--chat', key, '--user', user];

/** One worker task per chat. Suites run tests concurrently, so each test has its own agent folder. */
function agent() {
  const f = taskFixture();
  f.put('state/channel-chats.json', { discord: { chats: {
    HOME: { type: 0 }, THREAD: { type: 11, parent_id: 'HOME' }, PRIVATE: { type: 12, parent_id: 'HOME' },
    CLIENT: { type: 0 }, OTHER: { type: 11, parent_id: 'CLIENT' }, ADMIN: { type: 0 },
  } } });
  const ids: Record<string, string> = {};
  const seed = (name: string, conversation: string | null) => {
    ids[name] = seedTask(f.dir, 'open', undefined, ['--title', `Title ${name}`, '--requester', `discord:by-${name}`, '--done', 'Done',
      '--owner', `worker:a1b2c3d4e5f6a7b8${Object.keys(ids).length}`, ...(conversation ? ['--conversation', conversation] : [])]).id;
  };
  for (const chat of ['HOME', 'THREAD', 'PRIVATE', 'CLIENT', 'OTHER']) seed(chat, `discord:${chat}`);
  seed('topic', 'forum:7~topic');
  seed('elsewhere', 'forum:8');
  seed('unbound', null);
  const channel = (entry: object, operator_profile = 'non-technical') =>
    f.put('config.json', upgraded({ operator_profile, channels: { discord: { default_chat_id: 'HOME', ...entry }, forum: {} } }));
  /** Tasks both listings show for these flags, checking that nothing in either comes from another task. */
  const seen = async (flags: string[]): Promise<string[]> => {
    const list = await f.ok('list', ['--open', '--owner', 'worker:*', ...flags]);
    expect([list.total, list.omitted]).toEqual([list.rows.length, 0]);
    const standup = await f.ok('standup', flags);
    const promised = standup.by_person.flatMap((person: any) => person.promised.map((row: any) => row.id));
    expect(promised.sort()).toEqual(list.rows.map((row: any) => row.id).sort());
    const names = Object.keys(ids).filter(name => list.rows.some((row: any) => row.id === ids[name]));
    for (const name of Object.keys(ids)) {
      expect(JSON.stringify(list).includes(`Title ${name}"`)).toBe(names.includes(name));
      expect(JSON.stringify(standup).includes(`discord:by-${name}"`)).toBe(names.includes(name));
    }
    return names;
  };
  return { ...f, ids, channel, seen };
}

test('a scoped chat lists its own records and public threads, whoever asks', async () => {
  const { channel, seen, cleanup } = agent();
  try {
    channel({});
    expect(await seen(from('discord:HOME'))).toEqual(['HOME', 'THREAD']);
    expect(await seen(from('discord:CLIENT', 'u2'))).toEqual(['CLIENT', 'OTHER']);
    expect(await seen(from('forum:7'))).toEqual(['topic']);
    expect(await seen(from('forum:7~else'))).toEqual(['topic']);
    channel({ operators: ['boss'] });
    expect(await seen(from('discord:CLIENT', 'boss'))).toEqual(['CLIENT', 'OTHER']);
    channel({ operators: ['boss'] }, 'technical');
    expect(await seen(from('discord:CLIENT', 'boss'))).toEqual(['CLIENT', 'OTHER']);
  } finally { cleanup(); }
});

test('the maintainer chat, a technical home chat and a call without a chat list every record', async () => {
  const { channel, seen, cleanup } = agent();
  try {
    channel({ maintainer_channel_id: 'ADMIN', operators: ['boss'] });
    expect(await seen(from('discord:ADMIN', 'boss'))).toEqual(EVERY);
    expect(await seen(from('discord:HOME', 'boss'))).toEqual(['HOME', 'THREAD']);
    expect(await seen([])).toEqual(EVERY);
    channel({}, 'technical');
    expect(await seen(from('discord:HOME'))).toEqual(EVERY);
  } finally { cleanup(); }
});

test('a sender the channel does not admit gets nothing, even where the chat sees everything', async () => {
  const { channel, seen, cleanup } = agent();
  try {
    channel({ allowed_users: ['boss'] }, 'technical');
    expect(await seen(from('discord:HOME', 'stranger'))).toEqual([]);
    expect(await seen(['--chat', 'discord:HOME'])).toEqual([]);
    expect(await seen(from('discord:HOME', 'boss'))).toEqual(EVERY);
  } finally { cleanup(); }
});

test('a sender without a readable chat is refused instead of listing every record', async () => {
  const { channel, run, cleanup } = agent();
  try {
    channel({});
    for (const verb of ['list', 'standup']) for (const flags of [['--user', 'u1'], from('no-key')]) {
      expect((await run(verb, flags)).stdout).toContain('invalid_chat');
    }
  } finally { cleanup(); }
});

test('an unreadable config refuses a chat listing and leaves the plain one alone', async () => {
  const { dir, run, ok, cleanup } = agent();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), '{');
    for (const verb of ['list', 'standup']) expect((await run(verb, from('discord:HOME'))).stdout).toContain('config_read_failed');
    expect((await ok('list', ['--open'])).total).toBe(EVERY.length);
  } finally { cleanup(); }
});

test('limits and closed records are counted after the chat filter', async () => {
  const { channel, ids, ok, cleanup } = agent();
  try {
    channel({});
    for (const name of ['HOME', 'CLIENT']) await ok('cancel', [ids[name], '--actor', 'discord:u1', '--reason', 'Dropped']);
    expect(await ok('list', ['--all', '--limit', '1', ...from('discord:HOME')])).toMatchObject({ total: 2, omitted: 1 });
    const closed = (await ok('standup', from('discord:HOME'))).closed.cancelled;
    expect(closed.map((row: any) => row.id)).toEqual([ids.HOME]);
    expect((await ok('standup')).closed.cancelled).toHaveLength(2);
  } finally { cleanup(); }
});
