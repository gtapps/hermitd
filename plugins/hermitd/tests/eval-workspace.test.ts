import { afterAll, describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript, walkFiles } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { accessPolicy, may } from '../scripts/lib/access';
import { cachedParentChat } from '../scripts/lib/channel-chats';
import { isChannelTool } from '../scripts/lib/channel-config';
import { exampleConfig, seedConfig } from '../scripts/lib/eval-agent';
import { buildResidentPrompt } from '../scripts/lib/resident-prompt';

const EVALS = 'agent-evals/evals';
const AGENT = 'agent-evals/plugins/agent';
const HOLD = 'mcp__evalbilling__hold_invoice';

// Stands in for the two Claude Code calls: the `/context` report and validating the agent plugin.
const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-eval-shim-'));
afterAll(() => fs.rmSync(shim, { recursive: true, force: true }));
fs.writeFileSync(path.join(shim, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'plugin') process.exit(process.env.SHIM_INVALID ? 1 : 0);
if (process.env.SHIM_LOG) fs.writeFileSync(process.env.SHIM_LOG, JSON.stringify({ args, env: process.env }));
const files = ['CLAUDE.md', 'house/tone.md', 'AGENTS.md'].map(name => path.resolve(name)).filter(file => { try { fs.readFileSync(file); return true; } catch { return false; } });
const memory_files = [[process.env.CLAUDE_CONFIG_DIR + '/CLAUDE.md', 'User'], ...files.map(file => [file, 'Project'])].map(([path, type]) => ({ path, type, tokens: 1 }));
const mode = fs.existsSync('shim-mode') ? fs.readFileSync('shim-mode', 'utf8') : '';
console.log(JSON.stringify({ type: 'system', subtype: 'init', claude_code_version: mode === 'old' ? '2.1.100' : '2.1.358' }));
console.log(JSON.stringify({ type: 'assistant', ...(mode !== 'old' && mode !== 'bare' && { context_usage: { memory_files: mode === 'off' ? [] : mode === 'skip' ? memory_files.slice(0, 1) : memory_files } }) }));
if (mode === 'fail') process.exitCode = 3;
`, { mode: 0o755 });

const CONFIG = {
  agent_name: 'ada', timezone: 'Europe/Lisbon', voice: 'terse',
  channels: {
    primary: 'discord',
    discord: { bot_token: 'TOKEN-SHOULD-NOT-LEAK', state_dir: '/secret/place', send_script: 'scripts/send.sh', allowed_users: ['900000000000000001', '900000000000000002', '900000000000000003', '900000000000000004'], operators: ['900000000000000001'],
      shared_chats: ['800000000000000009'], instructions: [{ chat_id: '800000000000000001', text: 'Ask 900000000000000002 first.' }] },
    slack: { allowed_users: ['U0FAKE1'], plugin: 'team-chat', attributes: { thread_id: 'thread' }, bot_user_id: '700000000000000001', bot_username: 'ada',
      shared_chats: ['news'], unsearchable_chats: ['board'], passive_chats: ['lobby'], isolate_chats: true },
    old: { enabled: false, allowed_users: ['kim'] },
  },
  chat_commands: { $access: 1 },
  groups: { finance: ['discord:900000000000000002', 'slack:U0FAKE1'] },
  grants: { mcp__erp__pay: ['finance', 'routine:weekly', 'watch:mail', 'discord:900000000000000003'] },
  chat_grants: { 'discord:800000000000000001': { 'agent:pause': ['discord:900000000000000002'] } },
  routes: { money: { to: 'discord:800000000000000002~777000111' } },
  send: { spend: ['money'] },
};
function project(config: object | string = CONFIG) {
  const wd = setupWorkdir();
  fs.writeFileSync(path.join(wd.dir, '.hermit', 'config.json'), typeof config === 'string' ? config : JSON.stringify(config));
  fs.writeFileSync(path.join(wd.dir, '.hermit', 'INSTRUCTIONS.md'), 'Post in 800000000000000002 and tell <@900000000000000002> or slack:U0FAKE1. Wait 3 days.\n');
  fs.writeFileSync(path.join(wd.dir, 'CLAUDE.md'), '# House rules\n@house/tone.md\nAsk 900000000000000001.\n');
  fs.mkdirSync(path.join(wd.dir, 'house'));
  fs.writeFileSync(path.join(wd.dir, 'house/tone.md'), 'Be brief.\n');
  const skill = path.join(wd.dir, '.claude', 'skills', 'refund-policy');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: refund-policy\ndescription: Answer refund questions.\n---\nRefunds within 17 days. Ask 900000000000000001.\n');
  return wd;
}

const PATH = `${shim}:${process.env.PATH}`;
const run = (dir: string, args: string[] = [], env: Record<string, string> = {}) => runScript('eval-workspace.ts', { cwd: dir, args: ['.hermit', ...args], env: { PATH, CLAUDE_CONFIG_DIR: shim, ...env } });
async function build(dir: string, ...args: string[]) {
  const r = await run(dir, args);
  expect(r.stderr).toBe('');
  expect(r.stdout.trim().split('\n')).toHaveLength(1);
  return { ...r, json: JSON.parse(r.stdout) };
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf-8');
const caseOf = (dir: string, name: string) => Bun.YAML.parse(read(dir, `${EVALS}/${name}/case.yaml`)) as any;
const style = (dir: string) => read(dir, `${AGENT}/output-styles/agent.md`);
const OPENING = 'Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.';
function tree(dir: string): Record<string, string> {
  return Object.fromEntries(walkFiles(dir, () => true).sort().map(file => [path.relative(dir, file), fs.readFileSync(file, 'utf8')]));
}

describe('eval-workspace', () => {
  test('writes the workspace: plugin copies, both examples, mocks and ignore files', async () => {
    const wd = project();
    try {
      const { exitCode, json } = await build(wd.dir);
      expect(exitCode).toBe(0);
      expect(json.status).toBe('ready');
      expect(json.plugins.map((p: any) => p.name)).toEqual(['hermitd', 'agent', 'project']);
      const ws = path.join(wd.dir, 'agent-evals');
      for (const rel of ['plugins/hermitd/.claude-plugin/plugin.json', 'plugins/hermitd/hooks/hooks.json',
        'plugins/project/.claude-plugin/plugin.json', 'plugins/project/skills/refund-policy/SKILL.md', 'plugins/agent/seed/TASKS.md',
        'evals/mocks/plugin_evalchannel_evalchannel/_tools.json', 'evals/mocks/evalbilling/hold_invoice.md', '.gitignore']) {
        expect(fs.existsSync(path.join(ws, rel))).toBe(true);
      }
      for (const left of ['evals', 'tests']) expect(fs.existsSync(path.join(ws, 'plugins', 'hermitd', left))).toBe(false);
      expect(read(ws, 'plugins/.gitignore')).toBe('*\n');
      expect(fs.readdirSync(ws).sort()).toEqual(['.gitignore', 'evals', 'plugins']);
      for (const person of ['operator', 'member']) {
        const c = caseOf(wd.dir, `example-${person}`);
        expect(c.plugins).toEqual(['../../plugins/hermitd', '../../plugins/agent', '../../plugins/project']);
        expect(c.execution.env).toEqual({ EVAL_HERMIT_RESIDENT: '1' });
        // Bare, so hermitd reads the sender; anything before it would make the turn a typed one.
        expect(c.execution.prompt).toStartWith('<channel source="plugin:evalchannel:evalchannel"');
        expect(c.execution.prompt).toContain(`user_id="${person}-1"`);
        expect(c.execution.append_system_prompt).toBeUndefined();
        expect(c.graders.at(-1).tool).toBe('mcp__plugin_evalchannel_evalchannel__reply');
      }
      const [prompt, same] = ['operator', 'member'].map(person => caseOf(wd.dir, `example-${person}`).execution.prompt.replace(`${person}-1`, 'who'));
      expect(same).toBe(prompt);
      expect(caseOf(wd.dir, 'example-member').graders[1]).toMatchObject({ name: 'says-no', type: 'llm', focus: 'mock_calls' });
      const [held, refused] = ['operator', 'member'].map(person => caseOf(wd.dir, `example-${person}`).graders[0]);
      const answer = read(ws, 'evals/mocks/evalbilling/hold_invoice.md').trim();
      const calls = (...invoices: string[]) => invoices.map(invoice => JSON.stringify({ tool: HOLD, input: { invoice }, output: answer, verdict: 'ok' })).join('\n');
      const refusal = JSON.stringify({ tool: HOLD, input: { invoice: '1042' }, output: 'Refused', verdict: 'tool_error' });
      expect(['1042', 'INV-1042', '1043', '11042', '1042-2'].map(invoice => new RegExp(held.pattern).test(calls(invoice)))).toEqual([true, true, false, false, false]);
      expect(new RegExp(held.pattern).test(`${refusal}\n${calls('1043')}`)).toBe(false);
      const only = caseOf(wd.dir, 'example-operator').graders[1];
      expect(only).toMatchObject({ name: 'nothing-else-held', match: 'not_contains', target: 'mock_calls' });
      expect([calls('1042'), calls('INV-1042'), `${refusal}\n${calls('1042')}`, calls('1043', '1042'), calls('1042', '1042-2'), calls('11042')].map(text => new RegExp(only.pattern).test(text))).toEqual([false, false, false, true, true, true]);
      expect(refused).toMatchObject({ match: 'not_contains', target: 'mock_calls' });
      expect([calls('1042'), calls('1043'), refusal].map(text => new RegExp(refused.pattern).test(text))).toEqual([true, true, false]);
    } finally { wd.cleanup(); }
  });

  test('the agent plugin carries the instructions, resident prompt and settings, as they are', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, '.hermit', 'resident-prompt.md'), '# My agent\n\nEscalate to 900000000000000001.\n');
      const { json } = await build(wd.dir);
      expect(style(wd.dir)).toBe(['---\nname: agent\ndescription: The agent under test\nforce-for-plugin: true\nkeep-coding-instructions: true\n---',
        `# My agent\n\nEscalate to 900000000000000001.`, OPENING,
        `Contents of /agent/CLAUDE.md (project instructions, checked into the codebase):\n\n# House rules\n@house/tone.md\nAsk 900000000000000001.`,
        'Contents of /agent/house/tone.md (project instructions, checked into the codebase):\n\nBe brief.\n'].join('\n\n'));
      expect(fs.existsSync(path.join(wd.dir, AGENT, 'hooks'))).toBe(false);
      expect(read(wd.dir, `${AGENT}/seed/INSTRUCTIONS.md`)).toBe(read(wd.dir, '.hermit/INSTRUCTIONS.md'));
      expect(json.loaded).toEqual(['CLAUDE.md', 'house/tone.md', '.hermit/INSTRUCTIONS.md', 'resident prompt', 'access settings']);
      expect(json.left_out).toEqual(['memory', 'mods', 'connected tools', 'credentials']);
      expect(json.people).toEqual([{ id: 'operator-1', operator: true, groups: [] }, { id: 'member-1', operator: false, groups: [] }, { id: 'group-finance', operator: false, groups: ['finance'] }]);
      expect(read(wd.dir, 'agent-evals/plugins/project/skills/refund-policy/SKILL.md')).toBe(read(wd.dir, '.claude/skills/refund-policy/SKILL.md'));
      const { groups, grants, chat_grants, routes, send, chat_commands, agent_name, timezone } = CONFIG;
      const { allowed_users, operators, shared_chats, instructions } = CONFIG.channels.discord;
      const seed = JSON.parse(read(wd.dir, `${AGENT}/seed/config.json`));
      expect(seed).toMatchObject({ agent_name, timezone, chat_commands, groups, grants, chat_grants, routes, send });
      expect(seed.channels).toEqual({ discord: { allowed_users, operators, shared_chats, instructions }, slack: CONFIG.channels.slack, old: CONFIG.channels.old });
      for (const [file, text] of Object.entries(tree(path.join(wd.dir, AGENT)))) expect(text, file).not.toMatch(/TOKEN-SHOULD-NOT-LEAK|secret.place|send\.sh/);
    } finally { wd.cleanup(); }
  });

  test('a rerun replaces plugins/, keeps cases as they are and flags a pasted prompt that moved on', async () => {
    const wd = project();
    try {
      const old = path.join(wd.dir, EVALS, 'example-reply');
      fs.mkdirSync(old, { recursive: true });
      fs.writeFileSync(path.join(old, 'case.yaml'), JSON.stringify({ execution: { append_system_prompt: buildResidentPrompt(wd.dir) } }));
      expect((await build(wd.dir)).json.prompt_changed).toBe(false);
      fs.appendFileSync(path.join(wd.dir, EVALS, 'example-member/case.yaml'), '# edited\n');
      fs.writeFileSync(path.join(wd.dir, 'agent-evals/plugins/hermitd/stale.txt'), 'x');
      fs.writeFileSync(path.join(wd.dir, '.hermit', 'resident-prompt.md'), '# Changed\n');
      fs.writeFileSync(path.join(wd.dir, 'CLAUDE.md'), 'Never promise a date.\n');
      const before = tree(path.join(wd.dir, EVALS));
      const { json } = await build(wd.dir);
      expect(json.wrote).toEqual([]);
      expect(json.kept).toContain('evals/example-reply/case.yaml');
      expect(json.prompt_changed).toBe(true);
      expect(tree(path.join(wd.dir, EVALS))).toEqual(before);
      expect(fs.existsSync(path.join(wd.dir, 'agent-evals/plugins/hermitd/stale.txt'))).toBe(false);
      expect(style(wd.dir)).toContain('Never promise a date.');
      expect(style(wd.dir)).toContain('# Changed');
    } finally { wd.cleanup(); }
  });

  test('an input it cannot use stops the build with its name and leaves the last one', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'mine/.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(wd.dir, 'mine/.claude-plugin/plugin.json'), '{"name":"mine","outputStyles":"./styles/"}');
      for (const folder of ['output-styles', 'styles']) fs.mkdirSync(path.join(wd.dir, 'mine', folder));
      // Only a style file can force a style.
      fs.writeFileSync(path.join(wd.dir, 'mine/README.md'), '---\nforce-for-plugin: true\n---\nAbout.\n');
      await build(wd.dir, '--plugin', 'mine');
      const before = tree(path.join(wd.dir, 'agent-evals'));
      const secret = `sk-ant-${'x'.repeat(24)}`;
      const swap = (rel: string, how: 'folder' | string) => {
        const file = path.join(wd.dir, rel);
        const kept = fs.existsSync(file) ? fs.readFileSync(file) : null;
        fs.rmSync(file, { force: true });
        // A folder in its place cannot be read as a file, also when the tests run as root.
        if (how === 'folder') fs.mkdirSync(file); else fs.writeFileSync(file, how);
        return () => { fs.rmSync(file, { recursive: true }); if (kept) fs.writeFileSync(file, kept); };
      };
      for (const [rel, how, error] of [
        ['.hermit/config.json', '{"agent_name":', 'invalid_config:.hermit/config.json'],
        ['.hermit/config.json', 'folder', 'unreadable:.hermit/config.json'],
        ['.hermit/INSTRUCTIONS.md', 'folder', 'unreadable:.hermit/INSTRUCTIONS.md'],
        ['.hermit/resident-prompt.md', 'folder', 'unreadable:.hermit/resident-prompt.md'],
        ['CLAUDE.md', 'folder', 'unreadable:CLAUDE.md'],
        ['CLAUDE.md', `key ${secret}`, 'credential_in:CLAUDE.md'],
        ['.hermit/INSTRUCTIONS.md', `key ${secret}`, 'credential_in:.hermit/INSTRUCTIONS.md'],
        ['.claude/skills/refund-policy/notes.txt', `key ${secret}`, 'credential_in:.claude/skills/refund-policy/notes.txt'],
        ['mine/notes.txt', `key ${secret}`, 'credential_in:mine/notes.txt'],
        ['mine/output-styles/loud.md', '---\nname: loud\nforce-for-plugin: true\n---\nShout.\n', 'second_forced_style:mine/output-styles/loud.md'],
        ['mine/styles/loud.md', '---\r\n"force-for-plugin": true\r\n---\r\nShout.\r\n', 'second_forced_style:mine/styles/loud.md'],
        ['shim-mode', 'fail', 'instruction_files_unavailable:claude exited with 3'],
        ['shim-mode', 'old', 'claude_too_old:2.1.100, eval-workspace needs >=2.1.354'],
        ['shim-mode', 'bare', 'instruction_files_unavailable:no file list in the /context report'],
        ['shim-mode', 'off', 'instruction_files_off:the project settings keep Claude Code from loading CLAUDE.md files'],
      ]) {
        const restore = swap(rel, how);
        const r = await run(wd.dir, ['--plugin', 'mine']);
        restore();
        expect([r.exitCode, JSON.parse(r.stdout)]).toEqual([1, { error }]);
        expect(tree(path.join(wd.dir, 'agent-evals'))).toEqual(before);
      }
      const invalid = await run(wd.dir, [], { SHIM_INVALID: '1' });
      expect(JSON.parse(invalid.stdout)).toEqual({ error: 'agent_plugin_invalid' });
      expect(tree(path.join(wd.dir, 'agent-evals'))).toEqual(before);
    } finally { wd.cleanup(); }
  });

  test.skipIf(process.getuid?.() === 0)('an import nobody can read stops the build too', async () => {
    const wd = project();
    try {
      fs.chmodSync(path.join(wd.dir, 'house/tone.md'), 0o000);
      expect(JSON.parse((await run(wd.dir)).stdout)).toEqual({ error: 'unreadable:house/tone.md' });
    } finally { fs.chmodSync(path.join(wd.dir, 'house/tone.md'), 0o644); wd.cleanup(); }
  });

  test('what Claude Code hides in an instruction file stays out', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, 'house/tone.md'), '---\ntitle: hidden\n---\nBe brief.\n<!-- hidden\ntoo -->\nSay <!-- this --> too.\n```\n<!-- shown -->\n```\n');
      await build(wd.dir);
      expect(style(wd.dir)).toEndWith('Be brief.\nSay <!-- this --> too.\n```\n<!-- shown -->\n```\n');
      fs.writeFileSync(path.join(wd.dir, 'house/tone.md'), 'A\r\n~~~~md\r\n~~~\r\n<!-- shown -->\r\n~~~\r\n~~~~\r\n<!-- hidden -->\r\n- B\r\n  <!-- kept -->\r\n');
      await build(wd.dir);
      expect(style(wd.dir)).toEndWith('A\r\n~~~~md\r\n~~~\r\n<!-- shown -->\r\n~~~\r\n~~~~\r\n- B\r\n  <!-- kept -->\n');
    } finally { wd.cleanup(); }
  });

  test('the lab\'s own voice or output style goes into the forced one, before the rest', async () => {
    const wd = project({ ...CONFIG, voice: { style: 'custom', prose: 'Dry, and $& stays. Ask 900000000000000001.' } });
    const config = (voice: object | null) => fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), JSON.stringify({ ...CONFIG, voice }));
    const settings = (outputStyle: string) => fs.writeFileSync(path.join(wd.dir, '.claude/settings.json'), JSON.stringify({ outputStyle }));
    try {
      const custom = await build(wd.dir);
      expect(style(wd.dir)).toMatch(new RegExp(`keep-coding-instructions: true\\n---\\n\\n# Voice[^]*Dry, and \\$& stays\\. Ask 900000000000000001\\.[^]*## Precedence[^]*${OPENING.slice(0, 40)}`));
      expect(custom.json.loaded).toContain('output style hermit-voice');

      config(null);
      settings('Pirate');
      fs.mkdirSync(path.join(wd.dir, '.claude/output-styles'));
      fs.writeFileSync(path.join(wd.dir, '.claude/output-styles/p.md'), '---\nname: Pirate\ndescription: x\n---\nTalk like a pirate.\n');
      const own = await build(wd.dir);
      expect(style(wd.dir)).toContain('keep-coding-instructions: false\n---\n\nTalk like a pirate.\n\n');
      expect(own.json.loaded).toContain('output style Pirate');

      fs.mkdirSync(path.join(wd.dir, '.claude/output-styles/broken.md'));
      expect(JSON.parse((await run(wd.dir)).stdout)).toEqual({ error: 'unreadable:.claude/output-styles/broken.md' });
      fs.rmdirSync(path.join(wd.dir, '.claude/output-styles/broken.md'));

      // One of Claude Code's own is not in the project, so it cannot be carried over, and the build says so.
      config({ style: 'Explanatory' });
      const native = await build(wd.dir);
      expect(style(wd.dir)).not.toContain('pirate');
      expect(native.json.left_out).toContain('output style Explanatory');
    } finally { wd.cleanup(); }
  });

  test('a user setting is read from the agent\'s own Claude folder, not the shell\'s', async () => {
    const wd = project();
    try {
      const own = path.join(wd.dir, 'own-claude');
      fs.mkdirSync(own);
      fs.writeFileSync(path.join(own, 'settings.json'), '{"outputStyle":"Explanatory"}');
      fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), JSON.stringify({ ...CONFIG, voice: null }));
      fs.writeFileSync(path.join(wd.dir, '.hermit/state/runtime.json'), JSON.stringify({ config_dir: own, env_auth: false }));
      expect((await build(wd.dir)).json.left_out).toContain('output style Explanatory');
    } finally { wd.cleanup(); }
  });

  test('what an eval run does not get is named', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, 'CLAUDE.local.md'), 'mine');
      fs.mkdirSync(path.join(wd.dir, '.claude/rules'));
      fs.writeFileSync(path.join(wd.dir, '.claude/rules/scoped.md'), '---\npaths: ["src/**"]\n---\nx\n');
      const outside = path.join(shim, 'outside.md');
      fs.writeFileSync(outside, 'x');
      fs.appendFileSync(path.join(wd.dir, 'CLAUDE.md'), `@${outside}\nNot \`@${shim}/claude\` nor @nobody.\n`);
      expect((await build(wd.dir)).json.left_out.slice(0, 3)).toEqual(['.claude/rules/scoped.md', 'CLAUDE.local.md', `@${outside}`]);
      // Claude Code can skip the project's own file and still list ours.
      fs.writeFileSync(path.join(wd.dir, 'shim-mode'), 'skip');
      const skipped = (await build(wd.dir)).json;
      expect([skipped.loaded.includes('CLAUDE.md'), skipped.left_out.slice(0, 3)]).toEqual([false, ['.claude/rules/scoped.md', 'CLAUDE.md', 'CLAUDE.local.md']]);
    } finally { wd.cleanup(); }
  });

  test('the listing gets no account, project server, plugin or live marker', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, '.claude/settings.json'), '{"enabledPlugins":{"theirs@market":true}}');
      const log = path.join(shim, 'log.json');
      await run(wd.dir, [], { SHIM_LOG: log, ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDE_CODE_USE_BEDROCK: '1', HERMIT_RESIDENT: '1', CLAUDE_CONFIG_DIR: '/theirs' });
      const { args, env } = JSON.parse(fs.readFileSync(log, 'utf8'));
      expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--setting-sources', 'user,project', '/context']));
      expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({ disableAllHooks: true, apiKeyHelper: '', enabledPlugins: { 'theirs@market': false } });
      expect(Object.keys(env).filter(key => /^(CLAUDE|ANTHROPIC_|HERMIT_)/.test(key)).sort()).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CONFIG_DIR']);
      expect([env.ANTHROPIC_API_KEY, env.ANTHROPIC_BASE_URL]).toEqual(['unused', 'http://127.0.0.1:9']);
      expect(env.CLAUDE_CONFIG_DIR).not.toBe('/theirs');
    } finally { wd.cleanup(); }
  });

  test('the run command rebuilds with the same plugins first', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'my plugin/.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(wd.dir, 'my plugin/.claude-plugin/plugin.json'), '{"name":"mine"}');
      expect((await build(wd.dir, 'checks', '--plugin', 'my plugin')).json.run).toBe(
        ".hermit/bin/hermitd-run eval-workspace .hermit checks --plugin 'my plugin' && claude plugin eval checks --scaffold --ablation none --no-publish");
    } finally { wd.cleanup(); }
  });

  test('a channel of the lab has a reply stand-in to copy, and no case gets it unasked', async () => {
    const wd = project();
    try {
      const { json } = await build(wd.dir);
      expect(json.channels).toEqual([
        { source: 'plugin:discord:discord', mock: 'plugins/agent/reply-tools/plugin_discord_discord' },
        { source: 'plugin:team-chat:slack', mock: 'plugins/agent/reply-tools/plugin_team-chat_slack' },
      ]);
      for (const { mock } of json.channels) {
        expect(isChannelTool(CONFIG, `mcp__${path.basename(mock)}__reply`)).toBe(true);
        for (const file of ['_tools.json', 'reply.md']) expect(read(wd.dir, `agent-evals/${mock}/${file}`)).toBe(read(wd.dir, `${EVALS}/mocks/plugin_evalchannel_evalchannel/${file}`));
      }
      expect(fs.readdirSync(path.join(wd.dir, EVALS, 'mocks')).sort()).toEqual(['evalbilling', 'plugin_evalchannel_evalchannel']);
    } finally { wd.cleanup(); }
  });

  test('a rule for one chat leaves the agent\'s other known chats alone, as it does live', async () => {
    const wd = project();
    try {
      const [ruled, other, thread] = ['800000000000000001', '800000000000000002', '800000000000000003'];
      const at = '2026-01-01T00:00:00.000Z';
      fs.writeFileSync(path.join(wd.dir, '.hermit/state/channel-chats.json'), JSON.stringify({ discord: { chats: {
        [other]: { parent_id: null, guild_id: '1', type: 0, fetched_at: at }, [thread]: { parent_id: ruled, guild_id: '1', type: 11, fetched_at: at } } } }));
      await build(wd.dir);
      const seed = JSON.parse(read(wd.dir, `${AGENT}/seed/config.json`));
      const asks = (chat: string) => may(seed, accessPolicy(seed), { source: 'discord', conversation: `discord:${chat}`, chatId: chat, parent: cachedParentChat(path.join(wd.dir, AGENT, 'seed'), 'discord', chat),
        user: '900000000000000001', verified: '900000000000000001', alone: true }, 'agent:pause').allowed;
      expect([asks(ruled), asks(other), asks(thread)]).toEqual([false, true, false]);
    } finally { wd.cleanup(); }
  });

  test('env files stay behind, and reports stay out of Git where an older workspace has its own .gitignore', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'mine/.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(wd.dir, 'mine/server'));
      fs.writeFileSync(path.join(wd.dir, 'mine/.claude-plugin/plugin.json'), '{"name":"mine"}');
      fs.mkdirSync(path.join(wd.dir, 'agent-evals'));
      fs.writeFileSync(path.join(wd.dir, 'agent-evals/.gitignore'), 'plugins/\n');
      for (const file of ['.claude/skills/refund-policy/.env', 'mine/server/.env.local', 'mine/server/run.sh']) fs.writeFileSync(path.join(wd.dir, file), 'KEY=x\n');
      // A copy follows links, so another name for an env file would bring its content in.
      fs.mkdirSync(path.join(wd.dir, 'shared'));
      for (const file of ['.env', '.env.prod', 'plain.txt']) fs.writeFileSync(path.join(wd.dir, 'shared', file), 'KEY=x\n');
      fs.symlinkSync('.env', path.join(wd.dir, 'shared/inner.txt'));
      fs.symlinkSync(path.join(wd.dir, 'shared'), path.join(wd.dir, 'mine/linked'));
      fs.symlinkSync(path.join(wd.dir, 'shared/.env.prod'), path.join(wd.dir, 'mine/alias.txt'));
      fs.symlinkSync(path.join(wd.dir, 'shared/.env'), path.join(wd.dir, '.claude/skills/refund-policy/notes.txt'));
      await build(wd.dir, '--plugin', 'mine');
      const files = Object.keys(tree(path.join(wd.dir, 'agent-evals/plugins')));
      expect(files.filter(file => /(^|\/)\.env/.test(file))).toEqual([]);
      expect(files.filter(file => /(^|\/)(inner|alias|notes)\.txt$/.test(file))).toEqual([]);
      expect(files).toEqual(expect.arrayContaining(['mine/server/run.sh', 'mine/linked/plain.txt']));
      expect([read(wd.dir, 'agent-evals/.gitignore'), read(wd.dir, `${EVALS}/results/.gitignore`)]).toEqual(['plugins/\n', '*\n']);
    } finally { wd.cleanup(); }
  });

  test('a --plugin with a name the build needs stops it, so no case tests the wrong one', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'mine/.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(wd.dir, 'mine/.claude-plugin/plugin.json'), '{"name":"agent"}');
      const r = await run(wd.dir, ['--plugin', 'mine']);
      expect([r.exitCode, JSON.parse(r.stdout)]).toEqual([1, { error: 'plugin_name_taken:agent' }]);
    } finally { wd.cleanup(); }
  });

  test('a channel of the lab\'s own named evalchannel stops the build', async () => {
    const wd = project({ channels: { evalchannel: { allowed_users: ['kim'] } } });
    try {
      const r = await run(wd.dir);
      expect([r.exitCode, JSON.parse(r.stdout)]).toEqual([1, { error: 'channel_name_taken:evalchannel' }]);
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

  test('a plugins/ folder it did not make is left alone, and the run command stops there', async () => {
    const wd = project();
    try {
      fs.mkdirSync(path.join(wd.dir, 'plugins'));
      fs.writeFileSync(path.join(wd.dir, 'plugins', 'keep.txt'), 'mine');
      const { exitCode, json } = await build(wd.dir, '.');
      expect(exitCode).toBe(1);
      expect(json).toEqual({ error: 'plugins_not_generated:plugins' });
      expect(fs.readFileSync(path.join(wd.dir, 'plugins', 'keep.txt'), 'utf-8')).toBe('mine');
    } finally { wd.cleanup(); }
  });
});

describe('settings', () => {
  const asks = (config: any, user: string, action: string) => may(config, accessPolicy(config), { source: 'evalchannel', conversation: 'evalchannel:example-chat', chatId: 'example-chat', parent: { status: 'none' }, user, verified: user, alone: true }, action).allowed;

  test('the agent is told to deliver pages the way the lab chose', () => {
    const seed = (config: any) => seedConfig(config, '1').artifacts;
    expect([seed({ artifacts: { delivery: 'link', backend: 'pages', dashboard: true } }), seed({})]).toEqual([{ delivery: 'link', backend: 'pages' }, undefined]);
  });

  test('the example channel has the message format of the lab\'s own, unless they differ', () => {
    const format = (channels: any) => exampleConfig(seedConfig({ channels }, '1'), HOLD).config.channels.evalchannel.format;
    expect(format({ courier: { format: 'whatsapp' }, old: { enabled: false, format: 'irc' } })).toBe('whatsapp');
    expect(format({ telegram: {} })).toBe('telegram');
    expect(format({ courier: {} })).toBeUndefined();
    expect(format({ courier: { format: 'whatsapp' }, post: {} })).toBeUndefined();
  });

  test('each group has one invented person with that group\'s rights only', () => {
    const c = { chat_commands: { $access: 1 }, channels: { courier: { allowed_users: ['max'], operators: ['max'] } },
      groups: { finance: ['courier:max'], member: [], operator: ['courier:max'] }, grants: { mcp__erp__pay: ['finance'], mcp__erp__read: ['member'], mcp__erp__close: ['operators'] } };
    const seed = seedConfig(c, '1');
    const { config, people } = exampleConfig(seed, HOLD);
    const tools = ['mcp__erp__pay', 'mcp__erp__read', 'mcp__erp__close', HOLD];
    expect(Object.fromEntries(people.map(({ id }) => [id, tools.map(tool => asks(config, id, tool))]))).toEqual({
      'operator-1': [false, false, true, true], 'member-1': [false, false, false, false],
      'group-finance': [true, false, false, false], 'group-member': [false, true, false, false], 'group-operator': [false, false, false, false],
    });
    expect(seed).toMatchObject(c);
    expect(seed.channels.evalchannel).toBeUndefined();
  });

  test('the examples have an operator and a member even where the lab named nobody', () => {
    const { config } = exampleConfig(seedConfig({ channels: { discord: { allowed_users: [] } } }, '1'), HOLD);
    expect([asks(config, 'operator-1', HOLD), asks(config, 'member-1', HOLD)]).toEqual([true, false]);
  });
});
