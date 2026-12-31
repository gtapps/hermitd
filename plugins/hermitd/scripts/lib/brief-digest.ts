import path from 'node:path';
import { isPerson } from './access';
import { briefVisibility } from './channel-auth';
import { baseChat, conversationKey, isKey } from './conversation-key';
import { ownedTarget } from './home-chat';
import { pendingDecision, HELPER_OWNER, readTasks, taskListing, workerOf } from './tasks';
import { runningSubagentIds } from './turn-state';
import { taskReport, selectTodayReports, type TaskReport } from './task-report';
import { readSettledConfig } from './config-read';
import { dutyRows } from './duty-summary';
import { answeredIn, pendingDecisions, tasksFor, titleAsks } from './decisions';
import { briefingChats, homeChatKey } from './home-chat';
import { clip as clipText } from './sanitize';

export type BriefMode = 'morning' | 'evening' | 'daily';

export interface BriefSelector { routine?: string; chat?: string; agent?: true }

export function briefDestination(config: any, selector: BriefSelector): string | null {
  const count = Number(selector.routine !== undefined) + Number(selector.chat !== undefined) + Number(selector.agent === true);
  if (count === 0) throw new Error('needs_selector');
  if (count !== 1) throw new Error('invalid_arguments');
  if (selector.chat !== undefined) {
    if (!isKey(selector.chat)) throw new Error('invalid_key');
    return selector.chat;
  }
  if (selector.routine !== undefined) {
    if (!Array.isArray(config.routines) || !config.routines.some((row: any) => row?.id === selector.routine)) throw new Error('unknown_routine');
    const target = ownedTarget(config.routines, selector.routine);
    return target ? conversationKey(target.id, target.chat_id) : briefingChats(config)[0] ?? null;
  }
  return null;
}

/** Agent-wide steps (queue aging, upgrade check, dashboard, proposals, duties) belong to the whole agent and its home chat. */
function agentSteps(config: any, scope: unknown, destination: string | null): boolean {
  const home = homeChatKey(config);
  return scope === null || (destination !== null && home !== null && baseChat(destination) === baseChat(home));
}

/** The view everyone who gets this brief may have: a routine with no chat of its own can reach several chats at once. */
export async function briefView<T extends { id: string; audience: string }>(dir: string, config: any, selector: BriefSelector, records: T[]) {
  const destination = briefDestination(config, selector);
  const others = selector.routine !== undefined && !ownedTarget(config.routines, selector.routine) ? briefingChats(config).slice(1) : [];
  const views: (Awaited<ReturnType<typeof briefVisibility<T>>> & { agent: boolean; agent_steps: boolean })[] = [];
  for (const chat of [destination, ...others]) {
    const view = await briefVisibility(dir, config, chat, records);
    views.push({ ...view, agent: view.scope === null || view.scope.all, agent_steps: agentSteps(config, view.scope, chat) });
  }
  return {
    destination, chats: destination === null ? [] : [destination, ...others], scopes: views.map(view => view.scope),
    visible: records.filter(record => views.every(view => view.visible.includes(record))),
    unresolved: [...new Set(views.flatMap(view => view.unresolved))],
    scope: views.every(view => view.agent) ? 'agent' : 'chat',
    agent_steps: views.every(view => view.agent_steps),
  };
}

export async function briefContext(dir: string, selector: BriefSelector) {
  const config = readSettledConfig(dir);
  const { scope, agent_steps, destination } = await briefView(dir, config, selector, []);
  return { scope, agent_steps, destination };
}

export async function briefDigest(dir: string, mode: BriefMode, reference = new Date(), selector: BriefSelector) {
  const all = readTasks(dir);
  const config = readSettledConfig(dir);
  const { chats } = await briefView(dir, config, selector, []);
  // A question nobody can answer here is not named, neither as one nor as the work it is the title of. Work a person asked for stays without it.
  const here = answeredIn(dir, chats);
  const tasks = tasksFor(dir, chats.length ? chats : 'agent', all).filter(row => {
    const decision = pendingDecision(row);
    return !decision || !titleAsks(row) || here(row, decision);
  });
  const reports = tasks.map(record => taskReport(dir, record));
  const selected = selectTodayReports(reports, config.timezone ?? 'UTC', reference);
  const recentDecision = (line: string) => {
    const match = line.match(/^(\S+)\s+(.+)$/s);
    const stamp = match ? Date.parse(match[1]) : NaN;
    return match && Number.isFinite(stamp) && stamp >= reference.getTime() - 86400000 && stamp <= reference.getTime() ? { stamp, text: match[2] } : null;
  };
  const reportById = new Map(reports.map(report => [path.basename(report.source_path, '.md'), report]));
  const todayIds = new Set([...selected.closed_today, ...selected.opened_today].map(row => path.basename(row.source_path, '.md')));
  // Morning needs only open work and the newest record, so twenty recent closed records bound its thread lookups.
  const recentClosed = new Set(mode === 'morning' ? tasks.filter(row => row.status !== 'open')
    .sort((a, b) => (b.closed_at ?? b.opened_at).localeCompare(a.closed_at ?? a.opened_at)).slice(0, 20).map(row => row.id) : []);
  const candidates = tasks.filter(row => row.status === 'open' || recentClosed.has(row.id) || todayIds.has(row.id)
    || reportById.get(row.id)?.decisions.some(line => recentDecision(line) !== null));
  const visibility = await briefView(dir, config, selector, candidates);
  const { scope, agent_steps, destination } = visibility;
  const visible = new Set(visibility.visible.map(row => row.id));
  const visibleReport = (row: TaskReport) => visible.has(path.basename(row.source_path, '.md'));
  const newest = (a: TaskReport, b: TaskReport) => (b.closed_at ?? b.opened_at).localeCompare(a.closed_at ?? a.opened_at);
  const omitted = { clipped: 0, lessons: 0, records: 0, decisions: 0, open: 0, decisions_pending: 0, duties: 0 };
  const openIds = new Set(tasks.filter(row => row.status === 'open').map(row => row.id));
  omitted.open += visibility.unresolved.filter(id => openIds.has(id)).length;
  const clip = (value: string, limit = 200): string => {
    if (value.length <= limit) return value;
    omitted.clipped++;
    return clipText(value, limit);
  };
  const nullable = (value: string | null) => value === null ? null : clip(value);
  // A report's first line is its verdict; a longer first line is no verdict, so the brief falls back to title and outcome.
  const verdictLine = (text: string) => {
    const line = text.split(/\r?\n/).find(line => line.trim())?.trim() ?? '';
    return line && line.length <= 200 ? line : null;
  };
  // Which field the brief's one-line summary for a record comes from.
  const summaryFrom = (row: { outcome: string; result: string; result_truncated: boolean; result_verdict: string | null; closed_reason: string }) =>
    row.outcome === 'cancelled' ? 'closed_reason'
      : row.result_truncated ? (row.result_verdict ? 'result_verdict' : 'title')
      : row.result ? 'result'
      : row.closed_reason.startsWith('check:exit-0:') ? 'check'
      : 'title';
  const recordRow = (report: TaskReport, latest = false) => {
    const result = clip(report.result ?? '', !latest && report.lessons.length ? 4000 : 400);
    const result_truncated = result !== (report.result ?? '');
    const lessons = latest ? [] : report.lessons.filter(lesson => {
      if (result_truncated || lesson.length > 400) { omitted.lessons++; return false; }
      return true;
    });
    const fields = { outcome: report.outcome, result, result_truncated, result_verdict: result_truncated ? verdictLine(result) : null, closed_reason: clip(report.closed_reason ?? '') };
    return { id: path.basename(report.source_path, '.md'), title: clip(report.title), ...fields, opened_at: report.opened_at,
      closed_at: report.closed_at, waiting_on: nullable(report.waiting_on), lessons, summary_from: summaryFrom(fields) };
  };
  const records = mode === 'morning' ? [] : [...selected.closed_today, ...selected.opened_today.filter(row => row.closed_at === null)].filter(visibleReport).sort(newest).map(row => recordRow(row));
  const latestReport = mode === 'morning' ? reports.filter(visibleReport).sort(newest)[0] : undefined;
  const latest = latestReport ? { ...recordRow(latestReport, true), status: latestReport.outcome === 'done' ? 'completed' : latestReport.outcome === 'cancelled' ? 'cancelled' : latestReport.waiting_on ? 'blocked' : 'partial' } : null;
  const pending = pendingDecisions(dir);
  if (!pending.ok) throw new Error('decision_inventory_unreadable');
  const asked = new Set(tasks.filter(row => row.decision !== null).map(row => row.id));
  const decisions_pending = pending.records.filter(({ task, decision, host }) => (chats.length > 0 || !host) && asked.has(task.id) && here(task, decision) && (decision.authority === 'admin' || visible.has(task.id)))
    // A chat that got the question but may not see the work it came from reads the question alone.
    .map(({ task, decision, work = task.conversation === null || visible.has(task.id) }: typeof pending.records[number] & { work?: boolean }) => ({ id: task.id, title: clip(!work && isPerson(task.requester) && task.stall_status || task.title), purpose: decision.purpose, authority: decision.authority, generation: decision.generation, options: decision.options?.map(option => clip(option)), resume: work && decision.resume ? clip(decision.resume) : null }));
  const pendingIds = new Set(decisions_pending.map(row => row.id));
  const running = new Set(runningSubagentIds(dir));
  const open = tasks.filter(row => row.status === 'open' && visible.has(row.id)).sort((a, b) => b.opened_at.localeCompare(a.opened_at)).map(row => {
    const listing = taskListing(row, tasks);
    const late = listing.includes('late');
    // A worker Claude Code no longer runs is not doing the work: its record reads as queued work.
    const delegated = HELPER_OWNER.test(row.owner) || running.has(workerOf(row) ?? '');
    const state = delegated && !row.result && !row.waiting_on ? 'delegated' : listing.includes('finishing') && !late ? 'finishing' : row.result ? 'unconfirmed' : row.waiting_on ? 'waiting' : 'runnable';
    return { id: row.id, title: clip(row.title), state, waiting_on: nullable(row.waiting_on), waiting_label: nullable(row.waiting_label), due: row.due, late, decision_pending: pendingIds.has(row.id) };
  });
  const decisions = reports.filter(visibleReport).flatMap(report => report.decisions.flatMap(line => {
    const recent = recentDecision(line);
    if (!recent) return [];
    if (recent.text.length > 400) { omitted.decisions++; return []; }
    return [{ task_title: clip(report.title), text: recent.text, stamp: recent.stamp }];
  })).sort((a, b) => b.stamp - a.stamp).map(({ task_title, text }) => ({ task_title, text }));
  const duties = (agent_steps ? dutyRows(dir) : []).map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'string' ? clip(value) : value])) as typeof row);
  const digest = { mode, today: selected.today, scope, agent_steps, destination, ...(mode === 'morning' ? { latest } : { records }), decisions_pending, open, decisions, duties, omitted };
  const bytes = () => Buffer.byteLength(JSON.stringify(digest) + '\n');
  while (bytes() > 25000) {
    const withLessons = records.findLast(row => row.lessons.length);
    if (withLessons) {
      withLessons.lessons.pop();
      omitted.lessons++;
      // The long excerpt exists only to judge lessons.
      if (!withLessons.lessons.length && withLessons.result.length > 400) {
        withLessons.result_verdict = verdictLine(withLessons.result);
        withLessons.result = clip(withLessons.result, 400);
        withLessons.result_truncated = true;
        withLessons.summary_from = summaryFrom(withLessons);
      }
    }
    else if (records.length) { records.pop(); omitted.records++; }
    else if (decisions.length) { decisions.pop(); omitted.decisions++; }
    else {
      const runnable = open.findIndex(row => row.state === 'runnable' || row.state === 'delegated');
      if (runnable !== -1) { open.splice(runnable, 1); omitted.open++; }
      else if (decisions_pending.length) {
        const dropped = decisions_pending.pop()!;
        omitted.decisions_pending++;
        // The row's decision left the digest, so the brief lists it as waiting instead.
        if (!decisions_pending.some(row => row.id === dropped.id)) for (const row of open) if (row.id === dropped.id) row.decision_pending = false;
      }
      else if (open.length) { open.shift(); omitted.open++; }
      else if (duties.length) { duties.pop(); omitted.duties++; }
    }
  }
  return digest;
}
