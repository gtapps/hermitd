import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './cli';
import { writeFileAtomic } from './md-write';
import { browserProfile } from './browser-runtime';

export type Mode = 'phone' | 'desktop';
interface WindowState {
  windowId: number;
  bounds: { left: number; top: number; width: number; height: number };
}
export interface DisplayDriver {
  capture(): WindowState;
  apply(mode: Mode, original: WindowState, lost: boolean): void;
}

// Only the viewer touches this marker. A crashed switch or a change of owner calls for
// one best-effort reset. Neither the marker nor a failed resize participates in release.
export function viewerDisplay(socket: string, driver: DisplayDriver) {
  const file = socket + '.desktop';
  let saved: { generation: number; original: WindowState; switching: boolean } | null = readJson(file);
  function forget() {
    saved = null;
    fs.rmSync(file, { force: true });
  }
  return {
    reconcile(generation: number | undefined, alive: () => boolean) {
      if (saved && (saved.switching || saved.generation !== generation)) {
        try { driver.apply('phone', saved.original, !alive()); } catch {}
        try { forget(); } catch {}
      }
      return saved ? 'desktop' : 'phone';
    },
    switch(mode: Mode, generation: number) {
      if (mode === 'phone' && !saved || mode === 'desktop' && saved) return;
      saved = { generation, original: saved?.original ?? driver.capture(), switching: true };
      writeFileAtomic(file, JSON.stringify(saved), 0o600);
      driver.apply(mode, saved.original, false);
      if (mode === 'phone') return forget();
      saved.switching = false;
      writeFileAtomic(file, JSON.stringify(saved), 0o600);
    },
  };
}

interface PageTarget { type: string; targetId: string; openerId?: string }
export function mainPage(targets: PageTarget[]) {
  return targets.find(target => target.type === 'page' && !target.openerId)
    ?? targets.find(target => target.type === 'page');
}

// Keep the synchronous lease transaction across RandR and Chrome's asynchronous window manager.
export function displayDriver(dir: string): DisplayDriver {
  function chrome(mode?: Mode, original?: WindowState) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, browserProfile(dir), mode ?? 'capture',
      JSON.stringify(original ?? null), String(process.pid)], { timeout: 3500, stderr: 'ignore' });
    if (!child.success) throw new Error('browser_window_failed');
    return JSON.parse(child.stdout.toString());
  }
  return {
    capture: () => chrome(),
    apply(mode, original, lost) {
      const file = path.join(dir, 'state/browser-display.json');
      // A stopped display starts again at Phone.
      if (lost && !fs.existsSync(file)) return;
      const { display } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!/^:\d+$/.test(display)) throw new Error('invalid_display');
      function randr(...args: string[]) {
        const result = Bun.spawnSync(['xrandr', '--display', display, ...args], { timeout: 1500, stderr: 'ignore' });
        if (!result.success) throw new Error('browser_resize_failed');
        return result.stdout.toString();
      }
      const size = mode === 'desktop' ? '1440x900' : '500x1082';
      const query = randr();
      const output = query.match(/^(\S+) connected /m)?.[1];
      if (!output) throw new Error('display_missing');
      if (mode === 'desktop' && !query.includes('  1440x900 ')) {
        // TigerVNC advertises the initial geometry but omits the standard 1440x900 @ 60 Hz mode.
        // A crash between registration and attachment can leave the mode registered.
        try { randr('--newmode', size, '106.50', '1440', '1520', '1672', '1904', '900', '903', '909', '934', '-hsync', '+vsync'); }
        catch { /* --addmode below still has to find the mode. */ }
        randr('--addmode', output, size);
      }
      randr('--output', output, '--mode', size);
      if (!randr().includes('current ' + size.replace('x', ' x ') + ',')) throw new Error('display_mismatch');
      if (!lost) chrome(mode, original);
    },
  };
}

if (import.meta.main) {
  const [profile, mode, saved, parent] = process.argv.slice(2);
  const [port, endpoint] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  if (!/^\d+$/.test(port) || !endpoint.startsWith('/devtools/browser/')) throw new Error('invalid_endpoint');
  const ws = new WebSocket('ws://127.0.0.1:' + port + endpoint);
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = reject; });
  let id = 0;
  function send(method: string, params = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      if (process.ppid !== Number(parent)) throw new Error('lease_owner_gone');
      ws.onmessage = event => {
        const reply = JSON.parse(event.data);
        if (reply.id === id) reply.error ? reject(new Error(method)) : resolve(reply.result);
      };
      ws.send(JSON.stringify({ id: ++id, method, params }));
    });
  }
  async function mainWindow() {
    const { targetInfos } = await send('Target.getTargets');
    const page = mainPage(targetInfos);
    if (!page) throw new Error('browser_window_missing');
    return send('Browser.getWindowForTarget', { targetId: page.targetId });
  }
  if (mode === 'capture') {
    const { windowId, bounds } = await mainWindow();
    const { left, top, width, height } = bounds;
    console.log(JSON.stringify({ windowId, bounds: { left, top, width, height } }));
  } else {
    let { windowId, bounds }: WindowState = JSON.parse(saved);
    if (mode === 'phone') {
      try { await send('Browser.getWindowBounds', { windowId }); }
      catch { windowId = (await mainWindow()).windowId; }
    }
    const set = (bounds: object) => send('Browser.setWindowBounds', { windowId, bounds });
    async function verify(expected: object) {
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = await send('Browser.getWindowBounds', { windowId });
        if (Object.entries(expected).every(([key, value]) => result.bounds[key] === value)) return;
        await Bun.sleep(20);
      }
      throw new Error('window_mismatch');
    }
    if (mode === 'desktop') {
      await set({ windowState: 'maximized' });
      await verify({ windowState: 'maximized', width: 1440, height: 900 });
    } else {
      await set({ windowState: 'normal' });
      await verify({ windowState: 'normal' });
      await set(bounds);
      await verify({ ...bounds, windowState: 'normal' });
    }
    console.log('true');
  }
  ws.close();
}
