// The access script and the sender lists the running channel reads. Feeders are in-process HTTP
// servers; the script and the channel run as subprocesses.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../lib';

const SCRIPT = path.join(import.meta.dir, '..', 'access.ts');
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

function feeder(status: object | null = { ok: true }) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => (status ? Response.json(status) : new Response(null, { status: 404 })) });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

function relay(config: { feeders: object[]; [key: string]: unknown }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-access-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const write = (value: object) => fs.writeFileSync(file, JSON.stringify(value));
  fs.writeFileSync(path.join(dir, 'secret'), 's3cret');
  const full = { ...config, feeders: config.feeders.map((f) => ({ secret_file: 'secret', ...f })) };
  write(full);
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', CHANNEL_STATE_DIR: dir }, stdout: 'pipe', stderr: 'ignore' });
    const out = JSON.parse(await new Response(proc.stdout).text());
    return { code: await proc.exited, out };
  };
  return { file, full, write, run, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

const note = expect.stringContaining('its own access settings');

describe('access script', () => {
  test('edits the list that applies to the chat and keeps the rest of the file', async () => {
    const r = relay({ note: 'keep', allowed_users: ['@alice:x'], permission_chats: ['chat:perm'], feeders: [
      { prefixes: ['chat:'], url: feeder(null) }, { prefixes: ['team:'], url: feeder(), allowed_users: ['7'] }, { prefixes: ['side:'], url: feeder() }] });
    fs.chmodSync(r.file, 0o640);
    const top = { reach: 'connections', can_approve: true, restart: false, note };
    expect(await r.run('show', 'chat:room')).toEqual({ code: 0, out: { allowed: ['@alice:x'], ...top } });
    expect(r.saved()).toEqual(r.full);
    expect(await r.run('add', 'chat:room', '@bob:x', '@alice:x')).toEqual({ code: 0, out: { allowed: ['@alice:x', '@bob:x'], ...top } });
    // Only this connection's own list, which no permission chat reads.
    expect(await r.run('add', 'team:1', '8')).toEqual({ code: 0, out: { allowed: ['7', '8'], reach: 'connection', can_approve: false, restart: false, note } });
    expect((await r.run('remove', 'chat:room', '@alice:x')).out.allowed).toEqual(['@bob:x']);
    const feeders = structuredClone(r.full.feeders) as any[];
    feeders[1].allowed_users = ['7', '8'];
    expect(r.saved()).toEqual({ ...r.full, allowed_users: ['@bob:x'], feeders });
    expect(fs.statSync(r.file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(path.dirname(r.file)).sort()).toEqual(['config.json', 'secret']);
  });

  test('a symlinked config is written through', async () => {
    const r = relay({ allowed_users: ['1'], feeders: [{ prefixes: ['chat:'], url: feeder() }] });
    const target = path.join(path.dirname(r.file), 'real.json');
    fs.renameSync(r.file, target);
    fs.symlinkSync(target, r.file);
    await r.run('add', 'chat:1', '2');
    expect(fs.lstatSync(r.file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8')).allowed_users).toEqual(['1', '2']);
  });

  test('a front end that hides who writes is refused, and so is an add it cannot check', async () => {
    const r = relay({ allowed_users: ['acp', '1'], feeders: [
      { prefixes: ['acp:'], url: feeder({ ok: true, senders: 'front_end' }) }, { prefixes: ['old:'], url: feeder({ ok: true, kind: 'acp' }) }, { prefixes: ['down:'], url: 'http://127.0.0.1:1' }] });
    for (const chat of ['acp:1', 'old:1']) {
      for (const verb of ['show', 'add', 'remove']) {
        expect((await r.run(verb, chat, ...(verb === 'show' ? [] : ['1']))).out).toMatchObject({ status: 'refused', reason: 'front_end_decides' });
      }
    }
    expect((await r.run('add', 'down:1', '2')).out).toMatchObject({ status: 'refused', reason: 'feeder_unreachable' });
    expect((await r.run('add', 'other:1', '2')).out).toMatchObject({ status: 'refused', reason: 'no_feeder' });
    expect(r.saved()).toEqual(r.full);
    // Keeping someone out must work while the front end is down.
    expect((await r.run('remove', 'down:1', '1')).out.allowed).toEqual(['acp']);
  });

  test('the person who answers permission requests stays, and is the only one who approves', async () => {
    const r = relay({ allowed_users: ['1', '2'], permission_chats: ['chat:1'], feeders: [{ prefixes: ['chat:'], url: feeder(), native_permission_user: '1' }] });
    expect((await r.run('show', 'chat:1')).out.can_approve).toBe(false);
    expect((await r.run('remove', 'chat:1', '1')).out).toMatchObject({ status: 'refused', reason: 'native_permission_user' });
    expect((await r.run('remove', 'chat:1', '2')).out.allowed).toEqual(['1']);
  });

  test('a call or config it cannot read fails without a write', async () => {
    const r = relay({ feeders: [{ prefixes: ['chat:'], url: feeder() }] });
    for (const allowed_users of ['everyone', [12, 34]]) {
      const bad = { ...r.full, allowed_users };
      r.write(bad);
      expect(await r.run('add', 'chat:1', '1')).toEqual({ code: 1, out: { error: 'config_invalid:allowed_users' } });
      expect(r.saved()).toEqual(bad);
    }
    r.write(r.full);
    expect(await r.run('add', 'chat:1')).toEqual({ code: 1, out: { error: 'usage' } });
    expect(r.saved()).toEqual(r.full);
    fs.rmSync(r.file);
    expect(await r.run('show', 'chat:1')).toEqual({ code: 1, out: { error: 'not_configured' } });
  });
});

describe('sender lists while the relay runs', () => {
  test('follow the file, per feeder, and keep the last good list when it breaks', () => {
    const warn = spyOn(console, 'error').mockImplementation(() => {});
    cleanup.push(() => warn.mockRestore());
    const r = relay({ allowed_users: ['a'], feeders: [{ url: 'http://one/' }, { url: 'http://two', allowed_users: ['b'] }] });
    const [one, two] = loadConfig(path.dirname(r.file))!.feeders;
    const now = () => [[...one.allowedUsers], [...two.allowedUsers]];
    const [first, second] = r.full.feeders;
    expect(now()).toEqual([['a'], ['b']]);
    r.write({ ...r.full, allowed_users: ['a', 'c'], feeders: [first, { ...second, allowed_users: [] }] });
    expect(now()).toEqual([['a', 'c'], []]);
    // A reordered file still gives each feeder its own list.
    r.write({ ...r.full, feeders: [{ ...second, allowed_users: ['d'] }, first] });
    expect(now()).toEqual([['a'], ['d']]);
    expect(warn).not.toHaveBeenCalled();
    for (const broken of ['{"feeders":[', '{}', 'null', JSON.stringify({ ...r.full, feeders: [] }),
      JSON.stringify({ ...r.full, allowed_users: 'x', feeders: [first, { ...second, allowed_users: 'x' }] }),
      JSON.stringify({ ...r.full, allowed_users: [12], feeders: [first, { ...second, allowed_users: ['b', 34] }] })]) {
      fs.writeFileSync(r.file, broken);
      expect(now()).toEqual([['a'], ['d']]);
    }
    fs.rmSync(r.file);
    expect(now()).toEqual([['a'], ['d']]);
    expect(warn).toHaveBeenCalledTimes(2);
    r.write(r.full);
    expect(now()).toEqual([['a'], ['b']]);
  });
});
