import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import { ENV_VAR_RE, isLoopbackUrl } from '../validate-config';
import { readSettledConfig } from './config-read';
import { writeFileAtomic } from './md-write';

const resultFile = (root: string) => path.join(root, 'state/watchdog-ping.json');
const results = ['ok', 'http_error', 'timeout', 'network_error', 'spawn_failed', 'missing', 'invalid', 'dialog_open'];

function address(root: string, name: string): URL | 'missing' | 'invalid' {
  if (!ENV_VAR_RE.test(name)) return 'invalid';
  let raw: string | undefined;
  try { raw = parseEnv(fs.readFileSync(path.join(root, '..', '.env'), 'utf8'))[name]; }
  catch { return 'missing'; }
  if (!raw) return 'missing';
  try {
    const url = new URL(raw);
    if (url.username || url.password) return 'invalid';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackUrl(raw))) return url;
  } catch { /* Never print parser errors containing the address. */ }
  return 'invalid';
}

function save(root: string, name: string, result: string): void {
  try { writeFileAtomic(resultFile(root), JSON.stringify({ name, result }) + '\n'); }
  catch { /* Best effort only. */ }
}

// CLI only. Scheduled doctor findings can be delivered to chat.
export function pingStatus(root: string): string {
  const { enabled, ping_url_env: name } = readSettledConfig(root).watchdog;
  if (!name) return 'off';
  const target = address(root, name);
  let last = 'none';
  try {
    const saved = JSON.parse(fs.readFileSync(resultFile(root), 'utf8'));
    if (saved.name === name && results.includes(saved.result)) last = saved.result;
  } catch { /* No result yet. */ }
  return [target instanceof URL ? 'configured' : target, ...(!enabled ? ['restart_disabled'] : []), 'last=' + last].join(' ');
}

/** Records why this tick made no call, for doctor. */
export function holdPing(root: string, name: string): void {
  save(root, name, 'dialog_open');
}

export function launchPing(root: string, name: string): void {
  if (!ENV_VAR_RE.test(name)) return;
  const failed = () => save(root, name, 'spawn_failed');
  try {
    const child = spawn(process.execPath, ['--config=/dev/null', '--no-env-file', import.meta.path, name], {
      cwd: root, detached: true, stdio: 'ignore',
    });
    child.on('error', failed);
    child.unref();
  } catch { failed(); }
}

async function send(root: string, name: string): Promise<string> {
  const url = address(root, name);
  if (!(url instanceof URL)) return url;
  const signal = AbortSignal.timeout(3000);
  try {
    // A plaintext loopback request must never carry its path through an inherited proxy.
    const response = await fetch(url, { signal, redirect: 'manual', proxy: isLoopbackUrl(url.href) ? false : undefined });
    await response.body?.cancel();
    return response.ok ? 'ok' : 'http_error';
  } catch { return signal.aborted ? 'timeout' : 'network_error'; }
}

if (import.meta.main) {
  const root = process.cwd();
  const name = process.argv[2];
  save(root, name, await send(root, name));
}
