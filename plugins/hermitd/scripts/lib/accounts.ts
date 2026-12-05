/**
 * Other Claude accounts a helper may run under, by explicit name only.
 *
 * An account is a separate Claude Code config folder its owner signed in to.
 * Nothing here reads, copies or passes a credential: a launch only points
 * CLAUDE_CONFIG_DIR at the folder and drops the env credentials that Claude Code
 * ranks above a /login (https://code.claude.com/docs/en/authentication), so the
 * folder's own sign-in is the one used.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ENV_AUTH_VARS, TOKEN_ENV_VAR, defaultConfigDir } from './setup-token';
import { pidAlive } from './lockfile';
import { isContainer } from './container';
import { readSettledConfig } from './config-read';

// No dots, so `accounts.<name>.config_dir` stays a plain dotted settings path.
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const RESERVED_ACCOUNT = 'default';
export const CREDENTIAL_ENV = [...ENV_AUTH_VARS, TOKEN_ENV_VAR];
export const SESSIONS_BACKUP = 'sessions.hermitd-bak';

export type Account = { config_dir: string; label?: string };

/** A name an operator can give an account: `default` is the agent's own. */
export const isAccountName = (name: string): boolean => ACCOUNT_NAME.test(name) && name !== RESERVED_ACCOUNT;

export function accountErrors(accounts: unknown): string[] {
  if (accounts === undefined || accounts === null) return [];
  if (typeof accounts !== 'object' || Array.isArray(accounts)) return ['accounts: must be an object'];
  const errors: string[] = [];
  for (const [name, entry] of Object.entries(accounts)) {
    if (!isAccountName(name)) {
      errors.push(`accounts: invalid name ${JSON.stringify(name)}`);
      continue;
    }
    const value = entry as Record<string, unknown> | null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`accounts.${name}: must be an object`);
      continue;
    }
    if (typeof value.config_dir !== 'string' || !path.isAbsolute(value.config_dir)) {
      errors.push(`accounts.${name}.config_dir: must be an absolute path`);
    }
    if (value.label !== undefined && typeof value.label !== 'string') {
      errors.push(`accounts.${name}.label: must be a string`);
    }
  }
  return errors;
}

export function configuredAccounts(dir: string): Record<string, Account> {
  return (readSettledConfig(dir).accounts ?? {}) as Record<string, Account>;
}

/** The configured account by that name, or null. */
export function accountFor(dir: string, name: string, accounts = configuredAccounts(dir)): Account | null {
  if (!isAccountName(name) || !Object.hasOwn(accounts, name)) return null;
  const entry = accounts[name];
  return entry && typeof entry.config_dir === 'string' ? entry : null;
}

/** The environment a `claude` call for this account runs with. */
export function accountEnv(configDir: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  for (const key of CREDENTIAL_ENV) delete env[key];
  env.CLAUDE_CONFIG_DIR = configDir;
  return env;
}

const real = (target: string): string | null => {
  try { return fs.realpathSync(target); } catch { return null; }
};

/** The agent's own session registry, which linked accounts share. */
export function agentSessionsDir(): string {
  return path.join(defaultConfigDir(), 'sessions');
}

export function isAgentConfig(configDir: string): boolean {
  const own = real(defaultConfigDir());
  return own !== null && real(configDir) === own;
}

/** True when `<configDir>/sessions` is a link to the agent's registry. */
export function sessionsLinked(configDir: string): boolean {
  const link = path.join(configDir, 'sessions');
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return false;
  } catch { return false; }
  const target = real(link);
  return target !== null && target === real(agentSessionsDir());
}

/** Live sessions registered in a folder's own (unlinked) `sessions/`. */
export function liveSessions(configDir: string): number[] {
  const dir = path.join(configDir, 'sessions');
  let names: string[];
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) return [];
    names = fs.readdirSync(dir);
  } catch { return []; }
  return names.map(name => /^(\d+)\.json$/.exec(name)?.[1]).filter((pid): pid is string => !!pid)
    .map(Number).filter(pidAlive);
}

/** Replace `<configDir>/sessions` with a link to the agent's registry, keeping the original. */
export function linkSessions(configDir: string): 'linked' | 'already_linked' {
  if (sessionsLinked(configDir)) return 'already_linked';
  const link = path.join(configDir, 'sessions');
  const backup = path.join(configDir, SESSIONS_BACKUP);
  if (fs.existsSync(backup)) throw new Error('backup_exists');
  try { fs.renameSync(link, backup); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fs.mkdirSync(agentSessionsDir(), { recursive: true });
  fs.symlinkSync(agentSessionsDir(), link);
  return 'linked';
}

/** Undo linkSessions. Touches the folder only when its `sessions` is our link. */
export function unlinkSessions(configDir: string): 'restored' | 'not_linked' {
  if (!sessionsLinked(configDir)) return 'not_linked';
  fs.unlinkSync(path.join(configDir, 'sessions'));
  const backup = path.join(configDir, SESSIONS_BACKUP);
  if (fs.existsSync(backup)) fs.renameSync(backup, path.join(configDir, 'sessions'));
  return 'restored';
}

/** Project-enabled plugins that the account's config folder has not installed. */
export function missingPlugins(configDir: string, projectRoot: string): string[] {
  const enabled = new Set<string>();
  for (const file of ['settings.json', 'settings.local.json']) {
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(projectRoot, '.claude', file), 'utf8'));
      for (const [id, on] of Object.entries(settings?.enabledPlugins ?? {})) if (on === true) enabled.add(id);
    } catch {}
  }
  let installed: Record<string, unknown> = {};
  try {
    installed = JSON.parse(fs.readFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))?.plugins ?? {};
  } catch {}
  return [...enabled].filter(id => !Object.hasOwn(installed, id)).sort();
}

/**
 * In a container, true when the folder sits on a mounted volume rather than the
 * container's own layer, which is lost when the container is recreated. Null
 * outside a container or when the mount table is unreadable.
 */
export function onMountedVolume(configDir: string, mountinfo = '/proc/self/mountinfo', container = isContainer()): boolean | null {
  if (!container) return null;
  let text: string;
  try { text = fs.readFileSync(mountinfo, 'utf8'); } catch { return null; }
  const target = real(configDir) ?? configDir;
  let best = '';
  for (const line of text.split('\n')) {
    const point = line.split(' ')[4];
    if (!point) continue;
    if ((target === point || target.startsWith(point.endsWith('/') ? point : point + '/')) && point.length > best.length) best = point;
  }
  return best !== '' && best !== '/';
}
