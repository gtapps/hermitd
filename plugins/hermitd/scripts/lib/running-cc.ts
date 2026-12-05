/**
 * The Claude Code version the resident session is running. Claude Code can update its
 * files on disk while a session runs, so `claude --version` from a new process can be
 * newer than the session; a plugin whose minimum sits between the two does not load there.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readTailLines, transcriptDirFor } from './cc-compat';
import { readRuntimeJson } from './runtime';
import { findResident } from './session-registry';
import { cmpSemver } from './semver';

const VERSION = /^\d+\.\d+\.\d+/;
const TAIL_BYTES = 256 * 1024;

/** The `version` Claude Code stamps on the newest entry of the resident's transcript. */
function transcriptVersion(hermitDir: string, runtime: Record<string, any>): string | null {
  const session = runtime.cc_session_id;
  if (typeof session !== 'string' || !/^[A-Za-z0-9-]+$/.test(session)) return null;
  const configDir = typeof runtime.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : undefined;
  const file = path.join(transcriptDirFor(path.dirname(path.resolve(hermitDir)), configDir), `${session}.jsonl`);
  if (!fs.existsSync(file)) return null;
  const { lines } = readTailLines(file, TAIL_BYTES);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const version = JSON.parse(lines[i]).version;
      if (typeof version === 'string' && VERSION.test(version)) return version;
    } catch {}
  }
  return null;
}

/** Linux only: ask the session's own executable, which stays readable after an on-disk update. */
function processVersion(runtime: Record<string, any>): string | null {
  const pid = Number(runtime.session_pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // Only a live registry entry from this pid namespace proves the pid is still the resident.
  const configDir = typeof runtime.config_dir === 'string' && runtime.config_dir ? runtime.config_dir : undefined;
  if (!findResident(runtime, configDir)) return null;
  const exe = `/proc/${pid}/exe`;
  if (!fs.existsSync(exe)) return null;
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000 });
  // A Node-hosted install's executable is node itself; only a Claude Code answer counts.
  return /\(Claude Code\)/.test(r.stdout ?? '') ? r.stdout.match(VERSION)?.[0] ?? null : null;
}

/** The running resident's Claude Code version, or null when there is no readable session. */
export function runningClaudeVersion(hermitDir: string): string | null {
  const runtime = readRuntimeJson(path.join(hermitDir, 'state'));
  if (!runtime) return null;
  try {
    return transcriptVersion(hermitDir, runtime) ?? processVersion(runtime);
  } catch {
    return null;
  }
}

/** The Claude Code version a new process starts with, or null when `claude` does not answer. */
export function installedClaudeVersion(): string | null {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 ? (r.stdout ?? '').match(VERSION)?.[0] ?? null : null;
}

/** The session runs an older Claude Code than the one on disk, which a restart would load. */
export function sessionBehind(running: string | null, installed: string | null): boolean {
  const known = (v: string | null): v is string => !!v && VERSION.test(v);
  return known(running) && known(installed) && cmpSemver(installed, running) > 0;
}
