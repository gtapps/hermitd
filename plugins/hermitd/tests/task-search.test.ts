import { it, expect } from 'bun:test';
import { taskFixture } from './helpers/tasks';
import { search } from '../scripts/lib/search';

it('unscoped task recall includes the task path and created date', async () => { const f = taskFixture(); try { await f.open(['--title', 'Unique commitment']); const rows = search(f.dir, 'Unique commitment', {}); expect(rows[0]?.path).toMatch(/^tasks\//); expect(rows[0]?.date).toMatch(/^\d{4}-/); } finally { f.cleanup(); } });
it('scoped recall sees own and shared chat records but hides operator and other chat', async () => { const f = taskFixture(); try { f.put('config.json', { channels: { discord: { isolate_chats: true, shared_chats: ['c2'] } } }); await f.open(['--title', 'Unique own', '--conversation', 'discord:c1']); await f.open(['--title', 'Unique shared', '--conversation', 'discord:c2']); await f.open(['--title', 'Unique other', '--conversation', 'discord:c3']); await f.open(['--title', 'Unique operator']); const rows = search(f.dir, 'Unique', { chat: 'discord:c1' }); expect(rows.map(r => r.title).sort()).toEqual(['Unique own', 'Unique shared']); } finally { f.cleanup(); } });

it('thread recall includes parent pages, tasks and channel log, with no sibling access', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { logMessage } = await import('../scripts/lib/channel-log');
  const f = taskFixture();
  try {
    f.put('config.json', { channels: { discord: {} } });
    fs.mkdirSync(path.join(f.dir, 'compiled'));
    f.put('state/channel-chats.json', { discord: { chats: { thread: { type: 11, parent_id: 'parent', fetched_at: new Date().toISOString() } } } });
    for (const chat of ['thread', 'parent', 'sibling']) {
      fs.writeFileSync(path.join(f.dir, 'compiled', `${chat}.md`), `---\ntitle: Unique page ${chat}\naudience: discord:${chat}\n---\nUnique ${chat} content\n`);
      await f.open(['--title', `Unique task ${chat}`, '--conversation', `discord:${chat}`]);
      expect(logMessage(f.dir, { source: 'discord', chat_id: chat, direction: 'in', text: `Unique log ${chat}` }).ok).toBe(true);
    }
    const rows = search(f.dir, 'Unique', { chat: 'discord:thread', limit: 30 });
    expect(rows.filter(r => r.source === 'file').map(r => r.title).sort()).toEqual(['Unique page parent', 'Unique page thread', 'Unique task parent', 'Unique task thread']);
    expect(rows.filter(r => r.source === 'channel').map(r => r.text).sort()).toEqual(['Unique log parent', 'Unique log thread']);
    const parent = search(f.dir, 'Unique', { chat: 'discord:parent', limit: 30 });
    expect(parent.filter(r => r.source === 'file').map(r => r.title).sort()).toEqual(['Unique page parent', 'Unique task parent']);
    expect(parent.filter(r => r.source === 'channel').map(r => r.text)).toEqual(['Unique log parent']);
  } finally { f.cleanup(); }
});

it('recall CLI lazily looks up Discord thread metadata and stays scoped on lookup failure', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { runScript } = await import('./helpers/run');
  const f = taskFixture();
  const requests: string[] = [];
  const server = Bun.serve({ port: 0, fetch(req) {
    const route = new URL(req.url).pathname;
    requests.push(route);
    return route.endsWith('/missing') ? Response.json({ code: 10003 }, { status: 404 })
      : Response.json({ type: 11, parent_id: 'parent' });
  } });
  try {
    fs.mkdirSync(path.join(f.dir, 'compiled'));
    const state = path.join(f.dir, 'discord');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
    f.put('config.json', { channels: { discord: { state_dir: state } } });
    fs.writeFileSync(path.join(f.dir, 'compiled', 'parent.md'), '---\ntitle: Unique parent\naudience: discord:parent\n---\nUnique parent\n');
    for (const chat of ['thread', 'thread', 'missing']) {
      const result = await runScript('search.ts', { args: [f.dir, `--chat=discord:${chat}`, 'Unique'], env: { HERMIT_DISCORD_API_URL: server.url.toString().replace(/\/$/, '') } });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).hits.map((r: any) => r.title)).toEqual(chat === 'thread' ? ['Unique parent'] : []);
    }
    expect(requests).toEqual(['/channels/thread', '/channels/missing']);
  } finally { server.stop(true); f.cleanup(); }
});

it('a chat in unsearchable_chats is found from its own chat, its threads and the host, and from no other chat', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { logMessage } = await import('../scripts/lib/channel-log');
  const f = taskFixture();
  try {
    fs.mkdirSync(path.join(f.dir, 'compiled'));
    const at = new Date().toISOString();
    f.put('state/channel-chats.json', { discord: { chats: { it: { type: 0, parent_id: null, fetched_at: at }, fix: { type: 11, parent_id: 'it', fetched_at: at }, staff: { type: 12, parent_id: 'it', fetched_at: at } } } });
    for (const chat of ['it', 'fix', 'staff', 'open']) {
      fs.writeFileSync(path.join(f.dir, 'compiled', `${chat}.md`), `---\ntitle: page ${chat}\naudience: discord:${chat}\n---\nUnique ${chat} content\n`);
      expect(logMessage(f.dir, { source: 'discord', chat_id: chat, direction: 'in', text: `Unique log ${chat}` }).ok).toBe(true);
    }
    const lists = (discord: object, rest: object = {}) => f.put('config.json', { channels: { discord: { unsearchable_chats: ['it'], ...discord }, slack: {} }, ...rest });
    const found = (chat?: string): string[] => [...JSON.stringify(search(f.dir, 'Unique', { ...(chat ? { chat } : {}), limit: 50 })).matchAll(/Unique (?:log )?(?:it|fix|staff|open)\b/g)].map(match => match[0]).sort();
    const own = (...chats: string[]) => chats.flatMap(chat => [`Unique ${chat}`, `Unique log ${chat}`]).sort();
    const all = { chat_grants: Object.fromEntries(['slack:C1', 'discord:it', 'discord:fix'].map(chat => [chat, { 'search:everything': ['members'] }])), chat_commands: { $access: 1 } };
    // Whatever would show it to another chat, the list wins: that chat searching everything, the channel being open, the chat being shared.
    lists({}, all);
    expect(found('slack:C1')).toEqual(own('open'));
    expect([found('discord:it'), found('discord:fix')]).toEqual([own('it', 'fix', 'staff', 'open'), own('it', 'fix', 'staff', 'open')]);
    lists({ isolate_chats: false });
    expect(found('discord:open')).toEqual(own('open'));
    lists({ shared_chats: ['it'] });
    expect(found('slack:C1')).toEqual([]);
    expect(found('discord:fix')).toEqual(own('it', 'fix'));
    expect(found()).toEqual(own('it', 'fix', 'staff', 'open'));
    // A chat left out does not use up the candidates of the others, in the word index or in the scan for other scripts.
    for (let i = 0; i < 201; i++) logMessage(f.dir, { source: 'discord', chat_id: 'it', direction: 'in', text: 'Crowd 予約' });
    logMessage(f.dir, { source: 'discord', chat_id: 'open', direction: 'in', text: 'Crowd in the open chat, with many more words that rank it lower' });
    logMessage(f.dir, { source: 'discord', chat_id: 'open', direction: 'in', text: '予約です' });
    for (let i = 0; i < 201; i++) logMessage(f.dir, { source: 'discord', chat_id: 'it', direction: 'in', text: '予約です' });
    lists({ isolate_chats: false });
    for (const word of ['Crowd', '予約']) expect(JSON.stringify(search(f.dir, word, { chat: 'discord:open' })), word).toContain('(open)');
    // Ids are compared the way each channel writes them.
    for (const chat of ['!ops:example.org', '!team:example.org']) logMessage(f.dir, { source: 'matrix', chat_id: chat, direction: 'in', text: `Room ${chat}` });
    f.put('config.json', { channels: { matrix: { isolate_chats: false, unsearchable_chats: ['!ops:example.org'] } } });
    const rooms = (chat: string) => ['!ops', '!team'].filter(room => JSON.stringify(search(f.dir, 'Room', { chat })).includes(room));
    expect([rooms('matrix:!team:example.org'), rooms('matrix:!ops:example.org')]).toEqual([['!team'], ['!ops', '!team']]);
  } finally { f.cleanup(); }
});
