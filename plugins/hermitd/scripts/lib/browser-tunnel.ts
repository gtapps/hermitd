import fs from 'node:fs';
import path from 'node:path';
import { Resolver } from 'node:dns/promises';
import { downloadVerified } from '../browser-install';
import { BROWSER_PINS } from './browser-pins';
import { browserDataDir, browserSocketDir } from './browser-runtime';
import { readJson } from './cli';
import { writeFileAtomic } from './md-write';

/** Private to this agent's user. Nothing here is a project file, so no backup or search ever sees it. */
export function linkDir(dir: string): string {
  return path.join(browserSocketDir(dir), 'link');
}
export const linkControlSocket = (dir: string): string => path.join(linkDir(dir), 'control.sock');
export interface Tunnel { host: string; stop: () => void; exited: Promise<unknown> }
export interface TunnelOptions {
  binary?: string; signal?: AbortSignal; waitMs?: number;
  /** Resolves once the new name is in Cloudflare's own DNS. */
  published?: (host: string) => Promise<void>;
}
export type TunnelStart = (dir: string, socket: string, options?: TunnelOptions) => Promise<Tunnel>;

async function installCloudflared(data = browserDataDir()): Promise<string> {
  const { version, checksums } = BROWSER_PINS.cloudflared;
  const arch = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, keyof typeof checksums>)[process.arch];
  if (process.platform !== 'linux' || !arch) throw new Error('tunnel_unsupported');
  const target = path.join(data, `cloudflared-${version}`);
  if (fs.existsSync(target)) return target;
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  // Agents on one host share this folder: each writes its own copy, and the last rename wins.
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await downloadVerified(`https://github.com/cloudflare/cloudflared/releases/download/${version}/cloudflared-linux-${arch}`, temp, 'sha256', checksums[arch]);
    fs.chmodSync(temp, 0o755);
    fs.renameSync(temp, target);
  } finally { fs.rmSync(temp, { force: true }); }
  for (const name of fs.readdirSync(data)) if (/^cloudflared-[\d.]+$/.test(name) && path.join(data, name) !== target) fs.rmSync(path.join(data, name), { force: true });
  return target;
}

/**
 * Asks Cloudflare's own name server, never the system resolver: a lookup made too early is remembered
 * as "no such name" by the resolver the person's phone may share. Gives up after 20 seconds, because
 * the network guard answers every DNS query itself.
 */
async function namePublished(host: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  let resolver: Resolver | undefined;
  while (Date.now() < deadline) {
    try {
      if (!resolver) {
        const system = new Resolver({ timeout: 2000, tries: 1 });
        const [server] = await system.resolveNs('trycloudflare.com');
        const own = new Resolver({ timeout: 2000, tries: 1 });
        own.setServers([(await system.resolve4(server))[0]]);
        resolver = own;
      }
      if ((await resolver.resolve4(host)).length) return;
    } catch {}
    await Bun.sleep(1000);
  }
}

/** Opens a Cloudflare quick tunnel whose only origin is `socket`. Errors are the refusal reasons people hear about. */
export const startTunnel: TunnelStart = async (dir, socket, options = {}) => {
  const binary = options.binary ?? await installCloudflared().catch(error => {
    throw new Error(error?.message === 'tunnel_unsupported' ? 'tunnel_unsupported' : 'tunnel_download_failed');
  });
  options.signal?.throwIfAborted();
  const folder = linkDir(dir);
  const config = path.join(folder, 'tunnel.yml');
  fs.writeFileSync(config, `ingress:\n  - service: unix:${socket}\n`, { mode: 0o600 });
  // --url only selects quick-tunnel mode: the config's ingress decides the origin. A bare environment
  // keeps the operator's own tunnel settings and the credential proxy out.
  const child = Bun.spawn([binary, 'tunnel', '--no-autoupdate', '--config', config, '--url', 'http://127.0.0.1:9', '--grace-period', '0s', '--metrics', '127.0.0.1:0'],
    { env: { PATH: process.env.PATH ?? '', HOME: folder }, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' });
  const stop = () => { child.kill(); };
  options.signal?.addEventListener('abort', stop);
  void child.exited.then(() => options.signal?.removeEventListener('abort', stop));
  const timer = setTimeout(stop, options.waitMs ?? 45_000);
  // Written after the timer is set, so a full disk cannot leave a tunnel running.
  writeFileAtomic(path.join(folder, 'tunnel.json'), JSON.stringify({ pid: child.pid }) + '\n', 0o600);
  let host: string | undefined, registered = false, limited = false;
  const ready = Promise.withResolvers<void>();
  void (async () => {
    const decoder = new TextDecoder();
    let tail = '';
    // Read to the end: a full pipe would stall the tunnel.
    for await (const chunk of child.stderr) {
      if (registered) continue;
      tail += decoder.decode(chunk, { stream: true });
      limited ||= /\b429\b|too many requests/i.test(tail);
      host ??= tail.match(/https:\/\/((?!api\.)[a-z0-9-]+\.trycloudflare\.com)\b/)?.[1];
      registered = !!host && /registered tunnel connection/i.test(tail);
      if (registered) { tail = ''; ready.resolve(); }
      else tail = tail.slice(-8192);
    }
    ready.resolve();
  })();
  await ready.promise;
  clearTimeout(timer);
  if (!registered || !host) {
    stop();
    throw new Error(limited ? 'cloudflare_limit' : 'cloudflare_unavailable');
  }
  await (options.published ?? namePublished)(host);
  if (child.exitCode !== null || child.signalCode !== null || options.signal?.aborted) { stop(); throw new Error('cloudflare_unavailable'); }
  return { host, stop, exited: child.exited };
};

/** Ends a tunnel left by a viewer that was killed. The recorded pid may belong to another program by now. */
export function stopStaleTunnel(dir: string): void {
  const record = path.join(linkDir(dir), 'tunnel.json');
  const pid = readJson(record)?.pid;
  if (Number.isInteger(pid) && pid > 1) {
    try {
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(path.join(linkDir(dir), 'tunnel.yml'))) process.kill(pid, 'SIGKILL');
    } catch {}
  }
  fs.rmSync(record, { force: true });
}
