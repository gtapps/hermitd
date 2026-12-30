// The MCP servers in an agent's own `.mcp.json`. That file is saved in Git with the agent, so a server in it
// survives a backup, a restore and a move. Claude Code starts one only when a settings file approves it, and an
// unattended start stops at its question about any other, so an agent's own folder approves the whole file.

import fs from 'node:fs';
import path from 'node:path';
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
  let status = 'unchanged';
  let off: string[];
  let flags: unknown[];
  try {
    const { all, project, file } = scopes(root, configDir);
    const names = Object.keys(servers(root));
    const refused = named(all, REFUSED);
    flags = all.map(settings => settings[FLAG]);
    if (typeof project[FLAG] !== 'boolean' && !flags.includes(false)) {
      const approved = named(all, APPROVED);
      if (!flags.includes(true)) for (const name of names) if (!approved.has(name)) refused.add(name);
      const keep = names.filter(name => refused.has(name));
      if (keep.length) project[REFUSED] = [...new Set([...named([project], REFUSED), ...keep])];
      project[FLAG] = true;
      writeSettings(file, project);
      status = 'allowed';
    }
    off = names.filter(name => refused.has(name));
  } catch {
    return { status: 'waiting', reason: 'settings_unreadable' };
  }
  return { status, ...(flags.includes(false) ? { kept_false: true } : {}), ...(off.length ? { servers_kept_off: off } : {}) };
}

/** Where `claude mcp add` saves a server for this agent: `project` only where one saved there also starts. */
export function mcpScope(root: string, configDir: string, own: boolean): 'project' | 'local' {
  try {
    return own && scopes(root, configDir).all.map(settings => settings[FLAG]).find(flag => typeof flag === 'boolean') === true ? 'project' : 'local';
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
