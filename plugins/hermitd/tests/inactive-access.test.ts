// Access settings written by hand without the mark that turns them on: who is told, who is not, and the docs' own examples.
//
// Usage: bun run test hermitd -- tests/inactive-access.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { checkChatAccess, checkConfig, resolvePaths } from '../scripts/doctor-check';
import { accessPolicy, may, routeTarget, type Sender } from '../scripts/lib/access';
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
  return { config: checkConfig(paths), access: checkChatAccess(paths) };
}
const FIX = 'set "$access": 1 under chat_commands in .hermit/config.json on the host';

describe('access settings that are not turned on', () => {
  for (const [name, config] of [['at this version', at(CURRENT, UNMARKED)], ['with no version', at(null, UNMARKED)]] as const) {
    test(`written by hand ${name}: both checks say so and how to turn them on`, () => {
      expect(accessPolicy(config).state).toBe('not_converted');
      expect(warned(config)).toEqual([expect.stringContaining('groups, grants, chat_grants, routes, send, skill_actions, channels.slack.operators')]);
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
    const can = (user: string, action: string, chat = 'C1') => {
      const sender: Sender = { source: 'slack', conversation: `slack:${chat}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true };
      return may(config, policy, sender, action).allowed;
    };
    expect(['U1', 'U2', 'U3'].map(user => can(user, 'agent:pause'))).toEqual([true, true, false]);
    expect(['U1', 'U2', 'U3'].map(user => can(user, 'skill:order-send'))).toEqual([true, false, true]);
    expect([can('U3', 'agent:resume', 'C7'), can('U3', 'agent:resume')]).toEqual([true, false]);
    expect(routeTarget(config, policy, 'lab_chat')).toEqual({ to: 'slack:C9' });
  });

  test('the complete example is in effect too', () => {
    expect(validate(FULL).errors).toEqual([]);
    expect(accessPolicy(FULL)).toMatchObject({ state: 'configured', routes: { home: { to: 'discord:987654321098765432' } } });
  });
});
