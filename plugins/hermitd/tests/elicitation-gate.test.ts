import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { armAnswer, consumeAnswer, ElicitationStore, elicitationKey } from '../scripts/lib/elicitation-store';
import { freshDirFactory } from './helpers/workdir';
import { runScript } from './helpers/run';
import { markAsked } from './helpers/tasks';
import { mutateTask } from '../scripts/lib/tasks';
import { relayElicitation } from '../scripts/elicitation-gate';
import type { OperatorNotice, SendOptions } from '../scripts/lib/channel-send';
import { QUEUE_PROTOCOL } from '../scripts/model-switch-gate';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('hermit-elicitation-');
afterAll(cleanup);

test('in-flight records sweep expired and other-boot calls', () => {
  const dir = freshDir();
  new ElicitationStore(dir, 'old', 100).record('old-boot', 'server', 'tool', {});
  expect(new ElicitationStore(dir, 'boot', 101).calls()).toEqual([]);
  expect(fs.readdirSync(path.join(dir, 'state/elicitation'))).toEqual([]);
  new ElicitationStore(dir, 'boot', 100).record('expired', 'server', 'tool', {});
  const store = new ElicitationStore(dir, 'boot', 600_101);
  expect(store.calls()).toEqual([]);
  expect(fs.readdirSync(path.join(dir, 'state/elicitation'))).toEqual([]);
});

test('call key includes canonical arguments, schema, server, tool and message', () => {
  const store = new ElicitationStore(freshDir(), 'boot', 100);
  const key = (args: unknown, schema: unknown, server = 'server', tool = 'tool', message = 'question') => {
    store.record('id', server, tool, args);
    return elicitationKey(store.finish('id')!, server, message, schema);
  };
  const expected = key({ outer: { b: 2, a: 1 } }, { b: 2, a: 1 });
  expect(key({ outer: { a: 1, b: 2 } }, { a: 1, b: 2 })).toBe(expected);
  expect(key({ outer: { a: 1, b: 3 } }, { a: 1, b: 2 })).not.toBe(expected);
  expect(key({ outer: { a: 1, b: 2 } }, { a: 1, b: 3 })).not.toBe(expected);
  expect(key({ outer: { a: 1, b: 2 } }, { a: 1, b: 2 }, 'other')).not.toBe(expected);
  expect(key({ outer: { a: 1, b: 2 } }, { a: 1, b: 2 }, 'server', 'other')).not.toBe(expected);
  expect(key({ outer: { a: 1, b: 2 } }, { a: 1, b: 2 }, 'server', 'tool', 'other')).not.toBe(expected);
});

test('armed answers are consumed once and expire at ten minutes', () => {
  const dir = freshDir();
  armAnswer(dir, 'first', { answer: true }, 100);
  armAnswer(dir, 'second', 'decline', 100);
  expect(consumeAnswer(dir, 'first', 600_099)).toEqual({ answer: true });
  expect(consumeAnswer(dir, 'first', 600_099)).toBeUndefined();
  expect(consumeAnswer(dir, 'second', 600_100)).toBeUndefined();
});

const schema = { type: 'object', properties: { confirm: { type: 'boolean' } }, required: ['confirm'] };
const tool = 'mcp__test_server__run';
const formPayload = { mcp_server_name: 'test.server', message: "Proceed with the job?", requested_schema: schema };
const toolPayload = { tool_name: tool, tool_use_id: 'tool-1', tool_input: { destination: 'original' } };
const cancel = { hookEventName: 'Elicitation', action: 'cancel' };

function hookFixture(grants = {}) {
  const cwd = freshDir();
  const dir = path.join(cwd, '.hermit');
  const state = path.join(dir, 'state');
  const transcript = path.join(cwd, 'turn.jsonl');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, '.boot-id'), 'boot');
  fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ cc_session_id: 'session' }));
  fs.writeFileSync(path.join(state, 'harness-mod-loaded.json'), JSON.stringify({ session_id: 'session', queue: QUEUE_PROTOCOL }));
  const channel = path.join(cwd, 'channel');
  fs.mkdirSync(channel);
  fs.writeFileSync(path.join(channel, 'access.json'), JSON.stringify({ allowFrom: ['admin'] }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...upgraded({
    channels: { discord: { state_dir: channel, default_chat_id: 'home', maintainer_channel_id: 'maintainer', allowed_users: ['admin', 'sender'] } },
  }), grants }));
  function origin(kind: string, content: string) {
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', origin: { kind }, message: { content } }) + '\n');
  }
  origin('channel', '<channel source="discord" chat_id="group" user_id="sender" user="Display Name">run the job</channel>');
  const run = async (event: string, fields: Record<string, unknown> = {}, managed = '1') => {
    const result = await runScript('elicitation-gate.ts', {
      cwd, env: { AGENT_DIR: dir, HERMIT_MANAGED: managed },
      stdin: JSON.stringify({ hook_event_name: event, session_id: 'session', transcript_path: transcript, ...fields }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
  };
  // The lab chat is the admin's own direct chat.
  const own = () => fs.writeFileSync(path.join(state, 'channel-chats.json'), JSON.stringify({ discord: { chats: { maintainer: { type: 1, person: 'admin' } } } }));
  return { cwd, dir, run, origin, own };
}

test('gate is silent outside the marked managed resident for every event', async () => {
  const { dir, run } = hookFixture();
  for (const [event, input] of [
    ['Elicitation', formPayload], ['PreToolUse', toolPayload], ['PostToolUse', toolPayload],
    ['PostToolUseFailure', toolPayload], ['PermissionDenied', toolPayload],
  ] as const) {
    expect(await run(event, input, '0')).toBeUndefined();
    expect(await run(event, { ...input, session_id: 'other' })).toBeUndefined();
  }
  expect(fs.existsSync(path.join(dir, 'state/elicitation'))).toBe(false);
  expect(await run('Elicitation', formPayload)).toEqual(cancel);
});

test('one saved answer applies only to identical arguments and is consumed once', async () => {
  const { dir, run } = hookFixture();
  const store = new ElicitationStore(dir, 'boot');
  await run('PreToolUse', toolPayload);
  await run('PreToolUse', { ...toolPayload, tool_name: 'mcp__other__run', tool_use_id: 'other' });
  expect(await run('Elicitation', formPayload)).toEqual(cancel);
  const match = store.calls().find(({ call }) => call.tool === tool)!.call;
  const key = elicitationKey(match, formPayload.mcp_server_name, formPayload.message, schema);
  armAnswer(dir, key, { confirm: true });

  await run('PreToolUse', { ...toolPayload, tool_input: { destination: 'different' } });
  expect(await run('Elicitation', formPayload)).toEqual(cancel);
  await run('PostToolUse', toolPayload);
  await run('PreToolUse', toolPayload);
  expect(await run('Elicitation', formPayload)).toEqual({ hookEventName: 'Elicitation', action: 'accept', content: { confirm: true } });
  expect(await run('Elicitation', formPayload)).toEqual(cancel);
  armAnswer(dir, key, 'decline');
  expect(await run('Elicitation', formPayload)).toEqual({ hookEventName: 'Elicitation', action: 'decline' });
});

test('calls recorded in the same instant cancel without attaching a question, and denial clears the denied call', async () => {
  const { dir, run } = hookFixture();
  const store = new ElicitationStore(dir, 'boot', 1_000);
  store.record('tool-1', 'test_server', tool, toolPayload.tool_input);
  store.record('tool-2', 'test_server', tool, toolPayload.tool_input);
  const second = { ...toolPayload, tool_use_id: 'tool-2' };
  const now = new ElicitationStore(dir, 'boot', 1_000);
  expect(await relayElicitation(dir, now, formPayload)).toEqual({ hookSpecificOutput: cancel });
  expect(now.calls().every(({ call }) => !call.pending)).toBe(true);
  expect(await run('PermissionDenied', second)).toBeUndefined();
  expect(store.calls()).toHaveLength(1);
  expect(await relayElicitation(dir, now, formPayload)).toEqual({ hookSpecificOutput: cancel });
  expect(now.calls()[0].call.pending).toMatchObject({ mode: 'form', message: formPayload.message });
});

// Each route fires nothing after PreToolUse (live probe on 2.1.337), so its record
// stays until a newer call to the same server takes over.
for (const [route, stale] of [
  ['terminal No', { tool_input: { destination: 'denied' } }],
  ['chat-relayed deny', { tool_input: { destination: 'denied' } }],
  ['PermissionRequest decline', { tool_input: { destination: 'denied' } }],
  ['another PreToolUse deny', { tool_name: 'mcp__test_server__complete_authentication', tool_input: {} }],
] as const) {
  test(`a stale record from a ${route} gives way to the newer call on the same server`, async () => {
    const { dir, run } = hookFixture();
    new ElicitationStore(dir, 'boot', Date.now() - 60_000).record('denied', 'test_server', stale.tool_name ?? tool, stale.tool_input);
    await run('PreToolUse', toolPayload);
    const store = new ElicitationStore(dir, 'boot');
    expect(store.calls()).toHaveLength(2);
    expect(await run('Elicitation', formPayload)).toEqual(cancel);
    const pending = store.calls().filter(({ call }) => call.pending);
    expect(pending).toHaveLength(1);
    const fresh = pending[0];
    expect(fresh.call.at).toBe(Math.max(...store.calls().map(({ call }) => call.at)));
    const context = (await run('PostToolUse', toolPayload)).additionalContext;
    expect(context).toContain(formPayload.message);
    expect(context).toContain('task open');
    const key = elicitationKey(fresh.call, formPayload.mcp_server_name, formPayload.message, schema);
    armAnswer(dir, key, { confirm: true });
    await run('PreToolUse', toolPayload);
    expect(await run('Elicitation', formPayload)).toEqual({ hookEventName: 'Elicitation', action: 'accept', content: { confirm: true } });
  });
}

test('post and failure hooks relay to the requester, or to the admin chat when the requester may not confirm', async () => {
  for (const [grants, authority, chat, requester] of [
    [{}, 'requester', 'discord:group', 'discord:sender'],
    [{ 'work:permission-prompt': ['discord:admin'] }, 'admin', 'discord:maintainer', 'agent'],
  ] as const) {
    const { run, cwd } = hookFixture(grants);
    const contexts = [];
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      await run('PreToolUse', toolPayload);
      expect(await run('Elicitation', formPayload)).toEqual(cancel);
      const result = await run(event, toolPayload);
      expect(result.hookEventName).toBe(event);
      contexts.push(result.additionalContext);
    }
    expect(contexts[0]).toBe(contexts[1]);
    // A question for the admins names no chat until it is sent there.
    const direct = authority === 'requester';
    expect(contexts[0]).toContain(`--requester '${requester}'${direct ? ` --conversation '${chat}'` : ' --waiting-on admin'}`);
    expect(contexts[0]).toContain(chat);
    expect(contexts[0]).toContain(`"authority":"${authority}"`);
    expect(contexts[0]).toContain('"resume":"elicit:');
    expect(contexts[0]).toMatch(/--dedupe-key 'elicit:[0-9a-f]{64}'/);
    expect(contexts[0]).toContain('"options":["yes","no"]');
    expect(contexts[0]).toContain('Never send a password or key');
    expect(contexts[0]).toContain(formPayload.message);
    const command = contexts[0].split('\n').find((line: string) => line.startsWith('.hermit/bin/hermitd-run task open'));
    expect(command.endsWith(' --asked')).toBe(direct);
    const saved = Bun.spawnSync(['bash', '-c', command.replace('.hermit/bin/hermitd-run task', `'${process.execPath}' '${path.join(import.meta.dir, '../scripts/task.ts')}'`)],
      { cwd, env: { ...process.env, AGENT_DIR: path.join(cwd, '.hermit') } });
    expect(JSON.parse(saved.stdout.toString())).toMatchObject({ created: true, ...(direct ? { asked: true } : {}) });
  }
});

test('terminal, wake and unsupported forms give the appropriate answer path', async () => {
  const { run, origin, cwd, dir } = hookFixture();
  origin('human', 'run the job');
  await run('PreToolUse', toolPayload);
  await run('Elicitation', formPayload);
  expect((await run('PostToolUse', toolPayload)).additionalContext).toContain('task answer --local');
  origin('task-notification', 'resume the job');
  await run('PreToolUse', toolPayload);
  await run('Elicitation', formPayload);
  const wake = (await run('PostToolUse', toolPayload)).additionalContext;
  expect(wake).toContain('Ask in the admin chat discord:maintainer');
  // Opened before it is sent: a plain yes in that chat answers nothing until the question is there.
  const command = wake.split('\n').find((line: string) => line.startsWith('.hermit/bin/hermitd-run task open'));
  const saved = Bun.spawnSync(['bash', '-c', command.replace('.hermit/bin/hermitd-run task', `'${process.execPath}' '${path.join(import.meta.dir, '../scripts/task.ts')}'`)],
    { cwd, env: { ...process.env, AGENT_DIR: dir } });
  const { id } = JSON.parse(saved.stdout.toString());
  const yes = () => mutateTask(dir, 'answer', undefined, { chat: 'discord:maintainer', user: 'admin', reply: 'yes' }, '');
  expect(yes()).toEqual({ status: 'none', reason: 'no_pending' });
  markAsked(dir, 'discord:maintainer', [id]);
  expect(yes()).toMatchObject({ status: 'match', id });
  expect(wake).toContain('"authority":"admin"');
  await run('PreToolUse', toolPayload);
  await run('Elicitation', { ...formPayload, requested_schema: { type: 'array' } });
  const unsupported = (await run('PostToolUseFailure', toolPayload)).additionalContext;
  expect(unsupported).toContain("An admin must act at the agent's terminal");
  expect(unsupported).not.toContain('task open');
});

test('a form too large for hook context sends the admin to the terminal', async () => {
  const { run } = hookFixture();
  const large = { type: 'object', properties: { confirm: { type: 'boolean', description: 'x'.repeat(9000) } }, required: ['confirm'] };
  await run('PreToolUse', toolPayload);
  await run('Elicitation', { ...formPayload, requested_schema: large });
  const context = (await run('PostToolUse', toolPayload)).additionalContext;
  expect(context).toContain(formPayload.message);
  expect(context).toContain("An admin must act at the agent's terminal.");
  expect(context).not.toContain('task open');
  expect(context.length).toBeLessThan(1000);
});

test('sign-in sends the link only where the agent\'s questions go, and never in hook context', async () => {
  const { dir, run, own } = hookFixture();
  own();
  const url = 'https://auth.example.com/sign-in?flow=confidential';
  const requests: { dir: string; text: string; options: SendOptions | undefined }[] = [];
  const send = async (dir: string, text: string, options?: SendOptions) => {
    requests.push({ dir, text, options });
    return { ok: true };
  };
  await run('PreToolUse', toolPayload);
  expect(await relayElicitation(dir, new ElicitationStore(dir, 'boot'), {
    ...formPayload, mode: 'url', url, message: `Sign into the service at ${url}`,
  }, send)).toEqual({ hookSpecificOutput: cancel });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    dir, options: { target: { id: 'discord', chat_id: 'maintainer' }, sensitive: true },
  });
  const sent = requests[0].text;
  for (const text of ['test.server', 'auth.example.com', 'Sign into the service', url, 'Reply here once you have signed in']) expect(sent).toContain(text);
  const context = (await run('PostToolUseFailure', toolPayload)).additionalContext;
  expect(context).toContain('auth.example.com');
  expect(context).toContain('sent where the lab sends its questions');
  expect(context).not.toContain('confidential');
  expect(context).not.toContain(url);
});

test('private and non-HTTPS links, missing target and failed sends use the terminal path', async () => {
  const { dir, run, own } = hookFixture();
  own();
  let attempts = 0;
  const send = async () => { attempts++; return { ok: false }; };
  const publicUrl = 'https://auth.example.com/sign-in';
  const request = async (url: string) => {
    await run('PreToolUse', toolPayload);
    await relayElicitation(dir, new ElicitationStore(dir, 'boot'), { ...formPayload, mode: 'url', url }, send);
    const context = (await run('PostToolUse', toolPayload)).additionalContext;
    expect(context).toContain("An admin must act at the agent's terminal.");
    expect(context).not.toContain(url);
  };
  for (const url of ['http://auth.example.com/a', 'https://localhost./a', 'https://127.1/a',
    'https://10.2.3.4/a', 'https://172.31.0.1/a', 'https://192.168.3.4/a', 'https://169.254.1.1/a',
    'https://[fe80::1]/a', 'https://[::ffff:7f00:1]/a', 'https://[fd00::1]/a',
    'https://[2002:c0a8:301::1]/a', 'https://[2001:0:4136:e378:8000:63bf:3f57:fdf2]/a', 'https://[2001::1]/a']) await request(url);
  expect(attempts).toBe(0);
  await request(publicUrl);
  expect(attempts).toBe(1);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { default_chat_id: 'home' } } })));
  await request(publicUrl);
  expect(attempts).toBe(1);
});

test('a sign-in link goes where the lab sends its questions, else it stays on the host', async () => {
  const url = 'https://auth.example.com/sign-in?flow=confidential';
  const routes = { home: { to: 'discord:group' }, it_chat: { to: 'telegram:-900' }, lab: { to: 'discord:lab' } };
  // The work was asked for by a member in discord:group.
  const attempt = async (extra: object, channel: object = {}) => {
    const { dir, run } = hookFixture();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { operators: ['admin'], members: ['sender'], ...channel }, telegram: { members: ['9'] } },
      routes, chat_commands: { $access: 1 }, ...extra })));
    const sent: string[] = [];
    await run('PreToolUse', toolPayload);
    await relayElicitation(dir, new ElicitationStore(dir, 'boot'), { ...formPayload, mode: 'url', url }, async (_dir: string, text: string, options: SendOptions = {}) => {
      expect(text).toContain(url);
      expect(options.sensitive).toBe(true);
      sent.push(`${options.target!.id}:${options.target!.chat_id}`);
      return { ok: true };
    });
    const { additionalContext } = await run('PostToolUse', toolPayload);
    expect(additionalContext).not.toContain(url);
    expect(additionalContext).toContain(sent.length ? 'was sent' : 'was not delivered');
    return sent;
  };
  expect(await attempt({})).toEqual([]);
  expect(await attempt({ send: { operator_question: ['it_chat'] } })).toEqual(['telegram:-900']);
  expect(await attempt({ send: { operator_question: ['home'] } })).toEqual(['discord:group']);
  expect(await attempt({ send: { technical: ['lab'] } })).toEqual([]);
});

test('background elicitation sends one sensitive maintainer notice per server per boot', async () => {
  const { dir } = hookFixture();
  const sent: string[] = [];
  const notify = async (_dir: string, notice: OperatorNotice) => {
    expect(notice).toMatchObject({ maintainer: { fallback: 'findings', sensitive: true } });
    expect(notice.client).toBeUndefined();
    sent.push(notice.maintainer!.text);
    return {};
  };
  const relay = (boot: string, server: string) => relayElicitation(dir, new ElicitationStore(dir, boot), {
    ...formPayload, mcp_server_name: server,
  }, undefined, notify);
  expect(await relay('boot', 'first')).toEqual({ hookSpecificOutput: cancel });
  await relay('boot', 'first');
  await relay('boot', 'second');
  await relay('new-boot', 'first');
  expect(sent).toHaveLength(3);
  expect(sent.map(text => text.match(/server (\w+)/)?.[1])).toEqual(['first', 'second', 'first']);
  expect(sent.every(text => text.includes(formPayload.message))).toBe(true);
  // With no technical chat, or one the lab turned off, it goes to no chat.
  for (const config of [{}, { channels: { discord: { default_chat_id: 'home' } } },
    { routes: { home: { to: 'discord:home' }, lab: { to: 'discord:maintainer' } }, send: { technical: [] }, channels: { discord: {} }, chat_commands: { $access: 1 } }]) {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(upgraded(config)));
    await relay('new-boot', 'third');
    expect(sent).toHaveLength(3);
  }
});
