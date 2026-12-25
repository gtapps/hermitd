#!/usr/bin/env bun
// Sums up saved `claude plugin eval` results (https://code.claude.com/docs/en/plugin-evals#json-result)
// and compares them with an earlier report. Reads files only and never starts a run. It works on any
// suite's results, hermitd's own or a builder's agent-evals. Guide: docs/agent-evals.md.
//
// Prints one JSON object that is itself a valid --baseline file:
//   meta: {models, judges, claude_versions, efforts?, skill_graders?, partial?, baseline?}, `baseline` being that report's own meta
//   cases.<id>.<model>: {passed, runs, all_passed, usd_per_run, seconds_per_run, first?, unscored?, read_skill_files?, baseline?}
//   suites.<suite>.<model> and total.<model>: the same sums over planned runs only, plus with --baseline
//     {change, noise, verdict: "worse"|"better"|"no_change_seen"} in percentage points over the shared cases.
// <model> is the family (sonnet, opus), so a new version compares with the old one. Runs in a folder
// whose name starts with `rerun` repeat a missed case: they count for that case and never for a suite,
// where they would weigh weak cases double; `first` then holds the planned runs alone.
// A run without the Skill tool that opened a skill file anyway had the skill text, so it is counted in `read_skill_files`
// and left out of `passed` and `runs`. Only a kept trace shows it.
// It prints counts and names, never prompt, reply or judge text. Failures: {"error":"<token>"} at exit 1.

import fs from 'node:fs';
import path from 'node:path';

import { emitJson, exitError, isHelp, printUsage, readJson } from './lib/cli';

const USAGE = ['eval-report <result-folder>... [--baseline <report.json>] [--arm with|without] [--ignore-skill-graders]'];
const RESULT = 'aggregate-result.json';

interface Count { passed: number; runs: number }
interface CaseRow extends Count {
  all_passed: boolean; usd_per_run: number; seconds_per_run: number;
  first?: Count; unscored?: number; read_skill_files?: number; baseline?: Count;
}
type Cases = Record<string, Record<string, CaseRow>>;
interface Sum extends Count { usd: number; seconds: number }
interface Tally extends Sum { first: Sum; unscored: number; readSkill: number }

const argv = process.argv.slice(2);
if (argv.some(isHelp)) { printUsage(USAGE); process.exit(0); }

const folders: string[] = [];
let baselinePath: string | undefined;
let arm = 'with';
let ignoreSkill = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--ignore-skill-graders') ignoreSkill = true;
  else if (argv[i] === '--baseline') baselinePath = argv[++i] ?? exitError('usage:baseline');
  else if (argv[i] === '--arm') arm = argv[++i] ?? exitError('usage:arm');
  else if (argv[i].startsWith('--')) exitError('usage');
  else folders.push(argv[i]);
}
if (!folders.length || !['with', 'without'].includes(arm)) exitError('usage');

function resultFiles(folder: string): string[] {
  if (!fs.existsSync(folder)) return exitError(`folder_not_found:${folder}`);
  return fs.readdirSync(folder, { recursive: true, encoding: 'utf-8' })
    .filter(rel => path.basename(rel) === RESULT).sort().map(rel => fs.realpathSync(path.join(folder, rel)));
}

/** `claude-sonnet-5-6` and the alias `sonnet` are both `sonnet`. */
const family = (id: string) => id.match(/claude-(?:[\d-]+-)?([a-z]+)/)?.[1] ?? id;

/** The case folder below the eval folder; a case file run on its own has only its name. */
const caseId = (c: any): string => String(c.dir ?? '').split('/').slice(1).join('/') || c.name;
const suiteOf = (id: string) => id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : 'all';

function passed(run: any, threshold: number, skillGraders: Set<string>): boolean | null {
  if (run.skippedPaidGraders || (run.error && !run.graders?.length)) return null;
  if (!ignoreSkill || run.aborted) return run.passed === true;
  const kept = run.graders.filter((g: any) => g.scored !== false && !skillGraders.has(g.name));
  const weight = kept.reduce((sum: number, g: any) => sum + g.weight, 0);
  return weight ? kept.reduce((sum: number, g: any) => sum + (g.passed ? g.weight : 0), 0) / weight >= threshold - 1e-9 : null;
}

/** With the Skill tool removed, the agent may still open a skill file. With it, opening a skill's other files is normal. */
function readsSkillFile(tracePath: unknown): boolean {
  if (typeof tracePath !== 'string' || !fs.existsSync(tracePath)) return false;
  let removed = false;
  let read = false;
  const reads = new Set<string>();
  for (const line of fs.readFileSync(tracePath, 'utf-8').split('\n')) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.subtype === 'init') removed = Array.isArray(entry.tools) && !entry.tools.includes('Skill');
    const content = entry?.message?.content;
    for (const b of Array.isArray(content) ? content : []) {
      // A file listing or a Read that failed shows none of the text. Eval Bash always ends in an error, so its exit code says nothing.
      if (b?.type === 'tool_use' && b.name !== 'Glob' && /\bskills\/[^"\s]*\.md\b/.test(JSON.stringify(b.input))) {
        if (b.name === 'Read') reads.add(b.id); else read = true;
      }
      if (b?.type === 'tool_result' && !b.is_error && reads.has(b.tool_use_id)) read = true;
    }
  }
  return removed && read;
}

const files = [...new Set(folders.flatMap(resultFiles))];
if (!files.length) exitError('no_results');
const isRerun = (file: string) => path.basename(path.dirname(file)).startsWith('rerun');
// With no planned runs beside them there is nothing they repeat.
const onlyReruns = files.every(isRerun);

const models: Record<string, string> = {};
const seen = { judges: new Set<string>(), claude_versions: new Set<string>(), efforts: new Set<string>() };
const tallies: Record<string, Record<string, Tally>> = {};
let partial = false;

for (const file of files) {
  const rerun = !onlyReruns && isRerun(file);
  const doc = readJson(file);
  if (!Array.isArray(doc?.cases)) exitError(`unreadable_result:${file}`);
  const id = doc.suite?.modelOverride ?? 'default';
  const model = family(id);
  if ((models[model] ??= id) !== id) exitError(`mixed_models:${model}`);
  if (doc.suite?.judgeModel) seen.judges.add(doc.suite.judgeModel);
  if (doc.claudeVersion) seen.claude_versions.add(doc.claudeVersion);
  const effort = readJson(path.join(path.dirname(file), 'effort.json'))?.effort;
  if (effort) seen.efforts.add(`${model}:${effort}`);
  partial ||= doc.partial === true;
  for (const c of doc.cases) {
    const skillGraders = new Set<string>((c.graders ?? []).filter((g: any) => g.type === 'tool_used' && g.config?.tool === 'Skill').map((g: any) => g.name));
    const t = (tallies[caseId(c)] ??= {})[model] ??= { passed: 0, runs: 0, usd: 0, seconds: 0, first: { passed: 0, runs: 0, usd: 0, seconds: 0 }, unscored: 0, readSkill: 0 };
    for (const run of c.arms?.[arm] ?? []) {
      const ok = passed(run, doc.suite?.threshold ?? 1, skillGraders);
      if (ok === null) { t.unscored++; continue; }
      if (ignoreSkill && readsSkillFile(run.tracePath)) { t.readSkill++; continue; }
      for (const sum of rerun ? [t] : [t, t.first]) {
        sum.runs++; sum.passed += Number(ok);
        sum.usd += run.costUsd ?? 0; sum.seconds += run.durationSeconds ?? 0;
      }
    }
  }
}

const baseline = baselinePath === undefined ? null : readJson(baselinePath);
if (baselinePath !== undefined && !baseline?.cases) exitError('unreadable_baseline');
const base: Cases = baseline?.cases ?? {};
if (baseline && (baseline.meta?.skill_graders === 'ignored') !== ignoreSkill) exitError('baseline_skill_graders_differ');

const round = (n: number, digits: number) => Number(n.toFixed(digits));
const planned = (row: CaseRow): Count => row.first ?? { passed: row.passed, runs: row.runs };

const cases: Cases = {};
for (const id of Object.keys(tallies).sort()) {
  for (const [model, t] of Object.entries(tallies[id])) {
    const old = base[id]?.[model];
    (cases[id] ??= {})[model] = {
      passed: t.passed, runs: t.runs, all_passed: t.runs > 0 && t.passed === t.runs,
      usd_per_run: t.runs ? round(t.usd / t.runs, 4) : 0, seconds_per_run: t.runs ? round(t.seconds / t.runs, 1) : 0,
      ...(t.first.runs !== t.runs && { first: { passed: t.first.passed, runs: t.first.runs } }),
      ...(t.unscored && { unscored: t.unscored }),
      ...(t.readSkill && { read_skill_files: t.readSkill }),
      ...(old && { baseline: { passed: old.passed, runs: old.runs } }),
    };
  }
}

/** Planned runs of `ids` summed per model, and the change over the cases the baseline also ran. */
function sums(ids: string[]): Record<string, object> {
  const out: Record<string, object> = {};
  for (const model of Object.keys(models)) {
    const rows = ids.filter(id => cases[id][model] && planned(cases[id][model]).runs);
    if (!rows.length) continue;
    const add = (from: Cases, of: string[]) => of.reduce((sum, id) => {
      const n = planned(from[id][model]);
      return { passed: sum.passed + n.passed, runs: sum.runs + n.runs };
    }, { passed: 0, runs: 0 });
    const now = add(cases, rows);
    const average = (key: 'usd' | 'seconds') => rows.reduce((s, id) => s + tallies[id][model].first[key], 0) / now.runs;
    const shared = rows.filter(id => base[id]?.[model] && planned(base[id][model]).runs);
    out[model] = {
      ...now, cases: rows.length, all_passed: rows.filter(id => { const n = planned(cases[id][model]); return n.passed === n.runs; }).length,
      usd_per_run: round(average('usd'), 4), seconds_per_run: round(average('seconds'), 1),
      ...(shared.length && compare(add(cases, shared), add(base, shared), shared.length)),
    };
  }
  return out;
}

/** Percentage points of change, and how much chance alone moves a pass rate at these run counts (95%, two proportions,
 * with the continuity correction that keeps a handful of runs from looking conclusive). */
function compare(now: Count, old: Count, compared_cases: number): object {
  const change = 100 * (now.passed / now.runs - old.passed / old.runs);
  const rate = (now.passed + old.passed) / (now.runs + old.runs);
  const spread = 1 / now.runs + 1 / old.runs;
  const noise = 196 * Math.sqrt(rate * (1 - rate) * spread) + 50 * spread;
  const verdict = Math.abs(change) <= noise ? 'no_change_seen' : change < 0 ? 'worse' : 'better';
  return { compared_cases, change: round(change, 1), noise: round(noise, 1), verdict };
}

const suites: Record<string, object> = {};
for (const suite of [...new Set(Object.keys(cases).map(suiteOf))]) suites[suite] = sums(Object.keys(cases).filter(id => suiteOf(id) === suite));

emitJson({
  meta: {
    models,
    ...Object.fromEntries(Object.entries(seen).filter(([, values]) => values.size).map(([key, values]) => [key, [...values]])),
    ...(ignoreSkill && { skill_graders: 'ignored' }),
    ...(partial && { partial }),
    ...(baseline && { baseline: { ...baseline.meta, baseline: undefined } }),
  },
  total: sums(Object.keys(cases)),
  suites,
  cases,
});
