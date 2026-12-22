import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './cli';
import { browserProfile } from './browser-runtime';

export type Mode = 'phone' | 'desktop';
export interface DisplayDriver {
  read(): Promise<Mode>;
  apply(mode: Mode): Promise<void>;
}

interface PageTarget { type: string; targetId: string; openerId?: string }
export function mainPage(targets: PageTarget[]) {
  return targets.find(target => target.type === 'page' && !target.openerId)
    ?? targets.find(target => target.type === 'page');
}

export function displayDriver(dir: string): DisplayDriver {
  async function randr(...args: string[]) {
    const display = readJson(path.join(dir, 'state/browser-display.json'))?.display;
    if (!/^:\d+$/.test(display)) throw new Error('invalid_display');
    const child = Bun.spawn(['xrandr', '--display', display, ...args], { timeout: 1500, stderr: 'ignore' });
    const output = await new Response(child.stdout).text();
    if (await child.exited) throw new Error('browser_resize_failed');
    return output;
  }
  return {
    async read() {
      const current = (await randr()).match(/current (\d+) x (\d+)/);
      if (current?.[1] === '1440' && current[2] === '900') return 'desktop';
      if (current?.[1] === '500' && current[2] === '1082') return 'phone';
      throw new Error('display_mismatch');
    },
    async apply(mode) {
      const query = await randr();
      const output = query.match(/^(\S+) connected /m)?.[1];
      if (!output) throw new Error('display_missing');
      const size = mode === 'desktop' ? '1440x900' : '500x1082';
      if (mode === 'desktop' && !query.includes('  1440x900 ')) {
        try { await randr('--newmode', size, '106.50', '1440', '1520', '1672', '1904', '900', '903', '909', '934', '-hsync', '+vsync'); } catch {}
      }
      // A registered mode can still be unattached after a crash. Reattaching is safe.
      if (mode === 'desktop') await randr('--addmode', output, size);
      await randr('--output', output, '--mode', size);
      await setWindowState(dir, mode === 'desktop' ? 'maximized' : 'normal');
    },
  };
}

// Chrome owns the normal bounds, including any manual resize.
async function setWindowState(dir: string, windowState: string) {
  const [port, endpoint] = fs.readFileSync(path.join(browserProfile(dir), 'DevToolsActivePort'), 'utf8').trim().split('\n');
  if (!/^\d+$/.test(port) || !endpoint.startsWith('/devtools/browser/')) throw new Error('invalid_endpoint');
  const ws = new WebSocket('ws://127.0.0.1:' + port + endpoint);
  const timeout = setTimeout(() => ws.close(), 3500);
  let id = 0;
  function send(method: string, params = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      ws.onclose = ws.onerror = () => reject(new Error(method));
      ws.onmessage = event => {
        const reply = JSON.parse(event.data);
        if (reply.id === id) reply.error ? reject(new Error(method)) : resolve(reply.result);
      };
      ws.send(JSON.stringify({ id: ++id, method, params }));
    });
  }
  try {
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onclose = ws.onerror = reject; });
    const page = mainPage((await send('Target.getTargets')).targetInfos);
    if (!page) throw new Error('browser_window_missing');
    const { windowId } = await send('Browser.getWindowForTarget', { targetId: page.targetId });
    await send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  } finally { clearTimeout(timeout); ws.close(); }
}
