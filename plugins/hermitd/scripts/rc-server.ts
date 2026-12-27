// rc-server.ts — the hermit's spawn gate over `claude remote-control`.
//
// Server mode lets a phone spawn NEW sessions into this project; it is a
// separate leg from the hermit's own `--remote-control` flag (which makes the
// hermit itself reachable). The server runs as a hermit-owned tmux child and
// never auto-starts: these verbs are reached only through the rc-gate skill,
// which the operator invokes.
//
// Launched with `--spawn worktree --no-create-session-in-dir` so the project
// folder stays single-session and every phone spawn lands in its own worktree.
// Trade documented upstream: with that flag the server's sessions archive when
// it stops.
//
// Spawned worktrees sit under this folder, so a spawned session loads the plugins
// enabled here at local scope, the agent's channel plugins among them, and takes
// its environment from this server's tmux session. `--settings` passes the file
// boot writes for these sessions (every enabled channel's plugin off), so a spawned
// session never opens a second channel connection.
//
// Reached through the core operator skill or the opt-in cleanup routine.
// Subcommands: start | stop | status | cleanup | gc | sweep, each printing one JSON object
// The routine calls precheck (SKIP/WAKE) and sweep (the age-gated action).
//
// Status is a single one-shot pane capture, never a tail: the server's TUI
// redraws its status line continuously and floods any log follower.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { configExists, isPlainObject, readConfigRaw } from './lib/config-read';
import { sha256 } from './lib/hash';
import { readProjectEnv, withoutProjectEnv } from './lib/project-env';
import { defaultConfigDir, envAuthPresent, TOKEN_ENV_VAR, tokenFilePath } from './lib/setup-token';

type Json = Record<string, unknown>;

// Use the physical project path, not its basename or the Git root: two
// agents can have identical folder names or live under the same repo root.
const PROJECT = fs.realpathSync(process.cwd());
const SESSION = 'hermit-rc-' + sha256(PROJECT).slice(0, 32);
const SETTINGS_FILE = path.join(PROJECT, '.hermit', 'state', 'remote-control-settings.json');
// tmux user option on the gate's session: the hash of the settings file it opened with.
const SETTINGS_OPTION = '@hermit_rc_settings';
const READY_TIMEOUT_MS = 60_000;
const POLL_MS = 1000;

const URL_RE = /https?:\/\/claude\.ai\/code\?environment=\S+/;
const CAPACITY_RE = /Capacity[:\s]+(\d+)\s*\/\s*(\d+)/i;
const READY_RE = /\bReady\b/;
const LOGIN_RE = /must be logged in|claude\.ai subscription|please run \/login/i;

function sh(cmd: string, args: string[], env = process.env): { status: number; stdout: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf-8', timeout: 5000, env });
  return { status: r.error ? -1 : r.status ?? -1, stdout: r.stdout ?? '' };
}

// Look up the exact name, then use the immutable tmux ID for every operation.
// Bare tmux names can match prefixes; an ID also cannot be retargeted to a
// new same-name session if the original exits between calls.
function sessionId(): string | undefined | null {
  const r = spawnSync('tmux', ['list-sessions', '-F', '#{session_name} #{session_id}'],
    { encoding: 'utf8', timeout: 5000 });
  if (r.error || r.status !== 0) {
    // No server is normal before the first launch. Other failures cannot prove the gate is down.
    if (r.status === 1 && /^(no server running on |error connecting to .* \(No such file or directory\))/.test(r.stderr)) return undefined;
    return null;
  }
  const row = r.stdout.split('\n').find(line => line.startsWith(SESSION + ' '));
  if (!row) return undefined;
  const id = row.split(' ')[1];
  return /^\$\d+$/.test(id) ? id : null;
}

// Join wrapped lines to recover the URL. Bound captures on a wedged tmux.
function capturePane(id: string): string {
  return sh('tmux', ['capture-pane', '-p', '-J', '-t', id]).stdout;
}

function repoRoot(): string | undefined {
  const r = sh('git', ['rev-parse', '--show-toplevel']);
  // A nested agent cannot claim its parent repo's shared bridge directory.
  return r.status === 0 && r.stdout === PROJECT + '\n' ? PROJECT : undefined;
}

/**
 * Status read off an already-captured pane, so callers holding one don't re-spawn tmux.
 *
 * A live tmux session is not by itself proof the server is serving: `start`
 * leaves the session running when it times out, so 'ready' has to come from the
 * same signal `start` waits on, not from mere liveness.
 */
function statusFromPane(pane: string): Json {
  const cap = pane.match(CAPACITY_RE);
  if (cap && Number(cap[1]) > 0) return { status: 'connected', connected: Number(cap[1]), capacity: Number(cap[2]) };
  if (READY_RE.test(pane) || URL_RE.test(pane)) return { status: 'ready' };
  return { status: 'starting' };
}

function settingsHash(): string {
  try { return sha256(fs.readFileSync(SETTINGS_FILE)); } catch { return ''; }
}

/**
 * Claude Code reads the settings file once, at server start, and starts no session
 * after its content changes, which a boot with a different channel set does. A gate
 * opened without the file has no stored hash and reads as stale too.
 */
function staleSettings(id: string): { stale_settings?: true } {
  const opened = sh('tmux', ['show-options', '-qv', '-t', id, SETTINGS_OPTION]).stdout.trim();
  return opened && opened === settingsHash() ? {} : { stale_settings: true };
}

/** Gate status, plus live spawn worktrees when any can be inspected. */
function status(): Json {
  const id = sessionId();
  if (id === null) return { error: 'tmux_failed' };
  const out = id ? { ...statusFromPane(capturePane(id)), ...staleSettings(id) } : { status: 'down' };
  const root = repoRoot();
  if (!root) return out;
  const worktrees = bridgeWorktrees(root);
  if (worktrees.length === 0) return out;
  const cwds = liveCwds();
  if (cwds === null) return out;
  return { ...out, live_spawns: worktrees.filter(({ dir }) => inUse(cwds, dir)).map(({ name }) => name) };
}

// tmux may belong to another agent. Probe and launch with the same small
// environment, not the server's inherited config, provider or credentials.
function loginEnvironment(): Record<string, string> | undefined {
  if (envAuthPresent() || process.env[TOKEN_ENV_VAR] || process.env.ANTHROPIC_BASE_URL ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR || process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR) return;
  const dir = path.join(PROJECT, '.hermit');
  if (configExists(dir)) {
    const config = readConfigRaw(dir);
    if (!isPlainObject(config) || (config.auth_mode != null && config.auth_mode !== 'login')) return;
  }
  try {
    fs.lstatSync(tokenFilePath(defaultConfigDir()));
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const env: Record<string, string> = {};
  for (const key of ['HOME', 'PATH', 'USER', 'LANG', 'TMPDIR', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (!env.HOME || !env.PATH) return;
  const r = spawnSync('claude', ['auth', 'status', '--json'], { env, encoding: 'utf8', timeout: 15000 });
  if (r.error || r.status !== 0) return;
  try {
    const auth = JSON.parse(r.stdout);
    if (auth.loggedIn !== true || auth.authMethod !== 'claude.ai' || auth.apiKeySource ||
        (auth.apiProvider != null && auth.apiProvider !== 'firstParty')) return;
    if (auth.loginExpiresAt != null && !(typeof auth.loginExpiresAt === 'string' &&
        Date.parse(auth.loginExpiresAt) > Date.now())) return;
    return env;
  } catch { return; }
}

function start(): Json {
  const existing = sessionId();
  if (existing === null) return { error: 'tmux_failed' };
  if (existing) {
    const pane = capturePane(existing);
    return { ...statusFromPane(pane), ...staleSettings(existing), url: pane.match(URL_RE)?.[0] ?? null, already_open: true };
  }

  const settings = settingsHash();
  if (!settings) return { status: 'refused', reason: 'helper_settings_missing' };
  const root = repoRoot();
  if (!root) return { status: 'refused', reason: 'git_root_missing' };
  const env = loginEnvironment();
  if (!env) return { status: 'refused', reason: 'login_required' };
  const r = sh('tmux', ['new-session', '-d', '-P', '-F', '#{session_id}', '-s', SESSION, '-c', root,
    '/usr/bin/env', '-i', 'TERM=screen-256color', ...Object.entries(env).map(([k, v]) => k + '=' + v),
    'claude', 'remote-control', '--spawn', 'worktree', '--no-create-session-in-dir', '--settings', SETTINGS_FILE],
    withoutProjectEnv(process.env, readProjectEnv(PROJECT)));
  const id = r.stdout.trim();
  if (r.status !== 0 || !/^\$\d+$/.test(id)) return { error: 'tmux_failed' };
  if (sh('tmux', ['set-option', '-t', id, SETTINGS_OPTION, settings]).status !== 0) {
    sh('tmux', ['kill-session', '-t', id]);
    return { error: 'tmux_failed' };
  }

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    Bun.sleepSync(POLL_MS);
    const current = sessionId();
    if (current === null) return { error: 'tmux_failed' };
    if (current !== id) return { error: 'server_exited' };
    const pane = capturePane(id);
    // Auth is the one failure worth naming: Remote Control rejects setup-token
    // installs outright, and no workaround exists on this side.
    if (LOGIN_RE.test(pane)) {
      sh('tmux', ['kill-session', '-t', id]);
      return { status: 'refused', reason: 'login_required' };
    }
    const url = pane.match(URL_RE);
    if (url || READY_RE.test(pane)) return { status: 'ready', url: url?.[0] ?? null };
  }

  // Leave this exact session running for inspection.
  return { error: 'ready_timeout' };
}

/**
 * cwds of every live process, for deciding whether a bridge worktree is still
 * in use. Returns null when no liveness signal can be obtained: gc then refuses
 * to delete rather than guessing.
 */
function liveCwds(): Set<string> | null {
  return process.platform === 'darwin' ? darwinLiveCwds() : procLiveCwds();
}

/** Linux and friends: read each process's cwd symlink out of procfs. */
function procLiveCwds(): Set<string> | null {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter(n => /^\d+$/.test(n));
  } catch {
    return null;
  }
  const cwds = new Set<string>();
  for (const pid of pids) {
    try { cwds.add(fs.readlinkSync(`/proc/${pid}/cwd`)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; // exited
      try {
        if (fs.statSync('/proc/' + pid).uid === process.getuid?.()) return null;
      } catch { return null; }
    }
  }
  return cwds.has(PROJECT) ? cwds : null;
}

/**
 * macOS has no procfs, so lsof is the supported way to read process cwds.
 * `-d cwd` restricts to the cwd descriptor and `-F pn` asks for machine-readable
 * output: one `p<pid>` line per process followed by its `n<path>`.
 *
 * Scope the scan to this user so a partial listing is a failure.
 */
function darwinLiveCwds(): Set<string> | null {
  let out: string;
  try {
    // Bounded: lsof walks every process on the box, so unlike the targeted git and
    // tmux calls elsewhere in this file it is worth a ceiling. -n/-P suppress the
    // hostname and port-name lookups that are the usual reason lsof stalls; they
    // do not affect the cwd paths this reads.
    const r = spawnSync('lsof', ['-n', '-P', '-a', '-u', String(process.getuid?.()), '-d', 'cwd', '-F', 'pn'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    // `error`/`signal` mean the listing is incomplete, not empty: spawnSync
    // returns whatever lsof had already buffered before the timeout kill. A
    // truncated set is worse than none: every process lsof had not reached yet
    // would read as dead and gc would sweep a live worktree.
    if (r.error || r.status !== 0) return null;
    out = r.stdout ?? '';
  } catch {
    return null;
  }
  if (!out.trim()) return null;
  const cwds = new Set<string>();
  for (const line of out.split('\n')) {
    if (line.startsWith('n')) cwds.add(line.slice(1));
  }
  return cwds.has(PROJECT) ? cwds : null;
}

function inUse(cwds: Set<string>, dir: string): boolean {
  for (const c of cwds) if (c === dir || c.startsWith(dir + path.sep)) return true;
  return false;
}

function bridgeWorktrees(root: string): Array<{ name: string; dir: string }> {
  const wtDir = path.join(root, '.claude', 'worktrees');
  try {
    // Directories only: a stray `bridge-*` file is not a worktree, and the
    // automatic sweep would otherwise fail to remove it on every single tick.
    return fs.readdirSync(wtDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith('bridge-'))
      .map(e => ({ name: e.name, dir: path.join(wtDir, e.name) }));
  } catch {
    return [];
  }
}

/**
 * The unattended sweep leaves worktrees younger than this alone.
 *
 * `git worktree add` finishes before the spawned session has chdir-ed into the
 * new worktree, and in that window the tree is clean and no process holds it —
 * both of gc's guards pass. That was harmless while gc only ran when the
 * operator asked for it; on a timer it means a tick can delete a phone spawn
 * that is still starting, along with its branch. Operator-invoked `cleanup`
 * sweeps everything: they run when the operator knows what is spawning.
 */
const AUTO_SWEEP_MIN_AGE_MS = 120_000;

/** Worktree age, from the `.git` file `git worktree add` writes once at creation. */
function worktreeAgeMs(dir: string): number {
  try {
    return Date.now() - fs.statSync(path.join(dir, '.git')).mtimeMs;
  } catch {
    return -Infinity; // Unknown age is not eligible for an unattended action.
  }
}

/**
 * Branch checked out in each worktree, by worktree path. Read rather than
 * derived: a worktree's directory name and its branch name are independent, so
 * guessing one from the other leaves stray branches behind.
 */
function worktreeBranches(root: string): Map<string, string> | undefined {
  const r = sh('git', ['-C', root, 'worktree', 'list', '--porcelain', '-z']);
  if (r.status !== 0) return undefined;
  const byPath = new Map<string, string>();
  let current = '';
  for (const field of r.stdout.split('\0')) {
    if (!field) current = '';
    else if (field.startsWith('worktree ')) current = field.slice(9);
    else if (field === 'locked' || field.startsWith('locked ') || field.startsWith('prunable')) {
      byPath.delete(current);
      current = '';
    }
    else if (current && field.startsWith('branch refs/heads/')) byPath.set(current, field.slice(18));
  }
  return byPath;
}

type SweepResult =
  | { removed: string[]; kept: string[]; failed: string[] }
  | { status: 'skip'; reason: 'liveness_unknown' | 'worktrees_unknown' };

function clean(dir: string): boolean {
  const r = sh('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain', '--untracked-files=all']);
  return r.status === 0 && !r.stdout.trim();
}

function noInitializedSubmodules(dir: string): boolean {
  // Git refuses non-forced removal of a worktree with a populated submodule.
  // '-' means uninitialized. On failure, leave the tree for manual inspection.
  const r = sh('git', ['--no-optional-locks', '-C', dir, 'submodule', 'status']);
  return r.status === 0 && r.stdout.split('\n').every(line => line === '' || line.startsWith('-'));
}

function oldEnoughForSweep(dir: string): boolean {
  return worktreeAgeMs(dir) >= AUTO_SWEEP_MIN_AGE_MS;
}

function precheck(): void {
  const root = repoRoot();
  const worktrees = root ? bridgeWorktrees(root) : [];
  const branches = root && worktrees.length ? worktreeBranches(root) : undefined;
  const eligible = branches ? worktrees.filter(({ dir }) => branches.has(dir) && oldEnoughForSweep(dir)) : [];
  const cwds = eligible.length ? liveCwds() : null;
  const candidate = cwds && eligible.some(({ dir }) => !inUse(cwds, dir) && clean(dir) && noInitializedSubmodules(dir));
  console.log(candidate ? 'WAKE' : 'SKIP');
}

/** Manual cleanup has no age cutoff; unattended cleanup does. */
function gc(auto = false): SweepResult {
  const result = { removed: [] as string[], kept: [] as string[], failed: [] as string[] };
  const root = repoRoot();
  if (!root) return { status: 'skip', reason: 'worktrees_unknown' };
  const worktrees = bridgeWorktrees(root);
  if (!worktrees.length) return result;

  const branches = worktreeBranches(root);
  if (!branches) return { status: 'skip', reason: 'worktrees_unknown' };
  const cwds = liveCwds();
  if (!cwds) return { status: 'skip', reason: 'liveness_unknown' };

  for (const { name, dir } of worktrees) {
    if (inUse(cwds, dir) || (auto && !oldEnoughForSweep(dir))) continue;
    // Leave detached and unregistered worktrees alone: there may be no ref
    // holding their commits. A failed status is not evidence of a clean tree.
    const branch = branches.get(dir);
    if (!branch || !clean(dir) || !noInitializedSubmodules(dir)) {
      result.kept.push(name);
      continue;
    }
    const ancestry = () => sh('git', ['-C', root, 'merge-base', '--is-ancestor', 'refs/heads/' + branch, 'HEAD']).status;
    const before = ancestry();
    if (before !== 0 && before !== 1) {
      result.kept.push(name);
      continue;
    }
    const currentCwds = liveCwds();
    if (!currentCwds || inUse(currentCwds, dir)) { result.kept.push(name); continue; }
    // Never force removal: Git is the final guard against edits made since
    // the precheck or status call.
    if (sh('git', ['-C', root, 'worktree', 'remove', dir]).status !== 0) {
      result.failed.push(name);
      continue;
    }
    // Require ancestry from the Git root's HEAD, even when a branch upstream
    // would otherwise let branch -d drop the local ref.
    if (before === 0 && ancestry() === 0) {
      sh('git', ['-C', root, 'branch', '-d', '--', branch]);
    }
    result.removed.push(name);
  }
  return result;
}

function stop(): Json {
  const id = sessionId();
  if (id === null) return { error: 'tmux_failed' };
  if (id && sh('tmux', ['kill-session', '-t', id]).status !== 0) return { error: 'tmux_failed' };
  return { status: id ? 'closed' : 'down' };
}

function emit(out: Json): void {
  console.log(JSON.stringify(out));
  if ('error' in out) process.exitCode = 1;
}

if (process.argv.length !== 3) emit({ error: 'usage' });
else switch (process.argv[2]) {
  case 'start': emit(start()); break;
  case 'stop': emit(stop()); break;
  case 'status': emit(status()); break;
  case 'cleanup':
  case 'gc': emit(gc()); break;
  case 'precheck': precheck(); break;
  case 'sweep': emit(gc(true)); break;
  default: emit({ error: 'usage' });
}
