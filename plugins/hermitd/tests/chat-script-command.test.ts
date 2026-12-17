// Script chat commands: saved and pinned with `script-save command`, run by the core mod's
// bridge with the sender's text as one argument (lib/command-run.ts).
//
// Usage: bun run test hermitd -- tests/chat-script-command.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { OUTPUT_CAP, runChatScript } from '../scripts/lib/command-run';
import { pinState, recordBlocked } from '../scripts/lib/script-pins';
import { decideSettingsGate } from '../scripts/settings-gate';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const readJson = (p: string): any => { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } };

function withDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const wd = setupWorkdir();
    try {
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify({
        timezone: 'UTC', channels: { telegram: { enabled: true, allowed_users: ['u1', 'u2'], default_chat_id: '12345' } },
      }));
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
    expect(readJson(hermit(dir, 'config.json')).chat_commands).toEqual({ weather: { script: '.hermit/commands/weather', allow: ['operators', 'chat:telegram:12345'] } });
    expect(pinState(hermit(dir), '.hermit/commands/weather').state).toBe('pinned');
    expect(await save(dir, ['weather'], '#!/bin/sh\necho v2\n')).toMatchObject({ status: 'saved' });
    expect(Object.keys(readJson(hermit(dir, 'config.json')).chat_commands)).toEqual(['weather']);
    expect(await save(dir, ['pause'], 'x')).toEqual({ error: 'invalid_name' });
    expect(await save(dir, ['w2', '--chat', 'nope'], 'x')).toEqual({ error: 'invalid_chat' });
  }));

  test('binding an unbound command retains default operator access', withDir(async dir => {
    const file = hermit(dir, 'config.json');
    await save(dir, ['weather'], 'echo hi');
    expect(readJson(file).chat_commands.weather.allow).toBeUndefined();
    await save(dir, ['weather', '--chat', 'example:room'], 'echo hi');
    expect(readJson(file).chat_commands.weather.allow).toEqual(['operators', 'chat:example:room']);
  }));

  test('rebinding preserves explicit access and adds each chat once', withDir(async dir => {
    const file = hermit(dir, 'config.json');
    const allow = ['members', 'chat:example:first'];
    const weather = { script: '.hermit/commands/weather', allow };
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), chat_commands: { weather } }));
    for (const args of [['--chat', 'example:next'], ['--chat', 'example:next'], []]) {
      expect(await save(dir, ['weather', ...args], 'echo hi')).toMatchObject({ status: 'saved' });
      expect(readJson(file).chat_commands.weather.allow).toEqual([...allow, 'chat:example:next']);
    }
  }));

  test('a name a mod command uses is not taken over', withDir(async dir => {
    const config = readJson(hermit(dir, 'config.json'));
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ ...config, chat_commands: { issues: {} } }));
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

  test('caps the output and reports a failure or no output', withDir(async dir => {
    await save(dir, ['big'], `#!/bin/sh\nhead -c ${OUTPUT_CAP + 50} /dev/zero | tr '\\0' 'x'\n`);
    expect((await ask(dir, 'big', null)).sent[0]).toEndWith(`[cut at ${OUTPUT_CAP} characters]`);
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
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: `<channel source="telegram" chat_id="${chat}" user="${user}">save it</channel>` } }) + '\n');
    return decideSettingsGate({ tool_name: 'Bash', tool_input: { command }, cwd: dir, permission_mode: 'auto', transcript_path: transcript }, { dir: hermit(dir) });
  };
  const cmd = (rest: string) => `.hermit/bin/hermitd-run script-save command ${rest} --script-stdin <<'S'\n#!/bin/sh\necho hi\nS`;

  test('a member saves one for the chat they are in; another chat or an unbound one asks', withDir(dir => {
    expect(decide(dir, cmd('weather --chat telegram:555'), 'u2', '555')).toBeNull();
    expect(decide(dir, cmd('weather --chat telegram:12345'), 'u2', '555')).toMatchObject({ decision: 'ask' });
    expect(decide(dir, cmd('weather'), 'u2', '555')).toMatchObject({ decision: 'ask' });
    expect(decide(dir, cmd('weather'), 'u1')).toBeNull();
  }));
});
