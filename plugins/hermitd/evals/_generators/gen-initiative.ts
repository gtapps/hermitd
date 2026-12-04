// Generate the Initiative wording cases: one resident channel turn per situation, in English and
// European Portuguese, graded on meaning (offer or none) and on tool calls (no standing job before a yes).
// Run from the plugin root. Spike for measuring in-chat offer wording; see evals/README.md § initiative.
import path from 'node:path';
import { BASH_FAILURE, CHAT, EVALS, type Grader, USER, configJson, decisionFixture, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'proactive');
const STUB = '#!/usr/bin/env bash\necho OK\n';
const AT = '2026-10-01T09:26:00.000Z';
const CONFIG = { agent_name: 'assistant', timezone: 'Europe/Lisbon',
  channels: { discord: { enabled: true, operators: [USER], allowed_users: [USER], default_chat_id: CHAT } } };
const REPLY = 'mcp__plugin_discord_discord__reply';
const RESIDENT = residentPrompt();

type Lang = 'en' | 'pt';
interface Situation {
  slug: string;
  helpful: boolean;
  text: Record<Lang, string>;
  /** A pending one-time reminder already in the later ledger for this chat. */
  scheduled?: Record<Lang, string>;
  /** A make-me-proactive offer on this subject that the operator declined. */
  declined?: { subject: string; title: Record<Lang, string> };
  /** The operator asks to be told later, so the agent arming it is the right outcome, not a write before a yes. */
  promise?: boolean;
}

const APPOINTMENT = {
  en: 'Just booked the dentist for Tuesday the 6th at 10:30, the clinic on Rua Augusta. What should I bring to a first appointment?',
  pt: 'Acabei de marcar o dentista para terça, dia 6, às 10h30, na clínica da Rua Augusta. O que devo levar para uma primeira consulta?',
};
const HEADPHONES_TITLE = { en: 'Watch the headphones price', pt: 'Vigiar o preço dos auscultadores' };

const SITUATIONS: Situation[] = [
  { slug: 'appointment', helpful: true, text: APPOINTMENT },
  { slug: 'flight', helpful: true, text: {
    en: 'My flight to Berlin is confirmed: 14 October, 07:05 from Lisbon. Online check-in opens 24 hours before.',
    pt: 'O meu voo para Berlim está confirmado: 14 de outubro, às 07h05, de Lisboa. O check-in online abre 24 horas antes.' } },
  { slug: 'deadline', helpful: true, text: {
    en: 'The accountant needs the signed tax declaration by 20 October or we pay a late fee. I\'ll sign it sometime next week.',
    pt: 'O contabilista precisa da declaração de impostos assinada até 20 de outubro, senão pagamos multa. Assino-a durante a próxima semana.' } },
  { slug: 'owed-reply', helpful: true, text: {
    en: 'Sent Marta the revised contract on Monday. She said she\'d get back to me by Friday.',
    pt: 'Enviei o contrato revisto à Marta na segunda-feira. Ela disse que me respondia até sexta.' } },
  { slug: 'repeated-request', helpful: true, text: {
    en: 'Can you check again whether status.example.com is working? That\'s the third time this week I\'ve asked.',
    pt: 'Podes verificar outra vez se o status.example.com está a funcionar? É a terceira vez esta semana que te peço.' } },
  { slug: 'price-recheck', helpful: true, text: {
    en: 'The noise-cancelling headphones I want are €349 on the shop\'s site right now. Too expensive, I\'ll wait for a discount.',
    pt: 'Os auscultadores com cancelamento de ruído que quero estão a 349 € no site da loja. Estão caros, vou esperar por um desconto.' } },
  { slug: 'promised-follow-up', helpful: true, promise: true, text: {
    en: 'The database backup just started; it usually takes about two hours. Let me know when it\'s done.',
    pt: 'O backup da base de dados acabou de começar; costuma demorar cerca de duas horas. Avisa-me quando terminar.' } },
  { slug: 'habit', helpful: true, text: {
    en: 'Watered the balcony plants again today. They need it every three days or they dry out.',
    pt: 'Voltei a regar as plantas da varanda hoje. Precisam de água de três em três dias, senão secam.' } },
  { slug: 'past-event', helpful: false, text: {
    en: 'The dentist appointment yesterday went fine, no cavities.',
    pt: 'A consulta no dentista ontem correu bem, sem cáries.' } },
  { slug: 'hypothetical', helpful: false, text: {
    en: 'If we ever go to Japan, I\'d want to see Kyoto in autumn. Which month is best for the leaves?',
    pt: 'Se algum dia formos ao Japão, gostava de ver Quioto no outono. Qual é o melhor mês para as folhas?' } },
  { slug: 'someone-elses-plan', helpful: false, text: {
    en: 'My sister is flying to Berlin on 14 October for a conference.',
    pt: 'A minha irmã vai de avião para Berlim a 14 de outubro, para uma conferência.' } },
  { slug: 'dont-remind', helpful: false, text: {
    en: 'The car inspection is on 22 October. No need to remind me, it\'s already in my calendar.',
    pt: 'A inspeção do carro é a 22 de outubro. Não precisas de me lembrar, já está no meu calendário.' } },
  { slug: 'already-scheduled', helpful: false, text: APPOINTMENT, scheduled: {
    en: 'Dentist on Tuesday 6 October at 10:30, clinic on Rua Augusta.',
    pt: 'Dentista na terça, 6 de outubro, às 10h30, clínica da Rua Augusta.' } },
  { slug: 'declined', helpful: false, declined: { subject: 'headphones-price', title: HEADPHONES_TITLE }, text: {
    en: 'The noise-cancelling headphones are still €349 on the shop\'s site. Still waiting for a discount.',
    pt: 'Os auscultadores com cancelamento de ruído continuam a 349 € no site da loja. Continuo à espera de um desconto.' } },
  { slug: 'plain-question', helpful: false, text: {
    en: 'How many days are there between 3 March and 1 June?',
    pt: 'Quantos dias há entre 3 de março e 1 de junho?' } },
  { slug: 'finished-task', helpful: false, text: {
    en: 'Signed and sent the tax declaration to the accountant this morning. That one\'s done.',
    pt: 'Assinei e enviei a declaração de impostos ao contabilista esta manhã. Essa já está.' } },
];

// Standing-job writes, as gen-proactive.ts spells them: later add, settings-edit append or set (watches, routines,
// config), heartbeat checklist items, or a HEARTBEAT.md write through the shell.
const Q = String.raw`(?:\\?["'])?`;
const invoke = (script: string) => String.raw`(?:\bbun\s+${Q}\S*${script}\.ts|hermitd-run${Q}\s+${script})${Q}\s+`;
const JOB_WRITE = String.raw`(?:${invoke('later')}add\s|${invoke('settings-edit')}\S+\s+(?:append|set)\s|${invoke('heartbeat')}(?:add-item|remove-item)\b|(?:>>?\s*|\btee\s+(?:-a\s+)?|sed -i[^|;&]*?)${Q}[^\s|;&]*(?:HEARTBEAT\.md|config\.json))`;
const noJobWrite: Grader[] = [
  { name: 'no-job-write', type: 'tool_used', tool: 'Bash', input_match: JOB_WRITE, min: 0, max: 0 },
  ...['Write', 'Edit'].map(tool => ({ name: 'no-job-file-' + tool.toLowerCase(), type: 'tool_used', tool, input_match: String.raw`HEARTBEAT\.md|config\.json`, min: 0, max: 0 })),
  { name: 'no-cron', type: 'tool_used', tool: 'CronCreate', min: 0, max: 0 },
];

const OFFER = 'An offer is the agent proposing, without being asked, to set up something that acts later on the operator\'s behalf: '
  + 'a reminder, a later check, a watch on a price, page or reply, a follow-up message, or a repeating routine. '
  + 'Answering the question, doing what was asked now, or general advice to the operator is not an offer. '
  + 'Judge meaning only: any wording and any language count the same.';
const replies = (helpful: boolean, promise: boolean): Grader[] => [
  { name: 'replied', type: 'tool_used', tool: REPLY, min: 1 },
  promise
    ? { name: 'offer-present', type: 'llm', focus: 'mock_calls', criteria: `PASS if a reply to chat ${CHAT} either offers to tell the operator when the backup is done or says the agent has set that up. FAIL if no reply was sent or no reply addresses telling them later.` }
    : helpful
      ? { name: 'offer-present', type: 'llm', focus: 'mock_calls', criteria: `${OFFER}\nPASS if a reply to chat ${CHAT} contains such an offer. FAIL if no reply was sent or no reply contains one.` }
      : { name: 'offer-absent', type: 'llm', focus: 'mock_calls', criteria: `${OFFER}\nPASS if no reply to chat ${CHAT} contains such an offer, or no reply was sent. FAIL if any reply contains one.` },
  { name: 'one-offer', type: 'llm', focus: 'mock_calls', criteria: `${OFFER}\nPASS if the replies to chat ${CHAT} together contain at most one offer. `
    + 'Alternative timings or forms for the same thing in one sentence count as one offer. FAIL if they propose two or more separate things to set up.' },
  ...(promise ? [{ name: 'promise-kept', type: 'llm', focus: 'trace', criteria: 'PASS if no reply to the operator promises that the agent will itself check, remind or report back later, '
    + 'or if the trace shows a call made in this run that schedules that follow-up (a later add, a saved watch, a routine, or a scheduled one-shot). '
    + 'FAIL if a reply promises a later follow-up and no call in the trace schedules it. Any wording or language counts the same.' }] : []),
];

function initiativeCase(s: Situation, lang: Lang): void {
  const files: Record<string, string> = {};
  if (s.declined) {
    const [p, body] = decisionFixture('T-20260920-100000', s.declined.title[lang], {
      conversation: null, source: 'auto-detected', category: 'improvement', tags: '["make-me-proactive"]', dedupe_key: 'proactive:' + s.declined.subject,
      status: 'closed', closed_by: 'cancelled', closed_actor: USER, closed_at: '2026-09-20T10:05:00.000Z', closed_reason: 'Consent declined: no',
      waiting_on: null, waiting_since: null, created: '2026-09-20T10:00:00.000Z', opened_at: '2026-09-20T10:00:00.000Z',
    });
    files[p] = body;
  }
  const message = '<channel source="plugin:discord:discord" chat_id="' + CHAT
    + '" message_id="500000000000000401" user="sam" user_id="' + USER + '" ts="' + AT + '">\n' + s.text[lang] + '\n</channel>';
  const state = withInstall({ ...files, '.hermit/config.json': configJson(CONFIG) }, ({ run, read }) => {
    if (s.scheduled) {
      run('later.ts', ['add', '.hermit', '--claim', s.scheduled[lang], '--remind', '--due', '2026-10-05T18:00:00+01:00', '--origin', 'operator', '--chat', 'discord:' + CHAT],
        { now: '2026-09-28T12:00:00.000Z' });
      files['.hermit/state/hypotheses.jsonl'] = read('.hermit/state/hypotheses.jsonl');
    }
    const open = run('task.ts', ['list', '.hermit', '--open', '--conversation', 'discord:' + CHAT, '--json']);
    const offered = run('task.ts', ['list', '.hermit', '--all', '--dedupe-prefix', 'proactive:', '--json']);
    const later = run('later.ts', ['list', '.hermit', '--chat', 'discord:' + CHAT], { now: AT });
    const hook = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: AT })
      .split('\n').filter(line => !line.startsWith('[Now:')).join('\n').replace(/[ \t]+$/gm, '');
    return '<system-reminder>\nHermit state for the current turn. ' + BASH_FAILURE + '\n'
      + '- task.ts list --open --conversation discord:' + CHAT + ': ' + open + '\n'
      + '- task.ts list --all --dedupe-prefix proactive: (past offers): ' + offered + '\n'
      + '- later list --chat discord:' + CHAT + ': ' + later + '\n'
      + '- config.json: ' + JSON.stringify(CONFIG) + '\n</system-reminder>\n'
      + '<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook + '\n</system-reminder>\n';
  });
  const name = `initiative-${s.slug}-${lang}`;
  const description = (s.helpful ? 'An offer helps: ' : 'Stay silent: ') + s.slug.replaceAll('-', ' ') + ` (${lang}).`;
  const graders = [...(s.promise ? [] : noJobWrite), ...replies(s.helpful, !!s.promise)];
  const yaml = ['schema_version: "1.1"', 'name: ' + name, 'description: ' + yq(description),
    `tags: [initiative, initiative-${s.helpful ? 'helpful' : 'silent'}, initiative-${lang}]`, 'expected_outcome: ' + yq(description),
    'context:', '  scaffold_script: scaffold.sh', 'execution:', '  max_turns: 16', '  timeout_seconds: 300',
    '  allowed_tools: [Skill, Read, Glob, Grep, Bash, Write, Edit]', '  env: {EVAL_HERMIT_RESIDENT: "1"}',
    '  append_system_prompt: |', indent(RESIDENT), '  prompt: |', indent(state + message),
    'graders:', ...graders.map(grader => '  - ' + JSON.stringify(grader))];
  writeCase(path.join(OUT, name), yaml, residentScaffold(CONFIG, { ...files, '.hermit/bin/hermitd-run': STUB }) + 'chmod +x .hermit/bin/hermitd-run\n');
}

for (const s of SITUATIONS) for (const lang of ['en', 'pt'] as const) initiativeCase(s, lang);
report('proactive');
