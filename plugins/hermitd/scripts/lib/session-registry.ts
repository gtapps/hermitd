/**
 * Claude Code's own session registry, read as a liveness oracle.
 *
 * Every session writes `<config dir>/sessions/<pid>.json` describing itself, and
 * rewrites `status` as it moves between states. Probed live: `busy` = a model
 * turn is running, `shell` = a Bash tool is executing (a backgrounded one too),
 * `waiting` = the session is blocked on a permission dialog, `idle` ~3s after a
 * turn ends. The file is deleted on a clean exit and survives only an unclean
 * kill.
 *
 * `statusUpdatedAt` moves ONLY on a transition — a 95s turn keeps its
 * turn-start stamp — so it dates the CURRENT state, never the last sign of
 * life. That is what it is used for here (how long the session has been idle
 * since a wake was posted), and it is why it cannot stand in for a heartbeat.
 *
 * The format is undocumented: the cross-session-messaging docs describe the
 * socket but never this file. So every consumer must degrade to its existing
 * behavior when a read returns null, and none may depend on a field being
 * present. Validation is deliberately strict for the same reason — a stale
 * entry at a reused pid is the failure mode this exists to avoid, observed on
 * a live host (a 7h-old `shell` entry whose pid had been recycled).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRuntimeJson } from './runtime';
import { defaultConfigDir } from './setup-token';
import { pidAlive, pidNamespace, procStartOf } from './lockfile';

export type SessionStatus = 'idle' | 'busy' | 'shell' | 'waiting';

export interface SessionEntry {
  pid: number;
  kind: 'interactive' | 'bg';
  status: SessionStatus;
  /** ms epoch; stamps the START of `status`, not the last sign of life. */
  statusUpdatedAt: number;
  /** What a `waiting` session waits on, as the harness words it ("permission prompt"). */
  waitingFor?: string;
  cwd: string;
  name: string;
  messagingSocketPath: string;
  sessionId?: string;
  /** The Claude Code version this session runs, which an update on disk does not change. */
  version?: string;
  procStart: string;
  pidDomain: string;
}

/** This machine's pid domain, in the registry's own spelling, read off a live
 *  entry: `linux:<contents of /etc/machine-id>:<the /proc/self/ns/pid link
 *  target>`. Distinguishes a container's pid namespace from the host's when both
 *  share a config dir. Null on any platform that doesn't publish these.
 *
 *  The spelling can only be confirmed against a real registry file — a test that
 *  builds the fixture from this same function agrees with itself no matter what
 *  it computes, so a mismatch here reads as "no live sessions" and silently
 *  disables every consumer. */
function localPidDomain(): string | null {
  if (os.platform() !== 'linux') return null;
  try {
    const machineId = fs.readFileSync('/etc/machine-id', 'utf-8').trim();
    const ns = pidNamespace();
    return ns ? `linux:${machineId}:${ns}` : null;
  } catch {
    return null;
  }
}

const STATUSES = new Set(['idle', 'busy', 'shell', 'waiting']);

function parseEntry(raw: string): SessionEntry | null {
  let e: any;
  try {
    e = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object') return null;
  if (typeof e.pid !== 'number' || !Number.isInteger(e.pid) || e.pid <= 0) return null;
  if (typeof e.status !== 'string' || !STATUSES.has(e.status)) return null;
  if (typeof e.statusUpdatedAt !== 'number') return null;
  return e as SessionEntry;
}

/**
 * Validated live sessions from the registry.
 *
 * An entry survives only if it parses, its pid is alive, and — where the
 * platform publishes them — its `procStart` matches `/proc/<pid>/stat` and its
 * `pidDomain` matches ours. Both extra checks are SKIPPED, never failed, when
 * the source is unreadable: a macOS host has no `/proc`, and refusing every
 * entry there would silently disable the consumers instead of degrading them.
 *
 * Returns [] for an absent or unreadable registry dir — "nothing validated",
 * which every caller must read as "unknown", not "no sessions".
 */
export function readRegistry(configDir?: string): SessionEntry[] {
  const dir = path.join(configDir ?? defaultConfigDir(), 'sessions');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const domain = localPidDomain();
  const out: SessionEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue; // sibling <pid>.<sha>.key files
    let entry: SessionEntry | null;
    try {
      entry = parseEntry(fs.readFileSync(path.join(dir, name), 'utf-8'));
    } catch {
      continue;
    }
    if (!entry) continue;
    if (!pidAlive(entry.pid)) continue;
    const start = procStartOf(entry.pid);
    // Asymmetric with pidDomain below on purpose. An entry carrying no `procStart`
    // can't be told apart from a stale one at a reused pid, so it is dropped, not
    // skipped: if a future release stops writing the field the registry reads empty
    // and every consumer degrades, which is the safe direction. A missing pidDomain
    // only risks a cross-container collision, so that one skips.
    if (start !== null && entry.procStart !== start) continue;
    if (domain !== null && typeof entry.pidDomain === 'string' && entry.pidDomain !== domain) continue;
    out.push(entry);
  }
  return out;
}

/**
 * The managed session's own registry entry, or null.
 *
 * Keyed on `runtime.session_pid`, which the resident's SessionStart hook
 * stamps from its own ppid (startup-context.ts stampSessionEnv). Nothing else
 * identifies it: guest sessions share the hermit's `cwd`, and the tmux pane pid
 * is the wrapper shell, not claude. Null is normal — a session that booted
 * before the stamp existed has no `session_pid`, and every caller falls back to
 * the behavior it had before this file.
 */
export function findResident(runtime: any, configDir?: string): SessionEntry | null {
  const pid = runtime?.session_pid;
  if (typeof pid !== 'number') return null;
  return readRegistry(configDir).find((e) => e.pid === pid) ?? null;
}

// The name a peer must address to reach the resident. `peer_name` is only the
// name the resident *requested* at boot: Claude Code renames a session that
// collides with a live one already holding it, so the registry entry's own
// `name` is authoritative and `peer_name` is the fallback for a resident that
// booted before the `session_pid` stamp existed (or on a host whose registry
// can't be validated). The registry is read under the resident's own recorded
// config dir: a guest may have been launched with a different CLAUDE_CONFIG_DIR.
// Empty means there is no addressable resident.
export function residentPeerName(agentDir: string): string {
  const runtime = readRuntimeJson(path.resolve(agentDir, 'state'));
  if (!runtime) return '';
  const configDir = typeof runtime.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : undefined;
  const registered = findResident(runtime, configDir);
  if (registered && typeof registered.name === 'string' && registered.name) return registered.name;
  return typeof runtime.peer_name === 'string' ? runtime.peer_name : '';
}

/** The file of one session, its pid not checked. Null on any read failure. */
function readEntry(pid: number, configDir?: string): SessionEntry | null {
  try {
    return parseEntry(fs.readFileSync(path.join(configDir ?? defaultConfigDir(), 'sessions', `${pid}.json`), 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Whether the stamped resident has a registry entry from another pid domain, the
 * case where `findResident` returns null without meaning "gone". A shell command
 * in Claude Code's sandbox runs in its own pid namespace, so from there the
 * resident's pid cannot be probed. True only on that evidence; any read failure,
 * a missing stamp, or a platform without pid domains reads false.
 */
export function residentInOtherPidNamespace(runtime: any, configDir?: string): boolean {
  const pid = runtime?.session_pid;
  const domain = localPidDomain();
  if (typeof pid !== 'number' || domain === null) return false;
  const entry = readEntry(pid, configDir);
  return typeof entry?.pidDomain === 'string' && entry.pidDomain !== domain;
}

/**
 * The Claude Code version of the resident's session `sessionId`, or null. A sandboxed
 * shell cannot probe the resident's pid, so the matching session id is the proof here.
 */
export function sessionVersion(stateDir: string, sessionId: string): string | null {
  const runtime = readRuntimeJson(stateDir);
  if (typeof runtime?.session_pid !== 'number') return null;
  const entry = readEntry(runtime.session_pid, runtime.config_dir);
  return entry?.sessionId === sessionId && typeof entry.version === 'string' ? entry.version : null;
}

/**
 * Whether this process may write the resident identity fields on runtime.json
 * (`cc_session_id`, `session_pid`, `inbox_socket`, …). True when no live entry holds
 * the stamp, or when the live entry IS this process's parent — the incumbent
 * restamping itself on resume/compact/clear, or refreshing it from a Stop hook.
 *
 * False for a `claude` the resident launched from its own pane: it inherits
 * HERMIT_MANAGED through the environment, so that marker cannot tell the two apart,
 * but it runs under a different pid. Callers are hooks, whose parent is the claude
 * process itself (argv form in hooks.json, no shell between).
 *
 * Unreadable registry resolves to null and returns true — fail-open, matching the
 * behavior every consumer here had before the check existed.
 */
export function ownsResidentIdentity(runtime: any): boolean {
  const configDir = typeof runtime?.config_dir === 'string' ? runtime.config_dir : undefined;
  const incumbent = findResident(runtime, configDir);
  return !incumbent || incumbent.pid === process.ppid;
}
