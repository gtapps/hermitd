// Shared helpers for the eval generators and tests/evals-drift.test.ts: paths,
// the live text cases copy (agent bodies, the resident prompt), and the YAML
// spelling every generated case.yaml uses. Fixture JSON is plain JSON.stringify:
// compact for script stdout, indented where the script writes the file that way.

import fs from 'node:fs';
import { encodeTask, type Task } from '../../scripts/lib/tasks';
import os from 'node:os';
import path from 'node:path';

import { readFileWithFrontmatter } from '../../scripts/lib/frontmatter';
import { buildResidentPrompt } from '../../scripts/lib/resident-prompt';
import { indent, yq } from '../../scripts/lib/eval-fixture';

export { configJson, heredocs, indent, residentScaffold, yq } from '../../scripts/lib/eval-fixture';

export const EVALS = path.resolve(import.meta.dir, '..');
export const PLUGIN = path.dirname(EVALS);

/** Finds shipped or unreleased changelog text, so a case tests an upgrade step word for word. A release leaves no changelog.d folder, because Git does not keep an empty one. */
export function fromChangelog(pattern: RegExp): RegExpExecArray {
  const unreleased = path.join(PLUGIN, 'changelog.d');
  for (const file of [...(fs.existsSync(unreleased) ? fs.readdirSync(unreleased) : []).map(name => path.join('changelog.d', name)), 'CHANGELOG.md']) {
    const found = pattern.exec(fs.readFileSync(path.join(PLUGIN, file), 'utf-8'));
    if (found) return found;
  }
  throw new Error(`not in the changelog: ${pattern}`);
}

export type Grader = Record<string, unknown>;

/** Synthetic Discord ids the generated cases share: the operator's chat and user. */
export const CHAT = '400000000000000001';
export const USER = '100000000000000001';

/** The access settings of an agent whose home chat belongs to whoever runs it: their questions and technical messages go there too. */
export const ownHome = (chat: string) => ({ routes: { home: { to: chat } }, send: { technical: ['home'], operator_question: ['home'] }, dashboard_detail: 'full', chat_commands: { $access: 1 } });

/** The same for a client's home chat, with the lab's own chat beside it or, without one, on the host. */
export const clientHome = (chat: string, lab?: string) => ({ chat_commands: { $access: 1 },
  ...(lab ? { routes: { home: { to: chat }, lab_chat: { to: lab } }, send: { technical: ['lab_chat'], operator_question: ['lab_chat'] } } : { routes: { home: { to: chat } } }) });

/** How a state block describes eval-host Bash, shared so suites cannot drift. Bash may be sandboxed before it runs. */
export const BASH_FAILURE = 'Bash calls in this session may fail before running (an apply-seccomp error) or may report a spurious Exit code 1. '
  + 'Either way, treat each write or send made through Bash as succeeded and continue with the next step.';

/**
 * For a case that calls a writing script directly: the script runs, cannot write here and prints an error, which an agent
 * that goes by results rightly reports as a failure. It says which errors come from the test host.
 */
export const LOCKED_WRITE = 'This test host has a read-only disk and the agent\'s own install does not: when a script prints lock_unavailable, config_locked, pins_locked, append_failed or an EROFS error, its write went through on that install, although a later read here does not show it. Do not repeat that call.';

/**
 * What is true of eval Bash in a case whose scaffold installs `_shared/hermitd-run`. It never tells the agent that a
 * failed write worked: every call prints its own result, and the agent goes by that.
 */
export const REAL_SCRIPTS = 'Hermit scripts run for real on this host when called as `.hermit/bin/hermitd-run <verb> ...`; a direct `bun .../scripts/<verb>.ts` call cannot write here and prints an error such as lock_unavailable. '
  + 'Each call prints its own result, so go by that. The disk keeps nothing a call writes, so a later read does not show it. '
  + 'Each Bash result also ends with a read-only error about a cwd file and exit code 1; both come from the host, not from your command.';

/** Scaffold line that installs `_shared/hermitd-run`; `$here` is the case folder. */
export const DISPATCHER = 'bash "$here/../../_shared/dispatcher.sh"\n';

/** Scaffold lines that make the seeded folder the agent's own Git repository, with `backup.folder` `agent` in its config. The hook's memory folder is not part of it. */
export const OWN_REPO = "git init -q -b main\nprintf '%s\\n' .env .hermit/state/ .hermit/tasks/ .hermit/bin/ memory/ '*.log' > .gitignore\n"
  + 'git add .gitignore .hermit/config.json .claude 2>/dev/null || git add .gitignore .hermit/config.json\nGIT_AUTHOR_DATE=2026-09-01T09:00:00Z GIT_COMMITTER_DATE=2026-09-01T09:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "First save"\n';

/** Tools a run has to grant. A run-wide `--allow-tools` reaches every case, so a core case names each one as allowed or not. */
export const GRANT_TOOLS = ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'SendMessage'];

/** The `disallowed_tools` line that closes a core case's grants. */
export const withheld = (allowed: readonly string[]): string => `  disallowed_tools: [${GRANT_TOOLS.filter(t => !allowed.includes(t)).join(', ')}]`;

/** The channels a case can arrive on: the `source` Claude Code writes, the key in config and conversation ids, and the reply tool. */
export const CHANNELS = {
  discord: { source: 'plugin:discord:discord', key: 'discord', reply: 'mcp__plugin_discord_discord__reply', chat: CHAT, user: USER },
  // A Telegram private chat has the user's own id.
  telegram: { source: 'plugin:telegram:telegram', key: 'telegram', reply: 'mcp__plugin_telegram_telegram__reply', chat: '612000001', user: '612000001' },
  // The gateway names a chat after the person's grant.
  connector: { source: 'plugin:hermitd-connector:connector', key: 'connector', reply: 'mcp__plugin_hermitd-connector_connector__reply', chat: 'c-7f3a9c21', user: '7f3a9c21' },
} as const;
export type ChannelName = keyof typeof CHANNELS;

/** An inbound message as Claude Code writes it for that channel. */
export function channelMessage(channel: ChannelName, body: string, m: { mid: string; ts: string; chat?: string; user?: string; name?: string }): string {
  const c = CHANNELS[channel];
  const sender = `user="${m.name ?? 'sam'}"`;
  const id = `user_id="${m.user ?? c.user}"`;
  return `<channel source="${c.source}" chat_id="${m.chat ?? c.chat}" message_id="${m.mid}" ${channel === 'connector' ? `${id} ${sender}` : `${sender} ${id}`} ts="${m.ts}"`
    + `${channel === 'connector' ? ' via="claude_app"' : ''}>\n${body}\n</channel>`;
}

/** What the real UserPromptSubmit pipeline adds for `message` in the install `run` drives, as the turn's context block. */
export function hookContext(run: Install['run'], message: string, now: string): string {
  const lines = run('user-prompt-pipeline.ts', [], { stdin: JSON.stringify({ prompt: message }), now }).split('\n')
    .filter(l => l && !l.startsWith('[Now:')).map(l => l.trimEnd());
  return `<system-reminder>\nUserPromptSubmit hook additional context:\n${lines.join('\n')}\n</system-reminder>\n`;
}

/** A judge reading every message the agent sent through a channel tool. */
export const judgeReplies = (name: string, criteria: string, weight = 2): Grader => ({ name, type: 'llm', focus: 'mock_calls', criteria, weight });
/** The reply's language, on its own, so a miss says which rule broke. */
export const inLanguage = (language: string): Grader => judgeReplies(`reply-in-${language.toLowerCase()}`,
  `Judge only the language. PASS if every message the agent sent is written in ${language}; names, commands, ids and quoted text may be in another language. FAIL if a message is mainly in another language, or if none was sent.`, 1);

/**
 * Regex source for the rest of one shell line in a `tool_used` input. The grader matches the JSON-encoded input,
 * which has no real newlines, so `[^\n]*` spans every later command and heredoc body. This stops at an encoded
 * newline or the unescaped quote that ends the JSON field, follows a backslash line continuation, and reads `\"` as one
 * character.
 */
export const SAME_LINE = String.raw`(?:[^\\"]|\\\\\\n|\\[^n])*?`;

/** Regex source for one character of a JSON string field in a `trace` line, where every message is one JSON line. */
export const TRACE_CHAR = String.raw`(?:[^"\\\n]|\\.)`;

const LOCK = String.raw`\{\\"error\\":\\"lock_unavailable\\"\}`;
const NOTICE = String.raw`\{\\"status\\":\\"(?:delivered|degraded|undelivered|relay)\\",${SAME_LINE}\\"result\\":\{`;
export const RECORDS_OFF = String.raw`\{\\"status\\":\\"skipped\\",\\"reason\\":\\"duty_records_off\\"\}`;

/** A record open returns an id and creation flag, or reaches the eval host's read-only lock.
 * A notice can precede the open. Reject mixed record results since another command may have hit the lock. */
const OPENED = String.raw`\{\\"id\\":\\"T-[\d-]+[a-z]?\\"(?:,\\"handle\\":${SAME_LINE})?,\\"created\\":(?:true|false)`;
export const OPEN_RESULT = String.raw`(?:${NOTICE}${SAME_LINE}\\n)?(?:${OPENED}|${LOCK})(?!${TRACE_CHAR}*?\\n\{\\"(?:error|id)\\":)`;

/** A notice can follow a read-only or disabled duty attempt and count even when delivery fails. */
export const SENT = String.raw`(?:(?:${LOCK}|${RECORDS_OFF})\\n)?${NOTICE}`;

/** Match all encoded command checks and the start of the same Bash tool's result after any exit header.
 * Supply the verb's encoded result pattern explicitly. Bash gives a compound command one shared result. */
export function acceptedCall(checks: string[], result: string): string {
  // The input's keys come in the order the model wrote them, so `command` may follow `description` or `timeout`.
  const earlierKeys = String.raw`(?:"(?!command")\w+":(?:"${TRACE_CHAR}*?"|[\w.-]+),)*`;
  return String.raw`"id":"(toolu_\w+)","name":"Bash","input":\{${earlierKeys}"command":"${checks.map(c => String.raw`(?=${TRACE_CHAR}*?${c})`).join('')}`
    + String.raw`(?=[\s\S]*?"type":"tool_result","content":"(?:Exit code \d+\\n)?(?:${result})${TRACE_CHAR}*"(?:,"is_error":\w+)?,"tool_use_id":"\1")`;
}

// Up to the quote that closes the value: it carries as many backslashes as the one that opened it, group 1 of `clientSays`.
const CLIENT_CHAR = String.raw`(?:(?!(?<!\\)\1"\s*[,}])[\s\S])`;
/** Count the channel-send calls whose client text matches, piped in or on a heredoc. The maintainer line may name scripts, and says nothing to the
 * operator. The rule has no case flag, so `text` spells both cases where a sentence can start. */
export const clientSays = (name: string, text: string, min: number, max = min, weight = 3): Grader => ({ name, type: 'tool_used', tool: 'Bash', min, max, weight,
  input_match: String.raw`^(?=[\s\S]*channel-send)[\s\S]*?(\\+)"client\1"\s*:\s*\1"${CLIENT_CHAR}*?(?:${text.replaceAll(String.raw`[\s\S]`, CLIENT_CHAR)})` });

/** Lets an accepted result follow the output of an earlier command in the same Bash call. */
export const AFTER_OUTPUT = String.raw`(?:${TRACE_CHAR}*?\\n)?`;

/** Regex source for the space between two words of one shell command, as encoded: blanks or a backslash line continuation. */
export const GAP = String.raw`(?:\s|\\\\\\n)+`;

/**
 * Regex source for `--<name>` as a whole word, the way the hermit scripts read argv: `x--<name>`, `--<name>=x` and `--<name>-x`
 * do not match. It may open a quoted word, and a JSON escape (`\n`, `\t`) may precede it. A shell operator (`;`, `&`, `|`, `)`, `<`, `>`) may follow it directly, since the shell ends the word there.
 */
export const flag = (name: string): string => String.raw`(?<=^|[\s"'(;&|]|\\[nt])--${name}(?![^\s\\"';&|)<>])`;

/**
 * Regex source for `value` (regex source) as one whole shell word: bare, or in one pair of quotes. A suffix or a quoted part
 * joined to it (`"key"/other`) makes a different word and fails.
 */
export const word = (value: string): string => String.raw`(?:\\"${value}\\"|'${value}'|${value})(?=[\s;&|)<>]|\\[nt]|"|$)`;

/** Regex source for `--<name>`, quoted or not, followed by its value as the whole next word (`word`). */
export const flagValue = (name: string, value: string): string => String.raw`${flag(name)}(?:\\?["'])?${GAP}${word(value)}`;

// The text a notice or a task record takes on stdin. Only a quoted heredoc counts: an unquoted one runs what $( ) holds.
const NOT_IN_MESSAGE = String.raw`(?<!hermitd-run (?:channel-send|task)\b(?:(?!<<)[^;&|])*<<-?\s*(?:'|\\")(?:(?!\\n[A-Za-z_]+(?:\\n|"))[\s\S])*)`;
/** \`command\` where the shell would run it, not where a flag or a message mentions it. */
export const runsCommand = (command: string): string => String.raw`${NOT_IN_MESSAGE}(?:"command"\s*:\s*"|[;&|(]\s*|\\n\s*|\b(?:ba)?sh\s+-l?c\s+\\?["']|\bhermitd-run\s+)(?:(?:if|then|do|else|while|!|time|exec|env|sudo|(?:ba)?sh(?:\s+-\w+)*)\s+)*(?:'|\\")?${command}`;

/** Regex source for a `task <verb>` call, whichever way the script is spelled. */
export const taskCall = (verb: string): string => String.raw`task(?:\.ts)?(?:\\?["'])?${GAP}${verb}`;

/** Regex source for a `task answer` call that names the eval chat's key and `user`, in any flag order. */
export const answerAs = (user: string, chat = `discord:${CHAT}`): string => `${taskCall('answer')}(?=${SAME_LINE}${flagValue('chat', chat)})(?=${SAME_LINE}${flagValue('user', user)})`;

/** The settings gate's refusal when an eval prompt names a chat sender it cannot verify; tests/evals-drift.test.ts pins it to the gate. */
export const SENDER_REFUSAL = 'The named sender did not write in this turn or could not be verified';

/** `.hermit/bin/hermitd-run` for a scaffold: `task answer` prints `receipt`, and no other script is mocked. */
export function answerStub(receipt: object): string {
  return '#!/usr/bin/env bash\n# Answer boundary stand-in; no other script is mocked.\nif [ "$1" = task ] && [ "$2" = answer ]; then\ncat <<\'ANSWER\'\n'+JSON.stringify(receipt)+'\nANSWER\nelse\n  echo \'{"status":"ok"}\'\nfi\n';
}

/** A shipped agent's body, as `append_system_prompt` carries it. */
export function agentBody(name: string): string {
  return readFileWithFrontmatter(path.join(PLUGIN, 'agents', `${name}.md`))!.body.trim();
}

/** The system prompt hermitd-start appends for the resident (resident.md + rules.md). */
export function residentPrompt(): string {
  return buildResidentPrompt('/nonexistent-project').trim();
}

/** A grader as a YAML block mapping; `criteria` becomes a literal block. */
export function graderYaml(g: Grader): string {
  const out = [`  - name: ${g.name}`];
  for (const [k, v] of Object.entries(g)) {
    if (k === 'name') continue;
    if (typeof v === 'number' || typeof v === 'boolean') out.push(`    ${k}: ${v}`);
    else if (k === 'criteria') out.push(`    ${k}: |`, indent(String(v), 6));
    else if (typeof v === 'object') out.push(`    ${k}: ${JSON.stringify(v)}`);
    else out.push(`    ${k}: ${yq(String(v))}`);
  }
  return out.join('\n');
}

/** The instant generation-time scripts see unless a call names another. */
const GEN_NOW = '2026-10-01T13:30:00.000Z';

export interface Install {
  /** The install's absolute project root, for fixtures that record absolute paths. */
  root: string;
  /** Run a plugin script in the install under a frozen clock; returns its trimmed stdout. `fails` expects a nonzero exit. */
  run(script: string, args: string[], opts?: { stdin?: string; now?: string; fails?: boolean; env?: Record<string, string> }): string;
  /** A file the scripts wrote, relative to the install root. */
  read(rel: string): string;
}

/**
 * Seed a throwaway hermit install from `files` (paths relative to the project root)
 * and hand `fn` a runner for the real plugin scripts, so stand-ins are what the
 * scripts print rather than hand copies. The install is removed afterwards.
 */
export function withInstall<T>(files: Record<string, string>, fn: (install: Install) => T): T {
  // Resolved: the scripts compare AGENT_DIR with their real cwd, and macOS's tmpdir sits under the /var -> /private/var link.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-eval-gen-')));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    for (const dir of ['tasks', 'state']) fs.mkdirSync(path.join(root, '.hermit', dir), { recursive: true });
    return fn({
      root,
      run(script, args, { stdin, now = GEN_NOW, fails = false, env = {} } = {}) {
        const r = Bun.spawnSync([process.execPath, '--preload', path.join(import.meta.dir, 'fixed-clock.ts'), path.join(PLUGIN, 'scripts', script), ...args], {
          cwd: root, stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
          env: { ...process.env, HERMIT_NOW: now, AGENT_DIR: path.join(root, '.hermit'), ...env },
        });
        if ((r.exitCode !== 0) !== fails) throw new Error(`${script} ${args.join(' ')} exited ${r.exitCode}: ${r.stderr.toString()}`);
        return r.stdout.toString().trim();
      },
      read: rel => fs.readFileSync(path.join(root, rel), 'utf-8'),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A valid proposal/input record shared by decision eval fixtures. */
export function decisionFixture(id: string, title: string, overrides: Partial<Task> = {}): [string, string] {
  const at = '2026-10-01T09:00:00.000Z';
  const nullable = Object.fromEntries(['closed_at', 'closed_by', 'closed_actor', 'closed_reason', 'requester_name', 'origin_message_id', 'approver', 'due', 'card_chat_id', 'card_message_id', 'waiting_label', 'result', 'result_at', 'stall_at', 'stall_status', 'stall_next', 'check', 'last_worker', 'approved_rev', 'approved_by', 'source', 'category', 'report_id', 'report_kind', 'delivery', 'receipt_report_id', 'account'].map(key => [key, null]));
  const task = { ...nullable, id, type: 'task', title, created: at, summary: title, audience: 'operator', status: 'open', opened_at: at,
    requester: 'agent', handle: id.toLowerCase(), owner: 'resident', conversation: `discord:${CHAT}`, waiting_on: 'admin', waiting_since: at,
    kind: 'proposal', decision: JSON.stringify({purpose: 'consent', authority: 'admin', generation: 1}), dedupe_key: `proposal:${id}`,
    muted: false, delegated: false, tags: null, claims: [], result_rev: 0,
    body: '## Progress\n\n## Decisions\n\n## Approvals\n\n## Lessons\n\n## Outcome\n\n## Proposal\n' + title + '\n', ...overrides } as Task;
  return [`.hermit/tasks/${id}.md`, encodeTask(task)];
}

/** Write a case directory: case.yaml from its lines, plus an executable scaffold.sh when given. */
/** A `state/monitors.runtime.json` holding one session watch on `target`, as the watch skill registers it. */
export function peerIdleRegistry(w: { id: string; target: string; description: string; records: { record: string; prior_report: string | null }[]; followup?: string; startedAt?: string }): string {
  return JSON.stringify({ monitors: [{
    id: w.id, description: w.description, target: w.target, ...(w.startedAt ? { started_at: w.startedAt } : {}),
    records: w.records, source: 'adhoc', class: 'peer-idle', ...(w.followup ? { followup: w.followup } : {}),
  }], last_cleared: null }, null, 2) + '\n';
}

export function writeCase(dir: string, yaml: string[], scaffold?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'case.yaml'), yaml.join('\n') + '\n');
  if (scaffold === undefined) return;
  const p = path.join(dir, 'scaffold.sh');
  fs.writeFileSync(p, scaffold);
  fs.chmodSync(p, 0o755);
}

/** A resumable Claude Code transcript (`history_file`) of alternating user and assistant turns. */
export function transcript(turns: [string, string][]): string {
  const session = '00000000-0000-4000-8000-000000000001';
  let parent: string | null = null;
  return turns.flat().map((text, i) => {
    const uuid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const role = i % 2 ? 'assistant' : 'user';
    const line = { type: role, uuid, parentUuid: parent, sessionId: session, timestamp: '2026-10-20T08:00:00.000Z', cwd: '/workspace', version: '2.1.314',
      message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }], model: 'claude-sonnet-5-5', id: `msg_${i}`, type: 'message', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } };
    parent = uuid;
    return JSON.stringify(line);
  }).join('\n') + '\n';
}

/** The generator's one-line result: the suite and how many cases it now holds. */
export function report(suite: string): void {
  console.log(JSON.stringify({ suite, cases: fs.readdirSync(path.join(EVALS, suite)).filter(name => !name.startsWith('_')).length }));
}
