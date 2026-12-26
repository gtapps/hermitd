// A generated page never carries one chat's private work to another reader: search, archive,
// the client dashboard and the weekly message all apply the same label rule.
// Usage: bun run test hermitd -- tests/knowledge-audience.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { seedTask, taskFixture } from './helpers/tasks';
import { upgraded } from './helpers/access';

const CLIENT = {
  operator_profile: 'non-technical',
  channels: { slack: { enabled: true, default_chat_id: 'COMPANY', maintainer_channel_id: 'BUILDER' } },
  routines: [{ id: 'hr-week', schedule: '0 23 * * 0', skill: 'hermitd:weekly-review', enabled: true, chat: 'slack:HRCHAT' }],
};
const PRIVATE = 'Quokka salary review';

function fixture(config: object) {
  const f = taskFixture();
  f.put('config.json', upgraded({ ...config, artifacts: { dashboard: true } }));
  const page = (name: string, audience: string | null, body: string) => {
    const file = path.join(f.dir, 'compiled', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\ntitle: ${body}\ntype: note\ncreated: 2026-09-01T00:00:00+00:00\n${audience === null ? '' : `audience: ${audience}\n`}---\n${body}\n`);
  };
  const close = (conversation: string | null, title: string) => {
    const { id } = seedTask(f.dir, 'open', undefined, ['--title', title, '--requester', 'slack:u1', '--done', 'Verified', ...(conversation ? ['--conversation', conversation] : [])]);
    seedTask(f.dir, 'block', id, ['--result-stdin'], 'Ready');
    seedTask(f.dir, 'close', id, ['--by', 'confirmed', '--actor', 'operator', '--result-rev', '1', '--reason-stdin'], 'Accepted');
  };
  const script = async (name: string, ...args: string[]) => {
    const r = await runScript(name, { env: { AGENT_DIR: f.dir }, args });
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  const review = (...args: string[]) => script('weekly-review.ts', f.dir, ...args);
  const find = async (chat: string | null, query: string): Promise<string[]> =>
    (await script('search.ts', f.dir, ...(chat ? [`--chat=${chat}`] : []), query)).hits.map((hit: any) => hit.path);
  const dashboard = async () => {
    const out = await script('artifact.ts', 'render', 'dashboard', f.dir);
    return { hash: out.hash as string, html: fs.readFileSync(out.path, 'utf8') };
  };
  return { ...f, page, close, review, find, dashboard };
}

describe('knowledge audience on a client install', () => {
  test('a private title reaches no other chat, not the client dashboard and not the weekly message', async () => {
    const f = fixture(CLIENT);
    try {
      f.close('slack:HRCHAT', PRIVATE);
      f.close('slack:COMPANY', 'Company newsletter');
      const out = await f.review();
      expect(out.client).toEqual({ delivered_count: 1, delivered: ['Company newsletter'], archived: [] });
      expect(fs.readFileSync(out.path, 'utf8')).toContain(PRIVATE);

      for (const chat of ['slack:OTHER', 'slack:COMPANY']) expect(await f.find(chat, 'Quokka')).toEqual([]);
      expect(await f.find('slack:BUILDER', 'Quokka')).toContain(`compiled/${path.basename(out.path)}`);
      expect((await f.dashboard()).html).not.toContain('Quokka');

      // Archiving a review keeps its label.
      fs.mkdirSync(path.join(f.dir, 'compiled/.archive'), { recursive: true });
      fs.renameSync(out.path, path.join(f.dir, 'compiled/.archive', path.basename(out.path)));
      expect(await f.find('slack:OTHER', 'Quokka')).toEqual([]);
    } finally { f.cleanup(); }
  });

  test('a routine with its own chat gets the titles that chat may see', async () => {
    const f = fixture(CLIENT);
    try {
      f.close('slack:HRCHAT', PRIVATE);
      f.close('slack:COMPANY', 'Company newsletter');
      expect((await f.review('--routine', 'hr-week')).client).toEqual({ delivered_count: 1, delivered: [PRIVATE], archived: [] });
    } finally { f.cleanup(); }
  });

  test('tidied page names follow each page label', async () => {
    const f = fixture(CLIENT);
    try {
      const old = new Date(Date.now() - 90 * 86400000).toISOString();
      fs.writeFileSync(path.join(f.dir, 'state/usage-metrics.jsonl'),
        [{ ts: old, kind: 'meta', event: 'ledger-start' }, { ts: old, kind: 'compiled', name: 'else', source: 'read' }].map(row => JSON.stringify(row)).join('\n') + '\n');
      f.page('note-open.md', 'shared', 'Open');
      f.page('note-hr.md', 'slack:HRCHAT', 'HR');
      f.page('note-bare.md', null, 'Bare');
      for (const name of ['note-open.md', 'note-hr.md', 'note-bare.md']) {
        const file = path.join(f.dir, 'compiled', name);
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('2026-09-01T00:00:00+00:00', old));
      }
      const out = await f.review();
      expect(out.client.archived).toEqual(['note-open']);
      expect(fs.readdirSync(path.join(f.dir, 'compiled/.archive')).sort()).toEqual(['note-bare.md', 'note-hr.md', 'note-open.md']);
    } finally { f.cleanup(); }
  });

  test('an unlabelled page is hidden and a shared notice is found, until it is relabelled and rebuilt', async () => {
    const f = fixture(CLIENT);
    try {
      f.page('note-bare.md', null, 'Quokka unlabelled');
      f.page('.archive/note-old.md', null, 'Quokka archived');
      f.page('note-notice.md', 'shared', 'Quokka notice');
      expect(await f.find('slack:OTHER', 'Quokka')).toEqual(['compiled/note-notice.md']);
      const before = await f.dashboard();
      expect(before.html).toContain('Quokka notice');
      expect(before.html).not.toContain('Quokka unlabelled');

      f.page('note-notice.md', 'operator', 'Quokka notice');
      expect(await f.find('slack:OTHER', 'Quokka')).toEqual([]);
      const after = await f.dashboard();
      expect(after.html).not.toContain('Quokka');
      // A changed hash is what makes the refresh republish the page.
      expect(after.hash).not.toBe(before.hash);
    } finally { f.cleanup(); }
  });
});

describe('knowledge audience on a solo technical install', () => {
  test('the terminal and the upgraded home chat find every page', async () => {
    const f = fixture({ operator_profile: 'technical', channels: { slack: { enabled: true, default_chat_id: 'ME' } } });
    try {
      f.close('slack:ME', 'Fixed the login');
      f.close(null, 'Terminal work');
      f.page('note-bare.md', null, 'Quokka unlabelled');
      f.page('note-operator.md', 'operator', 'Quokka operator');
      const out = await f.review();
      expect(out.client.delivered_count).toBe(2);
      expect(out.client.delivered.toSorted()).toEqual(['Fixed the login', 'Terminal work']);
      const all = ['compiled/note-bare.md', 'compiled/note-operator.md'];
      expect((await f.find(null, 'Quokka')).sort()).toEqual(all);
      expect((await f.find('slack:ME', 'Quokka')).sort()).toEqual(all);
      const { html } = await f.dashboard();
      for (const text of ['Quokka unlabelled', 'Quokka operator', 'Fixed the login', 'Week spend']) expect(html).toContain(text);
    } finally { f.cleanup(); }
  });
});
