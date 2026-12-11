// The in-agent channel as a real stdio process against a stand-in trusted-server socket.
//
// Usage: bun run test hermitd-connector   (from the repo root)

import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SERVER = path.resolve(import.meta.dir, '../server.ts');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

type Proc = ReturnType<typeof Bun.spawn>;

/**
 * Starts the server under a parent shell whose command line plays the `claude` process: with
 * `asChannel` it names the plugin after a channel flag, as a session launched with it would.
 * The trailing `; :` keeps the shell alive as the parent instead of exec'ing the server.
 */
function channel(env: Record<string, string>, asChannel = true) {
  const flag = asChannel ? ['--channels', 'plugin:hermitd-connector@hermitd'] : ['--model', 'haiku'];
  const proc = Bun.spawn(['sh', '-c', `"${process.execPath}" "${SERVER}"; :`, 'claude', ...flag],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { PATH: process.env.PATH ?? '', ...env } });
  const lines: any[] = [];
  const waiters: { match: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  (async () => {
    let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buf += decoder.decode(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const message = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        lines.push(message);
        for (const w of waiters.splice(0)) { if (w.match(message)) w.resolve(message); else waiters.push(w); }
      }
    }
  })();
  const write = (m: object) => { (proc.stdin as any).write(JSON.stringify(m) + '\n'); (proc.stdin as any).flush(); };
  const next = (match: (m: any) => boolean) => new Promise<any>(resolve => {
    const found = lines.find(match);
    if (found) resolve(found); else waiters.push({ match, resolve });
  });
  let id = 0;
  const request = async (method: string, params: object = {}) => {
    const rid = ++id;
    write({ jsonrpc: '2.0', id: rid, method, params });
    return next(m => m.id === rid);
  };
  const init = async () => {
    const r = await request('initialize', { protocolVersion: '2025-06-18' });
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  };
  return { proc: proc as Proc, write, next, request, init };
}

function standIn(withFiles = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-chan-'));
  dirs.push(dir);
  const sock = path.join(dir, 'connector.sock');
  const polls: URLSearchParams[] = [];
  const posted: any[] = [];
  const uploads: { chat: string | null; name: string | null; type: string | null; bytes: Uint8Array }[] = [];
  let queue: object[] = [{ id: 7, chat_id: 'c-g1', message_id: 'e-7', user_id: 'g1', user: 'Ana', ts: '2026-11-18T10:00:00.000Z', via: 'claude_app', text: 'hello agent' }];
  const server = Bun.serve({
    unix: sock,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/events') {
        polls.push(url.searchParams);
        const events = queue; queue = [];
        if (!events.length) await Bun.sleep(200);
        return Response.json({ events });
      }
      if (url.pathname === '/files' && withFiles) {
        uploads.push({ chat: req.headers.get('x-chat-id'), name: req.headers.get('x-file-name'), type: req.headers.get('content-type'), bytes: new Uint8Array(await req.arrayBuffer()) });
        return Response.json({ file_id: `f${uploads.length}` });
      }
      if (url.pathname === '/replies') { posted.push(await req.json()); return Response.json({ status: 'sent' }); }
      return new Response('Not found', { status: 404 });
    },
  });
  return { dir, sock, polls, posted, uploads, stop: () => server.stop(true) };
}

describe('channel server', () => {
  test('declares a channel and the reply tool, and answers unknown requests with an error', async () => {
    const c = channel({});
    try {
      const init = await c.request('initialize', { protocolVersion: '2025-06-18' });
      expect(init.result.capabilities).toEqual({ experimental: { 'claude/channel': {} }, tools: {} });
      expect(init.result.capabilities.experimental['claude/channel/permission']).toBeUndefined();
      expect(init.result.instructions).toContain('reply tool');
      expect(init.result.instructions).toContain('admitted members');
      expect(init.result.instructions).toContain('not operator authority');
      expect((await c.request('server/discover')).error.code).toBe(-32601);
      const tools = await c.request('tools/list');
      expect(tools.result.tools.map((t: any) => t.name)).toEqual(['reply']);
      expect(tools.result.tools[0].inputSchema.properties.files).toMatchObject({ type: 'array', items: { type: 'string' } });
      expect(init.result.instructions).toContain('reply accepts file paths');
    } finally { c.proc.kill(); }
  });

  test('with no socket variable it stays idle and reply returns an error', async () => {
    const c = channel({});
    try {
      await c.init();
      const r = await c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'hi' } });
      expect(r.result.isError).toBe(true);
    } finally { c.proc.kill(); }
  });

  test('each event becomes one channel notification with the six meta keys; reply posts and returns the status', async () => {
    const s = standIn();
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock });
    try {
      await c.init();
      const note = await c.next(m => m.method === 'notifications/claude/channel');
      expect(note.params).toEqual({
        content: 'hello agent',
        meta: { chat_id: 'c-g1', message_id: 'e-7', user_id: 'g1', user: 'Ana', ts: '2026-11-18T10:00:00.000Z', via: 'claude_app' },
      });
      const r = await c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'Hi Ana.', reply_to: 'e-7' } });
      expect(r.result).toEqual({ content: [{ type: 'text', text: 'sent' }] });
      expect(s.posted).toEqual([{ chat_id: 'c-g1', text: 'Hi Ana.', reply_to: 'e-7' }]);
      const later = s.polls.at(-1)!;
      expect(later.get('after')).toBe('7');
      expect(new Set(s.polls.map(p => p.get('instance'))).size).toBe(1);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('reply posts choices and refuses invalid choices before uploading or posting', async () => {
    const s = standIn();
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock });
    try {
      await c.init();
      const file = path.join(s.dir, 'question.txt');
      fs.writeFileSync(file, 'question');
      const send = (options: unknown, files?: string[]) => c.request('tools/call', {
        name: 'reply', arguments: { chat_id: 'c-g1', text: 'Which?', options, files },
      });
      for (const invalid of [null, 'A', [], [''], ['  '], [1], Array(11).fill('A')]) {
        expect((await send(invalid, [file])).result.isError).toBe(true);
      }
      expect(s.uploads).toEqual([]);
      expect(s.posted).toEqual([]);
      expect((await send(['Sim', 'Não'])).result.isError).toBeUndefined();
      expect(s.posted).toEqual([{ chat_id: 'c-g1', text: 'Which?', options: ['Sim', 'Não'] }]);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('reply uploads each file over the socket, then posts the reply with their ids', async () => {
    const s = standIn();
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock });
    try {
      await c.init();
      const pdf = path.join(s.dir, 'report one.pdf');
      const png = path.join(s.dir, 'chart.png');
      fs.writeFileSync(pdf, '%PDF-1.4 test');
      fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const r = await c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'Here.', files: [pdf, png] } });
      expect(r.result).toEqual({ content: [{ type: 'text', text: 'sent' }] });
      expect(s.uploads.map(u => [u.chat, u.name, u.type])).toEqual([['c-g1', 'report%20one.pdf', 'application/pdf'], ['c-g1', 'chart.png', 'image/png']]);
      expect(Buffer.from(s.uploads[0].bytes).toString()).toBe('%PDF-1.4 test');
      expect(s.posted).toEqual([{ chat_id: 'c-g1', text: 'Here.', files: ['f1', 'f2'] }]);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('reply refuses a relative path, an oversize file and an 11th file before posting anything', async () => {
    const s = standIn();
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock });
    try {
      await c.init();
      const small = path.join(s.dir, 'a.txt');
      const big = path.join(s.dir, 'big.bin');
      fs.writeFileSync(small, 'a');
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 25 * 1024 * 1024 + 1);
      const send = (files: unknown) => c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'x', files } });
      for (const [files, says] of [[['a.txt'], 'absolute'], [[big], '25MB'], [Array(11).fill(small), 'at most 10'], [[path.join(s.dir, 'gone')], 'readable']] as const) {
        const r = await send(files);
        expect(r.result.isError).toBe(true);
        expect(r.result.content[0].text).toContain(says);
      }
      expect(s.uploads).toHaveLength(0);
      expect(s.posted).toHaveLength(0);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('an older trusted server without the files route asks for a core update', async () => {
    const s = standIn(false);
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock });
    try {
      await c.init();
      const file = path.join(s.dir, 'a.txt');
      fs.writeFileSync(file, 'a');
      const r = await c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'x', files: [file] } });
      expect(r.result).toEqual({ content: [{ type: 'text', text: 'Not sent: the connector server needs a core update.' }], isError: true });
      expect(s.posted).toHaveLength(0);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('a session that did not enable the channel never polls, so it cannot take a message', async () => {
    const s = standIn();
    const c = channel({ HERMIT_CONNECTOR_SOCKET: s.sock }, false);
    try {
      await c.init();
      await c.request('ping');
      await Bun.sleep(300);
      expect(s.polls).toHaveLength(0);
    } finally { c.proc.kill(); s.stop(); }
  });

  test('a reply with the server down returns an error', async () => {
    const c = channel({ HERMIT_CONNECTOR_SOCKET: path.join(os.tmpdir(), `missing-${process.pid}.sock`) });
    try {
      await c.init();
      const r = await c.request('tools/call', { name: 'reply', arguments: { chat_id: 'c-g1', text: 'hi' } });
      expect(r.result.isError).toBe(true);
      expect(r.result.content[0].text).toContain('not running');
    } finally { c.proc.kill(); }
  });
});
