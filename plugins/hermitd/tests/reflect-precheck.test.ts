import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import { runScript, runPinnedScript, PLUGIN_ROOT } from './helpers/run';
import { withDir, hermit, write, readJson } from './helpers/workdir';
import { isoSec, daysAgo } from './helpers/fixture-dates';
import { reflectProposalMetrics, reflectSuppressions } from '../scripts/lib/proposals/metrics';

const runReflectPrecheck = (dir: string, opts: { cwd?: string; env?: Record<string, string> } = {}) =>
  runPinnedScript('reflect-precheck.ts', hermit(dir), [hermit(dir), PLUGIN_ROOT], opts);

async function seedComputeActivity(dir: string) {
  const opened = await runScript('task.ts', { args: ['open', hermit(dir), '--title', 'Compute activity', '--requester', 'operator', '--done', 'Verified'], cwd: dir });
  expect(opened.exitCode).toBe(0);
  const id = JSON.parse(opened.stdout).id;
  const result = await runScript('task.ts', { args: ['block', hermit(dir), id, '--result-stdin'], stdin: 'Completed work', cwd: dir });
  expect(result.exitCode).toBe(0);
}

function seedReflect(dir: string, stateJson: object) {
  write(hermit(dir, 'config.json'), '{"timezone":"UTC"}');
  write(hermit(dir, 'state', 'runtime.json'), '{}');
  fs.mkdirSync(hermit(dir, 'proposals'), { recursive: true });
  // Default a recent behavior-digest cursor so the weekly `behavior` phase stays
  // quiet unless a test opts in (callers override by including the key).
  write(hermit(dir, 'state', 'reflection-state.json'),
    JSON.stringify({ last_behavior_digest_at: isoSec(new Date()), ...stateJson }));
}

describe('reflect-precheck', () => {
  const since30 = () => isoSec(daysAgo(30));

  // 21. EMPTY — all timestamps recent, session idle, no accepted proposals
  test('reflect-precheck (EMPTY: no due phases)', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      last_reflection: today, last_resolution_check: null, last_digest_at: today,
      counters: { total_runs: 5, empty_runs: 2, runs_with_candidates: 3, last_run_at: today, since: since30() },
    });
    // No cost log or task results newer than last_run_at
    const r = await runReflectPrecheck(dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trimEnd()).toBe('{"status":"empty"}');
  }));

  // 22. EMPTY path leaves frozen SHELL.md unchanged.
  test('reflect-precheck (EMPTY: frozen SHELL.md is unchanged)', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      last_reflection: today,
      counters: { total_runs: 1, empty_runs: 0, last_run_at: today, since: since30() },
    });
    const frozen = '# Frozen journal\n';
    write(hermit(dir, 'sessions', 'SHELL.md'), frozen);
    await runReflectPrecheck(dir);
    expect(fs.readFileSync(hermit(dir, 'sessions', 'SHELL.md'), 'utf-8')).toBe(frozen);
  }));

  // 23. EMPTY path: empty_runs incremented in reflection-state.json
  test('reflect-precheck (EMPTY: empty_runs incremented)', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      counters: { total_runs: 3, empty_runs: 1, runs_with_candidates: 2, last_run_at: today, since: since30() },
    });
    await runReflectPrecheck(dir);
    const d = readJson(hermit(dir, 'state', 'reflection-state.json'));
    expect(d.counters.empty_runs).toBe(2);
    expect(d.counters.total_runs).toBe(4);
  }));

  // 24. RUN — resolution_check due (accepted proposal + last_resolution_check > 7 days)
  test('reflect-precheck ignores obsolete resolution_check', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      counters: { total_runs: 5, empty_runs: 2, last_run_at: today, since: since30() },
      last_resolution_check: '2026-04-01T00:00:00Z',
    });
    write(hermit(dir, 'proposals', 'PROP-001.md'),
      '---\nstatus: accepted\naccepted_date: 2026-04-01\ntitle: Test\n---\nBody\n');
    const r = await runReflectPrecheck(dir);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'empty' });
  }));

  // 24b. RUN — resolution_check due via new-format proposal filename (PROP-NNN-slug-HHMMSS.md)
  test('reflect-precheck ignores accepted legacy proposal files', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      counters: { total_runs: 5, empty_runs: 2, last_run_at: today, since: since30() },
      last_resolution_check: '2026-04-01T00:00:00Z',
    });
    write(hermit(dir, 'proposals', 'PROP-002-test-new-format-103612.md'),
      '---\nid: PROP-002-test-new-format-103612\nstatus: accepted\naccepted_date: 2026-04-01\ntitle: Test new format\n---\nBody\n');
    const r = await runReflectPrecheck(dir);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'empty' });
  }));

  // 25. RUN: compute activity from a new task result
  test('reflect-precheck (RUN: compute activity detected)', withDir(async (dir) => {
    seedReflect(dir, {
      counters: { total_runs: 2, empty_runs: 1, last_run_at: '2026-01-01T00:00:00Z', since: since30() },
    });
    await seedComputeActivity(dir);
    const r = await runReflectPrecheck(dir);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'run', phases: { compute: true }, phase: 'adult' });
  }));

  test('reflect-precheck ignores a large frozen journal and omits archive_due', withDir(async (dir) => {
    seedReflect(dir, {
      counters: { total_runs: 2, empty_runs: 1, last_run_at: '2026-01-01T00:00:00Z', since: since30() },
    });
    const frozen = '# Frozen journal\n' + 'Historical work\n'.repeat(450);
    write(hermit(dir, 'sessions', 'SHELL.md'), frozen);
    await seedComputeActivity(dir);
    const result = await runReflectPrecheck(dir);
    expect(JSON.parse(result.stdout).phases.compute).toBe(true);
    expect(result.stdout).not.toContain('archive_due');
    expect(fs.readFileSync(hermit(dir, 'sessions', 'SHELL.md'), 'utf-8')).toBe(frozen);
    expect(fs.existsSync(hermit(dir, 'sessions', 'snapshots'))).toBe(false);
  }));

  test('reflect-precheck --quick: empty with no records, a run hash under --force', withDir(async (dir) => {
    seedReflect(dir, {});
    const quick = (flags: string[]) => runPinnedScript('reflect-precheck.ts', hermit(dir), [hermit(dir), PLUGIN_ROOT, ...flags]);
    expect((await quick(['--quick'])).stdout.trimEnd()).toBe('{"status":"empty"}');
    const forced = JSON.parse((await quick(['--quick', '--force'])).stdout);
    expect(forced.status).toBe('run');
    expect(forced.hash).toMatch(/^[0-9a-f]{64}$/);
  }));

});

describe('reflect-precheck proposal_metrics', () => {
  const triageRow = (verdict: string, extra: object = {}) => ({ ts: isoSec(new Date()), type: 'triage-verdict', verdict, caller: 'reflect', ...extra });
  const seedLedger = (dir: string, rows: (object | string)[]) =>
    write(hermit(dir, 'state', 'proposal-metrics.jsonl'), rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
  const metrics = (dir: string) => reflectProposalMetrics(hermit(dir));
  const repeat = (n: number, row: object) => Array.from({ length: n }, () => row);

  test('counts only reflect triage rows', withDir(async (dir) => {
    seedLedger(dir, [
      ...repeat(4, triageRow('SUPPRESS', { code: 'weak-recurrence' })),
      triageRow('CREATE'),
      ...repeat(6, triageRow('CREATE', { caller: 'proposal-create' })),
      triageRow('CREATE', { caller: 'scheduled-checks' }),
    ]);
    const m = metrics(dir);
    expect(m.triage_window).toEqual({ create: 1, suppress: 4, verdicts: 5 });
    expect(m.flags).toEqual(['proposal-triage']);
  }));

  test('keeps the last 20 verdicts', withDir(async (dir) => {
    seedLedger(dir, [...repeat(5, triageRow('SUPPRESS')), ...repeat(20, triageRow('CREATE'))]);
    const m = metrics(dir);
    expect(m.triage_window).toEqual({ create: 20, suppress: 0, verdicts: 20 });
    expect(m.flags).toEqual([]);
  }));

  test('leaves out covered-by-memory and DUPLICATE, counts SUPPRESS rows without code', withDir(async (dir) => {
    seedLedger(dir, [
      ...repeat(5, triageRow('SUPPRESS', { code: 'covered-by-memory' })),
      ...repeat(3, triageRow('DUPLICATE')),
      triageRow('SUPPRESS'),
      triageRow('CREATE'),
    ]);
    expect(metrics(dir).triage_window).toEqual({ create: 1, suppress: 1, verdicts: 2 });
  }));

  test.each([
    [4, 0, false],
    [4, 1, true],
    [3, 2, false],
  ])('flag boundary: %i suppress, %i create -> %p', (suppress, create, flagged) => withDir(async (dir) => {
    seedLedger(dir, [...repeat(suppress, triageRow('SUPPRESS')), ...repeat(create, triageRow('CREATE'))]);
    expect(metrics(dir).flags.includes('proposal-triage')).toBe(flagged);
  })());

  test('reflectSuppressions counts reflect suppressions from every gate, by code', withDir(async (dir) => {
    const gateRow = (gate: string, verdict: string, extra: object = {}) => ({ ts: isoSec(new Date()), type: 'gate-verdict', gate, verdict, caller: 'reflect', ...extra });
    seedLedger(dir, [
      ...repeat(3, triageRow('SUPPRESS', { code: 'weak-consequence' })),
      triageRow('SUPPRESS', { code: 'no-evidence' }),
      triageRow('SUPPRESS'),
      triageRow('CREATE'),
      triageRow('DUPLICATE'),
      triageRow('SUPPRESS', { code: 'weak-consequence', caller: 'proposal-create' }),
      gateRow('citation', 'SUPPRESS', { code: 'no-sessions' }),
      gateRow('ledger', 'SUPPRESS', { code: 'no-evidence' }),
      gateRow('citation', 'ACCEPT'),
      { ts: isoSec(new Date()), type: 'gate-failed', agent: 'proposal-triage', verdict: 'SUPPRESS' },
      'not json',
    ]);
    expect(reflectSuppressions(hermit(dir))).toEqual({
      total: 7,
      by_code: { 'weak-consequence': 3, 'no-evidence': 2, unknown: 1, 'no-sessions': 1 },
    });
    expect(reflectSuppressions(hermit(dir, 'absent'))).toEqual({ total: 0, by_code: {} });
  }));

  test('last_30d counts created by source and responded by action', withDir(async (dir) => {
    const recent = isoSec(daysAgo(3));
    const old = isoSec(daysAgo(40));
    seedLedger(dir, [
      { ts: recent, type: 'created', proposal_id: 'a', source: 'operator-request' },
      { ts: recent, type: 'created', proposal_id: 'b', source: 'operator-request' },
      { ts: recent, type: 'created', proposal_id: 'c', source: 'auto-detected' },
      { ts: recent, type: 'responded', proposal_id: 'a', action: 'accept' },
      { ts: recent, type: 'responded', proposal_id: 'b', action: 'dismiss' },
      { ts: old, type: 'created', proposal_id: 'd', source: 'manual' },
      { ts: old, type: 'responded', proposal_id: 'd', action: 'dismiss' },
      { ts: 'not a date', type: 'responded', proposal_id: 'e', action: 'defer' },
      'not json',
    ]);
    expect(metrics(dir).last_30d).toEqual({
      created: { 'operator-request': 2, 'auto-detected': 1 },
      responded: { accept: 1, dismiss: 1 },
    });
  }));

  test('last_30d keeps the most frequent sources and folds the rest into other', withDir(async (dir) => {
    const ts = isoSec(daysAgo(1));
    seedLedger(dir, [
      ...repeat(5, { ts, type: 'created', proposal_id: 'x', source: 'operator-request' }),
      ...Array.from({ length: 12 }, (_, i) => ({ ts, type: 'created', proposal_id: `p${i}`, source: `custom-${i}` })),
    ]);
    const created = metrics(dir).last_30d.created;
    expect(Object.keys(created)).toHaveLength(8);
    expect(created['operator-request']).toBe(5);
    expect(created.other).toBe(6);
  }));

  test('a missing ledger gives zero counts', withDir(async (dir) => {
    expect(metrics(dir)).toEqual({
      flags: [],
      triage_window: { create: 0, suppress: 0, verdicts: 0 },
      last_30d: { created: {}, responded: {} },
    });
  }));

  test('run verdict carries proposal_metrics; empty and --quick do not', withDir(async (dir) => {
    const today = isoSec(new Date());
    seedReflect(dir, {
      last_digest_at: today,
      counters: { total_runs: 5, last_run_at: today, since: isoSec(daysAgo(30)) },
    });
    seedLedger(dir, repeat(5, triageRow('SUPPRESS')));
    const empty = await runReflectPrecheck(dir);
    expect(empty.stdout.trimEnd()).toBe('{"status":"empty"}');

    seedReflect(dir, {
      counters: { total_runs: 2, last_run_at: '2026-01-01T00:00:00Z', since: isoSec(daysAgo(30)) },
    });
    await seedComputeActivity(dir);
    const run = JSON.parse((await runReflectPrecheck(dir)).stdout);
    expect(run.status).toBe('run');
    expect(run.proposal_metrics.flags).toEqual(['proposal-triage']);
    expect(run.proposal_metrics.triage_window).toEqual({ create: 0, suppress: 5, verdicts: 5 });

    const quick = await runPinnedScript('reflect-precheck.ts', hermit(dir), [hermit(dir), PLUGIN_ROOT, '--quick', '--force']);
    expect(quick.stdout).not.toContain('proposal_metrics');
  }));
});
