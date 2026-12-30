import { readLoginNeeded } from './agent-login';
import { waitingOnHost } from './decisions';
import { hostQuestionLines } from './host-questions';
import { EN_MESSAGES } from './messages';
import { costLogPath } from './cc-compat';
import { costIndexPath, readCostIndex } from './cost-log';
import { resolveTimezone } from './spend-status';
import { todayYMD } from './time';
import { composeFiles } from './compose-files';
import { DockerUnavailable } from './docker-folder';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { currentWork, decodeDecision, readTasks, type Task } from './tasks';
import { readExecution } from './turn-state';
import { findResident, residentInOtherPidNamespace } from './session-registry';
import { isPlainObject, readConfigOrNull } from './config-read';
import { isDockerProject } from './host-registry';
import { deploymentState } from './approval';
import { isContainer } from './container';
import { current, isTerminal, latestStopEvent, loadedUpgradeVersion, readReceipt, stalled, type Attempt, type ReceiptEvent } from './upgrade-attempt';
import { recordedAnswer } from './upgrade-ledger';

export type Transport = 'up' | 'down' | 'unknown';
export function inspect(command: string, args: string[], cwd: string) {
  return spawnSync(command, args, { cwd, env: { ...process.env }, encoding: 'utf8', timeout: 10000 });
}
export function dockerTransport(project: string, docker = isDockerProject(project), onError?: (message: string) => void, folder?: string): Transport {
  if (!docker) return 'down';
  let files: string[];
  try { files = composeFiles(project, folder); }
  catch (error) {
    if (!(error instanceof DockerUnavailable)) throw error;
    onError?.(error.message);
    return 'unknown';
  }
  if (files[0] === '-f' && !fs.existsSync(files[1])) return 'down';
  const args = ['compose', ...files];
  const result = inspect('docker', [...args, 'ps', '--status', 'running', '--format', '{{.Service}}'], project);
  if (result.error || result.status !== 0) {
    onError?.(result.error?.message || result.stderr.trim() || result.stdout.trim());
    return 'unknown';
  }
  return result.stdout.split(/\r?\n/).includes('hermit') ? 'up' : 'down';
}
export function tmuxTransport(project: string, session?: string): Transport {
  if (!session) return 'down';
  const result = inspect('tmux', ['has-session', '-t', `=${session}`], project);
  // No tmux binary means no host session (a Docker host's runtime.json still names the container's).
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'down';
  if (result.error || (result.status !== 0 && result.status !== 1)) return 'unknown';
  return result.status === 0 ? 'up' : 'down';
}
function interactiveTransport(runtime: ReturnType<typeof readRuntime>): Transport {
  if (findResident(runtime, runtime.config_dir)) return 'up';
  return residentInOtherPidNamespace(runtime, runtime.config_dir) ? 'unknown' : 'down';
}
export function readRuntime(project: string): { runtime_mode?: string; tmux_session?: string; session_pid?: number; config_dir?: string } {
  try { return JSON.parse(fs.readFileSync(path.join(project, '.hermit/state/runtime.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
}
export function statusCost(dir: string, timezone: string, now = new Date()) {
  const index = readCostIndex(costIndexPath(dir));
  if (!index || index.timezone !== timezone) return null;
  const { by_date, by_month } = index;
  if (!isPlainObject(by_date) || !isPlainObject(by_month)) return null;

  // Discovery must never rebuild the index or scan the log, even for an idle agent.
  try {
    const log = fs.statSync(costLogPath(dir));
    if (!log.isFile() || index.byte_offset !== log.size) return null;
  } catch {
    return null;
  }

  const today = todayYMD(timezone, now);
  const month = today.slice(0, 7);
  const monthly = month in by_month ? by_month[month]?.cost : 0;
  // Step through calendar dates at UTC midnight so DST cannot skip or repeat a day.
  const day = new Date(today);
  let weekly = 0;
  for (let i = 0; i < 7; i++) {
    const key = day.toISOString().slice(0, 10);
    const cost = key in by_date ? by_date[key]?.cost : 0;
    if (!Number.isFinite(cost) || cost < 0) return null;
    weekly += cost;
    day.setUTCDate(day.getUTCDate() - 1);
  }
  if (!Number.isFinite(weekly) || !Number.isFinite(monthly) || monthly < 0) return null;
  return { timezone, last_7_days_usd: weekly, month_to_date_usd: monthly };
}

/** An expired Claude login, how long it has waited and what signs the agent in from the host. Null while the login works. */
function loginState(dir: string, docker: boolean) {
  const needed = readLoginNeeded(dir);
  if (!needed) return null;
  return { state: 'expired', since: needed.since, waits_on: needed.waits_on, sign_in: docker
    ? [`hermitd docker ${(readConfigOrNull(dir) as any)?.auth_mode === 'token' ? 'setup-token' : 'login'}`]
    : ['.hermit/bin/hermitd-run setup-token-mint terminal', '.hermit/bin/hermitd-watchdog restart reauth'] };
}

/** The open questions about the failed steps that stopped this upgrade. An earlier attempt may have asked them. */
function blockingQuestions(attempt: Attempt, events: ReceiptEvent[], records: Task[]) {
  const stop = attempt.state === 'blocked' ? events.findLast(event => event.event === 'blocked') : undefined;
  const errors = Array.isArray(stop?.errors) ? stop.errors as { code: string; message: string }[] : [];
  const steps = errors.filter(error => error.code === 'steps_failed').flatMap(error => error.message.split(', '));
  return records.filter(task => task.status === 'open' && task.decision && task.dedupe_key?.startsWith('upgrade:') &&
    steps.some(step => task.dedupe_key!.endsWith(`:${step}:failure`))).map(task => ({
    task_id: task.id, question: task.title, answered: recordedAnswer(task, decodeDecision(task.decision!).generation) !== null,
  }));
}

export function projectStatus(project: string, docker = isDockerProject(project), json = false) {
  const dir = path.join(project, '.hermit');
  const config = readConfigOrNull(dir);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Unreadable or invalid config in ${dir}`);
  const runtime = docker ? {} : readRuntime(project);
  const execution = readExecution(dir, docker ? {} : { registryFallback: true });
  const records = readTasks(dir);
  const transport = docker ? dockerTransport(project, docker) : runtime.runtime_mode === 'interactive'
    ? interactiveTransport(runtime) : tmuxTransport(project, runtime.tmux_session);
  const applied = typeof config._hermit_versions?.hermitd === 'string' ? config._hermit_versions.hermitd : null;
  const attempt = current(dir);
  const events = attempt ? readReceipt(dir, attempt.attempt_id) : [];
  const openTasks = new Set(records.filter(record => record.status === 'open').map(record => record.id));
  return {
    ...(json && { cost: statusCost(dir, resolveTimezone(config)) }),
    project_dir: project, name: path.basename(project), agent_name: config.agent_name ?? path.basename(project),
    runtime: runtime.runtime_mode ?? (docker ? 'docker' : 'tmux'), transport,
    execution: execution.state,
    age: execution.at ? Math.max(0, Math.floor((Date.now() - Date.parse(execution.at)) / 1000)) : null,
    open: records.filter(r => r.status === 'open').length, waiting: records.filter(r => r.status === 'open' && r.waiting_on && r.requester !== 'agent').length,
    agent_waiting: records.filter(r => r.status === 'open' && r.waiting_on && r.requester === 'agent').length,
    working_on: currentWork(records)?.title ?? null,
    host_questions: waitingOnHost(dir),
    login: loginState(dir, docker),
    // As the host's last lifecycle check left the inputs; read with transport for liveness.
    docker_inputs: docker ? deploymentState(project) : null,
    // The core version hatch or the last evolve recorded, not proof that an upgrade finished.
    evolve_stamp: applied,
    upgrade: attempt ? {
      attempt_id: attempt.attempt_id,
      state: attempt.state,
      reason: latestStopEvent(attempt.state, events)?.reason ?? null,
      stage: attempt.stage,
      stalled: stalled(dir, attempt),
      terminal: isTerminal(attempt),
      requested_by: attempt.requested_by,
      installed: attempt.installed.hermitd ?? null,
      loaded: docker && !isContainer() ? null : loadedUpgradeVersion(dir),
      applied,
      open_decisions: events.filter(event => event.event === 'deferred' &&
        typeof event.task_id === 'string' && openTasks.has(event.task_id)).length,
      blocking_questions: blockingQuestions(attempt, events, records),
      runner_end: attempt.runner_end,
      last_event: events.at(-1)?.event ?? null,
      started_at: attempt.created_at,
      updated_at: attempt.updated_at,
    } : null,
  };
}
export function renderStatus(rows: Record<string, unknown>[], json = false): string {
  if (json) return JSON.stringify(rows.length === 1 ? rows[0] : rows);
  const columns = ['name', 'runtime', 'transport', 'execution', 'age', 'open', 'waiting', 'agent_waiting', 'working_on', 'state', 'registered'];
  const cells = [columns.map(c => c === 'working_on' ? 'WORKING ON' : c.toUpperCase()), ...rows.map(row => columns.map(c => String(row[c] ?? '-').replace(/[\r\n\t\x1b]/g, ' ')))];
  const widths = columns.map((_, i) => Math.max(...cells.map(row => Bun.stringWidth(row[i]))));
  const waiting = rows.flatMap(row => {
    const lines = hostQuestionLines((row.host_questions ?? []) as ReturnType<typeof waitingOnHost>, EN_MESSAGES, '/hermitd:task-decide');
    return lines.length ? ['', ...(rows.length > 1 ? [`${row.name}:`] : []), ...lines] : [];
  });
  const logins = rows.flatMap(row => {
    const login = row.login as ReturnType<typeof loginState>;
    return login ? ['', `${row.name}: its Claude login expired (since ${login.since})${login.waits_on === 'chat' ? ', and it asked in the chat set for this' : ''}. Sign it in from ${row.project_dir}: ${login.sign_in.join(', then ')}`] : [];
  });
  return [...cells.map(row => row.map((cell, i) => cell + ' '.repeat(widths[i] - Bun.stringWidth(cell))).join('  ').trimEnd()), ...logins, ...waiting].join('\n');
}
