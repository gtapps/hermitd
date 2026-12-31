// The MCP servers in an agent's own `.mcp.json`. That file is saved in Git with the agent, so a server in it
// survives a backup, a restore and a move. Claude Code starts one only when a settings file approves it, and an
// unattended start stops at its question about any other, so an agent's own folder approves the whole file.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isPlainObject } from './config-read';
import { writeFileAtomic } from './md-write';

type Json = any;

const FLAG = 'enableAllProjectMcpServers';
const APPROVED = 'enabledMcpjsonServers';
const REFUSED = 'disabledMcpjsonServers';

/** A JSON object, an empty one when the file is absent. Throws on anything else: a guess here could start a server. */
function readObject(file: string): Json {
  let text: string;
  try { text = fs.readFileSync(file, 'utf-8'); } catch (e: any) { if (e?.code === 'ENOENT') return {}; throw e; }
  const value = JSON.parse(text);
  if (!isPlainObject(value)) throw new Error('not_an_object');
  return value;
}

/** Every settings file the agent runs with, the one that wins first. */
function scopes(root: string, configDir: string): { all: Json[]; project: Json; file: string } {
  const file = path.join(root, '.claude', 'settings.json');
  const project = readObject(file);
  return { file, project, all: [
    readObject(path.join(root, '.hermit', 'claude-settings.json')),
    readObject(path.join(root, '.claude', 'settings.local.json')),
    project,
    readObject(path.join(configDir, 'settings.json')),
  ] };
}

const servers = (root: string): Record<string, Json> => {
  const listed = readObject(path.join(root, '.mcp.json')).mcpServers;
  return isPlainObject(listed) ? listed : {};
};
const named = (all: Json[], list: string): Set<string> => new Set(all.flatMap(settings => Array.isArray(settings[list]) ? settings[list] : []));

/** What the first settings file that says anything says about approving them all. */
const inEffect = (all: Json[]): unknown => all.map(settings => settings[FLAG]).find(flag => typeof flag === 'boolean');

/** Write a settings file through a link, so a shared file stays shared. */
export function writeSettings(file: string, settings: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(fs.existsSync(file) ? fs.realpathSync(file) : file, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Approve the servers of an agent's own `.mcp.json`, those added later included. A server nobody approved, or one
 * refused on this machine alone, is refused in the same write, so nothing starts that did not. A value someone set stays.
 */
export function allowProjectServers(root: string, configDir: string): Json {
  try {
    let status = 'unchanged';
    const { all, project, file } = scopes(root, configDir);
    const flags = all.map(settings => settings[FLAG]);
    const names = Object.keys(servers(root));
    const refused = named(all, REFUSED);
    const isNew = typeof project[FLAG] !== 'boolean' && !flags.includes(false);
    if (isNew && !flags.includes(true)) {
      const approved = named(all, APPROVED);
      for (const name of names) if (!approved.has(name)) refused.add(name);
    }
    const off = names.filter(name => refused.has(name));
    const saved = named([project], REFUSED);
    const unsaved = off.filter(name => !saved.has(name));
    if (isNew || (project[FLAG] === true && unsaved.length)) {
      if (unsaved.length) project[REFUSED] = [...saved, ...unsaved];
      project[FLAG] = true;
      writeSettings(file, project);
      status = 'allowed';
    }
    return { status, ...(inEffect(all) === false ? { kept_false: true } : {}), ...(off.length ? { servers_kept_off: off } : {}) };
  } catch {
    return { status: 'waiting', reason: 'settings_unreadable' };
  }
}

/** Whether one of the lab's settings files sets `key`. An unreadable file counts as yes: it may. */
export function labSets(root: string, configDir: string, key: string): boolean {
  try { return scopes(root, configDir).all.some(settings => key in settings); } catch { return true; }
}

/**
 * The `.mcp.json` servers Claude Code would ask about at start. The settings files settle most of them. Claude Code
 * itself confirms the rest, because it also reads approvals these files do not show, such as an organization's.
 * Only its clear "pending" counts: a wrong answer here would turn off a server someone approved. `env` is the
 * agent's, and all the checks together get `budgetMs`, so a start never waits long; the rest are `unchecked`.
 */
export function unapprovedServers(root: string, configDir: string, env: NodeJS.ProcessEnv = process.env, budgetMs = 15_000): { off: string[]; unchecked: string[] } {
  const off: string[] = [], unchecked: string[] = [];
  try {
    const { all } = scopes(root, configDir);
    if (inEffect(all) === true) return { off, unchecked };
    const settled = new Set([...named(all, APPROVED), ...named(all, REFUSED)]);
    const names = new Set<string>();
    // Claude Code reads the file in every folder above too.
    for (let dir = root; ; dir = path.dirname(dir)) {
      try { for (const name of Object.keys(servers(dir))) names.add(name); } catch { /* Claude Code skips a broken one as well */ }
      if (dir === path.dirname(dir)) break;
    }
    const own = path.join(root, '.hermit', 'claude-settings.json');
    const settings = fs.existsSync(own) ? ['--settings', own] : [];
    const deadline = Date.now() + budgetMs;
    for (const name of names) {
      if (settled.has(name)) continue;
      const timeout = deadline - Date.now();
      const status = timeout <= 0 ? undefined : /Status:.*/.exec(
        spawnSync('claude', [...settings, 'mcp', 'get', '--', name], { cwd: root, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }).stdout ?? '')?.[0];
      if (!status) unchecked.push(name);
      else if (status.includes('Pending approval')) off.push(name);
    }
  } catch { /* A broken settings file: Claude Code reports it itself. */ }
  return { off, unchecked };
}

/** Where `claude mcp add` saves a server for this agent: `project` only where one saved there also starts. */
export function mcpScope(root: string, configDir: string, own: boolean): 'project' | 'local' {
  try {
    return own && inEffect(scopes(root, configDir).all) === true ? 'project' : 'local';
  } catch { return 'local'; }
}

/** The variables the servers in `.mcp.json` take, from the places Claude Code fills them in: https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson */
export function serverVariables(root: string, configDir: string): string[] {
  try {
    const refused = named(scopes(root, configDir).all, REFUSED);
    const texts = Object.entries(servers(root)).filter(([name]) => !refused.has(name))
      .flatMap(([, server]) => [server?.command, server?.url, ...[server?.args, server?.env, server?.headers].flatMap(part => Object.values(part ?? {}))])
      .filter(text => typeof text === 'string');
    return [...new Set(texts.flatMap(text => [...text.matchAll(/\$\{([A-Za-z_]\w*)(?::-[^}]*)?\}/g)].map(match => match[1])))];
  } catch { return []; }
}
