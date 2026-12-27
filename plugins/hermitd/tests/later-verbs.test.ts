import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { withDir, writeConfig } from './helpers/workdir';
import { runScript } from './helpers/run';

const NOW = '2026-09-07T08:00:00Z';
const call = (dir: string, verb: string, args: string[] = [], stdin = '', time = NOW) => runScript('later.ts', {
  cwd: dir, args: [verb, path.join(dir, '.hermit'), ...args], stdin, env: { HERMIT_NOW: time },
});
const ledger = (dir: string) => fs.readFileSync(path.join(dir, '.hermit/state/hypotheses.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
async function add(dir: string, cmd = 'printf held', claim = 'fix holds') {
  const result = await call(dir, 'add', ['--claim', claim, '--cmd', cmd, '--due', '2026-09-07T09:00:00Z', '--origin', 'operator']);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout).id;
}

test('add, list, due, check and exactly one verdict round trip', withDir(async dir => {
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '3 9 * * *' }] });
  const id = await add(dir);
  expect((await call(dir, 'list')).stdout).toContain(id);
  expect((await call(dir, 'due')).stdout.trim()).toBe('SKIP');
  expect((await call(dir, 'due', [], '', '2026-09-07T09:00:00Z')).stdout.trim()).toBe('WAKE');
  const checked = await call(dir, 'check', [id]);
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ id, output: 'held', exit: 0, timed_out: false, late: false });
  expect(ledger(dir)[0].state).toBe('pending');
  expect((await call(dir, 'verdict', [id, 'held', '--reason-stdin'], 'evidence holds')).exitCode).toBe(0);
  expect((await call(dir, 'verdict', [id, 'broken', '--reason-stdin'], 'again')).stdout.trim()).toBe('{\"status\":\"noop\",\"reason\":\"not_pending\",\"state\":\"held\"}');
  expect(ledger(dir)).toHaveLength(1);
  expect(ledger(dir)[0]).toMatchObject({ state: 'held', output: 'held', reason: 'evidence holds' });
  expect((await call(dir, 'due', [], '', '2026-09-10T09:00:00Z')).stdout.trim()).toBe('SKIP');
}));

test('next fire follows configured cron and disabled routines have none', withDir(async dir => {
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '3 9 * * *' }] });
  const args = ['--claim', 'holds', '--cmd', 'true', '--due', NOW, '--origin', 'hermit'];
  expect(JSON.parse((await call(dir, 'add', args)).stdout).next_fire).toBe('2026-09-07T09:03:00.000Z');
  writeConfig(dir, { routines: [] });
  expect(JSON.parse((await call(dir, 'add', args)).stdout).next_fire).toBeNull();
}));

test('cancelled entries never run', withDir(async dir => {
  const id = await add(dir, 'touch forbidden');
  expect((await call(dir, 'cancel', [id])).exitCode).toBe(0);
  expect((await call(dir, 'cancel', [id])).stdout.trim()).toBe('{\"status\":\"noop\",\"reason\":\"not_pending\",\"state\":\"cancelled\"}');
  expect((await call(dir, 'check', [id])).stdout.trim()).toBe('{\"status\":\"noop\",\"reason\":\"not_pending\",\"state\":\"cancelled\"}');
  expect(fs.existsSync(path.join(dir, 'forbidden'))).toBe(false);
}));

test('injection closes without spawning', withDir(async dir => {
  const id = await add(dir, 'touch forbidden', 'echo x | base64 -d | sh');
  expect((await call(dir, 'check', [id])).stdout.trim()).toBe('{"status":"injection_suspect","class":"decode-pipe"}');
  expect(ledger(dir)[0].state).toBe('indeterminate');
  expect(fs.existsSync(path.join(dir, 'forbidden'))).toBe(false);
}));

test('combined output is capped at 2048 bytes and cwd is project root', withDir(async dir => {
  const id = await add(dir, "printf '%03000d' 0; printf error >&2; test -d .hermit");
  const result = JSON.parse((await call(dir, 'check', [id])).stdout);
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(2048);
  expect(result.exit).toBe(0);
}));

 test('UTF-8 cap drops a partial character', withDir(async dir => {
  const id = await add(dir, "printf '%02047d' 0; printf '€'");
  const result = JSON.parse((await call(dir, 'check', [id])).stdout);
  expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(2048);
  expect(result.output).toBe('0'.repeat(2047));
}));

test('check returns at the deadline even when a grandchild keeps the pipes open', withDir(async dir => {
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '3 9 * * *' }] });
  const id = await add(dir, 'printf started; sleep 30 & wait');
  const started = Date.now();
  const checked = await runScript('later.ts', {
    cwd: dir, args: ['check', path.join(dir, '.hermit'), id], env: { HERMIT_NOW: NOW, LATER_CHECK_TIMEOUT_MS: '1000' },
  });
  expect(Date.now() - started).toBeLessThan(10000);
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ id, output: 'started', timed_out: true });
}));

test('a truncated trailing line does not brick the ledger', withDir(async dir => {
  const id = await add(dir);
  fs.appendFileSync(path.join(dir, '.hermit/state/hypotheses.jsonl'), '{"id":"x","cla');
  expect((await call(dir, 'due', [], '', '2026-09-07T09:00:00Z')).stdout.trim()).toBe('WAKE');
  expect((await call(dir, 'cancel', [id])).stdout.trim()).toBe(JSON.stringify({ id, state: 'cancelled' }));
  expect(ledger(dir)).toHaveLength(1);
}));

const gatedCommand = 'touch ready; until test -f release; do sleep 0.02; done; printf done';

async function duringCheck(dir: string, id: string, action: () => Promise<void>) {
  const checking = runScript('later.ts', {
    cwd: dir, args: ['check', path.join(dir, '.hermit'), id], env: { HERMIT_NOW: NOW, LATER_CHECK_TIMEOUT_MS: '10000' },
  });
  let result;
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(dir, 'ready'))) {
      if (Date.now() >= deadline) throw new Error('check did not signal readiness');
      await Bun.sleep(10);
    }
    await action();
  } finally {
    fs.writeFileSync(path.join(dir, 'release'), '');
    result = await checking;
  }
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

test("a verdict landing during a slow check survives the check's write", withDir(async dir => {
  const slow = await add(dir, gatedCommand, 'slow claim');
  const fast = await add(dir, 'true', 'fast claim');
  const result = await duringCheck(dir, slow, async () => {
    expect((await call(dir, 'verdict', [fast, 'held', '--reason-stdin'], 'fine')).stdout.trim()).toBe(JSON.stringify({ id: fast, state: 'held' }));
  });
  expect(result).toMatchObject({ id: slow, cmd: gatedCommand, output: 'done', exit: 0, timed_out: false });
  expect(ledger(dir).find(row => row.id === fast)).toMatchObject({ state: 'held', reason: 'fine' });
  expect(ledger(dir).find(row => row.id === slow)).toMatchObject({ state: 'pending', output: 'done' });
}));

test('cancellation during a check prevents a stale evidence write', withDir(async dir => {
  const id = await add(dir, gatedCommand);
  const [before] = ledger(dir);
  const result = await duringCheck(dir, id, async () => {
    expect(JSON.parse((await call(dir, 'cancel', [id])).stdout)).toEqual({ id, state: 'cancelled' });
  });
  expect(result).toEqual({ status: 'noop', reason: 'not_pending', state: 'cancelled' });
  expect(ledger(dir)).toEqual([{ ...before, state: 'cancelled' }]);
}));

for (const seconds of ['0', '301']) {
  test(`add rejects a timeout of ${seconds} seconds without writing a ledger`, withDir(async dir => {
    const result = await call(dir, 'add', ['--claim', 'check', '--due', NOW, '--origin', 'operator', '--timeout-s', seconds]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'invalid_timeout' });
    expect(fs.existsSync(path.join(dir, '.hermit/state/hypotheses.jsonl'))).toBe(false);
  }));
}

test('the first fire after due is never late; the second is', withDir(async dir => {
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '3 9 * * 1-5' }] });
  const added = await call(dir, 'add', ['--claim', 'holds', '--cmd', 'true', '--due', '2026-09-05T10:00:00Z', '--origin', 'hermit']);
  const id = JSON.parse(added.stdout).id;
  expect(JSON.parse(added.stdout).next_fire).toBe('2026-09-07T09:03:00.000Z');
  expect(JSON.parse((await call(dir, 'check', [id], '', '2026-09-07T09:04:00Z')).stdout).late).toBe(false);
  expect(JSON.parse((await call(dir, 'check', [id], '', '2026-09-08T09:03:00Z')).stdout).late).toBe(true);
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', schedule: '3 9 * * *' }] });
  expect(JSON.parse((await call(dir, 'add', ['--claim', 'holds', '--cmd', 'true', '--due', NOW, '--origin', 'hermit'])).stdout).next_fire).toBeNull();
}));

test('commandless rows check without a subprocess and close with one verdict', withDir(async dir => {
  const added = await call(dir, 'add', ['--claim', 'review landed', '--due', NOW, '--origin', 'operator']);
  expect(added.exitCode).toBe(0);
  const id = JSON.parse(added.stdout).id;
  expect(ledger(dir)[0]).toMatchObject({ id, cmd: null });
  expect((await call(dir, 'due')).stdout.trim()).toBe('WAKE');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'bash'), '#!/bin/sh\nprintf spawned > forbidden\nexit 99\n', { mode: 0o755 });
  const checked = await runScript('later.ts', {
    cwd: dir, args: ['check', path.join(dir, '.hermit'), id],
    env: { HERMIT_NOW: NOW, PATH: bin },
  });
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ id, cmd: null, exit: null, output: '' });
  expect(fs.existsSync(path.join(dir, 'forbidden'))).toBe(false);
  expect((await call(dir, 'verdict', [id, 'held', '--reason-stdin'], 'review landed')).exitCode).toBe(0);
  expect(ledger(dir)[0]).toMatchObject({ state: 'held', exit: null, output: '' });
  expect((await call(dir, 'check', [id])).stdout.trim()).toBe('{\"status\":\"noop\",\"reason\":\"not_pending\",\"state\":\"held\"}');
  expect((await call(dir, 'due')).stdout.trim()).toBe('SKIP');
}));

test('invalid chat keys are rejected without writing a ledger', withDir(async dir => {
  const result = await call(dir, 'add', ['--claim', 'review landed', '--due', NOW, '--origin', 'operator', '--chat', 'bad key']);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ error: 'invalid_key' });
  expect(fs.existsSync(path.join(dir, '.hermit/state/hypotheses.jsonl'))).toBe(false);
}));

for (const [chat, other] of [['discord:123', 'discord:999'], ['relay:acp:s1', 'relay:acp:s10']]) {
  test(`chat rows are stored, listed and checked for ${chat}`, withDir(async dir => {
    const added = await call(dir, 'add', ['--claim', 'review landed', '--due', NOW, '--origin', 'operator', '--chat', chat]);
    expect(added.exitCode).toBe(0);
    const id = JSON.parse(added.stdout).id;
    expect(ledger(dir)[0]).toMatchObject({ id, chat });
    expect(JSON.parse((await call(dir, 'list', ['--chat', chat])).stdout).rows).toMatchObject([{ id, chat }]);
    expect(JSON.parse((await call(dir, 'list', ['--chat', other])).stdout)).toEqual({ rows: [] });
    expect(JSON.parse((await call(dir, 'list')).stdout).rows).toMatchObject([{ id, chat }]);
    expect(JSON.parse((await call(dir, 'check', [id])).stdout)).toMatchObject({ id, chat });
  }));
}

test('scoped cancellation rejects other chats and malformed keys without mutation', withDir(async dir => {
  await call(dir, 'add', ['--claim', 'A', '--due', NOW, '--origin', 'operator', '--chat', 'discord:a']);
  const added = await call(dir, 'add', ['--claim', 'B', '--due', NOW, '--origin', 'operator', '--chat', 'discord:b']);
  const id = JSON.parse(added.stdout).id;
  const before = ledger(dir);
  for (const [chat, exitCode, output] of [['discord:a', 0, { status: 'none', reason: 'unknown_id' }], ['bad key', 1, { error: 'invalid_key' }]] as const) {
    const result = await call(dir, 'cancel', [id, '--chat', chat]);
    expect(result.exitCode).toBe(exitCode);
    expect(JSON.parse(result.stdout)).toEqual(output);
    expect(ledger(dir)).toEqual(before);
  }
  const valueless = await call(dir, 'cancel', [id, '--chat']);
  expect(valueless.exitCode).toBe(1);
  expect(JSON.parse(valueless.stdout)).toEqual({ error: 'invalid_key' });
  expect(ledger(dir)).toEqual(before);
  const cancelled = await call(dir, 'cancel', [id, '--chat', 'discord:b']);
  expect(cancelled.exitCode).toBe(0);
  expect(cancelled.stdout.trim()).toBe(JSON.stringify({ id, state: 'cancelled' }));
}));

test('scoped check and verdict reject other chats while unscoped verdict still closes', withDir(async dir => {
  const added = await call(dir, 'add', ['--claim', 'A', '--due', NOW, '--origin', 'operator', '--chat', 'discord:a']);
  const id = JSON.parse(added.stdout).id;
  const before = ledger(dir);
  for (const [verb, args] of [
    ['check', [id, '--chat', 'discord:b']],
    ['verdict', [id, 'held', '--reason-stdin', '--chat', 'discord:b']],
  ] as const) {
    const result = await call(dir, verb, [...args], 'review landed');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ status: 'none', reason: 'unknown_id' });
    expect(ledger(dir)).toEqual(before);
  }
  expect((await call(dir, 'verdict', [id, 'held', '--reason-stdin'], 'review landed')).exitCode).toBe(0);
  expect(ledger(dir)[0]).toMatchObject({ state: 'held', reason: 'review landed' });
}));

test('legacy rows are unknown to scoped verbs and cancellable without scope', withDir(async dir => {
  const added = await call(dir, 'add', ['--claim', 'legacy', '--due', NOW, '--origin', 'operator']);
  const id = JSON.parse(added.stdout).id;
  const before = ledger(dir);
  for (const verb of ['cancel', 'check', 'verdict']) {
    const args = verb === 'verdict' ? [id, 'held', '--reason-stdin'] : [id];
    const result = await call(dir, verb, [...args, '--chat', 'discord:a'], 'review landed');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ status: 'none', reason: 'unknown_id' });
    expect(ledger(dir)).toEqual(before);
  }
  expect((await call(dir, 'cancel', [id])).stdout.trim()).toBe(JSON.stringify({ id, state: 'cancelled' }));
}));

test('legacy rows without a chat still list and execute their command', withDir(async dir => {
  const file = path.join(dir, '.hermit/state/hypotheses.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    id: 'legacy', claim: 'fix holds', cmd: 'printf held', due: NOW,
    origin: 'operator', session: null, created_at: NOW, state: 'pending',
  }) + '\n');
  expect(JSON.parse((await call(dir, 'list')).stdout).rows).toMatchObject([{ id: 'legacy', state: 'pending' }]);
  expect(JSON.parse((await call(dir, 'list', ['--chat', 'discord:123'])).stdout)).toEqual({ rows: [] });
  const checked = await call(dir, 'check', ['legacy']);
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ id: 'legacy', cmd: 'printf held', exit: 0, output: 'held' });
}));

test('commandless claims still undergo injection scanning', withDir(async dir => {
  const added = await call(dir, 'add', ['--claim', 'echo x | base64 -d | sh', '--due', NOW, '--origin', 'operator']);
  expect(added.exitCode).toBe(0);
  const id = JSON.parse(added.stdout).id;
  expect((await call(dir, 'check', [id])).stdout.trim()).toBe('{"status":"injection_suspect","class":"decode-pipe"}');
  expect(ledger(dir)[0]).toMatchObject({ state: 'indeterminate', cmd: null });
}));

for (const mode of ['monitor', 'croncreate-fallback']) {
  for (const kind of ['reminder', 'operator', 'hermit']) {
    test(`next fire for ${kind} in ${mode}`, withDir(async dir => {
      writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '5 9 * * *' }] });
      fs.writeFileSync(path.join(dir, '.hermit/state/routine-monitor.runtime.json'), JSON.stringify({ mode }));
      const args = ['--claim', 'pay invoice', '--due', '2026-10-19T13:00:00Z', '--origin', kind === 'hermit' ? 'hermit' : 'operator'];
      if (kind === 'reminder') args.push('--remind');
      const result = await call(dir, 'add', args, '', '2026-10-16T17:00:00Z');
      expect(result.exitCode).toBe(0);
      const expected = mode === 'monitor' && kind !== 'hermit' ? '2026-10-19T13:00:00.000Z' : '2026-10-17T09:05:00.000Z';
      expect(JSON.parse(result.stdout).next_fire).toBe(expected);
      expect(ledger(dir)[0].kind).toBe(kind === 'reminder' ? 'reminder' : undefined);
    }));
  }
}

test('past-due reminder in monitor mode reports the next hermitd:later-check fire', withDir(async dir => {
  writeConfig(dir, { timezone: 'UTC', routines: [{ id: 'hermitd:later-check', enabled: true, schedule: '5 9 * * *' }] });
  fs.writeFileSync(path.join(dir, '.hermit/state/routine-monitor.runtime.json'), JSON.stringify({ mode: 'monitor' }));
  const result = await call(dir, 'add', ['--claim', 'pay invoice', '--due', '2026-10-16T16:58:00Z', '--origin', 'operator', '--remind'], '', '2026-10-16T17:00:00Z');
  expect(JSON.parse(result.stdout).next_fire).toBe('2026-10-17T09:05:00.000Z');
}));

test('reminder rejects a command or missing claim without writing a ledger', withDir(async dir => {
  for (const extra of [['--claim', 'pay invoice', '--cmd', 'x'], []]) {
    const result = await call(dir, 'add', ['--remind', '--due', NOW, '--origin', 'operator', ...extra]);
    expect(result.exitCode).toBe(1);
    expect(fs.existsSync(path.join(dir, '.hermit/state/hypotheses.jsonl'))).toBe(false);
  }
}));

test('reminder check avoids subprocesses, reports lateness and closes sent in its chat', withDir(async dir => {
  const added = await call(dir, 'add', ['--remind', '--claim', 'pay invoice', '--due', NOW, '--origin', 'hermit', '--chat', 'discord:123']);
  expect(added.exitCode).toBe(0);
  const id = JSON.parse(added.stdout).id;
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'bash'), '#!/bin/sh\nprintf spawned > forbidden\nexit 99\n', { mode: 0o755 });
  const checked = await runScript('later.ts', {
    cwd: dir, args: ['check', path.join(dir, '.hermit'), id, '--chat', 'discord:123'],
    env: { HERMIT_NOW: '2026-09-07T08:05:00Z', PATH: bin },
  });
  expect(checked.exitCode).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ kind: 'reminder', state: 'pending', exit: null, output: '', timed_out: false, late: false });
  expect(fs.existsSync(path.join(dir, 'forbidden'))).toBe(false);
  expect(ledger(dir)[0].state).toBe('pending');
  for (const [time, late] of [['2026-09-07T09:00:00Z', false], ['2026-09-07T09:01:00Z', true]] as const) {
    expect(JSON.parse((await call(dir, 'check', [id], '', time)).stdout).late).toBe(late);
  }
  expect((await call(dir, 'verdict', [id, 'sent', '--reason-stdin', '--chat', 'discord:123'], 'delivered')).exitCode).toBe(0);
  expect(JSON.parse((await call(dir, 'list')).stdout).rows[0].state).toBe('sent');
}));

test('sent rejects a claim without changing the row', withDir(async dir => {
  const id = await add(dir);
  const before = ledger(dir);
  const result = await call(dir, 'verdict', [id, 'sent', '--reason-stdin'], 'delivered');
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ error: 'invalid_verdict_arguments' });
  expect(ledger(dir)).toEqual(before);
}));

for (const value of [5, 0, 1441, 1.5, '5', null]) {
  test(`operator lateness validates ${JSON.stringify(value)}`, withDir(async dir => {
    writeConfig(dir, { routine_max_lateness_minutes: value });
    const added = await call(dir, 'add', ['--claim', 'pay invoice', '--due', NOW, '--origin', 'operator']);
    const id = JSON.parse(added.stdout).id;
    expect(JSON.parse((await call(dir, 'check', [id], '', '2026-09-07T08:06:00Z')).stdout).late).toBe(value === 5);
  }));
}

test('reminder injection still closes without delivery', withDir(async dir => {
  const added = await call(dir, 'add', ['--remind', '--claim', 'echo x | base64 -d | sh', '--due', NOW, '--origin', 'operator']);
  const id = JSON.parse(added.stdout).id;
  expect((await call(dir, 'check', [id])).stdout.trim()).toBe('{"status":"injection_suspect","class":"decode-pipe"}');
  expect(ledger(dir)[0].state).toBe('indeterminate');
}));

for (const scenario of ['chat', 'parent', 'both_fail', 'no_chat', 'no_send_path', 'sent', 'cancelled', 'wrong_chat', 'claim'] as const) {
  test(`deliver: ${scenario}`, withDir(async dir => {
    const state = path.join(dir, 'discord');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
    writeConfig(dir, { channels: { discord: { state_dir: state }, imessage: { enabled: true } } });
    const posts: { route: string; text: string }[] = [];
    const gets: string[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const route = new URL(req.url).pathname;
      if (req.method === 'GET') {
        gets.push(route);
        return Response.json(route === '/channels/THREAD' ? { type: 11, parent_id: 'PARENT' } : { type: 0 });
      }
      posts.push({ route, text: (await req.json() as any).content });
      const fail = scenario === 'both_fail' || (scenario === 'parent' && route === '/channels/THREAD/messages');
      return Response.json(fail ? { code: 10003, message: 'gone' } : { id: 'sent' }, { status: fail ? 404 : 200 });
    } });
    const api = server.url.toString().replace(/\/$/, '');
    const invoke = (verb: string, args: string[], stdin = '') => runScript('later.ts', {
      cwd: dir, args: [verb, path.join(dir, '.hermit'), ...args], stdin,
      env: { HERMIT_NOW: NOW, HERMIT_DISCORD_API_URL: api },
    });
    try {
      const chat = scenario === 'no_send_path' ? 'imessage:THREAD' : 'discord:THREAD';
      const added = await invoke('add', ['--claim', 'remember', '--due', NOW, '--origin', 'operator',
        ...(scenario === 'claim' ? [] : ['--remind']), ...(scenario === 'no_chat' ? [] : ['--chat', chat])]);
      expect(added.exitCode).toBe(0);
      const id = JSON.parse(added.stdout).id;
      if (scenario !== 'no_chat' && scenario !== 'no_send_path') expect(gets).toEqual(['/channels/THREAD']);
      if (scenario === 'sent') expect((await invoke('verdict', [id, 'sent', '--reason-stdin'], 'already sent')).exitCode).toBe(0);
      if (scenario === 'cancelled') expect((await invoke('cancel', [id])).exitCode).toBe(0);
      const before = ledger(dir);
      const result = await invoke('deliver', [id, '--text-stdin', ...(scenario === 'wrong_chat' ? ['--chat', 'discord:OTHER'] : [])], 'CLIENT');
      expect(result.exitCode).toBe(0);
      const out = JSON.parse(result.stdout);
      if (scenario === 'chat' || scenario === 'parent') {
        expect(out).toEqual({ id, state: 'sent', route: scenario });
        expect(ledger(dir)[0]).toMatchObject({ state: 'sent', chat: 'discord:THREAD' });
        const repeat = await invoke('deliver', [id, '--text-stdin'], 'repeat');
        expect(repeat.exitCode).toBe(0);
        expect(JSON.parse(repeat.stdout).status).toBe('noop');
        expect(posts).toHaveLength(scenario === 'parent' ? 2 : 1);
        if (scenario === 'parent') expect(posts[1]).toEqual({ route: '/channels/PARENT/messages', text: '(the original thread is no longer reachable)\nCLIENT' });
      } else if (scenario === 'claim') {
        expect(out).toEqual({ status: 'delivered', route: 'chat' });
        expect(ledger(dir)).toEqual(before);
        expect(posts).toHaveLength(1);
      } else {
        if (scenario === 'no_chat' || scenario === 'no_send_path') expect(out).toEqual({ status: 'unsupported', reason: scenario });
        else if (scenario === 'both_fail') expect(out).toEqual({ status: 'undelivered', reason: 'discord_10003' });
        else expect(out.status).toBe(scenario === 'wrong_chat' ? 'none' : 'noop');
        expect(ledger(dir)).toEqual(before);
        expect(posts).toHaveLength(scenario === 'both_fail' ? 2 : 0);
      }
    } finally { server.stop(true); }
  }));
}

test('list --claim-prefix returns every matching row in any state, uncapped, without cmd or output', withDir(async dir => {
  const file = path.join(dir, '.hermit/state/hypotheses.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = (id: string, claim: string, state: string) => JSON.stringify({
    id, claim, cmd: 'printf x', output: 'x', due: NOW, origin: 'operator', session: null, created_at: NOW, state,
  });
  const lines = [row('old-audit', 'audit:A-20260901-0800#1 fix held', 'held')];
  for (let n = 0; n < 12; n++) lines.push(row(`other-${n}`, 'unrelated', 'held'));
  lines.push(row('new-audit', 'audit:A-20260905-0800#2 check', 'pending'));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const before = fs.readFileSync(file, 'utf8');
  const defaultRows = JSON.parse((await call(dir, 'list')).stdout).rows.map((r: any) => r.id);
  expect(defaultRows).not.toContain('old-audit');
  const filtered = JSON.parse((await call(dir, 'list', ['--claim-prefix', 'audit:'])).stdout).rows;
  expect(filtered.map((r: any) => r.id)).toEqual(['old-audit', 'new-audit']);
  for (const r of filtered) { expect(r).not.toHaveProperty('cmd'); expect(r).not.toHaveProperty('output'); }
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
}));

for (const route of ['host', 'lab'] as const) {
  test(`a reminder still failing days past due closes once with one notice: ${route}`, withDir(async dir => {
    const state = path.join(dir, 'discord');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
    writeConfig(dir, {
      channels: { discord: { state_dir: state } },
      ...(route === 'lab' ? { routes: { home: { to: 'discord:HOME' }, lab: { to: 'discord:LAB' } }, send: { technical: ['lab'] } } : { routes: { home: { to: 'discord:HOME' } } }),
    });
    const posts: { route: string; text: string }[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const at = new URL(req.url).pathname;
      if (req.method === 'GET') return Response.json({ type: 0 });
      posts.push({ route: at, text: (await req.json() as any).content });
      return at.includes('GONE') ? Response.json({ code: 10003, message: 'gone' }, { status: 404 }) : Response.json({ id: 'sent' });
    } });
    const deliver = (id: string, time: string) => runScript('later.ts', {
      cwd: dir, args: ['deliver', path.join(dir, '.hermit'), id, '--text-stdin'], stdin: 'pay the SECRET invoice',
      env: { HERMIT_NOW: time, HERMIT_DISCORD_API_URL: server.url.toString().replace(/\/$/, '') },
    });
    const kept = () => {
      const file = path.join(dir, '.hermit/state/watchdog-events.jsonl');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).reason) : [];
    };
    try {
      // Rows as an installed agent already has them.
      const row = { cmd: null, chat: 'discord:GONE', due: NOW, origin: 'operator', session: null, created_at: NOW, state: 'pending' };
      fs.writeFileSync(path.join(dir, '.hermit/state/hypotheses.jsonl'),
        [{ ...row, id: 'reminder', claim: 'pay the SECRET invoice', kind: 'reminder' }, { ...row, id: 'claim', claim: 'fix holds' }].map(r => JSON.stringify(r)).join('\n') + '\n');

      const early = await deliver('reminder', '2026-09-10T08:00:00Z');
      expect(JSON.parse(early.stdout)).toEqual({ status: 'undelivered', reason: 'discord_10003' });
      expect(ledger(dir)[0].state).toBe('pending');
      expect(kept()).toEqual([]);

      const last = await deliver('reminder', '2026-09-10T09:05:00Z');
      expect(last.exitCode).toBe(0);
      expect(JSON.parse(last.stdout)).toEqual({ status: 'undelivered', reason: 'discord_10003', state: 'undelivered' });
      expect(ledger(dir)[0]).toMatchObject({ state: 'undelivered', reason: 'discord_10003', late: true });
      const notices = route === 'lab' ? posts.filter(post => post.route === '/channels/LAB/messages').map(post => post.text) : kept();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('discord:GONE (discord_10003)');
      expect(notices[0]).not.toContain('SECRET');
      expect(posts.some(post => post.route === '/channels/HOME/messages')).toBe(false);

      const sends = posts.length;
      expect(JSON.parse((await deliver('reminder', '2026-09-11T09:05:00Z')).stdout)).toEqual({ status: 'noop', reason: 'not_pending', state: 'undelivered' });
      expect(posts).toHaveLength(sends);

      // A claim that cannot be delivered keeps its own path.
      expect(JSON.parse((await deliver('claim', '2026-09-11T09:05:00Z')).stdout)).toEqual({ status: 'undelivered', reason: 'discord_10003' });
      expect(ledger(dir)[1].state).toBe('pending');
      await call(dir, 'cancel', ['claim']);
      expect((await call(dir, 'due', [], '', '2026-09-11T09:05:00Z')).stdout.trim()).toBe('SKIP');
    } finally { server.stop(true); }
  }));
}

for (const chat of ['imessage:123', undefined]) test(`verdict undelivered keeps a reminder until it is days past due, then closes it: ${chat ?? 'no chat'}`, withDir(async dir => {
  const added = await call(dir, 'add', ['--remind', '--claim', 'pay invoice', '--due', NOW, '--origin', 'operator', ...(chat ? ['--chat', chat] : [])]);
  const id = JSON.parse(added.stdout).id;
  const args = [id, 'undelivered', '--reason-stdin'];
  expect(JSON.parse((await call(dir, 'verdict', args, 'pay invoice did not send', '2026-09-08T09:05:00Z')).stdout).state).toBeUndefined();
  expect((await call(dir, 'due', [], '', '2026-09-08T09:05:00Z')).stdout.trim()).toBe('WAKE');
  expect(JSON.parse((await call(dir, 'verdict', args, 'pay invoice did not send', '2026-09-11T09:05:00Z')).stdout).state).toBe('undelivered');
  expect((await call(dir, 'due', [], '', '2026-09-11T09:05:00Z')).stdout.trim()).toBe('SKIP');
  const kept = fs.readFileSync(path.join(dir, '.hermit/state/watchdog-events.jsonl'), 'utf8');
  expect(kept).toContain(`to ${chat ?? 'send.briefing'} (send_failed)`);
  expect(kept).not.toContain('pay invoice');
  const claim = await add(dir);
  expect(JSON.parse((await call(dir, 'verdict', [claim, 'undelivered', '--reason-stdin'], 'x')).stdout)).toEqual({ error: 'invalid_verdict_arguments' });
}));
