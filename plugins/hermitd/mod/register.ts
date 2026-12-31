import type { EngineInterface, Register, TurnStepInput } from 'claude-code';
import { APPROVAL_FAILURE } from './approval-messages';
import { CALLBACK_ADDRESS } from './callback-address';

type Command = { command: string; arg: string | null };
type Leg = { command: string; status: 'ok' | 'failed' | 'unknown' | 'skipped'; text: string; submitted_at?: string };
type Entry = {
  id: string;
  source: string;
  commands: Command[];
  legs?: Leg[];
};
type Decision = Partial<Entry> & {
  decision: 'pass' | 'run' | 'refuse' | 'ok' | 'queued' | 'send_failed' | 'deny' | 'chat' | 'forward' | 'script';
  command?: string;
  args?: string | null;
  to?: string | { sessionId: string };
  helper?: string;
  name?: string;
  reason?: string;
  text?: string;
  silent?: boolean;
  builtin?: boolean;
  state?: string;
  reply_to?: { source: string; chat_id: string };
  relays?: { text: string; reply_to: { source: string; chat_id: string } }[];
};
const pendingReplies = new Map<string, { reply_to: NonNullable<Decision['reply_to']>; helper: string; command: string; at: number }>();
const pendingChats: Decision[] = [];
const TICK_MS = 2000;
// The deadline only records an uncertain outcome; the run keeps its slot until it settles.
const deadlineFor = (command: Command) => command.command === '/compact' ? 300_000 : 120_000;
const SKILL_RE = /^\/[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/i;
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const KEEPALIVE_PROMPT = 'Reply with the single word OK. Do not deliberate.';

// Only a cheap shape filter here. The bridge owns envelope parsing, addressing,
// authorization and residency; prompts that do not start with `!<word>` never start a process.
export function isCommandPrompt(text: string): boolean {
  const body = /^\s*<channel\b[^>]*>([\s\S]*)<\/channel>\s*$/.exec(text)?.[1] ?? '';
  return /^(?:(?:<@!?\d+>|@\S+)\s*)?![a-z0-9_-]+(?:@[^\s]+)?(?:\s|$)/i.test(body.trim());
}

export function classifyStdout(command: string, text: string): 'ok' | 'failed' {
  const success = command === '/model' ? /^Set model to\b/i.test(text)
    : command === '/advisor' ? /^(?:Advisor set to\b|Advisor (?:disabled|turned off)\b)/i.test(text)
    : command === '/reload-plugins' ? /^Reloaded:/.test(text)
    : command === '/mcp' ? text.trim() !== '' && !/^(?:Couldn['’]t|Failed)\b|not found|needs sign-in/i.test(text.trim())
    : command === '/clear' && text === '';
  return success ? 'ok' : 'failed';
}

// These two can run a script review (`script_review.timeout_s`, 240 s at most) before they report;
// Claude Code's own limit is 30 s, and it kills the call with the report unsent.
const REVIEW_VERBS = new Set(['mod-review', 'command-run']);
const REVIEW_TIMEOUT_MS = 300_000;

export async function bridge($: EngineInterface, verb: string, payload = ''): Promise<Decision> {
  const [id, cwd] = await Promise.all([$.session.id(), $.session.root()]);
  const result = await $.process.run([
    'bash', `${$.plugin.root}/scripts/hermitd-exec.sh`, 'harness-mod', verb, id, payload,
  ], { cwd, ...(REVIEW_VERBS.has(verb) ? { timeoutMs: REVIEW_TIMEOUT_MS } : {}) });
  if (result.exitCode !== 0 || !result.stdout.trim()) throw new Error(`Harness bridge ${verb} failed`);
  return JSON.parse(result.stdout);
}

// An agent mod is a folder in the agent's own mod marketplace (scripts/mod-install.ts).
const AGENT_MOD = /^(.*)\/\.claude\/mods\/[a-z0-9][a-z0-9-]{0,63}\/?$/;

type Registering = { name: string; root: string };

/**
 * The verdict on a plugin about to load. Anything but one of the agent's mods passes with no
 * bridge call. An agent mod is judged by the bridge from its agent's folder, which needs no
 * session, and loads only when it is the reviewed text; a refusal other than an earlier
 * review's starts a review, which the caller runs outside the hook.
 */
export async function judgeAgentMod<R>(
  $: EngineInterface, e: Registering, next: () => Promise<R>, pluginRoot: string, startReview: () => void,
): Promise<R | { refuse: string }> {
  const project = AGENT_MOD.exec(e.root)?.[1];
  if (!project) return next();
  let verdict: { decision?: string; state?: string };
  try {
    const result = await $.process.run([
      'bash', `${pluginRoot}/scripts/hermitd-exec.sh`, 'harness-mod', 'mod-check', '', e.root,
    ], { cwd: project });
    if (result.exitCode !== 0 || !result.stdout?.trim()) throw new Error('mod check failed');
    verdict = JSON.parse(result.stdout);
  } catch {
    return { refuse: `${e.name}: its review state could not be read, so it stays off` };
  }
  if (verdict.decision === 'pass') return next();
  if (verdict.state !== 'blocked') startReview();
  return { refuse: `${e.name} is not the reviewed version (${verdict.state ?? 'unknown'}), so it stays off until a review approves it` };
}

let timer: { cancel(): void } | undefined;
let stateDir: string | undefined;
let loadAttempt: Promise<void> | undefined;
let lastId: string | undefined;
// Retries used for the current id when the bridge answered `pass` (resident id not stamped yet).
let loadRetry = 0;
const LOAD_RETRIES = 5;
let recovered = false;
let ticking = false;
// The main loop's running turn, from turn.start; subagent turns never gate the queue.
let mainTurn: string | undefined;
let idleSince = 0;
let lastTurnCompleteAt: number | null = null;
let lastScan: { at: number; sessionId: string; turnCompleteAt: number | null } | undefined;
let initialScan = false;
let request: Entry | undefined;
let legs: Leg[] = [];
// One $.command.run outstanding at a time, held until it settles.
let running = false;
let active: {
  command: Command;
  resolved: boolean;
  evidence?: Leg;
  stdoutStarted: boolean;
  startedAt: number;
  timer: { cancel(): void };
} | undefined;
// The resident's chat-set effort, applied per main-thread request; the session's own level stays.
type Effort = TurnStepInput['effort'];
let effort: Effort;

const busy = () => !!(request || running || active);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

// A reply the channel could not take is handed to the session to relay once.
async function relay($: EngineInterface, result: Pick<Decision, 'text' | 'reply_to'>) {
  await $.prompt.submit({ text: `Relay this harness command result once to ${JSON.stringify(result.reply_to)}: ${JSON.stringify(result.text)}. Do not run the command again.` });
}

// Requests the queue settled without running answer their chat from the claim or recover call.
async function relayUnanswered($: EngineInterface, result: Decision) {
  for (const failed of result.relays ?? []) await relay($, failed);
}

// Limit the encoded argument, including JSON escaping and routing metadata.
type CommandResult = Pick<Decision, 'id' | 'reason' | 'legs' | 'reply_to'>;
export function resultPayload(input: CommandResult) {
  const fits = (json: string) => {
    let bytes = 0;
    for (const char of json) {
      const cp = char.codePointAt(0)!;
      bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
      if (bytes > 100000) return false;
    }
    return true;
  };
  const full = JSON.stringify(input);
  if (fits(full)) return full;
  const texts = [input.reason ?? '', ...(input.legs ?? []).map(leg => leg.text)].map(text => [...text.slice(0, 100002)]);
  const encode = (n: number) => JSON.stringify({
    ...input, truncated: true,
    reason: input.reason === undefined ? undefined : texts[0]!.slice(0, n).join(''),
    legs: input.legs?.map((leg, i) => ({ ...leg, text: texts[i + 1]!.slice(0, n).join('') })),
  });
  let low = 0, high = 100000;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(encode(mid))) low = mid;
    else high = mid - 1;
  }
  const bounded = encode(low);
  if (!fits(bounded)) throw new Error('Command metadata exceeds the bridge limit');
  return bounded;
}

async function finalize($: EngineInterface, input: CommandResult) {
  const result = await bridge($, 'finalize', resultPayload(input));
  if (result.decision === 'send_failed') await relay($, result);
}

// Stops at the first leg that is not ok: a dependent leg never runs after an uncertain one.
async function settle($: EngineInterface, leg: Leg) {
  const current = request;
  if (!current) return;
  legs.push(leg);
  try {
    if (leg.status !== 'ok' || legs.length === current.commands.length) {
      const done = legs;
      request = undefined;
      legs = [];
      await finalize($, { id: current.id, legs: done });
    } else {
      // Progress survives a reload that replaces this copy, so the next copy knows where it stopped.
      await bridge($, 'leg', resultPayload({ id: current.id, legs }));
    }
  } finally {
    // A failed reply must not strand the work queued behind this one.
    schedule($);
  }
}

async function finish($: EngineInterface, leg: Leg) {
  if (!active) return;
  active.timer.cancel();
  active = undefined;
  await settle($, leg);
}

function observe($: EngineInterface) {
  if (!active?.resolved || !active.evidence) return;
  const current = active;
  // Finish outside the observing hook, so the next command cannot re-enter it.
  $.clock.after(0, () => {
    if (active === current) return finish($, current.evidence!);
  });
}

async function dispatch($: EngineInterface) {
  if (!request || active || running) return;
  const command = request.commands[legs.length];
  if (!command) return;
  if (command.command === '/doctor') return runDoctor($, request);
  if (command.command === '/effort') return setEffort($, command.arg ?? '');
  if (command.command === '/keepalive') return runKeepalive($);
  const current = {
    command, resolved: false, stdoutStarted: false,
    startedAt: Date.now(),
    evidence: undefined as Leg | undefined,
    timer: $.clock.after(deadlineFor(command), () => {
      if (active === current) return finish($, { command: command.command, status: 'unknown', text: 'deadline reached' });
    }),
  };
  active = current;
  running = true;
  try {
    const out = await $.command.run({ command: command.command.slice(1), args: command.arg ?? '' });
    if (active !== current) return;
    current.resolved = true;
    // A skill is a prompt for the model: resolving at submit is all a run reports.
    if (SKILL_RE.test(command.command)) current.evidence = { command: command.command, status: 'ok', text: 'submitted', submitted_at: new Date().toISOString() };
    // A reload returns its own output, so a recognized success needs no transcript row; any
    // other text is left to the transcript row or the deadline.
    else if (command.command === '/reload-plugins' && typeof out?.text === 'string'
      && classifyStdout(command.command, out.text) === 'ok') {
      current.evidence ??= { command: command.command, status: 'ok', text: out.text };
    }
    observe($);
  } catch (error) {
    if (active === current) await finish($, { command: command.command, status: 'failed', text: errorText(error) });
  } finally {
    running = false;
    if (!active) schedule($);
  }
}

// /doctor is a prompt-type command: run resolves at submit and prints no stdout, and its
// own turn replies to the chat through the skill-relay marker written first.
async function runDoctor($: EngineInterface, doctor: Entry) {
  running = true;
  let leg: Leg;
  try {
    // The bridge answers `pass` rather than exiting non-zero when it cannot record the target.
    if ((await bridge($, 'relay', JSON.stringify(doctor))).decision !== 'ok') throw new Error('Reply target not recorded');
    await $.command.run({ command: 'doctor', args: '' });
    leg = { command: '/doctor', status: 'ok', text: 'submitted', submitted_at: new Date().toISOString() };
  } catch (error) {
    leg = { command: '/doctor', status: 'failed', text: errorText(error) };
  } finally {
    running = false;
  }
  await settle($, leg).catch(() => undefined);
}

async function runKeepalive($: EngineInterface) {
  running = true;
  const command = '/keepalive';
  let leg: Leg;
  try {
    const result = await $.model.fork({ prompt: KEEPALIVE_PROMPT });
    if (!result.isAnswered && result.reason !== 'empty-reply') {
      // A failed fork can still have spent tokens; keep its usage for the cost row.
      const usage = 'usage' in result ? result.usage : null;
      leg = { command, status: 'failed', text: usage ? JSON.stringify({ answered: false, reason: result.reason, usage }) : result.reason };
    } else {
      leg = { command, status: 'ok', text: JSON.stringify({
        answered: result.isAnswered,
        reason: result.isAnswered ? null : result.reason,
        usage: result.usage ?? null,
      }) };
    }
  } catch (error) {
    leg = { command, status: 'failed', text: errorText(error) };
  } finally {
    running = false;
  }
  await settle($, leg).catch(() => undefined);
}

// /effort with a warm cache opens a confirmation no mod can answer and rewrites the user's
// default, so the level is applied to each request instead and kept in state for a reload.
async function setEffort($: EngineInterface, level: string) {
  running = true;
  let leg: Leg;
  try {
    // `auto` clears the override, as the native command resets to the model default.
    const clear = level === 'auto';
    if (!clear && !EFFORT_LEVELS.has(level)) throw new Error(`Unknown effort level: ${level}`);
    if (!stateDir) throw new Error('No resident state directory');
    await $.fs.write(`${stateDir}/effort-override.json`, JSON.stringify({ level: clear ? null : level, set_at: new Date().toISOString() }) + '\n');
    effort = clear ? undefined : level as Effort;
    leg = { command: '/effort', status: 'ok', text: clear ? 'Effort override cleared; the launch level applies' : `Effort set to ${level}; the status line still shows the launch level` };
  } catch (error) {
    leg = { command: '/effort', status: 'failed', text: errorText(error) };
  } finally {
    running = false;
  }
  await settle($, leg).catch(() => undefined);
}

async function readEffort($: EngineInterface, dir: string) {
  try {
    const level = JSON.parse(String(await $.fs.read(`${dir}/effort-override.json`))).level;
    effort = EFFORT_LEVELS.has(level) ? level : undefined;
  } catch {
    effort = undefined;
  }
}

// A pause or a cancel ends the running turn natively: a dialog it holds closes unanswered, and
// later commands keep working, which an Escape keystroke would not allow.
async function runPause($: EngineInterface, entry: Decision) {
  let leg: Leg = { command: 'turn.abort', status: 'ok', text: 'no turn' };
  if (mainTurn) {
    try {
      await $.turn.abort({ turnId: mainTurn });
      leg = { ...leg, text: 'turn aborted' };
    } catch (error) {
      leg = { ...leg, status: 'failed', text: errorText(error) };
    }
  }
  await finalize($, { id: entry.id, legs: [leg] });
}

function schedule($: EngineInterface) {
  $.clock.after(0, () => {
    if (!busy() && !mainTurn && pendingChats.length) return runChat($, pendingChats.shift()!);
    return dispatch($);
  });
}

// A Claude Code built-in run by a mod can open a terminal panel that settles only when someone
// presses Escape, holding the one-run slot; only built-ins core routes here (`builtin`) run.
async function commandText($: EngineInterface, name: string, args: string | null | undefined, builtin = false): Promise<string> {
  try {
    const listed = (await $.command.list()).find(command => command.name === name);
    if (!listed) return `!${name} is not available.`;
    if (listed.source === 'builtin' && !builtin) return `!${name} is a Claude Code built-in, which chat cannot run. Use a script or mod command instead.`;
    const out = await $.command.run({ command: name, args: args ?? '' });
    // /context prints a terminal grid and leaves its markdown table for the model; other
    // commands' notes for the model stay out of chat.
    return out.text || (name === 'context' && out.context?.join('\n\n')) || `!${name} returned no output.`;
  } catch (error) {
    return `!${name} failed: ${errorText(error).replace(/[\r\n]+/g, ' ')}`;
  }
}

async function runChat($: EngineInterface, decision: Decision) {
  running = true;
  try {
    const text = await commandText($, decision.command!.slice(1), decision.args, decision.builtin);
    await finalize($, { reason: text, reply_to: decision.reply_to });
  } finally {
    running = false;
    schedule($);
  }
}

async function forwardChat($: EngineInterface, decision: Decision) {
  const id = crypto.randomUUID();
  const name = decision.command!.slice(1);
  const args = decision.args ?? '';
  const shown = `${name}${args ? ` ${args}` : ''}`;
  for (const [key, value] of pendingReplies) if (Date.now() - value.at > 86400000) pendingReplies.delete(key);
  pendingReplies.set(id, { reply_to: decision.reply_to!, helper: decision.helper!, command: name, at: Date.now() });
  const text = `The operator ran \`!${shown}\` in this task's conversation. Run \`/${shown}\`. If this session does not have that command, say so in your report; do not substitute another action.\n[hermitd chat-command ${JSON.stringify({ v: 1, id, command: name, args })}]`;
  try {
    const result = await $.session.send({ to: decision.to!, text });
    if (!result.isDelivered) throw new Error(result.reason);
  } catch (error) {
    pendingReplies.delete(id);
    await finalize($, { reason: `!${name} could not be forwarded: ${errorText(error).replace(/[\r\n]+/g, ' ')}`, reply_to: decision.reply_to });
  }
}

function start($: EngineInterface, entry: Decision) {
  request = { id: entry.id!, source: entry.source!, commands: entry.commands ?? [] };
  legs = [...(entry.legs ?? [])];
  schedule($);
}

// Called once per session id, never per tick: a guest session costs one process per id change,
// plus at most LOAD_RETRIES while the bridge answers `pass`.
// A bridge failure is not a verdict, so the next tick tries the same id again.
async function loadedFor($: EngineInterface, id: string) {
  if (loadAttempt) return loadAttempt;
  loadAttempt = loadSession($, id);
  try { await loadAttempt; } finally { loadAttempt = undefined; }
}

async function loadSession($: EngineInterface, id: string) {
  if (id !== lastId) loadRetry = 0;
  lastId = id;
  const result = await bridge($, 'loaded').catch(error => {
    lastId = undefined;
    throw error;
  });
  if (result.decision !== 'ok' || !result.state) {
    stateDir = undefined;
    effort = undefined;
    // session.start can run before the SessionStart hook stamps the resident id, so a `pass` is retried a few times with backoff.
    if (loadRetry < LOAD_RETRIES) {
      const delay = 2000 * 2 ** loadRetry++;
      $.clock.after(delay, async () => {
        if (lastId === id && !stateDir) await loadedFor($, id).catch(() => undefined);
      });
    }
    return;
  }
  stateDir = result.state;
  idleSince = await $.clock.now();
  await readEffort($, result.state);
  if (recovered) return;
  recovered = true;
  const resumed = await bridge($, 'recover');
  await relayUnanswered($, resumed);
  if (resumed.decision === 'run' && !busy()) start($, resumed);
}

async function hasPause($: EngineInterface, dir: string, names: string[]): Promise<boolean> {
  for (const name of names) {
    try {
      const source = JSON.parse(String(await $.fs.read(`${dir}/${name}`))).source;
      if (source === 'pause' || source === 'cancel') return true;
    } catch {}
  }
  return false;
}

// The SessionStart hook stamps the source and time of the latest reset.
const STAMPED: Record<string, { source: string; text: string }> = {
  '/clear': { source: 'clear', text: 'Context cleared' },
  '/compact': { source: 'compact', text: 'Context compacted' },
};
async function confirmFromStamp($: EngineInterface, dir: string) {
  const current = active;
  if (!current?.resolved || current.evidence) return;
  const expected = STAMPED[current.command.command];
  if (!expected) return;
  try {
    const stamp = JSON.parse(String(await $.fs.read(`${dir}/session-start.json`)));
    if (stamp.source !== expected.source || !(Date.parse(stamp.at) >= current.startedAt)) return;
    // The active leg may have changed during the read.
    if (active !== current || current.evidence) return;
    current.evidence = { command: current.command.command, status: 'ok', text: expected.text };
    observe($);
  } catch {}
}

async function reconcile($: EngineInterface, sessionId: string) {
  initialScan = true;
  lastScan = { at: await $.clock.now(), sessionId, turnCompleteAt: lastTurnCompleteAt };
  // A failed scan waits for the next scan window; it never holds back the queue below.
  await bridge($, 'reconcile').catch(() => undefined);
}

async function tick($: EngineInterface) {
  if (ticking) return;
  ticking = true;
  try {
    const id = await $.session.id();
    if (id !== lastId) await loadedFor($, id).catch(() => undefined);
    if (!stateDir) return;
    await confirmFromStamp($, stateDir);
    const now = await $.clock.now();
    const idle = !mainTurn && !busy();
    if (idle) {
      if (!initialScan) await reconcile($, id);
      else if (now - idleSince >= 60_000
          && (!lastScan || lastScan.sessionId !== id || lastScan.turnCompleteAt !== lastTurnCompleteAt || now - lastScan.at >= 300_000)) {
        const files = await $.fs.list(stateDir).catch(() => []);
        if (files.some(file => file.kind === 'file' && file.name === 'recovery-pending')) await reconcile($, id);
        else lastScan = { at: now, sessionId: id, turnCompleteAt: lastTurnCompleteAt };
      }
    }
    const dir = `${stateDir}/harness-queue`;
    const names = (await $.fs.list(dir).catch(() => [])).filter(e => e.kind === 'file' && e.name.endsWith('.json')).map(e => e.name);
    if (names.length === 0) return;
    // Idle: the claim itself puts a pause or cancel first. Mid-turn or mid-run, only those
    // may go ahead, so the files are read for one only then.
    if (!idle && !(await hasPause($, dir, names))) return;
    const claimed = await bridge($, 'claim', idle ? JSON.stringify({ lastTurnCompleteAt }) : 'pause');
    await relayUnanswered($, claimed);
    if (claimed.decision !== 'run') return;
    if (claimed.source === 'pause' || claimed.source === 'cancel') await runPause($, claimed);
    else start($, claimed);
  } catch {
    // The next tick tries again; a bridge failure must not stop the timer.
  } finally {
    ticking = false;
  }
}

/** Is this the always-on session? One a person opened and one the agent started in the background keep Claude Code's own handling. */
async function alwaysOn($: EngineInterface): Promise<boolean> {
  if (await $.env.get('HERMIT_MANAGED') !== '1' || await $.env.get('CLAUDE_JOB_DIR')) return false;
  if (loadAttempt) await loadAttempt.catch(() => undefined);
  const id = await $.session.id();
  if (id !== lastId) await loadedFor($, id).catch(() => undefined);
  return stateDir !== undefined;
}

/** `evalRun` in scripts/lib/turn-origin.ts. A variable that cannot be read is no eval run. */
async function evalRun($: EngineInterface): Promise<boolean> {
  try {
    return await $.env.get('EVAL_HERMIT_RESIDENT') === '1' && await $.env.get('HERMIT_RESIDENT') !== '1'
      && await $.env.get('HERMIT_MANAGED') !== '1' && !await $.env.get('CLAUDE_JOB_DIR');
  } catch { return false; }
}

async function park($: EngineInterface, payload: object): Promise<Decision> {
  try {
    const result = await bridge($, 'park', JSON.stringify(payload));
    if (result?.decision === 'pass') return result;
    if (result?.decision === 'deny' && typeof result.reason === 'string' && result.reason) return result;
  } catch { /* A failed check refuses. */ }
  return { decision: 'deny', reason: APPROVAL_FAILURE };
}

const LIMIT_MENU = 'rate-limit-options';
// Mods loaded after this one whose source names the menu, so they may answer it.
const limitMenuMods = new Set<string>();

/**
 * Whether a mod answers the usage-limit menu itself. Hooks run in load order, so this one has to step aside for it.
 * Claude Code says which events a mod hooks but not for which commands, so its code has to name the menu.
 */
export async function answersLimitMenu($: EngineInterface, e: { root: string; uses: { events: readonly string[] } }): Promise<boolean> {
  if (!e.uses.events.some(event => event === 'command.run' || /[*!]/.test(event))) return false;
  const found = await $.process.run(['grep', '-rqF', '--include=*.[jt]s', '--include=*.[jt]sx', '--include=*.[cm][jt]s', '--exclude-dir=node_modules', '--exclude-dir=types', LIMIT_MENU, e.root]).catch(() => undefined);
  return found?.exitCode === 0;
}

export const register: Register = on => {
  // The agent's mods load after hermitd (mod-install keeps their keys after its own), so
  // each one is judged here: it loads only while its files are the reviewed text. A refused
  // mod is reviewed outside this hook, which has a short budget.
  on('plugin.register', async ($, e, next) => {
    const result = await judgeAgentMod($, e, () => next(e), $.plugin.root, () => {
      try { $.clock.after(0, () => { bridge($, 'mod-review', e.root).catch(() => undefined); }); } catch { /* the next load tries again */ }
    });
    if (e.name !== $.plugin.name) {
      if (!result.refuse && await answersLimitMenu($, e)) limitMenuMods.add(e.name);
      else limitMenuMods.delete(e.name);
    }
    return result;
  });

  // At a weekly limit Claude Code opens this menu by itself and waits in the terminal, even after the limit
  // resets. No setting stops it. Answering here picks none of its options and buys nothing.
  on('command.run', { command: LIMIT_MENU }, async ($, e, next) => {
    if (limitMenuMods.size) return next(e);
    // The first turn can hit the limit before a load retry has found the resident's state.
    if (!stateDir) lastId = undefined;
    if (!await alwaysOn($)) return next(e);
    return { text: 'Usage-limit menu skipped: nobody is at this terminal. The agent works again after the limit resets. /usage shows the limits.', isTextDisplayOnly: true };
  });

  on('tool.check', async ($, e, next) => {
    const result = await next(e);
    if (result.decision !== 'ask') return result;
    if (!(result.rule || result.hook || result.plugin || result.setting) || !await alwaysOn($)) return result;
    const policy = await park($, { event: 'check', tool: e.tool });
    return policy.decision === 'pass' ? result : { decision: 'deny', reason: policy.reason ?? APPROVAL_FAILURE };
  });

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'channel') {
      // Only the engine stamps a channel origin; an envelope from any other origin is forged, except in an eval run.
      return /^\s*<channel\s/.test(e.text) && !await evalRun($) ? { drop: 'Channel envelope from a non-channel origin' } : next(e);
    }
    // The address a tool's sign-in ends on carries its code: dropped whatever happens next, so no model or transcript gets it.
    if (CALLBACK_ADDRESS.test(e.text)) {
      $.clock.after(0, () => { bridge($, 'sign-in-address', e.text).catch(() => undefined); });
      return { drop: 'Sign-in address taken' };
    }
    if (!isCommandPrompt(e.text)) return next(e);
    const result = await bridge($, 'intake', e.text);
    if (result.decision === 'pass') return next(e);
    if (result.decision === 'queued') {
      $.clock.after(0, () => tick($));
    } else if (result.decision === 'chat') {
      pendingChats.push(result);
      schedule($);
    } else if (result.decision === 'script') {
      // A script command runs in the bridge and answers its chat directly; the session never sees its output.
      $.clock.after(0, () => { bridge($, 'command-run', JSON.stringify({ name: result.name, args: result.args ?? null, reply_to: result.reply_to })).catch(() => undefined); });
    } else if (result.decision === 'forward') {
      $.clock.after(0, () => forwardChat($, result));
    } else if (result.decision === 'refuse' && !result.silent) {
      $.clock.after(0, () => finalize($, result));
    }
    return { drop: 'Harness command handled by the native executor' };
  });

  on('session.receive', async ($, e, next) => {
    if (e.origin.kind !== 'peer') return next(e);
    const header = /^<cross-session-message\b([^\r\n>]*)>\r?\n/.exec(e.text);
    if (!header) return next(e);
    const from = /(?:^|\s)from="([^"<>\r\n]+)"/.exec(header[1]!)?.[1];
    const fromName = /(?:^|\s)from-name="([^"<>\r\n]+)"/.exec(header[1]!)?.[1];
    if (!from || !fromName) return next(e);
    const body = e.text.slice(header[0].length).replace(/\r?\n<\/cross-session-message>\s*$/, '');
    const resultMatch = /(?:^|\n)\[hermitd chat-command-result (\{[^\n]*\})\]\s*$/.exec(body);
    if (resultMatch) {
      let payload: any;
      try { payload = JSON.parse(resultMatch[1]!); } catch { return next(e); }
      const pending = payload.v === 1 && typeof payload.id === 'string' ? pendingReplies.get(payload.id) : undefined;
      if (!pending || fromName !== pending.helper) return next(e);
      const result = body.slice(0, resultMatch.index).trimEnd();
      const header = `Result of \`!${pending.command}\`:`;
      if (!result.startsWith(`${header}\n`)) return next(e);
      pendingReplies.delete(payload.id);
      const text = result.slice(header.length + 1);
      $.clock.after(0, () => finalize($, { reason: `Result of \`!${pending.command}\` from helper ${pending.helper}:\n${text}`, reply_to: pending.reply_to }));
      return { consumed: 'chat command result' };
    }
    const requestMatch = /(?:^|\n)\[hermitd chat-command (\{[^\n]*\})\]\s*$/.exec(body);
    if (!requestMatch) return next(e);
    let payload: any;
    try { payload = JSON.parse(requestMatch[1]!); } catch { return next(e); }
    if (payload.v !== 1 || typeof payload.id !== 'string' || typeof payload.command !== 'string' || typeof payload.args !== 'string') return next(e);
    let peer: { name?: string; commands?: unknown };
    try { peer = await bridge($, 'peer-name'); } catch { return next(e); }
    if (!peer.name || fromName !== peer.name || !Array.isArray(peer.commands) || !peer.commands.includes(payload.command)
      || !(await $.command.list()).some(command => command.name === payload.command)) return next(e);
    $.clock.after(0, async () => {
      const text = await commandText($, payload.command, payload.args);
      await $.session.send({ to: from, text: `Result of \`!${payload.command}\`:\n${text}\n[hermitd chat-command-result ${JSON.stringify({ v: 1, id: payload.id })}]` });
    });
    return { consumed: 'chat command request' };
  });

  on('session.append', { door: 'command' }, async ($, e, next) => {
    const result = await next(e);
    // A rejected command (such as `/model` with an unknown model) appends system rows with
    // engine origin; the command-name and args match below still ties them to this run.
    const own = (e.origin.kind === 'engine' && e.message?.type === 'system')
      || (e.origin.kind === 'plugin' && 'name' in e.origin && e.origin.name === $.plugin.name);
    if (!active || !own) return result;
    const content = e.message?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter((part: { type: string }) => part.type === 'text').map((part) => String(part.text ?? '')).join('\n') : '';
    const dispatched = /<command-name>([^<]+)<\/command-name>/.exec(text);
    if (dispatched) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? '';
      active.stdoutStarted = dispatched[1] === active.command.command && args === (active.command.arg ?? '');
    }
    const stdout = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text);
    if (!stdout || !active.stdoutStarted) return result;
    const command = active.command.command;
    if (command === '/compact' || SKILL_RE.test(command)) return result;
    const observed = stdout[1] ?? '';
    const status = classifyStdout(command, observed);
    // A cleared context is reported from the SessionStart stamp, once the resident id is current.
    if (command === '/clear' && status === 'ok') return result;
    active.evidence = { command, status, text: observed };
    observe($);
    return result;
  });

  on('session.start', async ($, e, next) => {
    const result = await next(e);
    timer ??= $.clock.every(TICK_MS, () => tick($));
    await loadedFor($, await $.session.id()).catch(() => undefined);
    return result;
  });

  // Subagents keep their own level, and a model with no effort setting is sent none.
  on('turn.step', async function* ($, e, next) {
    return yield* next(effort && e.agentId === undefined && e.effort !== undefined ? { ...e, effort } : e);
  });

  on('turn.start', async ($, e, next) => {
    const result = await next(e);
    if (e.agentId === undefined) mainTurn = e.turnId;
    return result;
  });

  on('turn.complete', async ($, e, next) => {
    // Read before next(e): the next prompt's hook can stamp its turn while this chain runs.
    const endedAt = !e.agentId && e.isAborted ? await $.clock.now() : null;
    const result = await next(e);
    if (!e.agentId) {
      if (endedAt !== null) bridge($, 'turn-end', JSON.stringify({ at: endedAt, reason: 'aborted' })).catch(() => undefined);
      mainTurn = undefined;
      lastTurnCompleteAt = await $.clock.now();
      idleSince = lastTurnCompleteAt;
      // A request queued mid-turn is claimed now, before the next turn can start.
      $.clock.after(0, () => tick($));
      if (pendingChats.length) schedule($);
    }
    return result;
  });
};
