// Shared read-only source readers for hermit-audit and health-snapshot.

import fs from 'node:fs';
import path from 'node:path';

export type Json = any;
export type Status = 'ok' | 'unavailable' | 'error';
export interface Source { status: Status; from: string; data: Json; note?: string }

const PLUGIN_ROOT = path.resolve(import.meta.dir, '../..');
export const CHILD_TIMEOUT_MS = 60_000;

export async function verb(
  stateDir: string,
  from: string,
  script: string,
  args: string[],
  timeoutMs = CHILD_TIMEOUT_MS,
): Promise<Source> {
  const proc = Bun.spawn([process.execPath, path.join(PLUGIN_ROOT, 'scripts', script), ...args], {
    cwd: path.dirname(stateDir),
    env: { ...process.env, AGENT_DIR: stateDir },
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
  });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (code !== 0) return { status: 'error', from, data: { exit: code } };
  let data: Json;
  try { data = JSON.parse(stdout); } catch { return { status: 'error', from, data: null }; }
  const unavailable = data && typeof data === 'object' && !Array.isArray(data)
    && (data.status === 'unavailable' || 'error' in data);
  return { status: unavailable ? 'unavailable' : 'ok', from, data };
}

export function file(from: string, read: () => Json): Source {
  try { return { status: 'ok', from, data: read() }; }
  catch { return { status: 'unavailable', from, data: null }; }
}

export const readJsonFile = (p: string): Json => JSON.parse(fs.readFileSync(p, 'utf8'));
