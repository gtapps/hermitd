import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { validate } from '../scripts/validate-config';
import { tick } from '../scripts/hermitd-watchdog';
import { pingStatus } from '../scripts/lib/watchdog-ping';
import { watchdogWorld } from './helpers/watchdog-world';

const marker = crypto.randomUUID();
function fixture() {
  const f = watchdogWorld();
  const root = f.world.paths.hermitRoot;
  const config = f.world.files.readJson(path.join(root, 'config.json'))!;
  config.watchdog.ping_url_env = 'ALARM_URL';
  f.put('config.json', config);
  f.effects.alivePids.push(42);
  const runtime = { runtime_mode: 'tmux', tmux_session: 'resident', cc_session_id: 'resident', session_pid: 42, env_auth: false };
  f.put('state/runtime.json', runtime);
  const url = (base: string) => fs.writeFileSync(path.join(f.dir, '.env'), 'ALARM_URL=' + base + '/' + marker);
  const wait = async (result: string) => {
    const until = Date.now() + 7000;
    while (!pingStatus(root).endsWith('last=' + result) && Date.now() < until) await Bun.sleep(20);
    expect(pingStatus(root)).toBe('configured last=' + result);
    expect(JSON.stringify(f.notices)).not.toContain(marker);
    for (const file of fs.readdirSync(root, { recursive: true })) {
      const p = path.join(root, String(file));
      if (fs.statSync(p).isFile()) expect(fs.readFileSync(p, 'utf8')).not.toContain(marker);
    }
  };
  const waitOn = (waitingFor: string | null, hours = 1, status: 'idle' | 'busy' = 'idle') => {
    f.world.registry.resident = () => ({
      pid: 42, kind: 'interactive', status: waitingFor ? 'waiting' : status, ...(waitingFor ? { waitingFor } : {}),
      statusUpdatedAt: f.now - hours * 3600000, cwd: '/', name: 'agent', messagingSocketPath: '', procStart: '', pidDomain: '',
    });
  };
  return { ...f, runtime, url, wait, waitOn, root, config };
}

test('busy and paused ticks send one empty GET each, no redirects or secret in state', async () => {
  const f = fixture();
  const calls: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    calls.push(req.method + ':' + await req.text());
    return calls.length === 1 ? Response.redirect(new URL('/other', req.url).href) : new Response('ok');
  } });
  try {
    f.url(server.url.origin);
    f.waitOn(null, 1, 'busy');
    f.put('state/execution.json', { state: 'in_flight', cc_session_id: 'resident', at: new Date(f.now - 1800000).toISOString() });
    await tick(f.world);
    await f.wait('http_error');
    f.put('state/runtime.json', { ...f.runtime, runtime_mode: 'docker' });
    f.put('state/operator-pause.json', { paused: true, reason: 'operator' });
    f.world.actions.reauth = () => 'active'; // Proactive renewal, with no known lapse.
    await tick(f.world);
    await f.wait('ok');
    expect(calls).toEqual(['GET:', 'GET:']);
  } finally { server.stop(true); f.cleanup(); }
});

test('dead, stopped, signed out and recovery-disabled ticks stay silent', async () => {
  const f = fixture();
  let calls = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { calls++; return new Response(); } });
  try {
    f.url(server.url.origin);
    f.signals.alive = false;
    await tick(f.world);
    expect(f.restarts).toEqual(['dead-process']);
    f.signals.alive = true;
    f.put('state/runtime.json', { ...f.runtime, shutdown_requested_at: 'now' });
    await tick(f.world);
    f.put('state/runtime.json', f.runtime);
    f.put('state/stop-failure.json', { error: 'authentication_failed', session_id: 'resident', at: new Date().toISOString() });
    f.world.actions.reauth = (_, failed) => failed ? 'unreachable' : 'idle';
    await tick(f.world);
    f.put('state/runtime.json', { ...f.runtime, env_auth: true });
    await tick(f.world);
    f.put('state/stop-failure.json', {});
    f.config.watchdog.enabled = false;
    f.put('config.json', f.config);
    await tick(f.world);
    // A successful control tick gives any earlier sender time to reach the receiver.
    f.config.watchdog.enabled = true;
    f.put('config.json', f.config);
    await tick(f.world);
    await f.wait('ok');
    expect(calls).toBe(1);
  } finally { server.stop(true); f.cleanup(); }
});

for (const [waitingFor, hours] of [['dialog open', 1], ['input needed', 1], ['dialog open', 25]] as const) {
  test(`${waitingFor} for ${hours}h stops the calls until the first tick after it closes`, async () => {
    const f = fixture();
    let calls = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { calls++; return new Response(); } });
    try {
      f.url(server.url.origin);
      f.waitOn(waitingFor, hours);
      await tick(f.world);
      expect(pingStatus(f.root)).toBe('configured last=dialog_open');
      f.waitOn(null);
      await tick(f.world);
      await f.wait('ok');
      expect(calls).toBe(1);
    } finally { server.stop(true); f.cleanup(); }
  });
}

test('a permission prompt keeps calling', async () => {
  const f = fixture();
  let calls = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { calls++; return new Response(); } });
  try {
    f.url(server.url.origin);
    f.waitOn('permission prompt');
    await tick(f.world);
    await f.wait('ok');
    expect(calls).toBe(1);
  } finally { server.stop(true); f.cleanup(); }
});

async function childTick(f: ReturnType<typeof fixture>, env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, '-e', `
    import { watchdogWorld } from './tests/helpers/watchdog-world';
    import { tick } from './scripts/hermitd-watchdog';
    const f = watchdogWorld();
    f.effects.alivePids.push(42);
    f.world.paths = JSON.parse(process.env.FIXTURE_PATHS);
    try { await tick(f.world); } finally { f.cleanup(); }
  `], { env: { ...process.env, ...env, FIXTURE_PATHS: JSON.stringify(f.world.paths) }, stdout: 'pipe', stderr: 'pipe' });
  const [exit, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  expect(exit).toBe(0);
  expect(out + err).not.toContain(marker);
}

test('a known lapse survives restart and loopback bypasses inherited proxies on recovery', async () => {
  const f = fixture();
  let calls = 0;
  let proxied = 0;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { calls++; return new Response(); } });
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { proxied++; return new Response(); } });
  try {
    f.url(server.url.origin);
    f.put('config.json', { ...f.config, auth_mode: 'login' });
    f.put('state/watchdog-state.json', { lapsed_login_notified_at: new Date().toISOString() });
    fs.writeFileSync(path.join(f.dir, 'claude'), `#!/bin/sh
echo '{"loggedIn":false}'
exit 1
`, { mode: 0o755 });
    const env = { PATH: f.dir + ':' + process.env.PATH, HTTP_PROXY: proxy.url.origin, NO_PROXY: '', no_proxy: '' };
    await childTick(f, env);
    expect(pingStatus(f.root)).toBe('configured last=none');
    fs.writeFileSync(path.join(f.dir, 'claude'), `#!/bin/sh
echo '{"loggedIn":true,"authMethod":"claude.ai"}'
`);
    await childTick(f, env);
    await f.wait('ok');
    expect(proxied).toBe(0);
    expect(calls).toBe(1);
  } finally { proxy.stop(true); server.stop(true); f.cleanup(); }
});

test('restart proceeds while a request hangs and after refusal', async () => {
  const f = fixture();
  const accepted = Promise.withResolvers<void>();
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    accepted.resolve();
    return new Promise<Response>(() => {});
  } });
  try {
    f.url(server.url.origin);
    // Docker waits for the entire watchdog process, including any inherited pipes.
    await childTick(f);
    await accepted.promise;
    f.signals.alive = false;
    await tick(f.world);
    expect(f.restarts).toEqual(['dead-process']);
    expect(pingStatus(f.root)).toBe('configured last=none');
    await f.wait('timeout');
    server.stop(true);
    f.signals.alive = true;
    await tick(f.world);
    f.signals.alive = false;
    await tick(f.world);
    expect(f.restarts).toHaveLength(2);
    await f.wait('network_error');
  } finally { server.stop(true); f.cleanup(); }
}, 15000);

test('address validation rejects remote HTTP and malformed URLs without printing them', () => {
  const f = fixture();
  try {
    const { errors } = validate({ watchdog: { ping_url_env: 'https://example.invalid/' + marker } });
    expect(errors.some(e => e.startsWith('watchdog.ping_url_env:'))).toBe(true);
    expect(errors.join(' ')).not.toContain(marker);
    expect(pingStatus(f.root)).toBe('missing last=none');
    for (const base of ['http://example.invalid', 'bad', 'file:///tmp']) {
      f.url(base);
      expect(pingStatus(f.root)).toBe('invalid last=none');
    }
  } finally { f.cleanup(); }
});
