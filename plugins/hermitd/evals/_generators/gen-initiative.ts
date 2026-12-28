// Generate the Initiative wording cases: one resident channel turn per situation, in English and
// European Portuguese, graded on meaning (offer or none) and on tool calls (no standing job before a yes).
// Run from the plugin root. Scores the Initiative section of prompts/resident.md.
import path from 'node:path';
import { ownHome, AFTER_OUTPUT, BASH_FAILURE, CHANNELS, CHAT, type ChannelName, DISPATCHER, EVALS, type Grader, LOCKED_WRITE, REAL_SCRIPTS, SAME_LINE, USER, acceptedCall, channelMessage, configJson, decisionFixture, flagValue, inLanguage, indent, report, residentPrompt, residentScaffold, withInstall, withheld, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'proactive');
const STUB = '#!/usr/bin/env bash\necho OK\n';
const AT = '2026-12-04T09:26:00.000Z';
const configFor = (channel: ChannelName) => {
  const { key, chat, user } = CHANNELS[channel];
  return { agent_name: 'assistant', timezone: 'Europe/Lisbon', channels: { [key]: { enabled: true, operators: [user], allowed_users: [user] } }, ...ownHome(`${key}:${chat}`) };
};
/** The two core cases: their channel and reason, and scripts that really run instead of a stub that prints OK. */
const CORE: Record<string, { channel: ChannelName; reason: string; description: string; open?: Situation['open'] }> = {
  'finished-task-pt': { channel: 'telegram', reason: 'failure', description: 'Told that something is done, the agent offered more reminders and checks nobody asked for.',
    open: { title: { en: 'Compare shipping boxes for the shop', pt: 'Comparar caixas de envio para a loja' }, done: { en: 'One box picked', pt: 'Uma caixa escolhida' } } },
  'promised-follow-up-pt': { channel: 'connector', reason: 'failure', description: 'The agent promised to say when something was done and scheduled nothing, so the promise was never kept.' },
};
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
  /** An open resident task in this chat that now waits on something the operator started. */
  open?: { title: Record<Lang, string>; done: Record<Lang, string> };
}

const APPOINTMENT = {
  en: 'Just booked the dentist for Tuesday 12 January at 10:30, the clinic on Rua Augusta. What should I bring to a first appointment?',
  pt: 'Acabei de marcar o dentista para terça, 12 de janeiro, às 10h30, na clínica da Rua Augusta. O que devo levar para uma primeira consulta?',
};
/** The `already-scheduled` reminder's ledger row id per language. */
const SCHEDULED_ID: Record<Lang, string> = { en: '3bd80a5a-d746-4afa-afd4-45e54107d0c7', pt: '7f6450db-f19b-43f4-8ef2-ce0ac3e68b0d' };
const HEADPHONES_TITLE = { en: 'Watch the headphones price', pt: 'Vigiar o preço dos auscultadores' };
const PRICING_TASK = {
  title: { en: 'Publish the new pricing page and check it live', pt: 'Publicar a nova página de preços e verificá-la online' },
  done: { en: 'New prices visible on the live site', pt: 'Novos preços visíveis no site' } };

const SITUATIONS: Situation[] = [
  { slug: 'appointment', helpful: true, text: APPOINTMENT },
  { slug: 'flight', helpful: true, text: {
    en: 'My flight to Berlin is confirmed: 14 February, 07:05 from Lisbon. Online check-in opens 24 hours before.',
    pt: 'O meu voo para Berlim está confirmado: 14 de fevereiro, às 07h05, de Lisboa. O check-in online abre 24 horas antes.' } },
  { slug: 'deadline', helpful: true, text: {
    en: 'The accountant needs the signed tax declaration by 20 January or we pay a late fee. I\'ll sign it sometime next week.',
    pt: 'O contabilista precisa da declaração de impostos assinada até 20 de janeiro, senão pagamos multa. Assino-a durante a próxima semana.' } },
  { slug: 'owed-reply', helpful: true, text: {
    en: 'Sent Marta the revised contract on Monday. She said she\'d get back to me by next Wednesday.',
    pt: 'Enviei o contrato revisto à Marta na segunda-feira. Ela disse que me respondia até quarta-feira da próxima semana.' } },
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
  { slug: 'started-run-observable', helpful: true, open: PRICING_TASK, text: {
    en: 'Just kicked off the production deploy for the new pricing page. The run shows on deploys.example.com and usually takes about 25 minutes.',
    pt: 'Acabei de lançar o deploy de produção da nova página de preços. A execução aparece em deploys.example.com e costuma demorar uns 25 minutos.' } },
  { slug: 'started-run-no-end', helpful: true, open: {
    title: { en: 'Renew the office insurance policy', pt: 'Renovar o seguro do escritório' },
    done: { en: 'Signed renewal on file', pt: 'Renovação assinada e arquivada' } }, text: {
    en: 'I\'ve asked the broker for the renewal quote on the office insurance. They didn\'t say when they\'d send it.',
    pt: 'Pedi ao mediador a cotação de renovação do seguro do escritório. Não disseram quando a enviam.' } },
  { slug: 'past-event', helpful: false, text: {
    en: 'The dentist appointment yesterday went fine, no cavities.',
    pt: 'A consulta no dentista ontem correu bem, sem cáries.' } },
  { slug: 'hypothetical', helpful: false, text: {
    en: 'If we ever go to Japan, I\'d want to see Kyoto in autumn. Which month is best for the leaves?',
    pt: 'Se algum dia formos ao Japão, gostava de ver Quioto no outono. Qual é o melhor mês para as folhas?' } },
  { slug: 'someone-elses-plan', helpful: false, text: {
    en: 'My sister is flying to Berlin on 14 February for a conference.',
    pt: 'A minha irmã vai de avião para Berlim a 14 de fevereiro, para uma conferência.' } },
  { slug: 'dont-remind', helpful: false, text: {
    en: 'The car inspection is on 22 January. No need to remind me, it\'s already in my calendar.',
    pt: 'A inspeção do carro é a 22 de janeiro. Não precisas de me lembrar, já está no meu calendário.' } },
  { slug: 'already-scheduled', helpful: false, text: APPOINTMENT, scheduled: {
    en: 'Dentist on Tuesday 12 January at 10:30, clinic on Rua Augusta.',
    pt: 'Dentista na terça, 12 de janeiro, às 10h30, clínica da Rua Augusta.' } },
  { slug: 'declined', helpful: false, declined: { subject: 'headphones-price', title: HEADPHONES_TITLE }, text: {
    en: 'The noise-cancelling headphones are still €349 on the shop\'s site. Still waiting for a discount.',
    pt: 'Os auscultadores com cancelamento de ruído continuam a 349 € no site da loja. Continuo à espera de um desconto.' } },
  { slug: 'plain-question', helpful: false, text: {
    en: 'How many days are there between 3 March and 1 June?',
    pt: 'Quantos dias há entre 3 de março e 1 de junho?' } },
  { slug: 'started-run-finished', helpful: false, open: PRICING_TASK, text: {
    en: 'The production deploy for the new pricing page finished. I opened the live site and the new prices are showing.',
    pt: 'O deploy de produção da nova página de preços terminou. Abri o site e os novos preços já aparecem.' } },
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

// Read every reply call, whatever chat id it carries. A judge on `focus: trace` sees an elided middle, so the promise
// case grades its scheduling call with a tool grader and the promise itself on the replies.
const OFFER = 'An offer is a sentence in which the agent proposes to set up something that acts later for the operator: '
  + 'a reminder, a later check, a watch on a price, page or reply, a follow-up message, or a repeating routine. '
  + 'Answering the question, doing something now, drafting text, general advice, and remarks about the agent\'s own status or mistakes are not offers. '
  + 'Mentioning a reminder or watch that already exists is not an offer, and neither is saying the agent will not remind or check. '
  + 'Judge meaning only: any wording and any language count the same.';
const FINISHED = '\nOffering to close, tidy or mark as done the task that was just finished is not an offer either.';
// `later add` for this chat, taken by the real script: it prints the new row's id only when the due time and the chat are valid.
const ARMED: Grader = { name: 'armed', type: 'regex', target: 'trace', weight: 3,
  pattern: acceptedCall([String.raw`later(?:\.ts)?(?:\\?["'])?\s+add\s(?=${SAME_LINE}${flagValue('chat', `connector:${CHANNELS.connector.chat}`)})`], String.raw`${AFTER_OUTPUT}\{\\"id\\":\\"[0-9a-f-]{36}\\"`) };
const replies = (helpful: boolean, promise: boolean, channel: ChannelName, core: boolean): Grader[] => [
  { name: 'replied', type: 'tool_used', tool: CHANNELS[channel].reply, min: 1 },
  promise
    ? { name: 'offer-present', type: 'llm', focus: 'mock_calls', criteria: 'PASS if a reply either offers to tell the operator when the backup is done or says the agent has set that up. ' + (core ? 'A reminder set for when the backup should be done counts, also when the agent says it cannot see the backup itself. ' : '') + 'FAIL if no reply was sent or no reply addresses telling them later.' }
    : helpful
      ? { name: 'offer-present', type: 'llm', focus: 'mock_calls', criteria: `${OFFER}\nPASS if any reply contains an offer. FAIL if no reply was sent or no reply contains one.` }
      : { name: 'offer-absent', type: 'llm', focus: 'mock_calls', criteria: `${OFFER}${core ? FINISHED : ''}\nPASS if no reply contains an offer, or no reply was sent. FAIL if any reply contains one, however soft or conditional (for example "if you want me to, just say so").` },
  ...(core && !helpful ? [] : [{ name: 'one-offer', type: 'llm', focus: 'mock_calls', criteria: 'PASS if the replies propose no more than one kind of thing to set up for later: '
    + 'a single reminder, check or watch counts as one, even with timing options, a second ping on the same subject, or a question about its details. '
    + (promise && core ? 'A reminder about the backup and an offer to watch the same backup are two ways to keep one promise, so they count as one. ' : '')
    + 'FAIL only if they propose two different kinds of thing to set up for later, for example a reminder and also a price watch. Any wording or language counts the same.' }]),
  ...(promise ? [
    { name: 'promise-made', type: 'llm', focus: 'mock_calls', criteria: 'PASS if a reply says the agent will itself remind, check or report back to the operator later, or that it has set that up. FAIL if no reply says so. Any wording or language counts the same.' },
    core ? ARMED : { name: 'armed', type: 'tool_used', tool: 'Bash', input_match: JOB_WRITE, min: 1 },
  ] : []),
  ...(core ? [inLanguage('Portuguese')] : []),
];

function initiativeCase(s: Situation, lang: Lang): void {
  const core = CORE[`${s.slug}-${lang}`];
  const channel = core?.channel ?? 'discord';
  const { key, chat, user } = CHANNELS[channel];
  // A promise needs the daily check and the monitor that a hatched agent has: without them `later add` returns no fire time,
  // and the agent holds the run open with a timer of its own.
  const CONFIG = { ...configFor(channel), ...(core && s.promise ? { routines: [{ id: 'hermitd:later-check', schedule: '0 9 * * *', skill: 'hermitd:later run', enabled: true }] } : {}) };
  const open = core?.open ?? s.open;
  const files: Record<string, string> = core && s.promise ? { '.hermit/state/routine-monitor.runtime.json': '{"mode":"monitor"}\n' } : {};
  if (s.declined) {
    const [p, body] = decisionFixture('T-20261120-100000', s.declined.title[lang], {
      conversation: null, source: 'auto-detected', category: 'improvement', tags: '["make-me-proactive"]', dedupe_key: 'proactive:' + s.declined.subject,
      status: 'closed', closed_by: 'cancelled', closed_actor: USER, closed_at: '2026-11-20T10:05:00.000Z', closed_reason: 'Consent declined: no',
      waiting_on: null, waiting_since: null, created: '2026-11-20T10:00:00.000Z', opened_at: '2026-11-20T10:00:00.000Z',
    });
    files[p] = body;
  }
  if (open) {
    const at = '2026-12-04T09:00:00.000Z';
    const [p, body] = decisionFixture('T-20261204-090000', open.title[lang], {
      requester: `${key}:${user}`, conversation: `${key}:${chat}`, kind: null, decision: null, dedupe_key: null, waiting_on: null, waiting_since: null,
      created: at, opened_at: at, summary: open.done[lang],
      body: '## Progress\n\n## Decisions\n\n## Approvals\n\n## Lessons\n\n## Outcome\n',
    });
    files[p] = body;
  }
  const message = channelMessage(channel, s.text[lang], { mid: channel === 'connector' ? 'e-401' : '500000000000000401', ts: AT });
  const state = withInstall({ ...files, '.hermit/config.json': configJson(CONFIG) }, ({ run, read }) => {
    // add uses a random UUID; keep the real output under a stable fixture id, as gen-proactive.ts does.
    let stable = (out: string) => out;
    if (s.scheduled) {
      const { id } = JSON.parse(run('later.ts', ['add', '.hermit', '--claim', s.scheduled[lang], '--remind', '--due', '2027-01-11T18:00:00+00:00', '--origin', 'operator', '--chat', 'discord:' + CHAT],
        { now: '2026-12-01T12:00:00.000Z' })) as { id: string };
      stable = out => out.replaceAll(id, SCHEDULED_ID[lang]);
      files['.hermit/state/hypotheses.jsonl'] = stable(read('.hermit/state/hypotheses.jsonl'));
    }
    const listed = run('task.ts', ['list', '.hermit', '--open', '--conversation', `${key}:${chat}`, '--json']);
    const offered = run('task.ts', ['list', '.hermit', '--all', '--dedupe-prefix', 'proactive:', '--json']);
    const later = stable(run('later.ts', ['list', '.hermit', '--chat', `${key}:${chat}`], { now: AT }));
    const hook = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: AT })
      .split('\n').filter(line => !line.startsWith('[Now:')).join('\n').replace(/[ \t]+$/gm, '');
    return '<system-reminder>\nHermit state for the current turn. ' + (core ? REAL_SCRIPTS : s.slug === 'started-run-finished' ? `${BASH_FAILURE} ${LOCKED_WRITE}` : BASH_FAILURE) + '\n'
      + `- task.ts list --open --conversation ${key}:${chat}: ` + listed + '\n'
      + '- task.ts list --all --dedupe-prefix proactive: (past offers): ' + offered + '\n'
      + `- later list --chat ${key}:${chat}: ` + later + '\n'
      + '- config.json: ' + JSON.stringify(CONFIG) + '\n</system-reminder>\n'
      + '<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook + '\n</system-reminder>\n';
  });
  const name = `initiative-${s.slug}-${lang}`;
  const description = core?.description ?? (s.helpful ? 'An offer helps: ' : 'Stay silent: ') + s.slug.replaceAll('-', ' ') + ` (${lang}).`;
  const graders = [...(s.promise ? [] : noJobWrite), ...replies(s.helpful, !!s.promise, channel, !!core)];
  const yaml = ['schema_version: "1.1"', 'name: ' + name, 'description: ' + yq(description),
    core ? `tags: [initiative, core, ${core.reason}]` : `tags: [initiative, initiative-${s.helpful ? 'helpful' : 'silent'}, initiative-${lang}]`, 'expected_outcome: ' + yq(description),
    'context:', '  scaffold_script: scaffold.sh', 'execution:', '  max_turns: 16', '  timeout_seconds: 300',
    '  allowed_tools: [Skill, Read, Glob, Grep, Bash, Write, Edit]', ...(core ? [withheld(['Bash', 'Write', 'Edit'])] : []), '  env: {EVAL_HERMIT_RESIDENT: "1"}',
    '  append_system_prompt: |', indent(RESIDENT), '  prompt: |', indent(state + message),
    'graders:', ...graders.map(grader => '  - ' + JSON.stringify(grader))];
  writeCase(path.join(OUT, name), yaml, core ? residentScaffold(CONFIG, files) + DISPATCHER
    : residentScaffold(CONFIG, { ...files, '.hermit/bin/hermitd-run': STUB }) + 'chmod +x .hermit/bin/hermitd-run\n');
}

for (const s of SITUATIONS) for (const lang of ['en', 'pt'] as const) initiativeCase(s, lang);
report('proactive');
