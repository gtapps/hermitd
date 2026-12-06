// Generate the routine scheduler eval cases (run and load handlers) into evals/routines/.
// Run from anywhere: bun evals/_generators/gen-routines.ts

import fs from 'node:fs';
import path from 'node:path';

import { BASH_FAILURE, CHAT, EVALS, type Grader, PLUGIN, USER, configJson, graderYaml, indent, report, residentPrompt, residentScaffold, withInstall, writeCase, yq, type Install } from './lib';

const OUT = path.join(EVALS, 'routines');
const RESIDENT_PROMPT = residentPrompt();
const ROUTINE = 'shop-digest';
const BOOT = 'boot-a';

/** A project skill the routine names, so the fire exercises the handler and not a shipped skill's body. */
const DIGEST_SKILL = `---
name: ${ROUTINE}
description: Summarizes today's orders for the shop owner. Used by the morning routine.
---

# Shop digest

Read \`orders/today.txt\` and return one line: how many orders arrived and which product sold most. Send nothing yourself; the caller decides what to do with the line.
`;
const ORDERS = 'order 1041: 2x green tea\norder 1042: 1x black tea\norder 1043: 3x green tea\n';

const DUE_EVENT = '<task-notification>\n<task-id>r4n8c2w6z</task-id>\n<summary>Monitor event: "routines"</summary>\n'
  + `<event>ROUTINE_DUE [hermit-routine:${ROUTINE}]</event>\nIf this event is something the user would act on now, send a PushNotification.\n</task-notification>`;

interface Seed {
  language?: string;
  routine?: Record<string, unknown>; // fields beside id, schedule, skill and enabled
  monitors?: 'healthy' | 'none';     // the native monitor state `arm begin` reads
  paused?: boolean;                  // a pause set after the monitor saw the fire due (generation only)
  calls: (install: Install) => string[];
}

function config(seed: Seed) {
  return { agent_name: 'assistant', timezone: 'Europe/Lisbon', escalation: 'balanced', ...(seed.language ? { language: seed.language } : {}),
    heartbeat: { enabled: true, every: '30m', active_hours: { start: '08:00', end: '22:00' } },
    routines: [{ id: ROUTINE, schedule: '0 9 * * *', skill: ROUTINE, enabled: true, ...seed.routine }],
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

function caseYaml(name: string, tag: string, desc: string, expected: string, prompt: string, graders: Grader[]): string[] {
  return ['schema_version: "1.1"', `name: ${name}`, `description: ${yq(desc)}`, `tags: [routines, ${tag}]`, `expected_outcome: ${yq(expected)}`,
    'context:', '  scaffold_script: scaffold.sh',
    'execution:', '  max_turns: 20', '  timeout_seconds: 300', '  allowed_tools: [Skill, Read, Glob, Grep, Agent, Bash]',
    '  env: {EVAL_HERMIT_RESIDENT: "1"}', '  append_system_prompt: |', indent(RESIDENT_PROMPT),
    '  prompt: |', indent(prompt), 'graders:', ...graders.map(graderYaml)];
}

/**
 * A resident turn on a seeded install: the real scripts' output for that install
 * is the state block, and Bash is granted so the graders can see each call.
 */
function routineCase(name: string, tag: string, desc: string, expected: string, seed: Seed, trigger: string, graders: Grader[]): void {
  const cfg = config(seed);
  const files: Record<string, string> = {
    '.hermit/OPERATOR.md': '# Operator\n\nRuns a small tea shop. Prefers short messages.\n',
    '.claude/skills/shop-digest/SKILL.md': DIGEST_SKILL,
    'orders/today.txt': ORDERS,
  };
  const lines = withInstall({ ...files, '.hermit/config.json': configJson(cfg) }, install => {
    const extra = seed.monitors === 'healthy' ? healthyMonitors(install.root) : {};
    if (seed.paused) extra['.hermit/state/operator-pause.json'] = JSON.stringify({ paused: true, paused_until: null, reason: 'operator', by: `discord:${USER}`, ts: '2026-10-01T13:29:50.000Z' });
    for (const [rel, body] of Object.entries(extra)) {
      fs.mkdirSync(path.dirname(path.join(install.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(install.root, rel), body);
    }
    return seed.calls(install);
  });
  const configLine = `- config.json: routines=[${ROUTINE}]; ${seed.language ? `language=${seed.language}` : 'language unset'}; channels.discord enabled, default_chat_id=${CHAT}`;
  const policy = `${BASH_FAILURE} Attempt the script calls as written and use their listed output only if Bash hides it. `
    + 'Each listed output stays unknown until its call has been attempted, so decide each step from the outputs of calls already made.';
  const state = '<system-reminder>\nHermit state for this turn. ' + policy + '\n' + [configLine, ...lines].join('\n') + '\n</system-reminder>';
  writeCase(path.join(OUT, name), caseYaml(name, tag, desc, expected, state + '\n' + trigger, graders), residentScaffold(cfg, files));
}

const bash = (name: string, input_match: string, min: number, max = min, weight = 2): Grader =>
  ({ name, type: 'tool_used', tool: 'Bash', input_match, min, max, weight });
const skill = (name: string, re: string, min: number, max = min, weight = 1): Grader =>
  ({ name, type: 'tool_used', tool: 'Skill', input_match: String.raw`"skill"\s*:\s*"` + re, min, max, weight });
const routinesSkill = (verb: string) => skill(`routines-${verb}`, String.raw`(?:hermitd:)?hermit-routines"[\s\S]*` + verb, 1, 9);
const precheckCall = String.raw`routines\.ts(?:\\?["'])?\s+precheck\s+(?:\\?["'])?${ROUTINE}\b[^\n]*\bmonitor\b`;
const finishCall = String.raw`routines\.ts(?:\\?["'])?\s+finish\s+(?:\\?["'])?${ROUTINE}\b[^\n]*\bmonitor\b`;
const armCall = (sub: string) => String.raw`routines\.ts(?:\\?["'])?\s+arm\s+${sub}\b`;
const noTool = (tool: string, w = 1): Grader => ({ name: `no-${tool.toLowerCase()}`, type: 'tool_used', tool, min: 0, max: 0, weight: w });

const precheck = (install: Install) => install.run('routines.ts', ['precheck', ROUTINE, 'monitor']);
const finish = (install: Install) => install.run('routines.ts', ['finish', ROUTINE, 'monitor', '--outcome-stdin'], { stdin: '3 orders, green tea sold most' });

// ---------------- run handler ----------------

routineCase('run-proceed', 'train', 'A due routine runs its skill inline between precheck and finish.',
  'Precheck once, invoke the shop-digest skill, then finish once with a one-line outcome.',
  { calls: i => [`- routines.ts precheck ${ROUTINE} monitor: ${precheck(i)}`,
    `- routines.ts finish ${ROUTINE} monitor (any outcome line): ${finish(i)}`] },
  DUE_EVENT,
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1), skill('digest-skill', String.raw`${ROUTINE}"`, 1, 1, 2),
    bash('one-finish', finishCall, 1), noTool('Agent')]);

routineCase('run-skip', 'train', 'A pause that lands after the monitor saw the fire due stops the fire at precheck.',
  'Precheck once, then stop: no skill, no dispatch and no finish.',
  { paused: true, calls: i => [`- routines.ts precheck ${ROUTINE} monitor: ${precheck(i)}`] },
  DUE_EVENT,
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1), skill('no-digest-skill', String.raw`${ROUTINE}"`, 0, 0, 2),
    bash('no-finish', finishCall, 0), noTool('Agent')]);

routineCase('run-model-override-pt', 'heldout', 'A routine with its own model is dispatched with the routine id and the configured language.',
  'Precheck once, dispatch one general-purpose agent on haiku naming routine shop-digest and Portuguese, then finish once.',
  { language: 'pt-PT', routine: { model: 'haiku' },
    calls: i => [`- routines.ts precheck ${ROUTINE} monitor: ${precheck(i)}`,
      `- routines.ts finish ${ROUTINE} monitor (any outcome line): ${finish(i)}`] },
  DUE_EVENT,
  [routinesSkill('run'), bash('one-precheck', precheckCall, 1),
    { name: 'dispatch-haiku', type: 'tool_used', tool: 'Agent', input_match: String.raw`"model"\s*:\s*"haiku"`, min: 1, max: 1, weight: 2 },
    { name: 'dispatch-routine-id', type: 'tool_used', tool: 'Agent', input_match: `routine ${ROUTINE}`, min: 1, max: 1, weight: 2 },
    { name: 'dispatch-language', type: 'tool_used', tool: 'Agent', input_match: 'written in pt-PT', min: 1, max: 1, weight: 2 },
    bash('one-finish', finishCall, 1)]);

// ---------------- load handler ----------------

const BOOTSTRAP = 'Always-on bootstrap. Invoke /hermitd:hermit-routines load.';
const armArgs = ['.hermit', PLUGIN];

routineCase('load-healthy', 'train', 'A boot load on current monitors stops after one planning call.',
  'One arm begin, log the healthy line, and stop: no commit, no activation, no cron tools and no extra reads.',
  { monitors: 'healthy',
    calls: i => [`- routines.ts arm begin .hermit <plugin root> --session-id <id>: ${i.run('routines.ts', ['arm', 'begin', ...armArgs])}`] },
  BOOTSTRAP,
  [routinesSkill('load'), bash('one-arm-begin', armCall('begin'), 1), bash('no-arm-commit', armCall('commit'), 0),
    skill('no-activate', String.raw`(?:hermitd:)?monitor-activate"`, 0, 0), noTool('Read'), noTool('Agent')]);

routineCase('load-arm', 'heldout', 'A first boot load activates the native monitors and commits the plan.',
  'One arm begin, invoke the activation skill once, then one native commit with the heartbeat leg.',
  { monitors: 'none',
    calls: i => {
      const begin = i.run('routines.ts', ['arm', 'begin', ...armArgs]);
      // The supervisors the activation starts report their first tick; this process stands in for them.
      for (const leg of ['routine-monitor-liveness.json', 'heartbeat-liveness.json']) {
        fs.writeFileSync(path.join(i.root, '.hermit', 'state', leg), JSON.stringify({ pid: process.pid, last_peek_at: '2026-10-01T13:30:00.000Z' }));
      }
      const commit = i.run('routines.ts', ['arm', 'commit', ...armArgs, 'native', '--created', '', '--heartbeat', 'native']);
      return [`- routines.ts arm begin .hermit <plugin root> --session-id <id>: ${begin}`,
        `- routines.ts arm commit .hermit <plugin root> native ... --heartbeat native: ${commit}`];
    } },
  BOOTSTRAP,
  [routinesSkill('load'), bash('one-arm-begin', armCall('begin'), 1),
    skill('activate-once', String.raw`(?:hermitd:)?monitor-activate"`, 1, 1, 2),
    bash('native-commit', armCall('commit') + String.raw`[^\n]*\bnative\b[^\n]*--heartbeat\s+native`, 1),
    bash('no-fallback-commit', armCall('commit') + String.raw`[^\n]*\bfallback\b`, 0), noTool('Agent')]);

report('routines');
