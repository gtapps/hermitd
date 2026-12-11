import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { buildResidentPrompt } from '../scripts/lib/resident-prompt';

const EXAMPLE = 'agent-evals/evals/example-reply/case.yaml';

function project() {
  const wd = setupWorkdir();
  fs.writeFileSync(path.join(wd.dir, '.hermit', 'config.json'), JSON.stringify({
    agent_name: 'ada', timezone: 'Europe/Lisbon', approvals: 'team',
    channels: { discord: { bot_token: 'TOKEN-SHOULD-NOT-LEAK', allowed_users: ['42'] } },
  }));
  const skill = path.join(wd.dir, '.claude', 'skills', 'refund-policy');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: refund-policy\ndescription: Answer refund questions.\n---\nRefunds within 17 days.\n');
  return wd;
}

async function build(dir: string, ...args: string[]) {
  const r = await runScript('eval-workspace.ts', { cwd: dir, args: ['.hermit', ...args] });
  expect(r.stderr).toBe('');
  expect(r.stdout.trim().split('\n')).toHaveLength(1);
  return { ...r, json: JSON.parse(r.stdout) };
}

const caseOf = (dir: string) => Bun.YAML.parse(fs.readFileSync(path.join(dir, EXAMPLE), 'utf-8')) as any;

describe('eval-workspace', () => {
  test('writes the workspace: plugin copies, example case, mock and ignore file', async () => {
    const wd = project();
    try {
      const { exitCode, json } = await build(wd.dir);
      expect(exitCode).toBe(0);
      expect(json.status).toBe('ready');
      expect(json.plugins.map((p: any) => p.name)).toEqual(['hermitd', 'project']);
      const ws = path.join(wd.dir, 'agent-evals');
      for (const rel of ['plugins/hermitd/.claude-plugin/plugin.json', 'plugins/hermitd/hooks/hooks.json',
        'plugins/project/.claude-plugin/plugin.json', 'plugins/project/skills/refund-policy/SKILL.md',
        'evals/mocks/plugin_evalchannel_evalchannel/_tools.json', 'evals/example-reply/scaffold.sh', '.gitignore']) {
        expect(fs.existsSync(path.join(ws, rel))).toBe(true);
      }
      for (const left of ['evals', 'tests']) expect(fs.existsSync(path.join(ws, 'plugins', 'hermitd', left))).toBe(false);
      const c = caseOf(wd.dir);
      expect(c.plugins).toEqual(['../../plugins/hermitd', '../../plugins/project']);
      expect(c.execution.env).toEqual({ EVAL_HERMIT_RESIDENT: '1' });
      expect(c.graders.map((g: any) => g.tool)).toEqual(['mcp__plugin_evalchannel_evalchannel__reply']);
    } finally { wd.cleanup(); }
  });

  test('the example carries the live resident prompt and channel reminder', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, '.hermit', 'resident-prompt.md'), '# My agent\n\nAnswer briefly.\n');
      await build(wd.dir);
      const c = caseOf(wd.dir);
      expect(c.execution.append_system_prompt.trim()).toBe(buildResidentPrompt(wd.dir).trim());
      expect(c.execution.prompt).toContain('[channel reply reminder] Inbound message arrived on the `evalchannel` channel');
      expect(c.execution.prompt).toContain('<channel source="plugin:evalchannel:evalchannel"');
    } finally { wd.cleanup(); }
  });

  test('the scaffold copies only the allowlisted config keys', async () => {
    const wd = project();
    try {
      await build(wd.dir);
      const sh = fs.readFileSync(path.join(wd.dir, 'agent-evals/evals/example-reply/scaffold.sh'), 'utf-8');
      expect(sh).not.toContain('TOKEN-SHOULD-NOT-LEAK');
      expect(sh).not.toContain('approvals');
      expect(sh).not.toContain('discord');
      expect(sh).toContain('"agent_name": "ada"');
    } finally { wd.cleanup(); }
  });

  test('a rerun refreshes plugins and keeps edited cases; a changed prompt is flagged', async () => {
    const wd = project();
    try {
      await build(wd.dir);
      const example = path.join(wd.dir, EXAMPLE);
      fs.appendFileSync(example, '# edited\n');
      fs.writeFileSync(path.join(wd.dir, 'agent-evals/plugins/hermitd/stale.txt'), 'x');
      fs.writeFileSync(path.join(wd.dir, '.hermit', 'resident-prompt.md'), '# Changed\n');
      const { json } = await build(wd.dir);
      expect(json.wrote).toEqual([]);
      expect(json.kept).toContain('evals/example-reply/case.yaml');
      expect(json.prompt_changed).toBe(true);
      expect(fs.readFileSync(example, 'utf-8')).toEndWith('# edited\n');
      expect(fs.existsSync(path.join(wd.dir, 'agent-evals/plugins/hermitd/stale.txt'))).toBe(false);
    } finally { wd.cleanup(); }
  });

  test('a --plugin path without a manifest is skipped, not a failure', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'not-a-plugin'));
      fs.mkdirSync(path.join(wd.dir, '.claude-plugin'));
      fs.writeFileSync(path.join(wd.dir, '.claude-plugin', 'plugin.json'), '{"name":"root"}');
      const { exitCode, json } = await build(wd.dir, '--plugin', 'not-a-plugin', '--plugin', '.');
      expect(exitCode).toBe(0);
      expect(json.skipped).toEqual([
        { path: 'not-a-plugin', reason: 'not_a_plugin' },
        { path: '.', reason: 'contains_workspace' },
      ]);
    } finally { wd.cleanup(); }
  });

  test('a plugins/ folder it did not make is left alone', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'plugins'));
      fs.writeFileSync(path.join(wd.dir, 'plugins', 'keep.txt'), 'mine');
      const { exitCode, json } = await build(wd.dir, '.');
      expect(exitCode).toBe(0);
      expect(json).toMatchObject({ status: 'refused', reason: 'plugins_not_generated' });
      expect(fs.readFileSync(path.join(wd.dir, 'plugins', 'keep.txt'), 'utf-8')).toBe('mine');
    } finally { wd.cleanup(); }
  });
});
