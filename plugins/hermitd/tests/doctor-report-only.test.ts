// `doctor-check.ts <dir> --report-only`: the local checks, printed, with nothing written
// and nothing reaching outside (no channel, peer, connector or credential probe).

import { test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runScript, walkFiles } from './helpers/run';
import { pinFixtureScript } from './helpers/script-pins';

const OUTBOUND = ['channel-liveness', 'peer-inbox', 'connector', 'browser-link', 'credential-expiry'];

let dir: string;
let hermit: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-ro-'));
  hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({ timezone: 'UTC' }), 'utf-8');
});

afterEach(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const listing = (root: string): string[] => walkFiles(root, () => true).map(f => path.relative(root, f)).sort();

test.serial('prints {ts, checks} without outbound checks and leaves existing files byte-identical', async () => {
  const alerts = path.join(hermit, 'state', 'doctor-alerts.json');
  const report = path.join(hermit, 'state', 'doctor-report.json');
  const alertsBody = '{"alerts":{"doctor:runtime":{"status":"warn","notified":true}}}\n';
  const reportBody = '{"ts":"2026-01-01T00:00:00.000Z","checks":[]}\n';
  fs.writeFileSync(alerts, alertsBody);
  fs.writeFileSync(report, reportBody);

  const res = await runScript('doctor-check.ts', { args: [hermit, '--report-only'], cwd: dir });
  expect(res.exitCode).toBe(0);
  const out = JSON.parse(res.stdout);
  expect(Object.keys(out).sort()).toEqual(['checks', 'ts']);
  expect(Array.isArray(out.checks)).toBe(true);
  expect(out.checks.length).toBeGreaterThan(10);
  const ids = out.checks.map((c: any) => c.id);
  for (const id of OUTBOUND) expect(ids).not.toContain(id);

  expect(fs.readFileSync(alerts, 'utf-8')).toBe(alertsBody);
  expect(fs.readFileSync(report, 'utf-8')).toBe(reportBody);
  expect(listing(hermit).filter((f) => f.endsWith('.bak'))).toEqual([]);
}, 60_000);

test.serial('skips builder checks: they would run a project script', async () => {
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'check.sh'), '#!/bin/sh\ntouch ran\necho OK\n', { mode: 0o755 });
  pinFixtureScript(dir, path.join('tools', 'check.sh'), 'check');
  fs.writeFileSync(path.join(hermit, 'config.json'),
    JSON.stringify({ timezone: 'UTC', doctor: { checks: [{ id: 'mine', script: 'tools/check.sh' }] } }), 'utf-8');
  const res = await runScript('doctor-check.ts', { args: [hermit, '--report-only'], cwd: dir });
  const ids = JSON.parse(res.stdout).checks.map((c: any) => c.id);
  expect(ids.some((id: string) => id.startsWith('custom:'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
}, 60_000);

test.serial('creates neither the ledger nor the saved report when they are missing', async () => {
  const res = await runScript('doctor-check.ts', { args: [hermit, '--report-only'], cwd: dir });
  expect(res.exitCode).toBe(0);
  expect(fs.existsSync(path.join(hermit, 'state', 'doctor-alerts.json'))).toBe(false);
  expect(fs.existsSync(path.join(hermit, 'state', 'doctor-report.json'))).toBe(false);
  expect(listing(hermit).filter((f) => f.endsWith('.bak'))).toEqual([]);
}, 60_000);

test.serial('the default run keeps the outbound checks in their pinned order', async () => {
  const full = JSON.parse((await runScript('doctor-check.ts', { args: [hermit], cwd: dir })).stdout);
  const ro = JSON.parse((await runScript('doctor-check.ts', { args: [hermit, '--report-only'], cwd: dir })).stdout);
  const fullIds = full.checks.map((c: any) => c.id);
  for (const id of OUTBOUND) expect(fullIds).toContain(id);
  expect(ro.checks.map((c: any) => c.id)).toEqual(fullIds.filter((id: string) => !OUTBOUND.includes(id)));
}, 60_000);
