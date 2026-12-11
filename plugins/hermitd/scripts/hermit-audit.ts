// hermit-audit.ts: the read-only data behind /hermitd:hermit-audit.
//
// Usage:
//   bun hermit-audit.ts collect <state-dir> [--days N] [--section <name>]
//     One JSON object: run_id, window, agent, sources, then one object per section.
//     Each section is keyed by source, and each source is
//     {"status":"ok"|"unavailable"|"error","from":"<verb or file>","data":...}.
//     --section prints one section with longer lists.
//   bun hermit-audit.ts search <state-dir> "<query>" [--since=YYYY-MM-DD] [--limit=n]
//     {"hits":[...],"covered":[...],"chat_log":"ok"|"absent"|"unreadable"}.
//
// Every number comes from the verb that owns it: this script runs those verbs as
// children and nests their JSON, keeping or dropping fields. It writes nothing.
// A read-only open of the chat log may leave its two SQLite side files.
// Each call prints under 30,000 characters, the size a Bash tool result still
// reaches the model whole.

import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { costLogPath, pinStateDirOrExit } from './lib/cc-compat';
import { exitError, failJson, printJson } from './lib/cli';
import { isPaused } from './lib/pause';
import { readConfigOrNull } from './lib/config-read';
import { sharedLivenessAgeSecs } from './lib/liveness';
import { globDir, readFrontmatter } from './lib/frontmatter';
import { search } from './lib/search';
import { dbExists, dbPath } from './lib/channel-log';
import { browserDeployment, browserEnabled, browserProfile, type BrowserDeployment } from './lib/browser-runtime';
import { summarizeFlows } from './lib/flow-failures';

type Json = any;
type Status = 'ok' | 'unavailable' | 'error';
interface Source { status: Status; from: string; data: Json; note?: string }

const PLUGIN_ROOT = path.resolve(import.meta.dir, '..');
const MAX_CHARS = 30_000;
const CHILD_TIMEOUT_MS = 60_000;
const DOCTOR_TIMEOUT_MS = 120_000;
const OUTBOUND_CHECKS = ['channel-liveness', 'peer-inbox', 'connector', 'credential-expiry'];
const SECTIONS = ['health', 'cost', 'routines', 'work', 'trend', 'behavior', 'learning', 'inventory', 'follow_ups'] as const;
type Section = typeof SECTIONS[number];

async function verb(stateDir: string, from: string, script: string, args: string[], timeoutMs = CHILD_TIMEOUT_MS): Promise<Source> {
  const proc = Bun.spawn([process.execPath, path.join(PLUGIN_ROOT, 'scripts', script), ...args], {
    cwd: path.dirname(stateDir),
    env: { ...process.env, AGENT_DIR: stateDir },
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) return { status: 'error', from, data: { exit: code } };
  let data: Json;
  try { data = JSON.parse(stdout); } catch { return { status: 'error', from, data: null }; }
  const unavailable = data && typeof data === 'object' && !Array.isArray(data)
    && (data.status === 'unavailable' || 'error' in data);
  return { status: unavailable ? 'unavailable' : 'ok', from, data };
}

function file(from: string, read: () => Json): Source {
  try { return { status: 'ok', from, data: read() }; }
  catch { return { status: 'unavailable', from, data: null }; }
}

const readJsonFile = (p: string): Json => JSON.parse(fs.readFileSync(p, 'utf8'));


function pick(row: Json, keys: string[]): Json {
  const out: Json = {};
  for (const k of keys) if (row && k in row) out[k] = row[k];
  return out;
}

function memoryStats(dir: string): Json {
  let files = 0;
  let bytes = 0;
  let newest = 0;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      let st: fs.Stats;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) continue;
      files++;
      bytes += st.size;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    }
  };
  walk(dir);
  return { file_count: files, total_bytes: bytes, newest_change: newest ? new Date(newest).toISOString() : null };
}

function agentFacts(stateDir: string): Json {
  const cfg = readConfigOrNull(stateDir);
  let intent: string | null = null;
  try { intent = fs.readFileSync(path.join(stateDir, 'OPERATOR.md'), 'utf8').slice(0, 2000); } catch {}
  let paused: Json = null;
  try { paused = isPaused(stateDir); } catch {}
  let liveness: number | null = null;
  try { liveness = sharedLivenessAgeSecs(stateDir); } catch {}
  return {
    name: cfg?.agent_name ?? null,
    language: cfg?.language ?? null,
    operator_profile: cfg?.operator_profile ?? null,
    timezone: cfg?.timezone ?? null,
    stated_intent: intent,
    paused,
    liveness_age_secs: liveness === null ? null : Math.round(liveness),
  };
}

// Saved agent-browser flows with the failed runs the browser wrapper recorded, most
// failures first so the overview's row cut drops the flows with the fewest failures.
// Absent when the browser is off.
function browserFlows(stateDir: string, days: number): Source | null {
  const from = 'browser flows';
  let deployment: BrowserDeployment;
  try {
    if (!browserEnabled(stateDir)) return null;
    deployment = browserDeployment(stateDir);
  } catch { return { status: 'unavailable', from, data: null }; }
  if (deployment === 'docker_host') return { status: 'unavailable', from, data: { reason: 'docker_host' } };
  const flowsDir = path.join(path.dirname(browserProfile(stateDir, deployment)), 'flows');
  return file(from, () => summarizeFlows(stateDir, flowsDir, Date.now() - days * 86_400_000));
}

async function buildSection(name: Section, stateDir: string, days: number): Promise<Record<string, Source>> {
  const d = stateDir;
  const n = String(days);
  switch (name) {
    case 'health': {
      const checks = await verb(d, 'doctor-check --report-only', 'doctor-check.ts', [d, '--report-only'], DOCTOR_TIMEOUT_MS);
      const saved = file('state/doctor-report.json', () => {
        const report = readJsonFile(path.join(d, 'state', 'doctor-report.json'));
        return { ts: report.ts ?? null, checks: (report.checks ?? []).filter((c: Json) => OUTBOUND_CHECKS.includes(c?.id)) };
      });
      return { checks, saved_outbound: saved };
    }
    case 'cost': {
      const reflect = await verb(d, 'cost-report reflect', 'cost-report.ts', ['reflect', d, n]);
      reflect.note = 'window is UTC dates from a floor date';
      return { reflect };
    }
    case 'routines': {
      const health = await verb(d, 'routines health', 'routines.ts', ['health', d, '--days', n]);
      health.note = 'per-routine cost counts rows of the current attribution version only';
      const flows = browserFlows(d, days);
      return flows ? { health, flows } : { health };
    }
    case 'work': {
      const [open, outcomes] = await Promise.all([
        verb(d, 'task list --open', 'task.ts', ['list', d, '--open', '--limit', '20', '--json']),
        verb(d, 'task-report --recent', 'task-report.ts', [d, '--recent', '--limit', '20']),
      ]);
      return { open, outcomes };
    }
    case 'trend': {
      const reviews = file('compiled/review-weekly-*.md', () => {
        const dir = path.join(d, 'compiled');
        if (!fs.existsSync(dir)) throw new Error('missing');
        return globDir(dir, /^review-weekly-.*\.md$/).slice(-4)
          .map(f => ({ file: path.basename(f), frontmatter: readFrontmatter(f) }));
      });
      return { reviews };
    }
    case 'behavior': {
      const digest = await verb(d, 'transcript-digest', 'transcript-digest.ts', [d, '--days', n]);
      digest.note = 'derives from the same transcripts as cost';
      return { digest };
    }
    case 'learning': {
      const [patterns, roleReview, knowledge, memoryDir] = await Promise.all([
        verb(d, 'observations patterns', 'observations.ts', ['patterns', d]),
        verb(d, 'role-review pending', 'role-review.ts', [d, 'pending']),
        verb(d, 'knowledge-lint', 'knowledge-lint.ts', [d]),
        verb(d, 'memory-dir', 'memory-dir.ts', [path.dirname(d)]),
      ]);
      const reflection = file('state/reflection-state.json', () =>
        readJsonFile(path.join(d, 'state', 'reflection-state.json')).counters ?? null);
      let memory: Source = memoryDir;
      if (memoryDir.status === 'ok') {
        const dir = memoryDir.data?.dir;
        memory = memoryDir.data?.exists && typeof dir === 'string'
          ? file('memory-dir', () => ({ dir, ...memoryStats(dir) }))
          : { status: 'unavailable', from: 'memory-dir', data: memoryDir.data };
      }
      return { patterns, role_review: roleReview, knowledge, reflection, memory };
    }
    case 'inventory': {
      const [duties, skills, proactive] = await Promise.all([
        verb(d, 'duties summary', 'duties.ts', ['summary', d]),
        verb(d, 'skills usage', 'skills.ts', ['usage']),
        verb(d, 'task list --dedupe-prefix proactive:', 'task.ts', ['list', d, '--all', '--dedupe-prefix', 'proactive:', '--json', '--limit', '1000']),
      ]);
      if (proactive.status === 'ok' && Array.isArray(proactive.data?.rows)) {
        proactive.data = { rows: proactive.data.rows.map((r: Json) => pick(r, ['dedupe_key', 'title', 'closed_by'])), total: proactive.data.total };
      }
      const settings = file('config.json', () => {
        const cfg = readConfigOrNull(d);
        if (!cfg) throw new Error('unreadable');
        return {
          routines: (cfg.routines ?? []).map((r: Json) => pick(r, ['id', 'skill', 'schedule', 'enabled', 'model', 'chat'])),
          monitors: (cfg.monitors ?? []).map((m: Json) => pick(m, ['id', 'enabled', 'every', 'schedule'])),
          heartbeat: cfg.heartbeat ?? null,
        };
      });
      return { duties, skills, proactive, settings };
    }
    case 'follow_ups': {
      const later = await verb(d, 'later list --claim-prefix audit:', 'later.ts', ['list', d, '--claim-prefix', 'audit:']);
      return { later };
    }
  }
}

function sourcesSummary(stateDir: string, memory: Source | undefined): Json {
  const costLog = costLogPath(stateDir);
  let readable = false;
  try { fs.accessSync(costLog, fs.constants.R_OK); readable = fs.statSync(costLog).isFile(); } catch {}
  let doctorTs: string | null = null;
  try { doctorTs = readJsonFile(path.join(stateDir, 'state', 'doctor-report.json')).ts ?? null; } catch {}
  return {
    cost_log: { present: fs.existsSync(costLog), readable },
    doctor_report_ts: doctorTs,
    chat_log: { present: dbExists(stateDir) },
    ...(memory ? { memory_dir: { present: memory.status === 'ok' } } : {}),
  };
}

/** Cut every list to `items` rows (counting the rest in `<key>_omitted`) and every string to `chars`. */
function shrink(value: Json, items: number, chars: number): Json {
  if (typeof value === 'string') return value.length > chars ? value.slice(0, chars) : value;
  if (Array.isArray(value)) return value.slice(0, items).map(v => shrink(v, items, chars));
  if (!value || typeof value !== 'object') return value;
  const out: Json = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = shrink(v, items, chars);
    if (Array.isArray(v) && v.length > items) out[`${k}_omitted`] = v.length - items;
  }
  return out;
}

function bounded(value: Json, items: number, chars: number): Json {
  let out = shrink(value, items, chars);
  while (JSON.stringify(out).length >= MAX_CHARS && (items > 1 || chars > 40)) {
    items = Math.max(1, Math.floor(items / 2));
    chars = Math.max(40, Math.floor(chars / 2));
    out = shrink(value, items, chars);
  }
  return out;
}

function dropResultBodies(work: Record<string, Source>): void {
  const rows = work.outcomes?.data?.rows;
  if (work.outcomes?.status === 'ok' && Array.isArray(rows)) {
    work.outcomes.data = { ...work.outcomes.data, rows: rows.map(({ result, ...rest }: Json) => rest) };
  }
}

// The overview lists only the checks that are not ok, so a failing check is never cut by
// the row limit; `ok_count` counts the rest.
function keepFlaggedChecks(health: Record<string, Source>): void {
  const checks = health.checks?.data?.checks;
  if (health.checks?.status === 'ok' && Array.isArray(checks)) {
    const flagged = checks.filter((c: Json) => c?.status !== 'ok');
    health.checks.data = { ...health.checks.data, checks: flagged, ok_count: checks.length - flagged.length };
  }
}

function utcStamp(date: Date): string {
  const iso = date.toISOString();
  return `A-${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

async function collect(stateDir: string, args: string[]): Promise<void> {
  let days = 14;
  let only: Section | null = null;
  while (args.length) {
    const arg = args.shift();
    if (arg === '--days') {
      days = Number(args.shift());
      if (!Number.isInteger(days) || days < 1 || days > 365) exitError('invalid_days');
    } else if (arg === '--section') {
      const name = args.shift() as Section;
      if (!SECTIONS.includes(name)) exitError('invalid_section');
      only = name;
    } else exitError('invalid_arguments');
  }
  const now = new Date();
  const head = {
    run_id: utcStamp(now),
    window: { days, since: new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10), as_of: now.toISOString() },
    agent: agentFacts(stateDir),
  };
  const names = only ? [only] : [...SECTIONS];
  const built = await Promise.all(names.map(name => buildSection(name, stateDir, days)));
  const sections: Record<string, Record<string, Source>> = {};
  names.forEach((name, i) => { sections[name] = built[i]; });
  const sources = sourcesSummary(stateDir, sections.learning?.memory);
  if (only) {
    printJson(bounded({ ...head, sources, [only]: sections[only] }, 40, 2000));
    return;
  }
  dropResultBodies(sections.work);
  keepFlaggedChecks(sections.health);
  printJson(bounded({ ...head, sources, ...sections }, 8, 400));
}

function chatLogState(stateDir: string): 'ok' | 'absent' | 'unreadable' {
  if (!dbExists(stateDir)) return 'absent';
  try {
    const db = new Database(dbPath(stateDir), { readonly: true });
    try { db.query('SELECT 1 FROM messages LIMIT 1').all(); } finally { db.close(); }
    return 'ok';
  } catch { return 'unreadable'; }
}

function runSearch(stateDir: string, args: string[]): void {
  const opts: Json = {};
  const parts: string[] = [];
  for (const arg of args) {
    if (arg.startsWith('--since=')) opts.since = arg.slice('--since='.length);
    else if (arg.startsWith('--limit=')) {
      const n = parseInt(arg.slice('--limit='.length), 10);
      if (!Number.isInteger(n) || n < 1) exitError('invalid_limit');
      opts.limit = n;
    } else if (arg.startsWith('--')) exitError('invalid_arguments');
    else parts.push(arg);
  }
  const query = parts.join(' ').trim();
  if (!query) exitError('no_query');
  const chatLog = chatLogState(stateDir);
  let hits: Json[];
  try { hits = search(stateDir, query, opts); } catch { exitError('search_failed'); }
  const out = () => ({ hits, covered: ['sessions', 'compiled', 'tasks', 'proposals_archive', 'chat_log'], chat_log: chatLog });
  while (JSON.stringify(out()).length >= MAX_CHARS && hits.length > 0) hits = hits.slice(0, -1);
  printJson(out());
}

async function main(): Promise<void> {
  const [verbName, dirArg, ...rest] = process.argv.slice(2);
  if (!verbName || !dirArg) exitError();
  const stateDir = pinStateDirOrExit(dirArg);
  if (verbName === 'collect') await collect(stateDir, rest);
  else if (verbName === 'search') runSearch(stateDir, rest);
  else exitError('unknown_verb');
}

if (import.meta.main) main().catch(error => failJson(error));
