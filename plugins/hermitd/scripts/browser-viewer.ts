#!/usr/bin/env bun
import fs from 'node:fs';
import path from 'node:path';
import type { Server, ServerWebSocket, Socket } from 'bun';
import { runBrowserAgent, type ViewerLogin } from './browser-agent';
import { hermitDir } from './lib/cc-compat';
import { browserLease, humanGeneration, persistentChromeAlive } from './lib/browser-lease';
import { browserRight, cookieValue, linkHost, linkListener, linkRoute, newSecret, recordLink, sameSecret, LINK_DISCONNECTED_MS, LINK_MAX_MS, LINK_UNCLAIMED_MS, type Link } from './lib/browser-link';
import { displayDriver, type DisplayDriver, type Mode } from './lib/browser-size';
import { linkControlSocket, linkDir, startTunnel, stopStaleTunnel, type TunnelStart } from './lib/browser-tunnel';
import { isContainer } from './lib/container';
import { browserProfile, browserSocketDir, browserViewerPaths, phoneViewport, viewportOverrideMarker } from './lib/browser-runtime';
import { readSettledConfig } from './lib/config-read';
import { readJson } from './lib/cli';
import { writeFileAtomic } from './lib/md-write';

interface ViewerSocket { generation: number; login: string; link?: Link; bridge?: Socket; closed: boolean }
// The automation target can differ from the visible tab. Only a single page is unambiguous.
export async function loginOrigin(dir: string) {
  const port = fs.readFileSync(path.join(browserProfile(dir), 'DevToolsActivePort'), 'utf8').split('\n')[0];
  if (!/^\d+$/.test(port)) throw new Error('invalid_port');
  const response = await fetch('http://127.0.0.1:' + port + '/json/list', { redirect: 'error', signal: AbortSignal.timeout(2000) });
  const targets = await response.json() as { type: string; url: string }[];
  const pages = targets.filter(target => target.type === 'page');
  if (pages.length !== 1) return null;
  const site = new URL(pages[0].url);
  return site.protocol === 'https:' && !site.username && !site.password ? site.origin : null;
}

interface ViewerOptions {
  loginOrigin?: typeof loginOrigin;
  save?: typeof runBrowserAgent;
  display?: DisplayDriver | null;
  dir?: string; port?: number; hostname?: string; novncRoot?: string; vncSocket?: string;
  chromeAlive?: () => boolean;
  container?: () => boolean;
  resetViewport?: (dir: string) => Promise<number>;
  now?: () => number;
  tunnel?: TunnelStart;
  /** Fixed address listener, or null when there is none. */
  address?: { hostname: string; port: number } | null;
  /** Path that proves a public address reaches this gate. It opens nothing. */
  probe?: string;
}
/** Who one admitted request acts as, and what every reply to it carries. */
interface Caller { login: string; path: string; headers: Record<string, string>; link?: Link; visitor?: string }
type Handler = (req: Request, server: Server<ViewerSocket>) => Promise<Response | undefined>;
export type LinkResult = { status: 'open'; url: string } | { status: 'refused'; reason: string };

// A child process keeps the wrapper's output off the viewer's readiness pipe.
async function resetViewport(dir: string): Promise<number> {
  const agent = JSON.stringify(path.join(import.meta.dir, 'browser-agent.ts'));
  const child = Bun.spawn([process.execPath, '-e', `import { runBrowserAgent } from ${agent}; process.exitCode = await runBrowserAgent(${JSON.stringify(['set', 'viewport', ...phoneViewport(dir)])}, undefined, undefined, { takeoverReset: true });`], { env: { ...process.env, AGENT_DIR: dir }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 30_000, killSignal: 'SIGKILL' });
  return child.exited;
}

/** The viewer with its Tailscale listener. Links open through their own listeners, never this one. */
export function startBrowserViewer(options: ViewerOptions = {}) {
  const bind = process.env.HERMIT_BROWSER_VIEWER_BIND;
  if (!(options.container ?? isContainer)() && !bind) throw new Error('browser_viewer_bind_required');
  const { serveTailnet, ...viewer } = createBrowserViewer(options);
  return { ...viewer, server: serveTailnet({ port: options.port ?? (bind ? Number(bind.split(':')[1]) : 6080), hostname: options.hostname ?? bind?.split(':')[0] ?? '0.0.0.0' }) };
}

export function createBrowserViewer(options: ViewerOptions = {}) {
  const dir = options.dir ?? hermitDir();
  const now = options.now ?? Date.now;
  const chromeAlive = options.chromeAlive ?? (() => persistentChromeAlive(dir));
  const novncRoot = options.novncRoot ?? '/opt/novnc';
  const display = options.display === undefined ? (Bun.which('xrandr') ? displayDriver(dir) : null) : options.display;
  const switchable = !!display;
  const socket = options.vncSocket ?? path.join(browserSocketDir(dir), 'vnc.sock');
  const clients = new Set<ServerWebSocket<ViewerSocket>>();
  const lease = (action: Parameters<typeof browserLease>[0], task?: string, extra = {}) =>
    browserLease(action, task, dir, now(), { chromeAlive, ...extra });
  const claimFile = path.join(linkDir(dir), 'claim.json');
  const release = (generation: number) => lease('human-release', undefined, { generation });
  // A killed viewer leaves its tunnel running and its link holder with no way back in.
  stopStaleTunnel(dir);
  const orphaned = readJson(claimFile)?.generation;
  if (Number.isInteger(orphaned)) release(orphaned);
  fs.rmSync(claimFile, { force: true });
  lease('restart');
  const isAdmin = (login: string | null): login is string => !!login && browserRight(dir, login);
  let active: Link | undefined;
  let controller: { generation: number; token: string } | undefined;
  const maySave = (login: string) => isAdmin(login) && readSettledConfig(dir).browser.saved_logins && browserRight(dir, login, 'browser:save-logins');
  // Control an ended link still holds. A busy lease refuses the release, so the sweep tries again.
  let owed: number | null = null;
  function releaseOwed() {
    if (owed !== null) release(owed);
    owed = null;
    if (active?.generation == null) fs.rmSync(claimFile, { force: true });
  }
  /** Ends a link once. The gate refuses it at once; the tunnel stays up a moment so a hand back gets its answer. */
  function endLink(link: Link, reason: string, wait = 1500) {
    if (active !== link) return;
    active = undefined;
    recordLink(dir, link, 'ended', now(), reason);
    owed = link.generation ?? owed;
    for (const ws of clients) if (ws.data.link === link) ws.close(1000, 'Link ended');
    if (link.close) { if (wait) setTimeout(link.close, wait); else link.close(); }
    try { releaseOwed(); closeStale(); } catch {}
  }
  function sweepLink() {
    const link = active;
    if (!link) return;
    const age = now() - link.created;
    const browser = readSettledConfig(dir).browser;
    const human = lease('inspect').human;
    if (linkRoute(browser) !== link.route || (link.route === 'address' && linkHost(browser.link_url) !== link.host)) endLink(link, 'turned_off');
    else if (!isAdmin(link.login)) endLink(link, 'recipient_removed');
    else if (age >= LINK_MAX_MS) endLink(link, 'max_time');
    else if (link.generation === null) { if (human) endLink(link, 'control_ended'); else if (age >= LINK_UNCLAIMED_MS) endLink(link, 'not_used'); }
    else if (human?.generation !== link.generation) endLink(link, 'control_ended');
    else if (human.disconnected_at !== null && now() - human.disconnected_at >= LINK_DISCONNECTED_MS) endLink(link, 'disconnected');
  }
  const closeStale = () => {
    const current = lease('inspect');
    if (current.human && !isAdmin(current.human.login)) { release(current.human.generation); current.human = null; }
    for (const ws of clients) if (current.human?.generation !== ws.data.generation || !isAdmin(ws.data.login) || (ws.data.link && ws.data.link !== active)) ws.close(1000, 'Control changed');
    return current;
  };
  // The viewer serializes display work. No ownership transaction waits for RandR or Chrome.
  let tail = Promise.resolve();
  function resize(generation: number | null, mode: Mode, login?: string) {
    const change = tail.then(async () => {
      if (!display || humanGeneration(dir) !== generation) return;
      if (!login && await display.read() === mode) return mode;
      const current = () => humanGeneration(dir) === generation && (!login || isAdmin(login));
      if (!current()) return;
      try { await display.apply(mode); }
      finally {
        if (mode === 'desktop' && !current()) await display.apply('phone');
      }
      return display.read();
    });
    tail = change.then(() => {}, () => {});
    return change;
  }
  const base = { 'Content-Security-Policy': "frame-ancestors 'none'", 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  const tailnetFetch: Handler = async (req, server) => {
    const login = 'tailscale:' + (req.headers.get('Tailscale-User-Login') ?? '');
    const refuse = (error: string) => Response.json({ error }, { status: 403, headers: base });
    if (!isAdmin(login)) return refuse('browser_identity_refused');
    const browser = readSettledConfig(dir).browser;
    if (!browser.host || req.headers.get('host') !== `${browser.host}:${browser.port}`) return refuse('browser_host_refused');
    return handle(req, server, { login, path: new URL(req.url).pathname, headers: base });
  };
  // The public door. The link itself is the only credential here: no identity header is read, and
  // every request that does not carry it gets the same answer.
  const linkFetch: Handler = async (req, server) => {
    // no-referrer would make some browsers send `Origin: null`, which the origin check refuses.
    const headers: Record<string, string> = { ...base, 'Referrer-Policy': 'same-origin', 'X-Robots-Tag': 'noindex', 'Content-Security-Policy': "frame-ancestors 'none'" };
    const [, given = '', ...rest] = new URL(req.url).pathname.split('/');
    if (options.probe && !rest.length && sameSecret(given, options.probe)) return Response.json({ status: 'browser_link_ready' }, { headers });
    const link = active;
    const known = !!link && sameSecret(given, link.secret) && req.headers.get('host') === link.host;
    // A request between two checks of the clock must not outlive the link or displace another person.
    if (known && (req.method === 'POST' || req.headers.has('upgrade'))) sweepLink();
    if (!link || !known || link !== active || !isAdmin(link.login)) {
      if (link) link.refused++;
      return new Response('This link does not work or has ended. Ask the agent for a new one.\n', { status: 404, headers });
    }
    if (!rest.length) return new Response(null, { status: 308, headers: { ...headers, Location: `/${link.secret}/` } });
    // Each browser gets its cookie with the page, so a lost answer to the first Take over locks nobody out.
    let visitor = cookieValue(req.headers.get('cookie'), 'visitor');
    if (!visitor || (visitor !== link.holder && !link.visitors.has(visitor))) {
      visitor = undefined;
      const claims = link.holder === null && req.method === 'POST' && rest.join('/') === 'takeover';
      const opens = req.method === 'GET' && rest[0] === '' && link.visitors.size < 100;
      if (claims || opens) {
        visitor = newSecret();
        if (opens) link.visitors.add(visitor);
        headers['Set-Cookie'] = `visitor=${visitor}; Path=/${link.secret}/; Max-Age=${LINK_MAX_MS / 1000}; HttpOnly; Secure; SameSite=Strict`;
      }
    }
    return handle(req, server, { login: link.login, path: `/${rest.join('/')}`, headers, link, visitor });
  };
  const holds = ({ link, visitor }: Caller) => !!link && sameSecret(visitor, link.holder);
  const handle = async (req: Request, server: Server<ViewerSocket>, caller: Caller): Promise<Response | undefined> => {
    const { login, headers, link } = caller;
    const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
    const url = new URL(req.url);
    url.pathname = caller.path;
    const upgrade = req.headers.get('upgrade')?.toLowerCase() === 'websocket';
    if (req.method === 'POST' || upgrade) {
      let origin: URL;
      try { origin = new URL(req.headers.get('origin') ?? ''); } catch { return reply({ error: 'origin_refused' }, 403); }
      const protocols = link ? ['https:'] : ['https:', 'http:'];
      if (!protocols.includes(origin.protocol) || origin.host !== req.headers.get('host')) return reply({ error: 'origin_refused' }, 403);
      // No await between this check and the write: of several first taps, exactly one wins.
      if (link && link.holder === null && !upgrade && url.pathname === '/takeover') {
        link.holder = caller.visitor!;
        recordLink(dir, link, 'claimed', now());
      }
      if (link && !holds(caller)) { link.refused++; return reply({ error: 'in_use' }, 409); }
    }
    if (req.method === 'POST' && ['/login-site', '/save-login'].includes(url.pathname)) {
      const current = () => {
        if (link) sweepLink();
        const human = lease('inspect').human;
        return controller && human?.generation === controller.generation && human.login === login && human.disconnected_at === null
          && (!link || link === active) && sameSecret(req.headers.get('x-controller') ?? undefined, controller.token) && maySave(login);
      };
      const refused = () => reply({ error: 'login_unavailable' }, 403);
      if (!req.headers.get('origin')?.startsWith('https://') || !current()) return refused();
      try {
        const site = options.loginOrigin ?? loginOrigin;
        const origin = await site(dir);
        if (!origin || !current()) return refused();
        if (url.pathname === '/login-site') return reply({ origin });
        const { name, username, password, update, address } = await req.json() as Record<string, unknown>;
        if (origin !== address || !current() || typeof name !== 'string' || !/^[\w][\w-]{0,99}$/.test(name)
          || typeof username !== 'string' || !username.trim() || /^-|[\0\r\n]/.test(username)
          || typeof password !== 'string' || !password || /[\0\r\n]/.test(password)) return refused();
        const viewer: ViewerLogin = { password, update: update === true, authorized: async () => await site(dir) === origin && !!current() };
        await (options.save ?? runBrowserAgent)(['save-login', name, '--url', origin, '--username', username], undefined, undefined, { viewer });
        return viewer.result && current() ? reply({ status: viewer.result }) : refused();
      } catch { return refused(); }
    }
    if (upgrade && url.pathname === '/socket') {
      const current = closeStale();
      const generation = Number(url.searchParams.get('generation'));
      if (!current.human || current.human.login !== login || current.human.generation !== generation) return reply({ error: 'stale_generation' }, 409);
      if (!req.headers.get('sec-websocket-protocol')?.split(',').map(value => value.trim()).includes('binary')) return reply({ error: 'binary_required' }, 400);
      if (server.upgrade(req, { data: { generation, login, link, closed: false }, headers: { ...headers, 'Sec-WebSocket-Protocol': 'binary' } })) return;
      return reply({ error: 'upgrade_failed' }, 400);
    }
    if (req.method === 'POST' && ['/display', '/reconnect'].includes(url.pathname)) {
      const generation = Number(url.searchParams.get('generation'));
      const current = lease('inspect');
      if (!current.human || current.human.login !== login || current.human.generation !== generation) return reply({ error: 'stale_generation' }, 409);
      if (url.pathname === '/reconnect') return reply({ generation, switchable });
      const mode = url.searchParams.get('mode');
      if (mode !== 'phone' && mode !== 'desktop') return reply({ error: 'invalid_display' }, 400);
      if (!display) return reply({ error: 'display_unavailable' }, 409);
      const actual = await resize(generation, mode, login).catch(() => undefined);
      if (humanGeneration(dir) !== generation || !isAdmin(login)) return reply({ error: 'stale_generation' }, 409);
      if (actual !== mode) return reply({ error: 'browser_switch_failed' }, 503);
      return reply({ mode: actual });
    }
    if (req.method === 'POST' && url.pathname === '/takeover') {
      const task = link?.task ?? url.searchParams.get('task') ?? undefined;
      if (!chromeAlive()) {
        // The refused attempt records the loss, so a task waiting on this link still wakes.
        if (task) lease('takeover', task, { login, eligible: (label: string) => link ? label === login : isAdmin(label) });
        closeStale();
        if (link) endLink(link, 'browser_lost');
        return reply({ status: 'recovery', error: 'browser_lost' }, 409);
      }
      // The person sees a phone-width window, so a wider layout left by the agent would be cut off.
      // Cleared first: an agent widening the page during the reset marks it again.
      const marker = viewportOverrideMarker(dir);
      if (fs.existsSync(marker)) {
        fs.rmSync(marker, { force: true });
        if (await (options.resetViewport ?? resetViewport)(dir) !== 0) fs.writeFileSync(marker, '');
      }
      // The link can end while the page resizes; control must not start after that.
      if (link) { sweepLink(); if (link !== active) return reply({ error: 'link_ended' }, 409); }
      if (!isAdmin(login)) return reply({ error: 'browser_identity_refused' }, 403);
      const result = lease('takeover', task, { login, eligible: (label: string) => link ? label === login : isAdmin(label) });
      if (result.status === 'closing') return reply({ status: 'closing', error: 'browser_closing' }, 409);
      if (link) {
        link.generation = result.epoch!;
        // Only a killed viewer needs this file, and without it the lease expires by itself.
        try { writeFileAtomic(claimFile, JSON.stringify({ generation: result.epoch }) + '\n', 0o600); } catch {}
      } else if (active) endLink(active, 'control_ended');
      // A lost HTTP response must also start the no-viewer expiry clock.
      lease('disconnect', undefined, { generation: result.epoch });
      closeStale();
      await resize(result.epoch!, 'phone').catch(() => {});
      if (!isAdmin(login)) { release(result.epoch!); return reply({ error: 'browser_identity_refused' }, 403); }
      if (humanGeneration(dir) !== result.epoch) return reply({ error: 'stale_generation' }, 409);
      controller = { generation: result.epoch!, token: newSecret() };
      const saveToken = maySave(login) && req.headers.get('origin')?.startsWith('https://') ? controller.token : undefined;
      return reply({ ...link ? { generation: result.epoch } : result, switchable, saveToken });
    }
    if (req.method === 'POST' && url.pathname === '/hand-back') {
      const current = lease('inspect');
      const generation = Number(url.searchParams.get('generation'));
      if (!current.human || current.human.login !== login || current.human.generation !== generation) return reply({ error: 'stale_generation' }, 409);
      const result = lease('hand-back', undefined, { generation });
      setTimeout(sweep, 0);
      return reply(result);
    }
    if (req.method !== 'GET') return reply({ error: 'not_found' }, 404);
    if (url.pathname === '/status') {
      const state = closeStale();
      // A visitor with a link learns only whether it is taken, not who or which task.
      return reply(link ? { in_use: link.holder !== null && !holds(caller) } : state);
    }
    if (url.pathname === '/') return new Response(Bun.file(path.join(import.meta.dir, 'browser-viewer.html')), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
    // Decode before resolving; both the resolved path and its real target stay in one allowed tree.
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); } catch { return reply({ error: 'not_found' }, 404); }
    for (const tree of ['core', 'vendor']) {
      const root = path.resolve(novncRoot, tree);
      const target = path.resolve(novncRoot, '.' + pathname);
      if (!target.startsWith(root + path.sep)) continue;
      try {
        if (!fs.realpathSync(target).startsWith(fs.realpathSync(root) + path.sep) || !fs.statSync(target).isFile()) continue;
        return new Response(Bun.file(target), { headers });
      } catch {}
    }
    return reply({ error: 'not_found' }, 404);
  };
  const websocket: Bun.WebSocketHandler<ViewerSocket> = {
    async open(ws) {
      clients.add(ws);
      if (closeStale().human?.generation !== ws.data.generation) return;
      lease('connect', undefined, { generation: ws.data.generation });
      try {
        const bridge = await Bun.connect({
          unix: socket,
          socket: {
            data(_socket, data) { if (!ws.data.closed) ws.sendBinary(data); },
            close() { ws.close(1000, 'Display disconnected'); },
            error() { ws.close(1011, 'Display connection failed'); },
          },
        });
        if (ws.data.closed || closeStale().human?.generation !== ws.data.generation) { bridge.end(); return; }
        ws.data.bridge = bridge;
      } catch { ws.close(1011, 'Display connection failed'); }
    },
    message(ws, message) {
      // Recheck on input, including between idle sweeps.
      const link = ws.data.link;
      if ((link && (link !== active || now() - link.created >= LINK_MAX_MS)) || !isAdmin(ws.data.login) || humanGeneration(dir) !== ws.data.generation || typeof message === 'string') { ws.close(1008, 'Control refused'); return; }
      ws.data.bridge?.write(message);
    },
    close(ws) {
      ws.data.closed = true;
      ws.data.bridge?.end();
      clients.delete(ws);
      if (![...clients].some(client => client.data.generation === ws.data.generation)) lease('disconnect', undefined, { generation: ws.data.generation });
    },
  };
  // A contended lock retries on the next tick; an uncaught throw would drop every socket.
  function sweep() { try { releaseOwed(); sweepLink(); if (!closeStale().human && display) void resize(null, 'phone'); } catch {} }
  const timer = setInterval(sweep, 2000);
  const servers: Server<ViewerSocket>[] = [];
  const serveLink = { fetch: linkFetch, websocket, maxRequestBodySize: 8192, idleTimeout: 60 };
  let addressServer: Server<ViewerSocket> | undefined;
  // A taken port must not stop the Tailscale viewer that shares this process.
  if (options.address) try { servers.push(addressServer = Bun.serve<ViewerSocket>({ ...options.address, ...serveLink })); }
  catch (error) { console.error(`[hermit] Browser link port: ${error instanceof Error ? error.message : error}`); }
  const stopping = new AbortController();
  let opening = false;
  /** Opens the agent's one link for the person a task waits on. The secret leaves here only in \`url\`. */
  async function openLink(task: string, login: string): Promise<LinkResult> {
    const refuse = (reason: string): LinkResult => ({ status: 'refused', reason });
    const route = linkRoute(readSettledConfig(dir).browser);
    const blocked = () => {
      const browser = readSettledConfig(dir).browser;
      return stopping.signal.aborted || !route || linkRoute(browser) !== route ? 'links_off'
        : !isAdmin(login) ? 'not_an_admin' : lease('inspect').human ? 'human_has_control' : null;
    };
    const reason = blocked();
    if (reason || !route) return refuse(reason ?? 'links_off');
    if (opening) return refuse('link_opening');
    opening = true;
    try {
      fs.mkdirSync(linkDir(dir), { recursive: true, mode: 0o700 });
      fs.chmodSync(linkDir(dir), 0o700);
      if (active) endLink(active, 'replaced');
      let host: string, close: (() => void) | undefined, exited: Promise<unknown> | undefined;
      if (route === 'address') {
        const address = linkHost(readSettledConfig(dir).browser.link_url);
        if (!address || !addressServer) return refuse('address_not_ready');
        host = address;
      } else {
        const socket = path.join(linkDir(dir), `${newSecret().slice(0, 16)}.sock`);
        const server = Bun.serve<ViewerSocket>({ unix: socket, ...serveLink });
        close = () => { void server.stop(true); fs.rmSync(socket, { force: true }); };
        try {
          const tunnel = await (options.tunnel ?? startTunnel)(dir, socket, { signal: stopping.signal });
          const closeServer = close;
          close = () => { tunnel.stop(); closeServer(); };
          ({ host, exited } = tunnel);
        } catch (error) { close(); return refuse(error instanceof Error && /^[a-z]+(_[a-z]+)+$/.test(error.message) ? error.message : 'cloudflare_unavailable'); }
        const late = blocked();
        if (late) { close(); return refuse(late); }
      }
      const link: Link = active = { secret: newSecret(), host, route, login, task, created: now(), visitors: new Set(), holder: null, generation: null, refused: 0, close };
      void exited?.then(() => endLink(link, 'tunnel_lost', 0));
      recordLink(dir, link, 'created', now());
      return { status: 'open', url: `https://${host}/${link.secret}/` };
    } finally { opening = false; }
  }
  return {
    openLink, addressServer,
    /** Ends the link behind `url`, never a newer one. */
    closeLink(url: string, reason: string) { if (active && sameSecret(new URL(url).pathname.slice(1, -1), active.secret)) endLink(active, reason, 0); },
    sweep,
    serveTailnet(listen: { hostname: string; port: number }) {
      const server = Bun.serve<ViewerSocket>({ ...listen, maxRequestBodySize: 8192, fetch: tailnetFetch, websocket });
      servers.push(server);
      return server;
    },
    stop() {
      stopping.abort();
      clearInterval(timer);
      if (active) endLink(active, 'stopped', 0);
      for (const client of clients) client.close();
      for (const server of servers) void server.stop(true);
    },
  };
}

/** The agent's side of the door: a socket only this user can reach, in the folder that holds the display's own. */
function serveLinkControl(viewer: Pick<ReturnType<typeof createBrowserViewer>, 'openLink' | 'closeLink'>, dir: string) {
  const socket = linkControlSocket(dir);
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(socket), 0o700);
  fs.rmSync(socket, { force: true });
  // Opening waits for Cloudflare, so the request may stay silent for over a minute.
  return Bun.serve({ unix: socket, idleTimeout: 0, async fetch(req) {
    const { action, task, login, url } = await req.json() as { action: string; task: string; login: string; url: string };
    if (action === 'open') return Response.json(await viewer.openLink(task, login));
    viewer.closeLink(url, 'not_delivered');
    return Response.json({ status: 'closed' });
  } });
}

if (import.meta.main) {
  const dir = hermitDir();
  const bind = process.env.HERMIT_BROWSER_VIEWER_BIND;
  const config = readSettledConfig(dir);
  const options = { ...browserViewerPaths(), ...(bind ? { hostname: bind.split(':')[0], port: Number(bind.split(':')[1]) } : {}),
    address: linkListener(config, isContainer()), probe: process.env.HERMIT_BROWSER_LINK_PROBE };
  const viewer = config.browser.port ? startBrowserViewer(options) : createBrowserViewer(options);
  try { serveLinkControl(viewer, dir); } catch (error) { console.error(`[hermit] Browser links: ${error instanceof Error ? error.message : error}`); }
  console.log(JSON.stringify({ status: 'viewer_ready' }));
  const stop = () => { viewer.stop(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  // Setup can add a listener while this runs; the display starts the viewer again with it.
  const listeners = ({ browser }: typeof config) => JSON.stringify([!!browser.port, browser.link_url, browser.link_port]);
  setInterval(() => { try { if (listeners(readSettledConfig(dir)) !== listeners(config) && humanGeneration(dir) === null) stop(); } catch {} }, 2000);
}
