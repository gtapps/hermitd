import { readTaskReports, type TaskReport } from './task-report';
import { readTasks, taskStandup, type PersonTasks } from './tasks';
import { readExecution } from './turn-state';
// Deterministic renderer for the Hermit Dashboard artifact — the render itself is
// script-authored, not model-authored, so a publish costs a render (pennies) instead
// of a generation (dollars). Reads only state already on disk (runtime.json,
// cost-index.json, alert-state.json, task records with their proposal sections, latest
// compiled/review-weekly-*.md, state/last-brief.json, compiled/*.md) and produces one
// self-contained HTML fragment. Note last-brief.json's `text` field is itself
// model-composed (written by the brief skill) — the render step is deterministic given
// that state, but the state is not exclusively machine-generated. The Artifact tool
// wraps the fragment in the page shell — this file must not include
// <!DOCTYPE>/<html>/<head>/<body> (see https://code.claude.com/docs/en/artifacts,
// Page constraints).

import fs from 'node:fs';
import path from 'node:path';
import { readFileWithFrontmatter, readFrontmatter, globDir } from './frontmatter';
import { audienceVisible, closedChats, operatorPage, recallScope } from './channel-auth';
import { cachedChat } from './channel-chats';
import { baseChat, conversationKey, parseKey } from './conversation-key';
import { homeChatKey } from './home-chat';
import { formatTokens } from './format';
import { sha256 } from './hash';
import { readMergedAlerts } from './alert-state';
import { todayYMD } from './time';
import { readSettledConfig, agentNameFromConfig } from './config-read';
import { costIndexPath, readCostIndex } from './cost-log';
import { accessPolicy } from './access';
import { pendingDecisions, tasksFor, type Readers } from './decisions';
import { sharedLivenessAgeSecs, LIVENESS_FRESH_SECS } from './liveness';
import { loadStrings, fmt, type ArtifactStrings } from './artifact-strings';
import { chipHtml, card, statTile, railRow, pageShell, META_SEP } from './artifact-theme';

type Json = any;

/** Placeholder standing in for the "last updated" stamp while the content hash is
 *  computed, so an unchanged page hashes identically across renders. Exported for
 *  hermit-local renderers, which must reproduce the same hash-then-swap order. */
export const UPDATED_TOKEN = '__DASHBOARD_UPDATED__';

export interface AlertRow {
  key: string;
  message: string;
  timestamp: string | null;
}

export interface ProposalRow {
  id: string;
  title: string;
  status: string;
  created: string | null;
  age_days: number | null;
}

export interface OpenProposalRow extends ProposalRow {
  body: string;
}

export interface OldestAccepted {
  id: string;
  title: string;
  age_days: number | null;
}

export interface WeeklyState {
  week: string;
  cost_usd: number | null;
  created_count: number | null;
  resolved_count: number | null;
  prior_cost_usd: number | null;
  has_prior: boolean;
  body_html: string;
}

export interface LastBriefState {
  kind: string;
  text: string;
  generated_at: string | null;
}

export interface CompiledDocRow {
  name: string;
  title: string;
  type: string | null;
  summary: string | null;
  /** YYYY-MM-DD of `updated`, else `created`. */
  date: string | null;
  tags: string[];
}

export interface DashboardState {
  by_person: PersonTasks[];
  agent_name: string;
  execution_state: string;
  /** On a client-facing install, only the tasks its home chat may see; `open_tasks` counts them all. */
  tasks: TaskReport[];
  open_tasks: number;
  alive_now: boolean;
  /** Null on a page kept to a summary, as each alert's `message` is empty there: custom pages read these too. */
  today_cost_usd: number | null;
  today_tokens: number | null;
  detail: 'full' | 'summary';
  alerts: AlertRow[];
  waiting: { id: string; title: string; authority: string; purpose: string; generation: number; options?: string[]; since: string | null; details_html: string }[];
  weekly: WeeklyState | null;
  last_brief: LastBriefState | null;
  compiled_index: { docs: CompiledDocRow[]; omitted: number };
  strings: ArtifactStrings;
}

// ---------- loading ----------

function readJsonSafe(p: string): Json | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// "Today" = the timezone-aware daily bucket in cost-index.json (sums every session
// that ran today), not .status.json's current-session running total.
function loadTodayCost(hermitDir: string, timezone: string): { cost_usd: number; tokens: number } {
  const index = readCostIndex(costIndexPath(hermitDir));
  const entry = index?.by_date?.[todayYMD(timezone)];
  return {
    cost_usd: typeof entry?.cost === 'number' ? entry.cost : 0,
    tokens: typeof entry?.tokens === 'number' ? entry.tokens : 0,
  };
}

/** The Context, Problem and Proposed Solution sections of a proposal record, as written,
 *  with headings demoted one level to sit under the card heading. Context stays because
 *  an external-content proposal carries its injection warning there. Only headings after
 *  `## Proposal`, outside code fences, count: that section holds the proposal-create
 *  layout, whose fixed headings are the structure; the text itself is never interpreted.
 *  "" when absent. */
export function proposalDetails(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex(line => /^## Proposal\s*$/.test(line));
  if (start < 0) return '';
  const out: string[] = [];
  let keep = false;
  let fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (/^```/.test(line.trim())) fenced = !fenced;
    else if (!fenced && /^## /.test(line)) keep = /^## (Context|Problem|Proposed Solution)\b/.test(line);
    if (keep) out.push(fenced ? line : line.replace(/^(#{2,3}) /, '#$1 '));
  }
  return out.join('\n').trim();
}

/** A page the lab keeps to a summary (`dashboard_detail`): spend figures, raw alert text and proposal detail stay out
 *  of view (docs/security.md § Tiered disclosure), leaving the counts. So does anything
 *  labelled for the operator or another chat. */
const detailFor = (config: Json): DashboardState['detail'] => accessPolicy(config).dashboard_detail;

/** What the home chat may see, as its brief would show it. A Discord public thread of the
 *  home chat counts once its metadata is cached; until then its records stay hidden. */
function homeChatVisible(hermitDir: string): (audience: string) => boolean {
  const config = readSettledConfig(hermitDir);
  const key = homeChatKey(config);
  if (key === null) return audience => audienceVisible({}, audience);
  const { source, chat } = parseKey(key);
  const scope = recallScope(config, source, chat, hermitDir);
  return audience => {
    if (scope.closed?.(audience)) return false;
    if (audienceVisible(scope, audience) || baseChat(audience) === conversationKey(source, chat)) return true;
    const child = parseKey(audience);
    if (source !== 'discord' || child.source !== source) return false;
    const thread = cachedChat(hermitDir, child.chat);
    return thread !== null && [10, 11].includes(thread.type) && thread.parent_id === chat;
  };
}

/** What the page may name: what the home chat sees on a client-facing one, else everything outside a private chat. */
function pageVisible(hermitDir: string, client: boolean): (audience: string) => boolean {
  const closed = closedChats(readSettledConfig(hermitDir), hermitDir);
  const home = client ? homeChatVisible(hermitDir) : () => true;
  return audience => !closed?.(audience) && home(audience);
}

/** Who reads the page: on a client-facing one the home chat, which may not be set. */
function pageReaders(hermitDir: string, client: boolean): Readers {
  const home = client ? homeChatKey(readSettledConfig(hermitDir)) : null;
  return !client ? 'agent' : home === null ? [] : [home];
}

/** On a client-facing install: no proposal text and no question from another chat. */
export function loadWaiting(hermitDir: string, client = false): DashboardState['waiting'] {
  const inventory = pendingDecisions(hermitDir);
  if (!inventory.ok) throw new Error('decision_inventory_unreadable');
  const visible = pageVisible(hermitDir, client);
  const asked = new Map(tasksFor(hermitDir, pageReaders(hermitDir, client), inventory.records.map(row => row.task)).filter(task => task.decision !== null).map(task => [task.id, task.title]));
  return inventory.records.filter(({ task, decision, host }) =>
    !host && asked.has(task.id) && ((task.conversation === null && decision.authority === 'admin') || visible(task.audience)),
  ).map(({ task, decision }) => {
    const details = !client && task.kind === 'proposal' ? proposalDetails(task.body) : '';
    return { id: task.id, title: asked.get(task.id)!, authority: decision.authority, purpose: decision.purpose, generation: decision.generation,
      options: decision.options, since: task.waiting_since, details_html: details ? mdToHtml(details) : '' };
  });
}

/** A client-facing page shows the week only when its review is labelled `shared`. */
function loadWeekly(hermitDir: string, client: boolean): WeeklyState | null {
  const compiledDir = path.join(hermitDir, 'compiled');
  const files = globDir(compiledDir, /^review-weekly-.*\.md$/); // YYYY-Wnn sorts chronologically by name
  if (files.length === 0) return null;

  const latest = readFileWithFrontmatter(files[files.length - 1]);
  if (!latest || !latest.fm || (client && latest.fm.audience !== 'shared')) return null;
  const previous = files.length > 1 ? readFileWithFrontmatter(files[files.length - 2]) : null;
  const prior = client && previous?.fm?.audience !== 'shared' ? null : previous;

  const num = (v: unknown): number | null => {
    const n = typeof v === 'string' ? parseFloat(v) : (typeof v === 'number' ? v : NaN);
    return Number.isFinite(n) ? n : null;
  };

  return {
    week: typeof latest.fm.week === 'string' ? latest.fm.week : 'unknown',
    cost_usd: client ? null : num(latest.fm.total_cost_usd),
    created_count: num(latest.fm.proposals_created),
    resolved_count: num(latest.fm.proposals_resolved),
    prior_cost_usd: prior?.fm && !client ? num(prior.fm.total_cost_usd) : null,
    has_prior: !!prior?.fm,
    body_html: mdToHtml(latest.body),
  };
}

function loadLastBrief(hermitDir: string): LastBriefState | null {
  const raw = readJsonSafe(path.join(hermitDir, 'state', 'last-brief.json'));
  if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) return null;
  return {
    kind: typeof raw.kind === 'string' && raw.kind ? raw.kind : 'brief',
    text: raw.text,
    generated_at: typeof raw.generated_at === 'string' ? raw.generated_at : null,
  };
}

const COMPILED_INDEX_CAP = 100;

function statMtimeMs(file: string): number {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

// Excludes review-weekly-*.md — those already have their own dedicated section
// (renderWeekly) so listing them again here would just be confusing duplication.
// Newest-first (by mtime) before the cap, so on a hermit with more compiled docs than
// the cap the discovery surface shows the most recently compiled ones rather than an
// arbitrary alphabetical slice that could hide a just-written doc. A page scoped to one
// chat (`audience: <key>:<chat_id>`) is left out, because the dashboard reader has no chat.
// A client reads only `shared` pages.
function loadCompiledIndex(hermitDir: string, client: boolean): { docs: CompiledDocRow[]; omitted: number } {
  const compiledDir = path.join(hermitDir, 'compiled');
  const text = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v.trim() : null;
  const visible: CompiledDocRow[] = globDir(compiledDir, /\.md$/)
    .filter(f => !/^review-weekly-.*\.md$/.test(path.basename(f)))
    .map(f => ({ f, mtime: statMtimeMs(f) })) // stat once per file, not O(n log n) times in the comparator
    .sort((a, b) => b.mtime - a.mtime)
    .flatMap(({ f }) => {
      const name = path.basename(f);
      const fm = readFrontmatter(f) ?? {};
      if (client ? fm.audience !== 'shared' : !operatorPage(fm.audience)) return [];
      const day = (v: unknown) => /^\d{4}-\d{2}-\d{2}/.exec(text(v) ?? '')?.[0] ?? null;
      return [{
        name, title: text(fm.title) ?? name, type: text(fm.type), summary: text(fm.summary),
        date: day(fm.updated) ?? day(fm.created),
        tags: Array.isArray(fm.tags) ? fm.tags.filter((tag: unknown): tag is string => typeof tag === 'string' && tag.trim() !== '') : [],
      }];
    });
  return { docs: visible.slice(0, COMPILED_INDEX_CAP), omitted: Math.max(0, visible.length - COMPILED_INDEX_CAP) };
}

// Alert entries have no single schema. Telemetry alerts carry `message`; the
// heartbeat checklist writer stores its human sentence under `text` (with a
// `channelText` variant for chat); budget alerts store structured fields and no
// prose at all. Read both prose fields before synthesizing or giving up —
// checking only `message` sent every checklist alert to the raw-dedup-key
// fallback below, so a page of proposal alerts rendered as
// "proposal-pending:PROP-012" while the proposal title sat unused on disk.
// Returns an already-escaped, safe-to-inject-raw string: file-derived parts (message,
// period, dedup key) are escaped here; the chrome templates are pre-escaped by
// loadStrings(). renderStatus injects the result without re-escaping, so a translated
// budget-alert string isn't double-escaped.
function alertMessage(key: string, v: Json, s: ArtifactStrings): string {
  if (typeof v?.message === 'string') return escapeHtml(v.message);
  if (typeof v?.text === 'string') return escapeHtml(v.text);
  if (v?.kind === 'budget') {
    const period = escapeHtml(typeof v.period === 'string' ? v.period : 'budget');
    const state = v.level === 'breach' ? s.budget_state_breached : s.budget_state_warning;
    const spend = typeof v.spend === 'number' ? `$${v.spend.toFixed(2)}` : null;
    const cap = typeof v.cap === 'number' ? `$${v.cap.toFixed(2)}` : null;
    const amounts = spend && cap ? fmt(s.budget_amounts, { spend, cap }) : '';
    return fmt(s.budget_text, { period, state, amounts });
  }
  return escapeHtml(key);
}

/** The hermit's own name, used to lead artifact page titles. */
export function loadAgentName(hermitDir: string): string {
  return agentNameFromConfig(readSettledConfig(hermitDir));
}

export function loadDashboardState(hermitDir: string): DashboardState {
  const config = readSettledConfig(hermitDir);
  const timezone = typeof config.timezone === 'string' && config.timezone ? config.timezone : 'UTC';
  const strings = loadStrings(hermitDir);
  const liveAge = sharedLivenessAgeSecs(hermitDir);
  const alive_now = liveAge !== null && liveAge < LIVENESS_FRESH_SECS;
  const today = loadTodayCost(hermitDir, timezone);
  // Union alerts across the per-writer files (skill/checklist + budget + telemetry).
  const alerts: AlertRow[] = [];
  for (const [key, v] of Object.entries<Json>(readMergedAlerts(hermitDir))) {
    if (v?.suppressed === true) continue; // dismissed/digested — not an active alert
    alerts.push({
      key,
      message: alertMessage(key, v, strings),
      timestamp: typeof v?.timestamp === 'string' ? v.timestamp : null,
    });
  }

  const client = detailFor(config) !== 'full';
  let by_person: PersonTasks[] = [];
  const all = readTasks(hermitDir);
  const records = tasksFor(hermitDir, pageReaders(hermitDir, client), all);
  try { by_person = taskStandup(hermitDir, 7, records).by_person; } catch { /* malformed task record: render the rest */ }
  let tasks = readTaskReports(hermitDir, records);
  const open_tasks = all.filter(task => task.status === 'open').length;
  const waiting = loadWaiting(hermitDir, client);
  if (client || closedChats(config, hermitDir)) {
    const visible = pageVisible(hermitDir, client);
    const ids = new Set([...waiting.map(row => row.id), ...records.filter(task => visible(task.audience)).map(task => task.id)]);
    const shown = (row: { id: string }) => ids.has(row.id);
    tasks = tasks.filter(task => ids.has(path.basename(task.source_path, '.md')));
    by_person = by_person.map(person => ({ ...person, promised: person.promised.filter(shown), late: person.late.filter(shown), waiting: person.waiting.filter(shown) }))
      .filter(person => person.promised.length || person.waiting.length);
  }
  if (client) {
    const uncosted = (rows: PersonTasks['promised']) => rows.map(row => ({ ...row, cost_usd: 0 }));
    tasks = tasks.map(task => ({ ...task, cost: 0 }));
    by_person = by_person.map(person => ({ ...person, promised: uncosted(person.promised), late: uncosted(person.late), waiting: uncosted(person.waiting) }));
  }

  return {
    by_person,
    agent_name: agentNameFromConfig(config),
    execution_state: readExecution(hermitDir).state,
    tasks,
    open_tasks,
    alive_now,
    today_cost_usd: client ? null : today.cost_usd,
    today_tokens: client ? null : today.tokens,
    detail: detailFor(config),
    alerts: client ? alerts.map(alert => ({ ...alert, key: '', message: '' })) : alerts,
    waiting,
    weekly: loadWeekly(hermitDir, client),
    // A brief written for a private home chat stays there, and one written for no chat is the lab's.
    last_brief: (client && homeChatKey(config) === null) || closedChats(config, hermitDir)?.(homeChatKey(config)) ? null : loadLastBrief(hermitDir),
    compiled_index: loadCompiledIndex(hermitDir, client),
    strings,
  };
}

// ---------- markdown-subset -> HTML ----------

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inline(escaped: string): string {
  const codeSpans: string[] = [];
  let s = escaped.replace(/`([^`]+)`/g, (_m, code) => {
    codeSpans.push(`<code>${code}</code>`);
    return `~~CODE~~${codeSpans.length - 1}~~CODE~~`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, text, url) => {
    if (/^(https?:|#|mailto:)/i.test(url)) {
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;
    }
    return text; // unknown/unsafe scheme: keep the label, drop the link
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
  s = s.replace(/~~CODE~~(\d+)~~CODE~~/g, (_m, i) => codeSpans[Number(i)]);
  return s;
}

/** Small markdown subset — headings, lists, fenced/inline code, bold/italic, links.
 *  Not CommonMark; sized for proposal bodies and weekly-review reports. */
export function mdToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let listBuffer: string[] = [];
  let paraBuffer: string[] = [];

  const flushList = () => {
    if (listBuffer.length) {
      out.push('<ul>' + listBuffer.map(item => `<li>${inline(item)}</li>`).join('') + '</ul>');
      listBuffer = [];
    }
  };
  const flushPara = () => {
    if (paraBuffer.length) {
      out.push(`<p>${inline(paraBuffer.join(' '))}</p>`);
      paraBuffer = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];

    if (/^```/.test(raw.trim())) {
      flushList(); flushPara();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(escapeHtml(lines[i]));
        i++;
      }
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
      i++; // skip closing fence
      continue;
    }

    const heading = raw.match(/^(#{1,4})\s+(.*)/);
    if (heading) {
      flushList(); flushPara();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(escapeHtml(heading[2]))}</h${level}>`);
      i++;
      continue;
    }

    const listItem = raw.match(/^[-*]\s+(.*)/);
    if (listItem) {
      flushPara();
      listBuffer.push(escapeHtml(listItem[1]));
      i++;
      continue;
    }

    if (raw.trim() === '') {
      flushList(); flushPara();
      i++;
      continue;
    }

    flushList();
    paraBuffer.push(escapeHtml(raw));
    i++;
  }
  flushList();
  flushPara();
  return out.join('\n');
}

// ---------- rendering ----------

export function chip(status: string): string {
  return chipHtml(status, escapeHtml(status));
}

/** "PROP-012-graphify-optional-recall-source-094353" -> "PROP-012". The slug
 *  restates the title it sits next to and the trailing HHMMSS is noise; the
 *  short form is also the handle the operator uses in chat ("accept PROP-012").
 *  Callers keep the full id in a `title=` attribute. */
export function shortPropId(id: string): string {
  const m = id.match(/^(PROP-\d+)/i);
  return m ? m[1] : id;
}

function delta(current: number | null, prior: number | null, s: ArtifactStrings): string {
  if (current == null || prior == null) return '';
  const diff = current - prior;
  const sign = diff >= 0 ? '+' : '';
  const relBase = Math.abs(prior) > 0.0001 ? prior : null;
  const relPct = relBase != null ? Math.round((diff / relBase) * 100) : null;
  return relPct != null
    ? fmt(s.weekly_delta_cost, { prior: `$${prior.toFixed(2)}`, sign, pct: relPct })
    : fmt(s.weekly_delta_cost_no_pct, { prior: `$${prior.toFixed(2)}` });
}

function renderAlerts(state: DashboardState): string {
  const s = state.strings;
  if (!state.alerts.length) return `<p class="muted">${s.status_no_alerts}</p>`;

  const rows = state.alerts.map(a => railRow({ tone: 'warn', title: a.message }));
  return `<div class="alerts">${rows.join('')}</div>`;
}

function executionDisplay(state: DashboardState): { label: string; tone: 'acc' | 'good' } {
  const raw = state.execution_state;
  if (raw === 'idle' && state.alive_now) return { label: state.strings.session_on_watch, tone: 'good' };
  if (raw === 'in_flight') return { label: state.strings.session_in_progress, tone: 'acc' };
  if (raw === 'idle') return { label: state.strings.session_idle, tone: 'acc' };
  return { label: state.strings.session_unknown, tone: 'acc' };
}

// Proposal detail is withheld earlier, in loadWaiting.
function technical(state: DashboardState): boolean {
  return state.detail === 'full';
}

function renderStatus(state: DashboardState): string {
  const s = state.strings;
  const execution = executionDisplay(state);
  const tiles = [
    statTile(s.status_execution, execution.label, execution.tone),
    statTile(s.status_open_tasks, String(state.open_tasks)),
    ...(state.today_cost_usd !== null && state.today_tokens !== null ? [
      statTile(s.status_today, `$${state.today_cost_usd.toFixed(2)}`),
      statTile(s.status_tokens, escapeHtml(formatTokens(state.today_tokens))),
    ] : []),
    statTile(s.status_alerts, String(state.alerts.length), state.alerts.length ? 'warn' : undefined),
  ].join('');
  return card(s.status_heading, `<div class="stat-row">${tiles}</div>${technical(state) ? renderAlerts(state) : ''}`);
}

// Shared two-line template for a proposal row: the title carries the scan, and
// the machine values (status chip, short id, plus caller-supplied meta — age
// here, created date on the proposals page) drop to a monospace second line.
// The full id rides along in `title=` so it stays copyable and searchable
// without being the loudest thing in the row.
export function proposalLabel(p: ProposalRow, meta: string[]): string {
  const parts = [
    chip(p.status),
    `<span title="${escapeHtml(p.id)}">${escapeHtml(shortPropId(p.id))}</span>`,
    ...meta,
  ];
  return `<p class="rail-title">${escapeHtml(p.title)}</p>` +
    `<p class="rail-meta">${parts.join(META_SEP)}</p>`;
}

// A proposal row expands to its Problem and Proposed Solution; questions, and every row
// on a page kept to a summary, stay a title with the answer options.
function renderWaiting(state: DashboardState): string {
  const s = state.strings;
  const sentence: Record<string, string> = { admin: s.waiting_row_admin, requester: s.waiting_row_requester, chat: s.waiting_row_chat, approver: s.waiting_row_approver };
  const rows = state.waiting.map(row => {
    const title = fmt(sentence[row.authority], { title: escapeHtml(row.title) });
    const meta = (row.options ?? []).map(escapeHtml);
    if (!row.details_html) return railRow({ tone: 'warn', title, meta });
    const metaHtml = meta.length ? `<p class="rail-meta">${meta.join(META_SEP)}</p>` : '';
    return `<details class="proposal"><summary><p class="rail-title">${title}</p>${metaHtml}</summary>` +
      `<div class="proposal-body">${row.details_html}</div></details>`;
  });
  return card(s.waiting_heading, rows.length ? rows.join('') : `<p class="muted">${s.waiting_none}</p>`);
}

// Omits the card entirely when there is no review yet — an empty section costs a
// heading and a line of prose to say nothing.
function renderWeekly(state: DashboardState): string {
  const s = state.strings;
  const w = state.weekly;
  if (!w) return '';

  const costLine = w.cost_usd != null
    ? fmt(s.weekly_cost, { amount: `$${w.cost_usd.toFixed(2)}`, delta: w.has_prior ? delta(w.cost_usd, w.prior_cost_usd, s) : '' })
    : null;
  const proposalsLine = (w.created_count != null || w.resolved_count != null)
    ? fmt(s.weekly_proposals, { created: w.created_count ?? 0, resolved: w.resolved_count ?? 0 })
    : null;

  const summary = [costLine, proposalsLine].filter(Boolean) as string[];

  return card(fmt(s.weekly_week, { week: escapeHtml(w.week) }), `
      <ul class="evolution">${summary.map(l => `<li>${l}</li>`).join('')}</ul>
      <details class="weekly-body">
        <summary>${s.weekly_full_review}</summary>
        <div>${w.body_html}</div>
      </details>`);
}

function renderBrief(state: DashboardState): string {
  const s = state.strings;
  const b = state.last_brief;
  if (!b) return card(s.brief_heading, `<p class="muted">${s.brief_none}</p>`);
  const when = b.generated_at ? ` <span class="muted">· ${escapeHtml(b.generated_at)}</span>` : '';
  return card(`${s.brief_heading} <span class="muted">(${escapeHtml(b.kind)})</span>${when}`, mdToHtml(b.text));
}

// Search and type filter over the server-rendered rows. The tools stay hidden until the
// script runs, so with scripts off the page is the plain list. Static text: the hash
// gate sees the same bytes every render.
const DOC_FILTER_SCRIPT = `<script>(function () {
  var card = document.currentScript.parentElement;
  var tools = card.querySelector('.doc-tools'), search = card.querySelector('.doc-search'), empty = card.querySelector('.doc-empty');
  var buttons = [].slice.call(card.querySelectorAll('.doc-type')), rows = [].slice.call(card.querySelectorAll('.doc-list li[data-text]'));
  var key = 'hermit-dashboard-docs', state = { q: '', type: '' };
  try { var saved = JSON.parse(localStorage.getItem(key) || '{}'); state.q = String(saved.q || ''); state.type = String(saved.type || ''); } catch (e) {}
  if (!buttons.some(function (b) { return b.dataset.type === state.type; })) state.type = '';
  function apply() {
    var words = state.q.toLowerCase().split(/\\s+/).filter(Boolean), shown = 0;
    rows.forEach(function (row) {
      var match = (!state.type || row.dataset.type === state.type) && words.every(function (w) { return row.dataset.text.indexOf(w) !== -1; });
      row.hidden = !match; if (match) shown++;
    });
    buttons.forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.type === state.type)); });
    empty.hidden = shown > 0;
    try { localStorage.setItem(key, JSON.stringify(state)); } catch (e) {}
  }
  search.value = state.q;
  search.addEventListener('input', function () { state.q = search.value; apply(); });
  buttons.forEach(function (b) { b.addEventListener('click', function () { state.type = b.dataset.type; apply(); }); });
  tools.hidden = false;
  apply();
})();</script>`;

function renderCompiledIndex(state: DashboardState): string {
  const s = state.strings;
  const { docs, omitted } = state.compiled_index;
  if (!docs.length) return card(s.compiled_heading, `<p class="muted">${s.compiled_none}</p>`);
  const items = docs.map(d => {
    const meta = [
      ...(d.type ? [chip(d.type)] : []),
      ...(d.date ? [escapeHtml(d.date)] : []),
      ...(d.tags.length ? [escapeHtml(d.tags.map(tag => `#${tag}`).join(' '))] : []),
    ];
    const haystack = [d.title, d.summary ?? '', d.type ?? '', d.name, ...d.tags].join(' ').toLowerCase();
    return `<li data-type="${escapeHtml(d.type ?? '')}" data-text="${escapeHtml(haystack)}"><p class="rail-title">${escapeHtml(d.title)}</p>` +
      (d.summary ? `<p class="doc-summary">${escapeHtml(d.summary)}</p>` : '') +
      (meta.length ? `<p class="rail-meta">${meta.join(META_SEP)}</p>` : '') + '</li>';
  }).join('');
  const counts = new Map<string, number>();
  for (const d of docs) if (d.type) counts.set(d.type, (counts.get(d.type) ?? 0) + 1);
  const types = [...counts.keys()].sort();
  const typeButtons = types.length > 1
    ? `<div class="doc-types"><button type="button" class="doc-type" data-type="">${s.compiled_all}</button>` +
      types.map(type => `<button type="button" class="doc-type" data-type="${escapeHtml(type)}">${escapeHtml(type)} (${counts.get(type)})</button>`).join('') + '</div>'
    : '';
  const omittedLine = omitted > 0 ? `<p class="muted">${fmt(s.common_more_not_shown, { n: omitted })}</p>` : '';
  return card(s.compiled_heading, `
      <p class="muted">${s.compiled_hint}</p>
      <div class="doc-tools" hidden><input type="search" class="doc-search" placeholder="${s.compiled_search}" aria-label="${s.compiled_search}">${typeButtons}</div>
      <ul class="proposal-history doc-list">${items}</ul>
      <p class="muted doc-empty" hidden>${s.compiled_no_match}</p>${omittedLine}
      ${DOC_FILTER_SCRIPT}`);
}

function renderByPerson(state: DashboardState): string {
  const s = state.strings;
  const groups = (state.by_person ?? []).map(person => {
    const sections = ([[s.by_person_promised, person.promised], [s.by_person_late, person.late], [s.by_person_waiting, person.waiting]] as const).map(([title, rows]) =>
      `<h3>${title}</h3><ul>${rows.map(row => `<li>${escapeHtml(row.handle)}: ${escapeHtml(row.title)} (${row.due ? escapeHtml(row.due) : s.by_person_no_due}) ${escapeHtml(row.listing.join(', '))}${technical(state) ? ` $${row.cost_usd.toFixed(4)}` : ''}</li>`).join('')}</ul>`).join('');
    return `<article><h2>${escapeHtml(person.identity)}${person.name ? ` (${escapeHtml(person.name)})` : ''}</h2>${sections}</article>`;
  });
  return `<section class="card"><h2>${s.by_person_heading}</h2>${groups.join('') || `<p>${s.by_person_none}</p>`}</section>`;
}

/** The page's cards, each as a standalone HTML fragment. Exported so a hermit-local
 *  dashboard renderer (see docs/artifacts.md § Custom renderer) can embed any of them
 *  verbatim instead of reimplementing them; `renderDashboard` composes the same map
 *  minus `by_person`, which only custom renderers place. `weekly` is empty when there
 *  is no review yet. */
export function renderCoreSections(state: DashboardState): Record<string, string> {
  return {
    status: renderStatus(state),
    by_person: renderByPerson(state),
    brief: renderBrief(state),
    waiting: renderWaiting(state),
    weekly: renderWeekly(state),
    compiled_index: renderCompiledIndex(state),
  };
}

/** Renders the full artifact fragment plus a content hash stable across
 *  identical underlying state (the "last updated" stamp is excluded from the hash
 *  via a placeholder token, so the publish gate can skip no-op republishes).
 *  One caveat: `state.alive_now` is derived from file mtimes at load time, so a
 *  render that straddles the liveness freshness window can flip the session tile
 *  (and therefore the hash) with no persisted state change. That costs at most one
 *  extra republish per flip, and only on a hermit whose liveness signal goes stale
 *  between refreshes. */
export function renderDashboard(state: DashboardState, opts?: { now?: string }): { html: string; hash: string } {
  const s = state.strings;
  const title = fmt(s.dashboard_title, { name: escapeHtml(state.agent_name) });
  const sections = renderCoreSections(state);
  const templated = pageShell({
    title,
    heading: title,
    updatedLabel: s.label_updated,
    updatedToken: UPDATED_TOKEN,
    body: [
      sections.status,
      sections.brief,
      sections.waiting,
      sections.weekly,
      sections.compiled_index,
    ].filter(Boolean).join('\n  '),
  });

  const hash = sha256(templated);
  const now = opts?.now ?? new Date().toISOString();
  const html = templated.replace(UPDATED_TOKEN, escapeHtml(now));
  return { html, hash };
}
