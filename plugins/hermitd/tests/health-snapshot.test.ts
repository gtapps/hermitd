import { describe, expect, test, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { encodeTask, type Task } from '../scripts/lib/tasks';
import { freshDirFactory } from './helpers/workdir';

const SCRIPT = path.resolve(import.meta.dir, '../scripts/health-snapshot.ts');
const { freshDir, cleanup } = freshDirFactory('hermitd-health-snapshot-');

afterAll(cleanup);

function makeProject(): { root: string; hermit: string } {
  const root = freshDir();
  const hermit = path.join(root, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  return { root, hermit };
}

function writeTask(hermit: string, overrides: Partial<Task> & { id: string; title: string }): void {
  const tasksDir = path.join(hermit, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const now = '2026-12-10T10:00:00.000Z';
  const opened = overrides.opened_at ?? overrides.created ?? now;
  const record: Task = {
    id: overrides.id,
    type: 'task',
    title: overrides.title,
    created: opened,
    summary: overrides.summary ?? 'summary',
    audience: overrides.audience ?? 'operator',
    status: overrides.status ?? 'open',
    opened_at: opened,
    requester: overrides.requester ?? 'operator',
    handle: overrides.handle ?? overrides.id.toLowerCase(),
    owner: overrides.owner ?? 'resident',
    closed_at: overrides.closed_at ?? null,
    closed_by: overrides.closed_by ?? null,
    closed_actor: overrides.closed_actor ?? null,
    closed_reason: overrides.closed_reason ?? null,
    requester_name: null,
    origin_message_id: null,
    approver: null,
    due: null,
    conversation: null,
    card_chat_id: null,
    card_message_id: null,
    waiting_on: overrides.waiting_on ?? null,
    waiting_label: overrides.waiting_label ?? null,
    waiting_since: overrides.waiting_since ?? null,
    result: overrides.result ?? null,
    result_at: overrides.result_at ?? null,
    stall_at: null,
    stall_status: null,
    stall_next: null,
    dedupe_key: null,
    check: null,
    last_worker: null,
    kind: overrides.kind ?? null,
    decision: overrides.decision ?? null,
    approved_rev: overrides.approved_rev ?? null,
    approved_by: overrides.approved_by ?? null,
    source: overrides.source ?? null,
    category: overrides.category ?? null,
    report_id: null,
    report_kind: null,
    delivery: null,
    receipt_report_id: null,
    account: null,
    muted: false,
    delegated: false,
    tags: overrides.tags ?? null,
    claims: [],
    result_rev: overrides.result_rev ?? 0,
    body: overrides.body ?? '',
  };
  fs.writeFileSync(path.join(tasksDir, `${record.id}.md`), encodeTask(record));
}

function runSnapshot(root: string, args: string[] = ['.hermit']): { code: number; stdout: string; json: any } {
  const proc = Bun.spawnSync([process.execPath, SCRIPT, ...args], {
    cwd: root,
    env: { ...process.env, AGENT_DIR: path.join(root, '.hermit') },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdout = proc.stdout.toString();
  let json: any = null;
  try { json = JSON.parse(stdout); } catch {}
  return { code: proc.exitCode ?? 1, stdout, json };
}

describe('health-snapshot', () => {
  test('populates every section from fixtures and respects --lint', () => {
    const { root, hermit } = makeProject();
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();

    fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({
      routines: [
        { id: 'hermitd:reflect', schedule: '0 9 * * *', skill: 'hermitd:reflect', enabled: true },
        { id: 'hermitd:dream', schedule: '0 1 * * *', skill: 'hermitd:dream', enabled: false },
      ],
      channels: {
        primary: 'telegram',
        telegram: { default_chat_id: '12345' },
        discord: {},
      },
      health: { model: 'haiku', effort: 'medium' },
    }));

    fs.writeFileSync(path.join(hermit, 'state/alert-state.json'), JSON.stringify({
      alerts: {
        'checklist:disk': { text: 'Disk space low', first_seen: fiveDaysAgo, last_seen: twoDaysAgo, suppressed: false },
        'checklist:old': { text: 'Suppressed warning', first_seen: tenDaysAgo, last_seen: twoDaysAgo, suppressed: true },
      },
    }));

    fs.writeFileSync(path.join(hermit, 'state/reflection-state.json'), JSON.stringify({
      last_reflection: twoDaysAgo,
      counters: { total_runs: 7, empty_runs: 3, proposals_created: 2, since: '2026-11-01' },
    }));

    fs.writeFileSync(path.join(hermit, 'state/routine-metrics.jsonl'), [
      JSON.stringify({ ts: twoDaysAgo, routine_id: 'hermitd:reflect', event: 'started' }),
      JSON.stringify({ ts: twoDaysAgo, routine_id: 'hermitd:reflect', event: 'fired' }),
    ].join('\n') + '\n');

    fs.writeFileSync(path.join(hermit, 'state/proposal-metrics.jsonl'), [
      JSON.stringify({ type: 'responded', proposal_id: 'T-20261201-000002', action: 'accept', ts: fiveDaysAgo }),
    ].join('\n') + '\n');

    writeTask(hermit, {
      id: 'T-20261201-000001',
      title: 'Waiting proposal',
      kind: 'proposal',
      decision: JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 1 }),
      waiting_on: 'admin',
      waiting_since: twoDaysAgo,
      opened_at: twoDaysAgo,
    });
    writeTask(hermit, {
      id: 'T-20261201-000002',
      title: 'Approved open proposal',
      kind: 'proposal',
      decision: JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 1 }),
      approved_rev: '1',
      opened_at: tenDaysAgo,
    });
    writeTask(hermit, {
      id: 'T-20261201-000003',
      title: 'Closed task with lesson',
      status: 'closed',
      closed_by: 'confirmed',
      closed_at: twoDaysAgo,
      body: '## Lessons\n- Always verify the lockfile before upgrading\n',
    });

    fs.mkdirSync(path.join(hermit, 'raw/.archive'), { recursive: true });
    fs.mkdirSync(path.join(hermit, 'compiled'), { recursive: true });
    fs.writeFileSync(path.join(hermit, 'raw/note.md'), '---\ntype: note\ncreated: 2026-12-10\n---\nHello\n');
    fs.writeFileSync(path.join(hermit, 'compiled/topic.md'), '---\ntype: topic\n---\nCompiled\n');
    fs.writeFileSync(path.join(hermit, 'raw/.archive/old.md'), '---\ntype: note\n---\nOld\n');

    const res = runSnapshot(root);
    expect(res.code).toBe(0);
    expect(res.stdout.length).toBeLessThan(30_000);
    expect(Object.keys(res.json).sort()).toEqual(['alerts', 'channels', 'dispatch', 'knowledge', 'recent', 'routines', 'tasks']);

    expect(res.json.alerts.status).toBe('ok');
    expect(res.json.alerts.active_count).toBe(1);
    expect(res.json.alerts.oldest_active.text).toBe('Disk space low');
    expect(res.json.alerts.oldest_active.age_days).toBeGreaterThanOrEqual(4);
    expect(res.json.alerts.suppressed_count).toBe(1);
    expect(res.json.alerts.oldest_suppressed.text).toBe('Suppressed warning');

    expect(res.json.tasks.status).toBe('ok');
    expect(res.json.tasks.open_total).toBe(2);
    expect(res.json.tasks.pending_decisions.count).toBe(1);
    expect(res.json.tasks.pending_decisions.longest_wait_hours).toBeGreaterThanOrEqual(47);
    expect(res.json.tasks.proposals.waiting_count).toBe(1);
    expect(res.json.tasks.proposals.approved_open_count).toBe(1);
    expect(res.json.tasks.proposals.oldest_approved).toHaveLength(1);
    expect(res.json.tasks.proposals.oldest_approved[0].id).toBe('T-20261201-000002');
    expect(res.json.tasks.proposals.oldest_approved[0].days_open).toBeGreaterThanOrEqual(4);

    expect(res.json.routines.status).toBe('ok');
    expect(res.json.routines.items).toHaveLength(2);
    expect(res.json.routines.items[0].id).toBe('hermitd:reflect');
    expect(res.json.routines.items[0].fire_count).toBe(1);
    expect(res.json.routines.items[1].enabled).toBe(false);
    expect(res.json.routines.reflect).toEqual({
      status: 'ok',
      last_reflection: twoDaysAgo,
      total_runs: 7,
      empty_runs: 3,
      proposals_created: 2,
      since: '2026-11-01',
    });

    expect(res.json.knowledge.status).toBe('ok');
    expect(res.json.knowledge.counts).toEqual({ raw: 1, compiled: 1, archived: 1 });
    expect('findings' in res.json.knowledge).toBe(false);

    expect(res.json.channels.status).toBe('ok');
    expect(res.json.channels.items).toEqual([
      { name: 'telegram', ready: true },
      { name: 'discord', ready: false },
    ]);

    expect(res.json.recent.status).toBe('ok');
    expect(res.json.recent.items.some((r: any) => r.lessons.includes('Always verify the lockfile before upgrading'))).toBe(true);

    expect(res.json.dispatch).toEqual({ model: 'haiku', effort: 'medium' });

    // With --lint, findings are included
    const lintRes = runSnapshot(root, ['.hermit', '--lint']);
    expect(lintRes.code).toBe(0);
    expect('findings' in lintRes.json.knowledge).toBe(true);
    expect(typeof lintRes.json.knowledge.findings).toBe('object');
  });

  test('handles missing sources gracefully with exit 0 and null dispatch defaults', () => {
    const { root, hermit } = makeProject();
    // Remove state dir contents completely — nothing exists in .hermit/state
    const res = runSnapshot(root);
    expect(res.code).toBe(0);
    expect(res.json.alerts.status).toBe('unavailable');
    expect(res.json.tasks.status).toBe('ok');
    expect(res.json.tasks.open_total).toBe(0);
    expect(res.json.tasks.proposals).toEqual({ waiting_count: 0, approved_open_count: 0, oldest_approved: [] });
    expect(res.json.routines.status).toBe('unavailable');
    expect(res.json.routines.reflect.status).toBe('unavailable');
    expect(res.json.channels.status).toBe('unavailable');
    expect(res.json.dispatch).toEqual({ model: null, effort: null });

    // Verify it wrote nothing
    expect(fs.readdirSync(path.join(hermit, 'state'))).toEqual([]);
  });

  test('stays under 30,000 characters even with huge task lessons', () => {
    const { root, hermit } = makeProject();
    fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({ routines: [], channels: {} }));
    const huge = 'x'.repeat(12_000);
    for (let i = 1; i <= 5; i++) {
      writeTask(hermit, {
        id: `T-20261201-00000${i}`,
        title: `Task ${i}`,
        status: 'closed',
        closed_by: 'confirmed',
        closed_at: `2026-12-0${i}T10:00:00.000Z`,
        body: `## Lessons\n- ${huge}\n- ${huge}\n`,
      });
    }
    const res = runSnapshot(root);
    expect(res.code).toBe(0);
    expect(res.stdout.length).toBeLessThanOrEqual(30_000);
    expect(res.json.recent.items.length).toBeGreaterThan(0);
  });

  test('rejects unknown flags with exit 1 and JSON error', () => {
    const { root } = makeProject();
    const res = runSnapshot(root, ['.hermit', '--bogus']);
    expect(res.code).toBe(1);
    expect(res.json).toEqual({ error: 'invalid_arguments' });
  });
});
