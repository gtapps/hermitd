#!/usr/bin/env bun
/**
 * Keeps the agent's files in its own Git repository, and a private local copy of its state
 * and secrets. Model-free by design: the watchdog's step 0e spawns `run` detached when the
 * cron says a window is due, so a backup costs no tokens and keeps working when the session
 * is rate-limited, wedged, or logged out. The doctor's `backup` check is the only path back
 * into a model turn.
 *
 *   bun scripts/backup.ts run       # private copy, commit (+push); prints the run's digest object
 *   bun scripts/backup.ts adopt     # prepare the repository of a folder saved as the agent's own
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
import { isDeepStrictEqual } from 'node:util';
import { acquireLock, releaseLock } from './lib/lockfile';
import { readConfigOrNull, readConfigRaw, readSettledConfig, agentNameFromConfig } from './lib/config-read';
import { readRuntimeJson } from './lib/runtime';
import { flagValue, isHelp, printJson, printUsage, exitError, readJson, snakeToken } from './lib/cli';
import { writeFileAtomic } from './lib/md-write';
import { defaultConfigDir } from './lib/setup-token';
import { maskUrlLogins, safe } from './lib/sanitize';
import { utcISOStamp } from './lib/time';
import {
  CRED_HELPER_ARGS,
  INVALID_REMOTE,
  STATE,
  type Json,
  type RefusedPath,
  changedPaths,
  currentBranch,
  git,
  hostRepoRemotes,
  identity,
  identityArgs,
  lockPath,
  nestedRepo,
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
import { memoryLocation, memoryNotSaved } from './lib/cc-compat';
import { allowProjectServers, mcpScope, writeSettings } from './lib/project-servers';
import { syncSettingsMirror } from './lib/settings-mirror';
import { latestSnapshot, mirrorDir, takeSnapshot } from './lib/snapshot';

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
function privateCopy({ root, configDir }: Agent, config: Json, status: Json): boolean {
  const copy = takeSnapshot(root, configDir, { whole: config.backup.folder === 'agent' });
  if ('error' in copy) return fail(status, 'error', `private copy failed: ${safe(copy.error).slice(0, 200)}`);
  status.snapshot_at = copy.at;
  status.copy_skipped = copy.skipped.slice(0, REFUSED_CAP);
  status.copy_too_large = copy.tooLarge.slice(0, REFUSED_CAP);
  status.copy_low_disk = copy.lowDisk;
  return true;
}

/** A repository saved without its config.json could not be cloned as an agent. */
function hasConfig(root: string, status: Json): boolean {
  return readConfigOrNull(path.join(root, HERMIT_DIR)) !== null
    || fail(status, 'no-config', `${CONFIG} is missing or is not valid JSON`);
}

/** Why nothing may be committed now, or true. */
function canCommit(root: string, status: Json, stagedIsFine = false): boolean {
  if (!hasConfig(root, status)) return false;
  const unsafe = treeUnsafe(root);
  if (unsafe) return fail(status, 'unsafe-tree', unsafe);
  // Never fold an operator's staged work into a backup commit: `git commit` takes
  // the whole index, not just what we added.
  if (!stagedIsFine && hasStaged(root)) {
    return fail(status, 'dirty-index', 'index has staged changes; commit or unstage them first');
  }
  return true;
}

const hasStaged = (root: string): boolean => !git(root, ['diff', '--cached', '--quiet']).ok;
const tracksState = (root: string): boolean => Boolean(trackedLocalOnly(root, [STATE]).stdout);

function commitArgs(config: Json, message: string[]): string[] {
  return [...identityArgs(agentNameFromConfig(config)), 'commit', '-q', ...message.flatMap(m => ['-m', m])];
}

function committed(root: string, status: Json): true {
  status.last_result = 'committed';
  status.last_commit = git(root, ['rev-parse', 'HEAD']).stdout.trim() || null;
  status.last_commit_at = nowStamp();
  return true;
}

// A name that is not UTF-8 lost bytes in decoding, so a wildcard stands in for them.
const excludes = (refused: RefusedPath[]): string[] => refused.map(r => r.path.includes('\uFFFD')
  ? `:(exclude)${r.path.replace(/[\\*?[]/g, '\\$&').replace(/\uFFFD+/g, '*')}`
  : `:(exclude,literal)${r.path}`);

/**
 * Commit only `paths`. What someone staged elsewhere stays staged, and every other change stays as it is.
 */
function commitPaths(root: string, config: Json, status: Json, subject: string, paths: string[]): boolean {
  // Put back when nothing is committed: someone may have staged another version of these paths.
  const index = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index']).stdout.trim());
  const before = fs.existsSync(index) ? fs.readFileSync(index) : null;
  const notCommitted = (message?: string): boolean => {
    if (before) writeFileAtomic(index, before);
    else fs.rmSync(index, { force: true });
    return message === undefined || fail(status, 'error', message);
  };
  status.last_result = 'nothing-to-commit';
  const refused = scanRefusedPaths(root, changedPaths(root, paths));
  for (const rel of paths) {
    // git would take a path in a nested repository for that whole repository.
    const repo = nestedRepo(root, rel);
    if (repo) return fail(status, 'error', `${rel} is in ${repo}, a repository of its own: commit it there`);
  }
  status.refused = refused.slice(0, REFUSED_CAP);
  const specs = ['--', ...paths.map(rel => `:(literal)${rel}`), ...excludes(refused)];
  const added = git(root, ['add', '-A', '--ignore-errors', ...specs]);
  // An ignored path fails the add and the others are still staged: save those, and say what git said.
  if (!added.ok) status.last_error = safe(added.stderr || 'git add failed').slice(0, 200);
  const { ok, stdout: input, stderr } = git(root, ['diff', '--cached', '--name-only', '--no-renames', '-z', ...specs]);
  if (!input) return notCommitted(ok ? status.last_error ?? undefined : safe(stderr || 'git diff failed').slice(0, 200));
  const listed = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const res = git(root, ['--literal-pathspecs', ...commitArgs(config, [subject]), ...listed], { input });
  if (res.ok) return committed(root, status);
  return notCommitted(safe(res.stderr || res.stdout || 'commit failed').slice(0, 200));
}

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
    const res = git(root, commitArgs(config, messages));
    return res.ok ? committed(root, status) : undo(res.stderr || res.stdout || 'commit failed');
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

  const refused = scanRefusedPaths(root, changedPaths(root));
  status.refused = refused.slice(0, REFUSED_CAP);

  const added = git(root, ['add', '-A', '--ignore-errors', '--', '.', ...excludes(refused)]);
  // An add that staged nothing *and* failed is a silent no-backup: reporting
  // it as nothing-to-commit would keep doctor green.
  if (!added.ok && !hasStaged(root)) return undo(added.stderr || 'git add failed');

  // After the add, so it also drops a file written since the scan and a tracked copy
  // that an exclude above kept.
  const untracked = untrackLocalOnly(root);
  if (!untracked.ok) return undo(untracked.stderr || 'untracking local files failed');

  return !hasStaged(root) || commit(subject);
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

/** `paths`: what to commit, from the root; all of the folder when empty. */
function doRun(agent: Agent, message: string | undefined, paths: string[]): Json {
  const { hermitDir, root } = agent;
  const config = readSettledConfig(hermitDir);
  if (config?.backup?.enabled !== true) return { status: 'skip', reason: 'turned_off' };
  const repo = repoState(root, config.backup.folder);
  const own = repo === 'own';
  if (!lock(hermitDir)) return { status: 'skip', reason: 'locked' };

  const before = readBackupStatus(hermitDir);
  const status = beginStatus(hermitDir);
  try {
    status.last_result = 'copied';
    // A save of a few paths is quick enough to follow every change worth undoing.
    const named = own && paths.length > 0;
    const copied = !named && privateCopy(agent, config, status);
    const copyError = status.last_error;
    // Untracking live state without a fresh copy of it is the one commit that must wait.
    const saved = own && (named || copied || !tracksState(root)) && canCommit(root, status, named)
      && (named ? commitPaths(root, config, status, message!, paths)
        : commitChanges(agent, config, status, message ?? `Save the agent's files ${nowStamp().slice(0, 16)}Z`));
    // Without its settings nobody can tell whose folder this is: a failure, not a folder with a copy only.
    const known = own || hasConfig(root, status);
    status.last_error ??= copyError;
    if (message === undefined) {
      if (saved) doPush(root, config.backup, status);
      if (!own) Object.assign(status, { push: 'disabled', consecutive_push_failures: 0, last_push_error: null });
      if (copied && known && (!own || (saved && ['disabled', 'ok'].includes(status.push)))) status.last_success_at = nowStamp();
    }
  } catch (e: any) {
    fail(status, 'error', safe(e?.message ?? e).slice(0, 200));
  } finally {
    releaseLock(lockPath(hermitDir));
  }
  if (message === undefined) writeBackupStatus(hermitDir, status);
  else {
    // The nightly run's own result stays what doctor reads.
    const { snapshot_at, copy_skipped, copy_too_large, copy_low_disk, state_untracked_at, last_commit, last_commit_at } = status;
    writeBackupStatus(hermitDir, { ...before, version: 1, snapshot_at, copy_skipped, copy_too_large, copy_low_disk, state_untracked_at, last_commit, last_commit_at });
  }
  return { ...statusDigest(status), repo };
}

function failPush(status: Json, message: string): void {
  status.push = 'failed';
  status.consecutive_push_failures = (status.consecutive_push_failures ?? 0) + 1;
  status.last_push_error = message;
}

/** The remote of the old separate copy, which must not get the whole folder because someone says whose folder this is. */
const isMirrorRemote = (backup: Json): boolean => Boolean(backup?.remote) && backup.mode === 'mirror';

function doPush(root: string, backup: Json, status: Json): void {
  if (!backup.remote || backup.push !== true) {
    status.push = 'disabled';
    return;
  }
  if (isMirrorRemote(backup)) {
    failPush(status, 'backup.remote belongs to the old separate copy; unset it or set a new empty one, then unset backup.mode');
    return;
  }
  const target = toPushUrl(backup.remote);
  if (!target) {
    failPush(status, INVALID_REMOTE);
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
    status.last_push_error = safe(maskUrlLogins(res.stderr)).slice(0, 200) || 'push failed';
  }
}

// ---------------------------------------------------------------------------
// adopt
// ---------------------------------------------------------------------------

// The lines an earlier version wrote while it kept the agent's own skills out of a project's Git.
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

/** Whether the whole folder is the agent's, with or without a repository yet. */
const ownsFolder = (root: string, config: Json, repo = repoState(root, config?.backup?.folder)): boolean => config?.backup?.folder === 'agent' && repo !== 'inside_project';

/**
 * Helpers started in the agent's own folder edit it directly. One that asks for a worktree
 * starts from the last local commit, not the last pushed one. A value someone set stays.
 */
function setHelperDefaults(root: string): void {
  const file = path.join(root, '.claude', 'settings.json');
  const local = readJson(path.join(root, '.claude', 'settings.local.json'));
  const settings = fs.existsSync(file) ? readJson(file) : {};
  if (!settings) return;
  const missing = Object.entries({ baseRef: 'head', bgIsolation: 'none' })
    .filter(([key]) => !settings.worktree?.[key] && !local?.worktree?.[key]);
  if (!missing.length) return;
  settings.worktree = { ...settings.worktree, ...Object.fromEntries(missing) };
  writeSettings(file, settings);
}

/** What the upgrade report says about the agent's MCP servers. Names only: an entry can hold a key. */
function serversNote({ status, reason, kept_false, servers_kept_off: off }: Json): string {
  if (reason) return 'MCP servers added from chat still stay on this machine only, because `.mcp.json` or one of the settings files is not valid JSON. Repair it, then run `.hermit/bin/hermitd-run backup project-servers`.';
  return [
    kept_false ? '`enableAllProjectMcpServers` is set to false and was left so. An MCP server added from chat stays on this machine only, and a move or a restore loses it.'
      : 'An MCP server added from chat is now saved in `.mcp.json` with the agent, so a backup, a restore and a move keep it. The ones added before still work and are saved on this machine only. To move one, ask the agent to remove it and add it again. If it needs a key, a person first puts the key in `.env` on the host and restarts the agent.',
    off?.length ? `These servers in \`.mcp.json\` stay off, because nobody approved them or someone refused them: ${off.map((name: string) => `\`${safe(name).slice(0, 80)}\``).join(', ')}. To turn one on, take its name out of \`disabledMcpjsonServers\` in every settings file that has it: \`.claude/settings.json\`, \`.claude/settings.local.json\`, \`.hermit/claude-settings.json\` and Claude Code's own \`settings.json\` for the user.${kept_false ? ' Then add it to \`enabledMcpjsonServers\` in \`.claude/settings.json\`, or the next start stops at a question about it.' : ''}` : '',
  ].filter(Boolean).join(' ');
}

/** Upgrade only: setup does this in `doAdopt`. Also when backups are off, because a server in `.mcp.json` stays in the folder anyway. */
function doProjectServers({ hermitDir, root, configDir }: Agent): Json {
  if (!ownsFolder(root, readSettledConfig(hermitDir))) return { status: 'skipped', reason: 'not_own_folder' };
  const result = allowProjectServers(root, configDir);
  return { ...result, note: serversNote(result) };
}

/** Upgrade only: carry over what someone chose in an older version, and drop what nobody chose or no longer exists. */
function doCarryOver({ hermitDir, root }: Agent): Json {
  const file = path.join(hermitDir, 'config.json');
  const backup = readConfigRaw(hermitDir)?.backup;
  if (!backup) return { status: 'unchanged' };
  let status = 'unchanged';
  const edit = (...args: string[]) => {
    const res = spawnSync(process.execPath, [path.join(import.meta.dir, 'settings-edit.ts'), file, ...args], { encoding: 'utf-8' });
    if (res.status !== 0) throw new Error(`could not ${args.join(' ')}: ${safe(res.stdout).slice(0, 200)}`);
    status = 'changed';
  };
  // Kept until someone says whose folder it is: with no mode, this would read as `workspace` on the next try.
  // With a remote, kept until that is settled: it holds the old separate copy, and doPush goes by this.
  if (backup.mode === 'mirror' && (backup.remote || (backup.enabled === true && !backup.folder))) return { status };
  if (backup.enabled === true && !backup.folder) {
    // `true` was only ever someone's choice, and it committed this whole folder each night.
    if (repoState(root, 'agent') === 'own') edit('set', 'backup.folder', 'agent');
  }
  // An old setup template wrote `false`, always beside this mode. Alone, after a run or with a remote, someone turned it off.
  // The status keeps the block as found, because going back puts it in the config again. A run of the older version adds `mode`, so someone had turned it on there.
  const before = readBackupStatus(hermitDir);
  if (backup.enabled === false && backup.mode === 'workspace' && !backup.remote && (!before || (!before.mode && isDeepStrictEqual(before.template_backup, backup)))) {
    writeBackupStatus(hermitDir, { ...before, version: 1, template_backup: backup });
    edit('unset', 'backup.enabled');
  }
  if ('mode' in backup) edit('unset', 'backup.mode');
  return { status };
}

/** What the upgrade report says for a `waiting` reason. Never the detail: it can hold what a Git hook printed. */
const WAITING_WHY: Record<string, string> = {
  dirty_index: 'some changes are staged in its Git repository. Commit or unstage them',
  unsafe_tree: 'its Git repository has a merge or rebase in progress, or no branch checked out. Finish that',
  no_config: `\`${CONFIG}\` is missing or is not valid JSON. Repair it`,
  config_has_credential: `\`${CONFIG}\` holds what looks like a credential. Move it to \`.env\``,
  config_ignored: `a Git ignore rule still hides \`${CONFIG}\`. Remove that rule`,
  private_copy_failed: 'the private copy could not be made. `backup status` shows the error',
};

/** `upgrade`: a folder that is not the agent's own gets its private copy, where setup has nothing to do. */
function doAdopt(agent: Agent, upgrade: boolean): Json {
  const { hermitDir, root } = agent;
  const config = readSettledConfig(hermitDir);
  const repo = repoState(root, config?.backup?.folder);
  if (upgrade && config?.backup?.enabled !== true) return { status: 'skipped', reason: 'turned_off' };
  const ours = ownsFolder(root, config, repo);
  if (!ours && !upgrade) return { status: 'skipped', reason: repo };
  // `blocked` fails the upgrade step, so the operator is asked to retry it.
  if (!lock(hermitDir)) return { status: upgrade ? 'blocked' : 'waiting', reason: 'locked' };

  const status = beginStatus(hermitDir);
  const waiting = (reason: string, detail = status.last_error) => {
    status.last_result ??= 'error';
    status.last_error = detail;
    if (!upgrade) return { status: 'waiting', reason, detail };
    // The step counts as done, so that this never holds up the upgrade. The report is where the operator reads it.
    const what = reason.startsWith('config_') ? "The agent's settings are not saved in Git yet" : "The agent's files are not all saved yet";
    const next = ours
      ? 'Once that is fixed, ask the agent to run `backup adopt`. The nightly backup alone does not finish this setup.'
      : 'The nightly backup tries again.';
    return { status: 'waiting', reason, detail, note: `${what}: ${WAITING_WHY[reason] ?? 'Git or the disk returned an error. `backup status` shows it'}. ${next}` };
  };
  try {
    if (!ours) {
      if (!privateCopy(agent, config, status)) return waiting('private_copy_failed');
      status.last_result = 'copied';
      status.push = 'disabled';
      status.last_success_at = nowStamp();
      return { status: 'skipped', reason: repo, snapshot_at: status.snapshot_at };
    }
    if (!(repo === 'no_git' ? hasConfig(root, status) : canCommit(root, status))) return waiting(snakeToken(status.last_result));
    if (scanRefusedPaths(root, [CONFIG]).length) {
      return waiting('config_has_credential', `${CONFIG} holds what looks like a credential; move it to .env`);
    }
    if (!privateCopy(agent, config, status)) return waiting('private_copy_failed');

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
    setHelperDefaults(root);
    // An upgrade has a step of its own, which reports what stays off.
    const servers = upgrade ? {} : allowProjectServers(root, agent.configDir);

    if (!commitChanges(agent, config, status, "Save the agent's files")) return waiting('commit_failed');
    if (!git(root, ['ls-files', '--', CONFIG]).stdout) {
      const rule = git(root, ['check-ignore', '-v', '--', CONFIG]).stdout.trim();
      return waiting('config_ignored', `${CONFIG} is still ignored: ${safe(rule).slice(0, 200)}`);
    }
    status.last_success_at = nowStamp();
    return {
      status: status.last_result === 'committed' ? 'adopted' : 'unchanged',
      ...(status.last_result === 'committed' ? { commit: status.last_commit } : {}),
      ...(unhidden.length ? { unhidden } : {}),
      ...(servers.servers_kept_off ? { servers_kept_off: servers.servers_kept_off } : {}),
      ...(servers.reason ? { servers_not_allowed: servers.reason } : {}),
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
  const repo = repoState(root, config?.backup?.folder);
  const newest = latestSnapshot(configDir, root);
  const notSaved = memoryNotSaved(memoryLocation(path.join(root, HERMIT_DIR), configDir));
  return {
    ...statusDigest(readBackupStatus(hermitDir)),
    enabled: config?.backup?.enabled === true,
    repo,
    ...(notSaved ? { memory_not_saved: notSaved } : {}),
    mcp_scope: mcpScope(root, configDir, ownsFolder(root, config, repo)),
    ...(newest ? { newest_copy: newest } : {}),
    undo: `${repo === 'own' ? 'Find the change with `git log -p -- <file>`, or, when it was not saved apart, by comparing' : 'Find the change by comparing'} the file with older copies beside newest_copy. `
      + 'Take back only that change with Edit, and settings in config.json with settings-edit, so that every later or unsaved edit stays. '
      + 'Never check out, reset or copy back a whole folder, or a whole file that changed since. '
      + 'When two changes cannot be told apart, say so and ask what should stay. Then save the file and say what went back and what stayed.',
    ...(config?.backup?.remote && repo !== 'own' ? { remote_not_pushed: true } : {}),
    ...(isMirrorRemote(config?.backup) ? { mirror_remote: true } : {}),
    ...(envNames.length ? { env_names: envNames } : {}),
    ...(fs.existsSync(path.join(oldMirror, '.git')) ? { old_mirror: oldMirror } : {}),
  };
}

const USAGE = [
  'backup [run]   private copy, then commit the agent\'s folder, and push it when a remote is set',
  "backup run --message '<text>' [--] [<path>...]   commit only these paths now, with this subject; without paths, a private copy and the whole folder",
  'backup adopt [--upgrade]   prepare the Git repository of a folder saved as the agent\'s own (backup.folder); with the flag, any other folder gets a private copy',
  'backup carry-over   upgrade only: bring settings of an older version up to date',
  'backup project-servers   upgrade only: approve the MCP servers in the .mcp.json of a folder that is the agent\'s own',
  'backup status   the last backup, whose folder this is and where the newest private copy is',
];

/** A named path as git knows it, or null when it is outside the agent's folder. */
function fromRoot(root: string, name: string): string | null {
  const abs = path.resolve(name);
  let real = abs;
  try { real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { /* its folder is gone: a deletion */ }
  const rel = path.relative(root, real).split(path.sep).join('/');
  return rel === '..' || rel.startsWith('../') ? null : rel || '.';
}

export function main(): void {
  const args = process.argv.slice(2);
  if (args.some(isHelp)) { printUsage(USAGE); return; }
  const verb = args[0] ?? 'run';
  if (verb === 'run') {
    const at = args.indexOf('--');
    const options = args.slice(1, at < 0 ? undefined : at);
    const message = flagValue(options, '--message');
    if (options.includes('--message') && !message?.trim()) exitError();
    const names = options.filter((arg, i) => arg !== '--message' && options[i - 1] !== '--message');
    // Dropped in silence, a mistyped name would save the whole folder.
    if (names.some(arg => arg.startsWith('-'))) exitError();
    if (at >= 0) names.push(...args.slice(at + 1));
    if (names.length && message === undefined) exitError();
    const agent = resolveAgent();
    const paths = names.map(name => fromRoot(agent.root, name));
    if (paths.includes(null)) printJson({ status: 'skip', reason: 'outside_the_folder' });
    else printJson(doRun(agent, message, paths as string[]));
  } else if (verb === 'adopt') printJson(doAdopt(resolveAgent(), args.includes('--upgrade')));
  else if (verb === 'carry-over') printJson(doCarryOver(resolveAgent()));
  else if (verb === 'project-servers') printJson(doProjectServers(resolveAgent()));
  else if (verb === 'status') printJson(doStatus(resolveAgent()));
  else exitError();
}

if (import.meta.main) {
  try { main(); } catch (e: any) {
    printJson({ error: `backup_failed:${safe(e?.message ?? e)}` });
    process.exit(1);
  }
}
