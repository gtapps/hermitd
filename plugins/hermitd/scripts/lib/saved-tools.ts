// saved-tools.ts: the MCP servers added with `claude mcp add`, which Claude Code keeps in its own
// `.claude.json`, outside the agent's folder. Git gets a list with no value that can hold a key,
// and the private copy gets the entries whole. Nothing else in that file is kept.

import fs from 'node:fs';
import path from 'node:path';
import { isDict } from './channel-config';
import { sha256 } from './hash';
import { writeFileAtomic } from './md-write';
import { scanCredentials } from './sanitize';
import { linkedOutside } from './settings-mirror';
import { claudeStateFile } from './setup-token';

type Json = any;
type Listed = { type: string; scope: 'local' | 'user'; host?: string; path?: string; left_out?: string[]; missing?: true };
/** `place`: which Claude Code installation and folder the list was made in. */
export type ToolList = { status: 'copied' | 'skipped'; place?: string; servers: Record<string, Listed> };
type Entries = { place: string; servers: Map<string, { scope: 'local' | 'user'; entry: Json }> };

/** In the agent's state folder, and in Git. Apart from the settings copy, which is made anew each night: only this file knows what was lost. */
const LIST = 'added-tools.json';
const TYPES = ['stdio', 'http', 'sse', 'ws'];
// Where most servers answer. Any other path may be the key itself.
const PLAIN_PATHS = ['/mcp', '/mcp/', '/sse', '/sse/'];
const FIELDS = ['command', 'args', 'env', 'headers', 'headersHelper', 'oauth'];
const ID_RE = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.@-]*$/u;

const isId = (id: string) => ID_RE.test(id) && Buffer.byteLength(id) <= 200;
/** A key, not words: a UUID, or an unbroken run that is long and has a digit in it, or is longer than any word. */
const keyRun = (text: string, withDigit: number, any: number) => /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)
  || (text.match(/[A-Za-z0-9]+/g) ?? []).some(run => run.length >= any || (run.length >= withDigit && /[0-9]/.test(run)));

/** The name in the list and of the file in the private copy, or a stand-in when it may be a key or is no plain file name. */
export function toolId(name: string): string {
  const plain = isId(name) && !name.startsWith('unnamed-') && !scanCredentials(name) && !keyRun(name, 16, 40);
  return plain ? name : `unnamed-${sha256(name).slice(0, 8)}`;
}

/** What this folder's agent uses, or null when the file cannot say: absent, half-written, or not started by Claude Code yet. */
function readEntries(root: string, file: string): Entries | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { mcpServers = {}, projects = {}, firstStartTime } = state;
    const project = isDict(projects) ? projects[root] ?? {} : null;
    const scopes = [mcpServers, project?.mcpServers === undefined ? {} : project.mcpServers];
    if (typeof firstStartTime !== 'string' || !isDict(project) || !scopes.every(isDict)) return null;
    const servers: Entries['servers'] = new Map();
    // Claude Code uses the folder's own entry when both have the name.
    for (const [at, entries] of scopes.entries()) {
      for (const [name, entry] of Object.entries<Json>(entries)) {
        if (!isDict(entry) || !(entry.url || entry.command)) return null;
        servers.set(toolId(name), { scope: at ? 'local' : 'user', entry });
      }
    }
    return { place: sha256(`${root}\0${firstStartTime}`).slice(0, 12), servers };
  } catch { return null; }
}

/** The host of an address, unless a part of it may be a key. */
function plainHost(url: URL | null): string | undefined {
  const host = url?.host ?? '';
  return /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/.test(host) && !scanCredentials(host) && !keyRun(host, 10, 20) ? host : undefined;
}

function listed({ scope, entry }: { scope: 'local' | 'user'; entry: Json }): Listed {
  const url = typeof entry.url === 'string' ? URL.parse(entry.url) : null;
  const host = plainHost(url);
  const path = url && PLAIN_PATHS.includes(url.pathname) ? url.pathname : undefined;
  const left_out = [
    ...(entry.url !== undefined && !host ? ['address'] : []),
    ...(url?.username || url?.password ? ['login'] : []),
    ...(url && !path && !['', '/'].includes(url.pathname) ? ['path'] : []),
    ...(url?.search ? ['query'] : []),
    ...(url?.hash ? ['fragment'] : []),
    ...FIELDS.filter(key => isDict(entry[key]) || Array.isArray(entry[key]) ? Object.keys(entry[key]).length : entry[key]),
    ...(Object.keys(entry).some(key => !['type', 'url', ...FIELDS].includes(key)) ? ['other'] : []),
  ];
  const type = TYPES.includes(entry.type) ? entry.type : entry.type === undefined && entry.command ? 'stdio' : 'other';
  return { type, scope, ...(host ? { host } : {}), ...(path ? { path } : {}), ...(left_out.length ? { left_out } : {}) };
}

/**
 * The list as it should be now, from the one before. A tool that is gone was removed on purpose, unless the place
 * changed: then it was lost, and it stays as `missing` until it is back or someone deletes its entry.
 */
export function toolList(before: Json, root: string, file = claudeStateFile()): ToolList | null {
  const old = Object.entries<Json>(before?.servers ?? {}).filter(([id]) => isId(id));
  const now = readEntries(root, file);
  if (!now) return before ? { status: 'skipped', place: before.place, servers: Object.fromEntries(old) } : null;
  const moved = before?.place !== now.place;
  const lost = old.filter(([id, tool]) => !now.servers.has(id) && (moved || tool.missing));
  if (!now.servers.size && !lost.length) return null;
  return {
    status: 'copied',
    place: now.place,
    servers: Object.fromEntries([
      ...[...now.servers].map(([id, tool]): [string, Listed] => [id, listed(tool)]),
      ...lost.map(([id, tool]): [string, Listed] => [id, { ...tool, missing: true }]),
    ]),
  };
}

/** The list as it is on disk, or null when there is none. Throws when it cannot be read, as after a bad edit. */
export function readToolList(hermitDir: string): Json {
  const file = path.join(hermitDir, LIST);
  if (!fs.existsSync(file)) return null;
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isDict(list?.servers) || !Object.values(list.servers).every(isDict)) throw new Error(`${LIST} is not a list of servers`);
  return list;
}

/** Bring the list up to date. One that cannot be read is left for someone to repair, and the doctor says so. */
export function syncToolList(hermitDir: string, root: string): void {
  try {
    if (linkedOutside(root, hermitDir)) return;
    const before = readToolList(hermitDir);
    const list = toolList(before, root);
    if (list) writeFileAtomic(path.join(hermitDir, LIST), JSON.stringify(list, null, 2) + '\n');
    else if (before) fs.rmSync(path.join(hermitDir, LIST));
  } catch { /* the rest of the backup still counts */ }
}

/** For the private copy: each entry whole, by id, and, by the list in `hermitDir`, whether to keep one from the copy before whose tool is not here now. */
export function toolFiles(root: string, hermitDir: string): { files: Map<string, string>; keep: (id: string) => boolean } {
  const now = readEntries(root, claudeStateFile());
  // Without a list to go by, a file that cannot be read says nothing about any tool.
  let keep = (_id: string) => !now;
  try {
    const list = readToolList(hermitDir);
    if (list) keep = id => Object.hasOwn(list.servers, id);
  } catch { keep = () => true; }
  return { files: new Map([...now?.servers ?? []].map(([id, { entry }]) => [id, JSON.stringify(entry, null, 2) + '\n'])), keep };
}
