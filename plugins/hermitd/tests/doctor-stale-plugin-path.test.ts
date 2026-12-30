import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkStalePluginPath, hostDriftRow, resolvePaths, checkBrowserLink } from '../scripts/doctor-check';
import { browserHostDrift } from '../scripts/browser-host';

const PLUGIN_ROOT = path.resolve(import.meta.dir, '..');
const CORE = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8')).name;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function project(config: object = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-path-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.hermit'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hermit/config.json'), JSON.stringify(config));
  return { dir, p: resolvePaths(path.join(dir, '.hermit'), PLUGIN_ROOT) };
}
function write(dir: string, rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

describe('stale-plugin-path doctor check', () => {
  test('clean project is ok', () => {
    const { dir, p } = project();
    write(dir, '.claude/skills/mail/SKILL.md', 'Run `.hermit/bin/hermitd-run browser-agent --task t open x`.');
    expect(checkStalePluginPath(p)).toMatchObject({ id: 'stale-plugin-path', status: 'ok' });
  });

  test('names each file with the stable command for core scripts', () => {
    const { dir, p } = project();
    write(dir, '.claude/skills/mail/SKILL.md', `B="bun /home/claude/.claude/plugins/cache/mp/${CORE}/1.4.46/scripts/browser-agent.ts --task t"`);
    write(dir, '.claude/commands/check.md', `P=/home/u/.claude/plugins/cache/mp/${CORE}/1.4.46/scripts   # dir`);
    write(dir, '.claude/agents/a.md', 'bun ~/.claude/plugins/cache/mp/other-plugin/0.3.1/scripts/run.ts');
    const row = checkStalePluginPath(p);
    expect(row.status).toBe('warn');
    expect(row.detail).toContain(`.claude/skills/mail/SKILL.md pins ${CORE} 1.4.46; call .hermit/bin/hermitd-run browser-agent`);
    expect(row.detail).toContain('.claude/commands/check.md pins');
    expect(row.detail).toContain('each core script as .hermit/bin/hermitd-run <name>');
    expect(row.detail).toContain('.claude/agents/a.md pins other-plugin 0.3.1; it stops working');
  });

  test('scans routine skill, precheck and monitor command', () => {
    const pin = `/root/.claude/plugins/cache/mp/${CORE}/2.0.0/scripts/browser.ts`;
    const { dir, p } = project({
      routines: [{ id: 'orders', skill: `/orders ${pin}`, precheck: '.hermit/gates/orders.sh' }],
      monitors: [{ id: 'shop', command: `bun ${pin} events` }],
    });
    write(dir, '.hermit/gates/orders.sh', `#!/bin/sh\nbun ${pin} status\n`);
    fs.chmodSync(path.join(dir, '.hermit/gates/orders.sh'), 0o755);
    const { detail } = checkStalePluginPath(p);
    expect(detail).toContain('routine orders skill pins');
    expect(detail).toContain('routine orders precheck .hermit/gates/orders.sh pins');
    expect(detail).toContain('monitor shop command pins');
    expect(detail).toContain('.hermit/bin/hermitd-run browser');
  });

  test('caps the list at five locations', () => {
    const { dir, p } = project();
    for (let i = 0; i < 7; i++) write(dir, `.claude/skills/s${i}/SKILL.md`, `x/plugins/cache/mp/${CORE}/1.0.${i}/scripts/task.ts`);
    expect(checkStalePluginPath(p).detail).toContain('; +2 more');
  });
});

describe('phone sign-in host drift', () => {
  const browser = { admins: ['op'], host: 'old.tail.test', port: 6087 };
  const routes = (host: string) => ({ TCP: { 6087: { HTTPS: true } }, Web: { [`${host}:6087`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:6087' } } } } });
  const fake = (self: string, serve: object) => (args: string[]) => ({ exitCode: 0, stdout: new TextEncoder().encode(JSON.stringify(args[1] === 'status' ? { Self: { DNSName: `${self}.` } } : serve)) });
  const withTailscale = (fn: () => void) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bin-'));
    dirs.push(bin);
    fs.writeFileSync(path.join(bin, 'tailscale'), '#!/bin/sh\n', { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = bin;
    try { fn(); } finally { process.env.PATH = old; }
  };

  test('returns null when sign-in is not set up', () => {
    expect(browserHostDrift({ host: null, port: 1 }, () => { throw new Error('ran'); })).toBeNull();
    expect(browserHostDrift({ host: null, port: null }, () => { throw new Error('ran'); })).toBeNull();
  });

  test('matches, host mismatch and missing route', () => withTailscale(() => {
    expect(browserHostDrift(browser, fake('old.tail.test', routes('old.tail.test')))).toBeNull();
    expect(browserHostDrift(browser, fake('new.tail.test', routes('new.tail.test')))).toBe('phone sign-in links point at old.tail.test, but this host is new.tail.test');
    expect(browserHostDrift(browser, fake('old.tail.test', {}))).toBe('Tailscale Serve has no route for viewer port 6087 on this host');
    expect(browserHostDrift(browser, () => ({ exitCode: 1, stdout: new Uint8Array() }))).toBeNull();
  }));

  test('missing CLI warns', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'no-ts-'));
    dirs.push(empty);
    const old = process.env.PATH;
    process.env.PATH = empty;
    try { expect(browserHostDrift(browser, () => { throw new Error('ran'); })).toContain('Tailscale CLI is missing'); }
    finally { process.env.PATH = old; }
  });

  test('doctor row names the rerun command', () => {
    const { p } = project({ browser, chat_commands: { $access: 1 }, grants: { 'browser:control': ['tailscale:op'] } });
    expect(hostDriftRow(p, () => null)).toBeNull();
    expect(hostDriftRow(p, () => 'x', 'browser-host')?.id).toBe('browser-host');
    expect(hostDriftRow(p, () => 'phone sign-in links point at old.tail.test, but this host is new.tail.test')).toMatchObject({
      id: 'browser', status: 'warn',
      detail: 'phone sign-in links point at old.tail.test, but this host is new.tail.test; run hermitd run browser-host on the host the agent runs on',
    });
  });
});

describe('takeover links', () => {
  const monitors = [{ id: 'browser-handback', enabled: true, command: '.hermit/bin/hermitd-run browser events' }];
  const admins = [{ login: 'op', mentions: {} }];
  const address = { admins, link_url: 'https://agent.example.test', link_port: 6180 };
  const row = async (config: object, reach: 'ready' | 'other' | 'unreachable' = 'ready', container = false, probe = true) => {
    const { p } = project({ chat_commands: { $access: 1 }, channels: { discord: {} }, grants: { 'browser:control': ['discord:1'] }, ...config });
    fs.mkdirSync(p.stateDir, { recursive: true });
    if (probe) fs.writeFileSync(path.join(p.stateDir, 'browser-display.json'), JSON.stringify({ linkProbe: 'made-up-probe' }));
    return checkBrowserLink(p, async (origin, path_) => { expect([origin, path_]).toEqual(['https://agent.example.test', 'made-up-probe']); return reach; }, container);
  };

  test('says what stops a link, and what the public address answers', async () => {
    expect(await row({ browser: { admins } })).toMatchObject({ status: 'ok', detail: 'takeover links are off' });
    expect(await row({ browser: { temporary_links: true, admins }, monitors })).toMatchObject({ status: 'ok' });
    for (const [config, detail] of [
      [{ browser: { temporary_links: true }, grants: {}, monitors }, 'browser:control'],
      [{ browser: { temporary_links: true, admins } }, 'browser-handback monitor is missing'],
      [{ browser: { ...address, link_url: 'https://agent.example.test/x' }, monitors }, 'not a plain https address'],
      [{ browser: { ...address, link_port: null }, monitors }, 'has no local port'],
    ] as const) expect(await row(config)).toMatchObject({ status: 'warn', detail: expect.stringContaining(detail) });
    expect(await row({ browser: address, monitors }, 'ready', false, false)).toMatchObject({ status: 'warn', detail: expect.stringContaining('viewer is not running') });
    expect(await row({ browser: address, monitors })).toMatchObject({ status: 'ok', detail: 'https://agent.example.test reaches this agent' });
    expect(await row({ browser: address, monitors }, 'other')).toMatchObject({ status: 'warn', detail: expect.stringContaining('not from this agent') });
    expect(await row({ browser: address, monitors }, 'unreachable')).toMatchObject({ status: 'warn', detail: expect.stringContaining('cannot be reached from here') });
    const guarded = { browser: address, monitors, docker: { security: { network: { enabled: true } } } };
    expect(await row(guarded, 'unreachable', true)).toMatchObject({ status: 'ok', detail: expect.stringContaining('not checked') });
  });
});
