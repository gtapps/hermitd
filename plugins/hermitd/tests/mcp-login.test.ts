// Signing the agent in to a tool from chat: both ways to start it, who may finish it, and that the link and address stay out of every file.
import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { INFLIGHT_DIR, QUEUE_DIR, QUEUE_PROTOCOL, claim } from '../scripts/lib/harness-mod';
import { SIGN_IN_MINUTES } from '../scripts/mcp-login';
import { upgraded } from './helpers/access';
import { startHttpStub } from './helpers/http-stub';
import { runScript } from './helpers/run';
import { seedTask } from './helpers/tasks';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-mcp-login-');
const stops: (() => void)[] = [];
afterAll(() => { for (const stop of stops) stop(); cleanup(); });

// Stands in for Claude Code's own sign-in, as probed on 2.1.358: it needs a terminal, prints the link, and ends at the first address with its `state`.
const CLAUDE = `#!${process.execPath}
import fs from 'node:fs';
const [, , , verb, server] = process.argv;
if (verb === 'get' && server === 'swap') {
  const file = process.env.LAB + '/.hermit/config.json';
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.channels.custom.send_script = 'send.sh';
  fs.writeFileSync(file, JSON.stringify(config));
}
if (verb === 'get') { console.log(['crm', 'nolink', 'broken', 'swap', 'slow'].includes(server) ? server + ':\\n  Status: ! Needs authentication' : server === 'erp' ? 'erp:\\n  Status: ✔ Connected' : 'No MCP server named "' + server + '".'); process.exit(0); }
if (!process.stdout.isTTY) process.exit(1);
fs.appendFileSync(process.env.LAB + '/starts', server + '\\n');
if (server === 'nolink') process.exit(1);
const listener = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  const url = new URL(req.url);
  if (url.searchParams.get('state') === 'GIVEUP') { setTimeout(() => process.exit(1), 50); return new Response('stopped'); }
  if (url.searchParams.get('state') === 'KILLED') { setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50); return new Response('killed'); }
  // The time runs out while it finishes with an address that came in time.
  if (server === 'slow') { fs.writeFileSync(process.env.LAB + '/time-is-up', ''); return new Promise(done => setTimeout(() => { done(new Response('done')); setTimeout(() => process.exit(0), 50); }, 1500)); }
  if (server === 'broken') return new Response('down', { status: 500 });
  if (url.searchParams.get('state') !== 'GOODSTATE') return new Response('bad state', { status: 400 });
  setTimeout(() => process.exit(0), 50);
  return new Response('done');
} });
console.log('Open this link:\\nhttps://auth.example/authorize?client_id=x&redirect_uri=' + encodeURIComponent('http://127.0.0.1:' + listener.port + '/callback') + '&state=GOODSTATE\\n');
`;

function agent(config: object = {}) {
  const cwd = freshDir();
  const dir = path.join(cwd, '.hermit');
  const chat = startHttpStub();
  stops.push(chat.stop);
  const bin = path.join(cwd, 'bin');
  const channel = path.join(cwd, '.claude.local/channels/telegram');
  for (const folder of [path.join(dir, 'state'), bin, channel]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), CLAUDE, { mode: 0o755 });
  fs.writeFileSync(path.join(channel, '.env'), 'TELEGRAM_BOT_TOKEN=t\n');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC',
    channels: { telegram: { enabled: true, allowed_users: ['op', 'op2', 'member'], operators: ['op', 'op2'], bot_username: 'bot', bot_user_id: '777' } }, ...config })));
  fs.writeFileSync(path.join(dir, 'state/runtime.json'), JSON.stringify({ version: 1, cc_session_id: 'resident', runtime_mode: 'interactive' }));
  fs.writeFileSync(path.join(dir, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident', queue: QUEUE_PROTOCOL }));
  const env: Record<string, string> = { AGENT_DIR: dir, LAB: cwd, HERMIT_TELEGRAM_API_URL: chat.url, PATH: `${bin}:${process.env.PATH}` };
  const run = async (script: string, args: string[]) => JSON.parse((await runScript(script, { cwd, env, args })).stdout);
  const say = (body: string, user: string, room: string) => `<channel source="telegram" chat_id="${room}" user="${user}" user_id="${user}">${body}</channel>`;
  const waiting = path.join(dir, 'state/mcp-login.json');
  return {
    cwd, dir, env, waiting, run,
    said: () => chat.requests.map(({ body }) => ({ to: String(body.chat_id), text: String(body.text) })),
    login: (server: string, user = 'op', room = '1') => run('mcp-login.ts', [server, '--chat', `telegram:${room}`, '--user', user]),
    raw: (verb: string, text: string) => run('harness-mod.ts', [verb, 'resident', text]),
    command: (body: string, user = 'op', room = '1') => run('harness-mod.ts', ['intake', 'resident', say(body, user, room)]),
    paste: (address: string, user = 'op', room = '1') => run('harness-mod.ts', ['sign-in-address', 'resident', say(address, user, room)]),
    address: (state = 'GOODSTATE') => `${JSON.parse(fs.readFileSync(waiting, 'utf8')).callback}?code=SECRETCODE&state=${state}`,
    starts: () => { try { return fs.readFileSync(path.join(cwd, 'starts'), 'utf8').trim().split('\n').length; } catch { return 0; } },
  };
}
async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < 200; i++) { const value = read(); if (value) return value; await Bun.sleep(50); }
  throw new Error('nothing happened');
}
const NO_MATCH = 'fits no sign-in that is waiting';
const queued = (dir: string) => until(() => fs.existsSync(path.join(dir, 'state', QUEUE_DIR)) && fs.readdirSync(path.join(dir, 'state', QUEUE_DIR))[0]);
/** Every file the agent's folder holds, the channel log's database included. */
const everything = (cwd: string) => (fs.readdirSync(cwd, { recursive: true }) as string[]).map(file => path.join(cwd, file))
  .filter(file => fs.statSync(file).isFile() && !file.endsWith('/bin/claude')).map(file => fs.readFileSync(file, 'latin1')).join('\n');

for (const route of ['the agent', '!mcp login'] as const) {
  test(`${route} starts it, the person pastes the address, and the tool is reconnected with neither kept anywhere`, async () => {
    // Someone who holds only the sign-in right can finish the whole thing.
    const a = agent({ grants: { 'login:tools': ['telegram:member'] } });
    if (route === 'the agent') expect(await a.login('crm', 'member')).toEqual({ status: 'link_sent' });
    else expect(await a.command('!mcp login crm', 'member')).toEqual({ decision: 'refuse', reason: '', silent: true });
    await until(() => fs.existsSync(a.waiting));
    expect(a.said()).toEqual([{ to: '1', text: expect.stringContaining('https://auth.example/authorize?') }]);
    expect(everything(a.cwd)).not.toContain('auth.example');
    expect(await a.paste(a.address(), 'member')).toEqual({ decision: 'ok' });
    await queued(a.dir);
    const entry = claim(a.dir, 'resident', '1.0.0');
    expect(entry).toMatchObject({ commands: [{ command: '/mcp', arg: 'reconnect crm' }], reply_to: { source: 'telegram', chat_id: '1' } });
    expect(fs.readdirSync(path.join(a.dir, 'state', INFLIGHT_DIR))).toHaveLength(1);
    await until(() => !fs.existsSync(path.join(a.dir, 'state/.mcp-login.lock')));
    expect(fs.existsSync(a.waiting)).toBe(false);
    expect(`${everything(a.cwd)}${JSON.stringify(a.said())}`).not.toContain('SECRETCODE');
    expect(a.said()).toHaveLength(1);
  });
}

test('the time the person is given is the time there is, and ends before Claude Code gives up', async () => {
  // How long `claude mcp login` waits, as timed on 2.1.358 against a stand-in sign-in server. A minute is left to send the link and to finish.
  const CLAUDE_GIVES_UP_MS = 5 * 60_000;
  const a = agent();
  const asked = Date.now();
  await a.login('crm');
  const { until: end } = JSON.parse(fs.readFileSync(a.waiting, 'utf8'));
  expect(end - Date.now()).toBeLessThanOrEqual(CLAUDE_GIVES_UP_MS - 60_000);
  expect(end - asked).toBeGreaterThanOrEqual(SIGN_IN_MINUTES * 60_000);
  expect(a.said()[0]!.text).toContain(`within ${SIGN_IN_MINUTES} minutes`);
  expect(fs.readFileSync(path.join(import.meta.dir, '../docs/access-model.md'), 'utf8')).toContain(`paste it in the same chat within ${SIGN_IN_MINUTES} minutes`);
  await a.paste(a.address());
  await queued(a.dir);
});

test('an address pasted just in time is finished, not cut off', async () => {
  const a = agent();
  const clock = path.join(a.cwd, 'clock.ts');
  fs.writeFileSync(clock, `const now = Date.now; const up = ${JSON.stringify(path.join(a.cwd, 'time-is-up'))};\nDate.now = () => now() + (require('node:fs').existsSync(up) ? ${SIGN_IN_MINUTES * 60_000} : 0);\n`);
  a.env.BUN_OPTIONS = `--preload=${clock}`;
  expect(await a.login('slow')).toEqual({ status: 'link_sent' });
  await a.paste(a.address());
  await until(() => !fs.existsSync(path.join(a.dir, 'state/.mcp-login.lock')));
  expect(fs.readdirSync(path.join(a.dir, 'state', QUEUE_DIR))).toHaveLength(1);
  expect(a.said()).toHaveLength(1);
});

test('a member without the right starts nothing on either route', async () => {
  const a = agent({ grants: { 'session:mcp': ['members'] } });
  expect(await a.login('crm', 'member')).toEqual({ status: 'not_started', reason: expect.stringContaining('open only to operators') });
  expect((await a.command('!mcp login crm', 'member')).decision).toBe('pass');
  // The right to reconnect is another one, and still theirs.
  expect((await a.command('!mcp reconnect crm', 'member')).decision).toBe('queued');
  expect([a.starts(), a.said()]).toEqual([0, []]);
});

test('`!mcp` turned off turns off its login too', async () => {
  const a = agent({ chat_commands: { mcp: { enabled: false } } });
  expect((await a.command('!mcp login crm')).decision).toBe('pass');
  expect(a.starts()).toBe(0);
});

test('only the person who asked, in the same chat, with the address of this sign-in, once', async () => {
  const a = agent();
  await a.login('crm');
  const good = a.address();
  for (const [address, user, room] of [[good, 'op2', '1'], [good, 'member', '1'], [good, 'op', '2'], [a.address('OTHER'), 'op', '1'], [good.replace(/:\d+/, ':1'), 'op', '1']] as const) {
    const before = a.said().length;
    await a.paste(address, user, room);
    expect(a.said().slice(before)).toEqual([{ to: room, text: expect.stringContaining(NO_MATCH) }]);
    expect(fs.existsSync(a.waiting)).toBe(true);
  }
  // Someone the channel does not let in hears nothing.
  const before = a.said().length;
  await a.paste(good, 'stranger');
  expect(a.said()).toHaveLength(before);
  await Promise.all([a.paste(good), a.paste(good)]);
  await queued(a.dir);
  await a.paste(good);
  expect(a.said().slice(before).map(({ text }) => text.includes(NO_MATCH))).toEqual([true, true]);
  expect(fs.readdirSync(path.join(a.dir, 'state', QUEUE_DIR))).toHaveLength(1);
});

for (const channel of ['telegram', 'custom'] as const) test(`where the agent only listens on ${channel}, an address that is not for it gets no answer`, async () => {
  const entry = { enabled: true, allowed_users: ['op'], operators: ['op'], passive_chats: ['1'], bot_username: 'bot', bot_user_id: '777',
    attributes: { thread_id: 'thread_id', ...(channel === 'custom' ? { mentioned: 'mentioned' } : {}) }, ...(channel === 'custom' ? { send_script: 'send.sh' } : {}) };
  const a = agent({ channels: { [channel]: entry } });
  fs.writeFileSync(path.join(a.cwd, 'send.sh'), '#!/bin/bash\necho "$HERMIT_CHAT_ID" >> "$HERMIT_DIR/../sent"\n', { mode: 0o755 });
  const answers = () => channel === 'telegram' ? a.said().length : (() => { try { return fs.readFileSync(path.join(a.cwd, 'sent'), 'utf8').trim().split('\n').length; } catch { return 0; } })();
  const paste = async (chat: string, text = '', attribute = '') => {
    const before = answers();
    await a.raw('sign-in-address', `<channel source="${channel}" chat_id="${chat}" user="op" user_id="op" message_id="m"${attribute}>${text}http://localhost:3000/callback?code=SECRETCODE</channel>`);
    return answers() - before;
  };
  const wait = (chat: string) => fs.writeFileSync(a.waiting, JSON.stringify({ chat: `${channel}:${chat}`, user: 'op', callback: 'http://127.0.0.1:1/callback', until: Date.now() + 60_000 }));
  expect(await paste('1')).toBe(0);
  expect(await paste('2')).toBe(1);
  expect(channel === 'telegram' ? await paste('1', '@bot ') : await paste('1', '', ' mentioned="true"')).toBe(1);
  wait('2');
  expect(await paste('1')).toBe(0);
  wait('1');
  expect(await paste('1')).toBe(1);
  // One a killed sign-in left behind waits for nothing.
  fs.writeFileSync(a.waiting, JSON.stringify({ ...JSON.parse(fs.readFileSync(a.waiting, 'utf8')), until: Date.now() - 1 }));
  expect(await paste('1')).toBe(0);
  fs.rmSync(a.waiting);
  const open = (chat: string) => seedTask(a.dir, 'open', undefined, ['--title', 'Work', '--requester', `${channel}:op`, '--done', 'Done', '--conversation', chat]).id;
  const file = (id: string) => path.join(a.dir, 'tasks', `${id}.md`);
  const inThread = (chat: string) => paste(chat, '', ' thread_id="7"');
  // Work open in the chat makes its messages the agent's; a proposal that waits there does not.
  const shared = open(`${channel}:1`);
  expect(await paste('1')).toBe(1);
  fs.writeFileSync(file(shared), fs.readFileSync(file(shared), 'utf8').replace(/^kind: .*$/m, 'kind: "proposal"'));
  expect(await paste('1')).toBe(0);
  // A task's own thread is the agent's, open or closed, until it is muted.
  for (const chat of ['1', '2']) {
    const id = open(`${channel}:${chat}~7`);
    expect(await inThread(chat)).toBe(1);
    seedTask(a.dir, 'note', id, ['--muted', 'true']);
    expect(await inThread(chat)).toBe(0);
    // A question of the agent's that waits there does not unmute it.
    const question = seedTask(a.dir, 'open', undefined, ['--title', 'Which one?', '--requester', 'agent', '--done', 'Answered', '--conversation', `${channel}:${chat}~7`,
      '--waiting-on', 'chat', '--decision', JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1 })]).id;
    expect(await inThread(chat)).toBe(0);
    fs.rmSync(file(question));
    seedTask(a.dir, 'cancel', id, ['--actor', 'host'], 'over');
    expect(await inThread(chat)).toBe(0);
    seedTask(a.dir, 'cancel', open(`${channel}:${chat}~7`), ['--actor', 'host'], 'over');
    expect(await inThread(chat)).toBe(1);
  }
  expect(everything(a.cwd)).not.toContain('SECRETCODE');
});

test('an expired address, and one whose right was taken away meanwhile, are not used', async () => {
  const a = agent();
  await a.login('crm');
  const [good, saved] = [a.address(), JSON.parse(fs.readFileSync(a.waiting, 'utf8'))];
  fs.writeFileSync(a.waiting, JSON.stringify({ ...saved, until: Date.now() - 1 }));
  await a.paste(good);
  expect(a.said().at(-1)!.text).toContain(NO_MATCH);
  fs.writeFileSync(a.waiting, JSON.stringify(saved));
  const file = path.join(a.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...config, grants: { 'login:tools': [] } }));
  await a.paste(good);
  expect(a.said().at(-1)!.text).toContain(NO_MATCH);
  expect(fs.existsSync(path.join(a.dir, 'state', QUEUE_DIR))).toBe(false);
  // Ends the background process.
  fs.writeFileSync(file, JSON.stringify(config));
  await a.paste(good);
  await queued(a.dir);
});

test('a second sign-in waits for the first, on both routes', async () => {
  const a = agent();
  await a.login('crm');
  expect(await a.login('crm', 'op2', '2')).toEqual({ status: 'not_started', reason: expect.stringContaining('another sign-in is waiting') });
  await a.command('!mcp login crm', 'op2', '2');
  await until(() => a.said().some(({ to, text }) => to === '2' && text.includes('Another sign-in is waiting')));
  expect(a.starts()).toBe(1);
  await a.paste(a.address());
  await queued(a.dir);
});

/** An agent on a script channel, whose sends are kept as one line each. */
function custom(exit = 0) {
  const a = agent({ channels: { custom: { enabled: true, allowed_users: ['op'], operators: ['op'], send_script: 'send.sh' } } });
  fs.writeFileSync(path.join(a.cwd, 'send.sh'), `#!/bin/bash\n{ echo "to=$HERMIT_CHAT_ID reply=$HERMIT_REPLY_TO final=$HERMIT_FINAL late=$HERMIT_LATE $(cat | tr '\\n' ' ')"; } >> "$HERMIT_DIR/../sent"\nexit ${exit}\n`, { mode: 0o755 });
  return { ...a, sent: () => { try { return fs.readFileSync(path.join(a.cwd, 'sent'), 'utf8').trim().split('\n'); } catch { return []; } },
    ended: () => until(() => !fs.existsSync(path.join(a.dir, 'state/.mcp-login.lock'))),
    ask: (server: string, message: string) => a.run('mcp-login.ts', [server, '--chat', 'custom:9', '--user', 'op', '--reply-to', message]),
    from: (id: string, body: string) => `<channel source="custom" chat_id="9" user_id="op" message_id="${id}">${body}</channel>` };
}

test('on a script channel every send answers its message, so a relay never sends the link elsewhere', async () => {
  const a = custom(0);
  const args = ['crm', '--chat', 'custom:9', '--user', 'op'];
  expect(await a.run('mcp-login.ts', args)).toEqual({ status: 'not_started', reason: expect.stringContaining('--reply-to') });
  expect(await a.run('mcp-login.ts', [...args, '--reply-to', 'm0'])).toEqual({ status: 'link_sent' });
  // The agent's own reply ends that turn.
  expect(a.sent()).toEqual([expect.stringMatching(/^to=9 reply=m0 final= late=0 .*auth\.example/)]);
  await a.raw('sign-in-address', a.from('m1', a.address('OTHER')));
  expect(a.sent()[1]).toMatch(/^to=9 reply=m1 final=1 late=0 .*fits no sign-in/);
  await a.raw('sign-in-address', a.from('m2', a.address()));
  await queued(a.dir);
  expect(claim(a.dir, 'resident', '1.0.0')?.reply_to).toMatchObject({ source: 'custom', chat_id: '9', message_id: 'm2' });

  const b = custom(0);
  await b.raw('intake', b.from('m3', '!mcp login crm'));
  await until(() => fs.existsSync(b.waiting));
  expect(b.sent()).toEqual([expect.stringMatching(/^to=9 reply=m3 final=1 late=0 .*auth\.example/)]);
  await b.raw('sign-in-address', b.from('m4', b.address()));
  await queued(b.dir);

  // A link that was refused is followed by a line without it.
  const c = custom(1);
  await c.raw('intake', c.from('m5', '!mcp login crm'));
  expect(await until(() => c.sent()[1])).toMatch(/^to=9 reply=m5 final=1 late=0 The sign-in to crm was not finished/);
});

test('what a killed sign-in left behind is not taken for the link of the next one', async () => {
  const a = agent();
  fs.writeFileSync(a.waiting, JSON.stringify({ chat: 'telegram:1', user: 'op', callback: 'http://127.0.0.1:1/callback', until: Date.now() + 60_000 }));
  expect((await a.login('erp')).status).toBe('not_started');
  expect(fs.existsSync(a.waiting)).toBe(false);
  const both = await Promise.all([a.login('crm'), a.login('crm', 'op2', '2')]);
  expect(both.map(({ status }) => status).sort()).toEqual(['link_sent', 'not_started']);
  await a.paste(a.address(), ...(both[0].status === 'link_sent' ? ['op', '1'] : ['op2', '2']) as [string, string]);
  await queued(a.dir);
});

test('a channel no script can send to is told so by the command', async () => {
  const a = agent({ channels: { custom: { enabled: true, allowed_users: ['op'], operators: ['op'] } } });
  const refused = await a.raw('intake', '<channel source="custom" chat_id="9" user_id="op">!mcp login crm</channel>');
  expect(refused).toMatchObject({ decision: 'refuse', reason: expect.stringContaining('/mcp'), reply_to: { source: 'custom', chat_id: '9' } });
  expect(a.starts()).toBe(0);
});

test('a tool that works, or that nobody added, is left alone and named', async () => {
  const a = agent();
  expect(await a.login('erp')).toEqual({ status: 'not_started', reason: '✔ Connected' });
  await a.command('!mcp login nosuch');
  expect((await until(() => a.said()[0])).text).toContain('No sign-in was started for nosuch: No MCP server named');
  expect(a.starts()).toBe(0);
});

test('without a loaded mod nothing could take the address, so no link goes out', async () => {
  const a = agent();
  fs.rmSync(path.join(a.dir, 'state/harness-mod-loaded.json'));
  expect((await a.login('crm')).status).toBe('not_started');
  expect(a.starts()).toBe(0);
});

test('a link the chat did not get ends the sign-in and is not handed to the model', async () => {
  const a = agent();
  fs.rmSync(path.join(a.cwd, '.claude.local/channels/telegram/.env'));
  expect(await a.login('crm')).toEqual({ status: 'not_started', reason: expect.stringContaining('the link did not reach the chat') });
  expect(fs.existsSync(a.waiting)).toBe(false);
});

test('a script channel message without an id starts nothing, and is told so', async () => {
  const a = custom();
  await a.raw('intake', '<channel source="custom" chat_id="9" user_id="op">!mcp login crm</channel>');
  expect(await until(() => a.sent()[0])).toMatch(/^to=9 reply= final= late=0 No sign-in was started/);
  expect(a.starts()).toBe(0);
});

test('an end without a pasted address is a late answer to the request', async () => {
  const a = custom();
  expect(await a.ask('crm', 'm1')).toEqual({ status: 'link_sent' });
  await fetch(a.address('GIVEUP'));
  await a.ended();
  expect(a.sent().slice(1)).toEqual([expect.stringMatching(/^to=9 reply=m1 final= late=1 The sign-in to crm was not finished/)]);

  // Finished in a browser on the host: the reconnect's reply is the late answer.
  expect(await a.ask('crm', 'm2')).toEqual({ status: 'link_sent' });
  await fetch(a.address());
  await queued(a.dir);
  const { id } = claim(a.dir, 'resident', '1.0.0')!;
  await a.raw('finalize', JSON.stringify({ id, legs: [{ command: '/mcp', status: 'ok', text: 'Reconnected' }] }));
  expect(a.sent().at(-1)).toMatch(/^to=9 reply=m2 final= late=1 .*Reconnected/);
});

test('a sign-in that ends before it gives a link is answered once, on both routes', async () => {
  const a = custom();
  expect(await a.ask('nolink', 'm1')).toEqual({ status: 'not_started', reason: 'Claude Code gave no sign-in link' });
  await a.ended();
  expect(a.sent()).toEqual([]);
  await a.raw('intake', a.from('m2', '!mcp login nolink'));
  await until(() => a.sent()[0]);
  await a.ended();
  expect(a.sent()).toEqual([expect.stringMatching(/^to=9 reply=m2 final=1 late=0 The sign-in to nolink was not finished/)]);
});

test('an address the sign-in fails on ends it with one answer', async () => {
  const a = custom();
  expect(await a.ask('broken', 'm1')).toEqual({ status: 'link_sent' });
  await a.raw('sign-in-address', a.from('m2', a.address()));
  await a.ended();
  expect(a.sent().slice(1)).toEqual([expect.stringMatching(/^to=9 reply=m2 final=1 late=0 The sign-in to broken was not finished/)]);
});

test('a sign-in stopped by a signal ends at once', async () => {
  const a = custom();
  expect(await a.ask('crm', 'm1')).toEqual({ status: 'link_sent' });
  await fetch(a.address('KILLED'));
  await a.ended();
  expect(a.sent().slice(1)).toEqual([expect.stringMatching(/^to=9 reply=m1 final= late=1 The sign-in to crm was not finished/)]);
});

test('an address answered after its sign-in ended leaves the next one alone', async () => {
  const a = custom();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  const old = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => { asked.resolve(); return answer.promise; } });
  stops.push(() => old.stop(true));
  fs.writeFileSync(a.waiting, JSON.stringify({ chat: 'custom:9', user: 'op', callback: `http://127.0.0.1:${old.port}/callback`, until: Date.now() + 60_000 }));
  const paste = a.raw('sign-in-address', a.from('m1', a.address()));
  await asked.promise;
  fs.rmSync(`${a.waiting}.taken`);
  expect(await a.ask('crm', 'm2')).toEqual({ status: 'link_sent' });
  answer.resolve(new Response('down', { status: 500 }));
  await paste;
  expect(fs.existsSync(`${a.waiting}.taken`)).toBe(false);
  await a.raw('sign-in-address', a.from('m3', a.address()));
  await queued(a.dir);
  expect(claim(a.dir, 'resident', '1.0.0')?.reply_to).toMatchObject({ message_id: 'm3' });
  expect(a.sent()).toHaveLength(1);
});

test('a send script set up while the sign-in starts does not get a link without a message id', async () => {
  const a = custom();
  const file = path.join(a.dir, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete config.channels.custom.send_script;
  fs.writeFileSync(file, JSON.stringify(config));
  expect(await a.run('mcp-login.ts', ['swap', '--chat', 'custom:9', '--user', 'op'])).toEqual({ status: 'not_started', reason: expect.stringContaining('the link did not reach the chat') });
  expect(a.sent()).toEqual([]);
});
