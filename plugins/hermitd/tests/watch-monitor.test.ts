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
  WATCH_MONITOR_SETTLE_MS: '10', WATCH_MONITOR_GAP_MS: '20',
};

function readRuntime(dir: string): any {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'state/watch-monitor.runtime.json'), 'utf8')); }
  catch { return undefined; }
}

function configureAll(dir: string, monitors: object[]): void {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ monitors }));
  fs.renameSync(`${file}.tmp`, file);
}

async function fixture(run: (f: {
  project: string;
  dir: string;
  lines: string[];
  configure: (command: string, enabled?: boolean) => void;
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
    await run({ project, dir, lines, runtime, stop, configure(command, enabled = true) {
      configureAll(dir, [{ id: 'sample', description: 'Sample watch', command, enabled }]);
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
});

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

test('a healthy run starts a new failure episode with its own notice', () => fixture(async f => {
  f.configure('sleep 0.1; exit 3');
  await until(() => f.lines.length >= 2 ? true : undefined);
  expect(f.lines.slice(0, 2)).toEqual(['WATCH_MONITOR_ERROR: sample exit code 3', 'WATCH_MONITOR_ERROR: sample exit code 3']);
}, { WATCH_MONITOR_HEALTHY_MS: '50' }));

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

const eventsDir = (dir: string) => path.join(dir, 'state/watch-events');
const readEvents = (dir: string, name: string) => fs.readFileSync(path.join(eventsDir(dir), name), 'utf8').trim().split('\n');
const watch = (id: string, command: string, extra: object = {}) =>
  ({ id, description: `Watch ${id}`, command: `${command}; exec tail -f /dev/null`, enabled: true, ...extra });
const BURST = "for i in $(seq 100); do printf 'event %03d %0120d\\n' $i 0; done";

for (const order of [['a', 'b'], ['b', 'a']]) {
  test(`a burst past the limit in ${order.join(' then ')} names both watches and keeps every event`, () => fixture(async f => {
    configureAll(f.dir, order.map(id => watch(id, BURST)));
    const held = (id: string) => f.lines.find(l => l.startsWith(`WATCH_EVENT [hermit-watch:${id}] (Watch ${id}) `) && l.includes('event(s) since'));
    await until(() => held('a') && held('b') ? true : undefined);
    for (const id of order) {
      expect(held(id)).toContain(`100 event(s) since `);
      expect(held(id)!.endsWith(`Read them in .hermit/state/watch-events/${id}.log`)).toBe(true);
      const saved = readEvents(f.dir, `${id}.log`);
      expect(saved).toHaveLength(100);
      expect(saved.every((l, i) => /^\d{4}-\S+Z event /.test(l) && l.includes(`event ${String(i + 1).padStart(3, '0')} `))).toBe(true);
      expect(f.lines).toContain(`WATCH_EVENT [hermit-watch:${id}] (Watch ${id}) event 001 ${'0'.repeat(120)}`);
    }
    expect(f.lines).toHaveLength(4);
    expect(f.lines.join('\n').length).toBeLessThanOrEqual(2000);
    expect(fs.statSync(eventsDir(f.dir)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(eventsDir(f.dir), 'a.log')).mode & 0o777).toBe(0o600);
  }, { WATCH_MONITOR_SETTLE_MS: '1500' }));
}

test('events that fit are printed as they are, and a cut line points at its full text', () => fixture(async f => {
  const prefix = 'WATCH_EVENT [hermit-watch:sample] (Sample watch) ';
  const fits = 'x'.repeat(500 - prefix.length);
  f.configure(`echo ${fits}; exec tail -f /dev/null`);
  await until(() => f.lines.length ? true : undefined);
  expect(f.lines).toEqual([prefix + fits]);
  f.configure(`echo ${fits}y; exec tail -f /dev/null`);
  await until(() => f.lines.length >= 3 ? true : undefined);
  expect(f.lines[1]).toBe(`${prefix}${'x'.repeat(499 - prefix.length)}…`);
  expect(f.lines[2]).toContain('1 event(s) since ');
  expect(readEvents(f.dir, 'sample.log').at(-1)!.endsWith(`${fits}y`)).toBe(true);
}));

test('a long description does not push the event out of a cut line', () => fixture(async f => {
  configureAll(f.dir, [watch('long', 'echo disk full', { description: 'd'.repeat(600) })]);
  await until(() => f.lines.length >= 2 ? true : undefined);
  expect(f.lines[0]).toBe(`WATCH_EVENT [hermit-watch:long] (${'d'.repeat(79)}…) disk full`);
}));

test('a watch that keeps flooding waits longer while a quiet one is not held up', () => fixture(async f => {
  configureAll(f.dir, [watch('noisy', "while :; do printf 'n %0200d\\n' $(seq 40); sleep 0.02; done"), watch('quiet', 'sleep 1; echo hello')]);
  const quiet = 'WATCH_EVENT [hermit-watch:quiet] (Watch quiet) hello';
  await until(() => f.lines.includes(quiet) ? true : undefined);
  const notices = f.lines.filter(l => l.startsWith('WATCH_EVENT [hermit-watch:noisy]') && l.includes('event(s) since'));
  // Doubling from 100 ms fits at most five notices into the first few seconds.
  expect(notices.length).toBeGreaterThanOrEqual(1);
  expect(notices.length).toBeLessThanOrEqual(6);
}, { WATCH_MONITOR_GAP_MS: '100', WATCH_MONITOR_MAX_GAP_MS: '60000' }));

test('a watch moved to another chat does not bring the previous chat\'s events along', () => fixture(async f => {
  const file = path.join(eventsDir(f.dir), 'm.log');
  configureAll(f.dir, [watch('m', 'echo old secret', { chat: 'discord:1' })]);
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('old secret') ? true : undefined);
  configureAll(f.dir, [watch('m', 'echo new', { chat: 'discord:2' })]);
  await until(() => f.lines.length ? true : undefined);
  expect(f.lines).toEqual(['WATCH_EVENT [hermit-watch:m] (Watch m) new']);
  expect(readEvents(f.dir, 'm.log')).toHaveLength(1);
}, { WATCH_MONITOR_SETTLE_MS: '1500' }));

test('an event held when the chat changes is not printed before the monitor sees the edit', () => fixture(async f => {
  const file = path.join(eventsDir(f.dir), 'm.log');
  configureAll(f.dir, [watch('m', 'echo old secret', { chat: 'discord:1' })]);
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('old secret') ? true : undefined);
  configureAll(f.dir, [watch('m', 'echo new', { chat: 'discord:2' })]);
  await until(() => f.lines.length ? true : undefined);
  expect(f.lines).toEqual(['WATCH_EVENT [hermit-watch:m] (Watch m) new']);
}, { WATCH_MONITOR_SETTLE_MS: '400', WATCH_MONITOR_POLL_MS: '1500' }));

test('an event held when its watch is disabled or removed is not printed', () => fixture(async f => {
  const saved = (id: string) => fs.existsSync(path.join(eventsDir(f.dir), `${id}.log`));
  const [off, gone, kept] = ['off', 'gone', 'kept'].map(id => watch(id, 'echo held'));
  configureAll(f.dir, [off!, gone!, kept!]);
  await until(() => ['off', 'gone', 'kept'].every(saved) ? true : undefined);
  configureAll(f.dir, [{ ...off, enabled: false }, kept!]);
  await until(() => f.runtime()?.watches.length === 1 ? true : undefined);
  expect(f.lines).toEqual(['WATCH_EVENT [hermit-watch:kept] (Watch kept) held']);
}, { WATCH_MONITOR_SETTLE_MS: '400', WATCH_MONITOR_POLL_MS: '1500' }));

for (const [state, change, survives] of [
  ['with its record', () => {}, true],
  ['without a record of chats', (file: string) => fs.writeFileSync(file, '{"watches":[]}'), false],
  ['with an unreadable record', (file: string) => fs.writeFileSync(file, '{"chats":'), false],
  ['with no state file', (file: string) => fs.rmSync(file), false],
] as [string, (file: string) => void, boolean][]) {
  test(`a restart ${state} keeps event files only for a watch known to have the same chat`, () => fixture(async f => {
    const has = (id: string) => fs.existsSync(path.join(eventsDir(f.dir), `${id}.log`));
    const ids = ['moved', 'same', 'unbound'];
    const quiet = (id: string, chat?: string) => watch(id, 'true', { chat });
    configureAll(f.dir, [watch('moved', 'echo old', { chat: 'discord:1' }), watch('same', 'echo old', { chat: 'discord:1' }), watch('unbound', 'echo old')]);
    await until(() => ids.every(has) ? true : undefined);
    await f.stop();
    fs.writeFileSync(path.join(eventsDir(f.dir), 'moved.log.1'), 'older\n');
    change(path.join(f.dir, 'state/watch-monitor.runtime.json'));
    configureAll(f.dir, [quiet('moved', 'discord:2'), quiet('same', 'discord:1'), quiet('unbound')]);
    const next = Bun.spawn(['bun', path.join(SCRIPTS_DIR, 'watch-monitor.ts'), f.dir], { env: TEST_ENV, stdout: 'ignore', stderr: 'ignore' });
    try {
      await until(() => f.runtime()?.watches.filter((w: any) => w.pid && w.pid !== next.pid && alive(w.pid)).length === 3 ? true : undefined);
      expect([has('moved'), fs.existsSync(path.join(eventsDir(f.dir), 'moved.log.1'))]).toEqual([false, false]);
      expect([has('same'), has('unbound')]).toEqual([survives, survives]);
    } finally {
      next.kill('SIGTERM');
      await next.exited;
    }
  }));
}

test('a second rotation inside one group is announced', () => fixture(async f => {
  configureAll(f.dir, [watch('edge', 'true')]);
  await until(() => f.runtime()?.watches.length === 1 ? true : undefined);
  fs.mkdirSync(eventsDir(f.dir), { recursive: true });
  fs.writeFileSync(path.join(eventsDir(f.dir), 'edge.log'), `${'o'.repeat(1024 * 1024 - 100)}\n`);
  configureAll(f.dir, [watch('edge', "printf 'first %0600d\\n' 0; for i in 1 2 3 4 5; do head -c 262144 /dev/zero | tr '\\0' x; echo; done")]);
  await until(() => f.lines.length >= 2 ? true : undefined);
  expect(f.lines[1]).toContain('6 event(s) since ');
  expect(f.lines[1]).toContain('not all saved');
  expect(['edge.log', 'edge.log.1'].some(name => readEvents(f.dir, name).some(l => l.includes('Z first ')))).toBe(false);
}, { WATCH_MONITOR_SETTLE_MS: '1500' }));

test('a notice says when not every event is still in the files', () => fixture(async f => {
  configureAll(f.dir, [
    watch('many', "yes $(printf '%01000d' 0) | head -n 2500"),
    watch('huge', "head -c 300000 /dev/zero | tr '\\0' x; echo"),
    watch('large', "head -c 70000 /dev/zero | tr '\\0' x; echo END"),
  ]);
  const notice = (id: string) => f.lines.find(l => l.startsWith(`WATCH_EVENT [hermit-watch:${id}]`) && l.includes('event(s) since'));
  await until(() => ['many', 'huge', 'large'].every(notice) ? true : undefined);
  for (const id of ['many', 'huge']) expect(notice(id)).toContain('not all saved. Read what is left in .hermit/state/watch-events/');
  expect(notice('large')!.endsWith('Read them in .hermit/state/watch-events/large.log')).toBe(true);
  expect(readEvents(f.dir, 'large.log')[0].endsWith('xEND')).toBe(true);
}, { WATCH_MONITOR_SETTLE_MS: '2500' }));

test('a live entry without a description does not stop the monitor', () => fixture(async f => {
  configureAll(f.dir, [watch('bare', 'echo one', { description: undefined }), watch('other', 'echo two')]);
  await until(() => f.lines.length >= 2 ? true : undefined);
  expect([...f.lines].sort()).toEqual(['WATCH_EVENT [hermit-watch:bare] () one', 'WATCH_EVENT [hermit-watch:other] (Watch other) two']);
}));

test('a notice stays within one line for long and non-Latin ids', () => fixture(async f => {
  const ids = ['w'.repeat(200), '\u76e3'.repeat(100)];
  configureAll(f.dir, ids.map(id => watch(id, BURST, { description: 'd'.repeat(200) })));
  const notices = () => f.lines.filter(l => l.includes('event(s) since'));
  await until(() => notices().length === 2 ? true : undefined);
  for (const line of f.lines) expect(line.length).toBeLessThanOrEqual(500);
  for (const line of notices()) expect(fs.existsSync(path.join(f.project, line.split('Read them in ')[1]))).toBe(true);
}, { WATCH_MONITOR_SETTLE_MS: '1500' }));

test('watches that do not fit in one print follow in the next', () => fixture(async f => {
  const ids = Array.from({ length: 8 }, (_, i) => `w${i}`);
  configureAll(f.dir, ids.map(id => watch(id, `echo ${'z'.repeat(300)}`)));
  await until(() => ids.every(id => f.lines.some(l => l.startsWith(`WATCH_EVENT [hermit-watch:${id}] `))) ? true : undefined);
}, { WATCH_MONITOR_SETTLE_MS: '300' }));

test('the event file rotates once and goes when the watch leaves config, not when it is disabled', () => fixture(async f => {
  // An id is free text, so it must not name a file outside the folder.
  const noisy = watch('../x', "yes $(printf '%01000d' 0) | head -n 2500; echo done");
  configureAll(f.dir, [noisy, watch('keep', 'echo hi')]);
  const names = () => fs.existsSync(eventsDir(f.dir)) ? fs.readdirSync(eventsDir(f.dir)).sort() : [];
  // Both rotations briefly leave only the older file. Wait for the last write.
  await until(() => {
    if (!names().includes('keep.log')) return;
    try { return readEvents(f.dir, '..%2Fx.log').at(-1)?.endsWith(' done') || undefined; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  });
  expect(names()).toEqual(['..%2Fx.log', '..%2Fx.log.1', 'keep.log']);
  for (const name of names()) expect(fs.statSync(path.join(eventsDir(f.dir), name)).size).toBeLessThan(1024 * 1024 + 2000);
  configureAll(f.dir, [{ ...noisy, enabled: false }, watch('keep', 'echo hi')]);
  await until(() => f.runtime()?.watches.length === 1 ? true : undefined);
  expect(names()).toHaveLength(3);
  configureAll(f.dir, [watch('keep', 'echo hi')]);
  await until(() => names().length === 1 ? true : undefined);
  expect(names()).toEqual(['keep.log']);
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
