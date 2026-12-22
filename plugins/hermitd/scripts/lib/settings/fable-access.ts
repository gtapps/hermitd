// What decides whether `apply-settings fable-off` may keep the agent off Fable:
// the model lists and Fable choices already in place, and the account's plan.
// Read-only. The one write lives in apply-settings.ts.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isPlainObject } from '../config-read';
import { readFrontmatter } from '../frontmatter';
import { readRuntimeState } from '../runtime';
import { ENV_AUTH_VARS, TOKEN_ENV_VAR, defaultConfigDir, readTokenValue } from '../setup-token';

type Json = any;

export const MODELS_WITHOUT_FABLE = ['opus', 'sonnet', 'haiku'];

/** Managed settings folder: https://code.claude.com/docs/en/settings */
const MANAGED_DIR = process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';

export interface ModelChoices {
  /** The agent's settings files that already hold an `availableModels` key, whatever its value. */
  lists: string[];
  /** Places that name Fable as a model. */
  fable: string[];
  /** Environments the agent gets on top of its shell's: `env` in config.json and in its settings files. */
  envs: Json[];
  /** Settings files and folders that exist but cannot be read or parsed, so nothing is known about them. */
  unreadable: string[];
}

/** These name Fable without choosing it: one blocks models, the other says which version the alias means. */
const NOT_A_CHOICE = new Set(['deniedModels', 'ANTHROPIC_DEFAULT_FABLE_MODEL']);

/** True when any setting whose key names a model holds a Fable value, at any depth. */
function namesFable(value: Json, isModel = false): boolean {
  if (typeof value === 'string') return isModel && /fable/i.test(value);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    !NOT_A_CHOICE.has(key) && namesFable(child, isModel || /model/i.test(key)));
}

function definitionFiles(root: string): string[] {
  return ['agents/**/*.md', 'commands/**/*.md', 'skills/*/SKILL.md'].flatMap(pattern =>
    [...new Bun.Glob(pattern).scanSync({ cwd: root, absolute: true, followSymlinks: true })]);
}

export function readModelChoices(project: string, managedDir = MANAGED_DIR): ModelChoices {
  const found: ModelChoices = { lists: [], fable: [], envs: [], unreadable: [] };
  const hermit = path.join(project, '.hermit');
  const read = (file: string): Json => {
    let raw: string;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (error: any) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') found.unreadable.push(file);
      return {};
    }
    if (raw.trim() === '') return {};
    try {
      const value = JSON.parse(raw);
      if (isPlainObject(value)) return value;
    } catch { /* reported below */ }
    found.unreadable.push(file);
    return {};
  };
  const scan = (folder: string, list: () => string[]): string[] => {
    if (!fs.existsSync(folder)) return [];
    try { return list(); } catch {
      found.unreadable.push(folder);
      return [];
    }
  };

  const configFile = path.join(hermit, 'config.json');
  const config = read(configFile);
  if (namesFable(config)) found.fable.push(configFile);
  if (namesFable(process.env)) found.fable.push('environment');
  if (isPlainObject(config.env)) found.envs.push(config.env);

  const configDir = defaultConfigDir();
  // A helper can run under another account's folder. A Fable choice there counts, a model list there limits only that helper.
  const accounts = isPlainObject(config.accounts) ? Object.values<Json>(config.accounts) : [];
  const helperDirs = accounts.map(account => account?.config_dir).filter(dir => typeof dir === 'string' && dir !== configDir);
  const dropIns = path.join(managedDir, 'managed-settings.d');
  const settingsFiles = [
    path.join(project, '.claude', 'settings.local.json'),
    path.join(project, '.claude', 'settings.json'),
    path.join(hermit, 'claude-settings.json'),
    path.join(configDir, 'settings.json'),
    path.join(managedDir, 'managed-settings.json'),
    ...scan(dropIns, () => fs.readdirSync(dropIns).filter(name => name.endsWith('.json')).map(name => path.join(dropIns, name))),
  ];
  for (const file of settingsFiles) {
    const { availableModels, ...rest } = read(file);
    if (availableModels !== undefined) found.lists.push(file);
    if (isPlainObject(rest.env)) found.envs.push(rest.env);
    if (namesFable(rest)) found.fable.push(file);
  }
  for (const file of helperDirs.map(dir => path.join(dir, 'settings.json'))) {
    const { availableModels: _, ...rest } = read(file);
    if (namesFable(rest)) found.fable.push(file);
  }

  for (const file of [path.join(project, '.claude'), hermit, configDir, ...helperDirs].flatMap(root => scan(root, () => definitionFiles(root)))) {
    if (namesFable(readFrontmatter(file))) found.fable.push(file);
  }
  return found;
}

/**
 * Whether every sign of the agent's account names the one this process uses. Only then does
 * `claude auth status` here describe the agent. Before the first launch there is no other sign.
 */
export function onAgentAccount(project: string, envs: Json[]): boolean {
  const here = process.env.CLAUDE_CONFIG_DIR || undefined;
  if (envs.some(env => env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR !== here)) return false;
  const runtime = readRuntimeState(path.join(project, '.hermit', 'state'));
  if (runtime.kind !== 'ok') return runtime.kind === 'missing';
  // startup-context.ts stamps an always-on launch. An interactive one leaves an older stamp in place, so
  // outside the agent's own session nothing says which account that one uses.
  const { runtime_mode, config_dir, env_auth } = runtime.data;
  const stamped = typeof env_auth === 'boolean';
  if (process.env.HERMIT_RESIDENT !== '1' && (!stamped || runtime_mode === 'interactive')) return false;
  return !stamped || ((config_dir || undefined) === here && env_auth === hasEnvAuth(envs));
}

const hasEnvAuth = (envs: Json[]) => [process.env, ...envs].some(env => ENV_AUTH_VARS.some(key => env[key]));

/**
 * The plan of the account this process uses: a plan name, `none` for an API key or cloud provider
 * (no plan to charge credits against), or null when it cannot be read. A setup token carries no plan,
 * and a login left beside one can belong to another account.
 */
export function readPlan(project: string, config: Json, envs: Json[]): string | null {
  const token = [process.env, ...envs].some(env => env[TOKEN_ENV_VAR]) || readTokenValue(defaultConfigDir()) !== null;
  if (token || config?.auth_mode === 'token') return null;
  if (hasEnvAuth(envs)) return 'none';
  // Same room as setup-token's loginStatus: the command can refresh an expired login.
  const r = spawnSync('claude', ['auth', 'status', '--json'], { cwd: project, encoding: 'utf8', timeout: 15000 });
  if (r.error || r.status !== 0) return null;
  try {
    const plan = JSON.parse(r.stdout)?.subscriptionType;
    return typeof plan === 'string' && plan ? plan.toLowerCase() : null;
  } catch {
    return null;
  }
}
