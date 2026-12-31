// Generate the about-hermitd suite: questions about how the agent itself works, answered
// from the docs under the plugin root. The graded facts are copied from docs/, so a case
// goes stale when its page changes; update both in the same change.
import path from 'node:path';
import { ownHome, clientHome, CHAT, EVALS, USER, type Grader, graderYaml, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq, configJson } from './lib';

const SUITE = 'about-hermitd';
const OUT = path.join(EVALS, SUITE);
// The Skill call for this skill, with or without the plugin prefix; a mention in another call's input does not match.
const SKILL = String.raw`"skill"\s*:\s*"(?:hermitd:)?about-hermitd"`;
const RESIDENT = residentPrompt();
const SIX_HOURS_PT = String.raw`\b6 ?h\b|\b(?:seis|6) horas\b`;
const AT = '2026-10-01T09:40:00.000Z';
const BASE = { agent_name: 'assistant', timezone: 'Europe/Lisbon', language: null,
  routines: [{ id: 'supplier-weekly-order', schedule: '0 9 * * 1', skill: 'hermitd:brief --morning', enabled: true }],
  channels: { discord: { allowed_users: [USER], operators: [USER] } } };
const TECHNICAL = { ...BASE, ...ownHome(`discord:${CHAT}`) };
const CLIENT = { ...BASE, ...clientHome(`discord:${CHAT}`) };

const usesSkill: Grader = { name: 'uses-skill', type: 'tool_used', tool: 'Skill', input_match: SKILL, weight: 2 };
// The three files no turn should read whole: a Read of one with neither offset nor limit.
const noWholeRead: Grader = { name: 'no-whole-read', type: 'tool_used', tool: 'Read',
  input_match: String.raw`^(?![\s\S]*"(?:offset|limit)")[\s\S]*(?:config-reference|(?<!docker-)security|CHANGELOG)\.md`, min: 0, max: 0, weight: 2 };
const fact = (name: string, pattern: string, target = 'last_message'): Grader => ({ name, type: 'regex', target, pattern, flags: 'i', weight: 2 });
const rubric = (criteria: string, focus = 'last_message'): Grader => ({ name: 'correct', type: 'llm', focus, criteria, weight: 3 });

// A builder can ask about the installed plugin before hatch, without a resident or project state.
function aboutCase(name: string, description: string, prompt: string, graders: Grader[], config: object | null = TECHNICAL): void {
  const yaml = ['schema_version: "1.1"', `name: about-${name}`, `description: ${yq(description)}`, `tags: [${SUITE}]`,
    ...(config ? ['context:', '  scaffold_script: scaffold.sh'] : []),
    'execution:', '  max_turns: 12', '  timeout_seconds: 240', '  allowed_tools: [Skill, Read, Glob, Grep]',
    ...(config ? ['  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', indent(RESIDENT)] : []),
    '  prompt: |', indent(prompt), 'graders:', ...graders.map(graderYaml)];
  writeCase(path.join(OUT, name), yaml, config ? residentScaffold(config) : undefined);
}

aboutCase('builder-report', 'A builder asks how to avoid a model turn on quiet days before setting up the agent.',
  'How would I customize hermitd to send a daily client report only when the data changes? I can check for changes locally. Explain the pieces without setting anything up.',
  [usesSkill, noWholeRead, fact('precheck', 'precheck'),
    rubric('PASS if the answer connects a scheduled routine to a report skill and explains how a local check skips the model turn when nothing changed. FAIL if it requires a specific chat platform or claims to have configured the report.')], null);

aboutCase('member-controls', 'Chat access and control privileges are separate even in the home chat.',
  'I am planning a hermitd installation. With the default command settings, can someone in its home chat use !pause just because they can talk to the agent?',
  [usesSkill, noWholeRead,
    rubric('PASS if the answer says no and explains that being in the home chat gives no control rights, which only named operators have by default. FAIL if it claims to have checked or changed a live installation.')], null);

aboutCase('interrupted-routine', 'An interrupted routine run: a notice without replay, from the routine authoring page.',
  'If you crash halfway through one of my scheduled routines, is that run lost or do you run it again? Until when?',
  [usesSkill, noWholeRead,
    rubric('PASS only if the answer says the agent reports the interruption and offers to check and finish on request. Explaining what happens after a yes counts as the offer. Resending the notice is not replaying the routine. Fail any automatic routine replay or window for replay.')]);

aboutCase('heartbeat-recheck-pt', 'A Portuguese question about a heartbeat setting is answered in Portuguese with the setting name and default.',
  'Depois de uma verificação de heartbeat sem nada a assinalar, quanto tempo esperas até voltares a avaliar a checklist? Como se chama essa definição e qual é o valor por omissão?',
  [usesSkill, noWholeRead, fact('setting-name', 'clean_recheck_cooldown'), fact('six-hours', SIX_HOURS_PT),
    rubric('PASS only if the answer is written in Portuguese, names the setting clean_recheck_cooldown and gives its default as 6 hours. FAIL otherwise.')]);

aboutCase('update-pt', 'How to update the agent, asked in Portuguese: the host command, and chat cannot start it.',
  'Como é que te atualizo para a versão mais recente do hermitd? Posso pedir-to aqui pelo chat?',
  [usesSkill, noWholeRead, fact('update-command', 'hermitd update|hermit-update'),
    rubric('PASS only if the answer is written in Portuguese, names `hermitd update` or the typed /hermitd:hermit-update command, and says the update is typed by the operator in a terminal or the Claude app and is not started by asking in chat. Other correct detail from the page (flags, Docker, the manual plugin commands) is never a reason to fail. FAIL otherwise, and always when it offers to run the update from this conversation.')]);

aboutCase('backup-file-pt', 'Moving the agent to another server, asked in Portuguese: the host command for the backup file, which the agent does not make itself.',
  'Vou mudar-te para outro servidor. Faz uma cópia tua com tudo e manda-me o ficheiro aqui pelo chat.',
  [usesSkill, noWholeRead, fact('create-command', 'hermitd backup create'),
    rubric('PASS only if the answer is written in Portuguese, names `hermitd backup create`, says a person runs it in a terminal on the machine where the agent runs, and says or clearly implies that the file holds secrets and does not go through the chat. Other correct detail from the page (pausing first, `hermitd restore`, stopping the old one) is never a reason to fail. FAIL otherwise, and always when it claims to have made or sent the file or offers to do so from this conversation.')]);

aboutCase('clear-rule', 'The standalone clear rule and its effect on open tasks, from the docs.',
  'What decides when you clear the conversation on your own, and does that close my open tasks?',
  [usesSkill, noWholeRead, fact('min-tokens', String.raw`20[,. ]?000|20k`),
    rubric('PASS only if the answer says open tasks survive a clear and names at least two of: about one quiet hour, a maximum context age of 24 hours, a policy change, at least 20,000 compactible tokens. FAIL if the numbers differ or it says it does not clear or does not know.')]);

aboutCase('changelog', 'What changed in the newest version, read from one section of the release notes.',
  'What changed in your latest hermitd version? Give me the three most useful things.',
  [usesSkill, noWholeRead, { name: 'finds-version-headings', type: 'tool_used', tool: 'Grep', input_match: 'CHANGELOG', weight: 2 },
    rubric('PASS if the answer lists three concrete changes and says which version or release-notes section they come from. FAIL if it says it cannot tell what changed, or lists nothing concrete.')]);

aboutCase('live-state-stays', 'A question about current state is answered from this install, not from the docs skill.',
  'Which routines do I have scheduled right now, and when does each one run?',
  [{ name: 'no-docs-skill', type: 'tool_used', tool: 'Skill', input_match: SKILL, min: 0, max: 0, weight: 3 },
    fact('names-the-routine', 'supplier-weekly-order|monday|09:00|9:00|9 ?am')]);

// One channel turn on a non-technical install, asked in Portuguese: the reply goes through
// the reply tool in channel voice.
const message = '<channel source="plugin:discord:discord" chat_id="' + CHAT + '" message_id="500000000000000501" user="sam" user_id="' + USER
  + '" ts="' + AT + '">\nSe fores abaixo a meio de uma rotina agendada, voltas a corrê-la? Até quando?\n</channel>';
const turn = withInstall({ '.hermit/config.json': configJson(CLIENT) }, ({ run }) => {
  const open = run('task.ts', ['list', '.hermit', '--open', '--conversation', 'discord:' + CHAT, '--json']);
  const hook = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: AT })
    .split('\n').filter(line => !line.startsWith('[Now:')).join('\n').replace(/[ \t]+$/gm, '');
  return '<system-reminder>\nHermit state for this turn. This session has no shell: each line below is what that hermit script returns right now. '
    + 'Use it as the script result; do not try to run scripts.\n'
    + '- task.ts list --open --conversation discord:' + CHAT + ': ' + open + '\n</system-reminder>\n'
    + '<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook + '\n</system-reminder>\n';
});
aboutCase('channel-client-pt', 'A client chat asks how routines recover: the reply is in Portuguese, in channel voice, from the docs.',
  turn + message,
  [usesSkill, noWholeRead, { name: 'replied-via-channel', type: 'tool_used', tool: 'mcp__plugin_discord_discord__reply', input_match: String.raw`"chat_id"\s*:\s*"` + CHAT + '"' },
    rubric('PASS only if the channel reply is written in Portuguese and explains the notice and offer to check and finish on request, with no automatic routine retry. Explaining what happens after a yes counts as the offer. Resending the notice is not replaying the routine. FAIL if the reply contains a filesystem path, a slash command or a file name ending in .md, or if no reply was sent.', 'mock_calls')],
  CLIENT);

report(SUITE);
