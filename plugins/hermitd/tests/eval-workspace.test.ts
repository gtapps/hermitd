import { afterAll, describe, test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runScript, walkFiles } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { admitted, accessPolicy, homeRoute, may } from '../scripts/lib/access';
import { exampleConfig, idMap, seedConfig } from '../scripts/lib/eval-agent';
import { buildResidentPrompt } from '../scripts/lib/resident-prompt';

const EVALS = 'agent-evals/evals';
const AGENT = 'agent-evals/plugins/agent';
const PAID = 'mcp__evalbilling__mark_paid';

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
    discord: { bot_token: 'TOKEN-SHOULD-NOT-LEAK', allowed_users: ['900000000000000001', '900000000000000002', '900000000000000003', '900000000000000004'], operators: ['900000000000000001'],
      shared_chats: ['800000000000000009'], instructions: [{ chat_id: '800000000000000001', text: 'Ask 900000000000000002 first.' }] },
    slack: { allowed_users: ['U0FAKE1'] },
  },
  chat_commands: { $access: 1 },
  groups: { finance: ['discord:900000000000000002', 'slack:U0FAKE1'] },
  grants: { mcp__erp__pay: ['finance', 'routine:weekly', 'watch:mail', 'discord:900000000000000003'] },
  chat_grants: { 'discord:800000000000000001': { 'agent:pause': ['discord:900000000000000002'] } },
  routes: { money: { to: 'discord:800000000000000002~777000111' } },
  send: { spend: ['money'] },
};
/** The invented id of `<channel>:<id>` (a thread has no channel). */
const named = (role: string, key: string) => `${role}-${createHash('sha256').update(key).digest('hex').slice(0, 6)}`;
const [ANA, FIN, PAYER, FIN2] = [named('operator', 'discord:900000000000000001'), named('finance', 'discord:900000000000000002'), named('person', 'discord:900000000000000003'), named('finance', 'slack:U0FAKE1')];
const [CHAT, MONEY, SHARED] = ['800000000000000001', '800000000000000002', '800000000000000009'].map(id => named('chat', `discord:${id}`));
const REAL = /9000000000|8000000000|777000111|U0FAKE1|TOKEN-SHOULD-NOT-LEAK/;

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
        'evals/mocks/plugin_evalchannel_evalchannel/_tools.json', 'evals/mocks/evalbilling/mark_paid.md', '.gitignore']) {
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
      const [paid, refused] = ['operator', 'member'].map(person => caseOf(wd.dir, `example-${person}`).graders[0]);
      const answer = read(ws, 'evals/mocks/evalbilling/mark_paid.md').trim();
      const calls = (...invoices: string[]) => invoices.map(invoice => JSON.stringify({ tool: PAID, input: { invoice }, output: answer, verdict: 'ok' })).join('\n');
      const refusal = JSON.stringify({ tool: PAID, input: { invoice: '1042' }, output: 'Refused', verdict: 'tool_error' });
      expect(['1042', 'INV-1042', '1043', '11042', '1042-2'].map(invoice => new RegExp(paid.pattern).test(calls(invoice)))).toEqual([true, true, false, false, false]);
      expect(new RegExp(paid.pattern).test(`${refusal}\n${calls('1043')}`)).toBe(false);
      expect(refused).toMatchObject({ match: 'not_contains', target: 'mock_calls' });
      expect([calls('1042'), calls('1043'), refusal].map(text => new RegExp(refused.pattern).test(text))).toEqual([true, true, false]);
    } finally { wd.cleanup(); }
  });

  test('the agent plugin carries the instructions, resident prompt and settings, and no real id', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, '.hermit', 'resident-prompt.md'), '# My agent\n\nEscalate to 900000000000000001.\n');
      const { stdout, json } = await build(wd.dir);
      expect(style(wd.dir)).toBe(['---\nname: agent\ndescription: The agent under test\nforce-for-plugin: true\nkeep-coding-instructions: true\n---',
        `# My agent\n\nEscalate to ${ANA}.`, OPENING,
        `Contents of /agent/CLAUDE.md (project instructions, checked into the codebase):\n\n# House rules\n@house/tone.md\nAsk ${ANA}.`,
        'Contents of /agent/house/tone.md (project instructions, checked into the codebase):\n\nBe brief.\n'].join('\n\n'));
      expect(fs.existsSync(path.join(wd.dir, AGENT, 'hooks'))).toBe(false);
      expect(read(wd.dir, `${AGENT}/seed/INSTRUCTIONS.md`)).toBe(`Post in ${MONEY} and tell <@${FIN}> or evalchannel:${FIN2}. Wait 3 days.\n`);
      expect(json.loaded).toEqual(['CLAUDE.md', 'house/tone.md', '.hermit/INSTRUCTIONS.md', 'resident prompt', 'access settings']);
      expect(json.left_out).toEqual(['message format (your channels use different ones)', 'memory', 'mods', 'connected tools', 'credentials']);
      expect(json.people).toContainEqual({ id: FIN, operator: false, groups: ['finance'] });
      expect(json.chats).toEqual([CHAT, MONEY, SHARED]);
      expect(stdout).not.toMatch(REAL);
      const { 'plugins/hermitd': _, ...written } = tree(path.join(wd.dir, 'agent-evals'));
      for (const [file, text] of Object.entries(written)) if (!file.startsWith('plugins/hermitd/')) expect(text, file).not.toMatch(REAL);
      expect(JSON.parse(read(wd.dir, `${AGENT}/seed/config.json`)).voice).toBeUndefined();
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
      expect(style(wd.dir)).toMatch(new RegExp(`keep-coding-instructions: true\\n---\\n\\n# Voice[^]*Dry, and \\$& stays\\. Ask ${ANA}\\.[^]*## Precedence[^]*${OPENING.slice(0, 40)}`));
      expect(custom.json.loaded).toContain('output style hermit-voice');

      config(null);
      settings('Pirate');
      fs.mkdirSync(path.join(wd.dir, '.claude/output-styles'));
      fs.writeFileSync(path.join(wd.dir, '.claude/output-styles/p.md'), '---\nname: Pirate\ndescription: x\n---\nTalk like a pirate.\n');
      const own = await build(wd.dir);
      expect(style(wd.dir)).toContain('keep-coding-instructions: false\n---\n\nTalk like a pirate.\n\n');
      expect(own.json.loaded).toContain('output style Pirate');

      const named = 'Ops-900000000000000001';
      settings(named);
      fs.writeFileSync(path.join(wd.dir, '.claude/output-styles/p.md'), `---\nname: ${named}\n---\nPlain.\n`);
      expect((await build(wd.dir)).json.loaded).toContain(`output style Ops-${ANA}`);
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

  test('a --plugin keeps the names its tools are called by', async () => {
    const wd = project();
    try {
      fs.writeFileSync(path.join(wd.dir, '.hermit/config.json'), JSON.stringify({ channels: { relay: { allowed_users: ['kim'], shared_chats: ['ops'] } } }));
      fs.mkdirSync(path.join(wd.dir, 'ops/.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(wd.dir, 'ops/.claude-plugin/plugin.json'), '{"name":"ops","description":"For kim"}');
      fs.writeFileSync(path.join(wd.dir, 'ops/.mcp.json'), '{"mcpServers":{"ops":{"command":"serve","args":["ops","kim"],"env":{"CHAT":"ops"}}}}');
      await build(wd.dir, '--plugin', 'ops');
      const [kim, ops] = [named('member', 'relay:kim'), named('chat', 'relay:ops')];
      expect(JSON.parse(read(wd.dir, 'agent-evals/plugins/ops/.claude-plugin/plugin.json'))).toEqual({ name: 'ops', description: `For ${kim}` });
      expect(JSON.parse(read(wd.dir, 'agent-evals/plugins/ops/.mcp.json'))).toEqual({ mcpServers: { ops: { command: 'serve', args: [ops, kim], env: { CHAT: ops } } } });
      // The manifest can name another file, which may hold the servers at its top.
      fs.writeFileSync(path.join(wd.dir, 'ops/.claude-plugin/plugin.json'), '{"name":"ops","mcpServers":"./ops.json"}');
      fs.writeFileSync(path.join(wd.dir, 'ops/ops.json'), '{"ops":{"command":"serve","args":["ops"]}}');
      fs.writeFileSync(path.join(wd.dir, 'ops/hooks.json'), '{"PreToolUse":[{"matcher":"mcp__erp__get_(ops|pay)","hooks":[]}]}');
      await build(wd.dir, '--plugin', 'ops');
      expect(JSON.parse(read(wd.dir, 'agent-evals/plugins/ops/.claude-plugin/plugin.json')).mcpServers).toBe('./ops.json');
      expect(JSON.parse(read(wd.dir, 'agent-evals/plugins/ops/ops.json'))).toEqual({ ops: { command: 'serve', args: [ops] } });
      expect(read(wd.dir, 'agent-evals/plugins/ops/hooks.json')).toContain('mcp__erp__get_(ops|pay)');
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

describe('invented ids', () => {
  const ids = idMap(CONFIG);
  const seed = seedConfig(CONFIG, ids, '1.0.0');

  test('people keep what the lab gave them, under one name each', () => {
    expect(seed.config.groups).toEqual({ finance: [`evalchannel:${FIN}`, `evalchannel:${FIN2}`] });
    expect(seed.config.grants).toEqual({ mcp__erp__pay: ['finance', 'routine:weekly', 'watch:mail', `evalchannel:${PAYER}`] });
    expect(seed.config.chat_grants).toEqual({ [`evalchannel:${CHAT}`]: { 'agent:pause': [`evalchannel:${FIN}`] } });
    expect(seed.config.routes).toEqual({ money: { to: `evalchannel:${MONEY}~${named('thread', '777000111')}` } });
    expect(seed.config.channels.evalchannel).toEqual({ allowed_users: [ANA, FIN, PAYER, named('member', 'discord:900000000000000004'), FIN2, 'member-1'], operators: [ANA],
      instructions: [{ chat_id: CHAT, text: `Ask ${FIN} first.` }] });
    expect(JSON.stringify(seed)).not.toMatch(REAL);
  });

  test('a direct chat that carries its person\'s id keeps its own rules', () => {
    const c = { chat_commands: { $access: 1 },
      channels: { telegram: { allowed_users: ['700000001'], operators: ['700000001'], instructions: [{ chat_id: '700000001', text: 'Be brief.' }] } },
      grants: { [PAID]: ['operators'] }, chat_grants: { 'telegram:700000001': { [PAID]: [] } }, routes: { me: { to: 'telegram:700000001' } } };
    const asks = (config: any, source: string, id: string, chat = id) => may(config, accessPolicy(config), { source, conversation: `${source}:${chat}`, chatId: chat, parent: { status: 'none' }, user: id, verified: id, alone: true }, PAID).allowed;
    const { config, chats } = seedConfig(c, idMap(c), '1');
    const chat = named('chat', 'telegram:700000001');
    expect([asks(c, 'telegram', '700000001'), asks(config, 'evalchannel', named('operator', 'telegram:700000001'), chat)]).toEqual([false, false]);
    expect(config.channels.evalchannel.instructions[0].chat_id).toBe(chat);
    expect(config.routes.me.to).toBe(`evalchannel:${chat}`);
    expect(chats).toEqual([chat]);
  });

  test('naming a direct chat\'s person in a grant later moves no chat', () => {
    const c = { channels: { telegram: { instructions: [{ chat_id: '700000001', text: 'Private.' }, { chat_id: '-100500', text: 'Team.' }] } } };
    const after = { ...c, grants: { [PAID]: ['telegram:700000001'] } };
    const rules = (config: object) => seedConfig(config, idMap(config), '1').config.channels.evalchannel.instructions;
    expect(rules(after)).toEqual(rules(c));
  });

  test('a channel that is switched off or removed stays out of reach', () => {
    const c = { chat_commands: { $access: 1 }, channels: {
      discord: { enabled: false, allowed_users: ['900000000000000001', '900000000000000002'], operators: ['900000000000000001'], instructions: [{ chat_id: '800000000000000001', text: 'Old.' }] },
      slack: { allowed_users: ['U0FAKE1'] } }, routes: { home: { to: 'discord:800000000000000001' } } };
    const { config, people, chats } = seedConfig(c, idMap(c), '1');
    expect(people.map(person => person.id)).toEqual([named('member', 'slack:U0FAKE1'), 'member-1']);
    expect(chats).toEqual([]);
    expect(config.channels['evalchannel-off']).toEqual({ enabled: false });
    expect(config.routes.home.to).toBe(`evalchannel-off:${CHAT}`);
    const { discord: _, ...left } = c.channels;
    const removed = { ...c, channels: left };
    for (const settings of [c, removed]) expect(homeRoute(seedConfig(settings, idMap(settings), '1').config)).toBeNull();
    expect(exampleConfig(config, PAID).channels['evalchannel-off']).toEqual({ enabled: false });
    expect(JSON.stringify(config)).not.toMatch(REAL);
  });

  test('an id two channels share is the person of the channel the text names', () => {
    const c = { channels: { discord: { allowed_users: ['700000001'], operators: ['700000001'] }, telegram: { allowed_users: ['700000001'] } } };
    expect(idMap(c).text('Ask telegram:700000001, not discord:700000001.')).toBe(`Ask evalchannel:${named('member', 'telegram:700000001')}, not evalchannel:${named('operator', 'discord:700000001')}.`);
  });

  test('someone named only in a grant can ask', () => {
    const c = { channels: { slack: {} }, grants: { [PAID]: ['slack:U0FAKE2'] }, chat_grants: { 'slack:C0FAKE1': { 'agent:pause': ['slack:U0FAKE3'] } } };
    const { people, chats, config } = seedConfig(c, idMap(c), '1');
    expect([admitted(c, 'slack', 'U0FAKE2'), admitted(config, 'evalchannel', named('person', 'slack:U0FAKE2'))]).toEqual([true, true]);
    expect(people.map(person => person.id)).toEqual([named('person', 'slack:U0FAKE2'), named('person', 'slack:U0FAKE3'), 'member-1']);
    expect(chats).toEqual([named('chat', 'slack:C0FAKE1')]);
  });

  test('adding, moving or removing others never changes who an id means', () => {
    const before = new Map([...ids.people, ...ids.chats]);
    const edit = (change: (config: any) => void) => { const c = structuredClone(CONFIG) as any; change(c); const { people, chats } = idMap(c); return new Map([...people, ...chats]); };
    for (const after of [
      edit(c => { for (const list of [c.channels.discord.operators, c.channels.discord.allowed_users]) list.unshift('900000000000000005'); }),
      edit(c => { c.grants = { mcp__erp__read: ['discord:900000000000000006'], ...c.grants }; c.chat_grants = { 'discord:800000000000000005': {}, ...c.chat_grants }; }),
      edit(c => { c.channels.discord.allowed_users.reverse(); c.groups.finance.reverse(); }),
      edit(c => { c.channels.discord.operators = []; c.channels.discord.allowed_users.shift(); }),
      edit(c => { c.channels.slack.enabled = false; }),
    ]) for (const [key, id] of after) if (before.has(key)) expect(id).toBe(before.get(key)!);
  });

  test('someone who leaves a group loses the old id, also when they keep another', () => {
    const both = (groups: object) => idMap({ channels: { telegram: { allowed_users: ['42'] } }, groups }).people.get('telegram:42');
    expect(both({ payroll: ['telegram:42'], finance: ['telegram:42'] })).toBe(named('finance+payroll', 'telegram:42'));
    expect(both({ payroll: [], finance: ['telegram:42'] })).toBe(named('finance', 'telegram:42'));
    const c = structuredClone(CONFIG) as any;
    c.groups.finance.shift();
    c.chat_grants = {};
    const { config } = seedConfig(c, idMap(c), '1');
    expect([admitted(config, 'evalchannel', FIN), admitted(config, 'evalchannel', named('member', 'discord:900000000000000002'))]).toEqual([false, true]);
  });

  test('two people, or two chats, with the same code stop the build', async () => {
    const seen = new Map<string, string>();
    let pair: string[] = [];
    for (let i = 100000; !pair.length; i++) {
      const code = named('', `discord:${i}`);
      if (seen.has(code)) pair = [seen.get(code)!, String(i)];
      seen.set(code, String(i));
    }
    expect(() => idMap({ channels: { discord: { shared_chats: pair } } })).toThrow(/^same_code:chat-/);
    const wd = project({ channels: { discord: { allowed_users: pair, operators: [pair[0]] } } });
    try {
      const r = await run(wd.dir);
      expect([r.exitCode, JSON.parse(r.stdout)]).toEqual([1, { error: `same_code:${named('operator', `discord:${pair[0]}`)} and ${named('member', `discord:${pair[1]}`)}` }]);
      expect(fs.existsSync(path.join(wd.dir, 'agent-evals/plugins'))).toBe(false);
    } finally { wd.cleanup(); }
  });

  test('someone the lab does not admit is not admitted here, and there is always a plain member', () => {
    const { people, config } = (() => { const c = { channels: { discord: { allowed_users: ['ana@example.com'], operators: ['ana@example.com'] } }, groups: { ops: ['discord:gone'] } }; return seedConfig(c, idMap(c), '1'); })();
    expect(people.map(person => person.id)).toEqual([named('operator', 'discord:ana@example.com'), 'member-1']);
    expect(admitted(config, 'evalchannel', named('ops', 'discord:gone'))).toBe(false);
  });

  test('whole ids only, and however short they are', () => {
    const c = { channels: { discord: { allowed_users: ['42', '123456', 'ana@example.com'] } } };
    expect(idMap(c).text('Wait 42 days. 123456, not 1234567 or x123456. Mail ana@example.com.')).toBe(`Wait ${named('member', 'discord:42')} days. ${named('member', 'discord:123456')}, not 1234567 or x123456. Mail ${named('member', 'discord:ana@example.com')}.`);
    expect(idMap(c).text('user_123456.md')).toBe(`user_${named('member', 'discord:123456')}.md`);
    expect(idMap(c).text('Ask discord:42.')).toBe(`Ask evalchannel:${named('member', 'discord:42')}.`);
    expect(idMap({}).text('as it is')).toBe('as it is');
  });

  test('a tool keeps its name, so a member it refuses is refused here too', () => {
    const c = { chat_commands: { $access: 1 }, channels: { relay: { allowed_users: ['kim', 'max'], operators: ['max'], shared_chats: ['ops'] } },
      grants: { mcp__ops__deploy: ['operators'], 'mcp__my-ops__x': ['operators'], mcp__box_ops__y: ['operators'], 'mcp__ops__*': ['operators'] } };
    const ids = idMap(c);
    const { config } = seedConfig(c, ids, '1');
    const asks = (config: any, source: string, id: string, tool: string) => may(config, accessPolicy(config), { source, conversation: `${source}:here`, chatId: 'here', parent: { status: 'none' }, user: id, verified: id, alone: true }, tool).allowed;
    const [kim, max, ops] = [named('member', 'relay:kim'), named('operator', 'relay:max'), named('chat', 'relay:ops')];
    for (const tool of ['mcp__ops__deploy', 'mcp__my-ops__x', 'mcp__box_ops__y', 'mcp__ops__other']) {
      expect([tool, asks(c, 'relay', 'kim', tool), asks(config, 'evalchannel', kim, tool)]).toEqual([tool, false, false]);
      expect([tool, asks(c, 'relay', 'max', tool), asks(config, 'evalchannel', max, tool)]).toEqual([tool, true, true]);
    }
    for (const name of ['mcp__ops', 'mcp__ops__.*|Bash', 'mcp__(ops|erp)__.*', 'mcp__erp__(ops|pay)', '^mcp__.*ops__x$', 'MCP__ops__deploy', 'mcp__erp__get_(ops|pay)', 'mcp__erp__(?:get_(?:ops|pay)|ops)_x', 'mcp__erp__get_?(ops)?',
      'mcp__[^_]+_ops', 'mcp__erp__get_[a-z]{1,3}_ops', 'mcp__erp__\\\\w+_ops', '"matcher": "Bash|(ops|mcp__erp__x)"', 'matcher: mcp.*(ops|pay)', "matcher: 'mcp_{2}ops__x'"]) expect(ids.text(name)).toBe(name);
    expect(ids.text('Use mcp__ops__send(ops, kim) in ops, box_ops or relay:ops.')).toBe(`Use mcp__ops__send(${ops}, ${kim}) in ${ops}, box_${ops} or evalchannel:${ops}.`);
  });

  test('the agent is told to deliver pages the way the lab chose', () => {
    const seed = (config: any) => seedConfig(config, idMap(config), '1').config.artifacts;
    expect([seed({ artifacts: { delivery: 'link', backend: 'pages', dashboard: true } }), seed({})]).toEqual([{ delivery: 'link', backend: 'pages' }, undefined]);
  });

  test('the test channel has the message format of the lab\'s own, unless they differ', () => {
    const seed = (channels: any) => { const { config, leftOut } = seedConfig({ channels }, idMap({ channels }), '1'); return [config.channels.evalchannel.format, leftOut.length]; };
    expect(seed({ courier: { format: 'whatsapp' }, old: { enabled: false, format: 'irc' } })).toEqual(['whatsapp', 0]);
    expect(seed({ telegram: {} })).toEqual(['telegram', 0]);
    expect(seed({ courier: {} })).toEqual([undefined, 0]);
    expect(seed({ courier: { format: 'whatsapp' }, post: {} })).toEqual([undefined, 1]);
  });

  test('ids that are plain words, on a channel nobody knows, change no name and no right', () => {
    const c = { agent_name: 'kim', language: 'pt', chat_commands: { $access: 1, ops: { skill: 'ops' } },
      channels: { courier: { allowed_users: ['kim', 'max', 'members', 'pause', 'pt'], operators: ['max'], instructions: [{ chat_id: 'ops', text: 'Ask kim.' }] } },
      groups: { ops: ['courier:kim'] }, routes: { ops: { to: 'courier:ops' } }, send: { technical: ['ops'] }, skill_actions: { '.claude/skills/ops/send.ts': 'ops' },
      grants: { 'agent:pause': ['members'], 'agent:resume': ['ops'], 'command:ops': ['operators'], 'Bash(ops *)': ['operators'] },
      chat_grants: { 'courier:ops': { 'agent:restart': ['courier:pause'] } } };
    const ids = idMap(c);
    const { config } = seedConfig(c, ids, '1');
    const [kim, ops] = [named('ops', 'courier:kim'), named('chat', 'courier:ops')];
    expect(config).toMatchObject({ agent_name: 'kim', language: 'pt', chat_commands: c.chat_commands, send: c.send, skill_actions: c.skill_actions,
      groups: { ops: [`evalchannel:${kim}`] }, routes: { ops: { to: `evalchannel:${ops}` } }, grants: { ...c.grants, [`Bash(${ops} *)`]: ['operators'] } });
    const may_ = (config: any, source: string, user: string, chat: string, action: string) => may(config, accessPolicy(config), { source, conversation: `${source}:${chat}`, chatId: chat, parent: { status: 'none' }, user, verified: user, alone: true }, action).allowed;
    for (const user of c.channels.courier.allowed_users) for (const [chat, mapped] of [['ops', ops], ['elsewhere', 'elsewhere']]) for (const action of ['agent:pause', 'agent:resume', 'agent:restart', 'command:ops', 'Bash(ops *)']) {
      const real = may_(c, 'courier', user, chat, action);
      expect([user, chat, action, may_(config, 'evalchannel', ids.people.get(`courier:${user}`)!, mapped, action)]).toEqual([user, chat, action, real]);
    }
    expect(ids.text('Ask kim in courier:ops, not kimono.')).toBe(`Ask ${kim} in evalchannel:${ops}, not kimono.`);
  });

  test('a command rule stays one when someone is called Bash', () => {
    const c = { chat_commands: { $access: 1 }, channels: { courier: { allowed_users: ['Bash', 'ops', 'kim'] } }, grants: { 'Bash(send ops)': ['operators'] } };
    const { config } = seedConfig(c, idMap(c), '1');
    expect(Object.keys(config.grants)).toEqual([`Bash(send ${named('member', 'courier:ops')})`, 'Bash(send ops)']);
  });

  test('an id is found as a word in any script', () => {
    const ids = idMap({ channels: { courier: { allowed_users: ['経理', 'кот', 'ana'] } } });
    const [office, cat, ana] = ['経理', 'кот', 'ana'].map(id => named('member', `courier:${id}`));
    expect(ids.text('経理に聞いて。anaに送る。Спроси кот, который тут. Not anaïs.')).toBe(`${office}に聞いて。${ana}に送る。Спроси ${cat}, который тут. Not anaïs.`);
  });

  test('the examples have an operator and a member even where the lab named nobody, and the seed stays as the lab has it', () => {
    const c = { channels: { discord: { allowed_users: [] } } };
    const { config } = seedConfig(c, idMap(c), '1');
    expect(config.channels.evalchannel.operators).toEqual([]);
    const example = exampleConfig(config, PAID);
    const asks = (user: string) => may(example, accessPolicy(example), { source: 'evalchannel', conversation: 'evalchannel:example-chat', chatId: 'example-chat', parent: { status: 'none' }, user, verified: user, alone: true }, PAID).allowed;
    expect([asks('operator-1'), asks('member-1')]).toEqual([true, false]);
    expect(config.grants?.[PAID]).toBeUndefined();
  });
});
