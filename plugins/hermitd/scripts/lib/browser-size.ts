import fs from 'node:fs';
import path from 'node:path';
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
  if (mode === 'capture') {
    const { targetInfos } = await send('Target.getTargets');
    const page = targetInfos.find((target: { type: string }) => target.type === 'page');
    const { windowId, bounds } = await send('Browser.getWindowForTarget', { targetId: page.targetId });
    const { left, top, width, height } = bounds;
    console.log(JSON.stringify({ windowId, bounds: { left, top, width, height } }));
  } else {
    const { windowId, bounds }: WindowState = JSON.parse(saved);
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
