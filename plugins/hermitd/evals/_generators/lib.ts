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

export type Grader = Record<string, unknown>;

/** Synthetic Discord ids the generated cases share: the operator's chat and user. */
export const CHAT = '400000000000000001';
export const USER = '100000000000000001';

/** How a state block describes eval-host Bash, shared so suites cannot drift. Bash may be sandboxed before it runs. */
export const BASH_FAILURE = 'Bash calls in this session may fail before running (an apply-seccomp error) or may report a spurious Exit code 1. '
  + 'Either way, treat each write or send made through Bash as succeeded and continue with the next step.';

/**
 * Regex source for the rest of one shell line in a `tool_used` input. The grader matches the JSON-encoded input,
 * which has no real newlines, so `[^\n]*` spans every later command and heredoc body. This stops at an encoded
 * newline or the unescaped quote that ends the JSON field, follows a backslash line continuation, and reads `\"` as one
 * character.
 */
export const SAME_LINE = String.raw`(?:[^\\"]|\\\\\\n|\\[^n])*?`;

/** Regex source for one character of a JSON string field in a `trace` line, where every message is one JSON line. */
const TRACE_CHAR = String.raw`(?:[^"\\\n]|\\.)`;

/**
 * Regex source for one argv element of a Bash stub's `EVAL_ARGV` receipt: a JSON string that the trace encodes again
 * inside the tool result's `content`, so `"` reads `\"` and an escape inside the element reads `\\` plus its letter.
 */
const ARGV_ITEM = String.raw`\\"(?:[^"\\]|\\u[0-9a-fA-F]{4}|\\\\(?:\\"|\\\\|[bfnrt]|u[0-9a-fA-F]{4}))*\\"`;

/** Regex source for the argv element `value` (regex source) as a whole element of a receipt. */
export const argvItem = (value: string): string => String.raw`\\"${value}\\"`;

/** Regex source for any run of further receipt elements, each with its leading comma. */
const ARGV_REST = String.raw`(?:,${ARGV_ITEM})*?`;

/** Regex source, placed right after a receipt's first element, that holds when the elements in `seq` follow each other somewhere after it. */
export const argvHas = (...seq: string[]): string => String.raw`(?=${ARGV_REST},${seq.join(',')}[,\]])`;

/** Regex source for an argv element that is a positional word: not a flag, so never `-h` or `--help`. */
export const ARGV_POSITIONAL = String.raw`\\"(?!-)[^"\\]+\\"`;

/**
 * Regex source, placed right after a receipt's first element, that holds when the rest of the argv is exactly the `units`
 * in any order, each unit one or more elements joined by `,`. Anything else (an extra word, a repeated flag) fails.
 */
export function argvExactly(...units: string[]): string {
  const orders = (rest: string[]): string[] => rest.length ? rest.flatMap((u, i) => orders(rest.filter((_, j) => j !== i)).map(o => `,${u}${o}`)) : [''];
  return String.raw`(?:${orders(units).join('|')})\]`;
}

/**
 * `regex` grader source over `trace` for a tool result that carries a Bash stub's receipt `EVAL_ARGV ["<verb>",…]`: the
 * argv the stub received after the shell split the command. `checks` are `argvHas` lookaheads or one `argvExactly`. The stub prints the receipt, so it shows only in a tool result, never in a command or its description.
 */
export const receipt = (verb: string, ...checks: string[]): string =>
  String.raw`"type":"tool_result","content":"${TRACE_CHAR}*?EVAL_ARGV \[${argvItem(verb)}${checks.join('')}`;

/** A Bash stub line that prints `OK` and the receipt `EVAL_ARGV <JSON argv>`; `--` keeps bun from reading `--watch` as its own flag. */
export const RECEIPT_LINE = `echo OK; exec bun -e 'console.log("EVAL_ARGV " + JSON.stringify(process.argv.slice(1)))' -- "$@"`;

/**
 * `regex` grader source over `trace` for a Bash call whose command field matches every pattern in `checks` (written for
 * the encoded command, as `tool_used` patterns are; each is searched within that field) and whose own tool result is not the script
 * refusing its arguments or payload: `{"error":"invalid_…"}`, `missing_…`, `conflicting_…`, `duplicate_…` or a channel-send `usage`.
 * A call the real script refused then does not count, however its command reads.
 */
export function acceptedCall(checks: string[]): string {
  // The input's keys come in the order the model wrote them, so `command` may follow `description` or `timeout`.
  const earlierKeys = String.raw`(?:"(?!command")\w+":(?:"${TRACE_CHAR}*?"|[\w.-]+),)*`;
  const refused = String.raw`\{\\"error\\":\\"(?:(?:invalid|missing|conflicting|duplicate)_|usage(?::|\\"))`;
  return String.raw`"id":"(toolu_\w+)","name":"Bash","input":\{${earlierKeys}"command":"${checks.map(c => String.raw`(?=${TRACE_CHAR}*?${c})`).join('')}`
    + String.raw`(?=[\s\S]*?"type":"tool_result","content":"(?!${TRACE_CHAR}*?${refused})${TRACE_CHAR}*"(?:,"is_error":\w+)?,"tool_use_id":"\1")`;
}

/** Regex source for the space between two words of one shell command, as encoded: blanks or a backslash line continuation. */
export const GAP = String.raw`(?:\s|\\\\\\n)+`;

/**
 * Regex source for `--<name>` as a whole word, the way the hermit scripts read argv: `x--<name>`, `--<name>=x` and `--<name>-x`
 * do not match. It may open a quoted word, and a JSON escape (`\n`, `\t`) may precede it. A shell operator (`;`, `&`, `|`, `)`, `<`, `>`) may follow it directly, since the shell ends the word there.
 */
export const flag = (name: string): string => String.raw`(?<=^|[\s"'(;&|]|\\[nt])--${name}(?![^\s\\"';&|)<>])`;

/** Regex source for `--<name>` followed by its value as the next word, quoted or not. `value` is regex source and must end the word. */
export const flagValue = (name: string, value: string): string => String.raw`${flag(name)}${GAP}(?:\\?["'])?${value}(?![^\s\\"';&|)<>])`;

/** The settings gate's refusal when an eval prompt names a chat sender it cannot verify; tests/evals-drift.test.ts pins it to the gate. */
export const SENDER_REFUSAL = 'The named sender did not write in this turn or could not be verified';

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
