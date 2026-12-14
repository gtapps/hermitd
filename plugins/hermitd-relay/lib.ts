// Shared by the channel server, the turn-end hook and the status script: the relay's
// config file and the feeder HTTP client. Bun and Node built-ins only.
//
// Config lives in `$RELAY_STATE_DIR/config.json` (default ~/.claude/channels/relay):
//   {
//     "feeders": [{ "prefixes": ["matrix:"], "url": "http://...", "secret_file": "/abs/path", "turn_end": false }],
//     "allowed_users": ["@alice:example.org"],
//     "permission_chats": ["matrix:room:!abc:example.org"]
//   }

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Feeder {
  prefixes: string[];
  url: string;
  secret: string;
  turnEnd: boolean;
}

export interface RelayConfig {
  feeders: Feeder[];
  allowedUsers: Set<string>;
  permissionChats: string[];
}

export const stateDir = () => process.env.RELAY_STATE_DIR || path.join(os.homedir(), '.claude', 'channels', 'relay');

/** Reads and validates the config. Returns null when there is no config file; throws on a broken one. */
export function loadConfig(dir = stateDir()): RelayConfig | null {
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.feeders)) throw new Error('config_invalid:feeders');
  const feeders = raw.feeders.map((f: any, i: number): Feeder => {
    if (typeof f?.url !== 'string' || typeof f?.secret_file !== 'string') throw new Error(`config_invalid:feeders[${i}]`);
    const secretPath = path.isAbsolute(f.secret_file) ? f.secret_file : path.join(dir, f.secret_file);
    const secret = fs.readFileSync(secretPath, 'utf8').trim();
    if (!secret) throw new Error(`config_invalid:feeders[${i}].secret_file`);
    const prefixes = Array.isArray(f.prefixes) ? f.prefixes.filter((p: unknown) => typeof p === 'string') : [];
    return { prefixes, url: f.url.replace(/\/+$/, ''), secret, turnEnd: f.turn_end === true };
  });
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  return { feeders, allowedUsers: new Set(strings(raw.allowed_users)), permissionChats: strings(raw.permission_chats) };
}

/** The feeder for a chat_id: the longest matching prefix, else the only feeder. */
export function feederByPrefix(config: RelayConfig, chatId: string): Feeder | null {
  let best: Feeder | null = null;
  let bestLen = -1;
  for (const f of config.feeders) for (const p of f.prefixes) if (chatId.startsWith(p) && p.length > bestLen) { best = f; bestLen = p.length; }
  return best ?? (config.feeders.length === 1 ? config.feeders[0] : null);
}

/** One authenticated call to a feeder. Throws on a transport error or a non-2xx answer. */
export async function feederFetch(f: Feeder, method: string, route: string, body?: unknown, timeoutMs = 30000) {
  const res = await fetch(f.url + route, {
    method,
    headers: { authorization: `Bearer ${f.secret}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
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
