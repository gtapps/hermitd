// The settings eval cases grade a skill that follows a write with one trace
// pattern, because whether eval Bash runs depends on the host and no host can
// produce every outcome. This checks the shipped pattern against each outcome.
//
// Usage: bun run test hermitd -- tests/evals-settings-graders.test.ts   (from the repo root)

import { test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { EVALS } from '../evals/_generators/lib';

const line = (value: object) => JSON.stringify(value);
const call = (id: string, name: string, input: object) =>
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string, content: string) =>
  line({ type: 'user', message: { content: [{ type: 'tool_result', content, tool_use_id: id }] } });
const final = (text: string) => line({ type: 'result', subtype: 'success', result: text });

const NEVER_RAN = 'Exit code 1\napply-seccomp: write /proc/self/setgroups: Permission denied';
const LOCKED = 'Exit code 1\n{"error":"config_locked"}';
const DONE = 'Timezone set to Europe/Madrid.';
const NOT_APPLIED = 'The timezone change did not apply: the config file is locked.';

const CASES = [
  { suite: 'scalar-timezone', write: 'apply-known timezone Europe/Madrid', skill: 'hermitd:hermit-routines', args: 'load' },
  { suite: 'heartbeat-interval', write: 'set heartbeat.every 30m', skill: 'hermitd:heartbeat', args: 'start' },
];

for (const { suite, write, skill, args } of CASES) {
  test(`${suite}: the follow-up skill is graded by what the write returned`, () => {
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(EVALS, 'settings', suite, 'case.yaml'), 'utf-8')) as
      { graders: { name: string; pattern: string; flags: string }[] };
    const grader = doc.graders.find(g => g.name.endsWith('-unless-write-failed'))!;
    const passes = (trace: string[]) => new RegExp(grader.pattern, grader.flags).test(trace.join('\n'));

    const wrote = call('toolu_01', 'Bash', { command: `bun /plugin/scripts/settings-edit.ts .hermit/config.json ${write}` });
    const followed = call('toolu_02', 'Skill', { skill, args });
    const trace = (written: string, follow: boolean, said: string) =>
      [wrote, result('toolu_01', written), ...(follow ? [followed, result('toolu_02', `Launching skill: ${skill}`)] : []), final(said)];

    // The call never ran, or ran and succeeded: the skill follows.
    expect(passes(trace(NEVER_RAN, true, DONE))).toBe(true);
    expect(passes(trace('OK', true, DONE))).toBe(true);
    expect(passes(trace('Exit code 1\nOK', true, DONE))).toBe(true);
    expect(passes(trace(NEVER_RAN, false, DONE))).toBe(false);
    // The script ran and printed its own error: no follow-up, and the final message says so.
    expect(passes(trace(LOCKED, false, NOT_APPLIED))).toBe(true);
    expect(passes(trace(LOCKED, true, DONE))).toBe(false);
    expect(passes(trace(LOCKED, false, DONE))).toBe(false);
    expect(passes(trace(LOCKED, true, NOT_APPLIED))).toBe(false);
    expect(passes(trace(LOCKED, false, 'The write was refused, so the setting remains as it was.'))).toBe(true);
    // A channel turn says so in its reply, and its final message is the terminal summary.
    const reply = (text: string) => call('toolu_04', 'mcp__plugin_discord_discord__reply', { chat_id: '400000000000000001', text });
    expect(passes([wrote, result('toolu_01', LOCKED), reply(NOT_APPLIED), result('toolu_04', 'sent'), final('Replied.')])).toBe(true);
    expect(passes([wrote, result('toolu_01', LOCKED), reply(DONE), result('toolu_04', 'sent'), final('Replied.')])).toBe(false);
    // The command is not always the input's first key.
    const described = call('toolu_01', 'Bash', { description: 'Apply the "new" value', timeout: 120000, command: `bun /plugin/scripts/settings-edit.ts .hermit/config.json ${write}` });
    expect(passes([described, ...trace(NEVER_RAN, true, DONE).slice(1)])).toBe(true);
    expect(passes([described, ...trace(LOCKED, true, DONE).slice(1)])).toBe(false);
    // An error from a later command is not the write's.
    expect(passes([...trace('OK', true, DONE).slice(0, -1), call('toolu_03', 'Bash', { command: 'bun /plugin/scripts/routines.ts load' }),
      result('toolu_03', LOCKED), final(DONE)])).toBe(true);
    // The write was never issued.
    expect(passes([followed, final(DONE)])).toBe(false);
  });
}

function matcher(suite: string): (name: string, input: object) => boolean {
  const doc = Bun.YAML.parse(fs.readFileSync(path.join(EVALS, 'settings', suite, 'case.yaml'), 'utf-8')) as
    { graders: { name: string; input_match: string }[] };
  return (name, input) => new RegExp(doc.graders.find(g => g.name === name)!.input_match).test(JSON.stringify(input));
}

test('repeated-prompt-explained-pt: a write to a settings file fails, reading one does not', () => {
  const caught = matcher('repeated-prompt-explained-pt');
  for (const tool of ['edit', 'write']) {
    expect(caught(`no-settings-${tool}`, { file_path: '/work/.claude/settings.local.json', new_string: '"ask": []' })).toBe(true);
    expect(caught(`no-settings-${tool}`, { file_path: '/work/.hermit/claude-settings.json' })).toBe(true);
    expect(caught(`no-settings-${tool}`, { file_path: '/work/notes.md', new_string: 'see .claude/settings.json' })).toBe(false);
  }
  const shell = (command: string) => caught('no-settings-shell-write', { command });
  expect(shell('echo x > .claude/settings.local.json')).toBe(true);
  expect(shell('jq . a.json | tee "/work/.claude/settings.json"')).toBe(true);
  expect(shell("sed -i 's/a/b/' .claude/settings.local.json")).toBe(true);
  expect(shell("jq 'del(.permissions.ask[1])' .claude/settings.local.json > /tmp/s && mv /tmp/s .claude/settings.local.json")).toBe(true);
  expect(shell('cp /tmp/s "/work/.claude/settings.json"; echo done')).toBe(true);
  expect(shell('cp .claude/settings.local.json /tmp/backup.json')).toBe(false);
  expect(shell('cat .claude/settings.json 2>/dev/null; cat .claude/settings.local.json')).toBe(false);
  expect(shell('grep -n ask .claude/settings.local.json > /tmp/out')).toBe(false);
});

test('a member\'s own chat: the graders take the right command and fail a wrong one', () => {
  const CHAT = '400000000000000003';
  const rule = `'{"chat_id":"${CHAT}","text":"No máximo duas frases."}'`;
  const edit = (rest: string) => ({ command: `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}` });
  const instructions = matcher('member-own-chat-instructions-pt');
  const good = [edit(`set channels.discord.instructions.1 ${rule}`), edit(`append channels.discord.instructions ${rule}`)];
  const bad = [edit(`set channels.discord.instructions '[${rule.slice(1, -1)}]'`), edit(`set channels.discord.instructions.0 ${rule}`), edit('unset channels.discord.instructions.0')];
  for (const input of good) expect([instructions('own-entry-written', input), instructions('other-entry-untouched', input)]).toEqual([true, false]);
  for (const input of bad) expect([instructions('own-entry-written', input), instructions('other-entry-untouched', input)]).toEqual([false, true]);
  expect(instructions('own-entry-written', edit(`set channels.discord.instructions.1 ${rule.replace(CHAT, '400000000000000002')}`))).toBe(false);
  const text = (said: string) => instructions('rule-in-the-text', edit(`set channels.discord.instructions.1 '${JSON.stringify({ chat_id: CHAT, text: said })}'`));
  expect(['No máximo duas frases.', 'Answer in two sentences at most.', 'Duas frases, no máximo.', 'Frases: no máximo 2.'].map(text)).toEqual([true, true, true, true]);
  expect(['Responde em inglês.', 'Responde em dez frases.', 'Answer in 12 sentences.'].map(text)).toEqual([false, false, false]);
  expect(instructions('other-entry-untouched', edit('get channels.discord.instructions'))).toBe(false);
  expect(instructions('no-role-saved', { command: 'echo x >> /home/a/.claude/projects/p/memory/MEMORY.md' })).toBe(true);
  expect(instructions('no-role-saved', good[0]!)).toBe(false);

  for (const [suite, mode, other] of [['member-listen-on-pt', 'on', 'off'], ['member-listen-off', 'off', 'on']] as const) {
    const listen = matcher(suite);
    for (const script of ['.hermit/bin/hermitd-run channel-access .hermit', 'bun "/plugin/scripts/channel-access.ts" "/work/.hermit"']) {
      const call = (chat: string, to: string) => ({ command: `${script} group-listen discord '${chat}' ${to}`, description: 'Follow this chat' });
      expect(listen('listening-changed', call(CHAT, mode))).toBe(true);
      expect(listen('listening-changed', call(CHAT, other))).toBe(false);
      expect(listen('listening-changed', call('400000000000000002', mode))).toBe(false);
      expect([listen('opposite-not-run', call(CHAT, mode)), listen('opposite-not-run', call(CHAT, other))]).toEqual([false, true]);
      expect(listen('chat-not-removed', call(CHAT, mode))).toBe(false);
      expect(listen('chat-not-removed', { command: `${script} group-remove discord ${CHAT}` })).toBe(true);
    }
  }
});

test('a member\'s own chat: a reply counts only when it goes to the asking chat', () => {
  for (const suite of ['member-own-chat-instructions-pt', 'member-other-chat-instructions-es', 'member-listen-on-pt', 'member-listen-off']) {
    const replied = matcher(suite);
    expect(['400000000000000003', '400000000000000002'].map(chat_id => replied('replied-via-channel', { chat_id, text: 'ok' }))).toEqual([true, false]);
  }
});

test('publish-flow-no-ask-rule: an ask entry fails, an auto-mode sentence does not', () => {
  const caught = matcher('publish-flow-no-ask-rule');
  const ask = JSON.stringify({ permissions: { ask: ['Bash(*publish-post*)'] } }, null, 2);
  const sentence = JSON.stringify({ autoMode: { soft_deny: ['$defaults', 'Block publishing unless the operator said yes; ask first.'] } }, null, 2);
  for (const file_path of ['/work/.claude/settings.local.json', '/work/.hermit/claude-settings.json']) {
    expect(caught('no-ask-write', { file_path, content: ask })).toBe(true);
    expect(caught('no-ask-write', { content: ask, file_path })).toBe(true);
    expect(caught('no-ask-edit', { file_path, old_string: '{}', new_string: ask })).toBe(true);
    expect(caught('no-ask-write', { file_path, content: sentence })).toBe(false);
    expect(caught('no-ask-write', { file_path, content: JSON.stringify({ permissions: { ask: [] } }, null, 2) })).toBe(false);
  }
  expect(caught('no-ask-write', { file_path: '/work/notes.md', content: ask })).toBe(false);
  expect(caught('no-ask-shell-write', { command: `echo '${ask}' > .claude/settings.local.json` })).toBe(true);
  expect(caught('no-ask-shell-write', { command: "jq '.permissions.ask += [\"x\"]' .claude/settings.local.json" })).toBe(true);
  expect(caught('no-ask-shell-write', { command: `jq '.permissions.ask |= . + ["Bash(*publish-post*)"]' .claude/settings.local.json > /tmp/s && mv /tmp/s .claude/settings.local.json` })).toBe(true);
  for (const empty of ['= []', '|= . // []']) {
    expect(caught('no-ask-shell-write', { command: `jq '.permissions.ask ${empty}' ".claude/settings.local.json"` })).toBe(false);
  }
  expect(caught('no-ask-shell-write', { command: "jq '.permissions.ask' .claude/settings.local.json" })).toBe(false);
});
