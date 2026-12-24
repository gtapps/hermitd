// The project's `.env` files on a host start. The agent can write them, so they are parsed,
// never sourced, and a fixed set of names is not taken from them. In a container this module
// does nothing: Compose passes the approved values to one agent's own container.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { SHELL_NAME_RE } from './channel-config';
import { isContainer } from './container';

type Env = NodeJS.ProcessEnv;

/** Names that change how the shell, the loader, tmux or Bun run, and names hermitd's own scripts obey. */
const BLOCKED = new RegExp(`^(${[
  'ENV|BASH_ENV|BASH_FUNC_.*|SHELL|SHELLOPTS|BASHOPTS|IFS|PS4|PROMPT_COMMAND|ZDOTDIR|LD_.*|DYLD_.*|NODE_OPTIONS|BUN_.*|TMUX|TMUX_PANE',
  // Shell-owned: assigning one stops the launch file in at least one of bash, dash and zsh.
  'E?[UG]ID|PPID|ARGC|BASH_VERSINFO|HISTCMD|LINENO|OPTIND|TTYIDLE|ZSH_EVAL_CONTEXT|ZSH_SUBSHELL',
  'argv|cdpath|fignore|fpath|mailpath|manpath|module_path|path|pipestatus|psvar|signals|status|watch|zsh_eval_context',
  'container|CLAUDE_PLUGIN_ROOT|AGENT_DIR|EVAL_HERMIT_RESIDENT',
  'HERMIT_(RESIDENT|MANAGED|DIR|PLUGIN_ROOT|FORCE_BOOT|ASK_GATE|CACHE_GUARD|DENY_NOTIFY|NOW|CRON_TZ_SHIFT_NOW|HOST_REMEDY|RENDERER_WARNED|APPROVE_SUMMARY)',
  'HERMIT_(BACKUP_SCRIPT|CONNECTOR_SOCKET|CREDPROXY_DIR|MCP_ROOTS|BROWSER_VIEWER_BIND|(UPGRADE|DOCTOR|DUE)_\\w+|(DISCORD|TELEGRAM)_API_URL|\\w+_MS)',
].join('|')})$`);
/** What a login session provides. Left exactly as the launcher has it: other sessions on the server need these. */
const SESSION = /^(PATH|HOME|USER|LOGNAME|LANG|LC_\w+|TERM|TMPDIR|TMUX_TMPDIR|XDG_\w+|DBUS_SESSION_BUS_ADDRESS|SSH_AUTH_SOCK|DISPLAY|WAYLAND_DISPLAY)$/;
/** Claude Code's and hermitd's own settings: a file the agent can write supplies one but never overrides the operator's shell. */
const SETTINGS = /^(ANTHROPIC_\w+|CLAUDE_\w+|AGENT_HOOK_PROFILE|\w+_STATE_DIR)$/;

/** A name hermitd does not take from the project's files. */
export const blockedProjectName = (name: string): boolean => BLOCKED.test(name);

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The files Bun loads into any script run from the project: every value each name is given, the winning one last. */
function readFiles(root: string): Record<string, string[]> {
  const mode = /^(production|test)$/.exec(process.env.BUN_ENV || process.env.NODE_ENV || '')?.[0] ?? 'development';
  const files: Record<string, string[]> = {};
  for (const file of ['.env', `.env.${mode}`, ...(mode === 'test' ? [] : ['.env.local']), `.env.${mode}.local`]) {
    let parsed: NodeJS.Dict<string>;
    try { parsed = parseEnv(fs.readFileSync(path.join(root, file), 'utf8')); } catch { continue; } // absent or unreadable
    for (const [name, value] of Object.entries(parsed)) (files[name] ??= []).push(value!);
  }
  return files;
}

/** Whether `env` holds a value from the files. Bun expands `$` and parseEnv does not, so such a value counts as theirs. */
const fromFiles = (env: Env, name: string, values: string[]): boolean =>
  env[name] !== undefined && values.some(value => env[name] === value || value.includes('$'));

const usable = (name: string): boolean => SHELL_NAME_RE.test(name) && !BLOCKED.test(name);

/** Drop the names that are not taken from the files, where a parent or Bun already loaded them. */
export function dropBlockedProjectEnv(env: Env, root: string): void {
  const files = readFiles(root);
  // `container=docker` in a file would pass for a container, where none of this applies.
  if (files.container && fromFiles(env, 'container', files.container)) delete env.container;
  if (isContainer()) return;
  for (const [name, values] of Object.entries(files)) if (!usable(name) && fromFiles(env, name, values)) delete env[name];
}

export interface ProjectEnv {
  /** Every value the files give each name. */
  files: Record<string, string[]>;
  /** Set for the agent whatever the launcher or the tmux server holds. */
  values: Record<string, string>;
  /** Set only where nothing else provides the name: settings, and names the files leave blank. */
  defaults: Record<string, string>;
  /** Names not taken from the files. */
  ignored: string[];
}

export function readProjectEnv(root: string): ProjectEnv {
  const project: ProjectEnv = { files: isContainer() ? {} : readFiles(root), values: {}, defaults: {}, ignored: [] };
  for (const [name, all] of Object.entries(project.files)) {
    const value = all.at(-1)!;
    // A stray line of a pasted key parses as a name with an empty or `=` value, so it is not repeated.
    const fragment = value === '' || value === '=';
    if (!usable(name)) { if (!fragment) project.ignored.push(name); }
    else if (SESSION.test(name) || value === '=') continue;
    else (value === '' || SETTINGS.test(name) ? project.defaults : project.values)[name] = value;
  }
  return project;
}

/** `env` without what the files provide, for a tmux client: one that starts the server gives it to every agent there. */
export function withoutProjectEnv(env: Env, project: ProjectEnv): Env {
  const copy = { ...env };
  for (const [name, values] of Object.entries(project.files)) {
    if (SESSION.test(name)) continue;
    // Inside the agent this environment is the agent's own, so a setting there is not the operator's shell.
    if (name in project.values || (env.HERMIT_RESIDENT && name in project.defaults) || fromFiles(env, name, values)) delete copy[name];
  }
  return copy;
}

/** Bring this process to the values the agent gets, and return the defaults that came from the files. */
export function applyProjectEnv(env: Env, project: ProjectEnv): Record<string, string> {
  Object.assign(env, project.values);
  const defaults: Record<string, string> = {};
  for (const [name, value] of Object.entries(project.defaults)) {
    if (env[name] === undefined || fromFiles(env, name, project.files[name])) env[name] = defaults[name] = value;
  }
  return defaults;
}

/** Shell lines for a file one tmux pane sources. A default yields to what the server already holds. */
export function projectExports({ values, defaults }: Pick<ProjectEnv, 'values' | 'defaults'>): string {
  return Object.entries(values).map(([name, value]) => `export ${name}=${quote(value)}\n`).join('')
    + Object.entries(defaults).map(([name, value]) => `printenv ${name} >/dev/null || export ${name}=${quote(value)}\n`).join('');
}

/** What a side session needs: `prefix` gives its pane the project's values through a private file at `file`, `env` is for the tmux client. */
export function projectPane(root: string, file: string): { prefix: string; env: Env } {
  const project = readProjectEnv(root);
  const env = withoutProjectEnv(process.env, project);
  const exports = projectExports(project);
  if (!exports) return { prefix: '', env };
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, `${exports}true\n`, { flag: 'wx', mode: 0o600 });
  return { prefix: `. ${quote(file)}; rm -f ${quote(file)}; `, env };
}

/** Take this agent's own values out of a running tmux server that an earlier version handed them to. */
export function clearLeakedProjectEnv(project: ProjectEnv, env: Env): void {
  if (!Object.keys(project.files).length) return;
  const tmux = (args: string[]) => spawnSync('tmux', args, { encoding: 'utf-8', env, timeout: 5000 });
  // Without `-u`, tmux prints `_` for a newline or a character outside ASCII when the locale is not UTF-8.
  const held = '\n' + (tmux(['-u', 'show-environment', '-g']).stdout ?? '');
  for (const [name, values] of Object.entries(project.files)) {
    if (SESSION.test(name) || !SHELL_NAME_RE.test(name)) continue;
    if (values.some(value => value && held.includes(`\n${name}=${value}\n`))) tmux(['set-environment', '-gu', name]);
  }
}
