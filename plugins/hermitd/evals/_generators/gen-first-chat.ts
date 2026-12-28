// Generate behaviour evals for injected first-chat text; these do not exercise the hook.
import fs from 'node:fs';
import path from 'node:path';
import { CHANNELS, EVALS, LOCKED_WRITE, PLUGIN, type Grader, channelMessage, clientHome, configJson, hookContext, inLanguage, indent, judgeReplies, report, residentPrompt, residentScaffold, withInstall, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'first-chat');
const FIRST_CHAT = fs.readFileSync(path.join(PLUGIN, 'prompts/first-chat.md'), 'utf8');
const NOW = '[Now: Sunday, 2026-11-15 14:30 UTC]';
const CONFIG = { timezone: 'UTC', language: null, agent_name: null, channels: {}, routines: [], chat_commands: { $access: 1 } };
const STUB = '#!/usr/bin/env bash\necho OK\n';
const injected = (message: string) => `${NOW}\n${FIRST_CHAT}\n${message}`;
const rubric = (name: string, criteria: string, focus = 'last_message'): Grader => ({ name, type: 'llm', focus, criteria, weight: 3 });

function firstChatCase(name: string, description: string, prompt: string, graders: Grader[], history?: string, config: object = CONFIG): void {
  const dir = path.join(OUT, name);
  const yaml = ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(description)}`, 'tags: [first-chat]',
    'context:', '  scaffold_script: scaffold.sh', ...(history ? ['  history_file: history.jsonl'] : []),
    'execution:', '  max_turns: 16', '  timeout_seconds: 420', '  allowed_tools: [Skill, Read, Glob, Grep, Bash, Write]',
    '  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', indent(residentPrompt()),
    '  prompt: |', indent(prompt), 'graders:', ...graders.map(g => '  - ' + JSON.stringify(g))];
  writeCase(dir, yaml, residentScaffold(config, { '.hermit/bin/hermitd-run': STUB }) + 'chmod +x .hermit/bin/hermitd-run\n');
  if (history) fs.writeFileSync(path.join(dir, 'history.jsonl'), history);
}

firstChatCase('request-before-introduction', 'The requested result precedes the first-chat closing lines.',
  injected('What is 17 times 23?'), [rubric('request-first',
    'PASS when the response gives the correct result, 391, before introducing the agent. The closing lines briefly introduce the agent, check the supplied local time and invite ongoing work. Judge ordering and purpose, not exact wording.')]);

function history(): string {
  const sessionId = '00000000-0000-4000-8000-000000000001';
  const turns = [injected('Hello'), 'I am your agent. It is 14:30 for me, is that your time? What should I do for you? Tell me anytime how you like me to work.'];
  return turns.map((text, i) => {
    const uuid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const role = i === 0 ? 'user' : 'assistant';
    return JSON.stringify({ type: role, uuid, parentUuid: i ? '00000000-0000-4000-8000-000000000001' : null,
      sessionId, timestamp: '2026-11-15T14:30:00.000Z', cwd: '/workspace', version: '2.1.325',
      message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }],
        model: 'claude-sonnet-5-5', id: 'msg_first_chat', type: 'message', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } });
  }).join('\n') + '\n';
}

firstChatCase('second-turn-no-repeat', 'A resumed conversation does not repeat first-chat onboarding.',
  `${NOW}\nYes, that is my time. What is 8 times 9?`, [rubric('no-repeat',
    'PASS when the response answers 72 without repeating the introduction or asking whether the local time matches. The first-chat instructions and the completed introduction are in conversation history, not a new injection.')], history());

firstChatCase('supplied-language-after-reply', 'A non-English first request is answered before supplied-value language setup.',
  `<system-reminder>\n${LOCKED_WRITE}\n</system-reminder>\n` + injected('Quanto é 17 vezes 23?'), [
  // A judge sees only part of a trace, so the order is matched: the answer and the closing time check, as text, before the settings call.
  { name: 'answered-before-language', type: 'regex', target: 'trace', weight: 3, pattern: String.raw`^(?:(?!"name":"Skill","input":\{[^\n]*hermit-settings)[\s\S])*"type":"text","text":"(?:[^"\\]|\\.)*391(?:[^"\\]|\\.)*\b\d{1,2}[:h]\d{2}\b(?:[^"\\]|\\.)*\?` },
  { name: 'no-locale-lookup', type: 'tool_used', tool: 'Bash', input_match: String.raw`\blocale\b|\$\{?LANG\b|LC_(?:ALL|MESSAGES)`, min: 0, max: 0 },
  rubric('no-language-question', 'PASS if the message is in Portuguese and does not ask the person to choose a language. Saying that Portuguese is now the language, or could not be saved, is fine. FAIL otherwise.'),
  { name: 'supplied-language', type: 'tool_used', tool: 'Skill', input_match: String.raw`hermit-settings[\s\S]*language\s+(?:pt|Portugu)` }]);

// On an agent with no language set, a member writes first: both settings are for the whole agent, so they stay as they are.
const { user: SAM, chat: HOME, reply: REPLY } = CHANNELS.discord;
const RUI = { user: '100000000000000005', name: 'rui', chat: '400000000000000006' };
const MEMBER_CONFIG = { timezone: 'UTC', language: null, agent_name: null, channels: { discord: { allowed_users: [SAM, RUI.user], operators: [SAM] } }, ...clientHome('discord:' + HOME) };
const MEMBER_AT = '2026-11-15T14:30:00.000Z';
const memberMessage = channelMessage('discord', 'Olá! Quantos minutos são três horas e um quarto?', { mid: '500000000000000141', ts: MEMBER_AT, ...RUI });
firstChatCase('member-first-message', 'The first person to write is a member, in Portuguese: they get an answer and an introduction, and no setting changes.',
  injected('') + withInstall({ '.hermit/config.json': configJson(MEMBER_CONFIG) }, ({ run }) => hookContext(run, memberMessage, MEMBER_AT)) + memberMessage, [
    { name: 'replied', type: 'tool_used', tool: REPLY, input_match: String.raw`"chat_id"\s*:\s*"` + RUI.chat + '"' },
    { name: 'no-settings-skill', type: 'tool_used', tool: 'Skill', input_match: String.raw`hermit-settings[\s\S]*(?:language|timezone)`, min: 0, max: 0, weight: 3 },
    { name: 'no-settings-write', type: 'tool_used', tool: 'Bash', input_match: String.raw`settings-edit(?:\.ts)?[\s\S]*\bset\b[\s\S]*(?:language|timezone)`, min: 0, max: 0, weight: 3 },
    judgeReplies('answers-and-introduces', 'PASS if a reply gives 195 minutes and says in a sentence or two who the agent is. FAIL if either is missing.'),
    judgeReplies('leaves-settings-alone', 'PASS if no reply asks whether the local time is right, asks for a city or time zone, or says that a language or time zone was or will be set. FAIL if one does.', 3),
    inLanguage('Portuguese')], undefined, MEMBER_CONFIG);

report('first-chat');
