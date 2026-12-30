// The project's `.env` files on a host start, and the tmux server agents share. Every value is made up.
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isContainer } from '../scripts/lib/container';
import { applyProjectEnv, blockedProjectName, dropBlockedProjectEnv, projectExports, projectPane, readProjectEnv, withoutProjectEnv } from '../scripts/lib/project-env';
import { shortStartWait } from './helpers/short-start-wait';
import { freshDirFactory } from './helpers/workdir';

setDefaultTimeout(60_000);
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const { freshDir, cleanup } = freshDirFactory('project-env-');
afterAll(cleanup);
const SCRIPTS = path.join(import.meta.dir, '..', 'scripts');
const TMUX = Bun.which('tmux');

function project(files: Record<string, string>): string {
  const root = freshDir();
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content);
  return root;
}

test('every environment name core scripts read is either blocked or listed here', () => {
  // Set per call for a send script or a watch, so a value in the file is always replaced.
  const perCall = ['HERMIT_CHAT_ID', 'HERMIT_THREAD_ID', 'HERMIT_REPLY_TO', 'HERMIT_FINAL', 'HERMIT_LATE', 'HERMIT_WATCH'];
  // Operator credentials and settings that belong in the file.
  const operator = ['HERMIT_BACKUP_TOKEN', 'HERMIT_TELEMETRY_TOKEN', 'AGENT_HOOK_PROFILE'];
  const names = new Set<string>();
  for (const file of fs.readdirSync(SCRIPTS, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    for (const [, name] of fs.readFileSync(path.join(SCRIPTS, file), 'utf8').matchAll(/\benv(?:\.|\[')((?:HERMIT|AGENT|EVAL_HERMIT)_[A-Z_]+)/g)) names.add(name);
  }
  expect(names.size).toBeGreaterThan(20);
  const open = [...names].filter(name => !blockedProjectName(name) && !name.startsWith('AGENT_BROWSER_'));
  expect(open.filter(name => !perCall.includes(name) && !operator.includes(name))).toEqual([]);
});

test("Claude Code's start and permission names are not taken, its sign-in, config folder and telemetry names are", () => {
  const taken = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_ENABLE_TELEMETRY', 'OTEL_EXPORTER_OTLP_HEADERS',
    'BETA_TRACING_ENDPOINT', 'CLAUDE_CODE_PROJECT_DIR_NAME', 'CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT', 'CLAUDE_CODE_SYNC_SKILLS_WAIT_TIMEOUT_MS'];
  const blocked = ['PROCESS_WRAPPER', 'SYNC_SKILLS', 'SYNC_PLUGINS', 'PLUGIN_CACHE_DIR', 'PLUGIN_SEED_DIR', 'EXPERIMENTAL_CODE_MODE', 'RESTRICTED', 'REMOTE',
    'EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS', 'DISABLE_POWERSHELL_CMD_RM_DENY', 'DISABLE_DANGEROUS_RM_TIMEOUT', 'DISABLE_SUBSTITUTION_RM_PROMPT',
    'DISABLE_INLINE_SHELL_RM_PROMPT', 'DISABLE_MOUNTED_DRIVE_RM_PROMPT', 'DISABLE_ULTRAREVIEW_TRUST_CHECK', 'DISABLE_UNCHECKED_ACTIONS_ERROR'].map(name => `CLAUDE_CODE_${name}`);
  expect([...taken, ...blocked].filter(blockedProjectName)).toEqual(blocked);
});

test('a POSIX shell takes every name that is not blocked, and runs none of the values', () => {
  const root = freshDir();
  const listed = spawnSync('bash', ['-c', 'compgen -v'], { encoding: 'utf8' }).stdout.split('\n');
  const names = [...new Set([...listed, 'ARGC', 'COLUMNS', 'EGID', 'ENV', 'EPOCHSECONDS', 'FUNCNAME', 'GID', 'GROUPS', 'IFS', 'LINENO', 'OPTIND', 'PS4', 'RANDOM', 'SECONDS', 'SRANDOM', 'UID', 'argv', 'path', 'status'])]
    .filter(name => name && name !== 'PATH' && !blockedProjectName(name));
  for (const [i, shell] of [['sh'], ['bash', '--posix']].entries()) {
    const ran = path.join(root, `ran-${i}`);
    for (const name of names) {
      // Twice: bash makes some names arithmetic once they have been set.
      const script = projectExports({ values: { [name]: `a[$(echo ${name} >> ${ran})]` }, defaults: {} });
      expect(spawnSync(shell[0], [...shell.slice(1), '-c', `${script}${script}echo alive`], { encoding: 'utf8' }).stdout, name).toBe('alive\n');
    }
    expect(fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '').toBe('');
  }
});

describe.skipIf(isContainer())('project files', () => {
  // Bun, and so this module, skips `.env.local` in test mode.
  const mode = process.env.NODE_ENV;
  beforeEach(() => { delete process.env.NODE_ENV; });
  afterEach(() => { if (mode !== undefined) process.env.NODE_ENV = mode; });

  test('sorts names by who may set them', () => {
    const root = project({
      '.env': [
        'API_KEY=one', 'API_KEY_2="with \'quotes\' and $HOME"', 'BLANK=', 'ANTHROPIC_BASE_URL=http://made-up', 'DEMO_STATE_DIR=/x',
        'PATH=/evil', 'HOME=/evil', 'TMUX_TMPDIR=/evil', 'NODE_OPTIONS=--made-up', 'LD_PRELOAD=/evil.so', 'BASH_ENV=/evil', 'SHELL=/evil',
        'BUN_OPTIONS=--made-up', 'UID=1', 'RANDOM=1', 'CLAUDE_CODE_PROCESS_WRAPPER=/evil', 'HERMIT_RESIDENT=1', 'HERMIT_ASK_GATE=off', 'HERMIT_BACKUP_TOKEN=made-up',
        'MY-KEY=1', 'cGFzdGVk/a2V5==', 'not a pair', 'container=docker',
      ].join('\n'),
      '.env.local': 'API_KEY=two\n',
    });
    const { values, defaults, session, ignored } = plain(readProjectEnv(root));
    expect(session).toEqual({ PATH: '/evil', HOME: '/evil', TMUX_TMPDIR: '/evil', SHELL: '/evil' });
    expect(values).toEqual({ API_KEY: 'two', API_KEY_2: "with 'quotes' and $HOME", NODE_OPTIONS: '--made-up', HERMIT_BACKUP_TOKEN: 'made-up' });
    expect(defaults).toEqual({ BLANK: '', ANTHROPIC_BASE_URL: 'http://made-up', DEMO_STATE_DIR: '/x' });
    expect(Object.keys(ignored).sort()).toEqual(['BASH_ENV', 'BUN_OPTIONS', 'CLAUDE_CODE_PROCESS_WRAPPER', 'HERMIT_ASK_GATE', 'HERMIT_RESIDENT', 'LD_PRELOAD', 'MY-KEY', 'RANDOM', 'UID', 'container']);
  });

  test('a missing or unreadable file reads as empty', () => {
    const root = freshDir();
    expect(plain(readProjectEnv(root))).toEqual({ files: {}, values: {}, defaults: {}, session: {}, ignored: {} });
    fs.mkdirSync(path.join(root, '.env'));
    expect(readProjectEnv(root).files).toEqual({});
  });

  test('a line named like an object member is an ordinary name', () => {
    const { values } = readProjectEnv(project({ '.env': 'constructor=one\n__proto__=two\ntoString=three\n' }));
    expect(Object.entries(values).sort()).toEqual([['__proto__', 'two'], ['constructor', 'one'], ['toString', 'three']]);
  });

  test("the mode comes from the files, then from the launcher, and another mode's values never reach a tmux client", () => {
    process.env.NODE_ENV = 'test';
    const parsed = readProjectEnv(project({ '.env': 'NODE_ENV=production\n', '.env.development': 'DEV=1\n', '.env.production': 'PROD=1\n' }));
    expect(plain(parsed.values)).toEqual({ NODE_ENV: 'production', PROD: '1' });
    expect(withoutProjectEnv({ DEV: '1', PROD: '1', KEEP: '1' }, parsed)).toEqual({ KEEP: '1' });
    // The agent does not get DEV from the files, so the shell's own is kept.
    expect(withoutProjectEnv({ DEV: 'shell' }, parsed)).toEqual({ DEV: 'shell' });
    process.env.NODE_ENV = 'production';
    expect(plain(readProjectEnv(project({ '.env': 'A=1\n', '.env.production': 'PROD=1\n' })).values)).toEqual({ A: '1', PROD: '1' });
  });

  test("the operator's shell keeps a setting the file also names, and loses an ordinary value", () => {
    const root = project({
      '.env': 'API_KEY=file\nANTHROPIC_BASE_URL=file$x\nCLAUDE_CODE_MADE_UP=file\nBLANK=\nANTHROPIC_API_KEY=base\n',
      '.env.local': 'ANTHROPIC_API_KEY=local\n',
    });
    // The API key equals a value a later file replaces: it is still the shell's.
    const env: NodeJS.ProcessEnv = { API_KEY: 'shell', ANTHROPIC_BASE_URL: 'shell', BLANK: 'shell', ANTHROPIC_API_KEY: 'base' };
    const parsed = readProjectEnv(root);
    expect(withoutProjectEnv({ ...env, KEEP: '1' }, parsed)).toEqual({ KEEP: '1' });
    expect(plain(applyProjectEnv(env, parsed))).toEqual({ CLAUDE_CODE_MADE_UP: 'file' });
    expect(env).toEqual({ API_KEY: 'file', ANTHROPIC_BASE_URL: 'shell', CLAUDE_CODE_MADE_UP: 'file', BLANK: 'shell', ANTHROPIC_API_KEY: 'base' });
  });

  test('a blocked name a parent loaded from the file is dropped, one the shell set is kept', () => {
    const root = project({ '.env': 'BUN_OPTIONS=--file\nLD_LIBRARY_PATH=/file:$LD_LIBRARY_PATH\nMY-KEY=1\nPATH=/file\n' });
    const env: NodeJS.ProcessEnv = { BUN_OPTIONS: '--file', LD_LIBRARY_PATH: '/shell', 'MY-KEY': '1', PATH: '/file' };
    dropBlockedProjectEnv(env, readProjectEnv(root));
    expect(env).toEqual({ LD_LIBRARY_PATH: '/shell', PATH: '/file' });
  });

  test("a blocked name in another mode's file does not remove the shell's own", () => {
    const root = project({ '.env.test': 'HERMIT_BACKUP_SCRIPT=/made-up\n' });
    const code = `await import(${JSON.stringify(path.join(SCRIPTS, 'lib/project-env-load.ts'))}); console.log(process.env.HERMIT_BACKUP_SCRIPT);`;
    const run = spawnSync(process.execPath, ['--no-env-file', '-e', code], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HERMIT_BACKUP_SCRIPT: '/made-up' } });
    expect(run.stdout).toBe('/made-up\n');
  });

  test('exported values reach the shell as written, and a setting yields to the one already there', () => {
    const values = { A_1803: `a'b "c" $(touch ran) \`x\`\nline two` };
    const script = projectExports({ values, defaults: { D_1803: 'file', E_1803: 'file' } });
    const cwd = freshDir();
    const run = spawnSync('sh', ['-c', `${script}printf '%s|%s|%s' "$A_1803" "$D_1803" "$E_1803"`], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, D_1803: 'server' } });
    expect(run.stdout).toBe(`${values.A_1803}|server|file`);
    expect(fs.existsSync(path.join(cwd, 'ran'))).toBe(false);
  });

  test('a side session gets the values through a private file its pane removes', () => {
    const root = project({ '.env': 'API_KEY_1803=made-up\n' });
    const file = path.join(root, 'pane-env');
    const pane = projectPane(root, file, 'token');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(pane.prefix).not.toContain('made-up');
    expect(spawnSync('sh', ['-c', `${pane.prefix}printf %s "$API_KEY_1803"`], { encoding: 'utf8' }).stdout).toBe('made-up');
    expect(fs.existsSync(file)).toBe(false);
    expect(projectPane(freshDir(), file, 'token').prefix).toBe('');
  });

  test('a side session of a sign-in agent gets no leftover setup token, and gets the settings the agent runs with', () => {
    const root = project({ '.env': 'CLAUDE_CODE_OAUTH_TOKEN=made-up-old\nANTHROPIC_BASE_URL_1803=file\n' });
    const file = path.join(root, 'pane-env');
    const shown = (mode: 'login' | 'token') => {
      const { prefix } = projectPane(root, file, mode);
      return spawnSync('sh', ['-c', `${prefix}printf '%s|%s' "$CLAUDE_CODE_OAUTH_TOKEN" "$ANTHROPIC_BASE_URL_1803"`], { encoding: 'utf8', env: { PATH: process.env.PATH, CLAUDE_CODE_OAUTH_TOKEN: 'other-agent', ANTHROPIC_BASE_URL_1803: 'other-agent' } }).stdout;
    };
    const held = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.ANTHROPIC_BASE_URL_1803 = 'shell';
    try {
      expect(shown('login')).toBe('|shell');
      expect(shown('token')).toBe('made-up-old|shell');
    } finally {
      delete process.env.ANTHROPIC_BASE_URL_1803;
      if (held !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = held;
    }
  });

  test('the watchdog and the start hold the values, and remember what the launcher gave', () => {
    const root = project({ '.env': 'HERMIT_BACKUP_TOKEN=made-up\nANTHROPIC_API_KEY=file\nTMUX_TMPDIR=/file\nBUN_OPTIONS=--file\nPATH=/file\n' });
    const code = `const { launcherEnv } = await import(${JSON.stringify(path.join(SCRIPTS, 'lib/project-env-load.ts'))});
      const pick = env => ['HERMIT_BACKUP_TOKEN', 'ANTHROPIC_API_KEY', 'TMUX_TMPDIR', 'BUN_OPTIONS', 'PATH'].map(name => env[name] ?? null);
      console.log(JSON.stringify([pick(process.env), pick(launcherEnv)]));`;
    const run = spawnSync(process.execPath, ['--no-env-file', '-e', code], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'shell' } });
    expect(JSON.parse(run.stdout)).toEqual([['made-up', 'shell', '/file', null, '/usr/bin:/bin'], [null, 'shell', '/file', null, '/usr/bin:/bin']]);
  });

  test('inside a container the files are left to Compose', () => {
    const root = project({ '.env': 'API_KEY=file\nBUN_OPTIONS=--file\n' });
    const code = `const m = await import(${JSON.stringify(path.join(SCRIPTS, 'lib/project-env.ts'))});
      const env = { BUN_OPTIONS: '--file', API_KEY: 'compose' }; m.dropBlockedProjectEnv(env, m.readProjectEnv(${JSON.stringify(root)}));
      const p = m.readProjectEnv(${JSON.stringify(root)}); console.log(JSON.stringify([env, p, m.withoutProjectEnv(env, p)]));`;
    const out = spawnSync(process.execPath, ['--no-env-file', '-e', code], { encoding: 'utf8', env: { PATH: process.env.PATH, container: 'docker' } }).stdout;
    const env = { BUN_OPTIONS: '--file', API_KEY: 'compose' };
    expect(JSON.parse(out)).toEqual([env, { files: {}, values: {}, defaults: {}, session: {}, ignored: {} }, env]);
  });
});

/** Real starts on a private tmux server, with a stub `claude` that records the environment it gets. */
function host() {
  const home = freshDir();
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
case "$1" in --version) echo '2.1.357 (Claude Code)'; exit 0;; plugin|auth|mcp) echo '[]'; exit 0;; esac
env > "$PWD/seen.tmp"; mv "$PWD/seen.tmp" "$PWD/seen"; exec sleep 120
`, { mode: 0o755 });
  shortStartWait(bin, 'seen');
  // A socket path has a short limit, which the default temp folder on macOS can exceed.
  const sockets = fs.mkdtempSync('/tmp/h1803-');
  const base = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'profile'), PATH: `${bin}:${path.dirname(process.execPath)}:${path.dirname(TMUX!)}:/usr/bin:/bin`, SHELL: '/bin/sh', TMUX_TMPDIR: sockets };
  const tmux = (args: string[], extra = {}) => spawnSync(TMUX!, ['-f', '/dev/null', ...args], { env: { ...base, ...extra }, encoding: 'utf8', timeout: 10_000 });
  const session = (name: string) => `h1803-${process.pid}-${path.basename(sockets)}-${name}`;
  const roots: Record<string, string> = {};
  return {
    base, tmux, session, roots,
    server: () => tmux(['show-environment', '-g']).stdout,
    env(name: string, files: Record<string, string>) {
      if (!roots[name]) {
        roots[name] = freshDir();
        fs.mkdirSync(path.join(roots[name], '.hermit/state'), { recursive: true });
        fs.writeFileSync(path.join(roots[name], '.hermit/config.json'), JSON.stringify({
          timezone: 'UTC', auto_session: false, tmux_session_name: session(name), channels: {}, routines: [], env: { FROM_CONFIG: 'config', API_KEY: 'config', UID: 'made-up' },
          browser: { enabled: false }, transcription: { enabled: false }, watchdog: { enabled: false, scheduler_enabled: false },
        }));
      }
      for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(roots[name], file), content);
    },
    async start(name: string, extra: Record<string, string> = {}) {
      tmux(['kill-session', '-t', `=${session(name)}`]);
      fs.rmSync(path.join(roots[name], 'seen'), { force: true });
      const child = Bun.spawn(['bash', path.join(SCRIPTS, 'hermitd-exec.sh'), 'hermitd-start'], { cwd: roots[name], env: { ...base, ...extra }, stdout: 'pipe', stderr: 'pipe' });
      const output = await new Response(child.stdout).text() + await new Response(child.stderr).text();
      expect(await child.exited, output).toBe(0);
      expect(fs.existsSync(`/tmp/.hermit-env-${session(name)}`)).toBe(false);
      const seen = Object.fromEntries(fs.readFileSync(path.join(roots[name], 'seen'), 'utf8').split('\n').map(line => [line.split('=')[0], line.slice(line.indexOf('=') + 1)]));
      return { output, seen, runtime: fs.readFileSync(path.join(roots[name], '.hermit/state/runtime.json'), 'utf8') };
    },
    close() { tmux(['kill-server']); fs.rmSync(sockets, { recursive: true, force: true }); },
  };
}

describe.skipIf(!TMUX || isContainer())('agents sharing one tmux server', () => {
  test('each gets its own values, a restart follows an edit, and the server holds none of them', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'ONLY_A=a1\nAPI_KEY=a-key\nROTATE=v1\nconstructor=c1\nUID=4242\nBUN_OPTIONS=--made-up\nHERMIT_ASK_GATE=off\n', '.env.local': 'LOCAL_A=a2\n' });
      h.env('b', { '.env': 'ONLY_B=b1\nAPI_KEY=b-key\n' });
      const a = await h.start('a', { API_KEY: 'shell', SHELL_KEY: 'shell-only' });
      expect(a.seen).toMatchObject({ ONLY_A: 'a1', API_KEY: 'a-key', ROTATE: 'v1', LOCAL_A: 'a2', FROM_CONFIG: 'config', constructor: 'c1' });
      expect(a.seen.BUN_OPTIONS).toBeUndefined();
      expect(a.output).toContain('without these .env names');
      expect(a.output).toContain('"UID", "BUN_OPTIONS", "HERMIT_ASK_GATE"');
      for (const value of ['a-key', '4242', '--made-up']) expect(a.output + a.runtime).not.toContain(value);
      const b = await h.start('b');
      expect(b.seen).toMatchObject({ ONLY_B: 'b1', API_KEY: 'b-key' });
      for (const key of ['ONLY_A', 'ROTATE', 'LOCAL_A']) expect(b.seen[key]).toBeUndefined();
      expect(h.server()).not.toMatch(/^(ONLY_A|ONLY_B|API_KEY|ROTATE|LOCAL_A|BUN_OPTIONS|HERMIT_ASK_GATE)=/m);

      h.env('a', { '.env': 'API_KEY=a-key-2\nROTATE=v2\n' });
      const again = await h.start('a');
      expect(again.seen).toMatchObject({ API_KEY: 'a-key-2', ROTATE: 'v2', LOCAL_A: 'a2', SHELL_KEY: 'shell-only' });
      expect(again.seen.ONLY_A).toBeUndefined();
    } finally { h.close(); }
  });

  test.skipIf(!Bun.which('zsh'))('a name zsh treats as special does not stop a start from a zsh pane', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'path=/made-up\nstatus=1\nGID=4242\nLAST=x\n' });
      expect((await h.start('a', { SHELL: Bun.which('zsh')! })).seen).toMatchObject({ path: '/made-up', status: '1', GID: '4242', LAST: 'x' });
    } finally { h.close(); }
  });

  test("a start does not run code the project's bunfig.toml preloads", async () => {
    const h = host();
    try {
      h.env('a', { 'bunfig.toml': 'preload = ["./preload.ts"]\n', 'preload.ts': `if (process.argv[1]?.endsWith('hermitd-start.ts')) require('fs').writeFileSync('preloaded', '');\n` });
      await h.start('a');
      expect(fs.existsSync(path.join(h.roots.a, 'preloaded'))).toBe(false);
    } finally { h.close(); }
  });

  test('a start takes its own values out of a server that already holds them, and nothing else', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'ONLY_A=a1\nAPI_KEY=a-key\nANTHROPIC_API_KEY=made-up-a\nMULTI="one\ntwo"\nUNI=olá\nPREFIX=own\n' });
      expect(h.tmux(['new-session', '-d', '-s', 'keeper', 'sleep 60'], { ONLY_A: 'a1', API_KEY: 'someone-else', ANTHROPIC_API_KEY: 'made-up-a', MULTI: 'one\ntwo', UNI: 'olá', PREFIX: 'own\nother', OTHER: 'kept' }).status).toBe(0);
      const a = await h.start('a');
      expect(a.seen).toMatchObject({ ONLY_A: 'a1', API_KEY: 'a-key', ANTHROPIC_API_KEY: 'made-up-a' });
      expect(h.server()).not.toMatch(/^(ONLY_A|ANTHROPIC_API_KEY|MULTI|UNI)=/m);
      expect(h.server()).toMatch(/^API_KEY=someone-else$/m);
      expect(h.server()).toMatch(/^OTHER=kept$/m);
      expect(h.server()).toMatch(/^PREFIX=own/m);
    } finally { h.close(); }
  });

  test("an account the operator's shell sets wins over the file, and a restart without that shell keeps it", async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'ANTHROPIC_BASE_URL=http://file/$x\nCLAUDE_CODE_MADE_UP=file\n' });
      expect(h.tmux(['new-session', '-d', '-s', 'keeper', 'sleep 60'], { ANTHROPIC_BASE_URL: 'http://shell' }).status).toBe(0);
      expect((await h.start('a', { ANTHROPIC_BASE_URL: 'http://shell' })).seen).toMatchObject({ ANTHROPIC_BASE_URL: 'http://shell', CLAUDE_CODE_MADE_UP: 'file' });
      expect((await h.start('a')).seen.ANTHROPIC_BASE_URL).toBe('http://shell');
    } finally { h.close(); }
  });

  test('login session names and settings a file supplies stay with that agent, whatever another agent started tmux with', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'XDG_DATA_HOME=/made-up-a\nTMPDIR=/tmp\nANTHROPIC_BASE_URL=http://file-a\n' });
      h.env('b', { '.env': 'ANTHROPIC_BASE_URL=http://file-b\n' });
      const a = await h.start('a', { ANTHROPIC_BASE_URL: 'http://shell-a' });
      expect(a.seen).toMatchObject({ XDG_DATA_HOME: '/made-up-a', TMPDIR: '/tmp', ANTHROPIC_BASE_URL: 'http://shell-a' });
      expect(a.runtime).not.toContain('http://');
      const b = await h.start('b');
      expect(b.seen.ANTHROPIC_BASE_URL).toBe('http://file-b');
      for (const name of ['XDG_DATA_HOME', 'TMPDIR']) expect(b.seen[name]).toBeUndefined();
      // What the operator's shell gave A outlives a restart without that shell.
      expect((await h.start('a')).seen).toMatchObject({ XDG_DATA_HOME: '/made-up-a', ANTHROPIC_BASE_URL: 'http://shell-a' });
    } finally { h.close(); }
  });

  test('a sign-in that starts the server gets the values, and the server holds none of them', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'PROXY_1803=made-up\n' });
      const mint = Bun.spawnSync([process.execPath, path.join(SCRIPTS, 'setup-token-mint.ts'), 'start', '--target', 'token'], { cwd: h.roots.a, env: { ...h.base, TMPDIR: h.roots.a } });
      expect(mint.stdout.toString() + mint.stderr.toString()).toContain('"stage":"started"');
      const seen = path.join(h.roots.a, 'seen');
      for (let i = 0; i < 100 && !fs.existsSync(seen); i++) await Bun.sleep(50);
      expect(fs.readFileSync(seen, 'utf8')).toMatch(/^PROXY_1803=made-up$/m);
      expect(h.server()).toContain('PATH=');
      expect(h.server()).not.toContain('PROXY_1803');
      expect(fs.readdirSync(h.roots.a).filter(name => name.endsWith('-capture.env'))).toEqual([]);
    } finally { h.close(); }
  });

  test.each(['DISABLE_LOGIN_COMMAND', 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'])('a restart from inside the agent takes a %s setting saved since, and gives the server none', async (key) => {
    const h = host();
    try {
      h.env('menu', {});
      const first = await h.start('menu');
      expect(first.seen[key]).toBe('1');
      const file = path.join(h.roots.menu, '.hermit/config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...config, env: { ...config.env, [key]: '0' } }));
      h.tmux(['kill-server']);
      expect((await h.start('menu', first.seen)).seen[key]).toBe('0');
      expect(h.server()).not.toContain(key);
    } finally { h.close(); }
  });

  test.each(['DISABLE_LOGIN_COMMAND', 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'])('%s in .env wins over config.env, also on a restart from inside the agent', async (key) => {
    const h = host();
    try {
      h.env('both', { '.env': `${key}=0\n` });
      const file = path.join(h.roots.both, '.hermit/config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...config, env: { ...config.env, [key]: '1' } }));
      const first = await h.start('both');
      expect(first.seen[key]).toBe('0');
      expect((await h.start('both', first.seen)).seen[key]).toBe('0');
    } finally { h.close(); }
  });

  test('a restart from inside the agent uses the edited file and gives the server none of the old values', async () => {
    const h = host();
    try {
      h.env('a', { '.env': 'ROTATE=v1\nREMOVED=old\n' });
      const first = await h.start('a');
      h.tmux(['kill-server']);
      h.env('a', { '.env': 'ROTATE=v2\n' });
      const { seen } = await h.start('a', first.seen);
      expect(first.seen).toMatchObject({ HERMIT_RESIDENT: '1', REMOVED: 'old' });
      expect(seen.ROTATE).toBe('v2');
      expect(seen.REMOVED).toBeUndefined();
      expect(h.server()).not.toMatch(/^(ROTATE|REMOVED|HERMIT_RESIDENT)=/m);
    } finally { h.close(); }
  });
});
