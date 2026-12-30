// The project's `.env` files on a host start. The agent can write them, so they are parsed,
// never sourced, and a fixed set of names is not taken from them. In a container this module
// does nothing: Compose passes the approved values to one agent's own container.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { SHELL_NAME_RE } from './channel-config';
import { isContainer } from './container';
import { TOKEN_ENV_VAR, type AuthMode } from './setup-token';

type Env = NodeJS.ProcessEnv;

/**
 * Names not taken from the files, so a line there cannot change what starts the agent. A safeguard,
 * not a boundary: the agent runs as the same OS user as the programs these names steer.
 */
const BLOCKED = new RegExp(`^(${[
  'LD_.*|DYLD_.*|BASH_ENV|BUN_OPTIONS|BUN_INSTALL|BUN_ENV|TMUX|container',
  // The shell's own. A POSIX shell stops at one of the first two lines (the second in bash 3.2, the
  // macOS `sh`), and bash never passes one on; it runs the value of the third line's as arithmetic.
  'E?UID|PPID|SHELLOPTS|BASHOPTS|BASH_VERSINFO|OPTIND',
  'GROUPS|FUNCNAME|BASH_(ARGC|ARGV|LINENO|SOURCE)',
  'HISTCMD|LINENO|S?RANDOM|SECONDS',
  // Claude Code's start and permission checks, part of what it ignores in a project's settings:
  // https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env
  // The rest of that list, such as sign-in, folders and telemetry, is taken here on purpose.
  'CLAUDE_CODE_(PROCESS_WRAPPER|SYNC_SKILLS|SYNC_PLUGINS|PLUGIN_CACHE_DIR|PLUGIN_SEED_DIR|EXPERIMENTAL_CODE_MODE|RESTRICTED|REMOTE)',
  'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS|CLAUDE_CODE_DISABLE_(POWERSHELL_CMD_RM_DENY|DANGEROUS_RM_TIMEOUT)',
  'CLAUDE_CODE_DISABLE_((SUBSTITUTION|INLINE_SHELL|MOUNTED_DRIVE)_RM_PROMPT|ULTRAREVIEW_TRUST_CHECK|UNCHECKED_ACTIONS_ERROR)',
  // What hermitd sets or obeys itself.
  'CLAUDE_PLUGIN_ROOT|AGENT_DIR|EVAL_HERMIT_RESIDENT',
  'HERMIT_(RESIDENT|MANAGED|DIR|PLUGIN_ROOT|FORCE_BOOT|ASK_GATE|CACHE_GUARD|DENY_NOTIFY|NOW|CRON_TZ_SHIFT_NOW|HOST_REMEDY|RENDERER_WARNED|APPROVE_SUMMARY)',
  'HERMIT_(BACKUP_SCRIPT|CONNECTOR_SOCKET|CREDPROXY_DIR|MCP_ROOTS|BROWSER_VIEWER_BIND|BROWSER_LINK_PROBE|(UPGRADE|DOCTOR|DUE)_\\w+|(DISCORD|TELEGRAM)_API_URL|\\w+_MS)',
].join('|')})$`);
/** What running tmux takes. Left exactly as the launcher has it, and with the server. */
const SESSION = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TMUX_TMPDIR)$/;
/** The rest of a login session. A file supplies one for its own agent, but never takes the server's away from the others. */
const LOGIN = /^(LANG|LC_\w+|TMPDIR|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|SSH_AUTH_SOCK|DISPLAY|WAYLAND_DISPLAY)$/;
/** Claude Code's and hermitd's own settings: a file the agent can write supplies one but never overrides the operator's shell. */
const SETTINGS = /^(ANTHROPIC_\w+|CLAUDE_\w+|AGENT_HOOK_PROFILE|\w+_STATE_DIR)$/;

/** A name hermitd does not take from the project's files. Exported for the test that keeps the list complete. */
export const blockedProjectName = (name: string): boolean => BLOCKED.test(name);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// No prototype: the agent can name a line `constructor` or `__proto__`.
const table = <T>(): Record<string, T> => Object.create(null);
/** Every file a start may read. */
export const PROJECT_ENV_FILES = ['', '.development', '.production', '.test'].flatMap(mode => [`.env${mode}`, `.env${mode}.local`]);

function readFile(root: string, file: string): [string, string][] {
  try { return Object.entries(parseEnv(fs.readFileSync(path.join(root, file), 'utf8'))) as [string, string][]; }
  catch { return []; } // absent or unreadable
}

const usable = (name: string): boolean => SHELL_NAME_RE.test(name) && !BLOCKED.test(name);

/** A name that only carries a value: not hermitd's, the session's or Claude Code's own. */
export const plainName = (name: string): boolean => usable(name) && !SESSION.test(name) && !LOGIN.test(name) && !SETTINGS.test(name);

export interface ProjectEnv {
  /** Every value any of the files gives each name, those for another mode included. */
  files: Record<string, string[]>;
  /** Set for the agent whatever the launcher or the tmux server holds. */
  values: Record<string, string>;
  /** Set only where the launcher does not: settings, login names, and names the files leave blank. */
  defaults: Record<string, string>;
  /** What tmux takes, for a start that has none. */
  session: Record<string, string>;
  /** What the files give the names not taken from them. */
  ignored: Record<string, string>;
}

export function readProjectEnv(root: string): ProjectEnv {
  const project: ProjectEnv = { files: table(), values: table(), defaults: table(), session: table(), ignored: table() };
  if (isContainer()) return project;
  const read = new Map(PROJECT_ENV_FILES.map(file => [file, readFile(root, file)]));
  for (const [name, value] of [...read.values()].flat()) (project.files[name] ??= []).push(value);
  // Bun's order, later files winning. The files' own NODE_ENV comes before the launcher's, as for any
  // other value, so a start the watchdog makes picks the same mode as the watchdog did.
  const declared = [...read.get('.env')!, ...read.get('.env.local')!].findLast(([name]) => name === 'NODE_ENV')?.[1];
  const mode = /^(production|test)$/.exec(process.env.BUN_ENV || declared || process.env.NODE_ENV || '')?.[0] ?? 'development';
  const order = ['.env', `.env.${mode}`, ...(mode === 'test' ? [] : ['.env.local']), `.env.${mode}.local`];
  for (const [name, value] of new Map(order.flatMap(file => read.get(file)!))) {
    // A stray line of a pasted key parses as a name with an empty or `=` value: neither print it nor record it.
    const fragment = value === '' || value === '=';
    if (!usable(name)) { if (!fragment) project.ignored[name] = value; }
    else if (value === '=') continue;
    else (SESSION.test(name) ? project.session : value === '' || LOGIN.test(name) || SETTINGS.test(name) ? project.defaults : project.values)[name] = value;
  }
  return project;
}

/** Drop the names that are not taken from the files, where a parent process loaded them. */
export function dropBlockedProjectEnv(env: Env, { ignored }: ProjectEnv): void {
  for (const [name, value] of Object.entries(ignored)) if (env[name] === value) delete env[name];
}

/** `env` without what the files provide, for a tmux client: one that starts the server gives it to every agent there. */
export function withoutProjectEnv(env: Env, project: ProjectEnv): Env {
  const copy = { ...env };
  for (const [name, values] of Object.entries(project.files)) {
    // A name the agent does not get from the files goes only when the value is theirs, so the shell's stays.
    if (!SESSION.test(name) && (name in project.values || name in project.defaults || values.includes(copy[name]!))) delete copy[name];
  }
  return copy;
}

/** Bring this process to the values the agent gets, and return the defaults that came from the files. */
export function applyProjectEnv(env: Env, project: ProjectEnv): Record<string, string> {
  Object.assign(env, project.values);
  const defaults = table<string>();
  for (const [name, value] of Object.entries(project.defaults)) {
    env[name] ??= value;
    if (env[name] === value) defaults[name] = value;
  }
  return defaults;
}

/** Shell lines for a file one tmux pane sources. A default yields to what the server already holds. */
export function projectExports({ values, defaults }: Pick<ProjectEnv, 'values' | 'defaults'>): string {
  return Object.entries(values).map(([name, value]) => `export ${name}=${quote(value)}\n`).join('')
    + Object.entries(defaults).map(([name, value]) => `printenv ${name} >/dev/null || export ${name}=${quote(value)}\n`).join('');
}

/** What a side session needs: `prefix` gives its pane the project's values through a private file at `file`, `env` is for the tmux client. */
export function projectPane(root: string, file: string, mode: AuthMode): { prefix: string; env: Env } {
  if (isContainer()) return { prefix: '', env: process.env };
  const project = readProjectEnv(root);
  const env = withoutProjectEnv(process.env, project);
  // This process holds the setting the agent runs with, the operator's own included. The server
  // may hold another agent's, so only a blank one yields to it.
  for (const name of Object.keys(project.defaults)) {
    const value = process.env[name] ?? project.defaults[name];
    if (value === '') continue;
    project.values[name] = value;
    delete project.defaults[name];
  }
  // As for the agent itself: a setup token, left in a file or on the server, would outrank the sign-in.
  const unset = mode === 'login' ? `unset ${TOKEN_ENV_VAR}; ` : '';
  if (unset) {
    delete env[TOKEN_ENV_VAR];
    delete project.values[TOKEN_ENV_VAR];
    delete project.defaults[TOKEN_ENV_VAR];
  }
  const exports = projectExports(project);
  if (!exports) return { prefix: unset, env };
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, `${exports}true\n`, { flag: 'wx', mode: 0o600 });
  return { prefix: `${unset}. ${quote(file)}; rm -f ${quote(file)}; `, env };
}

/** Take this agent's own values out of a running tmux server that an earlier version handed them to. */
export function clearLeakedProjectEnv(project: ProjectEnv, env: Env): void {
  if (!Object.keys(project.files).length) return;
  // Without `-u`, tmux prints `_` for a newline or a character outside ASCII when the locale is not UTF-8.
  const tmux = (args: string[]) => spawnSync('tmux', ['-u', ...args], { encoding: 'utf-8', env, timeout: 5000 }).stdout ?? '';
  const held = '\n' + tmux(['show-environment', '-g']);
  for (const [name, values] of Object.entries(project.files)) {
    if (SESSION.test(name) || LOGIN.test(name) || !SHELL_NAME_RE.test(name) || !held.includes(`\n${name}=`)) continue;
    // Read alone: in the full list a longer value's first line looks like the whole value.
    const shown = tmux(['show-environment', '-g', name]);
    if (values.some(value => value && shown === `${name}=${value}\n`)) tmux(['set-environment', '-gu', name]);
  }
}
