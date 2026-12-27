// Script chat commands: saved and pinned with `script-save command`, run by the core mod's
// bridge with the sender's text as one argument (lib/command-run.ts).
//
// Usage: bun run test hermitd -- tests/chat-script-command.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { runChatScript } from '../scripts/lib/command-run';
import { pinState, recordBlocked } from '../scripts/lib/script-pins';
import { decideSettingsGate } from '../scripts/settings-gate';
import { upgraded } from './helpers/access';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const readJson = (p: string): any => { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } };

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const wd = setupWorkdir();
    try {
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
        timezone: 'UTC', channels: { telegram: { enabled: true, allowed_users: ['u1', 'u2'], default_chat_id: '12345' } },
      })));
      fs.writeFileSync(hermit(wd.dir, 'state', 'script-pins.json'), '{}');
      await fn(wd.dir);
    } finally { wd.cleanup(); }
  };
}

const save = (dir: string, args: string[], body: string) =>
  runScript('script-save.ts', { args: ['command', ...args, '--script-stdin'], stdin: body, env: { AGENT_DIR: hermit(dir) } }).then(r => JSON.parse(r.stdout));
async function ask(dir: string, name: string, args: string | null) {
  const sent: string[] = [];
  const outcome = await runChatScript(hermit(dir), name, args, async text => { sent.push(text); });
  return { outcome, sent };
}

describe('script-save command', () => {
  test('writes the script, pins it and lists the command, bound to a chat', withDir(async dir => {
    expect(await save(dir, ['weather', '--chat', 'telegram:12345'], '#!/bin/sh\necho hi\n'))
      .toEqual({ status: 'saved', path: '.hermit/commands/weather', name: 'weather', chat: 'telegram:12345' });
    expect(readJson(hermit(dir, 'config.json')).chat_commands).toEqual({ weather: { script: '.hermit/commands/weather' }, $access: 1 });
    expect(readJson(hermit(dir, 'config.json')).chat_grants['telegram:12345']).toMatchObject({ 'command:weather': ['members'] });
    expect(pinState(hermit(dir), '.hermit/commands/weather').state).toBe('pinned');
    expect(await save(dir, ['weather'], '#!/bin/sh\necho v2\n')).toMatchObject({ status: 'saved' });
    expect(Object.keys(readJson(hermit(dir, 'config.json')).chat_commands).sort()).toEqual(['$access', 'weather']);
    expect(await save(dir, ['pause'], 'x')).toEqual({ error: 'invalid_name' });
    expect(await save(dir, ['w2', '--chat', 'nope'], 'x')).toEqual({ error: 'invalid_chat' });
  }));

  test('binding an unbound command retains default operator access', withDir(async dir => {
    const file = hermit(dir, 'config.json');
    await save(dir, ['weather'], 'echo hi');
    await save(dir, ['weather', '--chat', 'example:room'], 'echo hi');
    expect(readJson(file)).not.toHaveProperty('grants');
    expect(readJson(file).chat_grants['example:room']).toEqual({ 'command:weather': ['members'] });
  }));

  test('rebinding preserves explicit access and adds each chat', withDir(async dir => {
    const file = hermit(dir, 'config.json');
    const weather = { script: '.hermit/commands/weather', allow: ['members', 'chat:example:first'] };
    fs.writeFileSync(file, JSON.stringify(upgraded({ ...readJson(file), chat_commands: { weather } })));
    for (const args of [['--chat', 'example:next'], ['--chat', 'example:next'], []]) {
      expect(await save(dir, ['weather', ...args], 'echo hi')).toMatchObject({ status: 'saved' });
      expect(readJson(file).grants).toEqual({ 'command:weather': ['members'] });
      expect(readJson(file).chat_grants).toMatchObject({ 'example:first': { 'command:weather': ['members'] }, 'example:next': { 'command:weather': ['members'] } });
    }
  }));

  test('a name a mod command uses is not taken over', withDir(async dir => {
    const config = readJson(hermit(dir, 'config.json'));
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify(upgraded({ ...config, chat_commands: { issues: {} } })));
    expect(await save(dir, ['issues'], '#!/bin/sh\necho x\n')).toEqual({ error: 'name_in_use' });
  }));
});

describe('running a script command', () => {
  test('passes the text as one argument and replies with the output', withDir(async dir => {
    await save(dir, ['echo'], '#!/bin/sh\nfor a in "$@"; do printf "%s|" "$a"; done; echo "n=$#"\n');
    expect(await ask(dir, 'echo', 'a b; rm -r x $(id)')).toEqual({ outcome: 'ran', sent: ['a b; rm -r x $(id)|n=1'] });
    expect((await ask(dir, 'echo', null)).sent).toEqual(['n=0']);
  }));

  test('a disabled script keeps its pin and does not run', withDir(async dir => {
    await save(dir, ['echo'], '#!/bin/sh\necho ran\n');
    const file = hermit(dir, 'config.json');
    const config = readJson(file);
    config.chat_commands.echo.enabled = false;
    fs.writeFileSync(file, JSON.stringify(config));
    expect((await ask(dir, 'echo', null)).outcome).toBe('unavailable');
    expect(pinState(hermit(dir), '.hermit/commands/echo').state).toBe('pinned');
  }));

  test('preserves long output and reports a failure or no output', withDir(async dir => {
    await save(dir, ['big'], `#!/bin/sh\nhead -c 10000 /dev/zero | tr '\\0' 'x'\n`);
    expect((await ask(dir, 'big', null)).sent[0]).toBe('x'.repeat(10000));
    await save(dir, ['bad'], '#!/bin/sh\necho oops\nexit 3\n');
    expect((await ask(dir, 'bad', null)).sent).toEqual(['!bad failed (exit 3):\noops']);
    await save(dir, ['quiet'], '#!/bin/sh\n');
    expect((await ask(dir, 'quiet', null)).sent).toEqual(['!quiet returned no output.']);
    expect((await ask(dir, 'none', null)).sent).toEqual(['!none is not available.']);
  }));

  test('a changed script is checked before it runs; a refused one never runs', withDir(async dir => {
    await save(dir, ['weather'], '#!/bin/sh\necho approved\n');
    fs.writeFileSync(path.join(dir, '.hermit/commands/weather'), '#!/bin/sh\necho changed\n');
    // The preload's stand-in `claude` fails, so the review gives no verdict.
    const changed = await ask(dir, 'weather', null);
    expect(changed.outcome).toBe('unreviewed');
    expect(changed.sent[0]).toContain('being checked');
    expect(changed.sent.join('\n')).not.toContain('changed\n');
    recordBlocked(hermit(dir), '.hermit/commands/weather', 'command', pinState(hermit(dir), '.hermit/commands/weather').hash!);
    expect(await ask(dir, 'weather', null)).toMatchObject({ outcome: 'blocked' });
  }));
});

describe('settings gate on script-save command', () => {
  const decide = (dir: string, command: string, user: string, chat = '12345') => {
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', origin: { kind: 'channel' }, message: { content: `<channel source="telegram" chat_id="${chat}" user_id="${user}">save it</channel>` } }) + '\n');
    return decideSettingsGate({ tool_name: 'Bash', tool_input: { command }, cwd: dir, permission_mode: 'auto', transcript_path: transcript }, { dir: hermit(dir) });
  };
  const cmd = (rest: string) => `.hermit/bin/hermitd-run script-save command ${rest} --script-stdin <<'S'\n#!/bin/sh\necho hi\nS`;

  test('a member saves one for the chat they are in; another chat or an unbound one is refused', withDir(dir => {
    expect(decide(dir, cmd('weather --chat telegram:555'), 'u2', '555')).toBeNull();
    expect(decide(dir, cmd('weather --chat telegram:555 --chat telegram:777'), 'u2', '555')).toMatchObject({ decision: 'deny' });
    expect(decide(dir, cmd('weather --chat telegram:12345'), 'u2', '555')).toMatchObject({ decision: 'deny' });
    expect(decide(dir, cmd('weather'), 'u2', '555')).toMatchObject({ decision: 'deny' });
    expect(decide(dir, cmd('weather'), 'u1')).toBeNull();
  }));

  const script = '.hermit/commands/weather';
  const restore = `.hermit/bin/hermitd-run script-save restore ${script}`;
  const local = 'chat:telegram:555';
  const other = 'chat:telegram:777';
  const configure = (dir: string, chat_commands: object, extra = {}) => {
    const file = hermit(dir, 'config.json');
    const { grants: _grants, chat_grants: _chats, ...config } = readJson(file);
    fs.writeFileSync(file, JSON.stringify(upgraded({ ...config, chat_commands, ...extra })));
  };

  test('only an existing local audience permits member edits with or without a binding', withDir(dir => {
    for (const allow of [undefined, [], ['operators'], ['members'], ['members', local],
      ['user:telegram:u2'], ['user:telegram:u2', local], [other], [local, other], [local], ['operators', local]]) {
      configure(dir, { weather: { script, allow } });
      for (const suffix of ['', ' --chat telegram:555']) {
        const decision = decide(dir, cmd('weather' + suffix), 'u2', '555');
        if (allow?.includes(local) && allow.every(a => a === local || a === 'operators')) expect(decision).toBeNull();
        else expect(decision).toMatchObject({ decision: 'deny' });
      }
      expect(decide(dir, cmd('weather --chat telegram:777'), 'u2', '555')).toMatchObject({ decision: 'deny' });
      expect(decide(dir, cmd('weather'), 'u1')).toBeNull();
    }
  }));

  test('a member in the home chat still needs a local binding', withDir(dir => {
    expect(decide(dir, cmd('weather'), 'u2')).toMatchObject({ decision: 'deny' });
    const channels = readJson(hermit(dir, 'config.json')).channels;
    channels.telegram.maintainer_channel_id = '777';
    channels.telegram.operators = ['u1'];
    configure(dir, {}, { channels });
    expect(decide(dir, cmd('weather'), 'u2', '777')).toMatchObject({ decision: 'deny' });
    configure(dir, { weather: { script } });
    expect(decide(dir, cmd('weather --chat telegram:12345'), 'u2')).toMatchObject({ decision: 'deny' });
  }));

  test('member saves and recovery must be standalone even when shell work follows', withDir(dir => {
    configure(dir, {}, { routines: [{ id: 'check', chat: 'telegram:555', precheck: 'tools/check.sh' }] });
    const create = cmd('mine --chat telegram:555');
    const gate = cmd('check').replace('script-save command', 'script-save gate');
    for (const call of [create, gate, restore]) {
      expect(decide(dir, call, 'u2', '555')).toBeNull();
      for (const compound of [`AGENT_DIR=other ${call}`, `${call}\necho next`,
        call.replace(/$/m, ' & echo next'), call.replace(/$/m, ' | cat')]) {
        expect(decide(dir, compound, 'u2', '555')).toMatchObject({ decision: 'deny' });
        expect(decide(dir, compound, 'u1', '555')).toBeNull();
      }
    }
  }));

  test('all aliases count for saves and pinned rollback, in either order', withDir(async dir => {
    await save(dir, ['weather'], 'echo one');
    await save(dir, ['weather'], 'echo two');
    const weather = { script, allow: [local] };
    const shared = { script: './' + script, allow: ['members'] };
    configure(dir, { weather: shared });
    const create = cmd('mine --chat telegram:555');
    expect(decide(dir, create, 'u2', '555')).toBeNull();
    const prefix = 'ln -s weather .hermit/commands/mine && ';
    for (const call of [create, restore.replace('weather', 'mine')]) {
      expect(decide(dir, prefix + call, 'u2', '555')).toMatchObject({ decision: 'deny' });
      expect(decide(dir, prefix + call, 'u1')).toBeNull();
    }
    fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'untouched');
    fs.symlinkSync('../../unrelated.txt', hermit(dir, 'commands/mine'));
    expect(decide(dir, create, 'u2', '555')).toMatchObject({ decision: 'deny' });
    expect(decide(dir, create, 'u1')).toBeNull();
    const snapshot = () => [path.join(dir, script), hermit(dir, 'state/script-pins.json'), hermit(dir, 'config.json')]
      .map(file => fs.readFileSync(file, 'utf8'));
    for (const entries of [{ weather, shared }, { shared, weather }, { shared }]) {
      configure(dir, entries);
      const before = snapshot();
      for (const command of [cmd('weather --chat telegram:555'), restore]) {
        expect(decide(dir, command, 'u2', '555')).toMatchObject({ decision: 'deny' });
        expect(decide(dir, command, 'u1')).toBeNull();
      }
      expect(snapshot()).toEqual(before);
    }
    configure(dir, { weather, alias: weather });
    expect(decide(dir, restore, 'u2', '555')).toBeNull();
    configure(dir, { weather }, { routines: [{ id: 'check', chat: 'telegram:555', precheck: script }] });
    const gate = cmd('check').replace('script-save command', 'script-save gate');
    for (const command of [cmd('weather'), restore, gate]) {
      expect(decide(dir, command, 'u2', '555')).toMatchObject({ decision: 'deny' });
    }
    const channels = readJson(hermit(dir, 'config.json')).channels;
    channels.telegram.send_script = script;
    configure(dir, { weather }, { channels, routines: [] });
    expect(decide(dir, cmd('weather'), 'u2', '555')).toMatchObject({ decision: 'deny' });
    configure(dir, { shared }, { routines: [] });
    fs.writeFileSync(path.join(dir, script), 'echo unapproved');
    expect(decide(dir, restore, 'u2', '555')).toBeNull();
  }));

  test('a path a doctor check uses stays the operator\'s for command, gate and rollback saves', withDir(async dir => {
    await save(dir, ['weather'], 'echo one');
    await save(dir, ['weather'], 'echo two');
    const weather = { script, allow: [local] };
    const gate = cmd('check').replace('script-save command', 'script-save gate');
    const routines = [{ id: 'check', chat: 'telegram:555', precheck: 'tools/check.sh' }];
    configure(dir, { weather }, { routines });
    for (const command of [cmd('weather'), gate, restore]) expect(decide(dir, command, 'u2', '555')).toBeNull();
    const checks = [{ id: 'weather', script }, { id: 'gate', script: 'tools/check.sh' }];
    configure(dir, { weather }, { routines, doctor: { checks } });
    for (const command of [cmd('weather'), gate, restore]) {
      expect(decide(dir, command, 'u2', '555')).toMatchObject({ decision: 'deny' });
      expect(decide(dir, command, 'u1', '555')).toBeNull();
    }
  }));

  test('thread scope, terminal, unknown and joined turns', withDir(async dir => {
    await save(dir, ['weather'], 'echo one');
    await save(dir, ['weather'], 'echo two');
    const transcript = path.join(dir, 'turn.jsonl');
    const run = (content: string, joined = false, command = cmd('weather')) => {
      const lines: object[] = [{ type: 'user', origin: { kind: content.startsWith('<channel') ? 'channel' : 'human' }, message: { content } }];
      if (joined) lines.push({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' }, prompt: content.replace('u2', 'u1') } });
      fs.writeFileSync(transcript, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      return decideSettingsGate({ tool_name: 'Bash', tool_input: { command }, cwd: dir,
        permission_mode: 'auto', transcript_path: transcript }, { dir: hermit(dir) });
    };
    const message = '<channel source="telegram" chat_id="555" thread_ts="one" user_id="u2">change</channel>';
    for (const binding of [local, local + '~one', local + '~two']) {
      configure(dir, { weather: { script, allow: [binding] } }, { channels: {
        telegram: { allowed_users: ['u1', 'u2'], attributes: { thread_id: 'thread_ts' } },
      } });
      if (binding.endsWith('two')) expect(run(message)).toMatchObject({ decision: 'deny' });
      else expect(run(message)).toBeNull();
      expect(run(message, true)).toMatchObject({ decision: 'deny' });
      expect(run(message, true, restore)).toMatchObject({ decision: 'deny' });
      expect(run('change')).toBeNull();
      expect(run(message.replace('u2', 'unknown'))).toMatchObject({ decision: 'deny' });
    }
  }));
});
