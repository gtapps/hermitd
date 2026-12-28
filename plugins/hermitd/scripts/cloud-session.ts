// Launch and resolve task-bound helpers on enrolled Remote Control environments.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { emitJson, exitError, readStdin } from './lib/cli';
import { pinStateDirOrExit } from './lib/cc-compat';
import { readConfigOrNull } from './lib/config-read';
import { acquireLockWithWait, releaseLock } from './lib/lockfile';
import { writeFileAtomic } from './lib/md-write';
import { HELPER_OWNER, readTasks, TASK_ID, type TaskFlags } from './lib/tasks';
import { projectPane } from './lib/project-env';
import { defaultConfigDir, resolveAuthMode } from './lib/setup-token';
import { capturePane } from './lib/tmux';
import { noticeStoredReport, submitHelperReport } from './lib/helper-reports';
import { postToSession } from './lib/peer-post';
import { renderHelperPrompt } from './lib/helper-prompt';
import { readRegistry, residentPeerName } from './lib/session-registry';
import { readRuntimeJson } from './lib/runtime';
import { type Binding, bindingFile, bridgeSessionId, ENV_ID, isUdsSender, parseReport, readCloudBindings, reportKey } from './lib/cloud-bindings';

const LOGIN_RE = /must be logged in|claude\.ai subscription|please run \/login/i;
const LAUNCH_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
// Bindings outlive their task, so a late report is still intercepted and refused as
// closed instead of reaching the resident's model. The cap only bounds the file.
const MAX_BINDINGS = 200;

type StartOptions = {
  environment: string;
  task: string;
  helper: string;
  model?: string;
  effort?: string;
  promptFile: string;
};

function runTmux(args: string[], env = process.env): boolean {
  return spawnSync('tmux', args, { stdio: 'ignore', timeout: 5000, env }).status === 0;
}

function saveCloudBindings(dir: string, entries: Binding[]): void {
  writeFileAtomic(bindingFile(dir), JSON.stringify(entries, null, 2) + '\n');
}

async function withBindingLock<T>(dir: string, operation: () => T | Promise<T>): Promise<T> {
  const lock = bindingFile(dir) + '.lock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (!acquireLockWithWait(lock, 5000)) throw new Error('bindings_busy');
  try {
    return await operation();
  } finally {
    releaseLock(lock);
  }
}

// Appends in place. Evicts the oldest closed-task bindings only; an open task keeps its interception.
function appendBinding(dir: string, entries: Binding[], binding: Binding): void {
  entries.push(binding);
  let excess = entries.length - MAX_BINDINGS;
  if (excess <= 0) return;
  const open = new Set(readTasks(dir).filter(record => record.status === 'open').map(record => record.id));
  const kept = entries.filter(entry => open.has(entry.task) || excess-- <= 0);
  entries.splice(0, entries.length, ...kept);
}

export async function start(dir: string, options: StartOptions, timeoutMs = LAUNCH_TIMEOUT_MS) {
  const config = readConfigOrNull(dir);
  if (config?.remote !== true) return { status: 'refused', reason: 'remote_off' };
  const environments = config.remote_environments ?? {};
  const id = Object.hasOwn(environments, options.environment) ? environments[options.environment] : undefined;
  if (typeof id !== 'string' || !ENV_ID.test(id)) {
    return { status: 'refused', reason: 'unknown_environment' };
  }

  const task = readTasks(dir).find(record => record.id === options.task && record.status === 'open');
  if (!task) return { error: 'task_not_open' };
  if (task.owner !== 'helper:' + options.helper) return { error: 'not_owner' };
  const resident = residentPeerName(dir);
  if (!resident) return { error: 'resident_not_named' };
  const prompts = path.resolve(import.meta.dirname, '../prompts');
  const template = fs.readFileSync(path.join(prompts, 'helper.md'), 'utf8');
  const guidance = `${renderHelperPrompt(template, 'cloud', { RESIDENT_NAME: resident }, fs.readFileSync(path.join(prompts, 'helper-report.md'), 'utf8'))}\n${fs.readFileSync(path.join(prompts, 'rules.md'), 'utf8')}`;
  const brief = fs.readFileSync(options.promptFile, 'utf8');
  const prompt = `${guidance}\nTask ${task.id} for helper:${options.helper}\n\n${task.title}\n\n${task.body}\n\n${brief}`;
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true });
  const pane = 'hermit-cloud-' + randomUUID();
  const settings = path.join(state, pane + '.json');
  const promptPath = path.join(state, pane + '.prompt');
  const envPath = path.join(os.tmpdir(), '.' + pane + '-env');
  // tmux refuses a command over about 16 KB, so the prompt travels in a file. The
  // trailing sleep keeps the pane readable after `claude --cloud` prints and exits.
  const args = (prefix: string) => ['new-session', '-d', '-s', pane, '-c', path.dirname(dir), '--',
    'sh', '-c', prefix + 'prompt=$(cat "$1") || exit 1; shift; claude "$@" "$prompt"; sleep 120', 'sh', promptPath,
    '--settings', settings, '-n', options.helper, ...(options.model ? ['--model', options.model] : []),
    ...(options.effort ? ['--effort', options.effort] : []), '--cloud'];

  let sessionId: string | undefined;
  try {
    fs.writeFileSync(settings, JSON.stringify({ remote: { defaultEnvironmentId: id } }), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(promptPath, prompt, { mode: 0o600, flag: 'wx' });
    const project = projectPane(path.dirname(dir), envPath, resolveAuthMode(config, defaultConfigDir()));
    if (!runTmux(args(project.prefix), project.env)) return { error: 'tmux_failed' };
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const paneText = capturePane(pane);
      if (paneText === null) break;
      if (LOGIN_RE.test(paneText)) return { error: 'not_logged_in' };
      const created = paneText.indexOf('Created cloud session');
      if (created !== -1) {
        // The created line names the session, and a helper name may look like an id.
        sessionId = paneText.slice(created).match(/\bsession_[A-Za-z0-9]+\b/g)?.find(match => !options.helper.startsWith(match));
        if (sessionId) break;
      }
      Bun.sleepSync(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
    }
    if (!sessionId) return { error: 'launch_timeout' };
  } finally {
    runTmux(['kill-session', '-t', pane]);
    fs.rmSync(settings, { force: true });
    fs.rmSync(promptPath, { force: true });
    fs.rmSync(envPath, { force: true });
  }

  const binding: Binding = {
    session_id: sessionId, task: options.task, helper: options.helper,
    environment: options.environment, started_at: new Date().toISOString(), ingested: [],
  };
  await withBindingLock(dir, () => {
    const entries = readCloudBindings(dir);
    appendBinding(dir, entries, binding);
    saveCloudBindings(dir, entries);
  });
  return { status: 'started', session_id: sessionId };
}

function lookup(dir: string, flag: string, value: string) {
  const open = new Set(readTasks(dir).filter(task => task.status === 'open').map(task => task.id));
  const entry = readCloudBindings(dir).findLast(row => !row.transport && open.has(row.task)
    && (flag === '--task' ? row.task === value : row.session_id === bridgeSessionId(value)));
  if (!entry) return { status: 'no_match' };
  const { task, helper, environment, session_id } = entry;
  return { task, helper, environment, session_id };
}

const REPORT_FAILURES = new Set([
  'not_owner', 'closed', 'empty', 'report_too_long', 'report_outside_state', 'consent_required',
  'not_found', 'invalid_author', 'invalid_kind', 'invalid_report_id', 'report_id_exhausted', 'bindings_busy',
  'invalid_file', 'not_bound', 'maintainer_delimiter_malformed', 'maintainer_needs_input_kind',
]);
const knownFailure = (reason: unknown) => typeof reason === 'string' && REPORT_FAILURES.has(reason) ? reason : 'operation_failed';
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export type Sender = { transport: 'cloud'; sessionId: string } | { transport: 'local'; socket: string };

/** Leading `FILE <absolute path>` lines name a local helper's attachments. */
export function splitFiles(body: string): { files: string[]; body: string } {
  const lines = body.split('\n');
  const files: string[] = [];
  while (lines.length && /^FILE \/\S/.test(lines[0])) files.push(lines.shift()!.slice('FILE '.length).replace(/\r$/, ''));
  return { files, body: lines.join('\n') };
}

// Any regular file on the host, as with `task report --file`: the helper runs as the
// same user, so a folder rule would protect nothing. The channel-state guards still apply.
function attachable(file: string): boolean {
  try {
    const stat = fs.statSync(fs.realpathSync(file));
    return stat.isFile() && stat.size <= MAX_ATTACHMENT_BYTES;
  } catch { return false; }
}

export async function ingest(dir: string, sender: Sender, text: string) {
  const key = reportKey(text);
  let task: string | undefined;
  type Outcome = { status: 'stored' | 'duplicate' } | { status: 'failed'; reason: string };
  const failed = (reason: string): Outcome => ({ status: 'failed', reason });
  let outcome: Outcome;
  let helper = '';
  let kind = '';
  let sessionId = sender.transport === 'cloud' ? sender.sessionId : '';
  let claimed = false;
  const rowOf = (row: Binding) => sender.transport === 'cloud'
    ? !row.transport && row.session_id === sessionId
    : row.transport === 'local' && row.session_id === sessionId && row.task === task;
  try {
    const peer = sender.transport === 'local' ? readRegistry().find(entry => entry.messagingSocketPath === sender.socket) : undefined;
    // Claim the report under the lock and store outside it: storing waits on the
    // channel send, and a second report or a lookup must not time out behind it.
    const claim = await withBindingLock(dir, () => {
      const entries = readCloudBindings(dir);
      const report = parseReport(text);
      if (sender.transport === 'local') {
        if (!report) return failed('invalid_header');
        task = report.task;
        // The binding is the task owner: the sender must be a live session registered under that helper name.
        if (!peer || typeof peer.sessionId !== 'string' || !HELPER_OWNER.test('helper:' + peer.name)) return failed('not_bound');
        sessionId = peer.sessionId;
        helper = peer.name;
        if (!entries.some(rowOf)) {
          appendBinding(dir, entries, {
            transport: 'local', session_id: sessionId, task, helper, started_at: new Date().toISOString(), ingested: [],
          });
        }
      }
      const entry = entries.findLast(rowOf);
      if (!entry) return failed('no_match');
      task = entry.task;
      helper = entry.helper;
      if (entry.ingested.includes(key)) return { status: 'duplicate' } as Outcome;

      if (!report) return failed('invalid_header');
      if (report.task !== task) return failed('wrong_task');
      entry.ingested = [...entry.ingested, key].slice(-20);
      saveCloudBindings(dir, entries);
      claimed = true;
      return report;
    });
    if ('status' in claim) outcome = claim;
    else {
      kind = claim.kind;
      let body = claim.body;
      const flags: TaskFlags = { as: 'helper:' + helper, kind: claim.kind };
      if (sender.transport === 'local') {
        const split = splitFiles(body);
        if (split.files.some(file => !attachable(file))) throw new Error('invalid_file');
        body = split.body;
        if (split.files.length) flags.file = split.files;
      }
      const result = await submitHelperReport(dir, claim.task, flags, body);
      if (result && typeof result === 'object' && 'recorded' in result && result.recorded === true) {
        outcome = { status: 'stored' };
      } else {
        const reason = result && typeof result === 'object' && 'reason' in result ? result.reason : undefined;
        outcome = failed(knownFailure(reason));
      }
    }
  } catch (error) {
    outcome = failed(knownFailure(error instanceof Error ? error.message : ''));
    // A busy writer prevents the locked lookup. The atomic binding file still
    // supplies the task name for the failure notice.
    if (!task && sender.transport === 'cloud') {
      try { task = readCloudBindings(dir).findLast(row => row.session_id === sessionId)?.task; } catch {}
    }
  }
  // A report that was not stored stays sendable: the same text resent after a fix is not a duplicate.
  if (claimed && outcome.status === 'failed') {
    try {
      await withBindingLock(dir, () => {
        const entries = readCloudBindings(dir);
        const entry = entries.findLast(rowOf);
        if (entry) { entry.ingested = entry.ingested.filter(seen => seen !== key); saveCloudBindings(dir, entries); }
      });
    } catch {}
  }
  if (task && TASK_ID.test(task) && outcome.status !== 'duplicate') {
    if (sender.transport === 'local') {
      // A local helper hears its own refusal and can resend once; the resident wakes only for a stored report.
      if (outcome.status === 'failed') await postToSession(sender.socket, `REPORT_REFUSED ${task} ${outcome.reason}`);
      else await noticeStoredReport(dir, task, { as: 'helper:' + helper, kind });
    } else {
      const socket = readRuntimeJson(path.join(dir, 'state'))?.inbox_socket;
      if (typeof socket === 'string' && socket) {
        await postToSession(socket, outcome.status === 'failed'
          ? `CLOUD_REPORT_FAILED ${task} ${outcome.reason}`
          : `CLOUD_REPORT_STORED ${task}`);
      }
    }
  }
  return outcome;
}

function flags(args: string[], allowed: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (!allowed.includes(flag) || Object.hasOwn(values, flag) || !value) exitError();
    values[flag] = value;
  }
  return values;
}

if (import.meta.main) {
  const [verb, dirArg, ...args] = process.argv.slice(2);
  if (!dirArg) exitError();
  const dir = pinStateDirOrExit(dirArg);
  try {
    switch (verb) {
      case 'start': {
        const options = flags(args, ['--environment', '--task', '--helper', '--model', '--effort', '--prompt-file']);
        const environment = options['--environment'];
        const task = options['--task'];
        const helper = options['--helper'];
        const promptFile = options['--prompt-file'];
        if (!environment || !TASK_ID.test(task) || !HELPER_OWNER.test('helper:' + helper) || !helper || !promptFile) exitError();
        emitJson(await start(dir, { environment, task, helper, promptFile, model: options['--model'], effort: options['--effort'] }));
      }
      case 'lookup': {
        const options = flags(args, ['--task', '--from']);
        if (args.length !== 2) exitError();
        emitJson(await lookup(dir, args[0], options[args[0]]));
      }
      case 'ingest': {
        const from = flags(args, ['--from'])['--from'] ?? '';
        const sessionId = bridgeSessionId(from);
        if (!sessionId && !isUdsSender(from)) exitError();
        const sender: Sender = sessionId ? { transport: 'cloud', sessionId } : { transport: 'local', socket: from.slice('uds:'.length) };
        emitJson(await ingest(dir, sender, await readStdin()));
      }
      default: exitError();
    }
  } catch (error) {
    exitError(error instanceof Error && error.message === 'bindings_busy' ? 'bindings_busy' : 'operation_failed');
  }
}
