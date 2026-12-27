/**
 * accounts.ts: other Claude accounts a helper may run under, by explicit name.
 *
 * Usage: bun accounts.ts <verb> <hermit-dir> [args...]
 *
 *   preflight <name> <config-dir>  Checks before the operator saves an account
 *   check <name>                   Re-checks sign-in and links the session registry
 *   release <name>                 Refuses while an open record or a live helper uses it
 *   unlink <config-dir>            Restores the folder's own session registry
 *   list                           Configured accounts
 *   run <name> [--cwd <dir>] <claude args...>  Runs `claude` as that account, in <dir>
 *
 * Saving or removing `accounts.<name>` goes through settings-edit, where the
 * settings gate checks for `security:credentials`; this script never writes config.json. It never
 * reads, copies or stores a credential.
 */

import fs from 'node:fs';
import path from 'node:path';
import { emitJson, exitError } from './lib/cli';
import { pinStateDirOrExit } from './lib/cc-compat';
import { readTasks } from './lib/tasks';
import { loginStatus } from './lib/setup-token';
import {
  ACCOUNT_NAME, RESERVED_ACCOUNT, accountEnv, accountFor, configuredAccounts, isAgentConfig, linkSessions,
  liveSessions, missingPlugins, onMountedVolume, sessionsLinked, unlinkSessions,
} from './lib/accounts';

const refuse = (reason: string, extra: object = {}): never => emitJson({ status: 'refused', reason, ...extra });

function claude(configDir: string, args: string[]) {
  return Bun.spawnSync(['claude', ...args], { env: accountEnv(configDir), stdout: 'pipe', stderr: 'pipe', timeout: 15000 });
}

function requireSignedIn(configDir: string): void {
  const { state } = loginStatus(configDir);
  if (state === 'unknown') refuse('login_unknown', { login: state });
  if (state !== 'usable') refuse('signed_out', { login: state, sign_in: `CLAUDE_CONFIG_DIR='${configDir}' claude`, then: '/login' });
}

/** The org and plan the operator confirms when adding an account. */
function accountIdentity(configDir: string): { org: string | null; plan: string | null } {
  try {
    const status = JSON.parse(claude(configDir, ['auth', 'status']).stdout.toString());
    return { org: status?.orgName ?? null, plan: status?.subscriptionType ?? null };
  } catch {
    return { org: null, plan: null };
  }
}

function configured(dir: string, name: string): string {
  const accounts = configuredAccounts(dir);
  const account = accountFor(dir, name, accounts);
  if (!account) refuse('unknown_account', { accounts: Object.keys(accounts) });
  return account!.config_dir;
}

const [verb, dirArg, ...args] = process.argv.slice(2);
if (!verb || !dirArg) exitError();
const dir = pinStateDirOrExit(dirArg);

if (verb === 'preflight') {
  const [name, configDir] = args;
  if (!name || !configDir) exitError();
  if (!ACCOUNT_NAME.test(name)) refuse('invalid_name');
  if (name === RESERVED_ACCOUNT) refuse('reserved_name');
  if (accountFor(dir, name)) refuse('exists');
  if (!path.isAbsolute(configDir)) refuse('not_absolute');
  if (!fs.existsSync(configDir) || !fs.statSync(configDir).isDirectory()) refuse('missing_folder');
  if (isAgentConfig(configDir)) refuse('agent_config');
  if (liveSessions(configDir).length) refuse('live_sessions');
  requireSignedIn(configDir);
  const status = accountIdentity(configDir);
  const warnings: string[] = [];
  const missing = missingPlugins(configDir, path.dirname(dir));
  if (missing.length) warnings.push(`missing_plugins:${missing.join(',')}`);
  if (onMountedVolume(configDir) === false) warnings.push('not_on_volume');
  emitJson({ status: 'ok', org: status.org, plan: status.plan, warnings, trust: `CLAUDE_CONFIG_DIR='${configDir}' claude` });
}

if (verb === 'check') {
  const [name] = args;
  if (!name) exitError();
  const configDir = configured(dir, name);
  if (!fs.existsSync(configDir)) refuse('missing_folder');
  requireSignedIn(configDir);
  if (!sessionsLinked(configDir) && liveSessions(configDir).length) refuse('live_sessions');
  let link: string;
  try { link = linkSessions(configDir); } catch (error) {
    const message = (error as Error).message;
    refuse(message === 'backup_exists' ? message : 'link_failed', message === 'backup_exists' ? {} : { detail: message });
  }
  emitJson({ status: 'ok', config_dir: configDir, sessions: link! });
}

if (verb === 'release') {
  const [name] = args;
  if (!name) exitError();
  const configDir = configured(dir, name);
  const records = readTasks(dir).filter(record => record.status === 'open' && record.account === name).map(record => record.id);
  let helpers: string[] = [];
  // An unreadable list is not an empty one: removing the account would cut off a live helper.
  const listed = claude(configDir, ['agents', '--json']);
  try {
    if (listed.exitCode !== 0) throw new Error();
    helpers = (JSON.parse(listed.stdout.toString()) as { id?: string | null; name?: string }[])
      .filter(row => row.id).map(row => row.name ?? row.id!);
  } catch { refuse('agents_unreadable'); }
  if (records.length || helpers.length) refuse('in_use', { records, helpers });
  emitJson({ status: 'ok', config_dir: configDir });
}

if (verb === 'unlink') {
  const [configDir] = args;
  if (!configDir || !path.isAbsolute(configDir)) exitError();
  emitJson({ status: 'ok', sessions: unlinkSessions(configDir) });
}

if (verb === 'list') {
  const accounts = configuredAccounts(dir);
  emitJson({ accounts: Object.entries(accounts).map(([name, entry]) => ({ name, label: (entry as { label?: string }).label ?? null })) });
}

if (verb === 'run') {
  let [name, ...rest] = args;
  // The launch folder travels as a flag: a `cd` away from the project first would break the state-dir pin.
  let cwd: string | undefined;
  if (rest[0] === '--cwd') {
    cwd = rest[1];
    if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) exitError('invalid_cwd');
    rest = rest.slice(2);
  }
  if (!name || !rest.length) exitError();
  const configDir = configured(dir, name);
  const result = Bun.spawnSync(['claude', ...rest], { cwd, env: accountEnv(configDir), stdio: ['inherit', 'inherit', 'inherit'] });
  process.exit(result.exitCode ?? 1);
}

exitError('invalid_verb');
