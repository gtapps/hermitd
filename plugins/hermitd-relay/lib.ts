// Shared by the channel server, the turn-end hook and the status script: the relay's
// config file and the feeder HTTP client. Bun and Node built-ins only.
//
// Config lives in `$RELAY_STATE_DIR/config.json` (hermitd sets it to the channel's state folder;
// default ~/.claude/channels/relay outside hermitd):
//   {
//     "feeders": [{ "prefixes": ["matrix:"], "url": "http://...", "secret_file": "/abs/path", "turn_end": false,
//                   "allowed_users": ["optional, replaces the top-level list for this feeder"] }],
//     "allowed_users": ["@alice:example.org"],
//     "permission_chats": ["matrix:room:!abc:example.org"],
//     "permission_words": { "allow": ["yes", "y"], "deny": ["no", "n"] }
//   }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface Feeder {
  prefixes: string[];
  url: string;
  secret: string;
  /** Real path of the secret file, so the reply tool can refuse to send it. */
  secretPath: string;
  turnEnd: boolean;
  nativePermissionUser?: string;
  resultDb?: string;
  /** Senders allowed through this feeder; null means the top-level list. */
  allowedUsers: Set<string> | null;
}

export interface RelayConfig {
  feeders: Feeder[];
  allowedUsers: Set<string>;
  permissionChats: string[];
  permissionWords: { allow: string[]; deny: string[] };
}

export const stateDir = () => process.env.RELAY_STATE_DIR || path.join(os.homedir(), '.claude', 'channels', 'relay');

/** Reads and validates the config. Returns null when there is no config file; throws on a broken one. */
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

export function loadConfig(dir = stateDir()): RelayConfig | null {
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.feeders)) throw new Error('config_invalid:feeders');
  const feeders: Feeder[] = raw.feeders.map((f: any, i: number): Feeder => {
    if (typeof f?.url !== 'string' || typeof f?.secret_file !== 'string') throw new Error(`config_invalid:feeders[${i}]`);
    const secretPath = path.isAbsolute(f.secret_file) ? f.secret_file : path.join(dir, f.secret_file);
    const secret = fs.readFileSync(secretPath, 'utf8').trim();
    if (!secret) throw new Error(`config_invalid:feeders[${i}].secret_file`);
    const prefixes = Array.isArray(f.prefixes) ? f.prefixes.filter((p: unknown) => typeof p === 'string') : [];
    const allowedUsers = Array.isArray(f.allowed_users) ? new Set(strings(f.allowed_users)) : null;
    const nativePermissionUser = f.native_permission_user;
    if (nativePermissionUser !== undefined && (typeof nativePermissionUser !== 'string' || !nativePermissionUser.trim())) {
      throw new Error(`config_invalid:feeders[${i}].native_permission_user`);
    }
    const name = f.result_db;
    if (name !== undefined && (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+\.sqlite$/.test(name))) {
      throw new Error(`config_invalid:feeders[${i}].result_db`);
    }
    const resultDb = name && path.join(dir, name);
    return { prefixes, resultDb, nativePermissionUser, url: f.url.replace(/\/+$/, ''), secret, secretPath: fs.realpathSync(secretPath), turnEnd: f.turn_end === true, allowedUsers };
  });
  const databases = feeders.flatMap(f => f.resultDb ? [f.resultDb] : []);
  if (new Set(databases).size !== databases.length) throw new Error('config_invalid:duplicate_result_db');
  const words = (v: unknown, fallback: string[]) => { const w = strings(v).map((s) => s.trim().toLowerCase()).filter(Boolean); return w.length ? w : fallback; };
  return {
    feeders, allowedUsers: new Set(strings(raw.allowed_users)), permissionChats: strings(raw.permission_chats),
    permissionWords: { allow: words(raw.permission_words?.allow, ['yes', 'y']), deny: words(raw.permission_words?.deny, ['no', 'n']) },
  };
}

/**
 * True when this process runs under a Claude Code session launched with the relay in a channel
 * flag. Claude Code starts the plugin's server and hooks in every session that enables it, but
 * only that session should take events or end turns. Walks up to the nearest `claude` process,
 * past a shell a hook may run under, and decides on that one alone: a `claude` started from
 * inside the agent's own session must not count as the agent.
 */
export function launchedAsChannel(): boolean {
  let pid = process.ppid;
  for (let depth = 0; depth < 4 && pid > 1; depth++) {
    let args = '';
    let parent = 0;
    try {
      args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      parent = Number(fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]);
    } catch {
      const ps = spawnSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim() ?? '';
      parent = Number(ps.split(/\s+/)[0]);
      args = ps.replace(/^\d+\s+/, '');
    }
    if (args.includes('plugin:hermitd-relay@')) return true;
    // A `claude` on PATH, or the versioned binary it points at.
    const exe = args.split(' ')[0] ?? '';
    if (path.basename(exe) === 'claude' || exe.includes('/claude/versions/')) return false;
    pid = parent;
  }
  return false;
}

/** The feeder for a chat_id: the longest matching prefix, else the only feeder. */
export function feederByPrefix(config: RelayConfig, chatId: string): Feeder | null {
  let best: Feeder | null = null;
  let bestLen = -1;
  for (const f of config.feeders) for (const p of f.prefixes) if (chatId.startsWith(p) && p.length > bestLen) { best = f; bestLen = p.length; }
  return best ?? (config.feeders.length === 1 ? config.feeders[0] : null);
}

/** One authenticated call to a feeder. Throws on a transport error or a non-2xx answer. */
export async function feederFetch(f: Feeder, method: string, route: string, body?: unknown, timeout: number | AbortSignal = 30000) {
  const res = await fetch(f.url + route, {
    method,
    headers: { authorization: `Bearer ${f.secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: typeof timeout === 'number' ? AbortSignal.timeout(timeout) : timeout,
  });
  if (!res.ok) throw new Error(`http_${res.status}:${route}`);
  return res;
}

export interface FeederStatus {
  url: string;
  reachable: boolean;
  ok: boolean;
  detail?: unknown;
}

/** GET /status from one feeder. A feeder that does not serve /status counts as reachable and ok. */
export async function feederStatus(f: Feeder): Promise<FeederStatus> {
  try {
    const res = await fetch(f.url + '/status', { headers: { authorization: `Bearer ${f.secret}` }, signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return { url: f.url, reachable: true, ok: true };
    if (!res.ok) return { url: f.url, reachable: true, ok: false, detail: `http_${res.status}` };
    const detail: any = await res.json();
    return { url: f.url, reachable: true, ok: detail?.ok !== false, detail };
  } catch (e) {
    return { url: f.url, reachable: false, ok: false, detail: String((e as Error)?.message ?? e) };
  }
}
