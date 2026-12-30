// The public takeover door: everything a stranger, a preview or a second browser can try, and every way a link ends.
import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { createBrowserViewer } from '../scripts/browser-viewer';
import { browserLease } from '../scripts/lib/browser-lease';
import { browserSocketDir } from '../scripts/lib/browser-runtime';
import { linkDir } from '../scripts/lib/browser-tunnel';
import { linkHost, linkRoute } from '../scripts/lib/browser-link';
import { mutateTask, readTasks } from '../scripts/lib/tasks';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('browser-link-');
const socketDirs: string[] = [];
afterAll(() => { cleanup(); for (const dir of socketDirs) fs.rmSync(dir, { recursive: true, force: true }); });

const HOST = 'agent.example.test';
const MINUTE = 60_000;

type Viewer = ReturnType<typeof createBrowserViewer>;
function fixture(browser: Record<string, unknown> = { link_url: `https://${HOST}` }) {
  const dir = freshDir();
  socketDirs.push(browserSocketDir(dir));
  const configure = (extra: Record<string, unknown>) => fs.writeFileSync(path.join(dir, 'config.json'),
    JSON.stringify({ chat_commands: { $access: 1 }, channels: { discord: {} }, grants: { 'browser:control': extra.revoked ? [] : ['discord:admin', 'tailscale:other'] }, browser: { host: '127.0.0.1', port: 1, ...browser, ...extra } }));
  configure({});
  const novncRoot = path.join(dir, 'novnc');
  fs.mkdirSync(path.join(novncRoot, 'core'), { recursive: true });
  fs.writeFileSync(path.join(novncRoot, 'core/rfb.js'), 'export default class RFB {}');
  const vncSocket = path.join(dir, 'vnc.sock');
  const vnc = Bun.listen({ unix: vncSocket, socket: { data(socket, data) { socket.write(data); } } });
  const clock = { refusal: '', now: Date.now(), alive: true, reset: async () => 0 };
  const tunnels: { socket: string; stopped: boolean; exit: () => void }[] = [];
  const start = () => createBrowserViewer({ dir, novncRoot, vncSocket, display: null, chromeAlive: () => clock.alive, now: () => clock.now,
    address: { hostname: '127.0.0.1', port: 0 }, probe: 'made-up-probe', resetViewport: () => clock.reset(),
    tunnel: async (_dir, socket) => {
      if (clock.refusal) throw new Error(clock.refusal);
      const exited = Promise.withResolvers<void>();
      const tunnel = { socket, stopped: false, exit: () => exited.resolve() };
      tunnels.push(tunnel);
      return { host: 'made-up.trycloudflare.com', stop() { tunnel.stopped = true; }, exited: exited.promise };
    } });
  const viewer: Viewer = start();
  const task = (mutateTask(dir, 'open', undefined, { title: 'Login', requester: 'discord:user', done: 'signed in' }, '') as { id: string }).id;
  mutateTask(dir, 'block', task, { 'waiting-on': 'admin', 'waiting-label': 'discord:admin', 'status-line': 'Login', next: 'Hand back' }, '');
  const origin = () => `http://127.0.0.1:${viewer.addressServer!.port}`;
  const open = async () => {
    const result = await viewer.openLink(task, 'discord:admin');
    if (result.status !== 'open') throw new Error(result.reason);
    return new URL(result.url);
  };
  /** One browser: keeps its cookie and sends what a page on the link would send. */
  const visitor = (url: URL) => {
    let cookie = '';
    const send = async (route: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
      const response = await fetch(origin() + url.pathname + route, { redirect: 'manual', ...init,
        headers: { Host: url.host, ...(init.method === 'POST' ? { Origin: url.origin } : {}), ...(cookie ? { Cookie: cookie } : {}), ...init.headers } });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return response;
    };
    return { send, post: (route: string, headers = {}) => send(route, { method: 'POST', headers }), get cookie() { return cookie; },
      socket: (generation: number, headers: Record<string, string> = {}) => new WebSocket(`${origin().replace('http:', 'ws:')}${url.pathname}socket?generation=${generation}`,
        { protocols: ['binary'], headers: { Host: url.host, Origin: url.origin, Cookie: cookie, ...headers } }) };
  };
  const state = () => browserLease('inspect', undefined, dir, clock.now, { chromeAlive: () => clock.alive });
  const ledger = () => fs.readFileSync(path.join(dir, 'state/browser-links.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { dir, configure, clock, tunnels, viewer, start, task, origin, open, visitor, state, ledger, stop() { viewer.stop(); vnc.stop(true); } };
}
const settled = (ws: WebSocket) => new Promise<'open' | 'refused'>(resolve => { ws.onopen = () => resolve('open'); ws.onerror = () => resolve('refused'); });
const closed = (ws: WebSocket) => new Promise<void>(resolve => { ws.onclose = () => resolve(); });

test('without the exact link every request gets the same answer', async () => {
  const f = fixture(); try {
    const before = await fetch(f.origin() + '/', { headers: { Host: HOST } });
    const url = await f.open();
    expect(url.pathname).toMatch(/^\/[0-9a-f]{64}\/$/);
    const secret = url.pathname.slice(1, -1);
    const wrong = (secret[0] === '0' ? '1' : '0') + secret.slice(1);
    const answers = [[before.status, await before.text()]];
    for (const [route, host] of [['/', HOST], ['/status', HOST], ['/core/rfb.js', HOST], ['/takeover', HOST], [`/${wrong}/`, HOST], [`/${secret.slice(0, 32)}/`, HOST],
      [`/${secret.toUpperCase()}x/`, HOST], [`/${secret}/`, 'evil.example.test'], [`/${secret}/`, new URL(f.origin()).host]]) {
      for (const method of ['GET', 'POST']) {
        const response = await fetch(f.origin() + route, { method, redirect: 'manual', headers: { Host: host, Origin: `https://${host}` } });
        answers.push([response.status, await response.text()]);
        expect(response.headers.get('set-cookie')).toBeNull();
      }
    }
    expect(new Set(answers.map(answer => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0][0]).toBe(404);
    expect(f.state().human).toBeNull();
  } finally { f.stop(); }
});

test('an identity header opens nothing on the link door and changes nobody', async () => {
  const f = fixture(); try {
    const url = await f.open();
    const forged = { 'Tailscale-User-Login': 'other', 'X-Forwarded-User': 'other', 'X-Forwarded-Host': HOST };
    for (const route of ['/', '/status', '/takeover']) expect((await fetch(f.origin() + route, { method: route === '/takeover' ? 'POST' : 'GET', headers: { Host: HOST, Origin: url.origin, ...forged } })).status).toBe(404);
    const phone = f.visitor(url);
    expect((await phone.post('takeover', forged)).status).toBe(200);
    expect(f.state().human!.login).toBe('discord:admin');
    // Holding control does not let a second browser in by naming the holder.
    expect((await f.visitor(url).post('takeover', { 'Tailscale-User-Login': 'other' })).status).toBe(409);
  } finally { f.stop(); }
});

test('the link does not work on the Tailscale listener', async () => {
  const f = fixture(); try {
    const url = await f.open();
    const server = f.viewer.serveTailnet({ hostname: '127.0.0.1', port: 0 });
    f.configure({ port: server.port });
    const base = `http://127.0.0.1:${server.port}`;
    expect((await fetch(base + url.pathname)).status).toBe(403);
    expect((await fetch(base + url.pathname, { headers: { Host: HOST } })).status).toBe(403);
    expect((await fetch(base + url.pathname, { headers: { 'Tailscale-User-Login': 'other' } })).status).toBe(404);
    expect((await fetch(base + '/', { headers: { 'Tailscale-User-Login': 'other' } })).status).toBe(200);
  } finally { f.stop(); }
});

test('previews and HEAD requests leave the link free for the person', async () => {
  const f = fixture(); try {
    const url = await f.open();
    for (let i = 0; i < 3; i++) {
      const preview = await f.visitor(url).send('');
      expect(preview.status).toBe(200);
      const html = await preview.text();
      for (const word of ['discord:admin', f.task]) expect(html).not.toContain(word);
    }
    await f.visitor(url).send('', { method: 'HEAD' });
    const bare = await fetch(f.origin() + url.pathname.slice(0, -1), { redirect: 'manual', headers: { Host: HOST } });
    expect([bare.status, bare.headers.get('location')]).toEqual([308, url.pathname]);
    expect(f.state().human).toBeNull();
    expect(f.ledger().map(row => row.event)).toEqual(['created']);
    const phone = f.visitor(url);
    const page = await phone.send('');
    for (const [name, value] of [['cache-control', 'no-store'], ['x-robots-tag', 'noindex'], ['referrer-policy', 'same-origin'], ['content-security-policy', "frame-ancestors 'none'"]]) expect(page.headers.get(name)).toBe(value);
    expect(page.headers.get('set-cookie')).toMatch(new RegExp(`^visitor=[0-9a-f]{64}; Path=${url.pathname}; Max-Age=3600; HttpOnly; Secure; SameSite=Strict$`));
    expect((await phone.send('core/rfb.js')).status).toBe(200);
    expect(await (await phone.send('status')).json()).toEqual({ in_use: false });
    const take = await phone.post('takeover');
    expect(take.status).toBe(200);
    expect(Object.keys(await take.json() as object).sort()).toEqual(['generation', 'switchable']);
    expect(f.state().human).toMatchObject({ login: 'discord:admin', task: f.task });
  } finally { f.stop(); }
});

test('of many simultaneous first taps exactly one gets the browser', async () => {
  const f = fixture(); try {
    const url = await f.open();
    // A page resize is pending, so every tap arrives before the first one has finished.
    fs.mkdirSync(browserSocketDir(f.dir), { recursive: true });
    fs.writeFileSync(path.join(browserSocketDir(f.dir), 'viewport-override'), '');
    f.clock.reset = async () => { await Bun.sleep(100); return 0; };
    const taps = Array.from({ length: 12 }, () => f.visitor(url));
    await Promise.all(taps.slice(0, 6).map(tap => tap.send('')));
    const statuses = await Promise.all(taps.map(async tap => (await tap.post('takeover')).status));
    expect(statuses.filter(status => status === 200)).toHaveLength(1);
    expect(statuses.filter(status => status === 409)).toHaveLength(11);
    const winner = taps[statuses.indexOf(200)], loser = taps[statuses.indexOf(409)];
    const { generation } = f.state().human!;
    for (const route of [`hand-back?generation=${generation}`, `reconnect?generation=${generation}`, `display?generation=${generation}&mode=desktop`, 'takeover']) expect((await loser.post(route)).status).toBe(409);
    expect(await settled(loser.socket(generation))).toBe('refused');
    expect(await settled(loser.socket(generation, { Cookie: `visitor=${'0'.repeat(64)}` }))).toBe('refused');
    expect(await (await loser.send('status')).json()).toEqual({ in_use: true });
    expect(await (await winner.send('status')).json()).toEqual({ in_use: false });
    expect(f.state().human!.generation).toBe(generation);
  } finally { f.stop(); }
});

test('another site cannot act through the holder', async () => {
  const f = fixture(); try {
    const url = await f.open();
    const phone = f.visitor(url);
    await phone.send('');
    for (const origin of ['https://evil.example', `http://${HOST}`, `https://${HOST}.evil.example`, 'null', '']) expect((await phone.post('takeover', { Origin: origin })).status).toBe(403);
    expect(f.state().human).toBeNull();
    const { generation } = await (await phone.post('takeover')).json() as { generation: number };
    expect((await phone.post(`hand-back?generation=${generation}`, { Origin: 'https://evil.example' })).status).toBe(403);
    expect(await settled(phone.socket(generation, { Origin: 'https://evil.example' }))).toBe('refused');
    expect(f.state().human!.generation).toBe(generation);
  } finally { f.stop(); }
});

test('the holder drives the page, survives a reload and hands back', async () => {
  const f = fixture(); try {
    const waiting = readTasks(f.dir)[0].waiting_since;
    const url = await f.open();
    const phone = f.visitor(url);
    await phone.send('');
    const { generation } = await (await phone.post('takeover')).json() as { generation: number };
    const ws = phone.socket(generation);
    expect(await settled(ws)).toBe('open');
    const echoed = new Promise<string>(resolve => { ws.onmessage = async event => resolve(await new Response(event.data).text()); });
    await phone.send('status');
    ws.send(new TextEncoder().encode('typed'));
    expect(await echoed).toBe('typed');
    ws.close(); await closed(ws);
    expect((await phone.post(`reconnect?generation=${generation}`)).status).toBe(200);
    const again = phone.socket(generation);
    expect(await settled(again)).toBe('open');
    const gone = closed(again);
    expect((await phone.post(`hand-back?generation=${generation}`)).status).toBe(200);
    await gone;
    expect((await phone.send('')).status).toBe(404);
    expect((await phone.post('takeover')).status).toBe(404);
    expect(f.state().pending).toMatchObject([{ reason: 'hand_back', task: f.task, waiting_since: waiting }]);
    expect(f.ledger().at(-1)).toMatchObject({ event: 'ended', reason: 'control_ended', claimed: true });
  } finally { f.stop(); }
});

test('an unused link closes after ten minutes without waking the agent', async () => {
  const f = fixture(); try {
    const phone = f.visitor(await f.open());
    f.clock.now += 9 * MINUTE; f.viewer.sweep();
    expect((await phone.send('')).status).toBe(200);
    f.clock.now += MINUTE; f.viewer.sweep();
    expect((await phone.send('')).status).toBe(404);
    expect((await phone.post('takeover')).status).toBe(404);
    expect(f.state().pending).toEqual([]);
    expect(f.ledger().at(-1)).toMatchObject({ reason: 'not_used', claimed: false });
  } finally { f.stop(); }
});

test('leaving for ten minutes, or an hour in total, gives control back and wakes the task', async () => {
  for (const connected of [false, true]) {
    const f = fixture(); try {
      const phone = f.visitor(await f.open());
      const { generation } = await (await phone.post('takeover')).json() as { generation: number };
      if (connected) expect(await settled(phone.socket(generation))).toBe('open');
      if (connected) while (f.state().human!.disconnected_at !== null) await Bun.sleep(5);
      f.clock.now += 11 * MINUTE; f.viewer.sweep();
      expect(!!f.state().human).toBe(connected);
      f.clock.now += 49 * MINUTE; f.viewer.sweep();
      expect(f.state().human).toBeNull();
      expect(f.state().pending).toMatchObject([{ reason: 'released', task: f.task }]);
      expect((await phone.send('')).status).toBe(404);
      expect(f.ledger().at(-1).reason).toBe(connected ? 'max_time' : 'disconnected');
    } finally { f.stop(); }
  }
});

test('release, a removed admin, a changed address and another takeover each end the link', async () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ['control_ended', f => { browserLease('human-release', undefined, f.dir, f.clock.now, { chromeAlive: () => true }); }],
    ['control_ended', f => { browserLease('takeover', undefined, f.dir, f.clock.now, { chromeAlive: () => true, login: 'tailscale:other', eligible: (label: string) => ['discord:admin', 'other'].includes(label) }); }],
    ['recipient_removed', f => f.configure({ revoked: true })],
    ['turned_off', f => f.configure({ link_url: 'https://moved.example.test' })],
    ['turned_off', f => f.configure({ enabled: false })],
    ['control_ended', f => { f.clock.alive = false; }],
  ];
  for (const [reason, act] of cases) {
    const f = fixture(); try {
      const phone = f.visitor(await f.open());
      const { generation } = await (await phone.post('takeover')).json() as { generation: number };
      const ws = phone.socket(generation);
      expect(await settled(ws)).toBe('open');
      const gone = closed(ws);
      act(f); f.viewer.sweep();
      await gone;
      expect((await phone.send('')).status).toBe(404);
      expect(f.state().human?.login).not.toBe('discord:admin');
      expect(f.ledger().at(-1).reason).toBe(reason);
    } finally { f.stop(); }
  }
});

test('an unused link ends when another person takes over, even before the next check of the clock', async () => {
  for (const sweep of [true, false]) {
    const f = fixture(); try {
      const phone = f.visitor(await f.open());
      browserLease('takeover', undefined, f.dir, f.clock.now, { chromeAlive: () => true, login: 'tailscale:other', eligible: (label: string) => ['discord:admin', 'other'].includes(label) });
      if (sweep) f.viewer.sweep();
      expect((await phone.post('takeover')).status).toBe(404);
      expect(f.state().human?.login).toBe('tailscale:other');
      expect(f.ledger().at(-1)).toMatchObject({ event: 'ended', reason: 'control_ended', claimed: false });
    } finally { f.stop(); }
  }
});

test('a Tailscale takeover ends an unused link at once, even when handed back before the next check', async () => {
  const f = fixture({ link_url: `https://${HOST}`, port: 8443 }); try {
    const phone = f.visitor(await f.open());
    const tailnet = f.viewer.serveTailnet({ hostname: '127.0.0.1', port: 0 });
    const own = (route: string) => fetch(`http://127.0.0.1:${tailnet.port}${route}`, { method: 'POST',
      headers: { Host: '127.0.0.1:8443', Origin: 'https://127.0.0.1:8443', 'Tailscale-User-Login': 'other' } });
    const { epoch } = await (await own('/takeover')).json() as { epoch: number };
    expect((await own(`/hand-back?generation=${epoch}`)).status).toBe(200);
    expect((await phone.post('takeover')).status).toBe(404);
    expect(f.state().human).toBeNull();
  } finally { f.stop(); }
});

test('a late socket cannot revive a link past its disconnect limit', async () => {
  const f = fixture(); try {
    const phone = f.visitor(await f.open());
    const { generation } = await (await phone.post('takeover')).json() as { generation: number };
    f.clock.now += 10 * MINUTE + 10;
    expect(await settled(phone.socket(generation))).toBe('refused');
    expect(f.state().human).toBeNull();
    expect(f.ledger().at(-1).reason).toBe('disconnected');
  } finally { f.stop(); }
});

test('control held by an ended link is released once a busy lease frees up', async () => {
  const f = fixture(); try {
    const url = await f.open();
    expect((await f.visitor(url).post('takeover')).status).toBe(200);
    const lock = path.join(f.dir, 'state/browser-lease.json.lock');
    fs.writeFileSync(lock, String(process.ppid)); // held by another live process
    f.viewer.closeLink(url.href, 'not_delivered');
    fs.rmSync(lock);
    expect(f.state().human?.login).toBe('discord:admin');
    f.viewer.sweep();
    expect(f.state().human).toBeNull();
  } finally { f.stop(); }
});

test('a claim that cannot be written down still takes control and still times out', async () => {
  const f = fixture(); try {
    const phone = f.visitor(await f.open());
    fs.mkdirSync(path.join(linkDir(f.dir), 'claim.json', 'blocked'), { recursive: true });
    expect((await phone.post('takeover')).status).toBe(200);
    f.clock.now += 10 * MINUTE;
    f.viewer.sweep();
    expect(f.state().human).toBeNull();
    expect((await phone.send('')).status).toBe(404);
  } finally { f.stop(); }
});

test('a link that could not be delivered never closes a newer one', async () => {
  const f = fixture(); try {
    const old = await f.open(), current = await f.open();
    f.viewer.closeLink(old.href, 'not_delivered');
    expect((await f.visitor(current).send('')).status).toBe(200);
    f.viewer.closeLink(current.href, 'not_delivered');
    expect((await f.visitor(current).send('')).status).toBe(404);
  } finally { f.stop(); }
});

test('control never starts after the link has ended', async () => {
  const f = fixture(); try {
    const url = await f.open(), phone = f.visitor(url);
    fs.mkdirSync(browserSocketDir(f.dir), { recursive: true });
    fs.writeFileSync(path.join(browserSocketDir(f.dir), 'viewport-override'), '');
    f.clock.reset = async () => { f.viewer.closeLink(url.href, 'cancelled'); return 0; };
    expect((await phone.post('takeover')).status).toBe(409);
    expect(f.state().human).toBeNull();
  } finally { f.stop(); }
});

test('a stopped browser is reported, wakes the task and ends the link', async () => {
  const f = fixture(); try {
    const phone = f.visitor(await f.open());
    f.clock.alive = false;
    const lost = await phone.post('takeover');
    expect([lost.status, await lost.json()]).toEqual([409, { status: 'recovery', error: 'browser_lost' }]);
    expect(f.state().pending).toMatchObject([{ reason: 'browser_lost', task: f.task }]);
    expect((await phone.send('')).status).toBe(404);
  } finally { f.stop(); }
});

test('one link at a time: a new one replaces an unused one, never a person in control', async () => {
  const f = fixture(); try {
    const first = f.visitor(await f.open()), second = f.visitor(await f.open());
    expect((await first.send('')).status).toBe(404);
    expect((await second.post('takeover')).status).toBe(200);
    expect(await f.viewer.openLink(f.task, 'discord:admin')).toEqual({ status: 'refused', reason: 'human_has_control' });
    expect(await f.viewer.openLink(f.task, 'stranger')).toEqual({ status: 'refused', reason: 'not_an_admin' });
    f.configure({ link_url: null });
    expect(await f.viewer.openLink(f.task, 'discord:admin')).toEqual({ status: 'refused', reason: 'links_off' });
  } finally { f.stop(); }
});

test('a temporary link reaches only its own private socket and takes its tunnel with it', async () => {
  const f = fixture({ temporary_links: true }); try {
    const url = await f.open();
    expect(url.host).toBe('made-up.trycloudflare.com');
    const [tunnel] = f.tunnels;
    expect(fs.statSync(path.dirname(tunnel.socket)).mode & 0o777).toBe(0o700);
    const send = (route: string, init: RequestInit = {}) => fetch(`http://link${route}`, { ...init, unix: tunnel.socket, headers: { Host: url.host, Origin: url.origin, ...init.headers } });
    expect((await send('/')).status).toBe(404);
    expect((await send(url.pathname, { headers: { Host: HOST } })).status).toBe(404);
    const take = await send(url.pathname + 'takeover', { method: 'POST' });
    expect(take.status).toBe(200);
    // Turning links off while a person has control closes everything at once.
    f.configure({ temporary_links: false }); f.viewer.sweep();
    expect((await send(url.pathname)).status).toBe(404);
    expect(f.state().pending).toMatchObject([{ reason: 'released' }]);
    while (fs.existsSync(tunnel.socket)) await Bun.sleep(20);
    expect(tunnel.stopped).toBe(true);
  } finally { f.stop(); }
});

test('a tunnel that dies ends its link, and stopping the viewer stops the tunnel', async () => {
  const f = fixture({ temporary_links: true }); try {
    await f.open();
    f.tunnels[0].exit();
    while (f.ledger().at(-1).event !== 'ended') await Bun.sleep(5);
    expect(f.ledger().at(-1).reason).toBe('tunnel_lost');
    await f.open();
  } finally { f.stop(); }
  expect(f.tunnels.map(tunnel => [tunnel.stopped, fs.existsSync(tunnel.socket)])).toEqual([[true, false], [true, false]]);
  expect(f.ledger().at(-1).reason).toBe('stopped');
});

test('a killed viewer: the next start gives control back, the old link stays dead', async () => {
  const f = fixture(); try {
    const url = await f.open();
    expect((await f.visitor(url).post('takeover')).status).toBe(200);
    // The first viewer never cleans up, as after SIGKILL.
    const next = f.start();
    try {
      expect(f.state().human).toBeNull();
      expect(f.state().pending).toMatchObject([{ reason: 'released', task: f.task }]);
      expect((await fetch(`http://127.0.0.1:${next.addressServer!.port}${url.pathname}`, { headers: { Host: HOST } })).status).toBe(404);
    } finally { next.stop(); }
  } finally { f.stop(); }
});

test('no file the agent keeps holds the link, its secret or a cookie', async () => {
  const f = fixture(); try {
    const url = await f.open();
    const phone = f.visitor(url);
    await phone.send(''); await phone.post('takeover');
    const secrets = [url.pathname.slice(1, -1), phone.cookie.split('=')[1]];
    const roots = [f.dir, linkDir(f.dir)];
    for (const root of roots) for (const file of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const target = path.join(root, file);
      if (!fs.statSync(target).isFile()) continue;
      for (const secret of secrets) expect(fs.readFileSync(target, 'utf8')).not.toContain(secret);
    }
    expect(f.ledger().map(row => Object.keys(row).sort())).toEqual([['event', 'login', 'route', 'task', 'ts'], ['event', 'login', 'route', 'task', 'ts']]);
    expect(fs.statSync(path.join(f.dir, 'state/browser-links.jsonl')).mode & 0o777).toBe(0o600);
  } finally { f.stop(); }
});

test('the check path proves which gate answers and opens nothing', async () => {
  const f = fixture(); try {
    const probe = await fetch(f.origin() + '/made-up-probe', { headers: { Host: 'anything.example.test' } });
    expect([probe.status, await probe.json()]).toEqual([200, { status: 'browser_link_ready' }]);
    expect((await fetch(f.origin() + '/made-up-probe/takeover', { method: 'POST', headers: { Host: HOST, Origin: `https://${HOST}` } })).status).toBe(404);
  } finally { f.stop(); }
});

test('only a bare https address counts, and it wins over a temporary link', () => {
  expect(linkHost('https://Agent.Example.test:8443')).toBe('agent.example.test:8443');
  expect(linkHost('https://agent.example.test/')).toBe('agent.example.test');
  for (const value of ['http://agent.example.test', 'https://agent.example.test/path', 'https://agent.example.test/?a', 'https://agent.example.test#', 'https://user@agent.example.test', 'https://localhost', 'agent.example.test', '', null, 5]) expect(linkHost(value)).toBeNull();
  expect(linkRoute({ link_url: 'https://agent.example.test', temporary_links: true })).toBe('address');
  expect(linkRoute({ temporary_links: true })).toBe('temporary');
  expect(linkRoute({ temporary_links: 'yes' })).toBeNull();
});

test('failed publication leaves no link or socket and allows another request', async () => {
  const f = fixture({ temporary_links: true }); try {
    f.clock.refusal = 'address_check_failed';
    expect(await f.viewer.openLink(f.task, 'discord:admin')).toEqual({ status: 'refused', reason: f.clock.refusal });
    expect(fs.readdirSync(linkDir(f.dir)).filter(name => name.endsWith('.sock'))).toEqual([]);
    expect(fs.existsSync(path.join(f.dir, 'state/browser-links.jsonl'))).toBe(false);
    f.clock.refusal = '';
    await f.open();
  } finally { f.stop(); }
});

test('only explicit identities and groups cover Serve, even with members and chat grants', async () => {
  const { browserRight } = await import('../scripts/lib/browser-link');
  const { newlyHeld } = await import('../scripts/lib/access');
  const dir = freshDir();
  const config = { chat_commands: { $access: 1 }, channels: { discord: { allowed_users: ['1'] } },
    groups: { ops: ['tailscale:a'] }, grants: { 'browser:control': ['members', 'ops'], 'browser:save-logins': ['members'] },
    chat_grants: { 'discord:1': { 'browser:control': [] } } };
  const write = () => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  write();
  expect(browserRight(dir, 'discord:1')).toBe(true);
  expect(browserRight(dir, 'discord:2')).toBe(false);
  expect(browserRight(dir, 'tailscale:a')).toBe(true);
  expect(browserRight(dir, 'tailscale:b')).toBe(false);
  expect(browserRight(dir, 'tailscale:a', 'browser:save-logins')).toBe(false);
  const old = structuredClone(config);
  config.grants['browser:save-logins'].push('ops');
  expect(newlyHeld(old, config)).toContain('browser:save-logins');
  config.groups.ops = [];
  write();
  expect(browserRight(dir, 'tailscale:a')).toBe(false);
});
