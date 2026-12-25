// eval-report over result files in the shape Claude Code 2.1.358 saves.
// Usage: bun run test hermitd -- tests/eval-report.test.ts   (from the repo root)

import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript } from './helpers/run';

// Serial: the tests share one folder variable.
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-report-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const run = (passed: boolean, extra: object = {}) => ({
  score: passed ? 1 : 0.5, passed, costUsd: 0.2, judgeCostUsd: 0.01, durationSeconds: 10, error: null, skippedPaidGraders: false,
  graders: [
    { name: 'used-skill', passed, weight: 1, scored: true, explanation: 'PRIVATE' },
    { name: 'replied', passed: true, weight: 1, scored: true, evidence: 'PRIVATE' },
  ], ...extra,
});
const GRADERS = [{ name: 'used-skill', type: 'tool_used', config: { tool: 'Skill' } }, { name: 'replied', type: 'tool_used', config: { tool: 'reply' } }];

function save(folder: string, cases: Record<string, object[]>, { model = 'claude-sonnet-5-6', arm = 'with' } = {}) {
  const p = path.join(dir, folder);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'aggregate-result.json'), JSON.stringify({
    schemaVersion: 1, claudeVersion: '2.1.358', partial: false, suite: { modelOverride: model, judgeModel: 'claude-sonnet-5-5', threshold: 1 },
    cases: Object.entries(cases).map(([id, runs]) => ({ name: path.basename(id), dir: `evals/${id}`, promptMarkdown: 'PRIVATE', graders: GRADERS, arms: { [arm]: runs } })),
  }));
}
async function report(...args: string[]) {
  const r = await runScript('eval-report.ts', { cwd: dir, args });
  expect(r.stderr).toBe('');
  expect(r.stdout).not.toContain('PRIVATE');
  return { code: r.exitCode, json: JSON.parse(r.stdout) };
}
const times = (n: number, passed: boolean) => Array.from({ length: n }, () => run(passed));

test.serial('a builder suite of flat cases is summed per case and as a whole', async () => {
  save('mine', { refunds: [run(true), run(false), run(true)], 'example-reply': times(3, true) });
  const { json } = await report('mine');
  expect(json.meta.models).toEqual({ sonnet: 'claude-sonnet-5-6' });
  expect(json.cases.refunds.sonnet).toEqual({ passed: 2, runs: 3, all_passed: false, usd_per_run: 0.2, seconds_per_run: 10 });
  expect(json.suites).toEqual({ all: json.total });
  expect(json.total.sonnet).toEqual({ passed: 5, runs: 6, cases: 2, all_passed: 1, usd_per_run: 0.2, seconds_per_run: 10 });
});

test.serial('repeats of a missed case count for that case and not for its suite', async () => {
  save('out/group-1', { 'chat/a': [run(false)], 'chat/b': [run(true)] });
  save('out/rerun-1', { 'chat/a': Array.from({ length: 4 }, () => run(true, { costUsd: 4, durationSeconds: 40 })) });
  const { json } = await report('out');
  expect(json.cases['chat/a'].sonnet).toMatchObject({ passed: 4, runs: 5, first: { passed: 0, runs: 1 } });
  expect(json.suites.chat.sonnet).toMatchObject({ passed: 1, runs: 2, usd_per_run: 0.2, seconds_per_run: 10 });
  expect((await report('out/group-1', 'out/rerun-1')).json).toEqual(json);
  expect((await report('out/rerun-1')).json.total.sonnet).toMatchObject({ passed: 4, runs: 4 });
});

test.serial('a report is the baseline for the next version, and only a drop beyond chance is called worse', async () => {
  save('old', { a: times(20, true), b: times(20, true), gone: times(20, false) }, { model: 'claude-sonnet-5-5' });
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify((await report('old')).json));
  save('same', { a: [...times(19, true), run(false)], b: times(20, true), added: times(20, false) });
  const same = (await report('same', '--baseline', 'old.json')).json;
  expect(same.total.sonnet).toMatchObject({ compared_cases: 2, change: -2.5, verdict: 'no_change_seen' });
  expect(same.meta.baseline.models).toEqual({ sonnet: 'claude-sonnet-5-5' });
  expect(same.cases.a.sonnet.baseline).toEqual({ passed: 20, runs: 20 });
  expect(same.cases.added.sonnet).not.toHaveProperty('baseline');
  save('worse', { a: times(20, false), b: times(20, true) });
  expect((await report('worse', '--baseline', 'old.json')).json.total.sonnet).toMatchObject({ change: -50, verdict: 'worse' });
  // Two against two proves nothing, however large the change.
  save('few', { a: times(2, true) });
  fs.writeFileSync(path.join(dir, 'few.json'), JSON.stringify((await report('few')).json));
  save('fewer', { a: times(2, false) });
  expect((await report('fewer', '--baseline', 'few.json')).json.total.sonnet).toMatchObject({ change: -100, verdict: 'no_change_seen' });
});

test.serial('a run that was never graded is left out, a timed-out graded run is not', async () => {
  save('out', { a: [run(true), run(false, { error: 'API error 529', graders: [] }), run(false, { skippedPaidGraders: true }), run(false, { error: 'timed out after 300s' })] });
  expect((await report('out')).json.cases.a.sonnet).toMatchObject({ passed: 1, runs: 2, unscored: 2 });
});

test.serial('without skills, graders that need the Skill tool do not count, and a run that opened a skill file is counted apart', async () => {
  const trace = path.join(dir, 'trace.jsonl');
  const call = (file_path: string, is_error = false) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error }] } }].map(line => JSON.stringify(line)).join('\n');
  const init = (...tools: string[]) => JSON.stringify({ type: 'system', subtype: 'init', tools });
  fs.writeFileSync(trace, `${init('Read')}\n${call('/p/skills/brief/SKILL.md')}\n`);
  save('out', { a: [run(false, { tracePath: trace }), run(false)] });
  expect((await report('out')).json.cases.a.sonnet).toMatchObject({ passed: 0 });
  const { json } = await report('out', '--ignore-skill-graders');
  expect(json.meta.skill_graders).toBe('ignored');
  expect(json.cases.a.sonnet).toMatchObject({ passed: 1, runs: 1, read_skill_files: 1 });
  // A read that failed showed nothing.
  fs.writeFileSync(trace, `${init('Read')}\n${call('/p/skills/brief/SKILL.md', true)}\n`);
  expect((await report('out', '--ignore-skill-graders')).json.cases.a.sonnet).not.toHaveProperty('read_skill_files');
  // The full plugin opens a skill's other files as part of its work.
  fs.writeFileSync(trace, `${init('Read', 'Skill')}\n${call('/p/skills/brief/reference.md')}\n`);
  const full = (await report('out', '--ignore-skill-graders')).json.cases.a.sonnet;
  expect(full).toMatchObject({ passed: 2, runs: 2 });
  expect(full).not.toHaveProperty('read_skill_files');
  fs.writeFileSync(path.join(dir, 'strict.json'), JSON.stringify((await report('out')).json));
  expect(await report('out', '--ignore-skill-graders', '--baseline', 'strict.json')).toEqual({ code: 1, json: { error: 'baseline_skill_graders_differ' } });
});

test.serial('--arm without reads the no-plugin arm', async () => {
  save('out', { a: times(2, true) }, { arm: 'without' });
  expect((await report('out', '--arm', 'without')).json.cases.a.sonnet.runs).toBe(2);
});

test.serial('bad input is one error token at exit 1', async () => {
  save('mixed/one', { a: times(1, true) });
  save('mixed/two', { a: times(1, true) }, { model: 'claude-sonnet-5-5' });
  fs.mkdirSync(path.join(dir, 'empty'));
  for (const [args, error] of [[[], 'usage'], [['nowhere'], 'folder_not_found:nowhere'], [['empty'], 'no_results'],
    [['mixed'], 'mixed_models:sonnet'], [['mixed/one', '--baseline', 'nowhere.json'], 'unreadable_baseline']] as const) {
    expect(await report(...args)).toEqual({ code: 1, json: { error } });
  }
});
