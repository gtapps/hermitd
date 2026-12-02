import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectTree } from '../scripts/lib/proc';
import { SCRIPTS_DIR } from './helpers/run';

async function until<T>(read: () => T | undefined): Promise<T> {
  // Spawning bun monitors and their watch children takes seconds under a saturated parallel run.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  }
  throw new Error('readiness condition timed out');
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const TEST_ENV = {
  ...process.env, WATCH_MONITOR_TEST: '1', WATCH_MONITOR_POLL_MS: '10',
  WATCH_MONITOR_BACKOFF_MS: '20', WATCH_MONITOR_MAX_BACKOFF_MS: '80',
};

function readRuntime(dir: string): any {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state/watch-monitor.runtime.json'), 'utf8')); }
  catch { return undefined; }
}

async function fixture(run: (f: {
  project: string;
  dir: string;
  lines: string[];
  configure: (command: string, enabled?: boolean, extra?: Record<string, unknown>) => void;
  runtime: () => any;
  stop: () => Promise<void>;
}) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-watch-monitor-'));
  const dir = path.join(project, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const lines: string[] = [];
  const proc = Bun.spawn(['bun', path.join(SCRIPTS_DIR, 'watch-monitor.ts'), dir], {
    env: { ...TEST_ENV, ...env },
    stdout: 'pipe', stderr: 'pipe',
  });
  const output = (async () => {
    let pending = '';
    for await (const chunk of proc.stdout) {
      pending += new TextDecoder().decode(chunk);
      const complete = pending.split('\n');
      pending = complete.pop()!;
      lines.push(...complete);
    }
  })();
  const errors = new Response(proc.stderr).text();
  const stop = async () => {
    if (proc.exitCode === null) proc.kill('SIGTERM');
    expect(await proc.exited).toBe(0);
    await output;
  };
  const runtime = () => readRuntime(dir);
  try {
    await until(() => runtime());
    await run({ project, dir, lines, runtime, stop, configure(command, enabled = true, extra = {}) {
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ monitors: [{ id: 'sample', description: 'Sample watch', command, enabled, ...extra }] }));
      fs.renameSync(`${file}.tmp`, file);
    } });
  } finally {
    await stop();
    const stderr = await errors;
    fs.rmSync(project, { recursive: true });
    expect(stderr).toBe('');
  }
}

test('test-mode monitor stops itself and its watch when its runner is killed', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-watch-monitor-'));
  const dir = path.join(project, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ monitors: [
    { id: 'sample', description: 'Sample watch', command: 'exec tail -f /dev/null', enabled: true },
  ] }));
  const runner = Bun.spawn(['bun', '-e', `
    const monitor = Bun.spawn(['bun', ${JSON.stringify(path.join(SCRIPTS_DIR, 'watch-monitor.ts'))}, ${JSON.stringify(dir)}], {
      stdout: 'ignore', stderr: 'inherit',
    });
    console.log(monitor.pid);
    await monitor.exited;
  `], {
    env: TEST_ENV,
    stdout: 'pipe', stderr: 'pipe',
  });
  // The monitor inherits this pipe, so it resolves once the monitor exits too.
  const errors = new Response(runner.stderr).text();
  let monitorPid: number | undefined;
  let watchPid: number | undefined;
  const output = (async () => {
    let pending = '';
    for await (const chunk of runner.stdout) {
      pending += new TextDecoder().decode(chunk);
      if (pending.includes('\n')) monitorPid = Number(pending.trim());
    }
  })();
  const runtime = () => readRuntime(dir);
  try {
    const pid = await until(() => monitorPid);
    watchPid = await until(() => runtime()?.watches[0]?.pid || undefined);
    runner.kill('SIGKILL');
    await runner.exited;
    await until(() => !alive(pid) && !alive(watchPid!) ? true : undefined);
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
    await runner.exited;
    await output;
    watchPid ??= runtime()?.watches[0]?.pid;
    for (const pid of [monitorPid, watchPid]) {
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    }
    const stderr = await errors;
    fs.rmSync(project, { recursive: true });
    expect(stderr).toBe('');
  }
}, 45000);

test('watch stdout is tagged, substitutes roots, and runs from the project root', () => fixture(async f => {
  f.configure('printf "%s\\n" "$PWD ${CLAUDE_PROJECT_DIR} ${CLAUDE_PLUGIN_ROOT}"; exec tail -f /dev/null');
  const line = await until(() => f.lines.find(l => l.startsWith('WATCH_EVENT ')));
  // $PWD is the resolved cwd (macOS tmpdir is a /private symlink); substitution keeps the path as given.
  expect(line).toBe(`WATCH_EVENT [hermit-watch:sample] (Sample watch) ${fs.realpathSync(f.project)} ${f.project} ${path.dirname(SCRIPTS_DIR)}`);
  expect(f.lines).toHaveLength(1);
}));

test('exiting watches restart and errors are throttled with the last stderr line', () => fixture(async f => {
  f.configure('printf "first\\nlast\\n\\n" >&2; exit 7');
  const row = await until(() => {
    const w = f.runtime()?.watches[0];
    return w?.restarts >= 3 && w.last_exit_code === 7 ? w : undefined;
  });
  expect(row.restarts).toBeGreaterThanOrEqual(1);
  expect(row.last_stderr_line).toBe('last');
  // stdout reaches the test through an async pipe, so it can trail the runtime file.
  await until(() => f.lines.length ? true : undefined);
  expect(f.lines).toEqual(['WATCH_MONITOR_ERROR: sample exit code 7: last']);
}));

for (const action of ['disable', 'SIGTERM', 'SIGHUP'] as const) {
  test(`${action} stops the watch pipeline without leaving children`, () => fixture(async f => {
    const command = 'tail -f /dev/null | cat';
    f.configure(command);
    const pids = await until(() => {
      const pid = f.runtime()?.watches[0]?.pid;
      if (!pid) return undefined;
      const tree = collectTree([pid]);
      return tree.pids.length >= 3 ? tree.pids : undefined;
    });
    if (action === 'disable') {
      f.configure(command, false);
      await until(() => f.runtime()?.watches.length === 0 ? true : undefined);
    } else if (action === 'SIGTERM') {
      await f.stop();
    } else {
      // The fixture's process is the direct parent of the pipeline's root shell.
      const parent = Number(Bun.spawnSync(['ps', '-o', 'ppid=', '-p', String(pids[0])]).stdout.toString().trim());
      process.kill(parent, 'SIGHUP');
      await until(() => !alive(parent) ? true : undefined);
    }
    await until(() => pids.every(pid => !alive(pid)) ? true : undefined);
    expect(f.lines).toEqual([]);
  }));
}

test('disabling a looping watch does not let the shell relaunch its pipeline', () => fixture(async f => {
  // A fixture-unique file lets pgrep find a leaked pipeline without /proc (absent on macOS).
  const marker = path.join(f.project, 'loop-marker');
  fs.writeFileSync(marker, '');
  const command = `while true; do tail -f ${marker} | cat; done`;
  f.configure(command);
  const root = await until(() => {
    const pid = f.runtime()?.watches[0]?.pid;
    return pid && collectTree([pid]).pids.length >= 3 ? pid : undefined;
  });
  const tails = () => Bun.spawnSync(['pgrep', '-f', `tail -f ${marker}`]).stdout.toString().trim().split('\n').filter(Boolean).map(Number);
  expect(tails().length).toBeGreaterThan(0);
  f.configure(command, false);
  await until(() => f.runtime()?.watches.length === 0 ? true : undefined);
  const leaked = tails();
  expect(alive(root)).toBe(false);
  expect(leaked).toEqual([]);
}));

test('malformed config entries are skipped without stopping valid watches', () => fixture(async f => {
  fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ monitors: [
    { id: 'broken', description: 'Broken', enabled: true },
    { id: 'sample', description: 'Sample watch', command: 'echo ok; exec tail -f /dev/null', enabled: true },
  ] }));
  await until(() => f.lines.includes('WATCH_EVENT [hermit-watch:sample] (Sample watch) ok') ? true : undefined);
  expect(f.runtime().watches.map((w: any) => w.id)).toEqual(['sample']);
}));

test('changing a command replaces its child and removing it stops the replacement', () => fixture(async f => {
  f.configure('echo original; exec tail -f /dev/null');
  const oldPid = await until(() => f.lines.length && f.runtime()?.watches[0]?.pid || undefined);
  f.configure('echo replacement; exec tail -f /dev/null');
  await until(() => f.lines.some(l => l.endsWith('replacement')) ? true : undefined);
  expect(alive(oldPid)).toBe(false);
  const newPid = f.runtime().watches[0].pid;
  fs.writeFileSync(path.join(f.dir, 'config.json'), '{"monitors":[]}');
  await until(() => f.runtime()?.watches.length === 0 ? true : undefined);
  expect(alive(newPid)).toBe(false);
}));

for (const action of ['disable', 'replacement', 'shutdown'] as const) {
  test(`watch-poll leaves no helper or check after ${action}`, () => fixture(async f => {
    const bin = path.join(f.dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'hermitd-run'),
      `#!/bin/sh\nshift\nexec bun '${path.join(SCRIPTS_DIR, 'watch-poll.ts')}' "$@"\n`, { mode: 0o755 });
    const command = ".hermit/bin/hermitd-run watch-poll sample -- 'echo $$ > check-pid; exec tail -f /dev/null'";
    f.configure(command);
    const pids = await until(() => {
      const root = f.runtime()?.watches[0]?.pid;
      if (!root || !fs.existsSync(path.join(f.project, 'check-pid'))) return undefined;
      const tree = collectTree([root], Number.MAX_SAFE_INTEGER);
      const checkPid = Number(fs.readFileSync(path.join(f.project, 'check-pid'), 'utf8'));
      return tree.pids.length >= 2 && tree.pids.includes(checkPid) ? tree.pids : undefined;
    });
    if (action === 'disable') {
      f.configure(command, false);
      await until(() => f.runtime()?.watches.length === 0 ? true : undefined);
    } else if (action === 'replacement') {
      f.configure('exec tail -f /dev/null');
      await until(() => {
        const pid = f.runtime()?.watches[0]?.pid;
        return pid && pid !== pids[0] ? true : undefined;
      });
    } else await f.stop();
    await until(() => pids.every(pid => !alive(pid)) ? true : undefined);
  }));
}

const SUSPENDED = 'WATCH_MONITOR_ERROR: sample suspended: exit code 3';
const entryOf = (f: { dir: string }) => JSON.parse(fs.readFileSync(path.join(f.dir, 'config.json'), 'utf8')).monitors[0];
const restartsOf = (f: { runtime: () => any }) => f.runtime()?.watches[0]?.restarts as number | undefined;


test('a command failing for the whole error window is disabled in config, audited, until re-enabled', () => fixture(async f => {
  const command = 'test -f ok || exit 3; exec tail -f /dev/null';
  f.configure(command);
  await until(() => f.lines.includes(SUSPENDED) ? true : undefined);
  expect(f.lines[0]).toBe('WATCH_MONITOR_ERROR: sample exit code 3');
  const entry = entryOf(f);
  expect(entry.enabled).toBe(false);
  expect(Number.isNaN(Date.parse(entry.suspended_at))).toBe(false);
  await until(() => f.runtime()?.watches.length === 0 ? true : undefined);
  const audit = fs.readFileSync(path.join(f.dir, 'state/settings-audit.jsonl'), 'utf8');
  expect(audit).toContain('watch-monitor');
  await Bun.sleep(300);
  expect(f.lines.filter(l => l === SUSPENDED)).toHaveLength(1);
  expect(f.runtime().watches).toEqual([]);

  // Re-enabling is the operator's single write; the monitor starts it fresh and drops the marker.
  fs.writeFileSync(path.join(f.project, 'ok'), '');
  f.configure(command, true, { suspended_at: entry.suspended_at });
  await until(() => f.runtime()?.watches[0]?.pid ? true : undefined);
  await until(() => entryOf(f).suspended_at === undefined ? true : undefined);
  expect(entryOf(f).enabled).toBe(true);
}, { WATCH_MONITOR_ERROR_MS: '200' }));

test('a watch disabled with suspended_at stays off when the monitor starts', () => fixture(async f => {
  f.configure('exit 3', false, { suspended_at: new Date().toISOString() });
  await Bun.sleep(300);
  expect(f.runtime().watches).toEqual([]);
  expect(f.lines).toEqual([]);
  expect(entryOf(f).suspended_at).toBeDefined();
}));

test('a healthy run between failures keeps the watch from being suspended', () => fixture(async f => {
  f.configure('sleep 0.1; exit 3');
  await until(() => (restartsOf(f) ?? 0) >= 6 ? true : undefined);
  expect(f.runtime().watches[0].suspended).toBe(false);
  expect(f.lines.some(l => l.includes('suspended'))).toBe(false);
}, { WATCH_MONITOR_ERROR_MS: '150', WATCH_MONITOR_HEALTHY_MS: '50' }));

test('suspend_on_failure false keeps restarting a failing command', () => fixture(async f => {
  f.configure('exit 3', true, { suspend_on_failure: false });
  const start = Date.now();
  await until(() => Date.now() - start > 600 && (restartsOf(f) ?? 0) >= 6 ? true : undefined);
  expect(f.runtime().watches[0].suspended).toBe(false);
  expect(f.lines.some(l => l.includes('suspended'))).toBe(false);
}, { WATCH_MONITOR_ERROR_MS: '150' }));
