// The OpenClaw half against a fake plugin api and a fake GatewayClient: claims, the
// allowlist, the self-check and the outbound calls. No OpenClaw install needed.

import { describe, test, expect, afterAll, beforeAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
// @ts-expect-error plain JS module loaded by OpenClaw
import { createBridge, versionAtLeast } from '../openclaw/bridge.js';

const SECRET = 'bridge-secret-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-oc-'));
const secretFile = path.join(dir, 'secret');
const media = path.join(dir, 'photo.png');
const servers: any[] = [];
beforeAll(() => { fs.writeFileSync(secretFile, SECRET); fs.writeFileSync(media, 'IMG'); process.env.OPENCLAW_GATEWAY_TOKEN = 'gw-token'; });
afterAll(() => { for (const s of servers) s.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const requests: { method: string; params: any }[] = [];
class FakeGatewayClient {
  constructor(private opts: any) {}
  start() { setTimeout(() => this.opts.onHelloOk?.(), 5); }
  async request(method: string, params: any) { requests.push({ method, params }); return { messageId: `$sent-${requests.length}` }; }
}

function make(opts: { version?: string; loader?: () => Promise<unknown>; on?: (hooks: Map<string, Function>) => (h: string, fn: Function) => void } = {}) {
  const hooks = new Map<string, Function>();
  const api = {
    pluginConfig: { conversations: ['matrix:room:!ok'], listenPort: 0, secretFile },
    runtime: { version: opts.version ?? '2026.12.1' },
    logger: { warn: () => {} },
    on: opts.on ? opts.on(hooks) : (h: string, fn: Function) => { hooks.set(h, fn); },
  };
  const bridge = createBridge(api, opts.loader ?? (async () => FakeGatewayClient));
  servers.push(bridge.server);
  const base = () => `http://127.0.0.1:${(bridge.server.address() as AddressInfo).port}`;
  const call = async (method: string, route: string, body?: object, secret = SECRET) => {
    for (let i = 0; i < 50 && !bridge.server.listening; i++) await Bun.sleep(10);
    return fetch(base() + route, { method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  };
  return { hooks, bridge, call };
}

async function inbound(hooks: Map<string, Function>, conversationId: string, messageId: string, extra: object = {}) {
  await hooks.get('message_received')?.({ messageId, threadId: 't-root', metadata: { senderName: 'Alice' }, media: [{ path: media, contentType: 'image/png', kind: 'image' }], ...extra }, { channelId: 'matrix', conversationId });
  return hooks.get('before_dispatch')!({ messageId, senderId: '@alice:x', content: 'hello', timestamp: 1 }, { channelId: 'matrix', conversationId });
}

describe('OpenClaw bridge', () => {
  test('claims allowlisted conversations and queues a neutral event', async () => {
    const { hooks, call } = make();
    expect(await inbound(hooks, 'room:!ok', 'e1')).toEqual({ handled: true });
    expect(await inbound(hooks, 'room:!other', 'e2')).toBeUndefined();
    const { events } = await (await call('GET', '/events?wait=1')).json() as any;
    expect(events).toHaveLength(1);
    expect(events[0].deferred).toBeUndefined();
    expect(events[0]).toMatchObject({ chat_id: 'matrix:room:!ok', message_id: 'e1', thread_id: 't-root', user_id: '@alice:x', user: 'Alice', text: 'hello' });
    const att = events[0].attachments[0];
    expect(await (await call('GET', `/attachment?id=${att.id}`)).text()).toBe('IMG');
    expect((await call('GET', '/attachment?id=nope')).status).toBe(404);
    const status = await (await call('GET', '/status')).json() as any;
    expect(status.recent_unlisted).toEqual(['matrix:room:!other']);
  });

  test('refuses calls without the secret', async () => {
    const { call } = make();
    expect((await call('GET', '/status', undefined, 'wrong')).status).toBe(401);
  });

  test('a failure inside the claim still claims an allowlisted chat', async () => {
    const { hooks } = make();
    await hooks.get('message_received')!({ messageId: 'e9', media: [{ path: path.join(dir, 'missing.png') }] }, { channelId: 'matrix', conversationId: 'room:!ok' });
    const poisoned = { get messageId() { return 'e9'; }, get senderId() { throw new Error('boom'); } };
    expect(await hooks.get('before_dispatch')!(poisoned, { channelId: 'matrix', conversationId: 'room:!ok' })).toEqual({ handled: true });
    const early = { get messageId(): string { throw new Error('boom'); } };
    expect(await hooks.get('before_dispatch')!(early, { channelId: 'matrix', conversationId: 'room:!ok' })).toEqual({ handled: true });
    expect(await hooks.get('before_dispatch')!(early, { channelId: 'matrix', conversationId: 'room:!other' })).toBeUndefined();
  });

  test('outbound goes through the Gateway client with verbatim targets', async () => {
    const { bridge, call } = make();
    await bridge.ready;
    requests.length = 0;
    const sent = await (await call('POST', '/send', { chat_id: 'matrix:room:!ok', text: 'hi', thread_id: 't-root' })).json() as any;
    expect(sent).toMatchObject({ ok: true, message_id: '$sent-1' });
    expect(await (await call('POST', '/edit', { chat_id: 'matrix:room:!ok', message_id: '$sent-1', text: 'edited' })).json() as any).toEqual({ ok: true });
    expect(await (await call('POST', '/react', { chat_id: 'matrix:room:!ok', message_id: '$sent-1', emoji: '👍' })).json() as any).toEqual({ ok: true });
    await call('POST', '/send', { chat_id: 'matrix:room:!ok', text: 'pic', files: [{ name: 'a.png', data_b64: Buffer.from('PNG').toString('base64') }] });
    expect(requests[0]).toMatchObject({ method: 'send', params: { channel: 'matrix', to: 'room:!ok', message: 'hi', threadId: 't-root' } });
    expect(requests[1]).toMatchObject({ method: 'message.action', params: { channel: 'matrix', action: 'edit', params: { to: 'room:!ok', messageId: '$sent-1', message: 'edited' }, conversationReadOrigin: 'direct-operator' } });
    expect(requests[2].params).toMatchObject({ action: 'react', params: { emoji: '👍' } });
    expect(requests[3].params.mediaUrl).toContain('a.png');
    const ack = { chat_id: 'matrix:room:!ok', text: 'checking', reply_to: 'direct', thread_id: 't-root', files: [] };
    expect(await (await call('POST', '/send', ack)).json()).toMatchObject({ ok: true });
    expect(requests[4]).toMatchObject({ method: 'send', params: { channel: 'matrix', to: 'room:!ok', message: 'checking', threadId: 't-root' } });
    expect((await (await call('GET', '/status')).json() as any).ok).toBe(true);
  });

  test('a missing GatewayClient fails the self-check, keeps claiming and refuses outbound', async () => {
    const { hooks, bridge, call } = make({ loader: async () => { throw new Error('Cannot find module'); } });
    await bridge.ready;
    expect(await inbound(hooks, 'room:!ok', 'e5')).toEqual({ handled: true });
    const status = await (await call('GET', '/status')).json() as any;
    expect(status).toMatchObject({ ok: false, checks: { gateway_client: false, before_dispatch: true }, claiming: ['matrix:room:!ok'] });
    expect(status.gateway_client_error).toContain('Cannot find module');
    expect((await (await call('POST', '/send', { chat_id: 'matrix:room:!ok', text: 'x' })).json() as any).error).toStartWith('outbound_unavailable:');
  });

  test('an unknown hook or an old OpenClaw fails the self-check', async () => {
    const { bridge, call } = make({ version: '2026.11.30', on: (hooks) => (h, fn) => { if (h === 'message_received') throw new Error('unknown hook'); hooks.set(h, fn); } });
    await bridge.ready;
    const status = await (await call('GET', '/status')).json() as any;
    expect(status).toMatchObject({ ok: false, openclaw_version: '2026.11.30', checks: { version: false, message_received: false, before_dispatch: true } });
  });

  test('versionAtLeast compares calendar versions', () => {
    expect(versionAtLeast('2026.12.1', '2026.12.1')).toBe(true);
    expect(versionAtLeast('2026.12.11', '2026.12.1')).toBe(true);
    expect(versionAtLeast('2027.1.0', '2026.12.1')).toBe(true);
    expect(versionAtLeast('2026.9.5', '2026.12.1')).toBe(false);
    expect(versionAtLeast(null, '2026.12.1')).toBe(false);
  });
});
