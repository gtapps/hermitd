// health-snapshot.ts: read-only JSON snapshot for /hermitd:hermit-doctor health.
//
// Usage:
//   bun health-snapshot.ts [state-dir] [--lint]
//   .hermit/bin/hermitd-run health-snapshot .hermit [--lint]
//
// Prints one JSON object under 30,000 characters with keys:
//   alerts, tasks, routines, knowledge, channels, recent
// Writes nothing. Missing or unreadable sources are reported inside their own
// section while exit code stays 0. Real failures print {"error":"<token>"} with exit 1.

import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy } from './lib/access';
import { pinStateDirOrExit } from './lib/cc-compat';
import { failJson, printJson } from './lib/cli';
import { alertStatePath, readAlertState } from './lib/alert-state';
import { readConfigOrNull } from './lib/config-read';
import { acceptedProposalDates } from './lib/proposals/metrics';
import { file, readJsonFile, verb, type Json } from './lib/source-readers';
import { pendingDecision, readTasks } from './lib/tasks';

const MAX_CHARS = 30_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function parseArgs(argv: string[]): { dirArg: string; lint: boolean } {
  let dirArg: string | null = null;
  let lint = false;
  for (const arg of argv) {
    if (arg === '--lint') {
      lint = true;
    } else if (arg.startsWith('-')) {
      throw new Error('invalid_arguments');
    } else if (dirArg === null) {
      dirArg = arg;
    } else {
      throw new Error('invalid_arguments');
    }
  }
  return { dirArg: dirArg ?? '.hermit', lint };
}

function ageFrom(ts: unknown, now: number): { ms: number; age_days: number; age_hours: number } | null {
  if (typeof ts !== 'string' || !ts) return null;
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return null;
  const ms = Math.max(0, now - parsed);
  return { ms, age_days: Math.floor(ms / DAY_MS), age_hours: Math.floor(ms / HOUR_MS) };
}

function buildAlerts(stateDir: string, now: number): Json {
  const read = readAlertState(alertStatePath(stateDir));
  if (read.kind !== 'ok') {
    return {
      status: 'unavailable',
      reason: read.kind,
      active_count: 0,
      oldest_active: null,
      suppressed_count: 0,
      oldest_suppressed: null,
    };
  }
  const entries = Object.values(read.value.alerts ?? {}).filter((v): v is Json => v !== null && typeof v === 'object');
  let activeCount = 0;
  let suppressedCount = 0;
  let oldestActive: { text: string; first_seen: string | null; age_days: number | null; age_hours: number | null; _ts: number } | null = null;
  let oldestSuppressed: { text: string; first_seen: string | null; age_days: number | null; age_hours: number | null; _ts: number } | null = null;

  for (const entry of entries) {
    const firstSeen = typeof entry.first_seen === 'string' ? entry.first_seen : null;
    const parsedTs = firstSeen ? Date.parse(firstSeen) : NaN;
    const sortTs = Number.isFinite(parsedTs) ? parsedTs : Infinity;
    const age = ageFrom(firstSeen, now);
    const item = {
      text: typeof entry.text === 'string' ? entry.text : '',
      first_seen: firstSeen,
      age_days: age?.age_days ?? null,
      age_hours: age?.age_hours ?? null,
      _ts: sortTs,
    };
    if (entry.suppressed === true) {
      suppressedCount++;
      if (!oldestSuppressed || item._ts < oldestSuppressed._ts) oldestSuppressed = item;
    } else {
      activeCount++;
      if (!oldestActive || item._ts < oldestActive._ts) oldestActive = item;
    }
  }

  const strip = (x: typeof oldestActive) => x ? { text: x.text, first_seen: x.first_seen, age_days: x.age_days, age_hours: x.age_hours } : null;
  return {
    status: 'ok',
    active_count: activeCount,
    oldest_active: strip(oldestActive),
    suppressed_count: suppressedCount,
    oldest_suppressed: strip(oldestSuppressed),
  };
}

function buildTasks(stateDir: string, now: number): Json {
  const src = file('tasks/', () => readTasks(stateDir));
  if (src.status !== 'ok') {
    return {
      status: 'unavailable',
      open_total: 0,
      pending_decisions: { count: 0, longest_wait_hours: null, longest_wait_days: null },
      proposals: { waiting_count: 0, approved_open_count: 0, oldest_approved: [] },
    };
  }
  const openTasks = (src.data as ReturnType<typeof readTasks>).filter(t => t.status === 'open');
  const pending = openTasks.filter(t => pendingDecision(t) !== null);
  let longestWaitMs = -1;
  for (const t of pending) {
    const age = ageFrom(t.waiting_since ?? t.opened_at, now);
    if (age && age.ms > longestWaitMs) longestWaitMs = age.ms;
  }

  const proposals = openTasks.filter(t => t.kind === 'proposal');
  const waiting = proposals.filter(t => t.approved_rev === null);
  const approvedOpen = proposals.filter(t => t.approved_rev !== null);
  const acceptedDates = acceptedProposalDates(stateDir);

  const oldestApproved = approvedOpen
    .map(t => {
      const acceptedAt = acceptedDates.get(t.id) ?? t.opened_at;
      const age = ageFrom(acceptedAt, now);
      return {
        id: t.id,
        title: t.title,
        accepted_at: acceptedAt,
        days_open: age?.age_days ?? 0,
        _ts: Number.isFinite(Date.parse(acceptedAt)) ? Date.parse(acceptedAt) : Infinity,
      };
    })
    .sort((a, b) => a._ts - b._ts || a.id.localeCompare(b.id))
    .slice(0, 3)
    .map(({ _ts: _, ...rest }) => rest);

  return {
    status: 'ok',
    open_total: openTasks.length,
    pending_decisions: {
      count: pending.length,
      longest_wait_hours: longestWaitMs >= 0 ? Math.floor(longestWaitMs / HOUR_MS) : null,
      longest_wait_days: longestWaitMs >= 0 ? Math.floor(longestWaitMs / DAY_MS) : null,
    },
    proposals: {
      waiting_count: waiting.length,
      approved_open_count: approvedOpen.length,
      oldest_approved: oldestApproved,
    },
  };
}

function skipReasonFor(row: Json | undefined): string | null {
  if (!row) return null;
  if (row.paused) return `auto-paused (${row.paused.failures} failures)`;
  if (row.held) return `held (${row.held.code})`;
  if (typeof row.skips === 'number' && row.skips > 0) {
    return typeof row.precheck_skips === 'number' && row.precheck_skips > 0 ? 'precheck' : 'skipped';
  }
  return null;
}

function buildRoutines(config: Json | null, healthSrc: Json, stateDir: string): Json {
  const reflectSrc = file('state/reflection-state.json', () =>
    readJsonFile(path.join(stateDir, 'state', 'reflection-state.json')));
  const counters = reflectSrc.status === 'ok' && reflectSrc.data && typeof reflectSrc.data.counters === 'object'
    ? reflectSrc.data.counters
    : null;
  const reflect = counters
    ? {
        status: 'ok',
        last_reflection: typeof reflectSrc.data.last_reflection === 'string' ? reflectSrc.data.last_reflection : null,
        total_runs: typeof counters.total_runs === 'number' ? counters.total_runs : 0,
        empty_runs: typeof counters.empty_runs === 'number' ? counters.empty_runs : 0,
        proposals_created: typeof counters.proposals_created === 'number' ? counters.proposals_created : 0,
        since: typeof counters.since === 'string' ? counters.since : null,
      }
    : {
        status: 'unavailable',
        last_reflection: null,
        total_runs: null,
        empty_runs: null,
        proposals_created: null,
        since: null,
      };

  if (!config) {
    return { status: 'unavailable', items: [], reflect };
  }

  const byId = new Map<string, Json>();
  if (healthSrc.status === 'ok' && Array.isArray(healthSrc.data?.routines)) {
    for (const row of healthSrc.data.routines) {
      if (row && typeof row.id === 'string') byId.set(row.id, row);
    }
  }

  const configured = Array.isArray(config.routines) ? config.routines : [];
  const items = configured
    .filter((r: Json) => r && typeof r.id === 'string')
    .map((r: Json) => {
      const row = byId.get(r.id);
      return {
        id: r.id,
        schedule: typeof r.schedule === 'string' ? r.schedule : null,
        enabled: r.enabled !== false,
        last_run: row?.last_fire ?? null,
        fire_count: typeof row?.fires === 'number' ? row.fires : 0,
        skip_reason: skipReasonFor(row),
      };
    });

  return { status: 'ok', items, reflect };
}

function buildKnowledge(lintSrc: Json, includeFindings: boolean): Json {
  if (lintSrc.status !== 'ok') {
    return includeFindings
      ? { status: lintSrc.status, counts: null, findings: null }
      : { status: lintSrc.status, counts: null };
  }
  const counts = lintSrc.data?.counts ?? { raw: 0, compiled: 0, archived: 0 };
  if (includeFindings) {
    return { status: 'ok', counts, findings: lintSrc.data?.findings ?? {} };
  }
  return { status: 'ok', counts };
}

function buildChannels(config: Json | null, stateDir: string): Json {
  if (!config) return { status: 'unavailable', items: [] };
  const channels = config.channels && typeof config.channels === 'object' && !Array.isArray(config.channels)
    ? config.channels
    : {};
  const home = accessPolicy(config).routes.home?.to;
  let activity: Json = {};
  try { activity = JSON.parse(fs.readFileSync(path.join(stateDir, 'channel-activity.json'), 'utf8')); } catch { /* nobody has written yet */ }
  const items = Object.entries(channels)
    .filter(([name, entry]) => name !== 'primary' && entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    .map(([name]: [string, Json]) => ({
      name,
      ready: home?.startsWith(`${name}:`) === true || activity[name]?.last_reply_at !== undefined,
    }));
  return { status: 'ok', items };
}

function buildRecent(recentSrc: Json): Json {
  if (recentSrc.status !== 'ok') return { status: recentSrc.status, items: [] };
  const rows = Array.isArray(recentSrc.data?.rows) ? recentSrc.data.rows : [];
  const items = rows.slice(0, 5).map((r: Json) => ({
    title: typeof r.title === 'string' ? r.title : '',
    outcome: typeof r.outcome === 'string' ? r.outcome : 'open',
    waiting_reason: r.waiting_label ?? r.waiting_on ?? null,
    lessons: Array.isArray(r.lessons) ? r.lessons : [],
  }));
  return { status: 'ok', items };
}

function boundSnapshot(snapshot: Json): Json {
  if (JSON.stringify(snapshot).length <= MAX_CHARS) return snapshot;
  const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '…' : s);

  if (snapshot.alerts?.oldest_active?.text) {
    snapshot.alerts.oldest_active.text = clip(snapshot.alerts.oldest_active.text, 200);
  }
  if (snapshot.alerts?.oldest_suppressed?.text) {
    snapshot.alerts.oldest_suppressed.text = clip(snapshot.alerts.oldest_suppressed.text, 200);
  }
  if (Array.isArray(snapshot.recent?.items)) {
    snapshot.recent.items = snapshot.recent.items.map((item: Json) => ({
      ...item,
      title: clip(String(item.title ?? ''), 120),
      waiting_reason: item.waiting_reason ? clip(String(item.waiting_reason), 120) : null,
      lessons: Array.isArray(item.lessons) ? item.lessons.slice(0, 3).map((l: string) => clip(String(l), 160)) : [],
    }));
  }
  if (JSON.stringify(snapshot).length <= MAX_CHARS) return snapshot;

  if (snapshot.knowledge?.findings && typeof snapshot.knowledge.findings === 'object') {
    const trimmed: Record<string, Json[]> = {};
    for (const [k, list] of Object.entries(snapshot.knowledge.findings)) {
      if (Array.isArray(list)) {
        trimmed[k] = list.slice(0, 5).map((f: Json) => ({
          ...f,
          detail: typeof f?.detail === 'string' ? clip(f.detail, 120) : f?.detail,
        }));
      }
    }
    snapshot.knowledge.findings = trimmed;
  }
  if (JSON.stringify(snapshot).length <= MAX_CHARS) return snapshot;

  if (Array.isArray(snapshot.routines?.items)) {
    snapshot.routines.items = snapshot.routines.items.slice(0, 20);
  }
  if (Array.isArray(snapshot.recent?.items)) {
    snapshot.recent.items = snapshot.recent.items.slice(0, 3).map((item: Json) => ({
      ...item,
      lessons: Array.isArray(item.lessons) ? item.lessons.slice(0, 1).map((l: string) => clip(String(l), 80)) : [],
    }));
  }
  if (JSON.stringify(snapshot).length <= MAX_CHARS) return snapshot;

  if (snapshot.knowledge && 'findings' in snapshot.knowledge) {
    snapshot.knowledge.findings = { truncated: [{ detail: 'Findings exceeded snapshot size budget' }] };
  }
  return snapshot;
}

async function main() {
  const { dirArg, lint } = parseArgs(process.argv.slice(2));
  const stateDir = pinStateDirOrExit(dirArg);
  const now = Date.now();
  const config = readConfigOrNull(stateDir);

  const [routinesHealth, knowledgeLint, recentTasks] = await Promise.all([
    verb(stateDir, 'routines health', 'routines.ts', ['health', stateDir]),
    verb(stateDir, 'knowledge-lint', 'knowledge-lint.ts', [stateDir]),
    verb(stateDir, 'task-report', 'task-report.ts', [stateDir, '--limit', '5']),
  ]);

  const snapshot = boundSnapshot({
    alerts: buildAlerts(stateDir, now),
    tasks: buildTasks(stateDir, now),
    routines: buildRoutines(config, routinesHealth, stateDir),
    knowledge: buildKnowledge(knowledgeLint, lint),
    channels: buildChannels(config, stateDir),
    recent: buildRecent(recentTasks),
  });

  printJson(snapshot);
}

main().catch(failJson);
