// Who receives a takeover link, on which channel, and what the agent gets to see of it.
import { afterAll, expect, setSystemTime, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { sendTakeoverLink } from '../scripts/lib/browser-link-send';
import type { LinkResult } from '../scripts/browser-viewer';
import { mutateTask } from '../scripts/lib/tasks';
import { turnStarted } from '../scripts/lib/turn-state';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('browser-link-send-');
afterAll(cleanup);

const URL_ = `https://made-up.trycloudflare.com/${'ab'.repeat(32)}/`;
const MONITOR = { id: 'browser-handback', command: '.hermit/bin/hermitd-run browser events', class: 'stream', enabled: true };

function fixture(options: { conversation?: string; mentions?: Record<string, string>; browser?: object; config?: object; dm?: number; send?: number; waitingOn?: string } = {}) {
  const root = freshDir(), dir = path.join(root, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  const channel = (name: string, key: string) => {
    fs.mkdirSync(path.join(root, name)); fs.writeFileSync(path.join(root, name, '.env'), `${key}=made-up-token\n`);
    return { enabled: true, state_dir: path.join(root, name) };
  };
  const person = options.mentions?.telegram ? 'telegram:' + options.mentions.telegram : options.mentions?.slack ? 'slack:ana' : 'discord:100000000000000001';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    channels: { slack: {}, discord: channel('discord', 'DISCORD_BOT_TOKEN'), telegram: channel('telegram', 'TELEGRAM_BOT_TOKEN') },
    chat_commands: { $access: 1 }, grants: { 'browser:control': [person] }, browser: { temporary_links: true, ...options.browser },
    monitors: [MONITOR], ...options.config }));
  const { id } = mutateTask(dir, 'open', undefined, { title: 'Login', requester: 'discord:1', done: 'signed in', ...(options.conversation ? { conversation: options.conversation } : {}) }, '') as { id: string };
  mutateTask(dir, 'block', id, { 'waiting-on': options.waitingOn ?? 'admin', 'waiting-label': person, 'status-line': 'Login', next: 'Hand back' }, '');
  const posts: { route: string; body: any }[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    const route = new URL(req.url).pathname; const body = await req.json() as any;
    posts.push({ route, body });
    if (route === '/users/@me/channels') return Response.json({ id: 'DM-1', type: 1 }, { status: options.dm ?? 200 });
    return Response.json({ ok: true, message: 'rejected' }, { status: options.send ?? 200 });
  } });
  const asked: object[] = [];
  let answer: LinkResult = { status: 'open', url: URL_ };
  const control = async (body: object) => { asked.push(body); return answer; };
  const env = { HERMIT_DISCORD_API_URL: process.env.HERMIT_DISCORD_API_URL, HERMIT_TELEGRAM_API_URL: process.env.HERMIT_TELEGRAM_API_URL };
  process.env.HERMIT_DISCORD_API_URL = process.env.HERMIT_TELEGRAM_API_URL = server.url.toString().replace(/\/$/, '');
  return { dir, id, posts, asked, send: (message = 'Olá, abre {link} para entrar.', here = false) => sendTakeoverLink(dir, id, message, { here, control, recipient: person }),
    refuse(reason: string) { answer = { status: 'refused', reason }; },
    stop() { server.stop(true); for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
}

test.serial('a Discord group request goes to the admin alone, and the agent never sees the link', async () => {
  const f = fixture({ conversation: 'discord:400000000000000001' }); try {
    const result = await f.send();
    expect(result).toEqual({ status: 'sent', login: 'discord:100000000000000001', channel: 'discord' });
    expect(f.posts.map(post => post.route)).toEqual(['/users/@me/channels', '/channels/DM-1/messages']);
    expect(f.posts[0].body).toEqual({ recipient_id: '100000000000000001' });
    expect(f.posts[1].body.content).toBe(`Olá, abre ${URL_} para entrar.`);
    // The channel log is searchable, so a sensitive send leaves no row and no file behind.
    for (const file of fs.readdirSync(f.dir, { recursive: true, encoding: 'utf8' })) {
      const target = path.join(f.dir, file);
      if (fs.statSync(target).isFile()) expect(fs.readFileSync(target).includes('trycloudflare')).toBe(false);
    }
  } finally { f.stop(); }
});

test.serial('Telegram uses the person\'s own chat, never a group id or a username', async () => {
  for (const [mention, sent] of [['7001', true], ['tg://user?id=7001', false], ['-1007001', false], ['@ana', false]] as const) {
    const f = fixture({ conversation: 'telegram:-100555', mentions: { telegram: mention } }); try {
      expect((await f.send()).status).toBe(sent ? 'sent' : 'no_private_chat');
      expect(f.posts.map(post => String(post.body.chat_id))).toEqual(sent ? ['7001'] : []);
      expect(f.asked).toHaveLength(sent ? 1 : 0);
    } finally { f.stop(); }
  }
});

test.serial('a Discord or Telegram conversation never gets the link back', async () => {
  for (const conversation of ['discord:400000000000000001', undefined]) {
    const f = fixture({ conversation }); try {
      if (!conversation) turnStarted(f.dir, 's', 'channel:discord');
      expect(await f.send('Abre {link}', true)).toEqual({ status: 'refused', reason: 'private_chat_only' });
      expect([f.asked, f.posts]).toEqual([[], []]);
    } finally { f.stop(); }
  }
});

test.serial('a one-to-one conversation elsewhere gets the link back, and only when the agent says so', async () => {
  const f = fixture({ mentions: { slack: '@ana' }, conversation: 'slack:D1' }); try {
    expect(await f.send()).toEqual({ status: 'no_private_chat', login: 'slack:ana' });
    expect(f.asked).toEqual([]);
    expect(await f.send('', true)).toEqual({ status: 'open', login: 'slack:ana', link: URL_ });
    expect(f.posts).toEqual([]);
  } finally { f.stop(); }
});

test.serial('a refused private message opens nothing, and a failed send closes the link again', async () => {
  const closed = fixture({ dm: 403 }); try {
    fs.writeFileSync(path.join(closed.dir, 'config.json'), fs.readFileSync(path.join(closed.dir, 'config.json'), 'utf8').replace(',"telegram":"7001"', ''));
    expect(await closed.send()).toEqual({ status: 'no_private_chat', login: 'discord:100000000000000001' });
    expect(closed.asked).toEqual([]);
  } finally { closed.stop(); }
  const failed = fixture({ send: 403 }); try {
    expect(await failed.send()).toEqual({ status: 'no_private_chat', login: 'discord:100000000000000001' });
    expect(failed.asked.at(-1)).toEqual({ action: 'close', url: URL_ });
  } finally { failed.stop(); }
});

test.serial('refusals name the reason and offer Tailscale only when it is really set up', async () => {
  const cases: [string, Parameters<typeof fixture>[0], string?][] = [
    ['links_off', { browser: { temporary_links: false } }],
    ['handback_monitor_missing', { config: { monitors: [] } }],
    ['handback_monitor_missing', { config: { monitors: [{ ...MONITOR, enabled: false }] } }],
    ['task_not_waiting_on_admin', { waitingOn: 'agent' }],
    ['task_not_waiting_on_admin', { config: { grants: {} } }],
    ['link_placeholder_missing', {}, 'Abre a página'],
    ['link_placeholder_missing', {}, '{link} {link}'],
  ];
  for (const [reason, options, message] of cases) {
    const f = fixture(options); try {
      expect(await f.send(message)).toEqual({ status: 'refused', reason });
      expect([f.asked, f.posts]).toEqual([[], []]);
    } finally { f.stop(); }
  }
  for (const reason of ['cloudflare_limit', 'address_check_failed', 'address_not_published']) {
    const f = fixture({ conversation: 'discord:4', browser: { host: 'agent.tail.test', port: 6080 } }); try {
      f.refuse(reason);
      expect(await f.send()).toEqual({ status: 'refused', reason, tailscale_link: `https://agent.tail.test:6080/?task=${f.id}` });
      expect(f.posts.map(post => post.route)).toEqual(['/users/@me/channels']);
    } finally { f.stop(); }
  }
});

test.serial('a changed task wait closes the new link before returning it', async () => {
  const person = 'slack:ana';
  const f = fixture({ mentions: { slack: 'ana' } }); try {
    const actions: string[] = [];
    const result = await sendTakeoverLink(f.dir, f.id, '', { here: true, recipient: person, control: async body => {
      actions.push(body.action);
      if (body.action === 'open') {
        mutateTask(f.dir, 'cancel', f.id, { actor: 'operator', 'reason-stdin': true }, 'Cancelled');
      }
      return { status: 'open', url: URL_ };
    } });
    expect(result).toEqual({ status: 'refused', reason: 'task_not_waiting_on_admin' });
    expect(actions).toEqual(['open', 'close']);
  } finally { f.stop(); }
});

test.serial('blocking again for the same admin keeps the pending link', async () => {
  const person = 'slack:ana';
  const f = fixture({ mentions: { slack: 'ana' } }); try {
    const result = await sendTakeoverLink(f.dir, f.id, '', { here: true, recipient: person, control: async body => {
      expect(body.action).toBe('open');
      setSystemTime(new Date(Date.now() + 1000));
      mutateTask(f.dir, 'block', f.id, { 'waiting-on': 'admin', 'waiting-label': person, 'status-line': 'Login', next: 'Hand back' }, '');
      return { status: 'open', url: URL_ };
    } });
    expect(result).toEqual({ status: 'open', login: 'slack:ana', link: URL_ });
  } finally { setSystemTime(); f.stop(); }
});
