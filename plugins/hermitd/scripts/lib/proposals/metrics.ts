// `proposal.ts metrics [<stateDir>] [--source=<arg>]`: triage-survival and acceptance
// rates per autonomous proposal source; the state dir defaults to `.hermit`.

import fs from 'node:fs';
import path from 'node:path';
import { emitJson, exitError } from '../cli';
import { shortProposalId } from '../prop-id';

type Json = any;

// Kill thresholds behind the per-source verdicts in the hermit-doctor trends report
const MIN_SAMPLE = 8;
const KILL_SURVIVAL_PCT = 25;
const KILL_ACCEPT_PCT = 30;

// Segment registry: discriminators for triage-survival and acceptance by autonomous source.
// triage: filter applied to `triage-verdict` events.
// accept: filter applied to `created` events (source, tags). null = not separately trackable.
// This is the single source of truth for segmentation; kill-criteria skills invoke this script
// and contract tests verify these discriminators match what the emitters write.
// `key` is the stdout `source`; `arg` is the kebab spelling `--source=` matches.
const SEGMENTS: { key: string; arg: string; triage: (e: Json) => boolean; accept: ((src: string, tags: string[]) => boolean) | null }[] = [
  {
    key: 'reflect',
    arg: 'reflect',
    triage: e => e.caller === 'reflect',
    // Ordinary reflect proposals: auto-detected but not tagged as a sub-segment
    accept: (src, tags) =>
      src === 'auto-detected' &&
      !tags.includes('capability-brainstorm') &&
      !tags.includes('procedure-capture'),
  },
  {
    key: 'capability_brainstorm',
    arg: 'capability-brainstorm',
    triage: e => e.evidence_source === 'capability-brainstorm',
    accept: (src, tags) => tags.includes('capability-brainstorm'),
  },
  {
    key: 'scheduled_check',
    arg: 'scheduled-check',
    triage: e => e.caller === 'scheduled-checks',
    accept: null, // not separately tagged on created events
  },
];

function report(rawArgs: string[]): object {
  const posArgs = rawArgs.filter(a => !a.startsWith('--'));
  const stateDir = posArgs[0] || '.hermit';
  const sourceArg = (rawArgs.find(a => a.startsWith('--source=')) || '').slice('--source='.length) || null;
  const picked = sourceArg ? SEGMENTS.find(s => s.arg === sourceArg) : null;
  if (sourceArg && !picked) return { error: `unknown_source:${sourceArg}` };

  const metricsFile = path.join(stateDir, 'state', 'proposal-metrics.jsonl');
  let content: string;
  try {
    content = fs.readFileSync(metricsFile, 'utf-8').trim();
  } catch (err: any) {
    if (err.code === 'ENOENT') return { status: 'none', reason: 'no_metrics' };
    throw err;
  }
  if (!content) return { status: 'none', reason: 'no_metrics' };

  // Accumulators
  const proposalSource: Record<string, string> = {};          // proposal_id -> source string
  const proposalTags: Record<string, string[]> = {};            // proposal_id -> tags array
  const accepted = new Set<string>();         // proposal_ids with action=accept
  const triageCount: Record<string, { create: number; total: number }> = {};             // key -> { create: n, total: n }
  const createdCount: Record<string, number> = {};            // key -> n
  const acceptedCount: Record<string, number> = {};           // key -> n
  for (const seg of SEGMENTS) {
    triageCount[seg.key] = { create: 0, total: 0 };
    createdCount[seg.key] = 0;
    acceptedCount[seg.key] = 0;
  }

  // Single pass over the JSONL
  for (const line of content.split('\n')) {
    let e: Json;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;

    if (e.type === 'created' && e.proposal_id) {
      const src = e.source || 'unknown';
      const tags = Array.isArray(e.tags) ? e.tags : [];
      const id = shortProposalId(e.proposal_id);
      proposalSource[id] = src;
      proposalTags[id] = tags;
      for (const seg of SEGMENTS) {
        if (seg.accept && seg.accept(src, tags)) createdCount[seg.key]++;
      }
    }

    if (e.type === 'responded' && e.action === 'accept' && e.proposal_id) {
      accepted.add(shortProposalId(e.proposal_id));
    }

    if (e.type === 'triage-verdict') {
      for (const seg of SEGMENTS) {
        if (seg.triage(e)) {
          triageCount[seg.key].total++;
          if (e.verdict === 'CREATE') triageCount[seg.key].create++;
        }
      }
    }
  }

  // Tally accepted per segment (after full pass so proposalSource/Tags are populated)
  for (const id of accepted) {
    const src = proposalSource[id] || 'unknown';
    const tags = proposalTags[id] || [];
    for (const seg of SEGMENTS) {
      if (seg.accept && seg.accept(src, tags)) acceptedCount[seg.key]++;
    }
  }

  // One segment object: whole-percent rates (null on a zero denominator) next to
  // the thresholds they are judged against. The scheduled-check segment has no
  // acceptance side, so its acceptance keys are omitted rather than nulled.
  function segmentFor(seg: (typeof SEGMENTS)[number]) {
    const t = triageCount[seg.key];
    const c = createdCount[seg.key];
    const a = acceptedCount[seg.key];
    const survivalPct = t.total > 0 ? Math.round((t.create / t.total) * 100) : null;
    const acceptPct = c > 0 ? Math.round((a / c) * 100) : null;
    const killReasons: string[] = [];
    if (survivalPct !== null && survivalPct < KILL_SURVIVAL_PCT) killReasons.push('triage_survival');
    if (seg.accept && acceptPct !== null && acceptPct < KILL_ACCEPT_PCT) killReasons.push('acceptance');
    const status = t.total < MIN_SAMPLE ? 'insufficient_data' : killReasons.length ? 'kill' : 'ok';
    return {
      source: seg.key,
      status,
      ...(status === 'kill' ? { kill_reasons: killReasons } : {}),
      sample: t.total,
      min_sample: MIN_SAMPLE,
      triage_survival_pct: survivalPct,
      triage_created: t.create,
      triage_total: t.total,
      kill_survival_pct: KILL_SURVIVAL_PCT,
      ...(seg.accept
        ? { acceptance_pct: acceptPct, accepted: a, created: c, kill_acceptance_pct: KILL_ACCEPT_PCT }
        : {}),
    };
  }

  return picked ? segmentFor(picked) : { segments: SEGMENTS.map(segmentFor) };
}

// Reflect's Component Health reads gate suppress ratios from these: an agent is flagged when its
// window holds at least FLAG_MIN_VERDICTS verdicts and suppress exceeds FLAG_RATIO x its passes.
const TRIAGE_WINDOW = 20;
const FLAG_RATIO = 2;
const FLAG_MIN_VERDICTS = 5;
const RECENT_DAYS = 30;
// `source` is a free-form proposal header; the most frequent ones are kept and the rest fold into
// `other`, so the verdict stays inside the routine gate's stdout read (MAX_GATE_STDOUT).
const MAX_SOURCES = 8;

const overRatio = (suppress: number, pass: number, verdicts: number) =>
  verdicts >= FLAG_MIN_VERDICTS && suppress > FLAG_RATIO * pass;

function topCounts(counts: Record<string, number>, max: number): Record<string, number> {
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (sorted.length <= max) return counts;
  const kept = Object.fromEntries(sorted.slice(0, max - 1));
  kept.other = sorted.slice(max - 1).reduce((n, [, c]) => n + c, 0);
  return kept;
}

const reflectTriage = SEGMENTS.find(s => s.key === 'reflect')!.triage;

/** The metrics ledger as text; a missing file reads as no rows. */
function readMetrics(stateDir: string): string {
  try { return fs.readFileSync(path.join(stateDir, 'state', 'proposal-metrics.jsonl'), 'utf-8'); } catch { return ''; }
}

/**
 * The `proposal_metrics` block of reflect-precheck's run verdict. The triage window holds reflect's
 * last TRIAGE_WINDOW CREATE/SUPPRESS verdicts, leaving out `covered-by-memory` suppressions (they
 * track the operator's memory, not gate strictness).
 */
export function reflectProposalMetrics(stateDir: string, now = Date.now()) {
  const content = readMetrics(stateDir);
  const since = now - RECENT_DAYS * 86_400_000;
  const triage: string[] = [];
  const created: Record<string, number> = {};
  const responded: Record<string, number> = {};
  for (const line of content.split('\n')) {
    let e: Json;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'triage-verdict' && reflectTriage(e)
      && (e.verdict === 'CREATE' || (e.verdict === 'SUPPRESS' && e.code !== 'covered-by-memory'))) {
      triage.push(e.verdict);
      continue;
    }
    if (!(Date.parse(e.ts) >= since)) continue;
    if (e.type === 'created') {
      const src = e.source || 'unknown';
      created[src] = (created[src] ?? 0) + 1;
    }
    if (e.type === 'responded' && typeof e.action === 'string') responded[e.action] = (responded[e.action] ?? 0) + 1;
  }

  const window = triage.slice(-TRIAGE_WINDOW);
  const create = window.filter(v => v === 'CREATE').length;
  const triageWindow = { create, suppress: window.length - create, verdicts: window.length };
  const flags: string[] = [];
  if (overRatio(triageWindow.suppress, create, window.length)) flags.push('proposal-triage');

  return {
    flags,
    triage_window: triageWindow,
    last_30d: { created: topCounts(created, MAX_SOURCES), responded },
  };
}

/** Reflect candidates the gates suppressed, by code, from the script gates and triage alike. Doctor's reflect line prints it. */
export function reflectSuppressions(stateDir: string): { total: number; by_code: Record<string, number> } {
  const byCode: Record<string, number> = {};
  let total = 0;
  for (const line of readMetrics(stateDir).split('\n')) {
    if (!line.includes('"SUPPRESS"')) continue;
    let e: Json;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || e.verdict !== 'SUPPRESS' || !reflectTriage(e)) continue;
    if (e.type !== 'triage-verdict' && e.type !== 'gate-verdict') continue;
    total++;
    const code = typeof e.code === 'string' ? e.code : 'unknown';
    byCode[code] = (byCode[code] ?? 0) + 1;
  }
  return { total, by_code: byCode };
}

/** Map of proposal_id to accepted timestamp from state/proposal-metrics.jsonl. */
export function acceptedProposalDates(stateDir: string): Map<string, string> {
  const dates = new Map<string, string>();
  for (const line of readMetrics(stateDir).split('\n')) {
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && row.type === 'responded' && row.action === 'accept') {
        dates.set(row.proposal_id, row.ts);
      }
    } catch {}
  }
  return dates;
}

// process.exit inside emitJson ends the process without throwing, so the catch sees only report() failures.
export function run(args: string[]): never {
  try { emitJson(report(args)); } catch { exitError('metrics_failed'); }
}
