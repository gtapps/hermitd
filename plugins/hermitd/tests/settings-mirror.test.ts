// The safe copy of the operator's local settings that a backup carries. What lands in
// the backup repository is covered in backup-run.test.ts.

import { describe, expect, test } from 'bun:test';
import { mirrorSettings } from '../scripts/lib/settings-mirror';

const permissions = (allow: unknown[]) => mirrorSettings({ permissions: { allow } });

describe('mirrorSettings', () => {
  test('keeps plugins, MCP choices, approval rules and plain permission rules', () => {
    const settings = {
      enabledPlugins: { 'hermitd@hermitd': true, 'other@team': false },
      enabledMcpjsonServers: ['github'],
      disabledMcpjsonServers: ['old'],
      enableAllProjectMcpServers: false,
      autoMode: { allow: ['$defaults', 'Pushing to staging is fine because it resets nightly.'], hard_deny: ['$defaults'] },
      permissions: {
        allow: ['Read(~/notes/**)', 'WebFetch(domain:example.com)', 'mcp__claude_ai_Context7__query-docs', 'Skill(hermitd:task)', 'WebSearch'],
        deny: ['Edit(*.hermit/tasks/**)'],
        ask: ['Write(/srv/site/**)'],
      },
    };
    expect(mirrorSettings(settings)).toEqual({
      copied: settings,
      left_out: { keys: [], rules: { allow: 0, deny: 0, ask: 0 } },
    });
  });

  test('never copies command rules, and counts them per list', () => {
    const { copied, left_out } = mirrorSettings({
      permissions: { allow: ['Bash(npm test *)', 'PowerShell(ls)', 'Read(a.md)'], deny: ['Bash(rm *)'] },
    });
    expect(copied.permissions).toEqual({ allow: ['Read(a.md)'], deny: [] });
    expect(left_out.rules).toEqual({ allow: 2, deny: 1 });
  });

  test.each([
    'Read(./secrets/**)', 'WebFetch(https://user:pw@example.com)', 'Read(/x/a1b2c3d4e5f6a7b8c9d0)',
    'Read(/x/abcdefGHIJKLmnopqrstuv)', 'mcp__x__a1b2c3d4e5f6a7b8c9d0', 'Read($HOME/x)', 'Unknown(text)', 'not a rule', 7,
  ])('drops the rule %p', (rule) => {
    expect(permissions([rule]).copied.permissions.allow).toEqual([]);
  });

  test('names every setting it leaves out or cuts, without values', () => {
    const { copied, left_out } = mirrorSettings({
      env: { DEPLOY_HOST: 'made-up' },
      hooks: { Stop: [] },
      enabledPlugins: 'made-up',
      enabledMcpjsonServers: ['ok', 'not ok'],
      autoMode: { other: ['made-up'], allow: 'made-up' },
      permissions: { defaultMode: 'made-up' },
    });
    expect(left_out).toEqual({
      keys: ['env', 'hooks', 'enabledPlugins', 'enabledMcpjsonServers', 'autoMode', 'permissions'],
      env: ['DEPLOY_HOST'],
      rules: {},
    });
    expect(JSON.stringify(copied)).not.toContain('made-up');
  });
});
