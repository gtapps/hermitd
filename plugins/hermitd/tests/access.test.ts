// The read-only `access` verb: what is in force in one conversation, and where each kind of message goes.
//
// Usage: bun run test hermitd -- access.test.ts   (from the repo root)

import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';

async function access(config: any, ...args: string[]) {
  const { dir, cleanup } = setupWorkdir();
  try {
    const hermit = path.join(dir, '.hermit');
    fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
    const before = fs.readdirSync(hermit, { recursive: true });
    const r = await runScript('access.ts', { args: [hermit, ...args], cwd: dir });
    expect(fs.readFileSync(path.join(hermit, 'config.json'), 'utf8')).toBe(JSON.stringify(config));
    expect(fs.readdirSync(hermit, { recursive: true })).toEqual(before);
    return JSON.parse(r.stdout);
  } finally { cleanup(); }
}

const config = {
  channels: { slack: { allowed_users: ['U1', 'U2'], operators: ['U1'] } },
  groups: { support: ['slack:U2', 'slack:LEFT'] },
  grants: { 'agent:pause': ['operators', 'support'] },
  chat_grants: { 'slack:C7': { 'agent:pause': ['support'], 'grants:manage': ['support'], 'agent:resume': [] } },
  routes: { lab: { to: 'slack:C9' } }, send: { technical: ['lab'] },
  chat_commands: { deploy: {}, $access: 1 },
};

const who = (view: any, action: string) => { const row = view.rules.find((rule: any) => rule.actions.includes(action)); return [row.from, ...row.who]; };

test('show gives each rule with its source, and who a list names but the channel does not admit', async () => {
  const view = await access(config, 'show', 'slack:C1');
  expect(view).toMatchObject({ conversation: 'slack:C1', state: 'configured', operators: 1, groups: { support: 2 }, not_admitted: ['slack:LEFT'] });
  expect(who(view, 'agent:pause')).toEqual(['agent', 'operators', 'support']);
  expect(who(view, 'chat:status')).toEqual(['default', 'members']);
  expect(who(view, 'command:deploy')).toEqual(['default', 'operators']);
  expect(who(view, 'security:permission-mode')).toEqual(['default', 'host']);
  const chat = await access(config, 'show', 'slack:C7');
  expect(who(chat, 'agent:pause')).toEqual(['chat', 'support']);
  expect(who(chat, 'agent:resume')).toEqual(['chat', 'host']);
  expect(who(chat, 'grants:manage')).toEqual(['chat', 'support']);
});

test('show lists host commands with the rest, a lab\'s own and one that names a routine included', async () => {
  const view = await access({ ...config, grants: { 'Bash(docker *)': ['operators', 'routine:nightly'], 'Bash(terraform *)': ['support'] } }, 'show', 'slack:C1');
  expect(who(view, 'Bash(docker *)')).toEqual(['agent', 'operators', 'routine:nightly']);
  expect(who(view, 'Bash(terraform *)')).toEqual(['agent', 'support']);
  expect(who(view, 'Bash(ssh *)')).toEqual(['default', 'operators']);
  expect(who(view, 'Bash(npm publish*)')).toEqual(['default', 'host']);
  expect(view.not_admitted).toEqual(['slack:LEFT']);
});

test('show lists a command that is off apart from the rules', async () => {
  const view = await access({ ...config, chat_commands: { ...config.chat_commands, pause: { enabled: false }, deploy: { enabled: false } } }, 'show', 'slack:C1');
  expect(view.commands_off).toEqual(['deploy', 'pause']);
  expect(view.rules.flatMap((rule: any) => rule.actions).filter((action: string) => /pause|deploy/.test(action))).toEqual([]);
  // A lab's own `!admit` is not the action of that name.
  const own = await access({ ...config, chat_commands: { ...config.chat_commands, admit: { enabled: false } } }, 'show', 'slack:C1');
  expect(who(own, 'access:admit')).toEqual(['default', 'operators']);
});

test('show on an unknown Discord chat leaves no trace of the lookup', async () => {
  expect(await access({ channels: { discord: { allowed_users: ['1'] } }, chat_commands: { $access: 1 } }, 'show', 'discord:123')).toMatchObject({ thread_of: 'unknown' });
});

test('show leaves a rule that cannot be read to the host, and marks a config the host has not converted', async () => {
  expect(who(await access({ ...config, grants: { 'agent:pause': ['typo'] } }, 'show', 'slack:C1'), 'agent:pause')).toEqual(['agent', 'host']);
  const { $access: _record, ...commands } = config.chat_commands;
  expect(await access({ ...config, chat_commands: commands }, 'show', 'slack:C1')).toMatchObject({ state: 'not_converted' });
});

test('routes gives each kind its chat or the host', async () => {
  const view = await access(config, 'routes');
  expect(view.sends).toEqual({
    briefing: [{ route: 'home', to: 'host' }], technical: [{ route: 'lab', to: 'slack:C9' }], spend: [{ route: 'host', to: 'host' }],
    operator_question: [{ route: 'host', to: 'host' }], maintenance: [{ route: 'host', to: 'host' }], agent_login: [{ route: 'host', to: 'host' }],
  });
  expect(view).toMatchObject({ dashboard_detail: 'summary' });
});

test('bad arguments fail with a token', async () => {
  expect(await access(config, 'show', 'nope')).toEqual({ error: 'invalid_key' });
  expect(await access(config, 'show', 'line:X')).toEqual({ status: 'none', reason: 'no_channel' });
  expect(await access(config)).toEqual({ error: 'usage' });
});
