// Helpers and git wrappers for keeping an agent's files in its own repository (scripts/backup.ts).
//
// Nothing here does I/O at import time, and nothing here spawns backup.ts: the watchdog
// owns the nightly trigger. A backup never runs pull, fetch, rebase, merge, reset --hard,
// push --force or --no-verify: it must not rewrite the live folder, and a remote that has
// moved on is the operator's call.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { latestFires } from './cron';
import { validateCronSchedule } from '../validate-config';
import { lockHeld } from './lockfile';
import { scanCredentials, scanWith } from './sanitize';
import { memoryLocation, transcriptPathKey } from './cc-compat';
import { readJson, snakeToken } from './cli';
import { claudeStateFile, defaultConfigDir } from './setup-token';
import { writeFileAtomic } from './md-write';

export type Json = any;

const MINUTE_MS = 60_000;
// Same 24h scan bound as lib/routines/due.ts: a cursor older than this is
// intentionally abandoned rather than re-walked every tick (no catch-up).
const WINDOW_MS = 24 * 60 * 60 * 1000;

export const TOO_LARGE_BYTES = 10 * 1024 * 1024;

/** What an agent is known to write, from its folder's root. In a folder it shares, nothing else is looked at. */
const OWN_PATHS = [
  '.hermit', '.claude', 'CLAUDE.md', '.gitignore', '.worktreeinclude', '.mcp.json',
  'Dockerfile.hermit', 'docker-compose.hermit.yml', 'docker-compose.override.yml', 'docker-entrypoint.hermit.sh',
];

export function ownPaths(root: string): string[] {
  return [...OWN_PATHS, ...fs.readdirSync(root).filter(name => /^docker-.+\.hermit-local\.sh$/.test(name))];
}

/** Claude Code's own state file, which holds its sign-in and the keys of MCP servers, and the copies it makes of it. */
const CLAUDE_STATE_RE = /^\.claude\.json(?![a-z0-9])/i;

// Refusal screen, not a secret boundary — see docs/backup.md. Filename shapes
// only: `*TOKEN*`-style content globs were removed from deny-patterns.json as
// trivially bypassable and noisy, and the same reasoning applies here.
export const SECRET_NAME_RES: RegExp[] = [
  /^\.env$/,
  /^\.env\..+$/,
  /\.pem$/,
  /\.key$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)/,
  /\.(?:p12|pfx|jks|keystore|ppk)$/i,
  /^\.?credentials(?:\.json)?$/i,
  /^(?:token|client_secret.*|service[-_]?account.*)\.json$/i,
  /^\.(?:npmrc|netrc|pypirc|pgpass|git-credentials)$/,
  CLAUDE_STATE_RE,
];

// Shapes nothing but a credential has. `key = <long text>` is left out: ordinary code is full of it.
const SECRET_TEXT: [RegExp, string][] = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/, 'private key'],
  [/\b(?:gh[ousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50})/, 'github token'],
  [/\bglpat-[A-Za-z0-9_-]{20}/, 'gitlab token'],
  [/\bxapp-\d-[A-Za-z0-9-]{20}/, 'slack token'],
  [/\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20}/, 'openai key'],
  [/\b[sr]k_live_[A-Za-z0-9]{20}/, 'stripe key'],
  [/\bAIza[A-Za-z0-9_-]{35}/, 'google key'],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{33}/, 'telegram token'],
];

/** Installs and caches: each is made again by the command that made it. In neither Git nor the private copy, whatever .gitignore says. */
export const LEFTOVER_DIRS = ['node_modules', '.venv', 'venv', '__pycache__', '.cache', '.pytest_cache', '.mypy_cache', '.ruff_cache'];

// Machine-local settings: each carries an `env` block or is rendered from one, so
// its content is free-form and the credential patterns cannot be relied on.
const LOCAL_SETTINGS = [
  '.claude/settings.local.json',
  '.hermit/claude-settings.json',
];
// Helper checkouts, each with its own copy of local files. Their commits already
// live in the repo.
export const WORKTREES = '.claude/worktrees';
// Live state. A worktree or an older commit that carried it would stand in for the running agent's own.
export const STATE = '.hermit/state';
const LOCAL_FOLDERS: Record<string, string> = { [path.posix.basename(WORKTREES)]: 'worktree', [path.posix.basename(STATE)]: 'live-state' };
/** Never tracked by a backup, whatever .gitignore says. */
const LOCAL_ONLY = [...LOCAL_SETTINGS, WORKTREES, STATE];

/** What Claude Code's config folder may not put in Git when it is inside the agent's, and why: every chat, and its state file. */
function claudeFiles(root: string): Record<string, string> {
  const inside = (file: string) => {
    const rel = path.relative(fs.realpathSync(root), file).split(path.sep).join('/');
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  };
  const out: Record<string, string> = {};
  try {
    const dir = inside(fs.realpathSync(defaultConfigDir()));
    if (dir) Object.assign(out, { [`${dir}/projects`]: 'chat-history', [`${dir}/history.jsonl`]: 'chat-history' });
  } catch { /* no config folder */ }
  for (const folder of [path.dirname(claudeStateFile()), path.join(defaultConfigDir(), 'backups')]) {
    try {
      const dir = fs.realpathSync(folder);
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        if (!CLAUDE_STATE_RE.test(name) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
        // One that is a link has its content under another name.
        for (const rel of [inside(file), inside(fs.realpathSync(file))]) if (rel) out[rel] = 'claude-state';
      }
    } catch { /* no such folder */ }
  }
  return out;
}

/**
 * LOCAL_ONLY plus the names git sees when `.claude` or `.hermit` links to another folder
 * inside the project, or when a local-only folder is itself such a link. A settings file that
 * is itself a link may point at an ordinary project file, which stays tracked.
 */
function localOnlyPaths(root: string, rels = [...LOCAL_ONLY, ...Object.keys(claudeFiles(root))]): string[] {
  const out = new Set(rels);
  const add = (abs: string) => {
    const real = path.relative(fs.realpathSync(root), abs);
    if (real && !real.startsWith('..')) out.add(real.split(path.sep).join('/'));
  };
  for (const rel of rels) {
    try {
      const file = path.join(root, rel);
      add(path.join(fs.realpathSync(path.dirname(file)), path.basename(rel)));
      if (fs.statSync(file).isDirectory()) add(fs.realpathSync(file));
    } catch { /* absent */ }
  }
  return [...out];
}

// Lock takeover markers and atomic-write temps are suffixed, not prefixed
// (`.foo.lock.steal.<ino>.<mtime>`, `<file>.<pid>.tmp`), so both match on the tail.
const TRANSIENT_RE = /\.lock$|\.lock\.|\.(?:tmp|swp|pyc)$|^\.DS_Store$/;
const REPORT_COPY_RE = /(?:^|\/)\.hermit\/helper-reports\/(?:[a-z0-9]{10}\.files|\.staging-[^/]+)\//;

export interface RefusedPath { path: string; reason: string; }

/** The repository inside `root` that holds `rel`, or null. Git names files in there one by one when the outer one tracks any of them. */
export function nestedRepo(root: string, rel: string): string | null {
  for (let dir = rel.replace(/\/$/, ''); dir && dir !== '.'; dir = path.posix.dirname(dir)) {
    // A link to a repository is just a link.
    if (fs.existsSync(path.join(root, dir, '.git')) && !fs.lstatSync(path.join(root, dir)).isSymbolicLink()) return dir;
  }
  return null;
}

/** Refusal screen over candidate paths (repo-root-relative, POSIX separators). */
export function scanRefusedPaths(root: string, relPaths: string[]): RefusedPath[] {
  const out: RefusedPath[] = [];
  const claude = claudeFiles(root);
  const localOnly = localOnlyPaths(root, [...LOCAL_ONLY, ...Object.keys(claude)]);
  const folders = new Set<string>();
  // One entry for a whole folder: each refusal becomes a git argument.
  const refuseFolder = (folder: string, reason: string) => {
    if (!folders.has(folder)) out.push({ path: folder, reason });
    folders.add(folder);
  };
  for (const rel of relPaths) {
    const local = localOnly.find(p => rel === p || rel.startsWith(`${p}/`));
    // Only a folder holds more paths; under another name it is what a linked one points to.
    const folder = local && (claude[local] ?? LOCAL_FOLDERS[path.posix.basename(local)] ?? (rel === local ? undefined : 'live-state'));
    if (folder) { refuseFolder(local, folder); continue; }
    if (local) { out.push({ path: rel, reason: 'local-settings' }); continue; }
    // Not UTF-8: the decoded name opens no file, so its content cannot be checked.
    if (rel.includes('\uFFFD')) { out.push({ path: rel, reason: 'unreadable-name' }); continue; }
    const repo = nestedRepo(root, rel);
    if (repo) { refuseFolder(repo, 'nested-repo'); continue; }
    const segments = rel.split('/');
    const install = segments.slice(0, -1).findIndex(name => LEFTOVER_DIRS.includes(name));
    if (install >= 0) { refuseFolder(segments.slice(0, install + 1).join('/'), 'dependencies'); continue; }
    const base = segments[segments.length - 1] ?? '';
    if (segments.includes('.claude.local')) { out.push({ path: rel, reason: 'secret-filename' }); continue; }
    if (REPORT_COPY_RE.test(rel)) { out.push({ path: rel, reason: 'report-attachment' }); continue; }
    if (TRANSIENT_RE.test(base)) { out.push({ path: rel, reason: 'transient' }); continue; }
    if (SECRET_NAME_RES.some(re => re.test(base))) { out.push({ path: rel, reason: 'secret-filename' }); continue; }

    let stat: fs.Stats;
    try { stat = fs.statSync(path.join(root, rel)); } catch { continue; }
    if (stat.isDirectory()) continue; // a link to a folder
    if (stat.size > TOO_LARGE_BYTES) { out.push({ path: rel, reason: 'too-large' }); continue; }
    try {
      const text = fs.readFileSync(path.join(root, rel), 'utf-8');
      const hit = scanCredentials(text) ?? scanWith(SECRET_TEXT, text);
      if (hit) out.push({ path: rel, reason: `credential-marker (${hit})` });
    } catch { /* unreadable or binary — nothing to scan */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Remotes
// ---------------------------------------------------------------------------

/** Comparable identity for a remote, so two spellings of one repo match. */
export function normalizeRemote(url: string): string | null {
  const raw = (url ?? '').trim();
  if (!raw) return null;
  const strip = (s: string) => s.replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase();
  let m = raw.match(/^git@([^:]+):(.+)$/);
  if (m) return strip(`${m[1]}/${m[2]}`);
  m = raw.match(/^ssh:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/);
  if (m) return strip(`${m[1]}/${m[2]}`);
  m = raw.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/);
  if (m) return strip(`${m[1]}/${m[2]}`);
  if (raw.startsWith('file://')) return strip(raw.slice('file://'.length));
  if (path.isAbsolute(raw)) return strip(raw);
  return null;
}

export const INVALID_REMOTE = 'backup.remote: use http://, https://, git@host:path, ssh://, file:// or an absolute path';

export interface PushTarget { url: string; kind: 'https' | 'local'; }

/**
 * The URL the backup pushes to. SSH forms convert to https because the hermit
 * Docker image ships git without an ssh client; local paths and file:// are kept
 * verbatim and push without a credential helper.
 */
export function toPushUrl(url: string | null | undefined): PushTarget | null {
  const raw = (url ?? '').trim();
  if (!raw) return null;
  let m = raw.match(/^git@([^:]+):(.+)$/);
  if (m) return { url: `https://${m[1]}/${m[2]}`, kind: 'https' };
  m = raw.match(/^ssh:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/);
  if (m) return { url: `https://${m[1]}/${m[2]}`, kind: 'https' };
  if (/^https?:\/\//.test(raw)) return { url: raw, kind: 'https' };
  if (raw.startsWith('file://')) return { url: raw, kind: 'local' };
  if (path.isAbsolute(raw)) return { url: raw, kind: 'local' };
  return null;
}

/** Folders under `root`, at any depth, that are their own git repos. */
export function childRepoDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (!e.isDirectory() || e.name === '.git' || LEFTOVER_DIRS.includes(e.name) || childRel === WORKTREES || childRel === STATE) continue;
      const childAbs = path.join(dir, e.name);
      if (fs.existsSync(path.join(childAbs, '.git'))) found.push(childRel);
      walk(childAbs, childRel);
    }
  };
  walk(root, '');
  return found;
}

/** Remotes the backup must never push to: the enclosing project repo and any child repo. */
export function hostRepoRemotes(root: string): Set<string> {
  const out = new Set<string>();
  const remotesOf = (dir: string) => git(dir, ['remote', '-v']).stdout.split('\n')
    .map(line => normalizeRemote(line.match(/\t(.*) \((?:fetch|push)\)/)?.[1] ?? '')).filter(remote => remote !== null);
  const collect = (dir: string) => { for (const remote of remotesOf(dir)) out.add(remote); };
  const parent = path.dirname(root);
  if (parent !== root) {
    const top = git(parent, ['rev-parse', '--show-toplevel']);
    if (top.ok && top.stdout.trim()) collect(top.stdout.trim());
  }
  for (const rel of childRepoDirs(root)) collect(path.join(root, rel));
  // The agent's own repository may already have the remote it is backed up to.
  for (const remote of remotesOf(root)) out.delete(remote);
  return out;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

export interface GitResult { ok: boolean; stdout: string; stderr: string; }

/**
 * Never throws. safe.directory covers the Docker bind-mount uid mismatch. `killGroup` is for
 * calls that hold no lock: at the timeout, Git and every filter or hook it started are killed.
 */
export function git(repoDir: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; killGroup?: boolean; input?: string } = {}): GitResult {
  try {
    const res = spawnSync('git', ['-C', repoDir, '-c', `safe.directory=${repoDir}`, ...args], {
      encoding: 'utf-8',
      timeout: opts.timeoutMs ?? 60_000,
      ...(opts.killGroup ? { killSignal: 'SIGKILL', detached: true } : {}),
      env: opts.env,
      input: opts.input,
      // The default stops at 1 MB, less than the status of a large folder.
      maxBuffer: Infinity,
    });
    if (opts.killGroup && (res.error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT' && res.pid > 0) {
      try { process.kill(-res.pid, 'SIGKILL'); } catch { /* nothing it started is left */ }
    }
    return { ok: res.status === 0, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  } catch (e: any) {
    return { ok: false, stdout: '', stderr: String(e?.message ?? e) };
  }
}

/** What an agent whose `backup.folder` is `shared` is told, by the upgrade and by the doctor. */
export const SHARED_FOLDER_NOTICE = 'This agent works in a folder that is also a project (`backup.folder` is `shared`). That is deprecated: everything works as before, and a later release removes it. Give the agent its own folder: https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#move-an-agent-out-of-a-project';

export type RepoState = 'own' | 'shared' | 'undecided' | 'inside_project' | 'no_git';

/** Whose repository the agent's folder is in. Only `backup.folder` makes it the agent's own: a project can track anything. */
export function repoState(root: string, folder: unknown): RepoState {
  // Any owner: git calls a parent repository of another user "not a repository".
  const top = git(root, ['-c', 'safe.directory=*', 'rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) return 'no_git';
  if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(root)) return 'inside_project';
  return folder === 'agent' ? 'own' : folder === 'shared' ? 'shared' : 'undecided';
}

/**
 * `root`'s local-only paths in the index, in git's quoted form: decoding raw names would
 * corrupt any that is not UTF-8.
 */
export function trackedLocalOnly(root: string, rels?: string[]): GitResult {
  return git(root, ['-c', 'core.quotePath=true', '--literal-pathspecs', 'ls-files', '--', ...localOnlyPaths(root, rels)]);
}

/**
 * Drop those paths from the index and leave the files on disk. Not `git rm --cached`: that
 * silently skips entries outside a sparse checkout.
 */
export function untrackLocalOnly(root: string, rels?: string[]): GitResult {
  const tracked = trackedLocalOnly(root, rels);
  if (!tracked.ok || !tracked.stdout) return tracked;
  return git(root, ['update-index', '--force-remove', '--stdin'], { input: tracked.stdout });
}

/** Paths git would add, new or changed. A nested repository comes as its folder, or file by file when some are tracked here. */
export function changedPaths(root: string, only: string[] = []): string[] {
  const res = git(root, ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--', ...only]);
  // Taken for an empty list, a failure would let everything past the screen.
  if (!res.ok) throw new Error(res.stderr || 'git status failed');
  // A deletion has no content to scan, and is left out only where a repository of its own took the file over.
  return res.stdout.split('\0').filter(entry => /[AMT?]/.test(entry.slice(0, 2)) || nestedRepo(root, entry.slice(3))).map(entry => entry.slice(3));
}

export function identity(agentName: string): [key: string, value: string][] {
  const name = (agentName || 'hermit').replace(/[^\p{L}\p{M}\p{N}_ .-]\p{M}*/gu, '') || 'hermit';
  return [['user.name', name], ['user.email', `${name.replace(/\s+/g, '-')}@hermit.local`]];
}

export function identityArgs(agentName: string): string[] {
  return [...identity(agentName).flatMap(([key, value]) => ['-c', `${key}=${value}`]), '-c', 'commit.gpgsign=false'];
}

/**
 * The token reaches git through the child's environment, expanded by `sh` inside
 * the helper — never on argv (visible in `ps`), never written to disk. The empty
 * first helper resets any host-configured helper so ours is the only one asked
 * and no host keychain is handed the token to persist.
 */
export const CRED_HELPER_ARGS = [
  '-c', 'credential.helper=',
  '-c', 'credential.helper=!f() { echo username=x-access-token; echo "password=$HERMIT_BACKUP_TOKEN"; }; f',
  '-c', 'core.askPass=',
];

export function pushEnv(token: string): NodeJS.ProcessEnv {
  return { ...process.env, HERMIT_BACKUP_TOKEN: token, GIT_TERMINAL_PROMPT: '0' };
}

/**
 * Host schedulers (systemd user timer, launchd, cron) carry a bare PATH-only
 * environment, so the project-root .env — the same file compose already loads —
 * is the fallback that makes host installs behave like Docker ones.
 */
export function resolveToken(root: string): string | null {
  const fromEnv = process.env.HERMIT_BACKUP_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  let content = '';
  try { content = fs.readFileSync(path.join(root, '.env'), 'utf-8'); } catch { return null; }
  for (let line of content.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length).trim();
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() !== 'HERMIT_BACKUP_TOKEN') continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value || null;
  }
  return null;
}

/** A tree the backup must not commit into. Returns the reason, or null. */
export function treeUnsafe(repoDir: string): string | null {
  const head = git(repoDir, ['symbolic-ref', '-q', 'HEAD']);
  if (!head.ok) return 'detached HEAD';
  const dir = git(repoDir, ['rev-parse', '--git-dir']);
  if (!dir.ok) return 'not a git repository';
  const gitDir = path.resolve(repoDir, dir.stdout.trim());
  if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge in progress';
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
    return 'rebase in progress';
  }
  return null;
}

export function currentBranch(repoDir: string): string | null {
  const res = git(repoDir, ['symbolic-ref', '--short', 'HEAD']);
  return res.ok ? res.stdout.trim() || null : null;
}

// ---------------------------------------------------------------------------
// Paths and state
// ---------------------------------------------------------------------------

export function schedulePath(hermitDir: string): string {
  return path.join(hermitDir, 'state', 'backup-schedule.json');
}

export function statusPath(hermitDir: string): string {
  return path.join(hermitDir, 'state', 'backup-status.json');
}

export function lockPath(hermitDir: string): string {
  return path.join(hermitDir, 'state', '.backup.lock');
}

// writeFileAtomic is per-PID tmp + rename: a shared tmp name lets two writers
// truncate the same fd and publish a zero-length file (lib/runtime.ts explains
// the same reasoning).
function writeJsonAtomic(p: string, data: Json): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  writeFileAtomic(p, JSON.stringify(data, null, 2) + '\n');
}

export const readBackupSchedule = (hermitDir: string): Json | null => readJson(schedulePath(hermitDir));
export const writeBackupSchedule = (hermitDir: string, data: Json): void => writeJsonAtomic(schedulePath(hermitDir), data);
export const readBackupStatus = (hermitDir: string): Json | null => readJson(statusPath(hermitDir));
export const writeBackupStatus = (hermitDir: string, data: Json): void => writeJsonAtomic(statusPath(hermitDir), data);

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

function floorToMinute(d: Date): Date {
  return new Date(Math.floor(d.getTime() / MINUTE_MS) * MINUTE_MS);
}

/**
 * The second-most-recent scheduled minute at or before `now` — the doctor's
 * "two windows missed" threshold. Null when the schedule fires less often than
 * maxBackMinutes covers.
 */
export function secondMostRecentMatch(
  schedule: string, tz: string | null, now: Date, maxBackMinutes = 8 * 1440,
): Date | null {
  const end = floorToMinute(now);
  const fires = latestFires(schedule, tz, new Date(end.getTime() - maxBackMinutes * MINUTE_MS), end, 2);
  return fires.length === 2 ? fires[0] : null;
}

/**
 * Is a backup due now? Sole writer of state/backup-schedule.json.
 *
 * At-most-once, like lib/routines/due.ts: the cursor is consumed here, before the
 * detached run starts, so a failed spawn loses that occurrence and waits for the
 * next window. The doctor surfaces two missed windows, which is the recovery path
 * — a spawn-confirmation handshake would break parity with the routine scheduler.
 */
export function evaluateBackupDue(config: Json, hermitDir: string, now: Date): boolean {
  const backup = config?.backup;
  if (!backup || backup.enabled !== true || typeof backup.schedule !== 'string') return false;
  // Before the lock check and cursor init: an invalid schedule leaves backup state untouched.
  if (validateCronSchedule(backup.schedule)) return false;

  // A live run still holds the lock: defer without consuming, so its window is
  // not silently spent while it works. This is the primary mutual-exclusion gate;
  // the lock itself is the backstop (an old mtime is reclaimable even alive).
  if (lockHeld(lockPath(hermitDir), Infinity)) return false;

  const tz: string | null = typeof config?.timezone === 'string' ? config.timezone : null;
  const nowMinute = floorToMinute(now);
  const entry = readBackupSchedule(hermitDir);
  const raw = entry && typeof entry.last_consumed_mark === 'string' ? new Date(entry.last_consumed_mark) : null;
  // The cursor moves on every tick, so only this count tells the doctor of runs that started and recorded nothing.
  const fired = entry?.fired ?? 0;

  if (!raw || isNaN(raw.getTime()) || raw.getTime() > nowMinute.getTime()) {
    // Missing, corrupt, or future (clock skew): initialize to now, fire nothing.
    writeBackupSchedule(hermitDir, { version: 1, last_consumed_mark: nowMinute.toISOString() });
    return false;
  }

  const windowFloor = new Date(nowMinute.getTime() - WINDOW_MS);
  const from = raw.getTime() < windowFloor.getTime() ? windowFloor : raw;
  const latest = latestFires(backup.schedule, tz, from, nowMinute, 1)[0] ?? null;

  if (!latest) {
    if (raw.getTime() < nowMinute.getTime()) {
      writeBackupSchedule(hermitDir, { version: 1, last_consumed_mark: nowMinute.toISOString(), fired });
    }
    return false;
  }
  writeBackupSchedule(hermitDir, { version: 1, last_consumed_mark: latest.toISOString(), fired: fired + 1 });
  return true;
}

// ---------------------------------------------------------------------------
// Copying
// ---------------------------------------------------------------------------

/**
 * Mirror the CC-owned auto-memory into the backed-up tree. It lives outside every
 * workspace (`<configDir>/projects/<key>/`), so a repo-only backup would miss the
 * most valuable state.
 */
// Modification times are kept, so the private copy can link what did not change.
export function syncMemoryMirror(hermitDir: string, configDir: string, root: string, include: string[]): void {
  const src = path.join(configDir, 'projects', transcriptPathKey(root));
  const dest = path.join(hermitDir, 'memory-mirror');
  const location = memoryLocation(path.join(root, '.hermit'), configDir);
  // Git already carries a folder a lab chose inside the agent's, and one outside may hold other projects' notes.
  // A missing source says nothing about the saved copy, which may then be the only one left.
  const memSrc = location.kind === 'default' && fs.existsSync(location.dir) ? location.dir : null;
  const transcripts = include.includes('transcripts');
  // Only the link goes, never what it leads to.
  if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(dest);
  for (const name of fs.existsSync(dest) ? fs.readdirSync(dest) : []) {
    // A folder in here that Claude Code itself uses is no copy.
    if (`${location.dir}/`.startsWith(`${path.join(dest, name)}/`)) continue;
    const replaced = name === 'memory' ? memSrc !== null : !transcripts || fs.existsSync(src);
    if (replaced) fs.rmSync(path.join(dest, name), { recursive: true, force: true });
  }
  if (memSrc) {
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(memSrc, path.join(dest, 'memory'), { recursive: true, dereference: false, preserveTimestamps: true });
  }
  if (transcripts && fs.existsSync(src)) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const copy = path.join(dest, entry.name);
        fs.copyFileSync(path.join(src, entry.name), copy);
        const { atime, mtime } = fs.statSync(path.join(src, entry.name));
        fs.utimesSync(copy, atime, mtime);
      }
    }
  }
}

/**
 * On an agent's first start in a clone, put the saved memory where Claude Code reads it.
 * Only into its default folder, and never over memory that is already there.
 */
export function restoreMemoryMirror(hermitDir: string, configDir: string, config: Json): boolean {
  const location = memoryLocation(hermitDir, configDir);
  const saved = path.join(hermitDir, 'memory-mirror', 'memory');
  // One that is there but cannot be read is an error, not an empty one.
  const files = (folder: string) => fs.existsSync(folder) ? fs.readdirSync(folder).length : 0;
  if (config?.backup?.folder !== 'agent' || location.kind !== 'default'
    || !fs.lstatSync(saved, { throwIfNoEntry: false })?.isDirectory() || !files(saved) || files(location.dir)) return false;
  // Complete before it is visible, so an interrupted start tries again.
  const tmp = `${location.dir}.restoring`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.cpSync(saved, tmp, { recursive: true, dereference: false, preserveTimestamps: true });
  fs.renameSync(tmp, location.dir);
  return true;
}

// ---------------------------------------------------------------------------
// .gitignore
// ---------------------------------------------------------------------------

// Ignored by the template until agents got their own repository. Now saved in Git.
const NOW_COMMITTED = new Set([
  '.hermit/config.json', '.hermit/TASKS.md', '.hermit/compiled/', '.hermit/INSTRUCTIONS.md', '.hermit/resident-prompt.md',
  '.hermit/helper-prompt.md', '.hermit/HEARTBEAT.md', '.hermit/knowledge-schema.md', '.hermit/dashboard-render.ts',
]);

const NEVER_COMMITTED = [
  '.claude.local/', '.claude/scheduled_tasks.lock', '.env', '.env.*', ...LOCAL_SETTINGS, `${WORKTREES}/`, `${STATE}/`,
  ...LEFTOVER_DIRS.map(name => `${name}/`), '*.pyc', '*.tmp', '*.swp', '.DS_Store',
];
const HEADER = '# hermitd';
// The header an earlier version wrote in its place.
const OLD_HEADER = '# .hermit state is tracked here (backup: workspace mode)';

/**
 * Bring .gitignore in line with an agent that has its own repository. A file with no hermitd
 * lines gets the template. In any other, the lab's own lines stay, byte for byte: only the
 * lines for files that are now saved go, and only never-committed lines and leftovers are added.
 * A linked file is left alone, since other projects may share it; the screen still refuses the paths.
 */
export function writeGitignore(root: string, template: string): void {
  const target = path.join(root, '.gitignore');
  // latin1 maps each byte to one character, so a kept rule is written back unchanged.
  // Lines are decoded as UTF-8 only to compare them.
  let text = '';
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return;
    text = fs.readFileSync(target, 'latin1');
  } catch (e: any) {
    // Git treats a file it cannot read as having no rules, so going on would save what it ignores.
    if (e?.code !== 'ENOENT') throw e;
  }
  const ruleOf = (line: string) => Buffer.from(line, 'latin1').toString('utf-8').replace(/^\uFEFF/, '').trim();
  let lines = text.split('\n');
  if (lines.some(line => /^(?:#\s*)?\/?\.hermit(?:\/|\s|$)/.test(ruleOf(line)) || ruleOf(line) === HEADER)) {
    lines = lines.filter(line => !NOW_COMMITTED.has(ruleOf(line))).map(line => ruleOf(line) === OLD_HEADER ? HEADER : line);
  } else {
    lines = [...lines, ...template.trim().split('\n')];
  }
  const present = new Set(lines.map(ruleOf));
  const repos = childRepoDirs(root).filter((dir, _, all) => !(present.has('/projects/') && dir.startsWith('projects/'))
    && !all.some(outer => dir.startsWith(`${outer}/`)));
  const missing = [...NEVER_COMMITTED, ...repos.map(dir => `${dir}/`)].filter(line => !present.has(line));
  while (missing.length && lines.at(-1)?.trim() === '') lines.pop();
  lines.push(...missing.map(line => Buffer.from(line).toString('latin1')));
  const out = lines.join('\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
  if (out !== text) writeFileAtomic(target, Buffer.from(out, 'latin1'));
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/** The `run`/`status` stdout object: a bounded digest of the last run. */
export function statusDigest(status: Json): Json {
  if (!status) return { status: 'none', reason: 'no_run_recorded' };
  const refused = Array.isArray(status.refused) ? status.refused : [];
  return {
    result: snakeToken(status.last_result ?? 'unknown'),
    last_attempt_at: status.last_attempt_at ?? null,
    last_success_at: status.last_success_at ?? null,
    snapshot_at: status.snapshot_at ?? null,
    push: status.push ?? 'disabled',
    ...(status.last_push_error ? { push_error: status.last_push_error } : {}),
    ...(refused.length ? { refused: refused.length, first_refused: { path: refused[0].path, reason: snakeToken(refused[0].reason) } } : {}),
    ...(status.copy_skipped?.length ? { copy_skipped: status.copy_skipped.length, first_copy_skipped: status.copy_skipped[0] } : {}),
    ...(status.copy_too_large?.length ? { copy_too_large: status.copy_too_large.length, first_copy_too_large: status.copy_too_large[0] } : {}),
    ...(status.copy_low_disk ? { copy_low_disk: true } : {}),
    ...(status.state_untracked_at ? { state_untracked_at: status.state_untracked_at } : {}),
    ...(status.last_error ? { last_error: status.last_error } : {}),
  };
}
