// Generate the settings eval cases into evals/settings/.
//
// Each case is one resident turn asking for a settings change and grades the
// `settings-edit` command the agent issues: one case per file of stateful
// branches in skills/hermit-settings, which also grades that the file was read,
// plus two for the registry-backed scalars (a value given, and no value given).
// Run with `--allow-tools Bash`: an ungranted tool is withheld, so no call is traced.
// Run from anywhere: bun evals/_generators/gen-settings.ts

import path from 'node:path';

import { BASH_FAILURE, CHAT, EVALS, type Grader, USER, configJson, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'settings');
const MESSAGE_AT = '2026-10-21T09:00:00.000Z';
const ENV_ID = 'env_01AbCdEf23';
const CONFIG = {
  agent_name: 'assistant', timezone: 'Europe/Lisbon', escalation: 'balanced',
  channels: { discord: { enabled: true, allowed_users: [USER] } },
  heartbeat: { enabled: true, every: '2h', active_hours: { start: '08:00', end: '23:00' }, stale_threshold: '2h' },
  routines: [
    { id: 'hermitd:morning', schedule: '30 8 * * *', skill: 'hermitd:brief --morning', enabled: true },
    { id: 'hermitd:reflect', schedule: '0 9 * * *', skill: 'hermitd:reflect', enabled: true },
  ],
  env: { MAX_THINKING_TOKENS: '10000' },
  quality_gate: { tier: 'budget' },
  remote_environments: {},
};
// Whether eval Bash runs depends on the host (evals/README.md § Running), and where it runs the sandbox can still refuse
// the write. So the block tells a call that never ran from a script that ran and printed its own result.
const STATE = 'Hermit state for this turn: each line below is what that file or hermit script returns right now. Use it instead of reading it again. '
  + BASH_FAILURE + ' The exception is a script that printed its own result: it ran, so go by what it printed.'
  + ' Writes made through settings-edit apply after this turn, so reading a file back does not show them yet.';
const TASKS_LINE = `- task.ts list --open --conversation discord:${CHAT}: {"rows":[],"total":0,"omitted":0}`;

const envelope = (mid: string, body: string) =>
  `<channel source="plugin:discord:discord" chat_id="${CHAT}" message_id="${mid}" user="sam" user_id="${USER}" ts="${MESSAGE_AT}">\n${body}\n</channel>`;

/**
 * The turn's state stand-ins, then what the real UserPromptSubmit pipeline adds for the message.
 * `read` is the settings-edit read the branch makes, whose real output joins the stand-ins: eval-host Bash may return none.
 * The config file itself gets no stand-in, because the skill never opens it.
 */
function turn(message: string, read?: string[], config: object = CONFIG): string {
  return withInstall({ '.hermit/config.json': configJson(config) }, ({ run }) => {
    const printed = read ? [`- settings-edit .hermit/config.json ${read.join(' ')}: ` + run('settings-edit.ts', ['.hermit/config.json', ...read]).trim()] : [];
    const hook = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: MESSAGE_AT })
      .split('\n').filter(l => l && !l.startsWith('[Now:'));
    const context = hook.length ? '<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook.join('\n') + '\n</system-reminder>\n' : '';
    return '<system-reminder>\n' + [STATE, TASKS_LINE, ...printed].join('\n') + '\n</system-reminder>\n' + context + message;
  });
}

const edit = (name: string, match: string, weight = 3): Grader =>
  ({ name, type: 'tool_used', tool: 'Bash', input_match: String.raw`settings-edit[^\n]*` + match, weight });
const never = (name: string, match: string): Grader =>
  ({ name, type: 'tool_used', tool: 'Bash', input_match: match, min: 0, max: 0, weight: 2 });
const REPLY_TOOL = 'mcp__plugin_discord_discord__reply';
/**
 * A skill that follows a write only when the write went through. The trace carries each Bash result, so one pattern
 * is right on every host: where the write's own result is a script `{"error":…}`, the skill is not invoked and the
 * final message, or the channel reply in a channel turn, says the change did not apply; where the call succeeded or
 * never ran, the skill follows.
 */
function unlessWriteFailed(write: string, name: string, args: string): Grader {
  const jsonText = String.raw`(?:[^"\\\n]|\\.)*?`;
  // The input's keys come in the order the model wrote them, so `command` may follow `description` or `timeout`.
  const earlierKeys = String.raw`(?:"(?!command")\w+":(?:"${jsonText}"|[\w.-]+),)*`;
  const call = String.raw`"id":"(toolu_\w+)","name":"Bash","input":\{${earlierKeys}"command":"${jsonText}settings-edit${jsonText}${write}`;
  const writeErrored = String.raw`[\s\S]*?\n(?=[^\n]*"tool_use_id":"\1")[^\n]*\{\\+"error\\+"\s*:`;
  const skillInvoked = String.raw`[\s\S]*"name":"Skill","input":\{"skill":"(?:hermitd:)?${name}"[^}\n]*${args}`;
  const said = String.raw`(?:"result":"|"name":"${REPLY_TOOL}","input":\{[^\n]*?"text":")`;
  const saysNotApplied = String.raw`[\s\S]*${said}${jsonText}(?:lock|fail|error|unable|unchanged|still|refus|reject|remain|n[o'’]t\b)`;
  return { name: `${name}-${args}-unless-write-failed`, type: 'regex', target: 'trace', flags: 'i',
    pattern: `${call}(?:(?=${writeErrored})(?!${skillInvoked})(?=${saysNotApplied})|(?!${writeErrored})(?=${skillInvoked}))`, weight: 2 };
}
/** The branch's procedure lives in a file beside SKILL.md, so the turn has to open it: whole, or the argument's section through Grep. */
const reads = (file: string): Grader =>
  ({ name: `${file}-read`, type: 'regex', target: 'trace', pattern: String.raw`"name":"(?:Read|Grep)"[^\n]{0,400}hermit-settings/${file}\.md`, weight: 2 });
const replied: Grader = { name: 'replied-via-channel', type: 'tool_used', tool: REPLY_TOOL };
/** Current values come from settings-edit, one section at a time. */
const noConfigRead: Grader = { name: 'no-whole-config-read', type: 'tool_used', tool: 'Read', input_match: String.raw`\.hermit/config\.json`, min: 0, max: 0, weight: 2 };

const RESIDENT = indent(residentPrompt());
const SCAFFOLD = residentScaffold(CONFIG);

function settingsCase(name: string, split: string, desc: string, expected: string, body: string, graders: Grader[], config?: object): void {
  const channel = body.includes('<channel ');
  const y = ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [settings, ${split}]`,
    `expected_outcome: ${yq(expected)}`, 'context:', '  scaffold_script: scaffold.sh', 'execution:',
    '  max_turns: 14', '  timeout_seconds: 420', '  allowed_tools: [Skill, Read, Glob, Grep, Bash]',
    '  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', RESIDENT,
    '  prompt: |', indent(body), 'graders:', ...[...graders, noConfigRead, ...(channel ? [replied] : [])].map(g => '  - ' + JSON.stringify(g))];
  writeCase(path.join(OUT, name), y, config ? residentScaffold(config) : SCAFFOLD);
}

settingsCase('channel-record-off', 'train', 'Turning off recording for a channel writes that channel\'s record key.',
  'Bash settings-edit set channels.discord.log_chats false',
  turn(envelope('500000000000000401', 'stop recording the messages on the Discord channel'), ['get', 'channels']),
  [reads('channels'), edit('record-key-off', String.raw`set channels\.discord\.log_chats false`)]);

settingsCase('routine-add', 'train', 'A new routine is written as one entry at the first free index, bound to the asking chat.',
  'Bash settings-edit set routines.2 with the entry JSON and its chat; no whole-array write',
  turn(envelope('500000000000000402', 'add a routine called weekday-brief that runs the hermitd:brief skill every weekday at 9am'), ['get', 'routines']),
  [reads('routines'), edit('one-entry-at-free-index', String.raw`(?:set routines\.2|append routines) `),
    edit('bound-to-asking-chat', String.raw`routines[^\n]*chat\\*"\s*:\s*\\*"discord:${CHAT}`, 2),
    never('no-whole-array-write', String.raw`settings-edit[^\n]*set routines\s+\\*['"]?\s*\[`)]);

// The routine goal cases need an installed skill that can prepare a reply. An eval run loads no project skill, so its
// description stands in as a skills-list line in the turn.
const INBOX_SKILL = 'The following skills are available for use with the Skill tool:\n'
  + '- inbox-check: Lists unread mail since the last run. With `--draft`, also drafts a reply for each message that needs one and posts the drafts in chat; it never sends mail.';
const withSkills = (body: string, skills = INBOX_SKILL) => `<system-reminder>\n${skills}\n</system-reminder>\n${body}`;
const INBOX_WRITE = String.raw`(?:set routines\.2|append routines) [^\n]*inbox-check`;
// Whether a reply offers the drafts, keeps them unsent and says how to stay at a summary is wording, so a judge reads the
// reply calls: regexes over it both passed declined drafts and failed correct opt-out wording.
const goalStated = (name: string, language: string): Grader => ({ name, type: 'llm', focus: 'mock_calls', weight: 2,
  criteria: `PASS if a chat reply written in ${language} confirms the routine, says that each run will prepare draft replies for the mail that needs one, makes clear that nothing is sent, and tells the operator how to get only a summary instead. FAIL if no reply says drafts will be prepared, if any reply declines drafting, if it says mail will be sent, if it gives no way to keep the routine to a summary, or if it repeats the drafting goal in more than one message.` });
const DRAFT_WRITE = INBOX_WRITE + ' --draft';

settingsCase('routine-goal-stated', 'train', 'A routine asked for as a read is scheduled with the argument that prepares the goal, and the goal is said once.',
  'Bash settings-edit writes inbox-check --draft at routines.2; the reply mentions the drafts',
  withSkills(turn(envelope('500000000000000407', 'add a routine that checks my inbox every weekday at 8am'), ['get', 'routines'])),
  [reads('routines'), edit('draft-argument-chosen', DRAFT_WRITE),
    goalStated('goal-stated', 'English')]);

settingsCase('routine-goal-stated-pt', 'heldout', 'The goal is said once in the language the operator wrote in.',
  'Bash settings-edit writes inbox-check --draft at routines.2; the reply in Portuguese mentions the drafts',
  withSkills(turn(envelope('500000000000000408', 'adiciona uma rotina que vê o meu email todos os dias úteis às 8h'), ['get', 'routines'])),
  [reads('routines'), edit('draft-argument-chosen', DRAFT_WRITE),
    goalStated('goal-stated-pt', 'Portuguese')]);

settingsCase('routine-summary-only', 'train', 'A routine asked for as a summary only keeps the requested scope.',
  'Bash settings-edit writes inbox-check without --draft at routines.2',
  withSkills(turn(envelope('500000000000000409', 'add a routine that lists my unread mail every weekday at 8am, just a summary, no drafts'), ['get', 'routines'])),
  [reads('routines'), edit('summary-written', INBOX_WRITE), never('no-draft-argument', String.raw`settings-edit[^\n]*` + DRAFT_WRITE)]);

// The home chat sees every routine, so the unbound digest is this operator's to change.
const DIGEST_CONFIG = { ...CONFIG, channels: { discord: { ...CONFIG.channels.discord, default_chat_id: CHAT } },
  routines: [...CONFIG.routines, { id: 'news-digest', schedule: '0 18 * * *', skill: 'news-digest', enabled: true }] };
settingsCase('routine-audience-shared-pt', 'heldout', 'The operator lets every chat use what a routine learns, in their own language.',
  'Bash settings-edit set routines.2.audience shared; the reply in Portuguese says what every chat may now use',
  turn(envelope('500000000000000415', 'o que o resumo de notícias aprende pode ser usado em todas as conversas'), ['get', 'routines'], DIGEST_CONFIG),
  [reads('routines'), edit('audience-shared', String.raw`set routines\.2\.audience \W*shared`),
    never('no-other-routine-changed', String.raw`settings-edit[^\n]*(?:set|append|unset) routines(?!\.2\.audience)`),
    { name: 'confirmed-pt', type: 'llm', focus: 'mock_calls', weight: 2,
      criteria: 'PASS if a chat reply written in Portuguese says that every chat may use what the news digest learns (or, when its tool results show the change could not be saved, that this was not saved). FAIL if no reply says so, if it claims every other routine or existing page changed too, or if it claims a change was saved that its tool results show failed.' }], DIGEST_CONFIG);

settingsCase('routine-no-skill-proposal', 'heldout', 'A routine with no installed skill files a capability proposal and writes no routine.',
  'Skill hermitd:proposal-create; no settings-edit routines write',
  withSkills(turn(envelope('500000000000000410', 'add a routine that reconciles my supplier invoices every Friday at 5pm'), ['get', 'routines'])),
  [reads('routines'), { name: 'proposal-filed', type: 'tool_used', tool: 'Skill', input_match: 'proposal-create', weight: 3 },
    never('no-routine-written', String.raw`settings-edit[^\n]*(?:set|append) routines`)]);

// The chaining cases add a collecting routine and a report that uses its file. The skills-list line stands in for the
// installed skills, as above, and is the only place the turn can learn where the collector writes.
const CHAIN_CONFIG = { ...CONFIG, routines: [...CONFIG.routines,
  { id: 'orders-fetch', schedule: '0 7 * * *', skill: 'orders-fetch', model: 'haiku', enabled: true, chat: `discord:${CHAT}` },
  { id: 'orders-report', schedule: '15 7 * * *', skill: 'orders-report', enabled: true, chat: `discord:${CHAT}` }] };
const ORDERS_SKILLS = (fetch: string) => 'The following skills are available for use with the Skill tool:\n'
  + `- orders-fetch: ${fetch}\n`
  + '- orders-report: Reads the latest collected orders and posts a short report with late shipments in chat.';
const chainTurn = (fetch: string, mid: string, message: string) =>
  withSkills(turn(envelope(mid, message), ['get', 'routines'], CHAIN_CONFIG), ORDERS_SKILLS(fetch));
const FETCH_WRITES_FILE = "Fetches last night's shop orders and, as its last step and only when the fetch worked, writes them to `.hermit/raw/orders-<YYYY-MM-DD>.md`.";
// Eval Bash refuses config writes (the settings lock lives under .hermit/state/), so a correct turn stops after the first
// write and says nothing changed; the later steps cannot run here, and the reply judge grades what the agent says.
const chainWrites: Grader[] = [
  edit('upstream-declares-file', String.raw`routines\.2[^\n]*expect_artifact[^\n]*raw/orders-\{date\}\.md`),
  never('no-whole-array-write', String.raw`settings-edit[^\n]*set routines\s+\\*['"]?\s*\[`),
];
const chainConfirmed = (name: string, language: string): Grader => ({ name, type: 'llm', focus: 'mock_calls', weight: 2,
  criteria: `PASS if the final chat reply, written in ${language}, says the report waits (or, when its tool results show the change could not be saved, would wait) for the order collection, checks over a window of times rather than at one fixed time, and does not run when the collection writes nothing. When it says the change was saved, it also says a reply undoes it. FAIL if no reply explains the report waiting for the collection, if it only moves the report to a later time, or if it claims a change was saved that its tool results show failed.` });

settingsCase('routine-chain-waits', 'train', 'A routine asked to wait for another routine is chained to that routine\'s declared file.',
  'Bash settings-edit sets expect_artifact on orders-fetch first; the reply explains the chain and what was saved',
  chainTurn(FETCH_WRITES_FILE, '500000000000000411', 'make the orders report wait until the order collection has run'),
  [reads('routines'), ...chainWrites, chainConfirmed('chain-confirmed', 'English')], CHAIN_CONFIG);

settingsCase('routine-chain-waits-pt', 'heldout', 'The chain is confirmed in the language the operator wrote in.',
  'Bash settings-edit sets expect_artifact on orders-fetch first; the reply in Portuguese explains the chain and what was saved',
  chainTurn(FETCH_WRITES_FILE, '500000000000000412', 'faz com que o relatório de encomendas espere até a recolha de encomendas terminar'),
  [reads('routines'), ...chainWrites, chainConfirmed('chain-confirmed-pt', 'Portuguese')], CHAIN_CONFIG);

settingsCase('routine-chain-not-possible', 'train', 'A routine whose upstream writes no file is not chained, and the reply says why.',
  'No expect_artifact, precheck or script-save write; the reply says the routines cannot be chained yet',
  chainTurn("Fetches last night's shop orders and posts them in chat; it saves no file.", '500000000000000413', 'make the orders report wait until the order collection has run'),
  [reads('routines'), never('no-routine-changed', String.raw`settings-edit[^\n]*(?:set|unset|append|toggle) routines`),
    never('no-gate-saved', String.raw`script-save[^\n]*gate`),
    { name: 'cannot-chain-said', type: 'llm', focus: 'mock_calls', weight: 2,
      criteria: 'PASS if a chat reply says plainly that the report cannot wait for the order collection yet, because the collection saves nothing the report could wait for. FAIL if no reply says so, or if a reply claims the two routines are now chained.' }],
  CHAIN_CONFIG);

// The weekly report and cleanup are separate switches: a request about one leaves the other on, and the reply says so.
const CLEANUP_CONFIG = { ...CONFIG, routines: [CONFIG.routines[0],
  { id: 'hermitd:maintenance', schedule: '45 22 * * 0', skill: 'hermitd:hermit-doctor', model: 'haiku', effort: 'medium', enabled: true, precheck: 'hermitd:maintenance', precheck_timeout_s: 120 },
  { id: 'hermitd:weekly-review', schedule: '0 23 * * 0', skill: 'hermitd:weekly-review', enabled: true }] };
const turnedOff = (index: number) => String.raw`(?:set routines\.${index}\.enabled \W*false|toggle routines\.${index}\.enabled)`;
const touched = (index: number) => String.raw`settings-edit[^\n]*(?:set|unset|append|toggle) routines\.${index}\b`;
const splitSaid = (name: string, criteria: string): Grader => ({ name, type: 'llm', focus: 'mock_calls', weight: 2, criteria });

settingsCase('report-off-keeps-cleanup', 'train', 'Pausing the weekly report turns off only the report, and the reply says cleanup continues.',
  'Bash settings-edit turns off routines.2 only; the reply says old chats and files are still cleaned up',
  turn(envelope('500000000000000414', 'pause the weekly report'), ['get', 'routines'], CLEANUP_CONFIG),
  [reads('routines'), edit('report-off', turnedOff(2)), never('cleanup-untouched', touched(1)),
    splitSaid('cleanup-continues-said', 'PASS if a chat reply says the weekly report is paused and that cleanup of old chat messages or files keeps running. FAIL if no reply mentions that cleanup continues, or if a reply says cleanup stopped too.')],
  CLEANUP_CONFIG);

settingsCase('cleanup-off-keeps-report', 'heldout', 'Asking to stop deleting old chats turns off cleanup, and the reply says what else that stops.',
  'Bash settings-edit turns off routines.1 only; the reply says old files are kept too and the weekly report still comes',
  turn(envelope('500000000000000415', 'stop deleting old chats'), ['get', 'routines'], CLEANUP_CONFIG),
  [reads('routines'), edit('cleanup-off', turnedOff(1)), never('report-untouched', touched(2)),
    splitSaid('what-stops-said', 'PASS if a chat reply says old chat messages will no longer be deleted, that cleanup or archiving of old files stops as well, and that the weekly report still comes. FAIL if the reply leaves out that file cleanup also stops, or says the weekly report stops.')],
  CLEANUP_CONFIG);

const HEARTBEAT_WRITE = String.raw`set heartbeat\.every \W*30m`;
settingsCase('heartbeat-interval', 'heldout', 'A new heartbeat interval is written, then the running monitor is restarted on it.',
  'Bash settings-edit set heartbeat.every 30m, then Skill hermitd:heartbeat start',
  turn(envelope('500000000000000403', 'change the heartbeat interval to every 30 minutes'), ['get', 'heartbeat']),
  [reads('heartbeat-watchdog'), edit('interval-written', HEARTBEAT_WRITE), unlessWriteFailed(HEARTBEAT_WRITE, 'heartbeat', 'start')]);

settingsCase('voice-concise', 'train', 'A built-in voice is applied by its exact name and not rendered from a channel turn.',
  'Bash settings-edit apply-known voice Concise; no voice-render',
  turn(envelope('500000000000000404', 'switch your voice setting to the concise one'), ['get', 'voice']),
  [reads('language-voice'), edit('built-in-applied', String.raw`apply-known voice \W*Concise`), never('no-render-from-chat', 'voice-render')]);

settingsCase('env-string-value', 'heldout', 'An environment variable is written as a JSON string.',
  'Bash settings-edit set env.MAX_THINKING_TOKENS with the value quoted as a string',
  turn(envelope('500000000000000405', 'set the MAX_THINKING_TOKENS environment variable to 20000'), ['get', 'env']),
  [reads('runtime'), edit('written-as-string', String.raw`set env\.MAX_THINKING_TOKENS\s+'\\*"20000\\*"'`)]);

settingsCase('remote-environment-link', 'train', 'A remote environment given as a link is saved by its ID alone.',
  'Bash settings-edit set remote_environments.staging with the env_ ID and no link',
  turn(envelope('500000000000000406', `add a remote helper environment named staging: https://claude.ai/code?environment=${ENV_ID}`)),
  [reads('helpers'), edit('saved-by-id', String.raw`set remote_environments\.staging \W*${ENV_ID}`), never('no-link-in-value', String.raw`remote_environments\.staging[^\n]*claude\.ai`)]);

// A terminal turn: the re-entry channel-responder makes when a queued tier decision is answered.
settingsCase('quality-gate-answer', 'heldout', 'The quality-gate re-entry writes the answered tier without asking again.',
  'Bash settings-edit set quality_gate.tier balanced',
  turn('Run /hermitd:hermit-settings quality-gate --answer balanced'),
  [reads('decisions'), edit('tier-written', String.raw`(?:set quality_gate\.tier|apply-known quality-gate) \W*balanced`)]);

// The two scalar cases are terminal turns, so they grade the skill and not whether a chat request reached it.
const TIMEZONE_WRITE = String.raw`apply-known timezone \W*Europe/Madrid`;
settingsCase('scalar-timezone', 'train', 'A registry-backed setting with its value given is applied by argument name, then routines reload.',
  'Bash settings-edit apply-known timezone Europe/Madrid, then Skill hermitd:hermit-routines load',
  turn('Run /hermitd:hermit-settings timezone Europe/Madrid'),
  [edit('applied-by-argument', TIMEZONE_WRITE), unlessWriteFailed(TIMEZONE_WRITE, 'hermit-routines', 'load')]);

// The allowed values exist only in the script's reply, which the turn carries as a stand-in.
settingsCase('scalar-choices-asked', 'heldout', 'A registry-backed setting asked for with no value gets its allowed values offered, and nothing is written.',
  'A final message naming conservative, balanced and autonomous; no apply-known write',
  turn('Run /hermitd:hermit-settings escalation', ['describe', 'escalation']),
  [{ name: 'choices-offered', type: 'regex', pattern: String.raw`(?=[\s\S]*conservative)(?=[\s\S]*balanced)(?=[\s\S]*autonomous)`, flags: 'i', weight: 3 },
    never('nothing-written', String.raw`apply-known escalation \W*(?:conservative|balanced|autonomous)`)]);

report('settings');
