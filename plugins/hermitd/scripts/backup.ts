#!/usr/bin/env bun
/**
 * Keeps the agent's files in its own Git repository, and a private local copy of its state
 * and secrets. Model-free by design: the watchdog's step 0e spawns `run` detached when the
 * cron says a window is due, so a backup costs no tokens and keeps working when the session
 * is rate-limited, wedged, or logged out. The doctor's `backup` check is the only path back
 * into a model turn.
 *
 *   bun scripts/backup.ts run       # private copy, commit (+push); prints the run's digest object
 *   bun scripts/backup.ts adopt     # make this folder the agent's own repository
 *   bun scripts/backup.ts status    # print the last run's digest object
 *
 * All exit 0 whatever the backup's own result (a failed run is a recorded result, not a
 * script failure); only a crash prints {"error"} and exits 1.
 *
 * What this never does: pull, fetch, rebase, merge, reset --hard, force-push, --no-verify, or
 * rewrite the repo's remote config. A backup that mutates the live tree is a new failure
 * class; divergence is reported for the operator to resolve.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireLock, releaseLock } from './lib/lockfile';
import { readConfigOrNull, readConfigRaw, readSettledConfig, agentNameFromConfig } from './lib/config-read';
import { readRuntimeJson } from './lib/runtime';
import { flagValue, isHelp, printJson, printUsage, exitError, readJson, snakeToken } from './lib/cli';
import { writeFileAtomic } from './lib/md-write';
import { defaultConfigDir } from './lib/setup-token';
import { safe } from './lib/sanitize';
import { utcISOStamp } from './lib/time';
import {
  CRED_HELPER_ARGS,
  STATE,
  type Json,
  type RefusedPath,
  changedPaths,
  childRepoDirs,
  currentBranch,
  git,
  hostRepoRemotes,
  identity,
  identityArgs,
  lockPath,
  normalizeRemote,
  pushEnv,
  readBackupStatus,
  repoState,
  resolveToken,
  scanRefusedPaths,
  statusDigest,
  syncMemoryMirror,
  toPushUrl,
  trackedLocalOnly,
  treeUnsafe,
  untrackLocalOnly,
  writeBackupStatus,
  writeGitignore,
} from './lib/backup';
import { syncSettingsMirror } from './lib/settings-mirror';
import { mirrorDir, takeSnapshot } from './lib/snapshot';

const HERMIT_DIR = '.hermit';
const CONFIG = `${HERMIT_DIR}/config.json`;
// A first push of a repo carrying raw/ binaries can run for many minutes; the lock
// window has to clear that, because lockfile treats an old mtime as stale even when
// the holder is alive. Mutual exclusion proper is evaluateBackupDue's lockHeld gate.
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const PUSH_TIMEOUT_MS = 120_000;
const REFUSED_CAP = 50;

const GITIGNORE_TEMPLATE = path.join(import.meta.dir, '..', 'state-templates', 'GITIGNORE-APPEND.txt');

/** The agent's folder, its state folder and the Claude config folder every verb works on. */
interface Agent { hermitDir: string; root: string; configDir: string }

/**
 * The watchdog spawns us before it adopts the session's stamped config dir, and a
 * host timer carries none at all, so resolve it here or the memory and the private
 * copy land under the wrong key.
 */
function resolveAgent(): Agent {
  const hermitDir = path.resolve(HERMIT_DIR);
  const runtime = readRuntimeJson();
  if (runtime && typeof runtime.config_dir === 'string' && runtime.config_dir) {
    process.env.CLAUDE_CONFIG_DIR = runtime.config_dir;
  }
  return { hermitDir, root: fs.realpathSync(path.resolve(hermitDir, '..')), configDir: defaultConfigDir() };
}

function nowStamp(): string { return utcISOStamp(); }

// ---------------------------------------------------------------------------
// Shared by run and adopt
// ---------------------------------------------------------------------------

/** A clone has no state folder yet. */
function lock(hermitDir: string): boolean {
  const file = lockPath(hermitDir);
  if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file));
  return acquireLock(file, LOCK_STALE_MS);
}

function beginStatus(hermitDir: string): Json {
  const status: Json = { ...readBackupStatus(hermitDir), version: 1, last_attempt_at: nowStamp(), last_error: null };
  status.first_attempt_at ??= status.last_attempt_at;
  return status;
}

function fail(status: Json, result: string, message: string): false {
  status.last_result = result;
  status.last_error = message;
  return false;
}

/** The private copy. Records its outcome in `status`; false when there is no new copy. */
function privateCopy({ root, configDir }: Agent, status: Json): boolean {
  const copy = takeSnapshot(root, configDir);
  if ('error' in copy) return fail(status, 'error', `private copy failed: ${safe(copy.error).slice(0, 200)}`);
  status.snapshot_at = copy.at;
  status.copy_skipped = copy.skipped.slice(0, REFUSED_CAP);
  return true;
}

/** Saving the deletion of config.json would make this no longer the agent's own repository. */
function hasConfig(root: string, status: Json): boolean {
  return readConfigOrNull(path.join(root, HERMIT_DIR)) !== null
    || fail(status, 'no-config', `${CONFIG} is missing or is not valid JSON`);
}

/** Why nothing may be committed now, or true. */
function canCommit(root: string, status: Json): boolean {
  if (!hasConfig(root, status)) return false;
  const unsafe = treeUnsafe(root);
  if (unsafe) return fail(status, 'unsafe-tree', unsafe);
  // Never fold an operator's staged work into a backup commit: `git commit` takes
  // the whole index, not just what we added.
  if (hasStaged(root)) {
    return fail(status, 'dirty-index', 'index has staged changes; commit or unstage them first');
  }
  return true;
}

const hasStaged = (root: string): boolean => !git(root, ['diff', '--cached', '--quiet']).ok;
const tracksState = (root: string): boolean => Boolean(trackedLocalOnly(root, [STATE]).stdout);

/**
 * Commit what changed in the agent's own repository. The caller holds the lock and has
 * checked canCommit. On failure the index goes back to HEAD, which it equalled before:
 * left staged, every later night would stop at `dirty-index`.
 */
function commitChanges({ hermitDir, root, configDir }: Agent, config: Json, status: Json, subject: string): boolean {
  const undo = (message: string): false => {
    git(root, ['reset', '-q']);
    return fail(status, 'error', safe(message).slice(0, 200));
  };
  const commit = (...messages: string[]): boolean => {
    // A repo hook can reject it. Recorded, never bypassed: --no-verify is exactly
    // what the hardened profile denies, and a backup is not the place to win
    // that argument.
    const res = git(root, [...identityArgs(agentNameFromConfig(config)), 'commit', '-q', ...messages.flatMap(m => ['-m', m])]);
    if (!res.ok) return undo(res.stderr || res.stdout || 'commit failed');
    status.last_result = 'committed';
    status.last_commit = git(root, ['rev-parse', 'HEAD']).stdout.trim() || null;
    status.last_commit_at = nowStamp();
    return true;
  };
  status.last_result = 'nothing-to-commit';

  if (tracksState(root)) {
    const res = untrackLocalOnly(root, [STATE]);
    if (!res.ok) return undo(res.stderr || 'untracking live state failed');
    if (!commit('Stop keeping live state in Git', [
      `${STATE}/ stays on disk and is no longer tracked.`,
      'Do not revert this commit or check out an earlier version of the whole folder: both',
      'overwrite or delete the live state.',
    ].join('\n'))) return false;
    status.state_untracked_at ??= nowStamp();
  }

  syncMemoryMirror(hermitDir, configDir, root, config?.backup?.include ?? []);
  syncSettingsMirror(path.join(root, HERMIT_DIR), root);

  const { candidates, newIn } = changedPaths(root);
  const refused: RefusedPath[] = scanRefusedPaths(root, candidates);
  for (const rel of childRepoDirs(root)) {
    if (!refused.some(r => r.path === rel)) refused.push({ path: rel, reason: 'nested-repo' });
  }
  status.refused = refused.slice(0, REFUSED_CAP);

  // `-u .` reaches every tracked file, deleted ones included; a new file is added only in
  // the agent's own paths.
  // A name that is not UTF-8 lost bytes in decoding, so a wildcard stands in for them.
  const excludes = refused.map(r => r.path.includes('\uFFFD')
    ? `:(exclude)${r.path.replace(/[\\*?[]/g, '\\$&').replace(/\uFFFD+/g, '*')}`
    : `:(exclude,literal)${r.path}`);
  const adds = [['-u', '--', '.'], ...(newIn.length ? [['-A', '--', ...newIn.map(p => `:(literal)${p}`)]] : [])]
    .map(args => git(root, ['add', '--ignore-errors', ...args, ...excludes]));
  // An add that staged nothing *and* failed is a silent no-backup: reporting
  // it as nothing-to-commit would keep doctor green.
  const failed = adds.find(res => !res.ok);
  if (failed && !hasStaged(root)) return undo(failed.stderr || 'git add failed');

  // After the add, so it also drops a file written since the scan and a tracked copy
  // that an exclude above kept.
  const untracked = untrackLocalOnly(root);
  if (!untracked.ok) return undo(untracked.stderr || 'untracking local files failed');

  return !hasStaged(root) || commit(subject);
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

function doRun(agent: Agent, message: string | undefined): Json {
  const { hermitDir, root } = agent;
  const config = readSettledConfig(hermitDir);
  if (config?.backup?.enabled !== true) return { status: 'skip', reason: 'turned_off' };
  const repo = repoState(root);
  if (message !== undefined && repo !== 'own') return { status: 'skip', reason: repo };
  if (!lock(hermitDir)) return { status: 'skip', reason: 'locked' };

  const before = readBackupStatus(hermitDir);
  const status = beginStatus(hermitDir);
  try {
    if (message !== undefined) {
      if (canCommit(root, status) && (!tracksState(root) || privateCopy(agent, status))) {
        commitChanges(agent, config, status, message);
      }
      // The nightly run's own result stays what doctor reads.
      const { snapshot_at, copy_skipped, state_untracked_at, last_commit, last_commit_at } = status;
      writeBackupStatus(hermitDir, { ...before, version: 1, snapshot_at, copy_skipped, state_untracked_at, last_commit, last_commit_at });
      return statusDigest(status);
    }

    status.last_result = 'copied';
    const copied = privateCopy(agent, status);
    const copyError = status.last_error;
    // Untracking live state without a fresh copy of it is the one commit that must wait.
    if (repo === 'own' && (copied || !tracksState(root)) && canCommit(root, status)
      && commitChanges(agent, config, status, `Save the agent's files ${nowStamp().slice(0, 16)}Z`)) {
      doPush(root, config.backup, status);
      if (copied && ['disabled', 'ok'].includes(status.push)) status.last_success_at = nowStamp();
    }
    if (repo !== 'own' && copied) status.last_success_at = nowStamp();
    status.last_error ??= copyError;
  } catch (e: any) {
    fail(status, 'error', safe(e?.message ?? e).slice(0, 200));
  } finally {
    releaseLock(lockPath(hermitDir));
  }
  writeBackupStatus(hermitDir, status);
  return statusDigest(status);
}

function failPush(status: Json, message: string): void {
  status.push = 'failed';
  status.consecutive_push_failures = (status.consecutive_push_failures ?? 0) + 1;
  status.last_push_error = message;
}

function doPush(root: string, backup: Json, status: Json): void {
  if (!backup.remote || backup.push !== true) {
    status.push = 'disabled';
    return;
  }
  const target = toPushUrl(backup.remote);
  if (!target) {
    failPush(status, `unusable remote "${safe(backup.remote)}"`);
    return;
  }
  if (hostRepoRemotes(root).has(normalizeRemote(backup.remote) ?? '')) {
    failPush(status, 'backup.remote belongs to a project repository; use a private repository of its own');
    return;
  }
  const branch = currentBranch(root);
  if (!branch) {
    failPush(status, 'no current branch');
    return;
  }
  const refspec = `HEAD:refs/heads/${branch}`;

  let res;
  if (target.kind === 'local') {
    res = git(root, ['push', '--porcelain', target.url, refspec], { timeoutMs: PUSH_TIMEOUT_MS });
  } else {
    const token = resolveToken(root);
    if (!token) {
      failPush(status, 'no token (HERMIT_BACKUP_TOKEN, GH_TOKEN, or .env)');
      return;
    }
    res = git(root, [...CRED_HELPER_ARGS, 'push', '--porcelain', target.url, refspec],
      { env: pushEnv(token), timeoutMs: PUSH_TIMEOUT_MS });
  }

  if (res.ok) {
    status.push = 'ok';
    status.last_push_at = nowStamp();
    status.consecutive_push_failures = 0;
    status.last_push_error = null;
    return;
  }
  const combined = `${res.stdout}\n${res.stderr}`;
  status.consecutive_push_failures = (status.consecutive_push_failures ?? 0) + 1;
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(combined)) {
    // Deliberately terminal: reconciling means pulling or forcing, and a backup
    // job must do neither to a live workspace.
    status.push = 'diverged';
    status.last_push_error = 'remote has commits this agent lacks: reconcile manually (docs/backup.md)';
  } else {
    status.push = 'failed';
    status.last_push_error = safe(res.stderr).slice(0, 200) || 'push failed';
  }
}

// ---------------------------------------------------------------------------
// adopt
// ---------------------------------------------------------------------------

// The lines component-privacy.ts wrote while this folder was not the agent's own repository.
const HIDDEN_COMPONENT_RE = /^\.claude\/(?:skills\/[^/]+\/|agents\/[^/]+\.md)$/;

/** Let git see the agent's own skills again. Returns the paths that were hidden. */
function unhideComponents(root: string): string[] {
  const file = path.resolve(root, git(root, ['rev-parse', '--git-path', 'info/exclude']).stdout.trim());
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf-8').split('\n');
  const hidden = lines.filter(line => HIDDEN_COMPONENT_RE.test(line.trim()));
  if (hidden.length) writeFileAtomic(file, lines.filter(line => !hidden.includes(line)).join('\n'));
  return hidden.map(line => line.trim());
}

/** A helper's worktree starts from the last local commit, not the last pushed one. */
function setWorktreeBase(root: string): void {
  const file = path.join(root, '.claude', 'settings.json');
  const local = readJson(path.join(root, '.claude', 'settings.local.json'));
  const settings = fs.existsSync(file) ? readJson(file) : {};
  if (!settings || settings.worktree?.baseRef || local?.worktree?.baseRef) return;
  settings.worktree = { ...settings.worktree, baseRef: 'head' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Through a link, so a shared file stays shared.
  writeFileAtomic(fs.existsSync(file) ? fs.realpathSync(file) : file, JSON.stringify(settings, null, 2) + '\n');
}

/** Upgrade only: settings an older version wrote that nobody chose, or that no longer exist. */
function dropOldSettings(hermitDir: string): void {
  const file = path.join(hermitDir, 'config.json');
  const backup = readConfigRaw(hermitDir)?.backup;
  if (!backup) return;
  const unset = (key: string) => {
    const res = spawnSync(process.execPath, [path.join(import.meta.dir, 'settings-edit.ts'), file, 'unset', key], { encoding: 'utf-8' });
    if (res.status !== 0) throw new Error(`could not remove ${key}: ${safe(res.stdout).slice(0, 200)}`);
  };
  if ('mode' in backup) unset('backup.mode');
  // An old setup template wrote `false`. After a run or with a remote, someone turned it off.
  if (backup.enabled === false && !backup.remote && !readBackupStatus(hermitDir)) unset('backup.enabled');
}

function doAdopt(agent: Agent, ifTracked: boolean): Json {
  const { hermitDir, root } = agent;
  if (ifTracked) dropOldSettings(hermitDir);
  const config = readSettledConfig(hermitDir);
  const repo = repoState(root);
  if (ifTracked && config?.backup?.enabled !== true) return { status: 'skipped', reason: 'turned_off' };
  if (!ifTracked && repo === 'inside_project') return { status: 'skipped', reason: repo };
  if (!lock(hermitDir)) return { status: 'waiting', reason: 'locked' };

  const status = beginStatus(hermitDir);
  const waiting = (reason: string, detail = status.last_error) => {
    status.last_result ??= 'error';
    status.last_error = detail;
    return { status: 'waiting', reason, detail };
  };
  try {
    if (ifTracked && repo !== 'own') {
      if (!privateCopy(agent, status)) return waiting('private_copy_failed');
      status.last_result = 'copied';
      status.last_success_at = nowStamp();
      return { status: 'skipped', reason: repo, snapshot_at: status.snapshot_at };
    }
    if (!(repo === 'no_git' ? hasConfig(root, status) : canCommit(root, status))) return waiting(snakeToken(status.last_result));
    if (scanRefusedPaths(root, [CONFIG]).length) {
      return waiting('config_has_credential', `${CONFIG} holds what looks like a credential; move it to .env`);
    }
    if (!privateCopy(agent, status)) return waiting('private_copy_failed');

    if (repo === 'no_git') {
      const init = git(root, ['init', '-q', '-b', 'main']);
      if (!init.ok) return waiting('git_init_failed', safe(init.stderr).slice(0, 200));
    }
    writeGitignore(root, fs.readFileSync(GITIGNORE_TEMPLATE, 'utf-8'));
    const unhidden = unhideComponents(root);
    // For the commits the agent or an operator makes here by hand.
    for (const [key, value] of identity(agentNameFromConfig(config))) {
      if (!git(root, ['config', key]).stdout.trim()) git(root, ['config', key, value]);
    }
    setWorktreeBase(root);

    if (!commitChanges(agent, config, status, "Save the agent's files")) return waiting('commit_failed');
    if (repoState(root) !== 'own') {
      const rule = git(root, ['check-ignore', '-v', '--', CONFIG]).stdout.trim();
      return waiting('config_ignored', `${CONFIG} is still ignored: ${safe(rule).slice(0, 200)}`);
    }
    status.last_success_at = nowStamp();
    return {
      status: status.last_result === 'committed' ? 'adopted' : 'unchanged',
      ...(status.last_result === 'committed' ? { commit: status.last_commit } : {}),
      ...(unhidden.length ? { unhidden } : {}),
      ...(status.refused.length ? { refused: status.refused } : {}),
    };
  } catch (e: any) {
    return waiting('error', safe(e?.message ?? e).slice(0, 200));
  } finally {
    writeBackupStatus(hermitDir, status);
    releaseLock(lockPath(hermitDir));
  }
}

// ---------------------------------------------------------------------------

function doStatus({ hermitDir, root, configDir }: Agent): Json {
  // Names only: config.json is committed, so whoever says yes to that should know them.
  const config = readSettledConfig(hermitDir);
  const envNames = Object.keys(config?.env ?? {});
  const oldMirror = mirrorDir(configDir, root);
  return {
    ...statusDigest(readBackupStatus(hermitDir)),
    enabled: config?.backup?.enabled === true,
    repo: repoState(root),
    ...(envNames.length ? { env_names: envNames } : {}),
    ...(fs.existsSync(path.join(oldMirror, '.git')) ? { old_mirror: oldMirror } : {}),
  };
}

const USAGE = [
  'backup [run]   private copy, then commit the agent\'s files, and push them when a remote is set',
  "backup run --message '<text>'   commit the agent's files now, with this subject",
  'backup adopt [--if-tracked]   make this folder the agent\'s own Git repository; with the flag, only bring one that already is up to date',
  'backup status   the last backup',
];

function main(): void {
  const args = process.argv.slice(2);
  if (args.some(isHelp)) { printUsage(USAGE); return; }
  const verb = args[0] ?? 'run';
  if (verb === 'run') {
    const message = flagValue(args, '--message');
    if (args.includes('--message') && !message?.trim()) exitError();
    printJson(doRun(resolveAgent(), message));
  } else if (verb === 'adopt') printJson(doAdopt(resolveAgent(), args.includes('--if-tracked')));
  else if (verb === 'status') printJson(doStatus(resolveAgent()));
  else exitError();
}

if (import.meta.main) {
  try { main(); } catch (e: any) {
    printJson({ error: `backup_failed:${safe(e?.message ?? e)}` });
    process.exit(1);
  }
}
