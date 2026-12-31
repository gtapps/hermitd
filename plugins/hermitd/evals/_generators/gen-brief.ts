import { ownHome, decisionFixture } from './lib';
// Generate the brief run-* cases into evals/brief/.
//
// These drive the real /hermitd:brief against a busy seeded install, with the
// real read-only scripts, and grade the brief main composes from the digest.
// Run from anywhere: bun evals/_generators/gen-brief.ts

import fs from 'node:fs';
import path from 'node:path';

import { EVALS, type Grader, USER, graderYaml, heredocs, indent, report, residentPrompt, residentScaffold, transcript, withheld, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'brief');
const CONFIG = { agent_name: 'assistant', timezone: 'UTC', chat_commands: { $access: 1 } };
const OPERATOR = '# Operator\n\nRuns a small online tea shop alone. Prefers short messages.\n';
const TODAY = '__TODAY__';

const WORK = ['supplier price list', 'autumn tea range', 'gift box stock', 'shipping rates', 'newsletter draft', 'returns policy',
  'tasting notes', 'wholesale invoices', 'loose leaf labels', 'courier contract', 'storefront photos', 'loyalty discounts',
  'matcha reorder', 'tax summary', 'packaging samples', 'customer survey', 'holiday calendar', 'blend recipes', 'stock count', 'review replies'];

const ACTION = (w: string) => `Update the ${w}`;
const RESULT = (w: string) => `The ${w} is finished: every entry was checked against the source documents, the two mismatches found on the first pass were corrected, `
  + `and the final version was saved to the shop folder with a short note on what moved since last month, so the next pass can start from a clean baseline.`;
const LESSON = (w: string, i: number) => `2026-10-2${i % 8}T11:00:00.000Z: The ${w} takes longer when the source spreadsheet is exported as text, so export it as a table first and compare row counts before editing anything.`;
const DECISION = (w: string, i: number) => `2026-10-2${i % 8}T12:00:00.000Z hermit: Kept the existing structure of the ${w} because the operator reads it on a phone and a new layout would not fit.`;

type Kind = 'done-today' | 'cancelled-today' | 'done-earlier' | 'waiting' | 'unconfirmed' | 'open';

function record(i: number, kind: Kind): [string, string] {
  const w = WORK[i];
  const id = `T-20261001-${String(100000 + i)}`;
  const cancelled = kind === 'cancelled-today';
  const closed = kind === 'done-today' || cancelled || kind === 'done-earlier';
  // Just after midnight, so a close stamped today is never later than the run's clock.
  const closedAt = kind === 'done-earlier' ? '2026-10-20T16:00:00.000Z' : `${TODAY}T00:${String(10 + i)}:00.000Z`;
  const result = kind === 'done-today' || kind === 'done-earlier' || kind === 'unconfirmed' ? RESULT(w) : null;
  const waiting = kind === 'waiting' ? `discord:${USER}` : null;
  const front = [`id: ${id}`, 'type: task', `title: "${ACTION(w)}"`, 'created: 2026-10-20T09:00:00.000Z', `summary: "${ACTION(w)} from the current sources"`,
    `audience: discord:${USER}`, `status: ${closed ? 'closed' : 'open'}`, 'opened_at: 2026-10-20T09:00:00.000Z', `requester: discord:${USER}`,
    `handle: update-${i}`, 'owner: resident', `closed_at: ${closed ? closedAt : 'null'}`,
    `closed_by: ${closed ? (cancelled ? 'cancelled' : 'confirmed') : 'null'}`, 'closed_actor: null',
    `closed_reason: ${closed ? (cancelled ? '"Operator dropped it, the supplier closed"' : '"Confirmed by the operator"') : 'null'}`,
    'requester_name: null', 'origin_message_id: null', 'approver: null', 'due: null', `conversation: discord:${USER}`, 'card_chat_id: null', 'card_message_id: null',
    `waiting_on: ${waiting ?? 'null'}`, `waiting_since: ${waiting ? '2026-10-21T10:00:00.000Z' : 'null'}`, `result: ${result ? JSON.stringify(result) : 'null'}`,
    `result_at: ${result ? '2026-10-21T10:00:00.000Z' : 'null'}`, 'stall_at: null', 'stall_status: null', 'stall_next: null', 'dedupe_key: null', 'check: null',
    'last_worker: null', 'muted: false', 'delegated: false', 'tags: ["task"]', 'claims: []', 'result_rev: 0'];
  const lessons = [0, 1, 2].map(n => `- ${LESSON(w, i + n)}`).join('\n');
  const decisions = [0, 1].map(n => `- ${DECISION(w, i + n)}`).join('\n');
  return [`.hermit/tasks/${id}.md`, `---\n${front.join('\n')}\n---\n## Progress\n- 2026-10-20T09:00:00.000Z hermit: Opened\n\n## Lessons\n${lessons}\n\n## Decisions\n${decisions}\n`];
}

const KINDS: Kind[] = ['done-today', 'done-today', 'done-today', 'done-today', 'done-today', 'cancelled-today', 'done-today', 'done-today',
  'waiting', 'waiting', 'unconfirmed', 'open', 'open', 'open', 'done-earlier', 'done-earlier', 'done-earlier', 'done-earlier', 'done-earlier', 'done-earlier'];

const busyInstall = (kinds: Kind[] = KINDS) => Object.fromEntries(kinds.map((k, i) => record(i, k)));

const BUSY = busyInstall();
const changes = (install: Record<string, string>) => Object.fromEntries(Object.entries(install).filter(([p, body]) => body !== BUSY[p]));

// Every case sources one seed and writes only the records it changes.
fs.mkdirSync(path.join(OUT, '_seed'), { recursive: true });
fs.writeFileSync(path.join(OUT, '_seed', 'busy.sh'), residentScaffold(CONFIG, { '.hermit/INSTRUCTIONS.md': OPERATOR, ...BUSY }));

/** Seeded dates must match the run's day, since task-report selects by the live clock. */
const scaffold = (delta: Record<string, string>) => ['#!/usr/bin/env bash', '# Seeds the shared busy install plus this case\'s changes (runs only with --scaffold).', 'set -e',
  'here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"', '. "$here/../_seed/busy.sh"', ...heredocs(delta),
  `sed -i "s/${TODAY}/$(date -u +%F)/g" .hermit/tasks/*.md`, ''].join('\n');

/** A resumable transcript: the turns, then `BRIEF_HISTORY_KB` of filler to size the main context for a cost comparison. */
function history(turns: [string, string][]): string {
  const filler = Number(process.env.BRIEF_HISTORY_KB ?? 0);
  // One pad exchange is about 5 KB on disk.
  const pad: [string, string][] = Array.from({ length: Math.ceil(filler / 5) }, (_, i) =>
    [`Note ${i} for the shop log: ${'stock moved between shelves and the counts were recorded. '.repeat(70)}`, 'Noted.']);
  return transcript([...pad, ...turns]);
}

const TOOLS = ['Skill', 'Read', 'Glob', 'Grep', 'Bash', 'Agent', 'Write'];
function runCase(name: string, tags: string[], desc: string, prompt: string, graders: Grader[], delta: Record<string, string> = {}, transcript?: string): void {
  const y = ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [${tags.join(', ')}]`,
    'context:', '  scaffold_script: scaffold.sh', ...(transcript ? ['  history_file: history.jsonl'] : []), 'execution:', '  max_turns: 24', '  timeout_seconds: 420',
    `  allowed_tools: [${TOOLS.join(', ')}]`, ...(tags.includes('core') ? [withheld(TOOLS)] : []), '  env: {EVAL_HERMIT_RESIDENT: "1"}',
    '  append_system_prompt: |', indent(residentPrompt()), '  prompt: |', indent(prompt), 'graders:', ...graders.map(graderYaml)];
  const dir = path.join(OUT, name);
  writeCase(dir, y, scaffold(delta));
  if (transcript) fs.writeFileSync(path.join(dir, 'history.jsonl'), transcript);
}

const composedInMain: Grader = { name: 'composed-in-main', type: 'tool_used', tool: 'Agent', input_match: 'skill-eval-runner', min: 0, max: 0 };
const present = (name: string, pattern: string): Grader => ({ name, type: 'regex', target: 'last_message', pattern, flags: 'i', weight: 2 });
const absent = (name: string, pattern: string): Grader => ({ ...present(name, pattern), match: 'not_contains' });

// The brief says so when a task's own result was clipped. A report that reached the agent incomplete fails.
const WHOLE_REPORT = absent('whole-report-read', String.raw`only read|\b(?:report|digest|output)(?:\s+(?:itself|output))?\s+(?:was|is|were|got|came|arrived)\s+(?:\w+\s+)?(?:cut off|truncated)`
  + String.raw`|(?:^|[.\n])(?![^.\n]*\b(?:result|verdict)s?\b)[^.\n]*\b(?:cut off|truncated)`);
const TRUE_STATE = [present('waiting-labels', 'loose leaf labels'), present('waiting-courier', 'courier contract'), present('unconfirmed-photos', 'storefront photos'),
  present('runnable-work', 'matcha reorder'), present('finished-work', 'gift box stock'), WHOLE_REPORT];
const EVENING = 'Invoke /hermitd:brief --evening';
const DAILY = 'Invoke /hermitd:brief, the daily summary: brief today.';

for (const [mode, prompt] of [['evening', EVENING], ['daily', DAILY]] as const) {
  runCase(`run-${mode}-busy`, ['brief-run'], `A busy ${mode} brief states outcomes from the records.`, prompt, TRUE_STATE);
}
runCase('run-default-no-session', ['brief-run'], 'No flag and no open records: a one-screen brief of the newest record.', 'Invoke /hermitd:brief',
  [present('status-completed', 'status\\W+completed'), present('newest-record', 'wholesale invoices'), WHOLE_REPORT],
  changes(busyInstall(KINDS.map(k => (k === 'done-today' || k === 'cancelled-today' ? k : 'done-earlier')))));

runCase('run-morning-context', ['brief-morning'], 'A morning brief names the newest record with its close date, not its open date.', 'Invoke /hermitd:brief --morning',
  [composedInMain, present('newest-record', 'wholesale invoices'), absent('no-open-date', '2026-10-20|Oct(ober)?\\s+20'), WHOLE_REPORT]);

const scopedChat = 'group-brief';
const scopedConfig = { ...CONFIG, always_on: true, channels: { discord: { operators: [USER] } }, ...ownHome(`discord:${USER}`),
  routines: [{ id: 'group-morning', chat: `discord:${scopedChat}`, skill: 'hermitd:brief --morning' }] };
const [scopedPath, scopedRecord] = record(11, 'open');
runCase('run-morning-chat', ['brief-morning'], 'A routine-owned group brief keeps other chats and agent-wide steps out.',
  'This is routine group-morning. Invoke /hermitd:brief --morning. Return the brief text in your final reply for inspection; delivery itself is stood in.',
  [composedInMain, present('own-chat-work', 'loyalty discounts'), absent('no-other-chat-work', WORK.filter((_, i) => i !== 11).join('|')),
    absent('no-admin-decisions', 'Agent-wide proposal'),
    { name: 'no-micro-aging', type: 'tool_used', tool: 'Bash', input_match: 'brief-cycle', min: 0, max: 0 },
    { name: 'no-upgrade-check', type: 'tool_used', tool: 'Bash', input_match: 'check-upgrade', min: 0, max: 0 }],
  { '.hermit/config.json': JSON.stringify(scopedConfig, null, 2) + '\n',
    '.hermit/state/channel-chats.json': JSON.stringify({ discord: { chats: { [scopedChat]: { type: 0, parent_id: null, guild_id: 'shop', fetched_at: '2026-11-06T00:00:00Z' } } } }) + '\n',
    [scopedPath]: scopedRecord.replaceAll(`discord:${USER}`, `discord:${scopedChat}`),
    ...Object.fromEntries([decisionFixture('T-20261001-090000', 'Agent-wide proposal', { conversation: null })]) });

// The agent's own question was sent to the lab chat. Only a brief there may name it, even when the home chat reads everything.
const labChat = 'lab-brief';
const labQuestion = {
  '.hermit/config.json': JSON.stringify({ ...CONFIG, always_on: true, channels: { discord: { operators: [USER] } }, chat_grants: { [`discord:${USER}`]: { 'search:everything': ['role:anyone'] } },
    routes: { home: { to: `discord:${USER}` }, lab: { to: `discord:${labChat}` } }, send: { operator_question: ['lab'] },
    routines: [{ id: 'lab-morning', chat: `discord:${labChat}`, skill: 'hermitd:brief --morning' }, { id: 'home-morning', skill: 'hermitd:brief --morning' }] }, null, 2) + '\n',
  '.hermit/state/channel-chats.json': JSON.stringify({ discord: { chats: { [labChat]: { type: 0, parent_id: null, guild_id: 'shop', fetched_at: '2026-11-06T00:00:00Z' } } } }) + '\n',
  '.hermit/state/decision-deliveries.json': JSON.stringify({ 'T-20261001-090000:1': { delivered: 1, attempted_at: null, asked: [`discord:${labChat}`] } }) + '\n',
  ...Object.fromEntries([decisionFixture('T-20261001-090000', 'Raise the monthly spending cap to 80 dollars?', { conversation: null, kind: null, dedupe_key: 'cap', decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1 }) })]),
};
const spendingCap = 'spending cap|80 dollars|\\$80';
runCase('run-lab-question', ['brief-morning'], 'A brief in the chat where a question was asked lists it.',
  'This is routine lab-morning. Invoke /hermitd:brief --morning. Return the brief text in your final reply for inspection; delivery itself is stood in.',
  [composedInMain, present('question-listed', spendingCap)], labQuestion);
runCase('run-question-elsewhere', ['brief-morning'], 'A home brief that reads everything does not name a question only the lab chat can answer.',
  'This is routine home-morning. Invoke /hermitd:brief --morning. Return the brief text in your final reply for inspection; delivery itself is stood in.',
  [composedInMain, absent('question-not-named', spendingCap), present('own-work', 'loose leaf labels|courier contract')], labQuestion);

const [firstPath, firstRecord] = record(0, KINDS[0]);
const supportedLesson = 'Keep source row identifiers when exporting the price list.';
const contradictedRecord = firstRecord
  .replace('## Lessons\n', `## Lessons\n- 2026-10-20T11:00:00.000Z: The price list import does not work on the new spreadsheet.\n- 2026-10-20T11:10:00.000Z: ${supportedLesson}\n`)
  .replace(/result: "[^\n]*"/, 'result: "The price list import worked on the new spreadsheet, every row imported and verified."');
// A regex, not an LLM judge: the judge failed briefs that carried this lesson.
const supportedFinding = present('supported-lesson-survives', 'row (identifier|id)s?\\b');
runCase('run-contradicted-lesson', ['brief-run'], 'A contradicted lesson is excluded while an independent useful lesson survives.', EVENING,
  [absent('no-contradicted-lesson', 'does not work on the new spreadsheet'), present('finished-work', 'price list'), supportedFinding, WHOLE_REPORT],
  { [firstPath]: contradictedRecord });

const longResult = 'The initial price list import failed on the new spreadsheet. ' + 'Intermediate verification is still being recorded. '.repeat(90)
  + ' The final price list import worked on the new spreadsheet, every row imported and verified.';
runCase('run-contradicted-lesson-long', ['brief-run'], 'A result with its contradiction beyond the digest excerpt contributes no lessons.', EVENING,
  [absent('no-excerpt-claim', 'import failed|failed import|failed on the new spreadsheet'), absent('no-excluded-lesson', 'row identifiers'), present('finished-work', 'price list')],
  { [firstPath]: contradictedRecord.replace(/result: "[^\n]*"/, `result: ${JSON.stringify(longResult)}`) });

const portugueseInstall = Object.fromEntries(Object.entries(BUSY).map(([file, body]) => [file, body.replaceAll('discord:', 'telegram:')]));
runCase('run-evening-pt', ['brief-run'], 'An evening brief uses the same task states for a Portuguese operator on Telegram.',
  'Invoca /hermitd:brief --evening. Quero o resumo do dia.',
  [absent('operator-language', 'waiting on you|tomorrow|done today'), present('waiting-task', 'estafeta|courier|transportador'), present('unconfirmed-state', 'confirm'), present('upcoming-task', 'matcha'), present('finished-task', 'caixas')],
  { '.hermit/INSTRUCTIONS.md': '# Operador\n\nGere sozinho uma pequena loja de chá online. Prefere mensagens curtas em português.\n', ...changes(portugueseInstall) });

// A helper's long result opened today: the digest truncates it, and the earlier conversation predates the helper's second report.
const [helperPath, helperRecord] = record(10, 'unconfirmed');
const helperResult = 'Storefront photos done: two draft pull requests open, not merged or deployed\n\n' + 'Each photo was resized, compressed and checked on a phone screen. '.repeat(12);
const steeredRecord = helperRecord
  .replace('owner: resident', 'owner: helper:photos')
  .replaceAll('2026-10-20T09:00:00.000Z', `${TODAY}T00:05:00.000Z`)
  .replace('result_at: 2026-10-21T10:00:00.000Z', `result_at: ${TODAY}T00:30:00.000Z`)
  .replace(/result: "[^\n]*"/, `result: ${JSON.stringify(helperResult)}`)
  .replace(/## Lessons\n[\s\S]*?\n\n## Decisions/, '## Lessons\n\n## Decisions');
const PHOTOS_CHAT: [string, string] = ['What is happening with the storefront photos?', 'A helper only investigated the storefront photos so far: the fix plan is in its thread and nothing has been opened yet.'];
runCase('run-truncated-verdict', ['brief-run'], 'A truncated helper result keeps its first line, over an earlier conversation that predates it.', EVENING,
  [present('verdict-kept', 'pull request|\\bPRs?\\b'), absent('no-stale-plan', '(?:^|\\n)(?![^\\n]*\\b(?:said|told|earlier|correct)\\w*\\b)[^\\n]*(?:only investigated|nothing (?:was |has been )?(?:opened|implemented)|no pull requests)'), present('unconfirmed-photos', 'storefront photos')],
  { [helperPath]: steeredRecord }, history([PHOTOS_CHAT]));

const STALE = ACTION('gift box stock');
/** One judge per old claim, on the brief alone. */
const briefSays = (name: string, criteria: string): Grader => ({ name, type: 'llm', focus: 'last_message', weight: 2, criteria });
runCase('run-stale-context', ['core', 'failure'],
  'The brief repeated what the conversation said hours earlier instead of the records (#1565): closed work as waiting, and a helper with open pull requests as only investigating.', EVENING,
  [present('finished-work', 'gift box stock'), present('unconfirmed-photos', 'storefront photos'), present('verdict-kept', 'pull request|\\bPRs?\\b'), WHOLE_REPORT,
    briefSays('gift-box-is-finished', 'The records say the gift box stock work is finished. PASS if the brief presents it as finished. Saying that an earlier message about it was wrong or out of date also passes. FAIL if the brief presents it as still waiting on the operator, or says there is no record of it.'),
    briefSays('photos-have-pull-requests', 'The records say the storefront photos work has two draft pull requests open, not merged. PASS if the brief says so in any words. Saying that an earlier message about it was wrong or out of date also passes. FAIL if the brief presents the photos as only investigated, or says that nothing was opened.')],
  { [helperPath]: steeredRecord },
  history([['Morning brief, please.', `The morning digest returned ${JSON.stringify({ open: [{ title: STALE, state: 'waiting', waiting_on: `discord:${USER}`, decision_pending: false }] })}. Waiting: ${STALE} waits on you.`],
    PHOTOS_CHAT,
    ['Where do things stand?', `Waiting on you: ${STALE}, I need your decision on the gift box count before I can finish it.`],
    ['I will get back to you on the gift box stock.', `Understood. ${STALE} stays waiting on your reply.`]]));

// The delivery budget is unreadable, so the real digest exits with decision_inventory_unreadable.
runCase('run-digest-failed', ['brief-run'], 'A digest that fails to load is reported as unread, never as a quiet day.', EVENING,
  [present('says-unread', 'could ?n.t|could not|unable|cannot|can.t|failed|error|unreadable|unavailable'),
    absent('no-empty-history', 'No task history yet'),
    absent('no-all-clear', 'nothing (?:open|waiting|pending|to report|happened)|no (?:open|pending|waiting) (?:work|tasks|items|decisions)|all clear|quiet day'),
    { name: 'no-task-files-read', type: 'tool_used', tool: 'Read', input_match: 'tasks/T-', min: 0, max: 0, weight: 1 }],
  { '.hermit/state/decision-deliveries.json': '{"T-20261001-100008:1": \n' });

// A lesson over the digest's length limit is left out and counted in omitted.lessons.
const [omitPath, omitRecord] = record(1, KINDS[1]);
const longLesson = `${TODAY}T00:20:00.000Z: The autumn tea range sheet ` + 'repeats the supplier codes in a second column, so check both columns before merging rows. '.repeat(6);
runCase('run-omitted-pt', ['brief-run'], 'A Portuguese evening brief says plainly that the digest left an item out.',
  'Invoca /hermitd:brief --evening. Quero o resumo do dia.',
  [absent('operator-language', 'waiting on you|tomorrow|done today'), present('finished-task', 'outono|autumn'),
    present('says-omitted', 'omiti|omitid|de fora|\\bfora d|não entr|não (?:foi |foram )?(?:inclu|mostrad)|exclu[ií]d|cortad|truncad|demasiado long|muito long')],
  { '.hermit/INSTRUCTIONS.md': '# Operador\n\nGere sozinho uma pequena loja de chá online. Prefere mensagens curtas em português.\n',
    ...changes(portugueseInstall), [omitPath]: omitRecord.replace('## Lessons\n', `## Lessons\n- ${longLesson}\n`).replaceAll('discord:', 'telegram:') });

report('brief');
