// Append-only record of failed agent-browser `flow run` calls, written by the
// browser wrapper (browser-agent.ts) and summarized for hermit-audit.ts.
//
// agent-browser keeps only the last good run (`verifiedAt`) in a flow file: a failed
// run is reported to its caller and then dropped, so a flow that fails on every run
// looks like one nobody ran. One line per failure keeps the count and the cause.
// Delete this file and its two callers once `flow list` reports the last run.
//
// Only the flow name and agent-browser's own error code are recorded, never the
// recorded URLs or bodies a flow file holds.

import fs from 'node:fs';
import path from 'node:path';
import { appendJsonlLine, pruneJsonlIfHeadStale } from './append-jsonl';
import { utcISOStamp } from './time';

interface FlowFailureRow {
  ts: string;
  name: string;
  code?: string;
}

// Longer than the audit's largest window (365 days), so a prune never drops a row it counts.
const RETENTION_MS = 400 * 24 * 60 * 60 * 1000;

export function flowFailuresPath(stateDir: string): string {
  return path.join(stateDir, 'state', 'browser-flow-failures.jsonl');
}

function isFlowName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 100 && !name.startsWith('-') && !/[\/\\\0]/.test(name);
}

/** agent-browser's own failure code (`drifted`, `auth_expired`, ...) from its text or `--json` output. */
export function flowErrorCode(stderr: string, stdout: string): string | undefined {
  for (const text of [stderr, stdout]) {
    const match = /(?:^✗ |"error":\s*")([a-z_]+): /m.exec(text);
    if (match) return match[1];
  }
  return undefined;
}

/** Saved flow files, laid out by agent-browser as `<flowsDir>/<origin>/<name>.json`. */
function flowFiles(flowsDir: string): { origin: string; name: string; file: string }[] {
  const out: { origin: string; name: string; file: string }[] = [];
  try {
    for (const origin of fs.readdirSync(flowsDir, { withFileTypes: true })) {
      if (!origin.isDirectory()) continue;
      for (const entry of fs.readdirSync(path.join(flowsDir, origin.name))) {
        if (entry.endsWith('.json')) out.push({ origin: origin.name, name: entry.slice(0, -'.json'.length), file: path.join(flowsDir, origin.name, entry) });
      }
    }
  } catch {}
  return out;
}

/**
 * Record one failed `flow run`, with agent-browser's code, or `missing` when no flow of
 * that name exists. Never throws: a lost line must not change the command's result.
 */
export function recordFlowFailure(stateDir: string, name: string | undefined, flowsDir: string, stdout: string, stderr: string): void {
  try {
    if (!isFlowName(name)) return;
    const code = flowErrorCode(stderr, stdout) ?? (flowFiles(flowsDir).some(flow => flow.name === name) ? undefined : 'missing');
    const file = flowFailuresPath(stateDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    pruneJsonlIfHeadStale(file, RETENTION_MS, new Date());
    const row: FlowFailureRow = { ts: utcISOStamp(), name, ...(code ? { code } : {}) };
    appendJsonlLine(file, JSON.stringify(row));
  } catch {
    // Fail open.
  }
}

/** Rows at or newer than `sinceMs`, plus how many lines could not be read as a failure. */
export function readFlowFailures(stateDir: string, sinceMs: number): { rows: FlowFailureRow[]; malformed: number } {
  let raw: string;
  try {
    raw = fs.readFileSync(flowFailuresPath(stateDir), 'utf-8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { rows: [], malformed: 0 };
    throw err;
  }
  const rows: FlowFailureRow[] = [];
  let malformed = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed: any;
    try { parsed = JSON.parse(line); } catch { malformed++; continue; }
    const ts = typeof parsed?.ts === 'string' ? Date.parse(parsed.ts) : NaN;
    if (Number.isNaN(ts) || !isFlowName(parsed.name)) { malformed++; continue; }
    if (ts < sinceMs) continue;
    rows.push({ ts: parsed.ts, name: parsed.name, ...(typeof parsed.code === 'string' && parsed.code ? { code: parsed.code } : {}) });
  }
  return { rows, malformed };
}

/**
 * Each saved flow with its failed runs since `sinceMs`, most failures first, plus names that
 * failed with no flow file. Only names, the site and times leave a flow file: it also holds
 * the recorded URLs and request bodies.
 */
export function summarizeFlows(stateDir: string, flowsDir: string, sinceMs: number) {
  const { rows, malformed } = readFlowFailures(stateDir, sinceMs);
  const byName = new Map<string, { failed: Record<string, number>; failed_total: number; last_failure: string | null }>();
  const failures = (name: string) => byName.get(name) ?? { failed: {}, failed_total: 0, last_failure: null };
  for (const row of rows) {
    const entry = failures(row.name);
    const code = row.code ?? 'other';
    entry.failed[code] = (entry.failed[code] ?? 0) + 1;
    entry.failed_total++;
    entry.last_failure = row.ts;
    byName.set(row.name, entry);
  }
  const flows = [];
  const unreadable: string[] = [];
  const seen = new Set<string>();
  for (const { origin, name, file } of flowFiles(flowsDir)) {
    let flow: any = null;
    try { flow = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (flow?.version !== 1) { unreadable.push(`${origin}/${name}.json`); continue; }
    seen.add(name);
    flows.push({
      name, origin,
      created_at: typeof flow.createdAt === 'string' ? flow.createdAt : null,
      verified_at: typeof flow.verifiedAt === 'string' ? flow.verifiedAt : null,
      ...failures(name),
    });
  }
  const noFile = [...byName.keys()].filter(name => !seen.has(name)).map(name => ({ name, ...failures(name) }));
  const order = (a: { name: string; failed_total: number }, b: { name: string; failed_total: number }) => b.failed_total - a.failed_total || a.name.localeCompare(b.name);
  return { flows: flows.sort(order), no_file: noFile.sort(order), unreadable, malformed_rows: malformed };
}
