#!/usr/bin/env bun
// Runs hermitd's own eval suites with Claude Code's `claude plugin eval`.
// Usage: bun run evals due [<ref>]
//        bun run evals run <core|suite|case>... --model sonnet|opus|haiku [--runs n] [--without skills|plugin] [--spend <usd>]
// `run` prints the plan and its price; it starts paid runs only with --spend. When to run what: plugins/hermitd/evals/README.md.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readJson } from '../plugins/hermitd/scripts/lib/cli';

const ROOT = path.resolve(import.meta.dir, '..');
const PLUGIN = path.join(ROOT, 'plugins/hermitd');
const EVALS = path.join(PLUGIN, 'evals');
const RESULTS = path.join(os.homedir(), 'eval-results', 'hermitd');
const JUDGE = 'claude-sonnet-5-5';
/** `effort` is the level each model runs at in production; without one Claude Code uses the model's own default (medium). */
const MODELS: Record<string, { id: string; effort?: string; usd: number }> = {
  sonnet: { id: 'claude-sonnet-5-6', usd: 0.17 },
  opus: { id: 'claude-opus-5-6', effort: 'low', usd: 0.35 },
  haiku: { id: 'claude-haiku-5-5', effort: 'high', usd: 0.03 },
};
/** Tools an eval run needs no grant for; mocked MCP tools need none either. */
const FREE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'Skill', 'Agent', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop']);
const RERUNS = 4;
/** The folder of the Claude account that pays, by name only; `claude` reads the variable itself. */
const ACCOUNT = path.basename(process.env.CLAUDE_CONFIG_DIR ?? '.claude');

interface Case { id: string; tags: string[]; model?: string; tools: string[] }
export interface Group { model: string; effort?: string; tools: string[]; cases: Case[] }

class UsageError extends Error {}
const usd = (n: number) => `$${n.toFixed(2)}`;

export function loadCases(): Case[] {
  return fs.readdirSync(EVALS, { recursive: true, encoding: 'utf-8' })
    .filter(rel => path.basename(rel) === 'case.yaml' && !rel.startsWith('results')).sort()
    .map(rel => {
      const doc = Bun.YAML.parse(fs.readFileSync(path.join(EVALS, rel), 'utf-8')) as any;
      const model = doc.execution?.model;
      const family = model && Object.keys(MODELS).find(key => model === key || model === MODELS[key].id);
      if (model && !family) throw new Error(`${rel}: unknown model ${model}`);
      return {
        id: path.dirname(rel), tags: doc.tags ?? [], model: family,
        tools: (doc.execution?.allowed_tools ?? []).filter((t: string) => !FREE_TOOLS.has(t) && !t.startsWith('mcp__')).sort(),
      };
    });
}

export function selectCases(cases: Case[], targets: string[]): Case[] {
  const picked = targets.flatMap(target => {
    const hits = cases.filter(c => target === 'core' ? c.tags.includes('core') : c.id === target || c.id.startsWith(`${target}/`) || path.basename(c.id) === target);
    if (!hits.length) throw new UsageError(`no case matches ${target}`);
    return hits;
  });
  return cases.filter(c => picked.includes(c));
}

/**
 * One native call per group: effort is an environment variable and a tool grant covers every case in a call,
 * so cases that differ in model, effort or grants cannot share one.
 */
export function groupCases(cases: Case[], armModel: string): Group[] {
  const groups = new Map<string, Group>();
  for (const c of cases) {
    const model = c.model ?? armModel;
    const effort = c.tags.includes('effort-unset') ? undefined : c.tags.includes('effort-high') ? 'high' : MODELS[model].effort;
    const key = JSON.stringify([model, effort, c.tools]);
    const group = groups.get(key) ?? { model, effort, tools: c.tools, cases: [] };
    group.cases.push(c);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Price per run: the saved baseline where it has the case, else the model's average over saved runs. */
function price(group: Group, runs: number): number {
  const baseline = readJson(path.join(EVALS, 'baseline.json'))?.cases ?? {};
  return group.cases.reduce((sum, c) => sum + runs * (baseline[c.id]?.[group.model]?.usd_per_run ?? MODELS[group.model].usd), 0);
}

function git(...args: string[]): string | null {
  const r = spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf-8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Commit of each suite's newest complete run of the full plugin, from the run.json files `run` leaves. */
function lastRuns(): Record<string, string> {
  const last: Record<string, string> = {};
  if (!fs.existsSync(RESULTS)) return last;
  for (const dir of fs.readdirSync(RESULTS).sort()) {
    const run = readJson(path.join(RESULTS, dir, 'run.json'));
    for (const suite of run?.suites ?? []) last[suite] = run.commit;
  }
  return last;
}

function due(ref?: string): void {
  if (ref && git('rev-parse', '--verify', `${ref}^{commit}`) === null) throw new UsageError(`unknown ref ${ref}`);
  const { suites } = JSON.parse(fs.readFileSync(path.join(EVALS, 'areas.json'), 'utf-8')) as { suites: Record<string, string[]> };
  const cases = loadCases();
  const last = lastRuns();
  let total = 0;
  for (const [suite, files] of Object.entries(suites)) {
    const since = ref ?? last[suite];
    // A commit this clone does not have counts as never run.
    const diff = since == null ? null : git('diff', '--numstat', since, '--', ...files.map(f => `plugins/hermitd/${f}`));
    if (diff === '') continue;
    const lines = diff?.split('\n').reduce((sum, row) => { const [added, removed] = row.split('\t'); return sum + Number(added) + Number(removed); }, 0);
    const picked = selectCases(cases, [suite]);
    const cost = groupCases(picked, 'sonnet').reduce((sum, g) => sum + price(g, 1), 0);
    total += cost;
    console.log(`${suite}: ${lines === undefined ? 'no saved run on this machine' : `${lines} lines changed since ${ref ?? since.slice(0, 12)}`}, ${picked.length} cases, about ${usd(cost)} for one Sonnet run each`);
  }
  console.log(total ? `Total: about ${usd(total)}` : 'Nothing is due.');
}

/** The plugin with only `cases` left to run, outside $HOME because eval Bash cannot read there. */
function copyPlugin(work: string, all: Case[], cases: Case[]): string {
  const dst = path.join(fs.mkdtempSync(path.join(work, 'plugin-')), 'hermitd');
  const skip = new Set(['tests', 'graphify-out', 'node_modules', path.join('evals', 'results')]);
  const keep = new Set(cases.map(c => c.id));
  // Some cases source a sibling's scaffold, so omit only its case definition.
  for (const c of all) if (!keep.has(c.id)) skip.add(path.join('evals', c.id, 'case.yaml'));
  fs.cpSync(PLUGIN, dst, { recursive: true, filter: src => !skip.has(path.relative(PLUGIN, src)) });
  return dst;
}

/** The caller's environment without what would change the model, the effort or the plugin under test. */
function runEnv(effort: string | undefined, tmp: string): Record<string, string | undefined> {
  const drop = /^(CLAUDECODE|CLAUDE_EFFORT|CLAUDE_PID|CLAUDE_PLUGIN_\w+|CLAUDE_PROJECT_DIR|CLAUDE_CODE_(SESSION|CHILD|MESSAGING|ENTRYPOINT|EFFORT|SUBAGENT|TASK_LIST)\w*|ANTHROPIC_(MODEL|DEFAULT_\w+)|HERMIT_\w+|AGENT_DIR)$/;
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !drop.test(key))),
    TMPDIR: tmp, ...(effort && { CLAUDE_CODE_EFFORT_LEVEL: effort }),
  };
}

function nativeArgs(group: Group, runs: number, without: string | undefined): string[] {
  return ['plugin', 'eval', '.',
    '--model', MODELS[group.model].id, '--judge-model', JUDGE, '--runs', String(runs),
    '--ablation', without === 'plugin' ? 'with-without' : 'none',
    '--scaffold', '--trust-plugin', '--no-publish', '--keep-temp',
    ...(without === 'skills' ? ['--disallow-tools', 'Skill'] : []),
    ...(group.tools.length ? ['--allow-tools', ...group.tools] : [])];
}

/** The result file keeps only what each judge saw, so save every run's whole transcript before its sandbox goes, and point the results at it. */
function keepTranscripts(doc: any, dir: string): void {
  fs.mkdirSync(path.join(dir, 'transcripts'));
  for (const c of doc.cases) for (const [arm, results] of Object.entries<any[]>(c.arms)) {
    results.forEach((r, i) => {
      // A run stopped before it started leaves none.
      if (!r.tracePath || !fs.existsSync(r.tracePath)) return;
      const kept = path.join(dir, 'transcripts', `${c.dir.replace(/^evals\//, '').replaceAll('/', '_')}-${arm}-${i + 1}.jsonl`);
      fs.copyFileSync(r.tracePath, kept);
      r.tracePath = kept;
    });
  }
  fs.writeFileSync(path.join(dir, 'aggregate-result.json'), JSON.stringify(doc, null, 2) + '\n');
}

const resultOf = (doc: any, c: Case) => doc.cases.find((d: any) => d.dir === `evals/${c.id}`);

// A run that hit a usage limit or an API error has no grades, and the native `partial` stays false. One without a transcript cannot be read.
const graded = (r: any) => fs.existsSync(r.tracePath ?? '') && !r.skippedPaidGraders && !(r.error && !r.graders?.length);

function run(argv: string[]): void {
  const targets: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { targets.push(argv[i]); continue; }
    if (!['--model', '--runs', '--without', '--spend'].includes(argv[i]) || argv[i + 1] === undefined) throw new UsageError(`bad option ${argv[i]}`);
    flags[argv[i].slice(2)] = argv[++i];
  }
  const { model, without } = flags;
  const runs = Number(flags.runs ?? 1);
  const spend = flags.spend === undefined ? undefined : Number(flags.spend);
  if (!targets.length) throw new UsageError('name core, a suite or a case');
  if (!Object.hasOwn(MODELS, model ?? '')) throw new UsageError(`--model is one of ${Object.keys(MODELS).join(', ')}`);
  if (!Number.isInteger(runs) || runs < 1) throw new UsageError('--runs is a whole number from 1');
  if (without !== undefined && !['skills', 'plugin'].includes(without)) throw new UsageError('--without is skills or plugin');
  if (spend !== undefined && !(spend > 0 && Number.isFinite(spend))) throw new UsageError('--spend is an amount in USD');

  const all = loadCases();
  const cases = selectCases(all, targets);
  const groups = groupCases(cases, model);
  const arms = without === 'plugin' ? 2 : 1;
  for (const group of groups) {
    console.log(`${group.cases.length} cases, ${group.model} at ${group.effort ?? 'default'} effort: ${group.cases.map(c => c.id).join(' ')}`);
    console.log(`  ${group.effort ? `CLAUDE_CODE_EFFORT_LEVEL=${group.effort} ` : ''}claude ${nativeArgs(group, runs, without).join(' ')}`);
  }
  console.log(`Account folder: ${ACCOUNT}`);
  console.log(`Estimate: about ${usd(groups.reduce((sum, g) => sum + price(g, runs) * arms, 0))}${without ? '' : `, plus ${RERUNS} more runs of each missed case`}`);
  if (spend === undefined) { console.log('Nothing started. Add --spend <usd> to start the paid runs.'); return; }

  const out = path.join(RESULTS, `${new Date().toISOString().replace(/[:.]/g, '-')}-${model}${without ? `-no-${without}` : ''}`);
  fs.mkdirSync(out, { recursive: true });
  // Read before the runs, so an edit made meanwhile still counts as a change since this run.
  const commit = git('rev-parse', 'HEAD');
  const work = fs.mkdtempSync('/var/tmp/hermitd-evals-');
  let spent = 0;
  let complete = true;
  let crashed = false;
  const finished = new Set<Case>();

  /** Runs one group and returns its result document with the fully graded cases, or null when the limit leaves no room or the call failed. */
  const call = (name: string, group: Group, n: number): { doc: any; ok: Set<Case> } | null => {
    // The native limit is checked before each run starts and never stops one, so leave room for the runs
    // then in flight. Four times the average covers the dearest saved run; no margin can guarantee it.
    const each = 4 * price(group, 1) / group.cases.length;
    const room = spend - spent;
    const jobs = Math.min(4, Math.max(1, Math.floor(room / (2 * each))));
    if (room <= each) { console.log(`${name}: skipped, ${usd(room)} left`); complete = false; return null; }
    const dir = path.join(out, name);
    fs.mkdirSync(dir);
    if (group.effort) fs.writeFileSync(path.join(dir, 'effort.json'), JSON.stringify({ effort: group.effort }) + '\n');
    const args = [...nativeArgs(group, n, without), '-j', String(jobs), '--max-cost-usd', (room - jobs * each).toFixed(2), '--output-dir', dir];
    const r = spawnSync('claude', args, { cwd: copyPlugin(work, all, group.cases), env: runEnv(group.effort, work), stdio: ['ignore', 'inherit', 'inherit'] });
    const doc = readJson(path.join(dir, 'aggregate-result.json'));
    if (!doc) {
      // What it cost is unknown, so nothing more may start.
      console.log(`${name}: claude exited ${r.status ?? r.signal ?? r.error?.message} without a result`);
      spent = spend; complete = false; crashed = true;
      return null;
    }
    spent += doc.costUsd;
    keepTranscripts(doc, dir);
    const ok = new Set<Case>();
    for (const c of group.cases) {
      const result = resultOf(doc, c);
      if ((arms === 2 ? ['with', 'without'] : ['with']).every(arm => result?.arms[arm]?.length === n && result.arms[arm].every(graded))) ok.add(c);
    }
    if (doc.partial || ok.size < group.cases.length) complete = false;
    return { doc, ok };
  };

  groups.forEach((group, i) => {
    const first = call(`group-${i + 1}`, group, runs);
    // Misses are what the comparison arms measure, so only the full plugin repeats them.
    if (!first || without) return;
    // Repeats measure a graded miss. They cannot stand in for an ungraded run, so its suite stays due.
    const missed = group.cases.filter(c => resultOf(first.doc, c)?.arms.with.some((r: any) => graded(r) && !r.passed));
    const repeats = missed.length ? call(`rerun-${i + 1}`, { ...group, cases: missed }, RERUNS) : null;
    for (const c of first.ok) if (!missed.includes(c) || repeats?.ok.has(c)) finished.add(c);
  });

  // Only graded runs of every case in a suite, repeats included, settle that it is no longer due.
  const suites = without ? [] : [...new Set(cases.map(c => c.id.split('/')[0]))].filter(s => all.every(c => !c.id.startsWith(`${s}/`) || finished.has(c)));
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ commit, account: ACCOUNT, targets, model, runs, without, complete, spent, suites }, null, 2) + '\n');
  if (crashed) console.log(`The failed call's files are in ${work}.`);
  else {
    // Claude Code seals a kept sandbox against writes and reads.
    spawnSync('chmod', ['-R', 'u+rwX', work]);
    fs.rmSync(work, { recursive: true, force: true });
  }

  console.log(`\n${complete ? 'Complete' : 'Not complete'}, spent ${usd(spent)} of ${usd(spend)}. Results: ${out}`);
  const report = [path.join(PLUGIN, 'scripts/eval-report.ts'), out, ...(without === 'plugin' ? ['--arm', 'without'] : []), ...(without ? ['--ignore-skill-graders'] : [])];
  console.log(`Report: bun ${report.join(' ')}`);
  if (!complete) process.exitCode = 1;
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  try {
    if (verb === 'due' && rest.length < 2) due(rest[0]);
    else if (verb === 'run') run(rest);
    else throw new UsageError('evals due [<ref>] | evals run <core|suite|case>... --model sonnet|opus|haiku [--runs n] [--without skills|plugin] [--spend <usd>]');
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`evals: ${e.message}`);
    process.exitCode = 1;
  }
}
