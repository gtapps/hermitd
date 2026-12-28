// Access settings written by hand without the mark that turns them on: who is told, who is not, and the docs' own examples.
//
// Usage: bun run test hermitd -- tests/inactive-access.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { checkChannelSendPath, checkChatAccess, checkConfig, resolvePaths } from '../scripts/doctor-check';
import { accessPolicy, destinationsFor, may, type Sender } from '../scripts/lib/access';
import { settleConfig } from '../scripts/lib/config-read';
import { validate } from '../scripts/validate-config';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-inactive-access-');
afterAll(cleanup);

const doc = fs.readFileSync(path.join(PLUGIN_ROOT, 'docs/config-reference.md'), 'utf8');
/** The first JSON block under a heading of the reference. */
const example = (heading: string): any => JSON.parse(/```json\n([\s\S]*?)```/.exec(doc.slice(doc.indexOf(`\n## ${heading}\n`)))![1]);
const FULL = example('Complete Example');
const ACCESS = example('Access and delivery');

const CURRENT = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin/plugin.json'), 'utf8')).version;
const { channels: _channels, routes: _routes, chat_commands: _commands, _hermit_versions: _versions, ...PLAIN } = FULL;
const at = (version: string | null, extra: object = {}): any => ({ ...PLAIN, channels: {}, ...(version ? { _hermit_versions: { hermitd: version } } : {}), ...extra });
const { chat_commands: _mark, ...UNMARKED } = ACCESS;

const warned = (config: any) => validate(config).warnings.filter(warning => warning.includes('not in effect'));
function doctor(config: any) {
  const hermit = path.join(freshDir(), '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
  const paths = resolvePaths(hermit, PLUGIN_ROOT);
  return { config: checkConfig(paths), access: checkChatAccess(paths), sending: checkChannelSendPath(paths) };
}
const FIX = 'set "$access": 1 under chat_commands in .hermit/config.json on the host';

describe('access settings that are not turned on', () => {
  for (const [name, config] of [['at this version', at(CURRENT, UNMARKED)], ['with no version', at(null, UNMARKED)]] as const) {
    test(`written by hand ${name}: both checks say so and how to turn them on`, () => {
      expect(accessPolicy(config).state).toBe('not_converted');
      expect(warned(config)).toEqual([expect.stringContaining('groups, grants, chat_grants, routes, send, skill_actions, channels.discord.operators')]);
      const { config: check, access } = doctor(config);
      for (const row of [check, access]) expect(row).toMatchObject({ status: 'warn', detail: expect.stringContaining(FIX) });
      expect(check.detail.endsWith('on the host')).toBe(true);
      // The advice works: with the mark both checks pass.
      const marked = doctor({ ...config, chat_commands: { $access: 1 } });
      expect([marked.config.status, marked.access.status]).toEqual(['ok', 'ok']);
    });
  }

  test('one setting is enough', () => {
    expect(warned(at(CURRENT, { grants: { 'agent:pause': ['members'] } }))[0]).toContain('not in effect: grants.');
    expect(warned(at(CURRENT, { dashboard_detail: 'full' }))[0]).toContain('not in effect: dashboard_detail.');
    expect(warned(at(CURRENT, { channels: { slack: { operators: ['U1'] } } }))[0]).toContain('not in effect: channels.slack.operators.');
  });

  test('another warning does not hide it in the config check', () => {
    const config = at(CURRENT, { grants: { 'agent:pause': ['operators'] }, channels: { slack: { allowed_users: [], operators: ['U1'] } } });
    expect(validate(config).warnings.length).toBeGreaterThan(1);
    expect(doctor(config).config.detail).toContain(FIX);
  });

  describe('a mark with another value', () => {
    const wrong = { chat_commands: { $access: true } };
    const SET = 'chat_commands.$access: must be 1. Set it in .hermit/config.json on the host';
    const FINISH = 'chat_commands.$access: only the upgrade may set this. Remove it, then finish the upgrade on the host';
    for (const [name, config, message] of [
      ['access settings', at(CURRENT, { ...UNMARKED, ...wrong }), SET],
      ['no access settings', at(CURRENT, wrong), SET],
      ['an older version', at('1.0.0', { ...UNMARKED, ...wrong }), FINISH],
      ['an old setting left at this version', at(CURRENT, { approvals: 'personal', channels: { discord: { operators: ['1'], default_chat_id: '9' } }, ...wrong }), FINISH],
    ] as const) test(`with ${name}: both checks say what to do`, () => {
      expect(validate(config).errors).toEqual([message]);
      const { config: check, access } = doctor(config);
      expect(check.detail).toBe(`1 error(s): ${message}`);
      expect(access.detail).toContain(message === FINISH ? 'finish the upgrade on the host' : 'in .hermit/config.json on the host');
      if (message === FINISH) for (const row of [check, access]) expect(row.detail).not.toMatch(/must be 1|: 1 under/);
      else expect(access.detail).not.toContain('upgrade');
      if (message === SET) expect(doctor({ ...config, chat_commands: { $access: 1 } })).toMatchObject({ config: { status: 'ok' }, access: { status: 'ok' } });
    });
  });

  test('the check that runs when the file is edited prints it', async () => {
    const file = path.join(freshDir(), '.hermit/config.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify(at(CURRENT, UNMARKED)));
    const run = await runScript('validate-config.ts', { stdin: JSON.stringify({ tool_input: { file_path: file } }) });
    expect(run.stderr).toContain('the access settings are not in effect');
    expect(run.exitCode).toBe(0);
  });

  for (const [name, config] of [
    ['an agent not upgraded yet, with leftover keys', at('1.0.0', UNMARKED)],
    ['an agent not upgraded yet, with operators', at('1.0.0', { channels: { slack: { operators: ['U1'], default_chat_id: 'C1' } } })],
    ['old settings with no version', at(null, { groups: { a: ['slack:U1'] }, channels: { slack: { default_chat_id: null } } })],
    ['old command lists', at(CURRENT, { groups: { a: ['slack:U1'] }, chat_commands: { clear: { allow: ['operators'] } } })],
    ['an older agent whose version number matches', at(CURRENT, { approvals: 'personal', channels: { discord: { operators: ['1'] }, telegram: { allowed_users: ['7'] } } })],
    ...['operator_profile', 'escalation', 'approvals', 'approval_chats', 'enroll_chats', 'unattended_prompts'].map(key =>
      [`an agent part way through its upgrade, with ${key} left`, at(CURRENT, { [key]: 'x', channels: { slack: { operators: ['U1'] } } })] as const),
    ['an older agent with no version', at(null, { escalation: 'balanced', channels: { slack: { operators: ['U1'] } } })],
    ['commands still in the old list', at(null, { chat_commands: [{ name: 'deploy', script: 'deploy.ts' }], channels: { slack: { operators: ['U1'] } } })],
    ['no access settings', at(CURRENT)],
    ['empty access settings', at(CURRENT, { groups: {}, grants: {}, dashboard_detail: 'summary', channels: { slack: { operators: [] } } })],
    ['every default filled in', settleConfig(at(CURRENT))],
  ] as const) test(`no warning for ${name}`, () => {
    expect(warned(config)).toEqual([]);
    const { config: check, access } = doctor(config);
    expect(check.detail).not.toContain('not in effect');
    expect(access.detail).not.toContain('$access');
  });
});

describe('the examples in the configuration reference', () => {
  test('the access example is valid and in effect as written', () => {
    const config = at(CURRENT, ACCESS);
    expect(validate(config)).toEqual({ errors: [], warnings: [] });
    const policy = accessPolicy(config);
    expect(policy.state).toBe('configured');
    const can = (user: string, action: string, chat = '999') => {
      const sender: Sender = { source: 'discord', conversation: `discord:${chat}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true };
      return may(config, policy, sender, action).allowed;
    };
    const [operator, labPerson, salesPerson] = config.channels.discord.allowed_users;
    const everyone = [operator, labPerson, salesPerson];
    expect(everyone.map(user => can(user, 'agent:pause'))).toEqual([true, true, false]);
    expect(everyone.map(user => can(user, 'skill:order-send'))).toEqual([true, false, true]);
    const [chat] = Object.keys(config.chat_grants);
    expect([can(salesPerson, 'agent:resume', chat.split(':')[1]), can(salesPerson, 'agent:resume')]).toEqual([true, false]);
    // Its messages arrive: the chat is on a channel the agent can send to by itself.
    expect(destinationsFor(config, policy, 'technical')).toMatchObject({ chats: [{ route: 'lab_chat', key: config.routes.lab_chat.to }], closed: [] });
    expect(doctor(config)).toMatchObject({ config: { status: 'ok' }, access: { status: 'ok' }, sending: { status: 'ok' } });
  });

  test('the complete example is in effect too', () => {
    expect(validate(FULL).errors).toEqual([]);
    expect(accessPolicy(FULL)).toMatchObject({ state: 'configured', routes: { home: { to: 'discord:987654321098765432' } } });
  });
});
