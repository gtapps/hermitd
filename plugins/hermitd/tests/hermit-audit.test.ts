// hermit-audit.ts: the collector nests the owning verbs' JSON, writes nothing,
// reports each source's status honestly and stays under 30,000 characters.

import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { freshDirFactory } from './helpers/workdir';
import { runScript, walkFiles } from './helpers/run';
import { mutateTask } from '../scripts/lib/tasks';
import { logMessage } from '../scripts/lib/channel-log';
import { memoryDirFor } from '../scripts/lib/cc-compat';

const { freshDir, cleanup } = freshDirFactory('hermit-audit-');
afterAll(cleanup);

const LIMIT = 30_000;
const SIDE_FILES = ['state/channel-log.sqlite-shm', 'state/channel-log.sqlite-wal'];

interface Fixture { root: string; hermit: string; configDir: string; memory: string; env: Record<string, string> }

function fixture(opts: { tasks?: number; bigTasks?: boolean } = {}): Fixture {
  const root = freshDir();
  const hermit = path.join(root, '.hermit');
  const configDir = path.join(root, 'claude-config');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.mkdirSync(path.join(hermit, 'compiled'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({
    agent_name: 'Fixture', language: 'en', timezone: 'UTC', operator_profile: 'technical',
    channels: { fakechat: { allowed_users: ['u1'] } },
    routines: [{ id: 'hermitd:reflect', schedule: '0 9 * * *', skill: 'hermitd:reflect', enabled: true }],
    monitors: [], heartbeat: { enabled: true, every: '30m' },
  }));
  fs.writeFileSync(path.join(hermit, 'INSTRUCTIONS.md'), '# Operator\nKeep the garden watered.\n');
  fs.writeFileSync(path.join(hermit, 'state', 'runtime.json'), JSON.stringify({ config_dir: configDir }));
  fs.writeFileSync(path.join(configDir, '.claude.json'), JSON.stringify({ skillUsage: {} }));
  fs.writeFileSync(path.join(hermit, 'state', 'reflection-state.json'), JSON.stringify({ counters: { runs: 3, empty: 1 } }));
  fs.writeFileSync(path.join(hermit, 'compiled', 'review-weekly-2026-W40.md'), '---\ntitle: Week 40\ntype: review\n---\nBody\n');
  const memory = memoryDirFor(root, configDir);
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '- [Note](note.md): a note\n');
  fs.writeFileSync(path.join(memory, 'note.md'), 'note body');
  const big = 'x'.repeat(opts.bigTasks ? 4000 : 10);
  for (let i = 0; i < (opts.tasks ?? 2); i++) {
    const rec = mutateTask(hermit, 'open', undefined, { title: `Task ${i} ${big.slice(0, 80)}`, done: 'done', requester: 'operator' }, big) as any;
    if (i % 2 === 0 && rec?.id) {
      mutateTask(hermit, 'close', rec.id, { by: 'confirmed', actor: 'operator', 'reason-stdin': true }, big);
    }
  }
  expect(logMessage(hermit, { source: 'fakechat', chat_id: '100', direction: 'in', sender_id: 'u1', text: 'watering schedule question' }).ok).toBe(true);
  const env = { AGENT_DIR: hermit, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_PROJECT_DIR_NAME: '' };
  // Saved flows, one failing on every run, and failures for a name that never kept a file.
  const flows = path.join(root, '.claude.local', 'browser', 'flows', 'shop.example');
  fs.mkdirSync(flows, { recursive: true });
  const flow = (name: string, verifiedAt: string | null) => fs.writeFileSync(path.join(flows, `${name}.json`), JSON.stringify({
    version: 1, name, origin: 'shop.example', createdAt: '2026-11-01T08:00:00Z', verifiedAt,
    startUrl: 'https://shop.example/private-start?token=planted', steps: [],
  }));
  flow('orders', '2026-11-02T08:00:00Z');
  flow('stock', new Date().toISOString());
  fs.writeFileSync(path.join(flows, 'broken.json'), '{');
  const now = Date.now();
  const failure = (name: string, code: string | null, ago: number) => JSON.stringify({ ts: new Date(now - ago).toISOString(), name, ...(code ? { code } : {}) });
  fs.writeFileSync(path.join(hermit, 'state', 'browser-flow-failures.jsonl'), [
    failure('orders', 'auth_expired', 3 * 86_400_000), failure('orders', 'auth_expired', 2 * 86_400_000),
    failure('orders', null, 86_400_000), failure('digest', 'missing', 3_600_000), 'torn', '',
  ].join('\n'));
  return { root, hermit, configDir, memory, env };
}

const audit = (f: Fixture, args: string[]) => runScript('hermit-audit.ts', { args, cwd: f.root, env: f.env });
const verbOut = async (f: Fixture, script: string, args: string[]) =>
  JSON.parse((await runScript(script, { args, cwd: f.root, env: f.env })).stdout);

function tree(root: string): Record<string, string> {
  return Object.fromEntries(walkFiles(root, () => true).map(f =>
    [path.relative(root, f), crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]));
}

function snakeKeys(value: any, seen: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach(v => snakeKeys(v, seen));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (!/^[a-z0-9_]+$/.test(k)) seen.push(k);
      snakeKeys(v, seen);
    }
  }
  return seen;
}

test('collect, collect --section and search write nothing beyond the chat log side files', async () => {
  const f = fixture();
  // Open the chat log once so its side files exist, then measure from that point too.
  const before = tree(f.hermit);
  const memBefore = tree(f.memory);
  const overview = await audit(f, ['collect', f.hermit]);
  expect(overview.exitCode).toBe(0);
  for (const section of ['health', 'learning', 'work', 'routines']) {
    expect((await audit(f, ['collect', f.hermit, '--section', section])).exitCode).toBe(0);
  }
  const s = await audit(f, ['search', f.hermit, 'watering']);
  expect(s.exitCode).toBe(0);
  const after = tree(f.hermit);
  for (const side of SIDE_FILES) delete after[side];
  for (const side of SIDE_FILES) delete before[side];
  expect(after).toEqual(before);
  expect(tree(f.memory)).toEqual(memBefore);
}, 240_000);

test('overview carries every section with keyed sources, mechanical status and snake_case keys', async () => {
  const f = fixture();
  const res = await audit(f, ['collect', f.hermit, '--days', '7']);
  expect(res.exitCode).toBe(0);
  expect(res.stdout.length).toBeLessThan(LIMIT);
  const out = JSON.parse(res.stdout);
  expect(Object.keys(out).slice(0, 4)).toEqual(['run_id', 'window', 'agent', 'sources']);
  expect(out.run_id).toMatch(/^A-\d{8}-\d{4}$/);
  expect(out.window.days).toBe(7);
  expect(out.agent).toMatchObject({ name: 'Fixture', language: 'en', timezone: 'UTC', operator_profile: 'technical' });
  expect(out.agent.stated_intent).toContain('Keep the garden watered.');
  expect(out.agent).not.toHaveProperty('status');
  for (const section of ['health', 'cost', 'routines', 'work', 'trend', 'behavior', 'learning', 'inventory', 'follow_ups']) {
    expect(out[section]).toBeDefined();
    for (const source of Object.values(out[section]) as any[]) {
      expect(['ok', 'unavailable', 'error']).toContain(source.status);
      expect(typeof source.from).toBe('string');
    }
  }
  expect(out.sources).toMatchObject({ chat_log: { present: true }, memory_dir: { present: true } });
  expect(out.learning.memory).toMatchObject({ status: 'ok', data: { file_count: 2 } });
  expect(out.learning.reflection).toEqual({ status: 'ok', from: 'state/reflection-state.json', data: { runs: 3, empty: 1 } });
  expect(out.trend.reviews.data[0]).toMatchObject({ file: 'review-weekly-2026-W40.md', frontmatter: { title: 'Week 40' } });
  for (const row of out.work.outcomes.data.rows ?? []) expect(row).not.toHaveProperty('result');
  expect(snakeKeys(out)).toEqual([]);
}, 240_000);

test('each source keeps the owning verb\'s fields unchanged', async () => {
  const f = fixture();
  const d = f.hermit;
  const strip = (v: any) => JSON.parse(JSON.stringify(v));
  const section = async (name: string) => JSON.parse((await audit(f, ['collect', d, '--section', name, '--days', '14'])).stdout)[name];
  const learning = await section('learning');
  expect(learning.role_review.data).toEqual(await verbOut(f, 'role-review.ts', [d, 'pending']));
  expect(learning.patterns.data).toEqual(await verbOut(f, 'observations.ts', ['patterns', d]));
  expect(learning.knowledge.data).toEqual(await verbOut(f, 'knowledge-lint.ts', [d]));
  const inventory = await section('inventory');
  expect(inventory.duties.data).toEqual(await verbOut(f, 'duties.ts', ['summary', d]));
  expect(inventory.skills.data).toEqual(await verbOut(f, 'skills.ts', ['usage']));
  const proactive = await verbOut(f, 'task.ts', ['list', d, '--all', '--dedupe-prefix', 'proactive:', '--json', '--limit', '1000']);
  expect(inventory.proactive.data.rows).toEqual(proactive.rows.map((r: any) => ({ dedupe_key: r.dedupe_key, title: r.title, closed_by: r.closed_by })));
  const work = await section('work');
  const open = await verbOut(f, 'task.ts', ['list', d, '--open', '--limit', '20', '--json']);
  expect(work.open.data.rows).toEqual(strip(open.rows));
  expect(work.outcomes.data.rows).toEqual((await verbOut(f, 'task-report.ts', [d, '--recent', '--limit', '20'])).rows);
  const cost = await section('cost');
  expect(cost.reflect.data).toEqual(await verbOut(f, 'cost-report.ts', ['reflect', d, '14']));
  const followUps = await section('follow_ups');
  expect(followUps.later.data).toEqual(await verbOut(f, 'later.ts', ['list', d, '--claim-prefix', 'audit:']));
}, 240_000);

test('a failed or unavailable source keeps its status and the rest of its section stays ok', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.configDir, '.claude.json'), '{'); // skills usage: unavailable
  fs.writeFileSync(path.join(f.hermit, 'state', 'role-review.json'), 'not json'); // role-review: error
  fs.rmSync(path.join(f.hermit, 'state', 'reflection-state.json'));
  const out = JSON.parse((await audit(f, ['collect', f.hermit])).stdout);
  expect(out.inventory.skills.status).toBe('unavailable');
  expect(out.inventory.duties.status).toBe('ok');
  expect(out.learning.role_review.status).not.toBe('ok');
  expect(out.learning.reflection).toEqual({ status: 'unavailable', from: 'state/reflection-state.json', data: null });
  expect(out.learning.patterns.status).toBe('ok');
  expect(out.learning.knowledge.status).toBe('ok');
}, 240_000);

test('all three calls stay under 30,000 characters with many large task records', async () => {
  const f = fixture({ tasks: 34, bigTasks: true });
  const overview = await audit(f, ['collect', f.hermit]);
  expect(overview.stdout.length).toBeLessThan(LIMIT);
  expect(JSON.parse(overview.stdout).work.open.status).toBe('ok');
  const work = await audit(f, ['collect', f.hermit, '--section', 'work']);
  expect(work.stdout.length).toBeLessThan(LIMIT);
  const s = await audit(f, ['search', f.hermit, 'Task', '--limit=200']);
  expect(s.stdout.length).toBeLessThan(LIMIT);
  expect(JSON.parse(s.stdout).hits.length).toBeGreaterThan(0);
}, 240_000);

test('an audit check-back older than ten other later rows still appears in follow_ups', async () => {
  const f = fixture();
  const ledger = path.join(f.hermit, 'state', 'hypotheses.jsonl');
  const row = (id: string, claim: string) => JSON.stringify({ id, claim, cmd: 'true', due: '2026-01-01T00:00:00Z', origin: 'operator', session: null, created_at: '2026-01-01T00:00:00Z', state: 'held' });
  const lines = [row('check-back', 'audit:A-20260101-0900#1 fix held')];
  for (let i = 0; i < 12; i++) lines.push(row(`other-${i}`, 'unrelated'));
  fs.writeFileSync(ledger, lines.join('\n') + '\n');
  const out = JSON.parse((await audit(f, ['collect', f.hermit, '--section', 'follow_ups'])).stdout);
  expect(out.follow_ups.later.data.rows.map((r: any) => r.id)).toEqual(['check-back']);
}, 240_000);

test('search reports coverage and the chat log state', async () => {
  const f = fixture();
  const hit = JSON.parse((await audit(f, ['search', f.hermit, 'watering'])).stdout);
  expect(hit.covered).toEqual(['sessions', 'compiled', 'tasks', 'proposals_archive', 'chat_log']);
  expect(hit.chat_log).toBe('ok');
  expect(hit.hits.some((h: any) => h.source === 'channel')).toBe(true);
  const broken = fixture();
  fs.writeFileSync(path.join(broken.hermit, 'state', 'channel-log.sqlite'), 'broken');
  expect(JSON.parse((await audit(broken, ['search', broken.hermit, 'watering'])).stdout).chat_log).toBe('unreadable');
  fs.rmSync(path.join(broken.hermit, 'state', 'channel-log.sqlite'));
  expect(JSON.parse((await audit(broken, ['search', broken.hermit, 'watering'])).stdout).chat_log).toBe('absent');
  const chatFlag = await audit(f, ['search', f.hermit, 'watering', '--chat=fakechat:100']);
  expect(chatFlag.exitCode).toBe(1);
}, 240_000);

test('routines lists saved flows by failures, never their recorded URLs, and drops them with the browser off', async () => {
  const f = fixture();
  const res = await audit(f, ['collect', f.hermit, '--days', '7']);
  expect(res.stdout).not.toContain('planted');
  const flows = JSON.parse(res.stdout).routines.flows;
  expect(flows).toMatchObject({ status: 'ok', from: 'browser flows' });
  expect(flows.data.flows).toEqual([
    { name: 'orders', origin: 'shop.example', created_at: '2026-11-01T08:00:00Z', verified_at: '2026-11-02T08:00:00Z',
      failed: { auth_expired: 2, other: 1 }, failed_total: 3, last_failure: expect.any(String) },
    { name: 'stock', origin: 'shop.example', created_at: '2026-11-01T08:00:00Z', verified_at: expect.any(String),
      failed: {}, failed_total: 0, last_failure: null },
  ]);
  expect(flows.data.no_file).toEqual([{ name: 'digest', failed: { missing: 1 }, failed_total: 1, last_failure: expect.any(String) }]);
  expect(flows.data).toMatchObject({ unreadable: ['shop.example/broken.json'], malformed_rows: 1 });
  const narrow = JSON.parse((await audit(f, ['collect', f.hermit, '--days', '1', '--section', 'routines'])).stdout);
  expect(narrow.routines.flows.data.flows[0]).toMatchObject({ name: 'orders', failed_total: 0 });
  const cfg = JSON.parse(fs.readFileSync(path.join(f.hermit, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(f.hermit, 'config.json'), JSON.stringify({ ...cfg, browser: { enabled: false } }));
  const off = JSON.parse((await audit(f, ['collect', f.hermit, '--section', 'routines'])).stdout);
  expect(off.routines).not.toHaveProperty('flows');
}, 240_000);

test('a state folder that is not this project\'s is refused', async () => {
  const f = fixture();
  const other = fixture();
  const res = await runScript('hermit-audit.ts', { args: ['collect', other.hermit], cwd: f.root, env: f.env });
  expect(res.exitCode).toBe(1);
  expect(JSON.parse(res.stdout).error).toStartWith('foreign_state_dir:');
}, 60_000);
