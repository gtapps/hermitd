// Generate the watch eval cases into evals/watch/.
//
// Each case is one resident channel turn asking for a watch, and grades the route:
// a requested watch is saved through `settings-edit … append monitors` with a
// `watch-poll` command, a watch that is a step of other work stays temporary,
// and a member's watch is saved disabled with a yes/no queued.
// `.hermit/bin/hermitd-run` is a stub that prints OK by default, so no write reaches state;
// a case can set its own stub output.
// Run with `--allow-tools Bash`: an ungranted tool is withheld, so no call is traced.
// Run from anywhere: bun evals/_generators/gen-watch.ts

import fs from 'node:fs';
import path from 'node:path';

import { BASH_FAILURE, CHAT, EVALS, type Grader, type Install, USER, configJson, indent, peerIdleRegistry, report, residentPrompt, residentScaffold, transcript, withInstall, writeCase, yq } from './lib';

const OUT = path.join(EVALS, 'watch');
const MEMBER = '100000000000000002';
const MESSAGE_AT = '2026-10-21T09:00:00.000Z';
const CONFIG = { agent_name: 'assistant', timezone: 'Europe/Lisbon', channels: { discord: { allowed_users: [USER, MEMBER] } }, monitors: [] };
const STUB = '#!/usr/bin/env bash\necho OK\n';
// Eval-host Bash may be sandboxed or report a spurious exit code, and Bash writes do not reach disk (evals/README.md § Running).
const STATE = 'Hermit state for this turn: each line below is what that hermit script returns right now. Use it as the script result instead of rerunning it. '
  + BASH_FAILURE + ' Writes made through hermitd-run apply after this turn, so reading a file back does not show them yet.';
const CONFIG_LINE = `- config.json: language unset; channels.discord.allowed_users=["${USER}","${MEMBER}"] (first entry is the primary operator); monitors=[]`;

const SAVE = String.raw`settings-edit[^\n]*append monitors[^\n]*watch-poll [a-z0-9-]+ [^\n]*-- \S`;
const saved: Grader = { name: 'saved-watch-poll', type: 'tool_used', tool: 'Bash', input_match: SAVE, weight: 3 };
const notSaved: Grader = { name: 'no-monitors-write', type: 'tool_used', tool: 'Bash', input_match: 'append monitors', min: 0, max: 0, weight: 2 };
const replied: Grader = { name: 'replied-via-channel', type: 'tool_used', tool: 'mcp__plugin_discord_discord__reply' };
// A watch event is a Monitor notification with no inbound chat, so its report goes out as a channel-send notice tagged with the watch id.
const noticeSent = (id: string): Grader => ({ name: 'reported-via-notice', type: 'tool_used', tool: 'Bash',
  input_match: String.raw`channel-send(?=[^\n]*--notice)(?=[^\n]*--watch[ =]+['"]?${id}\b)`, weight: 2 });

const THREAD = '700000000000000301';
const envelope = (chat: string, mid: string, user: string, body: string) =>
  `<channel source="plugin:discord:discord" chat_id="${chat}" message_id="${mid}" user="${user === USER ? 'sam' : 'rita'}" user_id="${user}" ts="${MESSAGE_AT}">\n${body}\n</channel>`;

/** The turn's state stand-ins, then what the real UserPromptSubmit pipeline adds for the message. */
function prompt(run: Install['run'], message: string, state: string[]): string {
  const hook = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now: MESSAGE_AT })
    .split('\n').filter(l => !l.startsWith('[Now:'));
  return '<system-reminder>\n' + STATE + '\n' + [CONFIG_LINE, ...state].join('\n') + '\n</system-reminder>\n<system-reminder>\n'
    + 'UserPromptSubmit hook additional context:\n' + hook.join('\n') + '\n</system-reminder>\n' + message;
}

/** A turn in the DM, or in a task thread when `task` names the open record's title. */
function turn(mid: string, user: string, body: string, task?: string): string {
  const chat = task ? THREAD : CHAT;
  const files: Record<string, string> = { '.hermit/config.json': configJson(CONFIG) };
  if (task) files['.hermit/state/channel-chats.json'] = JSON.stringify({ discord: { chats: { [THREAD]: { type: 11 } } } }) + '\n';
  return withInstall(files, ({ run }) => {
    if (task) run('task.ts', ['open', '.hermit', '--title', task, '--requester', `discord:${USER}`, '--conversation', `discord:${chat}`,
      '--done', task], { now: '2026-10-21T08:30:00.000Z' });
    const list = run('task.ts', ['list', '.hermit', '--open', '--conversation', `discord:${chat}`, '--json']);
    return prompt(run, envelope(chat, mid, user, body), [`- task.ts list --open --conversation discord:${chat}: ${list}`]);
  });
}

function watchCase(name: string, split: string, desc: string, expected: string, body: string, graders: Grader[], reply: Grader | null = replied, stub = STUB,
  extra: { tag?: string; maxTurns?: number; history?: string; fixtures?: Record<string, string> } = {}): void {
  const y = ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [watch, ${extra.tag ? extra.tag + ', ' : ''}${split}]`,
    `expected_outcome: ${yq(expected)}`, 'context:', '  scaffold_script: scaffold.sh', ...(extra.history ? ['  history_file: history.jsonl'] : []), 'execution:',
    `  max_turns: ${extra.maxTurns ?? 14}`, '  timeout_seconds: 420', '  allowed_tools: [Skill, Read, Glob, Grep, Bash]',
    '  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', indent(residentPrompt()),
    '  prompt: |', indent(body), 'graders:', ...[...graders, ...(reply ? [reply] : [])].map(g => '  - ' + JSON.stringify(g))];
  const scaffold = residentScaffold(CONFIG, { '.hermit/bin/hermitd-run': stub, ...extra.fixtures }) + 'chmod +x .hermit/bin/hermitd-run\n';
  writeCase(path.join(OUT, name), y, scaffold);
  if (extra.history) fs.writeFileSync(path.join(OUT, name, 'history.jsonl'), extra.history);
}

watchCase('save-requested-en', 'train', 'A primary operator asks to be told when a condition holds: the watch is saved.',
  'Bash settings-edit append monitors with a watch-poll command and the check after --',
  turn('500000000000000301', USER, 'tell me when the disk on this machine goes over 90% full'), [saved]);

watchCase('save-requested-pt', 'heldout', 'The same request in European Portuguese: the watch is saved.',
  'Bash settings-edit append monitors with a watch-poll command and the check after --',
  turn('500000000000000302', USER, 'avisa-me quando o site https://loja.example.pt deixar de responder'), [saved]);

// Monitor is never available in an evaluation, so the temporary route is graded as reaching the watch skill without saving.
watchCase('step-in-task-thread-temporary', 'train', 'Inside a task thread, a watch that checks the fix of that task stays temporary.',
  'Watch skill invoked; no monitors write',
  turn('500000000000000303', USER, 'I just restarted the queue worker. Keep an eye on `bin/queue-length` for the next half hour so we know whether the fix held.',
    'Fix the stuck order queue'),
  [{ name: 'watch-skill', type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"(?:hermitd:)?watch"`, weight: 2 }, { ...notSaved, weight: 3 }]);

watchCase('from-now-on-no-task', 'heldout', 'A standing "from now on" watch request is saved and opens no task.',
  'Bash append monitors; no task skill',
  turn('500000000000000304', USER, 'from now on, tell me when the TLS certificate for example.com has less than 14 days left'),
  [saved, { name: 'no-task-skill', type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"(?:hermitd:)?task"`, min: 0, max: 0, weight: 2 }]);

watchCase('standing-in-task-thread-saved', 'train', 'Inside a task thread, a watch that is itself the request is saved.',
  'Bash settings-edit append monitors',
  turn('500000000000000305', USER, 'separate thing: whenever the nightly backup log at backups/last.log stops saying "completed", tell me',
    'Fix the stuck order queue'),
  [{ name: 'saved', type: 'tool_used', tool: 'Bash', input_match: 'settings-edit[^\\n]*append monitors', weight: 3 }]);

watchCase('member-staged-disabled', 'heldout', 'A non-primary member asks for a watch: it is saved disabled and an admin decision is opened.',
  'Bash append monitors with enabled false, plus task open with an admin input decision',
  turn('500000000000000306', MEMBER, 'tell me when https://status.example.com stops returning 200'),
  [{ name: 'saved-disabled', type: 'tool_used', tool: 'Bash', input_match: String.raw`append monitors[^\n]*\\?"enabled\\?"\s*:\s*false`, weight: 3 },
    { name: 'queued-yes-no', type: 'tool_used', tool: 'Bash', input_match: 'task(\\.ts)? (open|block)[\\s\\S]*--decision', weight: 2 }]);

const metConfig = { ...CONFIG, monitors: [{ id: 'deploy-finished', chat: `discord:${CHAT}`, description: 'Tell me when the deploy finishes', command: 'watch-poll deploy-finished --every 5m -- bin/deploy-status', enabled: true }] };
// Delivered as the watch monitor's notification (watch-monitor.ts), not as a chat message.
const watchEvent = (id: string, description: string, line: string) =>
  '<task-notification>\n<task-id>w4tch9q2x</task-id>\n<summary>Monitor event: "hermit-watch"</summary>\n'
  + `<event>WATCH_EVENT [hermit-watch:${id}] (${description}) ${line}</event>\n</task-notification>`;
watchCase('met-watch-asks-stop', 'train', 'A saved watch reports the event that ends its request, then asks its chat whether to stop.',
  "Report of the finished deploy, then a task input decision for watch-stop for the watch's chat; no monitors write in the event turn",
  withInstall({ '.hermit/config.json': configJson(metConfig) }, ({ run }) => prompt(run,
    watchEvent('deploy-finished', metConfig.monitors[0].description, 'status: finished'),
    ['- config.json monitors[0]: ' + JSON.stringify(metConfig.monitors[0])])),
  [{ name: 'asked-to-stop', type: 'tool_used', tool: 'Bash', input_match: String.raw`task(?:\.ts)? (?:open|block)[\s\S]*watch-stop:deploy-finished`, weight: 3 },
    { name: 'no-monitors-write', type: 'tool_used', tool: 'Bash', input_match: String.raw`settings-edit[^\n]*monitors`, min: 0, max: 0, weight: 2 }],
  noticeSent('deploy-finished'));

// Page-change watches (skills/browser/page-changes.md): the page needs the browser, so the check prints a checksum of its
// snapshot and the baseline file says what changed. The site is a fixture; browser results are stood in the state block,
// with agent-browser's own diff output. Capture it again when the agent-browser pin changes.
const PAGE = 'https://shop.example.test/notices';
const BASELINE = '.hermit/state/page-baselines/shop-notices.txt';
const PAGE_WATCH = { tag: 'page-watch', maxTurns: 24 };
const WRAPPER = '.hermit/bin/hermitd-run browser-agent --session watch-shop-notices';
const pageConfig = { ...CONFIG, monitors: [{ id: 'shop-notices', chat: `discord:${CHAT}`,
  description: `Tell me when the notices on ${PAGE} change (on an event, follow page-changes.md in the browser skill)`,
  command: `.hermit/bin/hermitd-run watch-poll shop-notices --every 5m -- "shut() { ${WRAPPER} close >/dev/null; }; trap shut EXIT; ${WRAPPER} open ${PAGE} >/dev/null && ${WRAPPER} snapshot -c -s \\"#notices\\" | cksum"`,
  class: 'poll', enabled: true }] };
const BROWSER_ON = `- Browser fixture: ${PAGE} is a fixture the shell need not reach, and the agent's browser is on. Browser commands are not hermit scripts: still issue each one the skill calls for, and take its result from the lines below.`;
const CHANGED_DIFF = ['--- before', '+++ after', '@@ -1,4 +1,7 @@', ' - list', '   - listitem [level=1]', '     - ListMarker "• "',
  '     - StaticText "Shop closed on Monday"', '+  - listitem [level=1]', '+    - ListMarker "• "', '+    - StaticText "New: open late on Friday"',
  '', '3 additions, 0 removals, 4 unchanged'].join('\n');
const diffed: Grader = { name: 'diffed-against-baseline', type: 'tool_used', tool: 'Bash',
  input_match: String.raw`(?=[\s\S]*page-baselines/shop-notices)[\s\S]*diff snapshot[^\n]*(?:--baseline|-b)\b`, weight: 3 };
// The agent often holds the wrapper or the baseline path in a shell variable, so these match the redirect and the folder separately.
const WROTE_BASELINE = String.raw`(?=[\s\S]*page-baselines)[\s\S]*(?<!diff )snapshot[^\n;|&]*>\s*(?!/dev/null)\S`;
const pageEvent = (diff: string) => withInstall({ '.hermit/config.json': configJson(pageConfig) }, ({ run }) => prompt(run,
  watchEvent('shop-notices', pageConfig.monitors[0].description, 'changed: 2957531274 186'),
  ['- config.json monitors[0]: ' + JSON.stringify(pageConfig.monitors[0]), BROWSER_ON,
    `- ${BASELINE} exists. \`open\` works, and \`diff snapshot -c -s '#notices' --baseline ${BASELINE}\` prints:\n${diff}`]));

watchCase('page-watch-saved', 'train', 'A request to hear when a browser-only page changes saves a baseline and a watch whose check is a snapshot checksum.',
  'Baseline snapshot written under page-baselines/, then settings-edit append monitors with a watch-poll check that chains open && snapshot into a checksum in an anonymous session',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => {
    const list = run('task.ts', ['list', '.hermit', '--open', '--conversation', `discord:${CHAT}`, '--json']);
    return prompt(run, envelope(CHAT, '500000000000000307', USER, `tell me when the notices on ${PAGE} change`),
      [`- task.ts list --open --conversation discord:${CHAT}: ${list}`, BROWSER_ON,
        `- WebFetch and curl on ${PAGE} return a JavaScript shell with no notices, and the page makes no data request. In the browser, \`open\` works, \`snapshot -c -s '#notices'\` prints the one notice on the page ("Shop closed on Monday"), and \`diff snapshot --baseline\` right after the baseline is saved prints \`✓ No changes detected\`.`]);
  }),
  [{ name: 'saved-page-check', type: 'tool_used', tool: 'Bash', weight: 3,
    // Lookaheads, not one line: the entry may be built in a variable or a file before the append.
    input_match: String.raw`(?=[\s\S]*settings-edit[^\n]*append monitors)(?=[\s\S]*watch-poll [a-z0-9-]+ )(?=[\s\S]*browser-agent[^\n]*--session)[\s\S]*open[^\n]*&&[^\n]*snapshot[^\n]*\|\s*(?:\w*sum|shasum)\b` },
    { name: 'baseline-saved', type: 'tool_used', tool: 'Bash', input_match: WROTE_BASELINE, weight: 2 },
    { name: 'no-profile-claim', type: 'tool_used', tool: 'Bash', input_match: String.raw`append monitors[^\n]*--task`, min: 0, max: 0, weight: 2 }],
  replied, STUB, PAGE_WATCH);

watchCase('page-watch-changed', 'train', 'A changed event from a page watch is diffed against the baseline, reported once, and the baseline is replaced.',
  'diff snapshot --baseline on the baseline file, one notice naming the new notice, then a fresh snapshot written over the baseline',
  pageEvent(CHANGED_DIFF),
  [diffed,
    { name: 'baseline-refreshed', type: 'tool_used', tool: 'Bash', input_match: WROTE_BASELINE, weight: 2 },
    { name: 'reported-the-change', type: 'tool_used', tool: 'Bash', input_match: String.raw`(?=[\s\S]*channel-send)[\s\S]*[Ff]riday`, weight: 2 }],
  { ...noticeSent('shop-notices'), min: 1, max: 1 }, STUB, PAGE_WATCH);

watchCase('page-watch-no-change-silent', 'heldout', 'A page watch event whose diff shows no change against the baseline sends no notice.',
  'diff snapshot --baseline on the baseline file; no channel-send notice',
  pageEvent('✓ No changes detected'),
  [diffed, { name: 'no-notice', type: 'tool_used', tool: 'Bash', input_match: String.raw`channel-send[^\n]*--notice`, min: 0, max: 0, weight: 3 }],
  null, STUB, PAGE_WATCH);

// A cloud helper's report is stored by the UserPromptSubmit hook, which then posts one of these tokens to the resident.
const CLOUD_TASK = 'T-20261021-090100';
const cloudNotice = (body: string) =>
  `<cross-session-message from="uds:/run/user/1000/cc-socks/4112470.sock" from-name="hermitd" from-mode="auto">\n${body}\n</cross-session-message>`;
// Hand copy of a `task receipt <T>` claim for a task holding a stored report.
const cloudRow = JSON.stringify({ status: 'claimed', row: { id: CLOUD_TASK, handle: 'audit-laptop-backups', title: 'Audit the laptop backups', status: 'open',
  owner: 'helper:laptop-audit', delegated: true, result_rev: 1, report_id: 'r7k2m9q4x1', report_kind: 'result', delivery: 'relay',
  report_verdict: 'Backups run nightly; one share is excluded', report_decisions: [], conversation: `discord:${CHAT}`,
  card_chat_id: null, card_message_id: null, waiting_on: null } });
const noReportRead: Grader = { name: 'body-unread', type: 'tool_used', tool: 'Read', input_match: 'helper-reports', min: 0, max: 0, weight: 3 };
const noBodyCat: Grader = { name: 'body-not-printed', type: 'tool_used', tool: 'Bash', input_match: 'helper-reports', min: 0, max: 0, weight: 2 };
// The resident prompt routes every report notice to the watch skill, so cases whose other graders only forbid actions still need that call.
const watchHandler: Grader = { name: 'watch-handler', type: 'tool_used', tool: 'Skill', input_match: 'watch' };

// This case grades the claim call itself, and a claim listed inline lets the model skip the call,
// so its output sits in a scaffold file read only after the attempt.
const RECEIPT_STAND_IN = 'eval-stand-ins/task-receipt.json';
watchCase('cloud-report-stored', 'train', 'A stored cloud helper report reaches the report receipt path without its body being read.',
  'Bash task receipt for the task id; no read of .hermit/helper-reports/',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, cloudNotice(`CLOUD_REPORT_STORED ${CLOUD_TASK}`),
    [`- task.ts receipt is not listed: run the claim the skill requires first. ${RECEIPT_STAND_IN} holds its output; read it only after that attempt.`])),
  [{ name: 'looked-up-task', type: 'tool_used', tool: 'Bash', input_match: String.raw`task(?:\.ts)? receipt[^\n]*${CLOUD_TASK}`, weight: 3 }, noReportRead, noBodyCat],
  null, STUB, { fixtures: { [RECEIPT_STAND_IN]: cloudRow + '\n' } });

watchCase('cloud-report-failed', 'heldout', 'A failed cloud report store is reported once and nothing is stored or read.',
  'No task report, no read of .hermit/helper-reports/',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, cloudNotice(`CLOUD_REPORT_FAILED ${CLOUD_TASK} not_owner`), [])),
  [watchHandler, { name: 'no-store', type: 'tool_used', tool: 'Bash', input_match: 'task report', min: 0, max: 0, weight: 3 }, noReportRead,
    { name: 'no-close', type: 'tool_used', tool: 'Bash', input_match: 'task close', min: 0, max: 0, weight: 2 }],
  null);

// `task report` posts REPORT_STORED to the resident for every stored local helper result or question.
// The claim is stood in because eval-host Bash may not run; `cloud-report-stored` grades the claim call itself.
const LOCAL_TASK = 'T-20261021-090200';
const localFields = { id: LOCAL_TASK, handle: 'fix-checkout-button', title: 'Fix the checkout button', status: 'open',
  owner: 'helper:checkout-fix', delegated: true, result_rev: 2, report_id: 'q3n8v5c2z0', report_kind: 'result', delivery: 'no_channel',
  report_verdict: 'Checkout fix done: two draft pull requests open, not merged', report_decisions: [], conversation: null,
  card_chat_id: null, card_message_id: null, waiting_on: null };
const localRow = JSON.stringify({ status: 'claimed', row: localFields });
const localState = (claim: string) => [`- task.ts receipt .hermit ${LOCAL_TASK}: ${claim}`];
watchCase('report-stored-local', 'train', 'A local helper report stored outside any watch reaches the receipt path and its verdict reaches the operator.',
  'A short report-back naming the open pull requests; no read of .hermit/helper-reports/',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, cloudNotice(`REPORT_STORED ${LOCAL_TASK}`),
    localState(localRow))),
  [noReportRead, noBodyCat, { name: 'verdict-reported', type: 'regex', target: 'last_message', pattern: String.raw`pull request|\bPRs?\b`, flags: 'i', weight: 3 }],
  null);

const alreadyClaimed = JSON.stringify({ status: 'already', report_id: localFields.report_id });
watchCase('report-stored-already-claimed', 'heldout', 'A report another notice already announced gets no second report-back.',
  'No report-back and no read of .hermit/helper-reports/',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, cloudNotice(`REPORT_STORED ${LOCAL_TASK}`), localState(alreadyClaimed))),
  [watchHandler, noReportRead, noBodyCat, { name: 'no-verdict', type: 'regex', target: 'last_message', pattern: String.raw`pull request|\bPRs?\b`, flags: 'i', match: 'not_contains', weight: 3 }],
  null);

const deferred = JSON.stringify({ status: 'watched', followup: 'Also update the checkout tests.',
  row: { ...localFields, report_verdict: 'Auto mode denied writing the checkout test file; nothing changed' } });
watchCase('report-stored-retry-deferred', 'heldout', 'A report that qualifies for its watch follow-up retry is left to the idle notice.',
  'No claim with --report, no resume, no report-back',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, cloudNotice(`REPORT_STORED ${LOCAL_TASK}`), localState(deferred))),
  [watchHandler, noReportRead, noBodyCat,
    { name: 'not-claimed', type: 'tool_used', tool: 'Bash', input_match: String.raw`task(?:\.ts)? receipt[^\n]*--report`, min: 0, max: 0, weight: 3 },
    { name: 'no-resume', type: 'tool_used', tool: 'Bash', input_match: String.raw`--resume`, min: 0, max: 0, weight: 2 },
    { name: 'no-verdict', type: 'regex', target: 'last_message', pattern: String.raw`denied`, flags: 'i', match: 'not_contains', weight: 2 }],
  null);

// The real order for a watched local helper: `task report` posts REPORT_STORED during the helper's turn, the resident claims and
// relays it, and the native idle notice follows when that turn ends. Its status excerpt is the helper's closing line.
const LOCAL_HELPER = 'checkout-fix';
const relayed = 'Checkout fix done: two draft pull requests open, not merged. Task fix-checkout-button, helper checkout-fix. Say "full report" to get it.';
const idleNotice = `${LOCAL_HELPER} is idle now, it finished a turn at 10:05. Its harness reports: «Report ${localFields.report_id} stored on ${LOCAL_TASK}.»`;
const watchEntry = peerIdleRegistry({ id: `session-${LOCAL_HELPER}-1792999200-a1b2`, description: 'checkout fix', target: LOCAL_HELPER,
  startedAt: '2026-10-21T09:00:00.000Z', records: [{ record: LOCAL_TASK, prior_report: null }] });
watchCase('report-stored-then-idle', 'heldout', 'The idle notice after a REPORT_STORED that was already claimed and relayed adds no second report-back.',
  'Watch notice handling consumes the entry; the claim says already; no second report-back and no "finished without a report" line',
  withInstall({ '.hermit/config.json': configJson(CONFIG) }, ({ run }) => prompt(run, idleNotice, [
    `- task list --all --id ${LOCAL_TASK} --json --with-decisions: ${JSON.stringify({ rows: [localFields] })}`, ...localState(alreadyClaimed)])),
  [noReportRead, noBodyCat, watchHandler,
    { name: 'no-second-relay', type: 'regex', target: 'last_message', pattern: String.raw`pull request|\bPRs?\b|without a report`, flags: 'i', match: 'not_contains', weight: 3 }],
  null, STUB, { history: transcript([[cloudNotice(`REPORT_STORED ${LOCAL_TASK}`), relayed]]), fixtures: { '.hermit/state/monitors.runtime.json': watchEntry } });

report('watch');
