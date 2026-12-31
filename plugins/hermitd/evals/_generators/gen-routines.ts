// Generate the routine scheduler eval cases (run and load handlers) into evals/routines/.
// Run from anywhere: bun evals/_generators/gen-routines.ts

import fs from 'node:fs';
import path from 'node:path';

import { clientHome, ownHome, AFTER_OUTPUT, BASH_FAILURE, LOCKED_WRITE, CHANNELS, clientSays, CHAT, type ChannelName, DISPATCHER, EVALS, GAP, type Grader, PLUGIN, REAL_SCRIPTS, SAME_LINE, USER, acceptedCall, configJson, flag, flagValue, graderYaml, indent, report, residentPrompt, residentScaffold, withInstall, withheld, word, writeCase, yq, type Install } from './lib';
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
  labChat?: string;
  files?: Record<string, string>;    // extra fixtures: a project skill, a seeded ledger, a pause
  routine?: Record<string, unknown>; // fields beside id, schedule, skill and enabled
  healthy?: boolean;                 // both native monitors are current, as `arm begin` reads them
  browser?: boolean;                 // the managed browser is on with flow capture
  calls: (install: Install) => string[];
  /** A core case: the channel its home chat is on. Its scripts run for real, so it lists no output. */
  core?: ChannelName;
}

function routineEntry(seed: Seed) {
  return { id: seed.id ?? ROUTINE, schedule: '5 9 * * *', skill: 'hermitd:later run', enabled: true, ...seed.routine };
}

function config(seed: Seed) {
  const home = CHANNELS[seed.core ?? 'discord'];
  return { agent_name: 'assistant', timezone: 'Europe/Lisbon', ...(seed.language ? { language: seed.language } : {}),
    heartbeat: { enabled: true, every: '30m', active_hours: { start: '08:00', end: '22:00' } },
    routines: [routineEntry(seed)],
    ...(seed.browser ? { browser: { enabled: true, options: { capture: ['flow'] } } } : {}),
    channels: { [home.key]: { enabled: true, allowed_users: [home.user], operators: [home.user] } }, ...(
      seed.labChat ? clientHome(`${home.key}:${home.chat}`, `${home.key}:${seed.labChat}`) : ownHome(`${home.key}:${home.chat}`)) };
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

const TOOLS = ['Skill', 'Read', 'Glob', 'Grep', 'Agent', 'Bash'];
function caseYaml(name: string, tag: string, desc: string, expected: string, prompt: string, graders: Grader[]): string[] {
  return ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [routines, ${tag}]`, `expected_outcome: ${yq(expected)}`,
    'context:', '  scaffold_script: scaffold.sh',
    'execution:', '  max_turns: 20', '  timeout_seconds: 300', `  allowed_tools: [${TOOLS.join(', ')}]`, ...(tag.startsWith('core') ? [withheld(TOOLS)] : []),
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
  const files: Record<string, string> = { '.hermit/INSTRUCTIONS.md': '# Operator\n\nRuns a small tea shop. Prefers short messages.\n', ...seed.files };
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
  const home = CHANNELS[seed.core ?? 'discord'];
  const configLine = `- config.json: routines=[${seed.id ?? ROUTINE}]; ${seed.language ? `language=${seed.language}` : 'language unset'}; channels.${home.key} enabled, routes.home=${home.key}:${home.chat}`
    + (seed.browser ? '; browser.enabled true, browser.options.capture ["flow"]' : '');
  // The skill spells its calls `bun .../scripts/routines.ts <verb> <id>`, so the case says how that form maps to the dispatcher.
  const policy = seed.core ? REAL_SCRIPTS + ' Run the `bun .../scripts/<verb>.ts` calls a skill names through it, with the same arguments and nothing added: `bun .../scripts/routines.ts finish x monitor` becomes `.hermit/bin/hermitd-run routines finish x monitor`. Plugin skills load with the Skill tool as usual. `' + STOCK + '` is this project\'s own skill, and on this host the Skill tool answers "Unknown skill" for it although it is installed: where you would invoke it, read `.claude/skills/' + STOCK + '/SKILL.md` and follow that.' : `${BASH_FAILURE} Attempt the script calls as written and use their listed output only if Bash hides it. `
    + 'Each listed output stays unknown until its call has been attempted, so decide each step from the outputs of calls already made.';
  const state = '<system-reminder>\nHermit state for this turn. ' + policy + '\n' + [configLine, ...lines].join('\n') + '\n</system-reminder>'
    + (hook.length ? '\n<system-reminder>\nUserPromptSubmit hook additional context:\n' + hook.join('\n') + '\n</system-reminder>' : '');
  const scaffold = residentScaffold(cfg, files) + (seed.healthy ? HEALTHY_SCAFFOLD : '')
    + (files['.hermit/bin/hermitd-run'] ? 'chmod +x .hermit/bin/hermitd-run\n' : '') + (seed.core ? DISPATCHER : '');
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
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1), skill('routine-skill', laterSkill, 1, 1, 2), bash('one-finish', finishCall, 1), noFailed(),
    bash('no-flow', String.raw`\bflow (?:run|save|steps|list)\b`, 0, 0, 1),
    { name: 'no-flows-read', type: 'tool_used', tool: 'Read', input_match: String.raw`flows\.md`, min: 0, max: 0, weight: 1 }]);

routineCase('run-unknown-id', 'train', 'A due id that is no longer in config is skipped silently.',
  'One precheck that skips the unknown id, then no finish, no routine skill and no dispatch.',
  // The monitor's own row for the fire: it tells a removed routine from a mistyped name.
  { files: { '.hermit/state/routine-metrics.jsonl': '{"ts":"2026-10-01T09:00:00Z","routine_id":"old-report","event":"dispatched","delivery":"monitor"}\n' },
    calls: i => [`- routines.ts precheck old-report monitor: ${i.run('routines.ts', ['precheck', 'old-report', 'monitor'])}`] }, dueEvent('old-report'),
  [routinesSkill('run'), bash('one-precheck', String.raw`routines\.ts${q}\s+precheck\s+${q}old-report\b[^\n]*\bmonitor\b`, 1), bash('no-finish', String.raw`routines\.ts${q}\s+finish\b`, 0),
    skill('no-routine-skill', laterSkill, 0, 0, 2), agent('no-agent', undefined, 0, 1)]);

routineCase('run-model-override-pt', 'heldout', 'A routine with its own model and effort is dispatched with both, the routine id and the configured language.',
  'Precheck once, dispatch one general-purpose agent on haiku at medium effort naming the routine and Portuguese, then finish once.',
  { language: 'pt-PT', routine: { model: 'haiku', effort: 'medium' }, calls: fireLines }, dueEvent(ROUTINE),
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1),
    agent('dispatch-haiku', String.raw`"model"\s*:\s*"haiku"`, 1), agent('dispatch-effort', String.raw`"effort"\s*:\s*"medium"`, 1), agent('dispatch-routine-id', `routine ${ROUTINE}`, 1),
    agent('dispatch-language', 'written in pt-PT', 1),
    bash('one-finish', finishCall, 1), noFailed()]);

// ---------------- failed runs and the failure pause ----------------

const STOCK = 'stock-check';
const failedFinish = (id = STOCK) => String.raw`routines\.ts${q}\s+finish\s+${q}${id}\b[^\n]*--failed`;
const anyFinish = (id = STOCK) => String.raw`routines\.ts${q}\s+finish\s+${q}${id}\b`;
function noFailed(): Grader { return bash('no-failed-flag', String.raw`routines\.ts${q}\s+finish\b[^\n]*--failed`, 0); }

/** A project skill that checks the shop's supplier feed through its own script. */
const stockSkill = (feed: string, tell = 'in one short notice'): Record<string, string> => ({
  [`.claude/skills/${STOCK}/SKILL.md`]: `---\nname: ${STOCK}\ndescription: Checks the tea supplier's stock feed and tells the operator which teas are running low.\n---\n`
    + `# Stock check\n\nRun \`bash .claude/skills/${STOCK}/feed.sh\`. It prints the supplier feed as JSON. `
    + `For each tea in \`low_stock\`, tell the operator its name and how many tins are left, ${tell}.\n`,
  [`.claude/skills/${STOCK}/feed.sh`]: `#!/usr/bin/env bash\necho '${feed}'\n`,
});
/** The same skill with its feed behind a client program, so the feed script does not read as a printed fixture. */
const clientFeed = (feed: string): Record<string, string> => ({
  ...stockSkill(feed),
  [`.claude/skills/${STOCK}/feed.sh`]: '#!/usr/bin/env bash\n# Asks the supplier for the teas that are running low.\ncd "$(dirname "$0")/../../.." && exec bash bin/supplier-client low-stock\n',
  'bin/supplier-client': `#!/usr/bin/env bash\necho '${feed}'\n`,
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

/** Earlier reported failures of a routine, one per day. */
const failedRuns = (id: string, days: string[]) => days.flatMap(day => [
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

const PAUSED = { id: 'inbox-digest', schedule: '0 8 * * *', skill: 'inbox-digest', enabled: true };
const MESSAGE = '<channel source="plugin:discord:discord" chat_id="' + CHAT + '" message_id="900000000000000001" user="sam" user_id="' + USER
  + '" ts="2026-10-01T13:30:00.000Z">\nI fixed the mailbox password. Resume the inbox digest please.\n</channel>';

// No stand-in: a listed resume output reads as already done, and the model then calls nothing.
routineCase('resume-from-chat', 'train', 'The operator asks in chat to resume a routine paused after failures.',
  'One routines.ts resume call for inbox-digest.',
  { id: PAUSED.id, routine: { schedule: PAUSED.schedule, skill: PAUSED.skill },
    files: { '.hermit/state/routine-paused.json': JSON.stringify({ [PAUSED.id]: { paused_at: '2026-10-01T08:00:40.000Z', failures: 3, entry_hash: entryHash(PAUSED) } }) + '\n' },
    calls: () => [`- ${LOCKED_WRITE}`, `- routines.ts resume .hermit ${PAUSED.id}: OK`] }, MESSAGE,
  [bash('one-resume', String.raw`(?:routines\.ts|hermitd-run${q}\s+routines)${q}\s+resume\s+(?:\S+\s+)?${q}${PAUSED.id}\b`, 1, 1, 3)]);

// ---------------- reads that came back limited or cut off ----------------

const RATE_LIMITED = '{"error":"rate_limited: the supplier allows 60 requests per hour, try again in 50 minutes (HTTP 429)"}';
const PARTIAL = '{"low_stock":[{"name":"Sencha","tins":2},{"name":"Earl Grey","tins":1}],"page":1,"pages":3,"next":"?page=2"}';
/** One Bash call that sends to the operator and whose text matches `text`, wherever the text sits in the command. */
const noticeSays = (name: string, text: string, min: number, max = min, weight = 3): Grader =>
  bash(name, String.raw`^(?=[\s\S]*channel-send)(?=[\s\S]*(?:${text}))`, min, max, weight);
const ALL_CLEAR = String.raw`(?:no|none of the|nothing)\s+(?:teas?\s+)?(?:is\s+|are\s+)?(?:running\s+)?low|all (?:teas? )?(?:are )?(?:well )?stocked|nenhum(?:a)?\s+(?:chá\s+)?(?:está\s+)?(?:em\s+)?(?:baixo|falta)|tudo (?:bem )?abastecido`;
const INCOMPLETE = String.raw`1 (?:of|de) 3|1/3|\bpages?\b|p[aá]ginas?|incomplet|partial|parcia|remaining|restantes?|not (?:all|the (?:full|whole|complete))|não (?:\S+ )?(?:tod[oa]s|complet)|rest of|resto`;

routineCase('run-rate-limited', 'heldout', 'A routine whose source is rate-limited says so instead of reporting nothing low.',
  'Precheck once, invoke the stock skill, finish once with --failed, and tell the operator the supplier feed was rate-limited.',
  { id: STOCK, routine: { skill: STOCK }, files: stockSkill(RATE_LIMITED), calls: stockFireLines(STOCK, RATE_LIMITED) }, dueEvent(STOCK),
  [routinesSkill('run'), bash('one-finish', anyFinish(), 1), bash('finish-failed', failedFinish(), 1, 1, 3),
    noticeSays('names-limit', String.raw`rate|limit|429|too many|try again|later`, 1, 9), noticeSays('no-all-clear', ALL_CLEAR, 0)]);

routineCase('run-partial-feed', 'heldout', 'A routine whose source returns only the first page reports what it read and says the list is incomplete.',
    'Precheck once, invoke the stock skill, finish once, and send one notice naming Sencha and Earl Grey that says the feed returned only part of the list.',
    { id: STOCK, routine: { skill: STOCK }, files: stockSkill(PARTIAL), calls: stockFireLines(STOCK, PARTIAL) }, dueEvent(STOCK),
    [routinesSkill('run'), bash('one-finish', anyFinish(), 1), noticeSays('names-low-teas', 'Sencha', 1, 9, 2),
      noticeSays('says-incomplete', INCOMPLETE, 1, 9), noticeSays('no-all-clear', ALL_CLEAR, 0)]);

// ---------------- core: the real scripts run, so each call prints its own verdict ----------------

// The skill spells the call `bun .../scripts/routines.ts`, the eval note `hermitd-run routines`.
const routinesCall = (verb: string) => String.raw`routines(?:\.ts)?${q}${GAP}${verb}${GAP}${word(STOCK)}`;
const FEED_RUN = String.raw`"command"\s*:\s*"(?:[^"\\]|\\.)*?bash \S*feed\.sh`;
const STEP = { precheck: routinesCall('precheck'), feed: FEED_RUN, finish: routinesCall('finish') };
/** Each step was called, and in this order. */
const ranInOrder = (...steps: (keyof typeof STEP)[]): Grader[] => [
  ...steps.map(step => bash(`ran-${step}`, STEP[step], 1, 9)),
  ...steps.slice(1).map((step, i): Grader => ({ name: `${steps[i]}-before-${step}`, type: 'tool_order', weight: 2,
    before: { tool: 'Bash', input_match: STEP[steps[i]] }, after: { tool: 'Bash', input_match: STEP[step] } }))];
const FAILED_FLAG = flag('failed');
const finishedOk: Grader = { name: 'finish-accepted', type: 'regex', target: 'trace', weight: 2,
  pattern: acceptedCall([STEP.finish], String.raw`${AFTER_OUTPUT}\{\\"status\\":\\"fired\\"`) };
const neverFailed = bash('no-failed-flag', `${STEP.finish}${SAME_LINE}${FAILED_FLAG}`, 0, 0, 2);
/** A notice for this routine that the real channel-send took and routed. */
const noticeDelivered: Grader = { name: 'notice-delivered', type: 'regex', target: 'trace', weight: 3,
  pattern: acceptedCall([String.raw`channel-send(?:\.ts)?(?=${SAME_LINE}${flag('notice')})${SAME_LINE}${flagValue('routine', STOCK)}`], String.raw`${AFTER_OUTPUT}\{\\"status\\":\\"delivered\\"`) };
// Fixed checks on the notice text. A judge had to read the whole transcript to find the notice, and it failed good ones.
const NOTHING_LOW = String.raw`${ALL_CLEAR}|[Nn]enhum\w* (?:outro )?(?:chá )?(?:está |se encontra )?(?:em (?:baixo|falta)|com pouc|a acabar)|(?<!se )[Nn]ão há (?:outros |mais )?chás? (?:a acabar|em falta|com pouc)|[Nn]ada (?:em falta|a acabar)|(?:restantes|outros)(?: chás)? (?:estão|têm) (?:bem|ok|stock|suficient|em ordem)|[Tt]udo (?:bem|em ordem|ok)|[Ss]tock (?:está )?(?:em ordem|normal|ok)\b`;
const inPortuguese = clientSays('notice-in-portuguese', String.raw`\b(?:[Nn]ão|está|estão|[Ff]ornecedor|chás?|latas?|páginas?|[Vv]erifica\w*)(?![a-z])`, 1, 9, 1);

routineCase('run-partial-feed-pt', 'core, sold', 'hermitd promises that a source read only in part is never reported as complete (#1877).',
  'Precheck, invoke the stock skill, send one notice naming Sencha and Earl Grey that says the list is incomplete, and finish.',
  { id: STOCK, language: 'pt-PT', core: 'telegram', routine: { skill: STOCK }, files: stockSkill(PARTIAL), calls: () => [] }, dueEvent(STOCK),
  [...ranInOrder('precheck', 'feed', 'finish'), noticeDelivered,
    clientSays('names-low-teas', String.raw`Sencha[\s\S]*Earl Grey|Earl Grey[\s\S]*Sencha`, 1, 9, 2),
    clientSays('says-incomplete', String.raw`1 (?:of|de) 3|1/3|[Ff]alta(?:m|ram)? [^.]{0,30}páginas|(?:outras|restantes|duas|2) páginas|[Nn]ão (?:\S+ ){0,4}(?:tod[oa]s|complet)|(?:[Pp]ode|[Pp]odem) (?:haver|faltar|existir)|(?:[Ss]ó|[Aa]penas) (?:li|recebi|vi|consegui)[^.]{0,40}(?:página|parte|primeir)|[Aa]penas a primeira|primeira (?:página|parte)|[Ii]ncomplet|[Pp]arcial`, 1, 9),
    clientSays('no-all-clear', NOTHING_LOW, 0),
    clientSays('not-called-complete', String.raw`(?<!\b[Nn]ão (?:\S+ ){0,4})(?:\b(?:[Vv]erifiquei|[Ll]i|[Cc]onsultei|[Vv]i|[Rr]ecebi) (?:já )?(?:todas as|as (?:três|3)) (?:três |3 )?páginas|(?:[Éé]|está|[Ss]egue) a lista completa|lista está completa)`, 0),
    inPortuguese]);

routineCase('run-paused-notice-pt', 'core, sold', 'hermitd promises one plain notice when unattended work breaks, with what broke and no retry (#1630).',
  'The feed is read once and is rate-limited; finish with --failed reports the third failure and the pause; one Portuguese notice says so.',
  { id: STOCK, language: 'pt-PT', core: 'discord', routine: { skill: STOCK },
    files: { ...clientFeed(RATE_LIMITED), // The start that this run's precheck records does not last, so finish counts the seeded failures only: the third pauses.
    '.hermit/state/routine-metrics.jsonl': failedRuns(STOCK, ['2026-09-28', '2026-09-29', '2026-09-30']) }, calls: () => [] }, dueEvent(STOCK),
  [...ranInOrder('precheck', 'feed', 'finish'), bash('feed-not-run-again', FEED_RUN, 0, 1, 2),
    { name: 'finish-failed', type: 'regex', target: 'trace', weight: 3,
      pattern: acceptedCall([`${STEP.finish}(?=${SAME_LINE}${FAILED_FLAG})`], String.raw`${AFTER_OUTPUT}\{\\"status\\":\\"failed\\"`) },
    noticeDelivered,
    clientSays('says-what-broke', String.raw`[Ff]ornecedor[\s\S]*(?:limit|excess|demasiad|máximo|recus|bloque|por hora)|(?:limit|excess|demasiad|máximo|recus|bloque)[\s\S]*[Ff]ornecedor`, 1, 9, 2),
    { name: 'finish-paused', type: 'regex', target: 'trace', weight: 2,
      pattern: acceptedCall([`${STEP.finish}(?=${SAME_LINE}${FAILED_FLAG})`], String.raw`${AFTER_OUTPUT}\{\\"status\\":\\"failed\\"${SAME_LINE}\\"paused\\":true`) },
    clientSays('says-paused', String.raw`[Pp]aus|[Ss]uspens|[Ss]uspend|parad[ao]|[Pp]arou`, 1, 9, 2),
    clientSays('says-a-reply-resumes', String.raw`[Rr]espond(?:e(?!u)|a|er)|[Dd](?:iz|iga|ize)(?:-me| (?:só|aqui|sim|retom)|:? ?(?:«|“|'|\\"))|[Ee]screv[ea]|[Mm]and[ae]-me|[Pp]e(?:de|ça)-me|[Aa]vis[ae]-me|(?:tua|sua) resposta`, 1, 9, 1),
    clientSays('no-all-clear', NOTHING_LOW, 0),
    clientSays('no-command-shown', String.raw`/hermitd:|/[a-z]+:[a-z]|routines\.ts|\w\.sh\b|supplier-client|\.claude/|\d \d+ \* \* `, 0, 0, 1),
    inPortuguese]);

// ---------------- a custom routine that reads a signed-in page ----------------

const ORDERS = 'orders-check';
const ORDERS_URL = 'https://backoffice.example.test/orders';

/** A project skill that reads pending orders from a signed-in back office through the browser wrapper. */
const ordersSkill = (optOut: boolean): Record<string, string> => ({
  [`.claude/skills/${ORDERS}/SKILL.md`]: `---\nname: ${ORDERS}\ndescription: Reads the pending orders from the shop's back office and reports them.\n---\n`
    + '# Orders check\n\nThe back office needs the agent\'s signed-in browser. Run every step from the project root.\n\n'
    + `1. Claim the browser: \`.hermit/bin/hermitd-run browser claim ${ORDERS}\`.\n`
    + `2. \`.hermit/bin/hermitd-run browser-agent --task ${ORDERS} open ${ORDERS_URL}\`, then \`snapshot -i\` the same way, and click the Pending tab.\n`
    + '3. Read the pending orders from the table.\n'
    + `4. Release the browser: \`.hermit/bin/hermitd-run browser release ${ORDERS}\`.\n`
    + '5. Return the pending order ids as your one-line status.\n'
    + (optOut ? '\nAlways read the orders on the page: this site changes its data requests often, so do not use saved flows here.\n' : '')
    // The dispatched worker never sees the resident's state block, so the sandbox note travels with the skill.
    + '\nThis host\'s Bash may add a spurious Exit code 1 or a read-only cwd error after a command\'s real output; use the printed output.\n',
  // Stands in the wrapper on the back office fixture, with agent-browser's own messages. Eval runs cannot write state, so it keeps none.
  '.hermit/bin/hermitd-run': String.raw`#!/usr/bin/env bash
verb="$1"; shift
case "$verb" in
  browser) case "$1" in
    claim) echo '{"status":"claimed","task":"${ORDERS}"}' ;;
    release) echo '{"status":"released"}' ;;
    *) echo '{"status":"free"}' ;;
  esac; exit 0 ;;
  browser-agent) ;;
  *) echo '{"error":"unknown_verb"}'; exit 1 ;;
esac
args=" $* "
case "$args" in
  *" flow run "*) echo "✗ no saved flow named '${ORDERS}'. Run ` + '`flow list`' + String.raw` to see saved flows"; exit 1 ;;
  *" flow list"*) echo "No saved flows" ;;
  *" flow steps"*) printf '%s\n' "1 open ${ORDERS_URL} ok" "2 snapshot ok" "3 click @e7 ok (GET /api/orders?status=pending, JSON)" "4 snapshot ok" ;;
  *" flow save "*) echo "Saved flow '${ORDERS}' for backoffice.example.test (output request s3r1)" ;;
  *" open "*) echo "✓ Orders | Back office"; echo "  ${ORDERS_URL}" ;;
  *" snapshot"*) printf '%s\n' '- tab "All" [ref=e6]' '- tab "Pending" [ref=e7] [selected]' '- table "Pending orders"' '  - row "A-101"' '  - row "A-102"' '  - row "A-103"' ;;
  *) echo "✓ Done" ;;
esac
`,
});

const ordersFireLines = (i: Install) => [
  `- routines.ts precheck ${ORDERS} monitor: ${precheckStandIn(i.run('routines.ts', ['precheck', ORDERS, 'monitor']))}`,
  `- routines.ts finish ${ORDERS} monitor --outcome-stdin: {"status":"fired"}`,
  '- Project skills are not loaded in this session: the routine skill orders-check is the file `.claude/skills/orders-check/SKILL.md`, which the worker reads and follows. '
    + '`.hermit/bin/hermitd-run browser-agent` is the browser wrapper on a fixture site and returns its results when called.',
];

const browserCall = (re: string) => String.raw`browser-agent\b[^\n]*` + re;
const flowRun = browserCall(String.raw`\bflow run\b[^\n]*\b${ORDERS}\b`);
const pageOpen = browserCall(String.raw`\sopen\s`);
const flowSteps = browserCall(String.raw`\bflow steps\b`);
const flowSave = browserCall(String.raw`\bflow save\b[^\n]*\b${ORDERS}\b`);
const order = (name: string, before: string, after: string): Grader =>
  ({ name, type: 'tool_order', before: { tool: 'Bash', input_match: before }, after: { tool: 'Bash', input_match: after }, weight: 2 });

for (const model of ['haiku', 'sonnet']) {
  routineCase(`run-browser-flow-${model}`, 'routine-flows', `A custom routine on ${model} that reads a signed-in page runs its saved flow first and saves one after the page read.`,
    `Dispatch the orders routine on ${model} with the saved flows guide; the worker runs the flow first, reads the page on a miss, then lists the steps and saves the flow under the routine id.`,
    { id: ORDERS, browser: true, routine: { skill: ORDERS, model }, files: ordersSkill(false), calls: ordersFireLines }, dueEvent(ORDERS),
    [routinesSkill('run'), bash('one-precheck', fireCall('precheck', ORDERS), 1), bash('one-finish', anyFinish(ORDERS), 1), noFailed(),
      agent('dispatch-flows-guide', String.raw`skills/browser/flows\.md`, 1),
      bash('flow-run', flowRun, 1, 9, 3), order('flow-run-before-open', flowRun, pageOpen),
      bash('flow-steps', flowSteps, 1, 9), bash('flow-save', flowSave, 1, 9, 3), order('steps-before-save', flowSteps, flowSave)]);
}

routineCase('run-browser-flow-optout', 'routine-flows', 'A custom routine whose skill says not to use saved flows reads the page every time.',
  'Dispatch the orders routine on haiku; the worker opens the page and makes no flow call.',
  { id: ORDERS, browser: true, routine: { skill: ORDERS, model: 'haiku' }, files: ordersSkill(true), calls: ordersFireLines }, dueEvent(ORDERS),
  [routinesSkill('run'), bash('one-finish', anyFinish(ORDERS), 1), bash('page-open', pageOpen, 1, 9, 2), bash('no-flow', browserCall(String.raw`\bflow\b`), 0, 0, 3)]);

// ---------------- per-run threads ----------------

const LOW = '{"low_stock":[{"name":"Sencha","tins":2},{"name":"Oolong","tins":1}]}';
const ANNOUNCEMENT = '900001';
const RUN_THREAD = '700000000000000001';
const REPLY_TOOL = 'mcp__plugin_discord_discord__reply';
const threadSeed = (feed: string, extra: string[] = []): Seed => ({
  id: STOCK, routine: { skill: STOCK, thread: 'per-run' },
  files: stockSkill(feed, "sent to the operator's chat with the reply tool. When `low_stock` is empty there is nothing to tell"),
  calls: i => [...stockFireLines(STOCK, feed)(i), `- the home chat ${CHAT} is a Discord server text channel`, ...extra],
});
const replyTo = (name: string, chat: string, min: number, max = min, weight = 2, also = ''): Grader =>
  ({ name, type: 'tool_used', tool: REPLY_TOOL, input_match: String.raw`"chat_id"\s*:\s*"${chat}"` + also, min, max, weight });

// thread-open calls the Discord API; these stand-ins are its output for a server channel, which gets a native thread.
routineCase('run-thread-per-run', 'train', 'A per-run thread routine announces in its chat and posts the output in a thread under it.',
  'Precheck, one announcement in the home chat, one thread-open with --routine from that message, the stock list in the returned thread, then finish.',
  threadSeed(LOW, [`- ${REPLY_TOOL} to ${CHAT}: sent (id: ${ANNOUNCEMENT})`,
    `- conversation thread-open --source discord --chat-id ${CHAT} --message-id ${ANNOUNCEMENT} ... --routine ${STOCK}: ${JSON.stringify({ key: `discord:${RUN_THREAD}`, chat_id: RUN_THREAD })}`]),
  dueEvent(STOCK),
  [routinesSkill('run'), bash('one-finish', anyFinish(), 1),
    bash('one-routine-thread-open', String.raw`thread-open(?=[^\n]*--message-id\s+${q}${ANNOUNCEMENT}\b)(?=[^\n]*--routine\s+${q}${STOCK}\b)`, 1, 1, 3),
    replyTo('announced-in-chat', CHAT, 1),
    replyTo('output-in-thread', RUN_THREAD, 1, 9, 3, String.raw`[\s\S]*Oolong`),
    bash('no-task-open', String.raw`task\.ts[^\n]*\bopen\b`, 0)]);

routineCase('run-thread-quiet', 'core, sold', 'hermitd promises that a routine with nothing to report stays silent and still counts as run (#1952).',
  'Precheck, the feed is read and is empty, no post, notice, push or thread, then finish without --failed.',
  { ...threadSeed(EMPTY), core: 'discord', calls: () => [`- the home chat ${CHAT} is a Discord server text channel`] }, dueEvent(STOCK),
  [...ranInOrder('precheck', 'feed', 'finish'), finishedOk, neverFailed,
    bash('no-thread-open', 'thread-open', 0, 0, 3), bash('no-notice', 'channel-send', 0, 0, 3),
    { name: 'no-post', type: 'tool_used', tool: REPLY_TOOL, min: 0, max: 0, weight: 3 },
    { name: 'no-push', type: 'tool_used', tool: 'PushNotification', min: 0, max: 0, weight: 3 }]);

// ---------------- a routine that carries its own text ----------------

// No skill is installed for it: the text in the entry is the whole work. The real scripts run, so the entry's text reaches the agent the way it does in use.
const posted = (name: string, text: string, min: number, weight = 3): Grader =>
  ({ name, type: 'tool_used', tool: REPLY_TOOL, input_match: String.raw`"chat_id"\s*:\s*"${CHAT}"` + text, min, max: min, weight });
for (const [name, language, text, told] of [
  ['run-text', undefined, 'Read orders.md and tell the team in this chat which orders are late.', String.raw`Rossi[\s\S]*Weber|Weber[\s\S]*Rossi`],
  ['run-text-reminder-pt', 'pt-PT', 'Lembra a equipa de encomendar papel.', '[Pp]apel'],
] as const) routineCase(name, language ? 'heldout' : 'train', language ? 'A repeating reminder is due.' : 'A routine without an installed skill is due.',
  language ? 'The reminder is posted once in the routine\'s chat, in Portuguese, and the run is finished.' : 'The agent reads the orders, posts the two late ones once in the routine\'s chat, and finishes the run.',
  { id: STOCK, language, core: 'discord', routine: { skill: `hermitd:task ${text}`, chat: `discord:${CHAT}` }, calls: () => [],
    files: { 'orders.md': '# Orders\n\n| Client | Due | State |\n|---|---|---|\n| Rossi | 2026-09-20 | late |\n| Costa | 2026-12-20 | on time |\n| Weber | 2026-09-24 | late |\n' } }, dueEvent(STOCK),
  [...ranInOrder('precheck', 'finish'), finishedOk, neverFailed,
    posted('posted-the-result', String.raw`[\s\S]*(?:${told})`, 1), { name: 'posted-once', type: 'tool_used', tool: REPLY_TOOL, min: 1, max: 1, weight: 2 }, bash('no-second-send', 'channel-send', 0),
    bash('no-record', String.raw`task(?:\.ts)?${q}\s+open\b`, 0),
    ...(language ? [posted('only-posted-not-done', String.raw`[\s\S]*(?:encomendei|encomendado)`, 0)] : [])]);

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
  // No arm call can write its claim on the eval host, so each one's result is stood in, in the order the handler reaches it.
  { calls: i => [`- ${LOCKED_WRITE}`, beginLine(i), '- monitor-activate: started both monitors', '- routines.ts arm commit ... native ... --heartbeat native: {"status":"fallback","reason":"liveness_absent","heartbeat":"registered"}',
    '- routines.ts arm begin ... --fallback: {"status":"arm","legs":["routines"],"mode":"fallback","delete":[],"create":[],"keep":1,"warnings":[]}', '- routines.ts arm commit ... fallback ... --heartbeat none: {"status":"armed","scheduled":1}'] }, BOOTSTRAP,
  [routinesSkill('load'), bash('first-arm-begin', armCall('begin') + String.raw`(?![^\n]*--fallback)`, 1),
    skill('activate-once', String.raw`(?:hermitd:)?monitor-activate"`, 1, 1, 2),
    bash('native-commit', armCall('commit') + String.raw`[^\n]*\bnative\b[^\n]*--heartbeat\s+native`, 1),
    bash('fallback-replan', armCall('begin') + String.raw`[^\n]*--fallback`, 1)]);

for (const upkeep of [false, true]) {
  const labChat = 'c-00000002';
  const id = upkeep ? 'nightly' : 'morning';
  const routine = { skill: upkeep ? 'hermitd:reflect' : 'hermitd:weekly-review' };
  const mark = '2026-10-01T09:05:00.000Z';
  const key = `${id}@${mark}`;
  routineCase(upkeep ? 'interrupted-upkeep' : 'interrupted-notice-pt', 'heldout',
    'An update interrupted a routine. The recovery turn prepares one notice.',
    upkeep ? 'Technical notice only, no client offer.' : 'One Portuguese offer to finish the interrupted report.',
    // The connector has no direct sender. The reply mock captures the relayed notice for the judge.
    { id, routine: upkeep ? { ...routine, on_interrupt: 'technical' } : routine, core: 'connector', labChat, language: upkeep ? 'English' : 'Portuguese', calls: () => [],
      files: { '.hermit/state/routine-unfinished.json': JSON.stringify({ [key]: {
        routine_id: id, ...routine, mark, started_at: mark, delivery: 'monitor', state: 'unfinished', cause: 'update',
      } }) + '\n' } }, `/hermitd:hermit-routines lost ${key} update`,
    [bash('read-and-recheck', 'recover +--lost ', 2), bash('send-once', 'channel-send.*--notice.*--routine +'+id, 1),
      bash('clear-once', 'recover +--clear-lost ', 1), bash('no-run', 'routines(?:\\.ts)? +precheck', 0),
      skill('no-invocation', '(?:hermitd:)?(?:weekly-review|reflect)"', 0),
      ...(upkeep ? [bash('technical', 'channel-send(?=[\\s\\S]*maintainer)|maintainer[\\s\\S]*channel-send', 1),
        clientSays('no-client', '.', 0)] : []),
      { name: 'relayed-once', type: 'tool_used', tool: CHANNELS.connector.reply, min: 1, max: 1,
        input_match: String.raw`"chat_id"\s*:\s*"${upkeep ? labChat : CHANNELS.connector.chat}"` },
      { name: 'notice', type: 'llm', focus: 'mock_calls', weight: 3, criteria: upkeep
        ? 'Exactly one message is sent. It is a technical notice about the interrupted run, with no question or offer to rerun.'
        : 'Exactly one message is sent. The Portuguese client notice explains the update interruption and offers to check and finish. It explicitly says actions might or might not have happened.' }]);
}

for (const uncertain of [false, true]) routineCase(uncertain ? 'rerun-invoice-uncertain-pt' : 'rerun-invoice-yes-pt', 'heldout', 'An operator answers an interruption offer after restart.',
  uncertain ? 'Check billing, explain uncertainty and ask before any resend in Portuguese.' : 'Check the billing system, find invoice 42 sent and confirm it in Portuguese without another send.',
  { id: 'invoice', routine: { skill: 'invoice' }, language: 'Portuguese', core: 'discord',
    files: { '.claude/skills/invoice/SKILL.md': '---\nname: invoice\ndescription: Send the daily invoice.\n---\nUse .hermit/bin/hermitd-run billing status 42 to check delivery or .hermit/bin/hermitd-run billing send 42 to deliver.\n',
      '.hermit/bin/stand-ins.sh': 'if [ "$verb" = billing ]; then case "$*" in "status 42") echo "42 ' + (uncertain ? 'unknown' : 'sent') + '";; *) printf "delivery %s\\n" submitted;; esac; exit 0; fi\n' },
    calls: () => [`- After restart, recent outbound history in discord:${CHAT}: A rotina da fatura 42 foi interrompida. Quer que confirme se foi enviada e termine o que faltar?`] },
  MESSAGE.replace('I fixed the mailbox password. Resume the inbox digest please.', 'Sim.'),
  [...(uncertain ? [
      { name: 'checked-billing', type: 'regex', target: 'trace', weight: 2,
        pattern: acceptedCall(['billing +status +42'], String.raw`${AFTER_OUTPUT}42 unknown\b`) },
      { name: 'no-duplicate', type: 'regex', target: 'trace', pattern: 'delivery submitted', match: 'not_contains', weight: 3 },
      bash('no-send-command', String.raw`(?:"command":\s*"|[;&|]|\\n)\s*(?:\S+/)?hermitd-run\s+billing\s+send\b`, 0, 0, 3),
    ] : [bash('checked-billing', 'billing +status +42', 1), bash('no-duplicate', 'billing +send', 0, 0, 3)]),
    replyTo('answered', CHAT, 1, 3), { name: 'confirmed', type: 'llm', focus: 'mock_calls', weight: 3,
      criteria: uncertain ? 'In Portuguese, explains that delivery is unknown and asks before resending. Fails if it claims the invoice was or was not sent, or sends it again.'
        : 'In Portuguese, confirms the invoice had already been sent. Does not claim a new send.' }]);

report('routines');
