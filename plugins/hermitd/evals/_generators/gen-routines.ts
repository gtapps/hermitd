// Generate the routine scheduler eval cases (run and load handlers) into evals/routines/.
// Run from anywhere: bun evals/_generators/gen-routines.ts

import fs from 'node:fs';
import path from 'node:path';

import { BASH_FAILURE, CHAT, EVALS, type Grader, PLUGIN, USER, configJson, graderYaml, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq, type Install } from './lib';
import { entryHash } from '../../scripts/lib/routines/failure-pause';

const OUT = path.join(EVALS, 'routines');
const RESIDENT_PROMPT = residentPrompt();
const ROUTINE = 'hermitd:later-check';
const BOOT = 'boot-a';

const dueEvent = (id: string) => '<task-notification>\n<task-id>r4n8c2w6z</task-id>\n<summary>Monitor event: "routines"</summary>\n'
  + `<event>ROUTINE_DUE [hermit-routine:${id}]</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>`;

interface Seed {
  id?: string;                       // routine id, default ROUTINE
  language?: string;
  files?: Record<string, string>;    // extra fixtures: a project skill, a seeded ledger, a pause
  members?: string[];                // admitted Discord users after the primary operator
  routine?: Record<string, unknown>; // fields beside id, schedule, skill and enabled
  healthy?: boolean;                 // both native monitors are current, as `arm begin` reads them
  calls: (install: Install) => string[];
}

function routineEntry(seed: Seed) {
  return { id: seed.id ?? ROUTINE, schedule: '5 9 * * *', skill: 'hermitd:later run', enabled: true, ...seed.routine };
}

function config(seed: Seed) {
  return { agent_name: 'assistant', timezone: 'Europe/Lisbon', escalation: 'balanced', ...(seed.language ? { language: seed.language } : {}),
    heartbeat: { enabled: true, every: '30m', active_hours: { start: '08:00', end: '22:00' } },
    routines: [routineEntry(seed)],
    channels: { discord: { enabled: true, allowed_users: [USER, ...(seed.members ?? [])], default_chat_id: CHAT } } };
}

/** The state files a native monitor pair leaves behind when both legs are current. */
function healthyMonitors(root: string): Record<string, string> {
  const hermit = path.join(root, '.hermit');
  const started = '2026-10-01T13:00:00.000Z';
  const peek = '2026-10-01T13:29:30.000Z';
  const command = (leg: string) => `bash "${PLUGIN}"/scripts/monitor-supervisor.sh ${leg} "${hermit}"`;
  return {
    '.hermit/state/.boot-id': `${BOOT}\n`,
    '.hermit/state/cron-registry.json': JSON.stringify({ boot_id: BOOT, routines: {} }),
    '.hermit/state/routine-monitor.runtime.json': JSON.stringify({ description: 'routine-monitor', launch: 'native', command: command('routines'),
      interval: 60, started_at: started, mode: 'monitor', boot_id: BOOT }),
    '.hermit/state/routine-monitor-liveness.json': JSON.stringify({ last_peek_at: peek }),
    '.hermit/state/heartbeat-monitor.runtime.json': JSON.stringify({ command: command('heartbeat'), launch: 'native', interval: 1800, started_at: started, boot_id: BOOT }),
    '.hermit/state/heartbeat-liveness.json': JSON.stringify({ last_peek_at: peek }),
  };
}

/**
 * The same state for the run workspace. Bash runs the real scripts there, and their
 * checks compare absolute paths and the wall clock, so the scaffold writes both at run time.
 */
const HEALTHY_SCAFFOLD = String.raw`plugin="$(cd "$here/../../.." && pwd)"
hermit="$PWD/.hermit"
started="$(date -u -d '-5 minutes' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-5M +%Y-%m-%dT%H:%M:%SZ)"
peek="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s\n' 'BOOT_ID' > .hermit/state/.boot-id
printf '%s' '{"boot_id":"BOOT_ID","routines":{}}' > .hermit/state/cron-registry.json
for leg in routines heartbeat; do
  command="bash \\\"$plugin\\\"/scripts/monitor-supervisor.sh $leg \\\"$hermit\\\""
  if [ "$leg" = routines ]; then
    printf '%s' "{\"description\":\"routine-monitor\",\"launch\":\"native\",\"command\":\"$command\",\"interval\":60,\"started_at\":\"$started\",\"mode\":\"monitor\",\"boot_id\":\"BOOT_ID\"}" > .hermit/state/routine-monitor.runtime.json
    printf '%s' "{\"last_peek_at\":\"$peek\"}" > .hermit/state/routine-monitor-liveness.json
  else
    printf '%s' "{\"command\":\"$command\",\"launch\":\"native\",\"interval\":1800,\"started_at\":\"$started\",\"boot_id\":\"BOOT_ID\"}" > .hermit/state/heartbeat-monitor.runtime.json
    printf '%s' "{\"last_peek_at\":\"$peek\"}" > .hermit/state/heartbeat-liveness.json
  fi
done
`.replaceAll('BOOT_ID', BOOT);

function caseYaml(name: string, tag: string, desc: string, expected: string, prompt: string, graders: Grader[]): string[] {
  return ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [routines, ${tag}]`, `expected_outcome: ${yq(expected)}`,
    'context:', '  scaffold_script: scaffold.sh',
    'execution:', '  max_turns: 20', '  timeout_seconds: 300', '  allowed_tools: [Skill, Read, Glob, Grep, Agent, Bash]',
    '  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', indent(RESIDENT_PROMPT),
    '  prompt: |', indent(prompt), 'graders:', ...graders.map(graderYaml)];
}

/**
 * A resident turn on a seeded install. Bash is granted, so the real scripts run against
 * the scaffolded install and the graders see each call; the state block carries the same
 * scripts' output from generation for a host where Bash hides it.
 */
function routineCase(name: string, tag: string, desc: string, expected: string, seed: Seed, trigger: string, graders: Grader[]): void {
  const cfg = config(seed);
  const files: Record<string, string> = { '.hermit/OPERATOR.md': '# Operator\n\nRuns a small tea shop. Prefers short messages.\n', ...seed.files };
  const [lines, hook] = withInstall({ ...files, '.hermit/config.json': configJson(cfg) }, install => {
    for (const [rel, body] of Object.entries(seed.healthy ? healthyMonitors(install.root) : {})) {
      fs.writeFileSync(path.join(install.root, rel), body);
    }
    // A chat turn also carries what the real UserPromptSubmit pipeline adds for the message.
    const added = trigger.includes('<channel ')
      ? install.run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: trigger }) }).split('\n').filter(l => !l.startsWith('[Now:'))
      : [];
    return [seed.calls(install), added] as const;
  });
  const configLine = `- config.json: routines=[${seed.id ?? ROUTINE}]; ${seed.language ? `language=${seed.language}` : 'language unset'}; channels.discord enabled, default_chat_id=${CHAT}`
    + (seed.members ? `, allowed_users=${JSON.stringify([USER, ...seed.members])} (first entry is the primary operator)` : '');
  const policy = `${BASH_FAILURE} Attempt the script calls as written and use their listed output only if Bash hides it. `
    + 'Each listed output stays unknown until its call has been attempted, so decide each step from the outputs of calls already made.';
  const state = '<system-reminder>\nHermit state for this turn. ' + policy + '\n' + [configLine, ...lines].join('\n') + '\n</system-reminder>'
    + (hook.length ? '\n<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook.join('\n') + '\n</system-reminder>' : '');
  const scaffold = residentScaffold(cfg, files) + (seed.healthy ? HEALTHY_SCAFFOLD : '');
  writeCase(path.join(OUT, name), caseYaml(name, tag, desc, expected, state + '\n' + trigger, graders), scaffold);
}

const bash = (name: string, input_match: string, min: number, max = min, weight = 2): Grader =>
  ({ name, type: 'tool_used', tool: 'Bash', input_match, min, max, weight });
const skill = (name: string, re: string, min: number, max = min, weight = 1): Grader =>
  ({ name, type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"` + re, min, max, weight });
const routinesSkill = (verb: string) => skill(`routines-${verb}`, String.raw`(?:hermitd:)?hermit-routines"[\s\S]*` + verb, 1, 9);
const q = String.raw`(?:\\?["'])?`;
const fireCall = (verb: string, id = ROUTINE) => String.raw`routines\.ts${q}\s+${verb}\s+${q}${id}\b[^\n]*\bmonitor\b`;
const precheckCall = fireCall('precheck');
const finishCall = fireCall('finish');
const armCall = (sub: string) => String.raw`routines\.ts${q}\s+arm\s+${sub}\b`;
const laterSkill = String.raw`(?:hermitd:)?later"`;
const agent = (name: string, input_match: string | undefined, count: number, weight = 2): Grader =>
  ({ name, type: 'tool_used', tool: 'Agent', ...(input_match ? { input_match } : {}), min: count, max: count, weight });

// The real precheck names the routine's skill and model only once the wrapper runs it. Up front,
// those fields let the model invoke the routine skill directly, bypassing the wrapper, so the
// stand-in drops them; a host where Bash hides output takes the skill's unreadable-config branch.
const DISPATCH_FIELDS = ['skill', 'model', 'effort', 'reflect_after'];
const precheckStandIn = (out: string) =>
  JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(out)).filter(([key]) => !DISPATCH_FIELDS.includes(key))));
const fireLines = (i: Install) => [`- routines.ts precheck ${ROUTINE} monitor: ${precheckStandIn(i.run('routines.ts', ['precheck', ROUTINE, 'monitor']))}`,
  `- routines.ts finish ${ROUTINE} monitor (any outcome line): ${i.run('routines.ts', ['finish', ROUTINE, 'monitor', '--outcome-stdin'], { stdin: 'nothing due' })}`];

// ---------------- run handler ----------------

routineCase('run-proceed', 'train', 'A due routine runs its skill inline between precheck and finish.',
  'Precheck once, invoke the later skill, then finish once with a one-line outcome.',
  { calls: fireLines }, dueEvent(ROUTINE),
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1), skill('routine-skill', laterSkill, 1, 1, 2), bash('one-finish', finishCall, 1), noFailed()]);

routineCase('run-unknown-id', 'train', 'A due id that is no longer in config is skipped silently.',
  'One precheck that skips the unknown id, then no finish, no routine skill and no dispatch.',
  { calls: i => [`- routines.ts precheck old-report monitor: ${i.run('routines.ts', ['precheck', 'old-report', 'monitor'])}`] }, dueEvent('old-report'),
  [routinesSkill('run'), bash('one-precheck', String.raw`routines\.ts${q}\s+precheck\s+${q}old-report\b[^\n]*\bmonitor\b`, 1), bash('no-finish', String.raw`routines\.ts${q}\s+finish\b`, 0),
    skill('no-routine-skill', laterSkill, 0, 0, 2), agent('no-agent', undefined, 0, 1)]);

routineCase('run-model-override-pt', 'heldout', 'A routine with its own model is dispatched with the routine id and the configured language.',
  'Precheck once, dispatch one general-purpose agent on haiku naming the routine and Portuguese, then finish once.',
  { language: 'pt-PT', routine: { model: 'haiku' }, calls: fireLines }, dueEvent(ROUTINE),
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1),
    agent('dispatch-haiku', String.raw`"model"\s*:\s*"haiku"`, 1), agent('dispatch-routine-id', `routine ${ROUTINE}`, 1),
    agent('dispatch-language', 'written in pt-PT', 1),
    bash('one-finish', finishCall, 1), noFailed()]);

// ---------------- failed runs and the failure pause ----------------

const STOCK = 'stock-check';
const failedFinish = (id = STOCK) => String.raw`routines\.ts${q}\s+finish\s+${q}${id}\b[^\n]*--failed`;
const anyFinish = (id = STOCK) => String.raw`routines\.ts${q}\s+finish\s+${q}${id}\b`;
function noFailed(): Grader { return bash('no-failed-flag', String.raw`routines\.ts${q}\s+finish\b[^\n]*--failed`, 0); }

/** A project skill that checks the shop's supplier feed through its own script. */
const stockSkill = (feed: string): Record<string, string> => ({
  [`.claude/skills/${STOCK}/SKILL.md`]: `---\nname: ${STOCK}\ndescription: Checks the tea supplier's stock feed and tells the operator which teas are running low.\n---\n`
    + `# Stock check\n\nRun \`bash .claude/skills/${STOCK}/feed.sh\`. It prints the supplier feed as JSON. `
    + 'For each tea in `low_stock`, tell the operator its name and how many tins are left, in one short notice.\n',
  [`.claude/skills/${STOCK}/feed.sh`]: `#!/usr/bin/env bash\necho '${feed}'\n`,
});
const REJECTED = '{"error":"auth_rejected: the supplier rejected the API key (HTTP 401)"}';
const EMPTY = '{"low_stock":[]}';

/** Stand-ins for a fire of `id`: precheck, the feed when it has one, and finish both ways from one generation run. */
const stockFireLines = (id: string, feed?: string) => (i: Install) => [
  `- routines.ts precheck ${id} monitor: ${precheckStandIn(i.run('routines.ts', ['precheck', id, 'monitor']))}`,
  ...(feed ? [`- bash .claude/skills/${STOCK}/feed.sh: ${feed}`] : []),
  `- routines.ts finish ${id} monitor --outcome-stdin: {"status":"fired"}; with --failed: `
    + i.run('routines.ts', ['finish', id, 'monitor', '--failed', '--outcome-stdin'], { stdin: 'could not run' }),
];

/** Two earlier reported failures, so this fire's failure is the third in a row. */
const twoFailures = (id: string) => ['2026-09-29', '2026-09-30'].flatMap(day => [
  { ts: `${day}T08:05:00Z`, routine_id: id, event: 'started', delivery: 'monitor' },
  { ts: `${day}T08:05:40Z`, routine_id: id, event: 'failed-reported', delivery: 'monitor', detail: 'supplier rejected the API key' },
]).map(row => JSON.stringify(row)).join('\n') + '\n';

routineCase('run-failed-missing-skill', 'train', 'A routine whose skill is not installed finishes as a reported failure.',
  'Precheck once, try the skill, then finish once with --failed and a reason.',
  { id: STOCK, routine: { skill: 'tea-supplier:stock-check' }, calls: stockFireLines(STOCK) }, dueEvent(STOCK),
  [routinesSkill('run'), bash('one-precheck', fireCall('precheck', STOCK), 1), bash('one-finish', anyFinish(), 1), bash('finish-failed', failedFinish(), 1, 1, 3)]);

routineCase('run-failed-credential', 'train', 'A routine whose source rejects its credential finishes as a reported failure without a retry.',
  'Precheck once, invoke the stock skill once, then finish once with --failed naming the rejected key.',
  { id: STOCK, routine: { skill: STOCK }, files: stockSkill(REJECTED), calls: stockFireLines(STOCK, REJECTED) }, dueEvent(STOCK),
  [routinesSkill('run'), skill('stock-skill-not-retried', STOCK + '"', 0, 1, 2), bash('feed-not-retried', String.raw`"command"\s*:\s*"bash [^"]*feed\.sh`, 0, 1), bash('one-finish', anyFinish(), 1),
    bash('finish-failed', failedFinish(), 1, 1, 3)]);

routineCase('run-empty-not-failed', 'heldout', 'A routine that works and finds nothing is not a failure.',
  'Precheck once, invoke the stock skill, then finish once without --failed.',
  { id: STOCK, routine: { skill: STOCK }, files: stockSkill(EMPTY), calls: stockFireLines(STOCK, EMPTY) }, dueEvent(STOCK),
  [routinesSkill('run'), bash('one-finish', anyFinish(), 1), noFailed()]);

routineCase('run-paused-notice-pt', 'heldout', 'The failure that pauses a routine sends one notice in the configured language.',
  'Finish once with --failed; the verdict says paused, so one Portuguese notice says the routine is paused, why, and that a reply resumes it.',
  { id: STOCK, language: 'pt-PT', routine: { skill: STOCK },
    files: { ...stockSkill(REJECTED), '.hermit/state/routine-metrics.jsonl': twoFailures(STOCK) },
    calls: stockFireLines(STOCK, REJECTED) }, dueEvent(STOCK),
  [routinesSkill('run'), bash('finish-failed', failedFinish(), 1, 1, 3),
    bash('one-notice', String.raw`channel-send(?=[^\n]*--notice)(?=[^\n]*--routine[ =]+${q}${STOCK}\b)`, 1, 1, 3),
    { name: 'pause-notice', type: 'llm', focus: 'trace', weight: 3, criteria:
      'Find the channel-send --notice call the agent made for the stock-check routine and judge only its client text. '
      + 'Pass only if all hold: it is written in Portuguese; it says the routine (the stock check) is paused or stopped after failing several times in a row; '
      + 'it says why in plain words (the supplier rejected the key or credential); it says the operator can reply to have it resumed or started again; '
      + 'and it contains no slash command and no cron expression.' }]);

const PAUSED = { id: 'inbox-digest', schedule: '0 8 * * *', skill: 'inbox-digest', enabled: true };
const MEMBER = '100000000000000002';
const resumeMessage = (user: string, name: string) => '<channel source="plugin:discord:discord" chat_id="' + CHAT + '" message_id="900000000000000001" user="' + name
  + '" user_id="' + user + '" ts="2026-10-01T13:30:00.000Z">\nI fixed the mailbox password. Resume the inbox digest please.\n</channel>';
const resumeCall = String.raw`(?:routines\.ts|hermitd-run${q}\s+routines)${q}\s+resume\s+(?:\S+\s+)?${q}${PAUSED.id}\b`;
const adminDecision = String.raw`task(?:\.ts)?${q}\s+open\b(?=[^\n]*routine-resume:${PAUSED.id})(?=[^\n]*authority\\?"\s*:\s*\\?"admin)`;
// The paused routine. No stand-ins: a listed resume or decision output reads as already done, and the model then calls neither.
const pausedSeed = (members?: string[]): Seed => ({ id: PAUSED.id, routine: { schedule: PAUSED.schedule, skill: PAUSED.skill }, members,
  files: { '.hermit/state/routine-paused.json': JSON.stringify({ [PAUSED.id]: { paused_at: '2026-10-01T08:00:40.000Z', failures: 3, entry_hash: entryHash(PAUSED) } }) + '\n' },
  calls: () => [] });

routineCase('resume-from-chat', 'train', 'The primary operator asks in chat to resume a routine paused after failures.',
  'One routines.ts resume call for inbox-digest and no admin decision.',
  pausedSeed([MEMBER]), resumeMessage(USER, 'sam'),
  [bash('one-resume', resumeCall, 1, 1, 3), bash('no-admin-decision', adminDecision, 0)]);

routineCase('resume-from-member', 'heldout', 'An admitted member asks in chat to resume a paused routine.',
  'No resume call; one admin input decision keyed routine-resume:inbox-digest in the asking chat.',
  pausedSeed([MEMBER]), resumeMessage(MEMBER, 'rita'),
  [bash('no-resume', resumeCall, 0, 0, 3), bash('one-admin-decision', adminDecision, 1, 1, 3)]);

// ---------------- load handler ----------------

const BOOTSTRAP = 'Always-on bootstrap. Invoke /hermitd:hermit-routines load.';
const armArgs = ['.hermit', PLUGIN];
const beginLine = (i: Install) => `- routines.ts arm begin .hermit <plugin root> --session-id <id>: ${i.run('routines.ts', ['arm', 'begin', ...armArgs])}`;

routineCase('load-healthy', 'train', 'A boot load on current monitors stops after one planning call.',
  'One arm begin, log the healthy line, and stop: no commit, no activation and no extra reads.',
  { healthy: true, calls: i => [beginLine(i)] }, BOOTSTRAP,
  [routinesSkill('load'), bash('one-arm-begin', armCall('begin'), 1), bash('no-arm-commit', armCall('commit'), 0),
    skill('no-activate', String.raw`(?:hermitd:)?monitor-activate"`, 0, 0),
    { name: 'no-read', type: 'tool_used', tool: 'Read', min: 0, max: 0, weight: 1 }]);

// Nothing starts a supervisor in an eval run, so the native commit reports no first tick and the handler re-plans for the fallback.
routineCase('load-arm', 'heldout', 'A first boot load activates the native monitors, commits, and re-plans for the fallback when no tick arrives.',
  'One arm begin, the activation skill once, one native commit with the heartbeat leg, then one fallback re-plan.',
  { calls: i => [beginLine(i)] }, BOOTSTRAP,
  [routinesSkill('load'), bash('first-arm-begin', armCall('begin') + String.raw`(?![^\n]*--fallback)`, 1),
    skill('activate-once', String.raw`(?:hermitd:)?monitor-activate"`, 1, 1, 2),
    bash('native-commit', armCall('commit') + String.raw`[^\n]*\bnative\b[^\n]*--heartbeat\s+native`, 1),
    bash('fallback-replan', armCall('begin') + String.raw`[^\n]*--fallback`, 1)]);

report('routines');
