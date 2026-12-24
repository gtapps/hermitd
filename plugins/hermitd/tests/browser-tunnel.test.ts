import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { browserSocketDir } from '../scripts/lib/browser-runtime';
import { linkDir, startTunnel, stopStaleTunnel } from '../scripts/lib/browser-tunnel';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('browser-tunnel-');
const socketDirs: string[] = [];
afterAll(() => { cleanup(); for (const dir of socketDirs) fs.rmSync(dir, { recursive: true, force: true }); });

/** A stand-in cloudflared: records how it was called, prints `lines`, then stays up or exits. */
function fixture(lines: string[], end = 'exec sleep 60') {
  const dir = freshDir();
  socketDirs.push(browserSocketDir(dir));
  fs.mkdirSync(linkDir(dir), { recursive: true, mode: 0o700 });
  const binary = path.join(dir, 'cloudflared');
  fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\nenv > '${dir}/env'\n${lines.map(line => `echo '${line}' >&2`).join('\n')}\n${end}\n`, { mode: 0o755 });
  return { dir, binary, options: { binary, published: async () => {} } };
}
/** Resolves when the process has exited; a tunnel left running fails on the test timeout. */
async function gone(pid: number) { while (true) try { process.kill(pid, 0); await Bun.sleep(5); } catch { return; } }
const READY = ['INF Requesting new quick Tunnel on trycloudflare.com...', 'INF |  https://made-up-words.trycloudflare.com  |', 'INF Registered tunnel connection connIndex=0'];

test('the tunnel serves only the given socket and inherits none of the agent environment', async () => {
  const f = fixture(READY);
  process.env.TUNNEL_TOKEN = 'made-up'; process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  try {
    const tunnel = await startTunnel(f.dir, '/run/made-up.sock', f.options);
    expect(tunnel.host).toBe('made-up-words.trycloudflare.com');
    const args = fs.readFileSync(path.join(f.dir, 'args'), 'utf8').split('\n');
    expect(args).toContain('--no-autoupdate');
    expect(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8')).toBe('ingress:\n  - service: unix:/run/made-up.sock\n');
    expect(fs.readFileSync(path.join(f.dir, 'env'), 'utf8')).not.toMatch(/TUNNEL_TOKEN|PROXY/);
    tunnel.stop();
    await tunnel.exited;
  } finally { delete process.env.TUNNEL_TOKEN; delete process.env.HTTPS_PROXY; }
});

test('a Cloudflare refusal is told apart from any other failure', async () => {
  const limited = fixture(['ERR Error unmarshaling QuickTunnel response: error code: 1015 status_code="429 Too Many Requests"'], 'exit 1');
  await expect(startTunnel(limited.dir, '/run/x.sock', limited.options)).rejects.toThrow('cloudflare_limit');
  const broken = fixture(['ERR failed to request quick Tunnel'], 'exit 1');
  await expect(startTunnel(broken.dir, '/run/x.sock', broken.options)).rejects.toThrow('cloudflare_unavailable');
  const silent = fixture([READY[0]]);
  await expect(startTunnel(silent.dir, '/run/x.sock', { ...silent.options, waitMs: 200 })).rejects.toThrow('cloudflare_unavailable');
  const died = fixture(READY);
  await expect(startTunnel(died.dir, '/run/x.sock', { binary: died.binary, published: async () => {
    const { pid } = JSON.parse(fs.readFileSync(path.join(linkDir(died.dir), 'tunnel.json'), 'utf8'));
    process.kill(pid); await gone(pid);
  } })).rejects.toThrow('cloudflare_unavailable');
});

test('stopping the viewer while a tunnel starts leaves no tunnel', async () => {
  const f = fixture([READY[0]]);
  const stopping = new AbortController();
  const starting = startTunnel(f.dir, '/run/x.sock', { ...f.options, signal: stopping.signal });
  const record = path.join(linkDir(f.dir), 'tunnel.json');
  while (!fs.existsSync(record)) await Bun.sleep(5);
  const { pid } = JSON.parse(fs.readFileSync(record, 'utf8'));
  stopping.abort();
  await expect(starting).rejects.toThrow('cloudflare_unavailable');
  await gone(pid);
});

test.skipIf(process.platform !== 'linux')('the next start kills a leftover tunnel, never a reused process id', async () => {
  const f = fixture([]);
  const record = path.join(linkDir(f.dir), 'tunnel.json');
  const config = path.join(linkDir(f.dir), 'tunnel.yml');
  const ours = Bun.spawn(['sh', '-c', 'sleep 60; :', 'cloudflared', config]);
  const unrelated = Bun.spawn(['sleep', '60']);
  try {
    fs.writeFileSync(record, JSON.stringify({ pid: unrelated.pid })); stopStaleTunnel(f.dir);
    expect(unrelated.exitCode).toBeNull();
    expect(unrelated.signalCode).toBeNull();
    fs.writeFileSync(record, JSON.stringify({ pid: ours.pid })); stopStaleTunnel(f.dir);
    await ours.exited;
    expect(ours.signalCode).toBe('SIGKILL');
    expect(fs.existsSync(record)).toBe(false);
  } finally { ours.kill(); unrelated.kill(); }
});
