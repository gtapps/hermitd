import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { stopBrowserDisplay } from '../scripts/browser-display';
import { mainPage, type DisplayDriver, type Mode } from '../scripts/lib/browser-size';
import { startBrowserViewer } from '../scripts/browser-viewer';
import { browserLease } from '../scripts/lib/browser-lease';
import { browserRight } from '../scripts/lib/browser-link';
import { viewportOverrideMarker } from '../scripts/lib/browser-runtime';
import { mutateTask, readTasks } from '../scripts/lib/tasks';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('browser-viewer-');
afterAll(cleanup);

function fixture(resetViewport?: (dir: string) => Promise<number>, display: DisplayDriver | null = null, options: Parameters<typeof startBrowserViewer>[0] = {}) {
  const dir = freshDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ browser: {}, chat_commands: { $access: 1 }, grants: { 'browser:control': ['tailscale:admin', 'tailscale:other'] } }));
  const novncRoot = path.join(dir, 'novnc');
  fs.mkdirSync(path.join(novncRoot, 'core'), { recursive: true });
  fs.mkdirSync(path.join(novncRoot, 'vendor'), { recursive: true });
  fs.writeFileSync(path.join(novncRoot, 'core/rfb.js'), 'export default class RFB {}');
  fs.writeFileSync(path.join(novncRoot, 'vendor/pako.js'), 'vendor');
  fs.writeFileSync(path.join(dir, 'secret'), 'secret');
  fs.symlinkSync(path.join(dir, 'secret'), path.join(novncRoot, 'core/escape.js'));
  const vncSocket = path.join(dir, 'vnc.sock');
  const vnc = Bun.listen({ unix: vncSocket, socket: { data(socket, data) { socket.write(data); } } });
  let alive = true;
  const viewer = startBrowserViewer({ dir, port: 0, hostname: '127.0.0.1', novncRoot, vncSocket, chromeAlive: () => alive, container: () => true, resetViewport, display, ...options });
  const base = viewer.server.url.origin;
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  config.browser.host = '127.0.0.1'; config.browser.port = viewer.server.port;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const headers = { 'Tailscale-User-Login': 'admin', Origin: base };
  const request = (route: string, init: RequestInit = {}) => fetch(base + route, { ...init, headers: { ...headers, ...init.headers } });
  return { dir, base, headers, request, viewer, vnc, vncSocket, novncRoot, loseBrowser() { alive = false; }, stop() { viewer.stop(); vnc.stop(true); } };
}

test('HTTP identity, cross-origin POST, no-cache page and contained module files', async () => {
  const f = fixture(); try {
    for (const headers of [{}, { 'Tailscale-User-Login': 'stranger' }] as Record<string, string>[]) expect((await fetch(f.base, { headers })).status).toBe(403);
    expect((await f.request('/takeover', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect((await f.request('/takeover', { method: 'POST', headers: { Origin: '' } })).status).toBe(403);
    const page = await f.request('/');
    expect(page.headers.get('cache-control')).toBe('no-store');
    const html = await page.text();
    expect(html).toContain("import RFB from './core/rfb.js'");
    for (const phrase of ['Type or paste here', 'aria-pressed', 'keyboard.blur()', 'Two fingers scroll, pinch zooms the page.']) expect(html).toContain(phrase);
    expect((await f.request('/core/rfb.js')).status).toBe(200);
    expect((await f.request('/vendor/pako.js')).status).toBe(200);
    for (const route of ['/secret', '/core/escape.js', '/core/%2e%2e%2f%2e%2e%2fsecret', '/vnc.html']) expect((await f.request(route)).status).toBe(404);
  } finally { f.stop(); }
});

function openSocket(f: ReturnType<typeof fixture>, generation: number, headers = f.headers) {
  const ws = new WebSocket(`${f.base.replace('http:', 'ws:')}/socket?generation=${generation}`, { protocols: ['binary'], headers });
  return ws;
}
const opened = (ws: WebSocket) => new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('socket refused')); });
const closed = (ws: WebSocket) => new Promise<void>(resolve => { ws.onclose = () => resolve(); });

test('only the current generation connects and bridges binary; takeover closes older input', async () => {
  const f = fixture(); try {
    const task = mutateTask(f.dir, 'open', undefined, { title: 'Login', requester: 'discord:user', done: 'signed in' }, '') as { id: string };
    mutateTask(f.dir, 'block', task.id, { 'waiting-on': 'admin', 'waiting-label': 'tailscale:admin', 'status-line': 'Login', next: 'Hand back' }, '');
    const before = readTasks(f.dir)[0].waiting_since;
    const take: any = await (await f.request(`/takeover?task=${task.id}`, { method: 'POST' })).json();
    expect(take.human).toMatchObject({ task: task.id, waiting_since: before });
    for (const headers of [{ ...f.headers, Origin: 'https://evil.example' }, { ...f.headers, 'Tailscale-User-Login': 'stranger' }]) {
      const bad = openSocket(f, take.epoch, headers);
      await expect(opened(bad)).rejects.toThrow('socket refused');
    }
    const ws = openSocket(f, take.epoch);
    await opened(ws);
    expect(ws.protocol).toBe('binary');
    const echoed = new Promise<string>(resolve => { ws.onmessage = async event => resolve(await new Response(event.data).text()); });
    // The fake display speaks first, like RFB, so wait for the bridge's readiness via its greeting.
    // A GET status does not drive the page or change the generation.
    await f.request('/status');
    ws.send(new TextEncoder().encode('binary input'));
    expect(await echoed).toBe('binary input');
    const wasClosed = closed(ws);
    const next: any = await (await f.request('/takeover', { method: 'POST', headers: { 'Tailscale-User-Login': 'other' } })).json();
    await wasClosed;
    expect(next.epoch).toBeGreaterThan(take.epoch);
    expect((await f.request(`/hand-back?generation=${take.epoch}`, { method: 'POST' })).status).toBe(409);
    const bad = openSocket(f, take.epoch);
    await expect(opened(bad)).rejects.toThrow('socket refused');
    expect((await f.request(`/hand-back?generation=${next.epoch}`, { method: 'POST', headers: { 'Tailscale-User-Login': 'other' } })).status).toBe(200);
    expect(readTasks(f.dir)[0].waiting_since).toBe(before);
    const state = browserLease('inspect', undefined, f.dir);
    expect(state.pending![0]).toMatchObject({ reason: 'hand_back', task: task.id, waiting_since: before });
    expect(fs.existsSync(path.join(f.dir, 'vnc.sock'))).toBe(true);
  } finally { f.stop(); }
});

test('removing an admin closes their open socket', async () => {
  const f = fixture(); try {
    const take: any = await (await f.request('/takeover', { method: 'POST' })).json();
    const ws = openSocket(f, take.epoch); await opened(ws);
    const done = closed(ws);
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ browser: { admins: [{ login: 'other' }] } }));
    await done;
  } finally { f.stop(); }
});

test('only a sign-in wait is woken, and a stale link falls through to the holder', async () => {
  const f = fixture(); try {
    const open = (title: string, waitingOn: string) => {
      const { id } = mutateTask(f.dir, 'open', undefined, { title, requester: 'discord:user', done: 'signed in' }, '') as { id: string };
      mutateTask(f.dir, 'block', id, { 'waiting-on': waitingOn, ...(waitingOn === 'admin' ? { 'waiting-label': 'tailscale:admin' } : {}), 'status-line': 'Login', next: 'Hand back' }, '');
      return readTasks(f.dir).find(record => record.id === id)!;
    };
    const confirm = open('confirmation', 'requester');
    expect(((await (await f.request(`/takeover?task=${confirm.id}`, { method: 'POST' })).json()) as any).human.task).toBeNull();
    const signIn = open('sign-in', 'admin');
    browserLease('hand-back', undefined, f.dir, Date.now(), { generation: 1, chromeAlive: () => true });
    browserLease('claim', signIn.id, f.dir);
    const take: any = await (await f.request(`/takeover?task=${confirm.id}`, { method: 'POST' })).json();
    expect(take.human).toMatchObject({ task: signIn.id, waiting_since: signIn.waiting_since });
    expect(readTasks(f.dir).find(record => record.id === confirm.id)!.waiting_since).toBe(confirm.waiting_since);
  } finally { f.stop(); }
});

test('every admin wait the browser skill shows is one hand back resumes', () => {
  const skill = path.join(import.meta.dir, '../skills/browser');
  const labels = fs.readdirSync(skill).filter(file => file.endsWith('.md'))
    .flatMap(file => [...fs.readFileSync(path.join(skill, file), 'utf-8').matchAll(/--waiting-on admin --waiting-label ('[^']+'|[^\s`]+)/g)].map(match => match[1]!.replaceAll("'", '')));
  // Each placeholder as the skill defines it; any other one could be filled with a name.
  const values: Record<string, string> = { '<channel>': 'discord', '<id>': '100', '<login>': 'sam@example.test', '<human.login>': 'tailscale:sam@example.test' };
  const people = labels.map(label => label.replace(/<[^>]+>/g, key => values[key] ?? 'sam'));
  expect(new Set(people)).toEqual(new Set(['discord:100', 'tailscale:sam@example.test']));
  const f = fixture(); try {
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify({ channels: { discord: {} }, chat_commands: { $access: 1 }, grants: { 'browser:control': people } }));
    const event = (label: string) => {
      const { id } = mutateTask(f.dir, 'open', undefined, { title: label, requester: 'discord:user', done: 'signed in' }, '') as { id: string };
      mutateTask(f.dir, 'block', id, { 'waiting-on': 'admin', 'waiting-label': label, 'status-line': 'Login', next: 'Hand back' }, '');
      const options = { chromeAlive: () => true };
      const { epoch } = browserLease('takeover', id, f.dir, Date.now(), { ...options, login: 'tailscale:sam@example.test', eligible: person => browserRight(f.dir, person) });
      browserLease('hand-back', undefined, f.dir, Date.now(), { ...options, generation: epoch });
      return { id, task: browserLease('inspect', undefined, f.dir, Date.now(), options).pending!.at(-1)!.task };
    };
    for (const person of people) { const { id, task } = event(person); expect(task).toBe(id); }
    expect(event('sam').task).toBeNull();
  } finally { f.stop(); }
});

test('dropped socket keeps the lease, browser loss reports recovery', async () => {
  const f = fixture(); try {
    const take: any = await (await f.request('/takeover?task=missing', { method: 'POST' })).json();
    expect(take.human.task).toBeNull();
    const ws = openSocket(f, take.epoch); await opened(ws);
    const done = closed(ws); ws.close(); await done;
    const status: any = await (await f.request('/status')).json();
    expect(status.human.disconnected_at).toBeNumber();
    f.loseBrowser();
    const lost: any = await (await f.request('/status')).json();
    expect(lost.status).toBe('recovery');
    expect(lost.pending[0].reason).toBe('browser_lost');
  } finally { f.stop(); }
});

test('browser loss refuses a new takeover as recovery rather than sign-in success', async () => {
  const f = fixture(); try {
    f.loseBrowser();
    const result = await f.request('/takeover', { method: 'POST' });
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ status: 'recovery', error: 'browser_lost' });
    expect(browserLease('inspect', undefined, f.dir, Date.now(), { chromeAlive: () => false }).pending).toEqual([]);
  } finally { f.stop(); }
});

test('browser loss at a task link still wakes the waiting task', async () => {
  const f = fixture(); try {
    const task = mutateTask(f.dir, 'open', undefined, { title: 'Login', requester: 'discord:user', done: 'signed in' }, '') as { id: string };
    mutateTask(f.dir, 'block', task.id, { 'waiting-on': 'admin', 'waiting-label': 'tailscale:admin', 'status-line': 'Login', next: 'Hand back' }, '');
    f.loseBrowser();
    expect((await f.request(`/takeover?task=${task.id}`, { method: 'POST' })).status).toBe(409);
    const state = browserLease('inspect', undefined, f.dir, Date.now(), { chromeAlive: () => false });
    expect(state.human).toBeNull();
    expect(state.pending![0]).toMatchObject({ reason: 'browser_lost', task: task.id, waiting_since: readTasks(f.dir)[0].waiting_since });
  } finally { f.stop(); }
});

test('Hand back after a viewer restart preserves the display and records one durable return event', async () => {
  const display = driver(() => {});
  const f = fixture(undefined, display);
  let restarted: ReturnType<typeof startBrowserViewer> | undefined;
  try {
    const take: any = await (await f.request('/takeover', { method: 'POST' })).json();
    await f.request(`/display?generation=${take.epoch}&mode=desktop`, { method: 'POST' });
    const ws = openSocket(f, take.epoch); await opened(ws);
    const done = closed(ws);
    // Restart only the viewer, keeping the fake display and its Unix listener alive.
    f.viewer.stop(); await done;
    restarted = startBrowserViewer({ display, dir: f.dir, port: 0, hostname: '127.0.0.1', novncRoot: f.novncRoot, vncSocket: f.vncSocket, chromeAlive: () => true, container: () => true });
    const base = restarted.server.url.origin;
    const config = JSON.parse(fs.readFileSync(path.join(f.dir, 'config.json'), 'utf8'));
    config.browser.port = restarted.server.port;
    fs.writeFileSync(path.join(f.dir, 'config.json'), JSON.stringify(config));
    const post = (action: string) => fetch(`${base}/${action}?generation=${take.epoch}`, { method: 'POST', headers: { ...f.headers, Origin: base } });
    expect((await post('reconnect')).status).toBe(200);
    expect(await display.read()).toBe('desktop');
    const response = await post('hand-back');
    expect(response.status).toBe(200);
    const state = browserLease('inspect', undefined, f.dir);
    expect(state.pending).toHaveLength(1);
    expect(state.pending![0].reason).toBe('hand_back');
    expect(f.vnc.unix).toBe(f.vncSocket);
    expect(fs.existsSync(f.vncSocket)).toBe(true);
  } finally { restarted?.stop(); f.stop(); }
});


test('Host check follows identity refusal and protects HTTP and websocket requests', async () => {
  const f = fixture(); try {
    const noIdentity = await fetch(f.base, { headers: { Host: 'wrong.example:123' } });
    expect(await noIdentity.json()).toEqual({ error: 'browser_identity_refused' });
    for (const headers of [{ Host: 'wrong.example:123' }, { Host: 'wrong.example:123', Upgrade: 'websocket' }] as Record<string, string>[]) {
      expect((await f.request('/status', { headers })).status).toBe(403);
    }
    fs.writeFileSync(path.join(f.dir, 'config.json'), '{"chat_commands":{"$access":1},"grants":{"browser:control":["tailscale:admin"]},"browser":{"host":null}}');
    expect((await f.request('/')).status).toBe(403);
  } finally { f.stop(); }
});
test.serial('host viewer refuses implicit binding', () => {
  const saved = process.env.HERMIT_BROWSER_VIEWER_BIND;
  delete process.env.HERMIT_BROWSER_VIEWER_BIND;
  try { expect(() => startBrowserViewer({ dir: freshDir(), container: () => false, chromeAlive: () => false })).toThrow('browser_viewer_bind_required'); }
  finally { if (saved === undefined) delete process.env.HERMIT_BROWSER_VIEWER_BIND; else process.env.HERMIT_BROWSER_VIEWER_BIND = saved; }
});

test('Take over is refused while the idle close holds the browser', async () => {
  const f = fixture(); try {
    expect(browserLease('idle-claim', undefined, f.dir).status).toBe('claimed');
    const refused = await f.request('/takeover', { method: 'POST' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ status: 'closing', error: 'browser_closing' });
    expect(browserLease('inspect', undefined, f.dir).human).toBeNull();
    browserLease('release', 'idle-close', f.dir);
    expect((await f.request('/takeover', { method: 'POST' })).status).toBe(200);
  } finally { f.stop(); }
});

test('Take over restores phone width first only when the agent widened the page', async () => {
  const resets: string[] = [];
  let code = 1;
  const f = fixture(async dir => { resets.push(dir); return code; });
  const marker = viewportOverrideMarker(f.dir);
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    expect((await f.request('/takeover', { method: 'POST' })).status).toBe(200);
    expect(resets).toEqual([]);
    fs.writeFileSync(marker, '');
    expect((await f.request('/takeover', { method: 'POST' })).status).toBe(200);
    expect(fs.existsSync(marker)).toBe(true);
    code = 0;
    expect((await f.request('/takeover', { method: 'POST' })).status).toBe(200);
    expect(fs.existsSync(marker)).toBe(false);
    expect(resets).toEqual([f.dir, f.dir]);
  } finally { f.stop(); fs.rmSync(path.dirname(marker), { recursive: true, force: true }); }
});

test('viewer separates pinch, rotation and keyboard resizing and pans to a current tap', async () => {
  const f = fixture();
  try {
    const html = await (await f.request('/')).text();
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1];
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, scale: 1 });
    const win = Object.assign(new EventTarget(), { visualViewport: viewport, scrollTo() {} });
    const primaryTouch = { matches: false };
    const frames: Array<() => void> = [];
    function flush() {
      expect(frames.length).toBeLessThanOrEqual(1);
      frames.shift()?.();
    }
    let typing = false;
    const app = { style: { top: '', height: '' }, classList: { toggle(_: string, value: boolean) { typing = value; } } };
    const keyboard = new EventTarget();
    let zoomed = false;
    const view = Object.assign(new EventTarget(), { classList: { toggle(_: string, value: boolean) { zoomed = value; } }, offsetWidth: 390, offsetHeight: 789, scrollTop: 0, inert: false });
    const screen = {
      style: { width: '', height: '' },
      getBoundingClientRect() {
        const width = parseFloat(this.style.width);
        return { width, height: parseFloat(this.style.height), left: (viewport.width - width) / 2, top: 55 - view.scrollTop };
      },
    };
    let focused = '';
    function button(name: string) {
      return { focus() { focused = name; }, onclick() {}, setAttribute() {}, disabled: false, textContent: '',
        offsetLeft: 242, offsetWidth: 38 };
    }
    const tools = button('tools'), plus = button('plus'), minus = button('minus'), reset = button('fit'), value = button('value');
    const header = { style: { transform: '' } };
    const menu = { style: { right: '' }, hidden: true, offsetWidth: 244 };
    const nodes: Record<string, unknown> = { header, '#login': new EventTarget(), '#menu': menu, '#tools': tools, '#phone': button('phone'),
      '#plus': plus, '#minus': minus, '#fit': reset, '#value': value, '#type': { setAttribute() {} }, '#app': app, '#view': view, '#screen': screen, '#keyboard': keyboard };
    const layout = { clientHeight: 844, clientWidth: 390 };
    const doc = { documentElement: layout, activeElement: null as EventTarget | null,
      querySelector: (selector: string) => nodes[selector] ?? {} };
    new Function('window', 'document', 'location', 'fetch', 'RFB', 'matchMedia', 'requestAnimationFrame', script.replace("import RFB from './core/rfb.js';", ''))(
      win, doc, new URL(f.base), async () => ({ json: () => ({}) }), class {}, () => primaryTouch, (callback: () => void) => frames.push(callback),
    );
    function resize(width: number, height: number, visible = height, target: EventTarget = viewport) {
      layout.clientWidth = viewport.width = view.offsetWidth = width;
      layout.clientHeight = height;
      viewport.height = visible;
      view.offsetHeight = visible - 55 - (doc.activeElement ? 48 : 0);
      target.dispatchEvent(new Event('resize'));
      flush();
    }
    function picture(height: number, panned = false, keyboardOpen = panned) {
      expect(typing).toBe(keyboardOpen);
      expect(parseFloat(screen.style.height)).toBeCloseTo(height);
      expect(parseFloat(screen.style.width)).toBeCloseTo(height * 500 / 1082);
      expect(view.scrollTop).toBeCloseTo(panned ? height * 0.9 - view.offsetHeight / 3 : 0);
    }
    function tap() {
      view.dispatchEvent(Object.assign(new Event('pointerdown'), {
        isPrimary: true, clientX: viewport.width / 2, clientY: 55 + parseFloat(screen.style.height) * 0.9,
      }));
    }
    function focus(on: boolean) {
      doc.activeElement = on ? keyboard : null;
      view.offsetHeight += on ? -48 : 48;
      keyboard.dispatchEvent(new Event(on ? 'focus' : 'blur'));
      flush();
    }
    picture(789);
    tools.onclick();
    expect(focused).toBe('phone');
    expect(view.inert).toBe(true);
    expect(menu.hidden).toBe(false);
    const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    win.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(menu.hidden).toBe(true);
    expect(focused).toBe('tools');
    expect(view.inert).toBe(false);
    for (let i = 0; i < 6; i++) plus.onclick();
    flush();
    expect(parseFloat(screen.style.height)).toBeCloseTo(789 * 5);
    expect(view.scrollTop).toBeCloseTo(789 * 2);
    expect(zoomed).toBe(true);
    expect(value.textContent).toBe('5×');
    expect(plus.disabled).toBe(true);
    minus.onclick();
    flush();
    expect(value.textContent).toBe('4×');
    reset.onclick();
    flush();
    expect(zoomed).toBe(false);
    expect(value.textContent).toBe('');
    expect(reset.disabled && minus.disabled).toBe(true);
    picture(789);
    resize(844, 390);
    picture(335);
    for (const height of [844, 600, 500, 844]) {
      resize(390, height);
      picture(height - 55);
    }
    tap();
    focus(true);
    picture(741);
    // Zooming and panning with the strip focused must leave the frame alone.
    Object.assign(viewport, { width: 195, height: 422, scale: 2, offsetTop: 133, offsetLeft: 45 });
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
    win.dispatchEvent(new Event('resize'));
    flush();
    expect(app.style).toMatchObject({ top: '0px', height: '844px' });
    expect(header.style.transform).toBe('translate(45px, 133px) scale(0.5)');
    tools.onclick();
    expect(menu.style.right).toBe('110px');
    tools.onclick();
    picture(741);
    viewport.height = 200;
    view.offsetHeight = 297;
    viewport.dispatchEvent(new Event('resize'));
    flush();
    picture(741, true);
    Object.assign(viewport, { scale: 1, offsetTop: 0, offsetLeft: 0 });
    resize(390, 844, 844 * 0.9);
    expect(header.style.transform).toBe('');
    picture(844 * 0.9 - 103);
    resize(390, 844, 633);
    picture(741, true);
    resize(390, 844, 400);
    picture(741, true);
    resize(390, 844);
    picture(741);
    resize(390, 844, 400);
    picture(741, true);
    resize(844, 390, 280);
    picture(177);
    resize(844, 390, 220);
    picture(117);
    viewport.dispatchEvent(new Event('scroll'));
    flush();
    picture(117);
    resize(844, 390);
    picture(287);
    tap();
    resize(0, 0);
    picture(287);
    resize(844, 390, 200);
    picture(287, true);
    resize(844, 900);
    picture(797);
    resize(844, 600, 600, win);
    picture(497);
    resize(844, 600, 300);
    picture(497, true);
    focus(false);
    picture(245);
    resize(390, 844);
    picture(789);
    focus(true);
    picture(741);
    resize(390, 844, 400);
    picture(741, false, true);
    tap();
    view.dispatchEvent(Object.assign(new Event('pointerdown'), { isPrimary: false, clientX: 2, clientY: 60 }));
    viewport.dispatchEvent(new Event('scroll'));
    flush();
    picture(741, true);
    // A touch browser can also shrink the layout itself.
    primaryTouch.matches = true;
    resize(390, 844);
    resize(390, 705);
    picture(602);
    resize(390, 704);
    picture(741, true);
    resize(390, 400);
    picture(741, true);
    resize(390, 844);
    picture(741);
  } finally { f.stop(); }
});

test('takeover keyboard sends only committed composition and leaves editing keys to the IME', async () => {
  const f = fixture();
  try {
    const html = await (await f.request('/')).text();
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1];
    let focused = false;
    const keyboard = Object.assign(new EventTarget(), { value: '', focus() { focused = true; }, blur() { focused = false; } });
    const canvas = new EventTarget();
    const node = Object.assign(new EventTarget(), { hidden: true, setAttribute() {}, classList: { toggle() {} }, style: {} });
    const doc = { documentElement: {}, querySelector: (selector: string) => selector === '#keyboard' ? keyboard : node };
    const win = Object.assign(new EventTarget(), { visualViewport: new EventTarget() });
    const sent: number[] = [];
    const control = new Function('window', 'document', 'location', 'fetch', 'matchMedia', 'session', 'requestAnimationFrame', 'canvas',
      script.replace("import RFB from './core/rfb.js';", '') + '\nrfb = session; bindMouseKeyboard(canvas); return setControl;')(
      win, doc, new URL(f.base), async () => ({ json: () => ({}) }), () => ({}), { sendKey: (key: number) => sent.push(key) }, () => 1, canvas,
    );
    function click(pointerType: string, button = 0) {
      canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType, button, isPrimary: true }));
      expect(focused).toBe(false);
      canvas.dispatchEvent(Object.assign(new Event('mouseup'), { button }));
    }
    click('mouse');
    expect(focused).toBe(false);
    control(true);
    click('touch');
    click('pen');
    click('mouse', 2);
    expect(focused).toBe(false);
    click('mouse');
    expect(focused).toBe(true);
    control(false);
    click('mouse');
    expect(focused).toBe(false);
    control(true);
    function input(value: string, inputType = 'insertText', isComposing = false) {
      keyboard.value = value;
      keyboard.dispatchEvent(Object.assign(new Event('input'), { inputType, isComposing }));
    }
    function keydown(key: string, isComposing = false, keyCode = 0) {
      return keyboard.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, isComposing, keyCode }));
    }
    function end(data: string) {
      keyboard.dispatchEvent(Object.assign(new Event('compositionend'), { data }));
    }
    for (const [draft, commit] of [['´', 'á'], ['に', '日本'], ['ㄱ', '가'], ['x', '']]) {
      keyboard.dispatchEvent(new Event('compositionstart'));
      input(draft, 'insertCompositionText', true);
      expect(keyboard.value).toBe(draft);
      for (const key of ['Enter', 'Backspace', 'Tab']) expect(keydown(key)).toBe(true);
      input(commit, 'insertCompositionText');
      expect(sent).toEqual([]);
      end(commit);
      // A confirming Enter can arrive after compositionend.
      if (commit) expect(keydown('Enter', false, 229)).toBe(true);
      expect(keyboard.value).toBe('');
      input(commit, 'insertFromComposition');
      expect(sent.splice(0)).toEqual(Array.from(commit, char => {
        const code = char.codePointAt(0)!;
        return code <= 255 ? code : 0x01000000 + code;
      }));
    }
    keyboard.dispatchEvent(new Event('compositionstart'));
    input('draft');
    control(false);
    control(true);
    end('stale');
    expect(keydown('Enter', true)).toBe(true);
    input('a');
    input('éλ', 'insertFromPaste');
    for (const key of ['Enter', 'Backspace', 'Tab']) expect(keydown(key)).toBe(false);
    expect(sent).toEqual([97, 233, 0x010003bb, 0xff0d, 0xff08, 0xff09]);
  } finally { f.stop(); }
});

function driver(change: (mode: Mode) => void | Promise<void>, initial: Mode = 'phone') {
  let actual = initial;
  return {
    read: async () => actual,
    async apply(mode: Mode) { await change(mode); actual = mode; },
  };
}

test('older display without xrandr still offers takeover and picture zoom', async () => {
  const f = fixture(undefined, null);
  try {
    const take = await f.request('/takeover', { method: 'POST' });
    expect(await take.json()).toMatchObject({ switchable: false, status: 'human' });
    expect((await f.request('/display?generation=1&mode=desktop', { method: 'POST' })).status).toBe(409);
    expect(await (await f.request('/')).text()).toContain('Update browser prerequisites');
  } finally { f.stop(); }
});

test('display switches require the current admin, origin, host, generation and named preset', async () => {
  const calls: string[] = [];
  const f = fixture(undefined, driver(mode => { calls.push(mode); }));
  try {
    const post = (route: string, headers = {}) => f.request(route, { method: 'POST', headers });
    await post('/takeover');
    const route = '/display?generation=1&mode=desktop';
    for (const headers of [{ Origin: 'https://other.example' }, { Host: 'wrong' }, { 'Tailscale-User-Login': 'unknown' }]) {
      expect((await post(route, headers)).status).toBe(403);
    }
    expect((await post(route, { 'Tailscale-User-Login': 'other' })).status).toBe(409);
    expect((await post('/display?generation=1&mode=1440x900')).status).toBe(400);
    expect(calls).toEqual([]);
    await Promise.all([post(route), post(route)]);
    expect(calls).toEqual(['desktop', 'desktop']);
    expect(await (await post('/reconnect?generation=1')).json()).toMatchObject({ switchable: true });
    await post('/takeover');
    expect(calls).toEqual(['desktop', 'desktop', 'phone']);
    expect((await post(route)).status).toBe(409);
    expect(await (await post('/hand-back?generation=2')).json()).toMatchObject({ status: 'released' });
    expect(browserLease('inspect', undefined, f.dir).pending).toHaveLength(1);
  } finally { f.stop(); }
});

test('an open sign-in popup does not become the main window', () => {
  const page = { type: 'page', targetId: 'original' };
  const popup = { type: 'page', targetId: 'sign-in', openerId: page.targetId };
  expect(mainPage([popup, page])).toBe(page);
  expect(mainPage([popup])).toBe(popup);
});

for (const action of ['hand-back', 'human-release', 'expiry', 'replacement'] as const) {
  test('failed Phone resize cannot change the ownership result on ' + action, async () => {
    const restore = Promise.withResolvers<void>();
    const f = fixture(undefined, driver(mode => {
      if (mode === 'phone') {
        restore.resolve();
        throw new Error('offline');
      }
    }));
    try {
      const post = (route: string) => f.request(route, { method: 'POST' });
      await post('/takeover');
      expect((await post('/display?generation=1&mode=desktop')).status).toBe(200);
      if (action === 'hand-back') {
        expect(await (await post('/hand-back?generation=1')).json()).toEqual({ status: 'released' });
      } else if (action === 'human-release') {
        expect(browserLease('human-release', undefined, f.dir).status).toBe('released');
      } else if (action === 'expiry') {
        expect(browserLease('status', undefined, f.dir, Date.now() + 2_000_000, { chromeAlive: () => true }).status).toBe('available');
      } else {
        expect(await (await post('/takeover')).json()).toMatchObject({ epoch: 2 });
        await post('/hand-back?generation=2');
      }
      const state: any = await (await f.request('/status')).json();
      expect(state.human).toBeNull();
      expect(state.pending.map((event: { reason: string }) => event.reason)).toEqual([
        action === 'expiry' ? 'expired' : action === 'human-release' ? 'released' : 'hand_back',
      ]);
      await restore.promise;
      expect(browserLease('claim', 'next', f.dir).status).toBe('claimed');
    } finally { f.stop(); }
  });
}

test('failed cleanup keeps Desktop visible and a later Phone tap retries', async () => {
  let offline = true;
  const screen = driver(mode => { if (offline && mode === 'phone') throw Error('offline'); });
  const f = fixture(undefined, screen);
  const post = (route: string) => f.request(route, { method: 'POST' });
  try {
    await post('/takeover');
    await post('/display?generation=1&mode=desktop');
    await post('/hand-back?generation=1');
    expect(await (await post('/takeover')).json()).toMatchObject({ switchable: true });
    expect(await screen.read()).toBe('desktop');
    offline = false;
    expect(await (await post('/display?generation=3&mode=phone')).json()).toMatchObject({ mode: 'phone' });
  } finally { f.stop(); }
});

for (const action of ['!release', 'shutdown', 'hand-back']) test('slow switch cannot hold up ' + action, async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const screen = driver(async mode => {
    if (mode === 'desktop') { started.resolve(); await finish.promise; }
  });
  const f = fixture(undefined, screen);
  try {
    await f.request('/takeover', { method: 'POST' });
    const switching = f.request('/display?generation=1&mode=desktop', { method: 'POST' });
    await Promise.race([started.promise, switching.then(() => { throw Error('switch ended early'); })]);
    if (action === 'shutdown') {
      const calls: string[] = [];
      stopBrowserDisplay(f.dir, ((cmd: string, args: string[]) => {
        calls.push(args.some(arg => arg.endsWith('/browser-agent.ts')) ? 'close' : cmd);
        return { status: 0 };
      }) as any, () => true);
      expect(calls).toEqual(['close', 'tmux']);
    } else if (action === '!release') {
      expect(browserLease('human-release', undefined, f.dir).status).toBe('released');
    } else {
      expect(await (await f.request('/hand-back?generation=1', { method: 'POST' })).json()).toEqual({ status: 'released' });
    }
    finish.resolve();
    expect((await switching).status).toBe(409);
    expect(await screen.read()).toBe('phone');
    expect(browserLease('inspect', undefined, f.dir).pending).toHaveLength(1);
  } finally { finish.resolve(); f.stop(); }
});

test('late display errors cannot overwrite hand back or a new takeover', async () => {
  const html = fs.readFileSync(path.join(import.meta.dir, '../scripts/browser-viewer.html'), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)![1];
  const node = Object.assign(new EventTarget(), { hidden: true, setAttribute() {}, blur() {}, classList: { toggle() {} }, style: {} });
  const notice = { textContent: '' };
  const menu = { hidden: true };
  const doc = { documentElement: {}, querySelector: (id: string) => id === '#notice' ? notice : id === '#menu' ? menu : node };
  const win = Object.assign(new EventTarget(), { visualViewport: new EventTarget() });
  let pending = Promise.withResolvers<Response>();
  const viewer = new Function('window', 'document', 'location', 'fetch', 'sessionStorage', 'requestAnimationFrame',
    script.replace("import RFB from './core/rfb.js';", '') +
    '\nreturn { change, handBack, take(id) { generation = id; setControl(true); } };')(
    win, doc, new URL('http://localhost'), async (url: string) => url.startsWith('/display') ? pending.promise : Response.json({}), { removeItem() {} }, () => 1,
  );
  viewer.take(1);
  const switching = viewer.change('desktop');
  await viewer.handBack();
  pending.resolve(Response.json({ error: 'stale_generation' }, { status: 409 }));
  await switching;
  expect(notice.textContent).toStartWith('Handed back.');
  viewer.take(2);
  pending = Promise.withResolvers<Response>();
  const replaced = viewer.change('desktop');
  viewer.take(3);
  notice.textContent = 'Connected';
  pending.resolve(Response.json({ error: 'browser_switch_failed' }, { status: 503 }));
  await replaced;
  expect(notice.textContent).toBe('Connected');
  pending = Promise.withResolvers<Response>();
  pending.resolve(Response.json({ error: 'browser_switch_failed' }, { status: 503 }));
  await viewer.change('desktop');
  expect(notice.textContent).toContain('Try again');
});

test('Desktop attaches a registered mode after an interrupted first switch', () => {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state/browser-display.json'), JSON.stringify({ display: ':276' }));
  // Real Xvnc output between --newmode and --addmode. Stop before contacting Chrome.
  fs.writeFileSync(path.join(dir, 'xrandr'), `#!/bin/sh
case "$3" in
  '') echo 'VNC-0 connected 500x1082+0+0 0mm x 0mm
   500x1082      59.73*+
  1440x900 (0x486) 106.500MHz -HSync +VSync' ;;
  --addmode) echo "$4 $5" > attached ;;
  --output) exit 1 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'attached'), '');
  const driver = path.resolve(import.meta.dir, '../scripts/lib/browser-size.ts');
  const result = Bun.spawnSync([process.execPath, '-e', `
    import { displayDriver } from ${JSON.stringify(driver)};
    try { await displayDriver(process.cwd()).apply('desktop'); }
    catch (error) { console.log(error.message); }
  `], { cwd: dir, env: { ...process.env, PATH: dir } });
  expect(result.stdout.toString().trim()).toBe('browser_resize_failed');
  expect(fs.readFileSync(path.join(dir, 'attached'), 'utf8').trim()).toBe('VNC-0 1440x900');
});

test('only the connected controller can open and save for the current secure site', async () => {
  let site = 'https://login.example.test', writes = 0, revoked = false;
  const f = fixture(undefined, null, {
    loginOrigin: async () => site,
    save: async (args, _binary, _alive, opts) => {
      const request = opts!.viewer!;
      expect(args).toEqual(['save-login', 'shop', '--url', site, '--username', 'ana']);
      expect(request.password).toBe('fake-password');
      if (revoked) configure(false);
      if (await request.authorized()) { writes++; request.result = 'saved'; }
      return 0;
    },
  });
  const file = path.join(f.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const configure = (grant: boolean, enabled = true) => {
    config.grants['browser:save-logins'] = grant ? ['tailscale:admin'] : [];
    config.browser.saved_logins = enabled;
    fs.writeFileSync(file, JSON.stringify(config));
  };
  const origin = f.base.replace('http:', 'https:');
  const post = (route: string, token = '', data?: object) => f.request(route, {
    method: 'POST', headers: { Origin: origin, 'X-Controller': token }, body: JSON.stringify(data),
  });
  const body = { name: 'shop', username: 'ana', password: 'fake-password', address: site };
  try {
    expect((await (await post('/takeover')).json() as any).saveToken).toBeUndefined();
    configure(true, false);
    expect((await (await post('/takeover')).json() as any).saveToken).toBeUndefined();
    configure(true);
    const { epoch, saveToken } = await (await post('/takeover')).json() as any;
    expect(saveToken).toHaveLength(64);
    expect((await post('/login-site', saveToken)).status).toBe(403);
    const ws = openSocket(f, epoch);
    await opened(ws);
    expect(await (await post('/login-site', saveToken)).json()).toEqual({ origin: site });
    await expect((await f.request('/status')).text()).resolves.not.toContain(saveToken);
    expect((await post('/login-site')).status).toBe(403);
    expect((await post('/save-login', 'other', body)).status).toBe(403);
    expect((await post('/save-login', saveToken, { ...body, password: 'a\nb' })).status).toBe(403);
    site = 'https://other.example.test';
    expect((await post('/save-login', saveToken, body)).status).toBe(403);
    site = body.address;
    expect(await (await post('/save-login', saveToken, body)).json()).toEqual({ status: 'saved' });
    revoked = true;
    expect((await post('/save-login', saveToken, body)).status).toBe(403);
    configure(true);
    await post('/takeover');
    expect((await post('/login-site', saveToken)).status).toBe(403);
    expect(writes).toBe(1);
    ws.close();
  } finally { f.stop(); }
});
