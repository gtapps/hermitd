import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readConfigOrNull } from './lib/config-read';
import { writeFileAtomic } from './lib/md-write';
import { collectTree } from './lib/proc';
import { createWatchEvents } from './lib/watch-events';

interface WatchConfig { id: string; description: string; command: string; enabled: boolean; chat?: unknown }
interface Watch {
  config: WatchConfig;
  child: ChildProcess | null;
  started: number;
  restarts: number;
  lastExit: number | null;
  stderr: string | null;
  delay: number;
  nextStart: number;
  lastError: number | null;
  stopping: boolean;
}

const hermitDir = path.resolve(process.argv[2] ?? '.hermit');
// Test-mode only: a killed test runner must not leave the monitor polling.
const owner = process.env.WATCH_MONITOR_TEST === '1' ? process.ppid : null;
const projectRoot = path.dirname(hermitDir);
const pluginRoot = path.resolve(import.meta.dir, '..');
// Timing overrides are deliberately restricted to subprocess tests.
function timing(name: string, fallback: number): number {
  if (process.env.WATCH_MONITOR_TEST !== '1') return fallback;
  const value = Number(process.env[`WATCH_MONITOR_${name}_MS`]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
const pollMs = timing('POLL', 1000);
const initialBackoff = timing('BACKOFF', 5000);
const maxBackoff = timing('MAX_BACKOFF', 300000);
const healthyMs = timing('HEALTHY', 600000);
const watches = new Map<string, Watch>();
/** Chat of each watch in config whose event files may exist, kept in the runtime file across restarts. */
let chats = new Map<string, unknown>();
const events = createWatchEvents(hermitDir, {
  settle: timing('SETTLE', 200), gap: timing('GAP', 5000), maxGap: timing('MAX_GAP', 300000),
}, () => {
  // The settings gate reads the owner from config, so an edit not reconciled yet counts here too.
  const config = readConfigOrNull(hermitDir);
  if (!config) return () => true;
  const now = chatsOf((Array.isArray(config.monitors) ? config.monitors : []).filter((w: any) => w?.enabled === true));
  return id => now.has(id) && now.get(id) === chats.get(id);
});
const runtimePath = path.join(hermitDir, 'state/watch-monitor.runtime.json');
let stopping = false;
let configMtime: number | null | undefined;

function chatsOf(entries: WatchConfig[]): Map<string, unknown> {
  return new Map(entries.filter(w => typeof w?.id === 'string').map(w => [w.id, w.chat ?? null]));
}

function saveRuntime(): void {
  writeFileAtomic(runtimePath, JSON.stringify({
    watches: [...watches.values()].map(w => ({
      id: w.config.id,
      pid: w.child?.pid ?? null,
      started_at: w.started ? new Date(w.started).toISOString() : null,
      restarts: w.restarts,
      last_exit_code: w.lastExit,
      last_stderr_line: w.stderr,
    })),
    chats: Object.fromEntries(chats),
    updated_at: new Date().toISOString(),
  }) + '\n');
}

function start(w: Watch): void {
  const command = w.config.command
    .replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRoot)
    .replaceAll('${CLAUDE_PROJECT_DIR}', projectRoot);
  w.started = Date.now();
  // Kept per run and committed on exit, so last_exit_code and last_stderr_line
  // always describe the same run.
  let stderrLine: string | null = null;
  const child = spawn('bash', ['-c', command], {
    cwd: projectRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  w.child = child;
  const stdout = createInterface({ input: child.stdout! });
  const stderr = createInterface({ input: child.stderr! });
  stdout.on('line', line => {
    if (w.stopping || stopping) return;
    events.add(w.config.id, w.config.description,
      description => `WATCH_EVENT [hermit-watch:${w.config.id}] (${description}) ${line}`, line);
  });
  stderr.on('line', line => { if (line.trim()) stderrLine = line; });
  child.on('error', error => { stderrLine = error.message; });
  child.on('close', (code, signal) => {
    w.child = null;
    w.lastExit = code;
    w.stderr = stderrLine;
    if (!w.stopping && !stopping) {
      const now = Date.now();
      if (now - w.started >= healthyMs) {
        w.delay = initialBackoff;
        w.lastError = null;
      }
      // One notice per failure episode; a healthy run starts a new one. Restarts
      // continue at the backoff, so a watch resumes by itself when its source returns.
      if (w.lastError === null) {
        const text = `WATCH_MONITOR_ERROR: ${w.config.id} exit code ${code ?? `null (${signal ?? 'spawn failed'})`}${w.stderr ? `: ${w.stderr}` : ''}`;
        events.add(w.config.id, w.config.description, () => text, text);
        w.lastError = now;
      }
      w.nextStart = now + w.delay;
      w.delay = Math.min(w.delay * 2, maxBackoff);
    }
    saveRuntime();
  });
  saveRuntime();
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(pid, sig); } catch {}
}

async function stop(w: Watch): Promise<void> {
  w.stopping = true;
  const child = w.child;
  if (!child?.pid) return;
  // Freeze the shell before capture so it cannot launch another pipeline during
  // teardown. Children stay in the monitor's process group; never use detached.
  signal(child.pid, 'SIGSTOP');
  const tree = collectTree([child.pid], Number.MAX_SAFE_INTEGER);
  const descendants = tree.pids.slice(1).reverse();
  for (const pid of descendants) signal(pid, 'SIGTERM');
  // Queue the root shell's SIGTERM while it is still frozen, so a loop cannot
  // relaunch its pipeline between SIGCONT and the shell's own termination.
  child.kill('SIGTERM');
  signal(child.pid, 'SIGCONT');
  // Escalation applies only to this watch's captured descendants, never to the
  // monitor group.
  await Bun.sleep(100);
  for (const pid of descendants) signal(pid, 'SIGKILL');
  // Wait for exit, not close: a process outside the captured tree can hold the
  // stdout pipe open indefinitely.
  await new Promise<void>(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function reconcile(): Promise<void> {
  let mtime: number | null;
  try { mtime = fs.statSync(path.join(hermitDir, 'config.json')).mtimeMs; } catch { mtime = null; }
  if (mtime === configMtime) return;
  const config = readConfigOrNull(hermitDir);
  // An editor's incomplete write must not tear down working watches.
  if (mtime !== null && config === null) return;
  configMtime = mtime;
  const entries: WatchConfig[] = Array.isArray(config?.monitors) ? config.monitors : [];
  // A live edit bypasses validate-config; a malformed entry must not crash the
  // monitor and orphan the other watches' children.
  const enabled = new Map(entries
    .filter(w => w?.enabled === true && typeof w.id === 'string' && typeof w.command === 'string')
    .map(w => [w.id, { ...w, description: typeof w.description === 'string' ? w.description : '' }]));
  // Another chat must not get the events the previous one was owed, so a moved watch starts over.
  // One with no remembered chat counts as moved: whose text its files hold is unknown.
  const nowChats = chatsOf(entries);
  const moved = new Set([...nowChats].filter(([id, chat]) => !chats.has(id) || chats.get(id) !== chat).map(([id]) => id));
  // Silence these first: stopping the others takes time in which they could still print.
  for (const [id, w] of watches) {
    if (enabled.has(id) && !moved.has(id)) continue;
    w.stopping = true;
    events.forget(id);
  }
  for (const [id, w] of watches) {
    const next = enabled.get(id);
    if (!next || moved.has(id) || next.command !== w.config.command) {
      await stop(w);
      watches.delete(id);
      saveRuntime();
    } else {
      w.config = next;
    }
  }
  if (config) {
    // Files go before the new chat is remembered, so a crash in between cannot hand them over.
    events.prune([...nowChats.keys()].filter(id => !moved.has(id)));
    chats = nowChats;
    saveRuntime();
  }
  for (const [id, config] of enabled) {
    if (stopping) return;
    if (watches.has(id)) continue;
    const w: Watch = {
      config, child: null, started: 0, restarts: 0, lastExit: null,
      stderr: null, delay: initialBackoff, nextStart: 0, lastError: null, stopping: false,
    };
    watches.set(id, w);
    start(w);
  }
}

fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
try { chats = new Map(Object.entries(JSON.parse(fs.readFileSync(runtimePath, 'utf8')).chats)); } catch {}
saveRuntime();
for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { stopping = true; });
while (!stopping) {
  if (owner !== null && process.ppid !== owner) { stopping = true; break; }
  await reconcile();
  for (const w of watches.values()) {
    if (!stopping && !w.child && Date.now() >= w.nextStart) {
      w.restarts++;
      start(w);
    }
  }
  if (!stopping) await Bun.sleep(pollMs);
}
events.close();
await Promise.all([...watches.values()].map(stop));
