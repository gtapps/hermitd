// The agent's own Claude login: asked where the lab sends it, answered only there and only by someone who may sign
// it in, and waiting on the host otherwise.
//
// Usage: bun run test hermitd -- tests/agent-login.test.ts   (from the repo root)

import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { useFakeClaude } from './helpers/auth-status';
import { PLUGIN_ROOT } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { accessPolicy } from '../scripts/lib/access';
import { loginChats, loginReplies, readLoginNeeded } from '../scripts/lib/agent-login';
import { logMessage, rows } from '../scripts/lib/channel-log';
import { projectStatus, renderStatus } from '../scripts/lib/hermit-status';
import { loadMessages } from '../scripts/lib/messages';
import { decideSettingsGate } from '../scripts/settings-gate';
import { upgraded } from './helpers/access';

const LINK = 'https://claude.com/cai/oauth/authorize?code=true&state=abc';
const TOKEN = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789';
const EN = loadMessages('/nonexistent', 'en');
useFakeClaude();

type Lab = { dir: string; root: string; sent: [string, string][]; nextPoll: () => Promise<void>; start: (...args: string[]) => ReturnType<typeof Bun.spawn>; cleanup: () => void };
/** `client_it` may sign the agent in and is asked in `it_chat`; Ana is a member without that right. */
const IT = { groups: { client_it: ['discord:IT'] }, grants: { 'login:agent': ['client_it'] }, routes: { home: { to: 'discord:C1' }, it_chat: { to: 'discord:C2' } }, send: { agent_login: ['it_chat'] } };

function lab(extra: object = IT): Lab {
  const wd = setupWorkdir();
  const dir = path.join(wd.dir, '.hermit');
  const sent: [string, string][] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === 'GET') return Response.json({ type: 0 });
    sent.push([new URL(req.url).pathname.split('/')[2], (await req.json() as any).content]);
    return Response.json({});
  } });
  const token = path.join(wd.dir, 'discord');
  fs.mkdirSync(token);
  fs.mkdirSync(path.join(wd.dir, 'claude'));
  fs.writeFileSync(path.join(token, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ auth_mode: 'token', ...extra, chat_commands: { $access: 1 },
    channels: { discord: { enabled: true, operators: ['BOSS'], members: ['IT', 'ANA', 'BOSS'], state_dir: token }, telegram: { enabled: true, members: ['IT'] } } })));
  // Stands in for the pane that prints the link, then the credential once the code is pasted.
  const bin = path.join(wd.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
f="${wd.dir}/capture"
case "$1" in
pipe-pane) printf '%s' "$5" | sed "s/^cat >> '//; s/'$//" > "$f"; printf '%s\\n' '${LINK}' >> "$(cat "$f")" ;;
send-keys) if [ "$2" = -l ]; then echo "$6" >> "${wd.dir}/codes"; printf '%s\\n' '${TOKEN}' >> "$(cat "$f")"; fi ;;
esac
`, { mode: 0o755 });
  // Only the fake relay advances through the browser grace period. Keep chat
  // timestamps on the real clock and signal each completed, unanswered poll.
  // 2000 is POLL_MS in setup-token-mint.ts: change both together, or nextPoll() times out.
  const clock = path.join(wd.dir, 'poll-clock.js');
  fs.writeFileSync(clock, `const fs = require('node:fs');
const { sleep } = Bun;
const now = Date.now;
let elapsed = 0;
Date.now = () => now() + elapsed;
Bun.sleep = async ms => {
  if (ms !== 2000) return sleep(ms);
  fs.appendFileSync('polls', '.');
  await sleep(10);
  elapsed += ms;
};
`);
  const polls = () => fs.statSync(path.join(wd.dir, 'polls'), { throwIfNoEntry: false })?.size ?? 0;
  const running: ReturnType<typeof Bun.spawn>[] = [];
  return { dir, root: wd.dir, sent,
    nextPoll: () => {
      const completed = polls();
      return until(() => polls() > completed);
    },
    start: (...args) => {
      const preload = args[0] === 'relay' ? ['--preload', clock] : [];
      const child = Bun.spawn([process.execPath, ...preload, path.join(PLUGIN_ROOT, 'scripts/setup-token-mint.ts'), ...args], { cwd: wd.dir, stdout: 'pipe', stderr: 'pipe',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HERMIT_DIR: dir, AGENT_DIR: dir, TMPDIR: wd.dir, CLAUDE_CONFIG_DIR: path.join(wd.dir, 'claude'), HERMIT_DISCORD_API_URL: `http://127.0.0.1:${server.port}` } });
      running.push(child);
      return child;
    },
    cleanup: () => { for (const child of running) child.kill(); server.stop(true); wd.cleanup(); } };
}
const say = (dir: string, chat: string, user: string, text: string, extra: object = {}) =>
  logMessage(dir, { source: 'discord', chat_id: chat, direction: 'in', sender: user, sender_id: user, verified_id: user, text, ...extra } as any);
async function until(done: () => unknown): Promise<void> {
  const end = Date.now() + 40_000;
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(50);
  }
}

describe('whose reply counts', () => {
  let l: Lab;
  beforeAll(() => { l = lab(); });
  afterAll(() => l.cleanup());
  const since = new Date(Date.now() - 1000).toISOString();
  test.each([
    ['someone who may sign it in', 'C2', 'IT', {}, 1],
    ['a member without the right', 'C2', 'ANA', {}, 0],
    ['an operator the lab left out', 'C2', 'BOSS', {}, 0],
    ['the right person in the home chat', 'C1', 'IT', {}, 0],
    ['the same chat id on another channel', 'C2', 'IT', { source: 'telegram' }, 0],
    ['a sender the channel does not identify', 'C2', 'IT', { verified_id: null }, 0],
  ] as const)('%s', (_name, chat, user, extra, count) => {
    const word = `reauth-${Bun.randomUUIDv7()}`;
    say(l.dir, chat, user, word, extra);
    expect(loginReplies(l.dir, since, loginChats(l.dir)).filter(row => row.text === word)).toHaveLength(count);
  });
});

test('an expired login is asked for in the chosen chat, and only a permitted reply there gets the link and gives the code', async () => {
  const l = lab();
  try {
    const relay = l.start('relay');
    await until(() => l.sent.length === 2);
    expect(l.sent).toEqual([['C2', EN.t('mint_ack_prompt', { keyword: 'reauth' })], ['C1', EN.t('agent_offline')]]);
    await until(() => readLoginNeeded(l.dir)?.home_told);
    expect(readLoginNeeded(l.dir)).toMatchObject({ waits_on: 'chat', home_told: true });
    say(l.dir, 'C1', 'IT', 'reauth');
    say(l.dir, 'C2', 'ANA', 'reauth');
    await l.nextPoll();
    await l.nextPoll();
    expect(l.sent).toHaveLength(2);
    say(l.dir, 'C2', 'IT', 'reauth');
    await until(() => l.sent.length === 3);
    await l.nextPoll(); // the code window starts after the link has gone out
    expect(l.sent[2]).toEqual(['C2', EN.t('mint_open_link', { url: LINK })]);
    say(l.dir, 'C2', 'ANA', 'WRONG-1');
    say(l.dir, 'C1', 'IT', 'WRONG-2');
    say(l.dir, 'C2', 'IT', 'RIGHT-3');
    expect(await relay.exited).toBe(0);
    expect(fs.readFileSync(path.join(l.root, 'codes'), 'utf8')).toBe('RIGHT-3\n');
    expect(l.sent.slice(3).map(([chat]) => chat)).toEqual(['C2']);
    expect(readLoginNeeded(l.dir)).toBeNull();
    expect(JSON.stringify(rows(l.dir).rows)).not.toContain('oauth');
  } finally { l.cleanup(); }
}, 60_000);

test('with no chat chosen it waits on the host, and the home chat hears one plain line per expiry', async () => {
  const l = lab({ routes: { home: { to: 'discord:C1' } } });
  try {
    for (let i = 0; i < 2; i++) {
      const relay = l.start('relay');
      expect(await relay.exited).toBe(1);
      expect(JSON.parse(await new Response(relay.stdout as ReadableStream).text())).toEqual({ error: 'waits_on_host' });
    }
    expect(l.sent).toEqual([['C1', EN.t('agent_offline')]]);
    const status = projectStatus(l.root, false, true);
    expect(status.login).toMatchObject({ state: 'expired', waits_on: 'host', sign_in: [expect.stringContaining('setup-token-mint terminal'), expect.any(String)] });
    expect(renderStatus([projectStatus(l.root, false)])).toContain('its Claude login expired');
    const ask = l.start('ask');
    expect(await ask.exited).toBe(0);
    expect(JSON.parse(await new Response(ask.stdout as ReadableStream).text())).toEqual({ status: 'host_only' });
  } finally { l.cleanup(); }
}, 30_000);

test('a home chat that was asked gets no second line, and a renewal says nothing about being off', async () => {
  const l = lab({ ...IT, send: { agent_login: ['home'] } });
  try {
    l.start('relay');
    await until(() => readLoginNeeded(l.dir)?.waits_on === 'chat');
    await l.nextPoll();
    expect(l.sent).toEqual([['C1', EN.t('mint_ack_prompt', { keyword: 'reauth' })]]);
  } finally { l.cleanup(); }
  const r = lab();
  try {
    r.start('relay', '--renew');
    await until(() => r.sent.length);
    await r.nextPoll();
    expect(r.sent).toEqual([['C2', EN.t('mint_renew_prompt', { keyword: 'reauth' })]]);
    expect(readLoginNeeded(r.dir)).toBeNull();
    expect(projectStatus(r.root, false, true).login).toBeNull();
  } finally { r.cleanup(); }
}, 30_000);

test('a channel log from before gains the identified sender, empty for old rows', () => {
  const l = lab();
  try {
    say(l.dir, 'C2', 'IT', 'old row');
    const file = [...new Bun.Glob('**/*.{db,sqlite}').scanSync({ cwd: l.dir, absolute: true })][0];
    const db = new Database(file);
    db.run('ALTER TABLE messages DROP COLUMN verified_id');
    db.close();
    say(l.dir, 'C2', 'IT', 'new row');
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(loginReplies(l.dir, since, ['discord:C2']).map(row => row.text)).toEqual(['new row']);
  } finally { l.cleanup(); }
});

test('the sign-in steps run only for someone at the terminal; asking is open to every turn', () => {
  const l = lab();
  try {
    const decide = (command: string, prompt: string) => {
      const transcript = path.join(l.root, 'transcript.jsonl');
      fs.writeFileSync(transcript, JSON.stringify({ type: 'user', ...(!prompt.startsWith('<') && { origin: { kind: 'human' } }), message: { content: prompt } }) + '\n');
      return decideSettingsGate({ tool_name: 'Bash', tool_input: { command }, cwd: l.root, permission_mode: 'auto', transcript_path: transcript } as any, { dir: l.dir });
    };
    const chat = '<channel source="discord" chat_id="C2" user_id="IT" user="it">reauth</channel>';
    for (const step of ['start', 'await-url', 'submit-code ABC', 'await-token-and-install', 'terminal']) {
      expect(decide(`bun /plugin/scripts/setup-token-mint.ts ${step}`, chat), step).toMatchObject({ decision: 'deny', reason: expect.stringContaining('setup-token-mint.ts ask') });
      expect(decide(`bun /plugin/scripts/setup-token-mint.ts ${step}`, 'renew the login'), step).toBeNull();
    }
    for (const step of ['ask', 'status', 'abort']) expect(decide(`bun /plugin/scripts/setup-token-mint.ts ${step}`, chat), step).toBeNull();
  } finally { l.cleanup(); }
});

describe('the agent says it asked only once a chat has the request', () => {
  test('delivered', async () => {
    const l = lab();
    try {
      const ask = l.start('ask');
      expect(await ask.exited).toBe(0);
      expect(l.sent.map(([chat]) => chat)).toEqual(['C2']);
      expect(JSON.parse(await new Response(ask.stdout as ReadableStream).text())).toEqual({ status: 'asked', chats: ['discord:C2'] });
      process.kill(JSON.parse(fs.readFileSync(path.join(l.dir, 'state/reauth-relay.json'), 'utf8')).pid);
    } finally { l.cleanup(); }
  }, 30_000);
  test('the chat cannot be reached', async () => {
    const l = lab();
    try {
      fs.rmSync(path.join(l.root, 'discord/.env'));
      const ask = l.start('ask');
      expect(await ask.exited).toBe(0);
      expect(JSON.parse(await new Response(ask.stdout as ReadableStream).text())).toEqual({ status: 'not_delivered' });
      expect(l.sent).toEqual([]);
    } finally { l.cleanup(); }
  }, 30_000);
});
