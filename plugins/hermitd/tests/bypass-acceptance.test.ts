// Bypass mode on a host, and launches that die at once: real starts and watchdog runs on a private
// tmux server, with a stub `claude`.
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test as bunTest } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { acceptBypass, bypassAccepted } from '../scripts/lib/bypass-acceptance';
import { isContainer } from '../scripts/lib/container';
import { startHttpStub, type Stub } from './helpers/http-stub';
import { shortStartWait } from './helpers/short-start-wait';
import { freshDirFactory, readJson } from './helpers/workdir';
import { upgraded } from './helpers/access';

// The starts share the fixture below, so the runner's --concurrent must not mix them.
const test = bunTest.serial;
setDefaultTimeout(90_000);
const { freshDir, cleanup } = freshDirFactory('bypass-acceptance-');
afterAll(cleanup);
const PLUGIN = path.resolve(import.meta.dir, '..');
const TMUX = Bun.which('tmux');
const KEY = 'skipDangerousModePermissionPrompt';

describe('the saved acceptance', () => {
  test('keeps the other settings and the file mode', () => {
    const dir = freshDir();
    const file = path.join(dir, 'claude-settings.json');
    expect(bypassAccepted(dir)).toBe(false);
    expect(acceptBypass(dir)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.writeFileSync(file, JSON.stringify({ env: { A: 'b' }, [KEY]: false }));
    fs.chmodSync(file, 0o640);
    expect(bypassAccepted(dir)).toBe(false);
    expect(acceptBypass(dir)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ env: { A: 'b' }, [KEY]: true });
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  test('a file that is not a JSON object accepts nothing and is left alone', () => {
    const dir = freshDir();
    for (const content of ['{broken', '[]', 'null', `"${KEY}"`]) {
      fs.writeFileSync(path.join(dir, 'claude-settings.json'), content);
      expect(bypassAccepted(dir)).toBe(false);
      expect(acceptBypass(dir)).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'claude-settings.json'), 'utf8')).toBe(content);
    }
  });
});

describe.skipIf(!TMUX || isContainer())('starts', () => {
  let root = '', sockets = '', session = '', env: Record<string, string> = {}, api: Stub;
  const settings = () => path.join(root, '.hermit/claude-settings.json');
  const launches = () => { try { return fs.readFileSync(path.join(root, 'launches'), 'utf8').trim().split('\n'); } catch { return []; } };
  const tmux = (...args: string[]) => spawnSync(TMUX!, ['-f', '/dev/null', ...args], { env, encoding: 'utf8', timeout: 10_000 });
  const running = () => tmux('has-session', '-t', `=${session}`).status === 0;
  const run = async (argv: string[], extra: Record<string, string> = {}) => {
    const child = Bun.spawn(argv, { cwd: root, env: { ...env, ...extra }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
    return { code: await child.exited, output };
  };
  const exec = (name: string, ...args: string[]) => ['bash', path.join(PLUGIN, 'scripts/hermitd-exec.sh'), name, ...args];
  const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(100); };
  const told = () => api.requests.map(request => request.body.text as string);
  /** A start at a real terminal: its own tmux pane, answered once the question shows. */
  const atTerminal = async (answer: string | null, extra: Record<string, string> = {}) => {
    const pane = 'operator';
    const vars = Object.entries(extra).map(([k, v]) => `${k}=${v} `).join('');
    fs.rmSync(path.join(root, 'exit'), { force: true });
    // Ending the only session also ends the tmux server, which refuses a new session until it is gone.
    await until(() => tmux('new-session', '-d', '-s', pane, '-x', '200', '-y', '60', '-c', root, 'sh').status === 0);
    tmux('send-keys', '-t', pane, '-l', `${vars}${exec('hermitd-start').map(a => `'${a}'`).join(' ')}; echo $? > exit.tmp; mv exit.tmp exit`);
    tmux('send-keys', '-t', pane, 'Enter');
    const screen = () => tmux('capture-pane', '-p', '-S', '-200', '-t', pane).stdout;
    if (answer !== null) {
      await until(() => /Accept bypass mode for this agent/.test(screen()));
      tmux('send-keys', '-t', pane, answer, 'Enter');
    }
    await until(() => fs.existsSync(path.join(root, 'exit')));
    const output = screen();
    tmux('kill-session', '-t', `=${pane}`);
    return { code: Number(fs.readFileSync(path.join(root, 'exit'), 'utf8')), output };
  };
  const crash = async () => {
    tmux('kill-session', '-t', `=${session}`);
    const before = launches().length;
    await run(exec('hermitd-watchdog', 'run'));
    for (let i = 0; i < 150 && launches().length === before; i++) await Bun.sleep(100);
    const lock = path.join(root, '.hermit/state/.lifecycle.lock');
    for (let i = 0; i < 150 && fs.existsSync(lock); i++) await Bun.sleep(100);
  };

  beforeEach(() => {
    root = freshDir();
    api = startHttpStub();
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
case "$1" in --version) echo '2.1.357 (Claude Code)'; exit 0;; plugin|auth|mcp) echo '[]'; exit 0;; esac
echo "$@" >> '${root}/launches'
[ -n "$HERMIT_MANAGED" ] && where=managed || where=foreground
if [ -f "${root}/die-$where" ]; then sh "${root}/die-$where"; echo 'made-up startup error'; : > "${root}/settled-$where"; exit 7; fi
: > "${root}/settled-$where"
exec sleep 120
`, { mode: 0o755 });
    shortStartWait(bin, 'settled-managed');
    // A socket path has a short limit, which the default temp folder on macOS can exceed.
    sockets = fs.mkdtempSync('/tmp/h2163-');
    session = `h2163-${process.pid}-${path.basename(sockets)}`;
    env = {
      HOME: root, CLAUDE_CONFIG_DIR: path.join(root, 'profile'), SHELL: '/bin/sh', TERM: 'xterm', TMUX_TMPDIR: sockets, HERMIT_PLUGIN_ROOT: PLUGIN,
      PATH: `${bin}:${path.dirname(process.execPath)}:${path.dirname(TMUX!)}:/usr/bin:/bin`, HERMIT_TELEGRAM_API_URL: api.url,
    };
    fs.mkdirSync(path.join(root, '.hermit/state'), { recursive: true });
    fs.cpSync(path.join(PLUGIN, 'state-templates/bin'), path.join(root, '.hermit/bin'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude.local/channels/telegram'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude.local/channels/telegram/.env'), 'TELEGRAM_BOT_TOKEN=made-up\n');
    fs.writeFileSync(path.join(root, '.hermit/config.json'), JSON.stringify(upgraded({
      timezone: 'UTC', permission_mode: 'bypassPermissions', auto_session: false, tmux_session_name: session, routines: [],
      channels: { telegram: { allowed_users: ['1'], default_chat_id: '1' } },
      browser: { enabled: false }, transcription: { enabled: false }, heartbeat: { enabled: false }, watchdog: { enabled: true, scheduler_enabled: false },
    })));
  });
  afterEach(() => { tmux('kill-server'); api.stop(); fs.rmSync(sockets, { recursive: true, force: true }); });

  const notices = () => told().filter(text => text.includes('auto mode'));

  test('accepted once at a terminal, the agent keeps bypass mode through a crash and a requested restart', async () => {
    fs.writeFileSync(settings(), JSON.stringify({ env: { MADE_UP: '1' } }));
    const first = await atTerminal('y');
    expect(first.code, first.output).toBe(0);
    expect(first.output).toContain("covers Claude Code's own bypass mode warning");
    expect(JSON.parse(fs.readFileSync(settings(), 'utf8'))).toEqual({ env: { MADE_UP: '1' }, [KEY]: true });
    expect(JSON.parse(fs.readFileSync(path.join(root, '.hermit/state/claude-settings.overlay.json'), 'utf8'))[KEY]).toBe(true);
    await crash();
    expect(running()).toBe(true);
    await run(exec('hermitd-watchdog', 'restart', 'requested'));
    for (let i = 0; i < 150 && launches().length < 3; i++) await Bun.sleep(100);
    expect(running()).toBe(true);
    expect(launches()).toHaveLength(3);
    for (const line of launches()) expect(line).toContain('--dangerously-skip-permissions');
    expect(notices()).toEqual([]);
  });

  test('never accepted, unattended starts use auto mode and the operator hears once', async () => {
    const start = await run(exec('hermitd-start'));
    expect(start.code, start.output).toBe(0);
    expect(start.output).toContain('starting in auto mode');
    expect(start.output).toContain('Permissions: auto');
    await crash();
    expect(running()).toBe(true);
    expect(launches()).toHaveLength(2);
    for (const line of launches()) {
      expect(line).toContain('--permission-mode auto');
      expect(line).not.toContain('--dangerously-skip-permissions');
    }
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain('hermitd restart');
    expect(fs.existsSync(settings())).toBe(false);
  });

  test('a start without tmux tells the operator too', async () => {
    const child = Bun.spawn([...exec('hermitd-start'), '--no-tmux'], { cwd: root, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    for (let i = 0; i < 300 && !launches().length; i++) await Bun.sleep(100);
    child.kill();
    await child.exited;
    expect(launches()[0]).toContain('--permission-mode auto');
    expect(notices()).toHaveLength(1);
  });

  test('a malformed settings file is not an acceptance', async () => {
    fs.writeFileSync(settings(), `{"${KEY}": true`);
    fs.rmSync(path.join(root, 'bin/bun')); // This start keeps the shipped 3 s wait.
    const began = performance.now();
    expect((await run(exec('hermitd-start'))).code).toBe(0);
    expect(performance.now() - began).toBeGreaterThanOrEqual(3000);
    expect(launches()[0]).toContain('--permission-mode auto');
  });

  test('declining at the terminal starts nothing and saves nothing', async () => {
    const start = await atTerminal('n');
    expect(start.code).toBe(1);
    expect(start.output).toContain('Aborted');
    expect(launches()).toEqual([]);
    expect(fs.existsSync(settings())).toBe(false);
  });

  test("the agent's own shell is not asked, even with a terminal", async () => {
    const start = await atTerminal(null, { HERMIT_RESIDENT: '1' });
    expect(start.code, start.output).toBe(0);
    expect(start.output).not.toContain('[y/N]');
    expect(launches()[0]).toContain('--permission-mode auto');
    expect(fs.existsSync(settings())).toBe(false);
  });

  describe('a launch that dies at once', () => {
    const file = (name: string) => path.join(root, name);
    const runtime = () => readJson(file('.hermit/state/runtime.json'));
    const events = () => { try { return fs.readFileSync(file('.hermit/state/watchdog-events.jsonl'), 'utf8'); } catch { return ''; } };
    /** From now on the stub runs `script` and exits at once: inside tmux, or in the foreground. */
    const breakClaude = (script = '', where: 'managed' | 'foreground' = 'managed') => fs.writeFileSync(file(`die-${where}`), script);
    const attempting = expect.stringContaining('Attempting to restart');
    const failed = expect.stringContaining('could not be started');

    beforeEach(async () => {
      const config = JSON.parse(fs.readFileSync(file('.hermit/config.json'), 'utf8'));
      fs.writeFileSync(file('.hermit/config.json'), JSON.stringify(upgraded({ ...config, permission_mode: 'auto' })));
      const start = await run(exec('hermitd-start'));
      expect(start.code, start.output).toBe(0);
    });

    const askedRestart = async () => {
      await run(exec('hermitd-watchdog', 'restart', 'requested'));
      await until(() => runtime().last_error === 'session_died_on_boot');
    };
    // A session can also begin, record its process id and then die just as fast.
    const recordsPid = () => `bun -e 'const fs = require("fs"), f = "${file('.hermit/state/runtime.json')}"; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), session_pid: 999999 }))'`;
    for (const [name, first, script] of [
      ['after a crash, once its session began', crash, recordsPid],
      ['on a restart somebody asked for', askedRestart, () => ''],
    ] as const) {
      test(`${name}: the watchdog keeps trying, the operator hears once, and the agent recovers`, async () => {
        breakClaude(script());
        await first();
        for (let i = 0; i < 2; i++) await crash();
        // One launch per attempt, and never one outside tmux.
        expect(launches()).toHaveLength(4);
        expect(runtime()).toEqual(expect.objectContaining({ runtime_mode: 'tmux', tmux_session: session, session_pid: null, last_error: 'session_died_on_boot' }));
        expect(told()).toEqual([attempting, failed]);
        const start = await run(exec('hermitd-start'));
        expect(start.code, start.output).toBe(1);
        expect(start.output).not.toContain('Falling back');
        fs.rmSync(file('die-managed'));
        await crash();
        expect(running()).toBe(true);
      });
    }

    test('with a person at the terminal: they see why, and the watchdog takes over again', async () => {
      breakClaude();
      breakClaude('', 'foreground');
      tmux('kill-session', '-t', `=${session}`);
      const start = await atTerminal(null);
      expect(start.code, start.output).toBe(7);
      expect(start.output).toContain('Falling back to interactive mode');
      expect(start.output).toContain('made-up startup error');
      expect(runtime()).toEqual(expect.objectContaining({ runtime_mode: 'tmux', tmux_session: session }));
      fs.rmSync(file('die-managed'));
      await crash();
      expect(running()).toBe(true);
    });

    describe('while the foreground session runs', () => {
      let person: ReturnType<typeof atTerminal>;
      // Runs the real session-start hook, so the record holds what a foreground session leaves in it.
      const waitsFor = (name: string) => `echo '{"session_id":"${name}","source":"startup"}' | AGENT_DIR='${file('.hermit')}' bun '${path.join(PLUGIN, 'scripts/startup-context.ts')}' > '${file(`hook-${name}`)}' 2>&1; touch '${file(`open-${name}`)}'; while [ ! -f '${file(`quit-${name}`)}' ]; do sleep 0.1; done`;
      const opened = async (name: string) => {
        await until(() => fs.existsSync(file(`open-${name}`)));
        expect(fs.existsSync(file(`open-${name}`))).toBe(true);
      };
      const quit = (name: string) => fs.writeFileSync(file(`quit-${name}`), '');
      const tickStartsNothing = async () => {
        const before = launches().length;
        await run(exec('hermitd-watchdog', 'run'));
        expect(events()).not.toContain('"restart"');
        expect(runtime().runtime_mode).toBe('interactive');
        expect(launches()).toHaveLength(before);
      };

      beforeEach(async () => {
        breakClaude();
        breakClaude(waitsFor('first'), 'foreground');
        tmux('kill-session', '-t', `=${session}`);
        person = atTerminal(null);
        await opened('first');
        expect(fs.existsSync(file('.hermit/state/session-start.json'))).toBe(true); // the hook saw the agent, not a guest
      });

      test('the watchdog starts no second agent, and takes over once it ends', async () => {
        await tickStartsNothing();
        quit('first');
        await person;
        fs.rmSync(file('die-managed'));
        await crash();
        expect(running()).toBe(true);
      });

      test('another foreground start keeps the agent when the first one ends', async () => {
        fs.rmSync(file('die-foreground'));
        breakClaude(waitsFor('second'), 'foreground');
        const second = run([...exec('hermitd-start'), '--no-tmux']);
        await opened('second');
        quit('first');
        await person;
        await tickStartsNothing();
        quit('second');
        await second;
      });

      test('a second fallback that ends first leaves the agent with the first one', async () => {
        fs.writeFileSync(file('die-foreground'), '');
        tmux('new-session', '-d', '-s', 'second', '-c', root, 'sh');
        tmux('send-keys', '-t', 'second', '-l', `${exec('hermitd-start').map(a => `'${a}'`).join(' ')}; touch ended`);
        tmux('send-keys', '-t', 'second', 'Enter');
        await until(() => fs.existsSync(file('ended')));
        expect(launches()).toHaveLength(5); // each of the three starts in tmux, and two in the foreground
        await tickStartsNothing();
        quit('first');
        await person;
      });

      test('a start the watchdog launched just before gives way', async () => {
        const before = launches().length;
        const late = await run([...exec('hermitd-start'), '--from-watchdog']);
        expect(late.code, late.output).toBe(1);
        expect(launches()).toHaveLength(before);
        expect(runtime().runtime_mode).toBe('interactive');
        quit('first');
        await person;
      });

      test('ending while another start fails still hands the agent back', async () => {
        const lock = file('.hermit/state/.lifecycle.lock');
        const holder = Bun.spawn(['sleep', '60']);
        fs.writeFileSync(lock, String(holder.pid));
        quit('first');
        await Bun.sleep(1000);
        expect(runtime().runtime_mode).toBe('interactive');
        holder.kill();
        await holder.exited;
        fs.rmSync(lock, { force: true });
        await person;
        expect(runtime().runtime_mode).toBe('tmux');
      });

      test('hermitd stop keeps the agent off after it ends', async () => {
        expect((await run(exec('hermitd-stop'))).code).toBe(0);
        quit('first');
        await person;
        await tickStartsNothing();
      });
    });
  });
});
