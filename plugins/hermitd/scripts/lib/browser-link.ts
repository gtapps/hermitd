import { accessPolicy, agentRule, isPerson, may } from './access';
import { readConfigOrNull } from './config-read';

export function browserRight(dir: string, person: string, action = 'browser:control') {
  const config = readConfigOrNull(dir);
  if (!config || !config.browser.enabled || !isPerson(person)) return false;
  const source = person.split(':')[0], user = person.slice(source.length + 1);
  return may(config, accessPolicy(config), { source, user, verified: user, alone: true,
    conversation: '', chatId: '', parent: { status: 'none' } }, action).allowed;
}

export function hasController(dir: string, tailnet: boolean) {
  const config = readConfigOrNull(dir);
  if (!config) return false;
  const policy = accessPolicy(config);
  return agentRule(policy, 'browser:control').list.some(name => {
    if (name === 'members') return !tailnet;
    const people = name === 'operators' ? Object.entries(policy.operators).flatMap(([source, ids]) => ids.map(id => source + ':' + id))
      : isPerson(name) ? [name] : policy.groups[name] ?? [];
    return people.some(person => person.startsWith('tailscale:') === tailnet && browserRight(dir, person));
  });
}

import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { appendJsonlLine, pruneJsonlIfHeadStale } from './append-jsonl';

// A link nobody taps, a person who leaves, and the longest a link can stay open.
export const LINK_UNCLAIMED_MS = 10 * 60 * 1000;
export const LINK_DISCONNECTED_MS = 10 * 60 * 1000;
export const LINK_MAX_MS = 60 * 60 * 1000;
const LEDGER_DAYS = 90;

export type LinkRoute = 'address' | 'temporary';
interface LinkSettings { enabled?: unknown; temporary_links?: unknown; link_url?: unknown }

/** The host in `browser.link_url`, or null when it is unset or is not a bare https address. */
export function linkHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || /[?#]/.test(value) || !url.hostname.includes('.')) return null;
  return url.host;
}

/** A fixed address wins: it has no link limit and does not depend on a testing-only service. */
export function linkRoute(browser: LinkSettings): LinkRoute | null {
  if (browser.enabled === false) return null;
  return browser.link_url ? 'address' : browser.temporary_links === true ? 'temporary' : null;
}

/** Without this watch nothing tells the agent that a person handed the browser back. */
export function handbackWatched(config: { monitors?: unknown }): boolean {
  return Array.isArray(config.monitors) && config.monitors.some(entry => entry?.enabled !== false && typeof entry?.command === 'string' && entry.command.endsWith('hermitd-run browser events'));
}

/** Where the fixed address is answered. A container publishes the port on the host's loopback only. */
export function linkListener(config: { browser: LinkSettings & { link_port?: unknown }; docker?: { network_mode?: unknown } }, container: boolean): { hostname: string; port: number } | null {
  const port = config.browser.link_port;
  if (!linkHost(config.browser.link_url) || typeof port !== 'number') return null;
  return { hostname: container && config.docker?.network_mode !== 'host' ? '0.0.0.0' : '127.0.0.1', port };
}

/** Asks a gate for its check path: does this address reach this agent, something else, or nothing? */
export async function linkReach(origin: string, probe: string, fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch): Promise<'ready' | 'other' | 'unreachable'> {
  let response: Response;
  try { response = await fetcher(`${origin}/${probe}`, { signal: AbortSignal.timeout(5000), redirect: 'manual' }); } catch { return 'unreachable'; }
  const body = await response.json().catch(() => null) as { status?: unknown } | null;
  return response.ok && body?.status === 'browser_link_ready' ? 'ready' : 'other';
}

export interface Link {
  secret: string; host: string; route: LinkRoute; login: string; task: string; created: number;
  /** Cookies handed out with the page. */
  visitors: Set<string>;
  /** Cookie of the one browser that took control, set by its first Take over. */
  holder: string | null;
  /** Lease generation that browser holds. */
  generation: number | null;
  refused: number;
  close?: () => void;
}

export const newSecret = (): string => randomBytes(32).toString('hex');
export function sameSecret(given: string | undefined, secret: string | null): boolean {
  if (!given || !secret) return false;
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function cookieValue(header: string | null, name: string): string | undefined {
  return header?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** Who was sent a link, whether it was used and why it ended. Never the address, the secret or an IP. */
export function recordLink(dir: string, link: Link, event: 'created' | 'claimed' | 'ended', now: number, reason?: string): void {
  const file = path.join(dir, 'state/browser-links.jsonl');
  try {
    pruneJsonlIfHeadStale(file, LEDGER_DAYS * 86_400_000, new Date(now));
    appendJsonlLine(file, JSON.stringify({ ts: new Date(now).toISOString(), event, login: link.login, task: link.task, route: link.route,
      ...(event === 'ended' ? { reason, claimed: link.holder !== null, refused: link.refused } : {}) }));
  } catch {}
}
