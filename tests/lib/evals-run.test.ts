// scripts/evals.ts against a stub `claude`: what it would start, and that nothing starts without --spend.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { groupCases, loadCases } from '../../scripts/evals';

const ROOT = path.resolve(import.meta.dir, '../..');
let home: string;
let calls: string;

// Records the call, then writes a result for every case left in the plugin copy. MISS names a case that fails,
// LIMITED one whose planned run hits a usage limit, LIMITED_ONCE one where only the first of 3 does; CUT leaves the no-plugin arm empty.
const STUB = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const after = flag => args[args.indexOf(flag) + 1];
const cases = fs.readdirSync('evals', { recursive: true }).filter(f => path.basename(f) === 'case.yaml').map(f => path.dirname(f)).sort();
// This case runs the scaffold from a sibling that may be outside the selection.
if (cases.includes('channel-routing/approval-rules-once')) fs.accessSync('evals/channel-routing/settings-model-change/scaffold.sh');
fs.appendFileSync(process.env.CALLS, JSON.stringify({ args, cases, cwd: process.cwd(), effort: process.env.CLAUDE_CODE_EFFORT_LEVEL, model: process.env.ANTHROPIC_MODEL, config: process.env.CLAUDE_CONFIG_DIR }) + '\\n');
if (process.env.CRASH) process.exit(1);
const runs = Number(after('--runs'));
const cost = Number(process.env.COST ?? 0.1);
const limited = (c, i) => (c === process.env.LIMITED && runs === 1) || (c === process.env.LIMITED_ONCE && runs === 3 && i === 0);
const trace = c => { const f = path.join(process.env.TMPDIR, path.basename(c) + '.jsonl'); fs.writeFileSync(f, c); return f; };
const arm = c => Array.from({ length: runs }, (_, i) => ({ tracePath: limited(c, i) || process.env.NO_TRACE ? '/no/such/trace' : trace(c), passed: c !== process.env.MISS && !limited(c, i), costUsd: cost, durationSeconds: 1, error: limited(c, i) ? 'API error 429' : null, graders: [] }));
const doc = { costUsd: cost * runs * cases.length, partial: false, claudeVersion: 'stub', suite: { modelOverride: after('--model'), threshold: 1 },
  cases: cases.map(c => ({ name: path.basename(c), dir: 'evals/' + c, graders: [], arms: { with: arm(c), ...(after('--ablation') === 'with-without' && { without: process.env.CUT ? [] : arm(c) }) } })) };
fs.writeFileSync(path.join(after('--output-dir'), 'aggregate-result.json'), JSON.stringify(doc));
// A kept sandbox is read-only, with what the plugin wrote sealed inside.
const box = path.join(process.env.TMPDIR, 'claude-eval-' + process.pid);
fs.mkdirSync(path.join(box, 'sealed/home'), { recursive: true });
fs.chmodSync(path.join(box, 'sealed'), 0);
fs.chmodSync(box, 0o500);
`;

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evals-run-')));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/claude'), STUB, { mode: 0o755 });
  calls = path.join(home, 'calls.jsonl');
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function evals(args: string[], env: Record<string, string> = {}) {
  fs.rmSync(calls, { force: true });
  fs.rmSync(path.join(home, 'eval-results'), { recursive: true, force: true });
  const r = Bun.spawnSync([process.execPath, 'scripts/evals.ts', ...args], {
    cwd: ROOT, env: { ...process.env, HOME: home, PATH: `${home}/bin:${process.env.PATH}`, CALLS: calls, ANTHROPIC_MODEL: 'inherited', CLAUDE_CODE_EFFORT_LEVEL: 'max', ...env },
  });
  const started = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const results = path.join(home, 'eval-results/hermitd');
  const out = fs.existsSync(results) ? path.join(results, fs.readdirSync(results)[0]) : '';
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString(), started, out,
    run: out && JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf-8')) };
}

const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('evals run', () => {
  test('without --spend it prints the calls and the price, and starts nothing', () => {
    const r = evals(['run', 'chat-commands', '--model', 'opus']);
    expect(r.code).toBe(0);
    expect(r.started).toEqual([]);
    expect(r.out).toBe('');
    expect(r.stdout).toContain('CLAUDE_CODE_EFFORT_LEVEL=low claude plugin eval . --model claude-opus-5-6');
    expect(r.stdout).toMatch(/Estimate: about \$\d+\.\d\d/);
  });

  test('a paid run pins models and effort, runs a copy outside HOME with only the chosen cases, and repeats a miss', () => {
    const r = evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '20'], { MISS: 'chat-commands/shared-change' });
    expect(r.code).toBe(0);
    const [first, rerun] = r.started;
    expect(r.started).toHaveLength(2);
    expect(first.cases).toHaveLength(3);
    expect(value(first.args, '--model')).toBe('claude-sonnet-5-6');
    expect(value(first.args, '--judge-model')).toMatch(/^claude-sonnet-/);
    expect(first).not.toHaveProperty('effort');
    expect(first).not.toHaveProperty('model');
    expect(first.cwd.startsWith(home)).toBe(false);
    expect(fs.existsSync(path.dirname(path.dirname(first.cwd)))).toBe(false);
    expect(rerun.cases).toEqual(['chat-commands/shared-change']);
    expect(value(rerun.args, '--runs')).toBe('4');
    expect(r.run).toMatchObject({ complete: true, suites: ['chat-commands'] });
    expect(r.run.spent).toBeCloseTo(0.7);
    // The sandbox is gone, and every run's transcript is still there.
    expect(fs.readFileSync(path.join(r.out, 'group-1/transcripts/chat-commands_local-edit-with-1.jsonl'), 'utf-8')).toBe('chat-commands/local-edit');
    expect(fs.readdirSync(path.join(r.out, 'rerun-1/transcripts')).sort()).toEqual([1, 2, 3, 4].map(n => `chat-commands_shared-change-with-${n}.jsonl`));
  });

  test('selecting one case keeps the sibling scaffold it sources', () => {
    const id = 'channel-routing/approval-rules-once';
    const r = evals(['run', id, '--model', 'sonnet', '--spend', '20']);
    expect(r.code).toBe(0);
    expect(r.started[0].cases).toEqual([id]);
  });

  test('the account folder reaches every call, and the results name it', () => {
    const r = evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '20'], { MISS: 'chat-commands/shared-change', CLAUDE_CONFIG_DIR: `${home}/.claude-other` });
    expect(r.started.map(call => call.config)).toEqual([`${home}/.claude-other`, `${home}/.claude-other`]);
    expect(r.run.account).toBe('.claude-other');
    expect(r.stdout).toContain('Account folder: .claude-other');
  });

  test('the limit covers the whole command: a repeat that does not fit is not started', () => {
    const r = evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '2'], { MISS: 'chat-commands/shared-change', COST: '0.5' });
    expect(r.started).toHaveLength(1);
    expect(Number(value(r.started[0].args, '--max-cost-usd'))).toBeLessThan(2);
    expect(r.run).toMatchObject({ complete: false, suites: [] });
    expect(r.code).toBe(1);
  });

  test('a usage limit leaves its suite due without retries and settles the other suite', () => {
    const r = evals(['run', 'about-hermitd', 'chat-commands', '--model', 'sonnet', '--spend', '50'], { LIMITED: 'chat-commands/shared-change' });
    expect(r.started.flatMap(call => call.cases).filter(c => c === 'chat-commands/shared-change')).toHaveLength(1);
    expect(r.run).toMatchObject({ complete: false, suites: ['about-hermitd'] });
    expect(r.code).toBe(1);
  });

  test('only the graded miss repeats in a group with an ungraded case', () => {
    const r = evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '20'], {
      LIMITED: 'chat-commands/shared-change', MISS: 'chat-commands/local-edit',
    });
    expect(r.started).toHaveLength(2);
    expect(r.started[1].cases).toEqual(['chat-commands/local-edit']);
    expect(r.run).toMatchObject({ complete: false, suites: [] });
    expect(r.run.spent).toBeCloseTo(0.7);
    expect(r.code).toBe(1);
  });

  test('among several planned runs, only a graded miss repeats, and an ungraded run still leaves the suite due', () => {
    const args = ['run', 'chat-commands', '--model', 'sonnet', '--runs', '3', '--spend', '50'];
    const missed = evals(args, { LIMITED_ONCE: 'chat-commands/shared-change', MISS: 'chat-commands/shared-change' });
    expect(missed.started.map(call => call.cases.length)).toEqual([3, 1]);
    expect(missed.started[1].cases).toEqual(['chat-commands/shared-change']);
    expect(missed.run).toMatchObject({ complete: false, suites: [] });
    const passed = evals(args, { LIMITED_ONCE: 'chat-commands/shared-change' });
    expect(passed.started).toHaveLength(1);
    expect(passed.run).toMatchObject({ complete: false, suites: [] });
  });

  test('a graded run without a transcript does not settle its suite', () => {
    const r = evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '20'], { NO_TRACE: '1' });
    expect([r.code, r.run.complete, r.run.suites]).toEqual([1, false, []]);
  });

  test('a call that leaves no result has an unknown cost, so nothing more starts', () => {
    const r = evals(['run', 'heartbeat', '--model', 'sonnet', '--spend', '50'], { CRASH: '1' });
    expect(r.started).toHaveLength(1);
    expect(r.run).toMatchObject({ complete: false, suites: [] });
    expect(r.code).toBe(1);
    const work = path.dirname(path.dirname(r.started[0].cwd));
    expect(r.stdout).toContain(work);
    fs.rmSync(work, { recursive: true });
  });

  test('the arms without skills or plugin use the native switches and repeat nothing', () => {
    const skills = evals(['run', 'chat-commands', '--model', 'sonnet', '--without', 'skills', '--spend', '20'], { MISS: 'chat-commands/shared-change' });
    expect(skills.started).toHaveLength(1);
    expect(value(skills.started[0].args, '--disallow-tools')).toBe('Skill');
    expect(skills.run.suites).toEqual([]);
    // eval-report reads the transcripts of this arm.
    const { cases } = JSON.parse(fs.readFileSync(path.join(skills.out, 'group-1/aggregate-result.json'), 'utf-8'));
    expect(cases.map((c: any) => fs.readFileSync(c.arms.with[0].tracePath, 'utf-8'))).toEqual(cases.map((c: any) => c.dir.slice('evals/'.length)));
    const plugin = evals(['run', 'chat-commands', '--model', 'sonnet', '--without', 'plugin', '--spend', '20']);
    expect(value(plugin.started[0].args, '--ablation')).toBe('with-without');
    expect(plugin.run.complete).toBe(true);
    const cut = evals(['run', 'chat-commands', '--model', 'sonnet', '--without', 'plugin', '--spend', '20'], { CUT: '1' });
    expect([cut.code, cut.run.complete]).toEqual([1, false]);
  });

  test('a mistyped command starts nothing', () => {
    for (const args of [['run', 'no-such-suite', '--model', 'sonnet', '--spend', '5'], ['run', 'brief', '--spend', '5'],
      ['run', 'brief', '--model', 'sonnet', '--spend', 'five'], ['run', 'brief', '--model', 'sonnet', '--spend'], ['go']]) {
      const r = evals(args);
      expect(r.code).toBe(1);
      expect(r.stderr).toStartWith('evals: ');
      expect(r.started).toEqual([]);
    }
  });
});

test('evals due: a suite is due until it has a complete run, and again when its text changes', () => {
  expect(evals(['due']).stdout).toContain('chat-commands: no saved run on this machine');
  evals(['run', 'chat-commands', '--model', 'sonnet', '--spend', '20']);
  const saved = Bun.spawnSync([process.execPath, 'scripts/evals.ts', 'due'], { cwd: ROOT, env: { ...process.env, HOME: home } });
  const line = saved.stdout.toString().split('\n').find(l => l.startsWith('chat-commands:'));
  // Uncommitted edits to the skill in this checkout still count as a change.
  if (line) expect(line).toContain('lines changed since');
  expect(evals(['due', 'no-such-ref']).code).toBe(1);
});

test('cases that differ in model, effort or granted tools never share a call', () => {
  const base = { tags: [], tools: [] };
  const groups = groupCases([
    { ...base, id: 's/plain' }, { ...base, id: 's/bash', tools: ['Bash'] }, { ...base, id: 's/haiku', model: 'haiku' },
    { ...base, id: 's/high', tags: ['effort-high'] }, { ...base, id: 's/unset', tags: ['effort-unset'] }, { ...base, id: 's/plain2' },
  ], 'opus');
  expect(groups.map(g => [g.model, g.effort, g.tools.join(), g.cases.map(c => c.id).join()])).toEqual([
    ['opus', 'low', '', 's/plain,s/plain2'], ['opus', 'low', 'Bash', 's/bash'], ['haiku', 'high', '', 's/haiku'],
    ['opus', 'high', '', 's/high'], ['opus', undefined, '', 's/unset'],
  ]);
  expect(loadCases().length).toBeGreaterThan(0);
});
