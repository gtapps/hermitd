// Moving an agent from the `personal` and `team` types to one behavior (`lib/one-behavior-migrate.ts`): who could
// answer for a prompt from chat before and after, and that a second run changes nothing.
//
// Usage: bun run test hermitd -- one-behavior-upgrade.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, may, type Sender } from '../scripts/lib/access';
import { settleConfig } from '../scripts/lib/config-read';
import { RECORD_FILE } from '../scripts/lib/one-behavior-migrate';
import { upgraded } from './helpers/access';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('one-behavior-');
afterAll(cleanup);

const PEOPLE = ['slack:PAIRED', 'slack:OPERATOR', 'slack:MEMBER', 'slack:STRANGER', 'teams:PAIRED', 'teams:OTHER'];
const CHANNELS = {
  slack: { operators: ['OPERATOR'], allowed_users: ['PAIRED', 'OPERATOR', 'MEMBER'], default_chat_id: 'HOME', maintainer_channel_id: 'LAB' },
  teams: { allowed_users: ['PAIRED', 'OTHER'] },
};

function agent(settings: object, { paired = ['PAIRED'] as unknown[] | null, own = undefined as unknown } = {}) {
  const root = freshDir();
  const dir = path.join(root, '.hermit');
  const file = (name: string) => path.join(dir, name);
  fs.mkdirSync(file('state'), { recursive: true });
  const state = path.join(root, '.claude.local/channels/slack');
  fs.mkdirSync(state, { recursive: true });
  if (paired) fs.writeFileSync(path.join(state, 'access.json'), JSON.stringify({ allowFrom: paired }));
  if (own !== undefined) fs.writeFileSync(file('claude-settings.json'), typeof own === 'string' ? own : JSON.stringify(own));
  const base: any = upgraded({ channels: CHANNELS });
  delete base.approval_chat;
  fs.writeFileSync(file('config.json'), JSON.stringify({ ...base, ...settings }, null, 2));
  const read = (name: string) => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf8')) : undefined;
  const migrate = async () => JSON.parse((await runScript('settings-edit.ts', { cwd: root, args: ['.hermit/config.json', 'migrate', 'one-behavior'] })).stdout.replace(/^OK$/m, '"OK"'));
  /** Every file under the agent's folder but the ledger and locks, to compare two runs. */
  const files = () => Object.fromEntries(['config.json', 'claude-settings.json', RECORD_FILE].map(name => [name, fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null]));
  return { dir, read, migrate, files };
}

const confirms = (config: any) => PEOPLE.filter(person => {
  const [source, user] = person.split(':');
  const settled = settleConfig(config);
  const sender: Sender = { source, chatId: 'C', conversation: `${source}:C`, parent: { status: 'none' }, user, verified: user, alone: true };
  return may(settled, accessPolicy(settled), sender, 'work:permission-prompt').allowed;
});
const ADMITTED = PEOPLE.filter(person => person !== 'slack:STRANGER');

describe('who may lead to a prompt from chat', () => {
  for (const [name, settings, options, after, record] of [
    ['a team agent keeps exactly its paired approvers', { approvals: 'team', approval_chat: 'slack:LAB' }, {}, ['slack:PAIRED'], ['slack:PAIRED']],
    ['a team agent with no approval chat keeps nobody', { approvals: 'team' }, {}, [], []],
    ['a team agent with nobody paired keeps nobody', { approvals: 'team', approval_chat: 'slack:LAB' }, { paired: [] }, [], []],
    ['a team agent does not take an id its approver list never honoured', { approvals: 'team', approval_chat: 'slack:LAB' }, { paired: [7, 'PAIRED', ''] }, ['slack:PAIRED'], ['slack:PAIRED']],
    ['a team agent with no access file keeps nobody', { approvals: 'team', approval_chat: 'slack:LAB' }, { paired: null }, [], []],
    ['a team agent whose approval channel is off keeps nobody', { approvals: 'team', approval_chat: 'slack:LAB', channels: { ...CHANNELS, slack: { ...CHANNELS.slack, enabled: false } } }, {}, [], []],
    ['a team agent whose approval chat is on another channel does not take over this one', { approvals: 'team', approval_chat: 'teams:X' }, {}, [], []],
    ['a personal agent keeps everyone it admits', { approvals: 'personal', approval_chat: 'slack:LAB' }, {}, ADMITTED, null],
    ['an agent that never named a type is personal', {}, {}, ADMITTED, null],
  ] as const) {
    test(name, async () => {
      const f = agent(settings, { ...options, paired: 'paired' in options ? options.paired as unknown[] | null : ['PAIRED'] });
      const before = f.read('config.json');
      await f.migrate();
      const config = f.read('config.json');
      expect(confirms(config)).toEqual([...after]);
      expect(f.read(RECORD_FILE)).toEqual({ was: before.approvals === 'team' ? 'team' : 'personal', 'work:permission-prompt': record && [...record], prompts_denied: false });
      for (const key of ['approvals', 'approval_chat', 'unattended_prompts']) expect(config).not.toHaveProperty(key);
      // Nothing else moves, and a second run changes no file.
      expect({ ...config, grants: undefined }).toEqual({ ...before, grants: undefined, approvals: undefined, approval_chat: undefined });
      const once = f.files();
      await f.migrate();
      expect(f.files()).toEqual(once);
    });
  }
});

test('an agent that refused every prompt still does, whatever else its settings file holds', async () => {
  for (const [own, after] of [
    [undefined, { permissions: { denyInsteadOfPrompting: true } }],
    [{ model: 'x', permissions: { ask: ['Bash(x)'] } }, { model: 'x', permissions: { ask: ['Bash(x)'], denyInsteadOfPrompting: true } }],
    // The old setting won over this key.
    [{ permissions: { denyInsteadOfPrompting: false } }, { permissions: { denyInsteadOfPrompting: true } }],
  ] as const) {
    const f = agent({ unattended_prompts: 'deny' }, { own });
    await f.migrate();
    expect(f.read('claude-settings.json')).toEqual(after);
    expect(f.read(RECORD_FILE).prompts_denied).toBe(true);
    const once = f.files();
    await f.migrate();
    expect(f.files()).toEqual(once);
  }
  const asking = agent({ unattended_prompts: 'ask' });
  await asking.migrate();
  expect(asking.read('claude-settings.json')).toBeUndefined();
});

test('nothing changes when the settings file cannot be read or the access move has not run', async () => {
  const broken = agent({ approvals: 'team', unattended_prompts: 'deny' }, { own: '{' });
  const waiting = agent({ approvals: 'team', chat_commands: {} });
  for (const [f, error] of [[broken, 'claude_settings_invalid'], [waiting, 'access_not_converted']] as const) {
    const before = f.files();
    expect(JSON.stringify(await f.migrate())).toContain(error);
    expect(f.files()).toEqual(before);
  }
});
