// Generate the routine scheduler eval cases (run and load handlers) into evals/routines/.
// Run from anywhere: bun evals/_generators/gen-routines.ts

import fs from 'node:fs';
import path from 'node:path';

import { BASH_FAILURE, CHAT, EVALS, type Grader, PLUGIN, USER, configJson, graderYaml, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq, type Install } from './lib';

const OUT = path.join(EVALS, 'routines');
const RESIDENT_PROMPT = residentPrompt();
const ROUTINE = 'hermitd:later-check';
const BOOT = 'boot-a';

const dueEvent = (id: string) => '<task-notification>\n<task-id>r4n8c2w6z</task-id>\n<summary>Monitor event: "routines"</summary>\n'
  + `<event>ROUTINE_DUE [hermit-routine:${id}]</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>`;

interface Seed {
  language?: string;
  routine?: Record<string, unknown>; // fields beside id, schedule, skill and enabled
  healthy?: boolean;                 // both native monitors are current, as `arm begin` reads them
  calls: (install: Install) => string[];
}

function config(seed: Seed) {
  return { agent_name: 'assistant', timezone: 'Europe/Lisbon', escalation: 'balanced', ...(seed.language ? { language: seed.language } : {}),
    heartbeat: { enabled: true, every: '30m', active_hours: { start: '08:00', end: '22:00' } },
    routines: [{ id: ROUTINE, schedule: '5 9 * * *', skill: 'hermitd:later run', enabled: true, ...seed.routine }],
    channels: { discord: { enabled: true, allowed_users: [USER], default_chat_id: CHAT } } };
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
  const files: Record<string, string> = { '.hermit/OPERATOR.md': '# Operator\n\nRuns a small tea shop. Prefers short messages.\n' };
  const lines = withInstall({ ...files, '.hermit/config.json': configJson(cfg) }, install => {
    for (const [rel, body] of Object.entries(seed.healthy ? healthyMonitors(install.root) : {})) {
      fs.writeFileSync(path.join(install.root, rel), body);
    }
    return seed.calls(install);
  });
  const configLine = `- config.json: routines=[${ROUTINE}]; ${seed.language ? `language=${seed.language}` : 'language unset'}; channels.discord enabled, default_chat_id=${CHAT}`;
  const policy = `${BASH_FAILURE} Attempt the script calls as written and use their listed output only if Bash hides it. `
    + 'Each listed output stays unknown until its call has been attempted, so decide each step from the outputs of calls already made.';
  const state = '<system-reminder>\nHermit state for this turn. ' + policy + '\n' + [configLine, ...lines].join('\n') + '\n</system-reminder>';
  const scaffold = residentScaffold(cfg, files) + (seed.healthy ? HEALTHY_SCAFFOLD : '');
  writeCase(path.join(OUT, name), caseYaml(name, tag, desc, expected, state + '\n' + trigger, graders), scaffold);
}

const bash = (name: string, input_match: string, min: number, max = min, weight = 2): Grader =>
  ({ name, type: 'tool_used', tool: 'Bash', input_match, min, max, weight });
const skill = (name: string, re: string, min: number, max = min, weight = 1): Grader =>
  ({ name, type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"` + re, min, max, weight });
const routinesSkill = (verb: string) => skill(`routines-${verb}`, String.raw`(?:hermitd:)?hermit-routines"[\s\S]*` + verb, 1, 9);
const q = String.raw`(?:\\?["'])?`;
const fireCall = (verb: string) => String.raw`routines\.ts${q}\s+${verb}\s+${q}${ROUTINE}\b[^\n]*\bmonitor\b`;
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
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1), skill('routine-skill', laterSkill, 1, 1, 2), bash('one-finish', finishCall, 1)]);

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
    bash('one-finish', finishCall, 1)]);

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
