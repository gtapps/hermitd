// Contract tests for the rc-server spawn-gate verb.
// Covers gc (the only subcommand with real logic that runs without a live
// Remote Control server), start and status against a fake tmux, and argument
// handling. No live RC server is started here.
//
// Usage: bun run test hermitd -- tests/rc-server.test.ts (from the repo root)

import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { installFakeClaude, writeAuthStatusReply } from './helpers/auth-status';

const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' };
const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');

function setupGitWorkdir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-rc-test-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'initial', '--allow-empty');
  installFakeClaude(path.join(dir, 'bin'));
  writeAuthStatusReply(path.join(dir, 'config'), 0, JSON.stringify(login));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true }) };
}

// A fake `tmux` on PATH so status/gc never touch the real server.
function fakeTmux(dir: string, exitCode: number): string {
  const binDir = path.join(dir, 'fakebin');
  fs.mkdirSync(binDir, { recursive: true });
  const tmux = path.join(binDir, 'tmux');
  fs.writeFileSync(tmux, `#!/bin/sh\nexit ${exitCode}\n`);
  fs.chmodSync(tmux, 0o755);
  return `${binDir}:${process.env.PATH ?? ''}`;
}

// A fake `tmux` that plays an open gate: `new-session` opens it, the pane says
// Ready with the line wrapped at 80 columns unless `-J` rejoins it, as real tmux
// does, and the session's user option is kept in a file. Every call is logged.
function fakeGateTmux(
  dir: string,
  opts: { open?: boolean; option?: string; url?: string; pane?: string } = {},
): { path: string; calls: () => string[] } {
  const binDir = path.join(dir, 'fakebin');
  fs.mkdirSync(binDir, { recursive: true });
  const session = 'hermit-rc-' + sha256(dir).slice(0, 32);
  if (opts.open) fs.writeFileSync(path.join(binDir, 'alive'), session);
  if (opts.option !== undefined) fs.writeFileSync(path.join(binDir, 'option'), opts.option);
  fs.writeFileSync(path.join(binDir, 'tmux'), `#!/bin/sh
echo "$*" >> '${binDir}/calls'
case "$1" in
  list-sessions) [ -f '${binDir}/alive' ] && printf '%s $1\n' "$(cat '${binDir}/alive')"; exit 0;;
  new-session)
    printf %s "$7" > '${binDir}/alive'
    shift 9
    HOME=/stale CLAUDE_CONFIG_DIR=/stale ANTHROPIC_API_KEY=stale CLAUDE_CODE_OAUTH_TOKEN=stale "$@" || exit 1
    printf '$1\n';;
  capture-pane) w=80; case " $* " in *" -J "*) w=1000;; esac; echo '${opts.pane ?? ('Ready ' + (opts.url ?? 'https://claude.ai/code?environment=env_fake'))}' | fold -w $w;;
  show-options) cat '${binDir}/option' 2>/dev/null; exit 0;;
  set-option) for last; do :; done; printf %s "$last" > '${binDir}/option';;
  kill-session) rm '${binDir}/alive';;
esac
`);
  fs.chmodSync(path.join(binDir, 'tmux'), 0o755);
  return {
    path: `${binDir}:${process.env.PATH ?? ''}`,
    calls: () => fs.existsSync(path.join(binDir, 'calls')) ? fs.readFileSync(path.join(binDir, 'calls'), 'utf-8').trim().split('\n') : [],
  };
}

function writeServerSettings(dir: string, content = '{"enabledPlugins":{"chat@market":false}}\n'): string {
  const file = path.join(dir, '.hermit', 'state', 'remote-control-settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8' });
}

async function rcServer(dir: string, args: string[], pathOverride?: string, extra: Record<string, string> = {}) {
  // A shared CI host may hide unrelated same-user cwds. Bound the procfs
  // fixture to the subprocess itself and any real holder started by the test.
  const preload = path.join(dir, 'proc-fixture.js');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const list = fs.readdirSync;
    fs.readdirSync = (dir, ...args) => dir !== '/proc' ? list(dir, ...args)
      : process.env.UNKNOWN_SCAN ? [] : [String(process.pid), process.env.HOLDER].filter(Boolean);
  `);
  const proc = Bun.spawn([process.execPath, '--preload', preload, path.join(import.meta.dir, '../scripts/rc-server.ts'), ...args], {
    cwd: dir,
    env: {
      HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'config'),
      PATH: path.join(dir, 'bin') + ':' + (pathOverride ?? fakeTmux(dir, 0)), ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe('rc-server.ts', () => {
  it('cleanup removes an orphaned bridge worktree and its branch', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-fake123');
      // Branch name deliberately unrelated to the directory name: gc must read
      // the branch from `git worktree list`, not derive it from the path.
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-xyz', wt);
      const res = await rcServer(wd.dir, ['cleanup']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ removed: ['bridge-fake123'], kept: [], failed: [] });
      expect(fs.existsSync(wt)).toBe(false);
      expect(git(wd.dir, 'branch', '--list', 'cse-session-xyz').trim()).toBe('');
    } finally {
      wd.cleanup();
    }
  });

  // The unattended sweep dates a worktree by the `.git` file `worktree add`
  // writes once, so back-dating that file is how a test says "not brand new".
  function ageWorktree(wt: string, minutes: number): void {
    const t = new Date(Date.now() - minutes * 60_000);
    fs.utimesSync(path.join(wt, '.git'), t, t);
  }

  it('the precheck is read-only and the routine action removes an aged orphan and its branch', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-sweep123');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-sweep', wt);
      ageWorktree(wt, 10);

      expect((await rcServer(wd.dir, ['precheck'])).stdout.trim()).toBe('WAKE');
      expect(fs.existsSync(wt)).toBe(true);
      expect(git(wd.dir, 'worktree', 'list', '--porcelain')).toContain(wt);
      const res = await rcServer(wd.dir, ['sweep']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ removed: ['bridge-sweep123'], kept: [], failed: [] });
      expect((await rcServer(wd.dir, ['precheck'])).stdout.trim()).toBe('SKIP');
      expect(fs.existsSync(wt)).toBe(false);
      expect(git(wd.dir, 'branch', '--list', 'cse-session-sweep').trim()).toBe('');
    } finally {
      wd.cleanup();
    }
  });

  // A spawn is clean and unheld for the moment between `git worktree add` and
  // the session chdir-ing into it. gc runs on a timer now, so that window has to
  // be safe. The un-aged twin of the `gc removes an orphaned...` case above,
  // which pins that the operator-invoked verb still sweeps it either way.
  it('sweep leaves a brand-new worktree alone', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-fresh999');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-fresh', wt);

      expect((await rcServer(wd.dir, ['precheck'])).stdout.trim()).toBe('SKIP');
      const res = await rcServer(wd.dir, ['sweep']);
      expect(res.exitCode).toBe(0);
      expect(fs.existsSync(wt)).toBe(true);
      expect(git(wd.dir, 'branch', '--list', 'cse-session-fresh').trim()).not.toBe('');
    } finally {
      wd.cleanup();
    }
  });

  it('a clean aged worktree with an initialized submodule does not wake the routine', async () => {
    const wd = setupGitWorkdir();
    const source = setupGitWorkdir();
    try {
      git(wd.dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.dir, 'module');
      git(wd.dir, '-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false',
        'commit', '-qm', 'track the submodule');
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-submodule');
      git(wd.dir, 'worktree', 'add', '-qb', 'cse-session-submodule', wt);
      git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
      ageWorktree(wt, 10);
      expect(git(wt, 'status', '--porcelain')).toBe('');
      expect((await rcServer(wd.dir, ['precheck'])).stdout.trim()).toBe('SKIP');
      expect(JSON.parse((await rcServer(wd.dir, ['sweep'])).stdout)).toEqual({
        removed: [], kept: ['bridge-submodule'], failed: [],
      });
      expect(git(wd.dir, 'worktree', 'list', '--porcelain')).toContain(wt);
    } finally { wd.cleanup(); source.cleanup(); }
  });

  it('gc on a repo with no bridge worktrees is a no-op', async () => {
    const wd = setupGitWorkdir();
    try {
      const res = await rcServer(wd.dir, ['gc']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ removed: [], kept: [], failed: [] });
    } finally {
      wd.cleanup();
    }
  });

  it('gc leaves a bridge worktree that a live process is sitting in', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-live456');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'worktree-bridge-live456', wt);

      // A live process whose cwd IS the worktree — the liveness signal gc reads.
      const holder = Bun.spawn({ cmd: ['sleep', '30'], cwd: wt });
      try {
        const res = await rcServer(wd.dir, ['gc'], undefined, { HOLDER: String(holder.pid) });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).not.toContain('bridge-live456');
        expect(fs.existsSync(wt)).toBe(true);
      } finally {
        holder.kill();
      }
    } finally {
      wd.cleanup();
    }
  });

  it('gc sweeps a committed-but-unmerged worktree without destroying its commits', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-committed321');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-committed', wt);
      // A spawned session that finished its work and committed it: the tree is
      // clean, so the dirty guard waves it through — only -d keeps the commits.
      fs.writeFileSync(path.join(wt, 'done.txt'), 'finished work\n');
      git(wt, 'add', 'done.txt');
      // Identity passed inline: CI runners have none configured, same reason
      // setupGitWorkdir spells it out for its own commits.
      git(wt, '-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false',
        'commit', '-qm', 'work from a spawned session');

      const res = await rcServer(wd.dir, ['gc']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout).removed).toEqual(['bridge-committed321']);
      expect(fs.existsSync(wt)).toBe(false);
      expect(git(wd.dir, 'branch', '--list', 'cse-session-committed').trim()).not.toBe('');
    } finally {
      wd.cleanup();
    }
  });

  it('preserves a branch advanced to its upstream during worktree removal', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude/worktrees/bridge-race');
      git(wd.dir, 'checkout', '-qb', 'upstream');
      git(wd.dir, '-c', 'user.name=test', '-c', 'user.email=test@test', '-c', 'commit.gpgsign=false',
        'commit', '-qm', 'upstream change', '--allow-empty');
      git(wd.dir, 'checkout', '-q', 'main');
      git(wd.dir, 'worktree', 'add', '-qb', 'topic', wt);
      git(wd.dir, 'branch', '--set-upstream-to=upstream', 'topic');
      fs.writeFileSync(path.join(wd.dir, 'bin/git'), `#!/bin/sh
real="${Bun.which('git')}"
if [ "$3 $4" = "worktree remove" ]; then
  "$real" "$@" || exit 1
  exec "$real" branch -f topic upstream
fi
exec "$real" "$@"
`, { mode: 0o755 });
      expect(JSON.parse((await rcServer(wd.dir, ['cleanup'])).stdout).removed).toEqual(['bridge-race']);
      expect(git(wd.dir, 'rev-parse', 'topic')).toBe(git(wd.dir, 'rev-parse', 'upstream'));
    } finally { wd.cleanup(); }
  });

  it('gc keeps a bridge worktree holding uncommitted work', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-dirty789');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-dirty', wt);
      fs.writeFileSync(path.join(wt, 'unsaved.txt'), 'work the operator has not committed\n');

      const res = await rcServer(wd.dir, ['gc']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout).kept).toEqual(['bridge-dirty789']);
      expect(fs.existsSync(wt)).toBe(true);
      expect(git(wd.dir, 'branch', '--list', 'cse-session-dirty').trim()).not.toBe('');
    } finally {
      wd.cleanup();
    }
  });

  it('preserves locked trees and refuses cleanup from nested agents', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude/worktrees/bridge-protected');
      git(wd.dir, 'worktree', 'add', '-qb', 'protected', wt);
      ageWorktree(wt, 10);
      const nested = path.join(wd.dir, 'nested');
      fs.mkdirSync(nested);
      writeServerSettings(nested);
      expect(JSON.parse((await rcServer(nested, ['start'])).stdout).status).toBe('refused');
      expect(JSON.parse((await rcServer(nested, ['cleanup'])).stdout).status).toBe('skip');
      expect((await rcServer(nested, ['precheck'])).stdout.trim()).toBe('SKIP');
      git(wd.dir, 'worktree', 'lock', '--reason', 'operator', wt);
      expect((await rcServer(wd.dir, ['precheck'])).stdout.trim()).toBe('SKIP');
      for (const verb of ['cleanup', 'gc', 'sweep']) {
        expect(JSON.parse((await rcServer(wd.dir, [verb])).stdout).kept).toEqual(['bridge-protected']);
      }
      expect(git(wd.dir, 'worktree', 'list', '--porcelain')).toContain('locked operator');
    } finally { wd.cleanup(); }
  });

  it('keeps worktrees on git inspection failure', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude/worktrees/bridge-failure');
      git(wd.dir, 'worktree', 'add', '-qb', 'failure', wt);
      if (process.platform === 'linux') {
        const scan = await rcServer(wd.dir, ['cleanup'], undefined, { UNKNOWN_SCAN: '1' });
        expect(JSON.parse(scan.stdout)).toEqual({ status: 'skip', reason: 'liveness_unknown' });
        expect(fs.existsSync(wt)).toBe(true);
      }
      fs.writeFileSync(path.join(wd.dir, 'bin/git'), `#!/bin/sh
case " $* " in *" status "*) exit 128;; esac
exec "${Bun.which('git')}" "$@"
`, { mode: 0o755 });
      expect(JSON.parse((await rcServer(wd.dir, ['cleanup'])).stdout).kept).toEqual(['bridge-failure']);
      expect(fs.existsSync(wt)).toBe(true);
    } finally { wd.cleanup(); }
  });

  it('stop leaves clean worktrees alone even if already down', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-afterstop');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-afterstop', wt);
      const tmux = fakeGateTmux(wd.dir, { open: true });
      for (const status of ['closed', 'down']) {
        const res = await rcServer(wd.dir, ['stop'], tmux.path);
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ status });
        expect(fs.existsSync(wt)).toBe(true);
      }
    } finally {
      wd.cleanup();
    }
  });

  it('stop with nothing to sweep omits gc', async () => {
    const wd = setupGitWorkdir();
    try {
      const res = await rcServer(wd.dir, ['stop']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ status: 'down' });
    } finally {
      wd.cleanup();
    }
  });

  it('never reports a failed tmux lookup as a closed gate', async () => {
    const wd = setupGitWorkdir();
    try {
      for (const verb of ['status', 'stop', 'start']) {
        const res = await rcServer(wd.dir, [verb], fakeTmux(wd.dir, 1));
        expect(JSON.parse(res.stdout)).toEqual({ error: 'tmux_failed' });
      }
    } finally { wd.cleanup(); }
  });

  it('status reports down when no gate session exists', async () => {
    const wd = setupGitWorkdir();
    try {
      const res = await rcServer(wd.dir, ['status']);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ status: 'down' });
    } finally {
      wd.cleanup();
    }
  });

  it('status lists a live bridge worktree', async () => {
    const wd = setupGitWorkdir();
    try {
      const wt = path.join(wd.dir, '.claude', 'worktrees', 'bridge-status456');
      git(wd.dir, 'worktree', 'add', '-q', '-b', 'cse-session-status', wt);

      const holder = Bun.spawn({ cmd: ['sleep', '30'], cwd: wt });
      try {
        const res = await rcServer(wd.dir, ['status'], undefined, { HOLDER: String(holder.pid) });
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout)).toEqual({ status: 'down', live_spawns: ['bridge-status456'] });
      } finally {
        holder.kill();
      }
    } finally {
      wd.cleanup();
    }
  });

  it('start refuses when boot has not written the helper settings file', async () => {
    const wd = setupGitWorkdir();
    try {
      const tmux = fakeGateTmux(wd.dir);
      const res = await rcServer(wd.dir, ['start'], tmux.path);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ status: 'refused', reason: 'helper_settings_missing' });
      expect(tmux.calls().some(call => call.startsWith('new-session'))).toBe(false);
    } finally {
      wd.cleanup();
    }
  });

  it('requires positive interactive login evidence and refuses competing auth before launching', async () => {
    const wd = setupGitWorkdir();
    try {
      writeServerSettings(wd.dir);
      const tmux = fakeGateTmux(wd.dir);
      const config = path.join(wd.dir, 'config');
      const refuse = async (extra = {}) => {
        const res = await rcServer(wd.dir, ['start'], tmux.path, extra);
        expect(JSON.parse(res.stdout)).toEqual({ status: 'refused', reason: 'login_required' });
      };
      for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
        await refuse({ [key]: '1' });
      }
      const file = path.join(wd.dir, '.hermit/config.json');
      fs.writeFileSync(file, '{');
      await refuse();
      for (const auth_mode of ['token', 'external', 'unknown']) {
        fs.writeFileSync(file, JSON.stringify({ auth_mode }));
        await refuse();
      }
      fs.writeFileSync(file, '{"auth_mode":"login"}');
      for (const change of [{ loggedIn: false }, { loggedIn: undefined }, { authMethod: 'api_key' },
        { authMethod: 'oauth_token' }, { authMethod: 'unknown' }, { apiProvider: 'bedrock' },
        { apiKeySource: 'apiKeyHelper' }, { loginExpiresAt: '2020-01-01' }]) {
        writeAuthStatusReply(config, 0, JSON.stringify({ ...login, ...change }));
        await refuse();
      }
      writeAuthStatusReply(config, 0, 'not json');
      await refuse();
      writeAuthStatusReply(config, 1, JSON.stringify(login));
      await refuse();
      writeAuthStatusReply(config, 0, JSON.stringify(login));
      fs.writeFileSync(path.join(config, '.hermit-setup-token'), 'fixture');
      await refuse();
      expect(tmux.calls().some(call => call.startsWith('new-session'))).toBe(false);
    } finally { wd.cleanup(); }
  });

  it('start passes its own settings file to the server and records what it opened with', async () => {
    const wd = setupGitWorkdir();
    try {
      const file = writeServerSettings(wd.dir);
      const tmux = fakeGateTmux(wd.dir);
      fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), '{"auth_mode":null}');
      const bin = path.join(wd.dir, 'bin/claude');
      fs.renameSync(bin, bin + '-auth');
      fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = auth ]; then exec "$0-auth" "$@"; fi
[ "$1" = remote-control ] && [ "$HOME" = '${wd.dir}' ] && [ "$CLAUDE_CONFIG_DIR" = '${wd.dir}/config' ] &&
  [ -z "$ANTHROPIC_API_KEY" ] && [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ]
`, { mode: 0o755 });
      const res = await rcServer(wd.dir, ['start'], tmux.path);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ status: 'ready', url: 'https://claude.ai/code?environment=env_fake' });
      const launch = tmux.calls().find(call => call.startsWith('new-session'));
      expect(launch).toContain('/usr/bin/env -i ');
      expect(launch).toContain('HOME=' + wd.dir);
      expect(launch).toContain('CLAUDE_CONFIG_DIR=' + path.join(wd.dir, 'config'));
      expect(launch).toEndWith(`claude remote-control --spawn worktree --no-create-session-in-dir --settings ${fs.realpathSync(file)}`);

      expect(JSON.parse((await rcServer(wd.dir, ['status'], tmux.path)).stdout)).toEqual({ status: 'ready' });
    } finally {
      wd.cleanup();
    }
  });

  it('start reads back a link that tmux wrapped at the pane edge', async () => {
    const wd = setupGitWorkdir();
    try {
      writeServerSettings(wd.dir);
      const url = `https://claude.ai/code?environment=env_${'x'.repeat(120)}`;
      const tmux = fakeGateTmux(wd.dir, { url });
      const res = await rcServer(wd.dir, ['start'], tmux.path);
      expect(JSON.parse(res.stdout)).toEqual({ status: 'ready', url });
      expect(JSON.parse((await rcServer(wd.dir, ['start'], tmux.path)).stdout)).toMatchObject({ url, already_open: true });
    } finally {
      wd.cleanup();
    }
  });

  it('status and start report stale settings once the file no longer matches the open gate', async () => {
    const wd = setupGitWorkdir();
    try {
      writeServerSettings(wd.dir);
      const tmux = fakeGateTmux(wd.dir, { open: true, option: sha256('{"enabledPlugins":{}}\n') });
      expect(JSON.parse((await rcServer(wd.dir, ['status'], tmux.path)).stdout)).toEqual({ status: 'ready', stale_settings: true });
      expect(JSON.parse((await rcServer(wd.dir, ['start'], tmux.path)).stdout)).toEqual({
        status: 'ready', stale_settings: true, url: 'https://claude.ai/code?environment=env_fake', already_open: true,
      });
    } finally {
      wd.cleanup();
    }
  });

  it('status reports stale settings for a gate opened without the settings file', async () => {
    const wd = setupGitWorkdir();
    try {
      const tmux = fakeGateTmux(wd.dir, { open: true });
      expect(JSON.parse((await rcServer(wd.dir, ['status'], tmux.path)).stdout)).toEqual({ status: 'ready', stale_settings: true });
      writeServerSettings(wd.dir);
      expect(JSON.parse((await rcServer(wd.dir, ['status'], tmux.path)).stdout)).toEqual({ status: 'ready', stale_settings: true });
    } finally {
      wd.cleanup();
    }
  });

  it('reports liveness without readiness and refuses login failures', async () => {
    const wd = setupGitWorkdir();
    try {
      writeServerSettings(wd.dir);
      const starting = fakeGateTmux(wd.dir, { open: true, pane: 'Waiting for first draw' });
      expect(JSON.parse((await rcServer(wd.dir, ['status'], starting.path)).stdout).status).toBe('starting');
      fs.unlinkSync(path.join(wd.dir, 'fakebin', 'alive'));
      const failed = fakeGateTmux(wd.dir, { pane: 'must be logged in' });
      expect(JSON.parse((await rcServer(wd.dir, ['start'], failed.path)).stdout)).toEqual({
        status: 'refused', reason: 'login_required',
      });
      expect(failed.calls()).toContain('kill-session -t $1');
      expect(JSON.parse((await rcServer(wd.dir, ['status'], failed.path)).stdout).status).toBe('down');
    } finally { wd.cleanup(); }
  });

  it('isolates two project gates and leaves an old ambiguous gate alone', async () => {
    const a = setupGitWorkdir();
    const b = setupGitWorkdir();
    // POSIX tmux fake with per-session state, shared across invocation dirs.
    const bin = path.join(a.dir, 'shared-bin');
    fs.mkdirSync(bin);
    const db = path.join(bin, 'db');
    fs.mkdirSync(db);
    fs.writeFileSync(path.join(db, 'hermit-rc-gate'), '$99');
    fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
db='${db}'
case "$1" in
  list-sessions)
    for f in "$db"/*; do
      case "$f" in *.hash) continue;; esac
      [ -f "$f" ] && printf '%s %s\n' "${'$'}{f##*/}" "$(cat "$f")"
    done;;
  new-session)
    n=1
    [ -f "$db"/hermit-rc-???????????????????????????????? ] 2>/dev/null && n=2
    printf '$%s' "$n" > "$db/$7"
    printf '$%s\n' "$n";;
  capture-pane) printf 'Ready https://claude.ai/code?environment=env_%s\n' "$5";;
  show-options) cat "$db/$4.hash";;
  set-option) printf '%s' "$5" > "$db/$3.hash";;
  kill-session)
    for f in "$db"/*; do
      [ "$(cat "$f")" = "$3" ] && { rm "$f"; exit 0; }
    done
    exit 1;;
esac
`, { mode: 0o755 });
    const env = `${bin}:${process.env.PATH ?? ''}`;
    const call = async (dir: string, verb: string) => JSON.parse((await rcServer(dir, [verb], env)).stdout);
    try {
      writeServerSettings(a.dir);
      writeServerSettings(b.dir, '{"enabledPlugins":{}}\n');
      expect(await call(a.dir, 'start')).toMatchObject({ status: 'ready', url: expect.stringContaining('$1') });
      expect(await call(b.dir, 'start')).toMatchObject({ status: 'ready', url: expect.stringContaining('$2') });
      expect(await call(a.dir, 'status')).toEqual({ status: 'ready' });
      expect(await call(b.dir, 'status')).toEqual({ status: 'ready' });
      expect(await call(a.dir, 'stop')).toEqual({ status: 'closed' });
      expect(await call(a.dir, 'status')).toEqual({ status: 'down' });
      expect(await call(b.dir, 'start')).toMatchObject({ status: 'ready', already_open: true });
      expect(await call(b.dir, 'stop')).toEqual({ status: 'closed' });
      expect(fs.readFileSync(path.join(db, 'hermit-rc-gate'), 'utf8')).toBe('$99');
    } finally {
      b.cleanup();
      a.cleanup();
    }
  }, 10_000);

  it('unknown subcommand is a usage error', async () => {
    const wd = setupGitWorkdir();
    try {
      const res = await rcServer(wd.dir, ['bogus']);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout)).toEqual({ error: 'usage' });
    } finally {
      wd.cleanup();
    }
  });

  it('missing subcommand is a usage error', async () => {
    const wd = setupGitWorkdir();
    try {
      const res = await rcServer(wd.dir, []);
      expect(res.exitCode).toBe(1);
    } finally {
      wd.cleanup();
    }
  });
});
