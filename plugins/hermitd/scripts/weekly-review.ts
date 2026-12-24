#!/usr/bin/env bun
import { readTaskReports } from './lib/task-report';
import { taskStandup, readTasks } from './lib/tasks';
import { acceptedProposalDates } from './lib/proposals/metrics';
import { dutySummary } from './lib/duty-summary';
// weekly-review.ts — generates a weekly review report
// Zero npm dependencies. Node stdlib only.
// Usage: bun weekly-review.ts <hermit-state-dir> [--routine <id>]
//   hermit-state-dir: path to .hermit/ in the target project (default: .hermit)
//   --routine: the routine sending the summary; its own `chat` receives it, else the home chat
// Output: `{"path":"<review file>","client":{...},"knowledge_findings":N,"usage_docs":N,"dream":{...}}`.
// `client` holds the task titles and page names the receiving chat may see. The two counts
// size the review's Knowledge Health and Usage sections (0 = section absent).

import fs from 'node:fs';
import path from 'node:path';
import { readFrontmatter, readFileWithFrontmatter, parseFrontmatter, newestByType, globDir } from './lib/frontmatter';
import { costLogPath, hermitDir as resolveHermitRoot } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { readRoutineHistory } from './lib/routines/history';
import { formatTokens } from './lib/format';
import { shortPropId } from './lib/dashboard';
import { lint as knowledgeLint } from './knowledge-lint';
import { unusedDocs } from './lib/usage-archive';
import { isWeeklyReport, readMaintenance } from './lib/maintenance';
import { LearnedSkills, SKILL_NAME } from './lib/learned-skills';
import { exitError, flagValue, printJson } from './lib/cli';
import { audienceVisible, briefVisibility } from './lib/channel-auth';
import { briefDestination } from './lib/brief-digest';
import { homeChatKey } from './lib/home-chat';

type Json = any;

// --- Args ---
// An absolute arg (as tests pass) is used verbatim; a relative/absent arg is
// resolved via the anchored hermitDir() so state access survives cwd drift.
const hermitArg = process.argv[2];
const hermitDir = hermitArg && path.isAbsolute(hermitArg) ? hermitArg : resolveHermitRoot();
const settled = readSettledConfig(hermitDir);
let destination = homeChatKey(settled.channels);
if (process.argv.includes('--routine')) {
  try { destination = briefDestination(settled, { routine: flagValue(process.argv, '--routine') ?? '' }); } catch { exitError('unknown_routine'); }
}

// --- ISO week calculation ---

function getISOWeek(date: Date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return { year: d.getUTCFullYear(), week: weekNo };
}

function isoWeekKey(date: Date) {
  const { year, week } = getISOWeek(date);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function weekDateRange(year: number, week: number) {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - (jan4Day - 1) + (week - 1) * 7);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  const months = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const fmt = (d: Date) => `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return `${fmt(monday)}–${fmt(sunday)}, ${year}`;
}

// --- Determine current week ---
const now = new Date();
const { year: currentYear, week: currentWeek } = getISOWeek(now);
const weekKey = isoWeekKey(now);

// Week boundaries (Mon 00:00 UTC → Sun 23:59 UTC)
const jan4 = new Date(Date.UTC(currentYear, 0, 4));
const jan4Day = jan4.getUTCDay() || 7;
const weekStart = new Date(jan4);
weekStart.setUTCDate(jan4.getUTCDate() - (jan4Day - 1) + (currentWeek - 1) * 7);
const weekEnd = new Date(weekStart);
weekEnd.setUTCDate(weekStart.getUTCDate() + 7); // exclusive

// Bounded digest for the operator; raw dream receipts never enter model context.
const dream = { runs: 0, flagged: 0, changes: 0 };
try {
  const lines = fs.readFileSync(path.join(hermitDir, 'state/dream-log.jsonl'), 'utf8').split('\n');
  for (const line of lines) {
    let row: Json;
    try { row = JSON.parse(line); } catch { continue; }
    const at = new Date(row.at);
    if (!(at >= weekStart && at < weekEnd)) continue;
    dream.runs++;
    if (row.status === 'flagged') dream.flagged++;
    if (Number.isFinite(row.changes) && row.changes >= 0) dream.changes += row.changes;
  }
} catch { /* No dream history yet. */ }

// Task reports are the only work-record input; frozen archives are not read.
const reports = readTaskReports(hermitDir);
const allSessions = reports.filter(record => record.closed_at !== null).map(record => ({
  file: record.source_path,
  fm: { id: path.basename(record.source_path, '.md'), date: record.closed_at!, cost_usd: record.cost,
    status: record.outcome, tags: [] as string[], tokens: undefined as number | undefined },
  content: record.lessons.join('\n'), parsedDate: new Date(record.closed_at!),
}));
const weekSessions = allSessions.filter(s => s.parsedDate >= weekStart && s.parsedDate < weekEnd);
const deliveredReports = reports.filter(record => record.outcome === 'done' && record.closed_at
  && new Date(record.closed_at) >= weekStart && new Date(record.closed_at) < weekEnd);
const delivered = deliveredReports.map(record => record.title);

// Proposal lifecycle counts come from records; consent timestamps come from the ledger.
const taskRecords = readTasks(hermitDir);
const proposalRecords = taskRecords.filter(record => record.kind === 'proposal');
const acceptedDates = acceptedProposalDates(hermitDir);
const allProposals = proposalRecords.map(record => ({ file: record.id, fm: {
  id: record.id, title: record.title, source: record.source, created: record.created,
  status: record.closed_by === 'cancelled' ? 'dismissed' : record.status === 'closed' ? 'resolved' : record.approved_rev !== null ? 'accepted' : 'proposed',
  accepted_date: acceptedDates.get(record.id) ?? null, resolved_date: record.closed_at,
  tags: Array.isArray(record.tags) ? record.tags : record.tags ? JSON.parse(record.tags) : [],
} }));
const inWeek = (value: string | null) => value !== null && new Date(value) >= weekStart && new Date(value) < weekEnd;
const weekCreated = allProposals.filter(row => inWeek(row.fm.created));
const weekAccepted = allProposals.filter(row => inWeek(row.fm.accepted_date));
const weekResolved = allProposals.filter(row => row.fm.status === 'resolved' && inWeek(row.fm.resolved_date));

// --- Metrics ---
const sessionsCount = weekSessions.length;
const attributedCost = weekSessions.reduce((sum, s) => sum + Number(s.fm.cost_usd || 0), 0);
const avgCost = sessionsCount > 0 ? attributedCost / sessionsCount : 0;

// Task reports carry only the cost attributed to each task; the week's spend and
// token totals come from the cost-log rows, so they hold when no task closed.
let totalCost = 0;
let totalTokens = 0;
const weekCostLog = costLogPath(hermitDir);
const weekStartStr = weekStart.toISOString().slice(0, 10);
const weekEndStr = weekEnd.toISOString().slice(0, 10);
try {
  const lines = fs.readFileSync(weekCostLog, 'utf-8').trim().split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      const d = (e.timestamp || '').slice(0, 10);
      if (d >= weekStartStr && d < weekEndStr) {
        totalCost += e.estimated_cost_usd || 0;
        totalTokens += e.total_tokens || 0;
      }
    } catch {}
  }
} catch {}
const avgTokens = sessionsCount > 0 ? Math.round(totalTokens / sessionsCount) : 0;

// --- Honesty rule: pre-build tag counts for O(1) lookup ---
const totalSessionCount = allSessions.length;
const IMPACT_THRESHOLD = 0.3;
const tagCounts = new Map<string, number>();
for (const s of allSessions) {
  for (const tag of (s.fm.tags || [])) {
    tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
  }
}

function canShowTagImpact(tag: string) {
  if (totalSessionCount === 0) return false;
  return (tagCounts.get(tag) || 0) / totalSessionCount < IMPACT_THRESHOLD;
}

// --- Recently resolved: show numeric impact only when honesty rule passes ---
function countIncompleteSessions(propTags: string[], datePredicate: (d: Date) => boolean) {
  return allSessions.filter(s =>
    datePredicate(s.parsedDate) &&
    (s.fm.status === 'cancelled' || s.fm.status === 'unconfirmed') &&
    propTags.some(t => (s.fm.tags || []).includes(t))
  ).length;
}

const resolvedWithImpact = weekResolved.map(p => {
  const propTags = p.fm.tags || [];
  const resolvedDate = new Date(p.fm.resolved_date!);
  const preCount = countIncompleteSessions(propTags, d => d < resolvedDate);
  const postCount = countIncompleteSessions(propTags, d => d >= resolvedDate);
  const showImpact = propTags.some((t: string) => canShowTagImpact(t));
  return { p, preCount, postCount, showImpact };
});

// --- Open loops (proposals proposed for a long time without response) ---
const openLoops = allProposals
  .filter(p => p.fm.status === 'proposed' && p.fm.created)
  .map(p => {
    const created = new Date(p.fm.created);
    const sessionsSince = allSessions.filter(s => s.parsedDate > created).length;
    return { p, sessionsSince };
  })
  .filter(o => o.sessionsSince >= 5)
  .sort((a, b) => (a.p.fm.created || '').localeCompare(b.p.fm.created || ''));

// --- Reflect vital-signs ---
// Weekly runs come from routine fires; surfaced and accepted counts come from
// reflect-exclusive micro-proposal events. All reads fail open to zeros.
const reflectRoutineIds = new Set(readSettledConfig(hermitDir).routines
  .filter((routine: any) => String(routine.skill ?? '').split(/\s+/)[0] === 'hermitd:reflect')
  .map((routine: any) => routine.id));
const reflectRuns = readRoutineHistory(path.join(hermitDir, 'state', 'routine-metrics.jsonl'), 7, new Date(weekEnd.getTime() - 1))
  .routines.filter(routine => reflectRoutineIds.has(routine.id))
  .reduce((sum, routine) => sum + routine.fires, 0);

// micro-queued / micro-resolved are reflect-exclusive event types: only the
// output regardless of which surface records the approval. `created`/`responded`
// are shared by capability-brainstorm, operator-request, and channel callers and
// carry no reflect-distinguishing field (the `source` enum value `auto-detected`
// is shared), so Tier-3 reflect proposals routing through them are deliberately
// excluded — undercount, never over-claim non-reflect activity as reflect's.
// Bridged asks (kind:"ask") ride the same micro-queued event for ID sequencing
// but are other skills' bounded asks, not reflect candidates — exclude them.
const autoDetectedIds = new Set(proposalRecords.filter(record => record.source === 'auto-detected').map(record => record.id));
let reflectSurfaced = 0;
let reflectAccepted = 0;
try {
  const lines = fs.readFileSync(path.join(hermitDir, 'state', 'proposal-metrics.jsonl'), 'utf-8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      const d = new Date(e.ts);
      if (!(d >= weekStart && d < weekEnd)) continue;
      if (e.type === 'created' && autoDetectedIds.has(e.proposal_id)) reflectSurfaced++;
      if (e.type === 'responded' && e.action === 'accept' && autoDetectedIds.has(e.proposal_id)) reflectAccepted++;
    } catch {}
  }
} catch {}

// Approximation: only reflect runs attributed as routine cost-log sources are
// counted; quick-mode reflect_after runs inside other sessions are not.
let reflectCost = 0;
try {
  const lines = fs.readFileSync(costLogPath(hermitDir), 'utf-8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (typeof e.source !== 'string' || !e.source.startsWith('routine:')
        || !reflectRoutineIds.has(e.source.slice('routine:'.length))) continue;
      const d = new Date(e.timestamp);
      if (d >= weekStart && d < weekEnd) reflectCost += e.estimated_cost_usd || 0;
    } catch {}
  }
} catch {}

// observations.jsonl is the reflect ledger's kill signal: empty everywhere =
// graduation never fires.
let reflectObsTotal = 0;
let reflectObsWeek = 0;
try {
  const lines = fs.readFileSync(path.join(hermitDir, 'state', 'observations.jsonl'), 'utf-8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    reflectObsTotal++;
    try {
      const e = JSON.parse(line);
      const d = new Date(e.ts);
      if (d >= weekStart && d < weekEnd) reflectObsWeek++;
    } catch {}
  }
} catch {}

// --- Usage: compiled/ docs nobody used. maintenance.ts moves them; this only lists. ---
const { docs: untouchedDocs, staleDays: usageStaleDays, autoArchive: usageAutoArchive, evidence: compiledEvidence } =
  unusedDocs(hermitDir, settled.knowledge, now.getTime());
const compiledDir = path.join(hermitDir, 'compiled');

// What was put away since the last review of an earlier week, so running this one again lists the same names.
const previousReviews = globDir(compiledDir, /^review-weekly-.*\.md$/).map(file => readFrontmatter(file))
  .filter(fm => fm && fm.week !== weekKey).map(fm => Date.parse(fm!.created)).filter(Number.isFinite);
const tidiedSince = previousReviews.length ? Math.max(...previousReviews) : now.getTime() - 7 * 86400000;
const tidied = (readMaintenance(hermitDir)?.tidied ?? []).filter(doc => Date.parse(doc.at) >= tidiedSince);
const autoArchived = tidied.map(doc => doc.stem);

const learned = new LearnedSkills(hermitDir);
const skillLedger = learned.ledger();
const learnedNames = [...new Set(skillLedger.filter(row => row.action === 'create' && SKILL_NAME.test(row.skill)).map(row => row.skill))].sort();
const skillsNew = new Set(skillLedger.filter(row => row.action === 'create' && new Date(row.ts) >= weekStart && new Date(row.ts) < weekEnd).map(row => row.skill)).size;
const skillsOftenPatched = learnedNames.filter(name => skillLedger.filter(row => row.skill === name && row.action === 'patch' && new Date(row.ts) >= weekStart && new Date(row.ts) < weekEnd).length >= 3).length;
const skillsSection = `### Skills\nSkills: ${skillsNew} new, ${skillsOftenPatched} often patched.\n\n`;

const usageUntouchedCount = untouchedDocs.length;

let usageSection = '';
if (autoArchived.length > 0 || untouchedDocs.length > 0) {
  const DOC_CAP = 10;
  usageSection = `### Usage (no tracked use ≥${usageStaleDays}d)\n`;
  for (const stem of autoArchived) {
    usageSection += `- compiled/${stem}.md — auto-archived to compiled/.archive/ (restore by moving it back)\n`;
  }
  for (const d of untouchedDocs.slice(0, DOC_CAP)) {
    const lastReadStr = d.lastRead !== null ? new Date(d.lastRead).toISOString().slice(0, 10) : 'never';
    usageSection += `- compiled/${d.stem}.md — last tracked read ${lastReadStr}, updated ${d.date.toISOString().slice(0, 10)}\n`;
  }
  if (untouchedDocs.length > DOC_CAP) usageSection += `- (+${untouchedDocs.length - DOC_CAP} more)\n`;
  if (usageAutoArchive && !compiledEvidence) {
    usageSection += `Nothing was auto-archived: the ledger holds no compiled/ read at all, which reads as a tracking gap rather than as disuse. These stay suggestions until it records one.\n`;
  }
  usageSection += `Tracked sources: compiled/ Reads (subagent reads included); startup injection is not tracked.\n\n`;
}

// --- Build report ---

const frontmatter = [
  '---',
  'type: review',
  // It names tasks and pages from every chat.
  'audience: operator',
  `title: "Weekly Review: ${weekKey}"`,
  `created: ${now.toISOString()}`,
  'tags: [weekly, review]',
  'generated: true',
  `week: ${weekKey}`,
  `tasks_count: ${sessionsCount}`,
  // Commas neutralized — the shared frontmatter array parser (lib/frontmatter.ts)
  // naively splits on every comma with no quote-awareness, so a comma inside an
  // annotation would corrupt this into extra array entries. Quotes need no
  // escaping: the parser strips only the outer quote pair and never unescapes.
  `delivered_count: ${delivered.length}`,
  `delivered: [${delivered.map(d => `"${d.replace(/,/g, ';')}"`).join(', ')}]`,
  `proposals_created: ${weekCreated.length}`,
  `proposals_accepted: ${weekAccepted.length}`,
  `proposals_resolved: ${weekResolved.length}`,
  `open_loops_count: ${openLoops.length}`,
  `total_cost_usd: ${totalCost.toFixed(2)}`,
  `total_tokens: ${totalTokens}`,
  `avg_task_cost_usd: ${avgCost.toFixed(2)}`,
  `avg_task_tokens: ${avgTokens}`,
  `reflect_runs: ${reflectRuns}`,
  `reflect_surfaced: ${reflectSurfaced}`,
  `reflect_accepted: ${reflectAccepted}`,
  `reflect_cost_usd: ${reflectCost.toFixed(2)}`,
  `reflect_observations: ${reflectObsTotal}`,
  `skills_new: ${skillsNew}`,
  `skills_often_patched: ${skillsOftenPatched}`,
  `usage_untouched_count: ${usageUntouchedCount}`,
  `usage_auto_archived: [${autoArchived.map(s => `"${s.replace(/,/g, ';')}"`).join(', ')}]`,
  '---',
].join('\n');

const dateRange = weekDateRange(currentYear, currentWeek);

let body = `## Week of ${dateRange}\n\n`;

// Sessions
const weekSpend = `Week spend $${totalCost.toFixed(2)} (${formatTokens(totalTokens)}).`;
if (sessionsCount > 0) {
  body += `### Tasks\n`;
  body += `${sessionsCount} task${sessionsCount !== 1 ? 's' : ''} closed ($${avgCost.toFixed(2)} avg attributed). ${weekSpend}\n\n`;
} else {
  body += `### Tasks\nNo closed tasks this week. ${weekSpend}\n\n`;
}

body += '### By person\n';
for (const person of taskStandup(hermitDir).by_person) {
  body += `- ${person.name ?? person.identity}: ${person.promised.length} open, ${person.late.length} late, ${person.waiting.length} waiting\n`;
}
const reviewRoutinePrefixes = readSettledConfig(hermitDir).routines
  .filter(isWeeklyReport)
  .map((routine: any) => `routine:${routine.id}: requested `);
body += '\n### Duties\n' + dutySummary(hermitDir).map(line => {
  // Only a start stamped this week is this review; an older dangling `started` is a stuck fire.
  const started = line.match(/last_event=started@(\S+)$/);
  if (started && new Date(started[1]) >= weekStart && reviewRoutinePrefixes.some((prefix: string) => line.startsWith(prefix))) {
    line = line.slice(0, started.index) + 'last_event=in progress (this review)';
  }
  return '- ' + line;
}).join('\n') + '\n\n';

// Delivered (durable compiled/ outputs produced this week, per session ## Artifacts)
if (delivered.length > 0) {
  body += `### Delivered\n`;
  for (const d of delivered) {
    body += `- ${d}\n`;
  }
  body += '\n';
}

// Proposals
if (weekCreated.length > 0 || weekAccepted.length > 0 || weekResolved.length > 0) {
  body += `### Proposals\n`;
  if (weekCreated.length > 0) {
    body += `${weekCreated.length} created: ${weekCreated.map(p => shortPropId(p.fm.id)).join(', ')}.\n`;
  }
  if (weekAccepted.length > 0) {
    body += `${weekAccepted.length} accepted: ${weekAccepted.map(p => shortPropId(p.fm.id)).join(', ')}.\n`;
  }
  if (weekResolved.length > 0) {
    // Each one is listed with its title under Recently Resolved.
    body += `${weekResolved.length} resolved.\n`;
  }
  body += '\n';
}

// Recently resolved with impact
if (resolvedWithImpact.length > 0) {
  body += `### Recently Resolved\n`;
  for (const { p, preCount, postCount, showImpact } of resolvedWithImpact) {
    const title = p.fm.title || p.fm.id;
    if (showImpact && preCount > 0) {
      body += `- ${shortPropId(p.fm.id)}: ${title} — ${preCount} incomplete session${preCount !== 1 ? 's' : ''} pre-resolution, ${postCount} post.\n`;
    } else {
      body += `- ${shortPropId(p.fm.id)}: ${title} — observed trend.\n`;
    }
  }
  body += '\n';
}

// Open loops
if (openLoops.length > 0) {
  body += `### Open Loops\n`;
  for (const { p, sessionsSince } of openLoops) {
    body += `- ${shortPropId(p.fm.id)}: ${p.fm.title || 'untitled'} — proposed ${sessionsSince} sessions ago, no action taken.\n`;
  }
  body += '\n';
}

// Reflect vital-signs — makes healthy-quiet distinguishable from dead: a week
// of runs with zero surfaced/accepted while cost accumulates is the loop
// telling the operator to prune it.
{
  body += `### Reflect\n`;
  let line = `reflect: ${reflectRuns} run${reflectRuns !== 1 ? 's' : ''}, ${reflectSurfaced} surfaced, ${reflectAccepted} accepted, ~$${reflectCost.toFixed(2)}`;
  line += `; obs: ${reflectObsTotal} ledger${reflectObsWeek > 0 ? ` (+${reflectObsWeek} this week)` : ''}`;
  body += `${line}.\n\n`;
}

// --- Knowledge Health (via shared knowledge-lint.ts) ---
let knowledgeSection = '';
let knowledgeFindings = 0;
try {
  const { findings } = knowledgeLint(hermitDir);
  knowledgeFindings = findings.length;
  if (findings.length > 0) {
    knowledgeSection = `### Knowledge Health\n`;
    for (const f of findings) {
      knowledgeSection += `- ${f.file}${f.age !== undefined ? ` [${f.age}d]` : ''} — ${f.detail}\n`;
    }
    knowledgeSection += '\n';
  }
} catch {}

if (knowledgeSection) body += knowledgeSection;
if (usageSection) body += usageSection;
body += skillsSection;

const report = `${frontmatter}\n${body}`;

// --- Write review file ---
fs.mkdirSync(compiledDir, { recursive: true });

const reviewPath = path.join(compiledDir, `review-weekly-${weekKey}.md`);
fs.writeFileSync(reviewPath, report, 'utf8');

// The summary reaches one chat, so its titles and names pass the check that chat's brief uses.
const deliveredIds = new Set(deliveredReports.map(record => path.basename(record.source_path, '.md')));
const { scope, visible } = await briefVisibility(hermitDir, settled, destination, taskRecords.filter(record => deliveredIds.has(record.id)));
const client = {
  delivered_count: visible.length,
  delivered: visible.slice(0, 5).map(record => record.title),
  archived: tidied.filter(doc => audienceVisible(scope, doc.audience)).map(doc => doc.stem),
};
printJson({ path: reviewPath, client, knowledge_findings: knowledgeFindings, usage_docs: autoArchived.length + untouchedDocs.length, dream });
