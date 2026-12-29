import fs from 'node:fs';
import path from 'node:path';
import { Resolver } from 'node:dns/promises';
import { downloadVerified } from '../browser-install';
import { BROWSER_PINS } from './browser-pins';
import { browserDataDir, browserSocketDir } from './browser-runtime';
import { readSettledConfig } from './config-read';
import { isContainer } from './container';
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
  /** Resolves only after a positive DNS answer. */
  published?: (host: string, signal: AbortSignal, guarded: boolean) => Promise<void>;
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

interface PublicationResolver {
  resolveNs(name: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  setServers(servers: string[]): void;
}
const dnsResolver = () => new Resolver({ timeout: 2000, tries: 1 });

/** Prefer the authority so an early miss cannot poison a cache shared with the phone. */
export async function namePublished(host: string, signal: AbortSignal, guarded: boolean,
  makeResolver: () => PublicationResolver = dnsResolver, now = Date.now, sleep: (ms: number) => Promise<void> = Bun.sleep) {
  const started = now();
  const system = makeResolver();
  // Both guard modes redirect port 53, even if nameserver discovery succeeds.
  let resolver = system;
  if (!guarded) {
    try {
      const [server] = await system.resolveNs('trycloudflare.com');
      const own = makeResolver();
      own.setServers([(await system.resolve4(server))[0]]);
      resolver = own;
    } catch {
      // Discovery unavailable. The system resolver still has to give a positive answer.
    }
  }
  // Include discovery in the budget. Leave room for a cached negative answer to expire after 60s.
  const deadline = () => started + (resolver === system ? 72_000 : 60_000);
  let answered = false, failures = 0;
  while (now() < deadline()) {
    if (resolver === system && now() < started + 5000) await sleep(started + 5000 - now());
    signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A resolver can spend its timeout on each configured server.
      const addresses = await Promise.race([
        resolver.resolve4(host),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('address_check_failed')), deadline() - now());
        }),
      ]);
      if (addresses.length && now() < deadline()) return;
      answered = true;
      failures = 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTFOUND' || code === 'ENODATA') {
        answered = true;
        failures = 0;
      } else if (!answered && resolver !== system && now() < deadline()) {
        // Discovery can work even where only the local resolver may send DNS queries.
        resolver = system;
        continue;
      } else if (++failures >= 3) break;
    } finally { clearTimeout(timer); }
    await sleep(Math.min(1000, Math.max(0, deadline() - now())));
  }
  throw new Error(!answered || failures >= 3 ? 'address_check_failed' : 'address_not_published');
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
  const publication = new AbortController();
  void child.exited.then(() => publication.abort(new Error('cloudflare_unavailable')));
  try {
    const guarded = isContainer() && readSettledConfig(dir).docker?.security?.network?.enabled === true;
    await (options.published ?? namePublished)(host, publication.signal, guarded);
  } catch (error) {
    stop();
    throw error;
  }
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
