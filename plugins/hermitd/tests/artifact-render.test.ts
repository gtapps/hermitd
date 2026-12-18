// bun test for artifact.ts render: the page gate and the retired weekly page.
// Usage: bun run test hermitd -- tests/artifact-render.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript } from './helpers/run';

function writeConfig(hermitDir: string, artifacts: Record<string, boolean>): void {
  fs.writeFileSync(path.join(hermitDir, 'config.json'), JSON.stringify({ artifacts }));
}

function makeHermitDir(): { hermitDir: string; cleanup(): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-artifact-render-'));
  const hermitDir = path.join(root, '.hermit');
  fs.mkdirSync(path.join(hermitDir, 'compiled'), { recursive: true });
  return { hermitDir, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} } };
}

function withHermitDir(fn: (hermitDir: string) => Promise<void>) {
  return async () => {
    const h = makeHermitDir();
    try { await fn(h.hermitDir); } finally { h.cleanup(); }
  };
}

describe('artifact.ts render with the page turned off', () => {
  test('the dashboard is off when config sets no artifacts key', withHermitDir(async (hermitDir) => {
    fs.writeFileSync(path.join(hermitDir, 'config.json'), '{}');
    const r = await runScript('artifact.ts', { args: ['render', 'dashboard', hermitDir] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'disabled' });
    expect(fs.existsSync(path.join(hermitDir, 'state', 'dashboard.html'))).toBe(false);
  }));

  test('the retired weekly page is an unknown page', withHermitDir(async (hermitDir) => {
    const r = await runScript('artifact.ts', { args: ['render', 'weekly', hermitDir] });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'unknown_page:weekly' });
  }));

  test('dashboard prints a disabled receipt and writes nothing', withHermitDir(async (hermitDir) => {
    writeConfig(hermitDir, { dashboard: false });
    const r = await runScript('artifact.ts', { args: ['render', 'dashboard', hermitDir] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'disabled' });
    expect(fs.existsSync(path.join(hermitDir, 'state', 'dashboard.html'))).toBe(false);
  }));

  test('dashboard off never runs a custom renderer', withHermitDir(async (hermitDir) => {
    writeConfig(hermitDir, { dashboard: false });
    const marker = path.join(hermitDir, 'renderer-ran');
    fs.writeFileSync(path.join(hermitDir, 'dashboard-render.ts'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1');\n`);
    const r = await runScript('artifact.ts', { args: ['render', 'dashboard', hermitDir] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'disabled' });
    expect(fs.existsSync(marker)).toBe(false);
  }));
});
