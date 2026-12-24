// Routine wake gate — the subprocess-side decision that keeps a due routine from
// waking the model when there is nothing to do.
//
// `routines.ts due` runs this at fire time, after the pause/waiting/turn-open gates
// and before the cursor is consumed. A `skip` verdict consumes the cursor, stamps
// `skipped-precheck`, and emits nothing: the routine counts as having run, at zero
// token cost. Anything else wakes the session exactly as before, so a broken gate
// costs no more than having no gate at all.
//
// Providers:
//   "reflect"      — the shipped reflect cadence check (scripts/reflect-precheck.ts),
//                    which already decides empty vs run from state on disk. Its run
//                    verdict JSON is cached in state/reflect-gate.json so the awake
//                    skill does not re-run it (that would double the script's
//                    observation-ledger append).
//   "doctor"       — runs doctor-check.ts --gate: SKIP when escalation.new is empty
//                    and the ledger is healthy, WAKE otherwise. The gate run IS the
//                    fire's run (checks + ledger writes happen once, not twice).
//   "hermitd:maintenance": runs maintenance.ts --gate, the scheduled cleanup: the gate run
//                    IS the fire's run. SKIP when every step worked, HOLD when one
//                    failed or the run was cut off, for one notice and a retry.
//   "<path>"       — a project-relative executable the operator owns. Verdict-only:
//                    the first stdout line must be SKIP, WAKE or HOLD <code>. Nothing
//                    it prints reaches the wake prompt; gate output is untrusted text,
//                    and the wake prompt is what lib/trigger-source.ts classifies the
//                    turn by, so a payload there could both inject and misattribute.
//                    HOLD holds the routine until a later SKIP or WAKE
//                    (failure-pause.ts). The code token is the only gate output core
//                    keeps, and only when it is a key of the routine's `hold_notes`;
//                    anything else reads as `other`.
//
// Trust class: an operator-declared executable run unattended by the monitor is the
// same class as `monitors[].command`, and carries the same protection (native
// permission prompt, see settings-gate.ts). No approval registry beyond that.
//
// Every failure mode is fail-open: the verdict is `error`, the routine wakes, and the
// reason lands on the ledger row so `routines.ts health` and the doctor can show an
// operator that they are paying for wakes they meant to skip.

import fs from 'node:fs';
import path from 'node:path';
import { lastRoutineFire } from './history';
import { writeFileAtomic } from '../md-write';
import { adoptConfiguredScripts, pinKey, pinState, storedText } from '../script-pins';
import { readSettledConfig } from '../config-read';
import { reviewScript } from '../script-review';

type Json = any;

export type GateVerdict = {
  verdict: 'skip' | 'wake' | 'error' | 'hold';
  /** Present on `error`: timeout | exit:<code> | bad-verdict | spawn | <config reason>. */
  detail?: string;
  /** Present on an `error` from resolving the precheck (bad config, script gone or not executable). */
  resolve?: true;
  /** Present on `hold`: a declared `hold_notes` key, else `other`. */
  code?: string;
  /** Present on a reflect `wake`: reflect-precheck's parsed run verdict for the skill. */
  reflect?: Json;
  /** The script's project-relative path, when a review approved its new text on this fire. */
  reviewed?: string;
};

// A successful review is maintenance news, even when the routine runs in a team chat.
export async function announceGateApproval(hermitDir: string, script: string, language: unknown): Promise<void> {
  try {
    const { appendMaintainerFindings, sendOperatorNotice } = await import('../channel-send');
    const { loadMessages } = await import('../messages');
    const text = loadMessages(hermitDir, language).t('script_reviewed', { path: script });
    const { maintainer } = await sendOperatorNotice(hermitDir, { maintainer: { text, fallback: 'client' }, timeoutMs: 8000 });
    // The router already saves failures on a configured maintainer channel.
    if (maintainer?.route === 'client' && !maintainer.ok) appendMaintainerFindings(hermitDir, text);
  } catch { /* Best effort. The gate-reviewed ledger row stays. */ }
}

/** Hold codes for a script that has no approved text to run (lib/script-pins.ts), with their notice lines. */
export const SCRIPT_BLOCKED = 'script_blocked';
export const SCRIPT_UNREVIEWED = 'script_unreviewed';
export const SCRIPT_HOLD_MESSAGES: Record<string, 'routine_held_script_blocked' | 'routine_held_script_unreviewed'> = {
  [SCRIPT_BLOCKED]: 'routine_held_script_blocked',
  [SCRIPT_UNREVIEWED]: 'routine_held_script_unreviewed',
};

export const BUILTIN_REFLECT = 'reflect';
export const BUILTIN_DOCTOR = 'doctor';
export const BUILTIN_LATER = 'later';
export const BUILTIN_DREAM = 'dream';
// Prefixed because it deletes: a bare name would take over an operator's script of the same name.
export const BUILTIN_MAINTENANCE = 'hermitd:maintenance';
export const BUILTINS: ReadonlySet<string> = new Set([BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM, BUILTIN_MAINTENANCE]);
/** Hold code for a scheduled cleanup that failed or did not finish (lib/routines/hold-notice.ts words it). */
export const MAINTENANCE_FAILED = 'maintenance_failed';
export const DEFAULT_GATE_TIMEOUT_S = 30;
export const MAX_GATE_TIMEOUT_S = 300;
/** Verdict is one short line; anything past this is a misbehaving gate, not a payload. */
const MAX_GATE_STDOUT = 4096;

/**
 * Shape check for `routines[].precheck`, shared with validate-config.ts.
 * Containment against the project root is re-checked at fire time by resolveGate()
 * — this half only needs the config to be well-formed, and runs where the project
 * root is not necessarily known.
 */
export function validatePrecheckValue(value: unknown): string | null {
  if (typeof value !== 'string') return 'must be a string ("reflect", "doctor", "later", "dream", "hermitd:maintenance", or a project-relative script path)';
  const raw = value.trim();
  if (!raw) return 'must not be empty';
  if (BUILTINS.has(raw)) return null;
  if (path.isAbsolute(raw)) return 'must be project-relative, not an absolute path';
  if (raw.split(path.sep).includes('..')) return 'must not contain ".." segments';
  return null;
}

export function validatePrecheckTimeout(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 'must be an integer (seconds)';
  if (value < 1 || value > MAX_GATE_TIMEOUT_S) {
    // The cap is not arbitrary: the routine monitor polls sequentially and the doctor
    // calls it stale after max(10 x interval, 10min), so one gate must stay well inside
    // that. A check that needs longer than five minutes is a /watch, not a gate.
    return `must be between 1 and ${MAX_GATE_TIMEOUT_S}`;
  }
  return null;
}

export function gateTimeoutMs(routine: Json): number {
  const configured = routine?.precheck_timeout_s;
  const seconds = validatePrecheckTimeout(configured) === null ? configured : DEFAULT_GATE_TIMEOUT_S;
  return seconds * 1000;
}

/** `.hermit/` lives directly under the project root. */
export function projectRootOf(hermitDir: string): string {
  return path.dirname(path.resolve(hermitDir));
}

/**
 * Resolve a routine's `precheck` to something runnable, or say why not.
 * Containment is checked against the resolved real project root so a symlink
 * inside the project cannot point the monitor outside it.
 */
export function resolveGate(
  precheck: unknown,
  projectRoot: string,
): { kind: 'builtin'; name: string } | { kind: 'script'; abs: string } | { kind: 'invalid'; detail: string } {
  const shapeError = validatePrecheckValue(precheck);
  if (shapeError) return { kind: 'invalid', detail: 'bad-config' };
  const raw = String(precheck).trim();
  if (BUILTINS.has(raw)) return { kind: 'builtin', name: raw };

  return resolveProjectScript(raw, projectRoot);
}

/** Resolve an executable contained in the real project root. */
export function resolveProjectScript(
  raw: unknown,
  projectRoot: string,
): { kind: 'script'; abs: string } | { kind: 'invalid'; detail: string } {
  if (validatePrecheckValue(raw) || BUILTINS.has(String(raw).trim())) return { kind: 'invalid', detail: 'bad-config' };
  try {
    const root = fs.realpathSync(projectRoot);
    const abs = path.resolve(root, String(raw).trim());
    if (abs !== root && !abs.startsWith(root + path.sep)) return { kind: 'invalid', detail: 'outside-project' };
    const real = fs.realpathSync(abs);
    if (real !== root && !real.startsWith(root + path.sep)) return { kind: 'invalid', detail: 'outside-project' };
    if (!fs.statSync(real).isFile()) return { kind: 'invalid', detail: 'not-a-file' };
    fs.accessSync(real, fs.constants.X_OK);
    return { kind: 'script', abs: real };
  } catch {
    return { kind: 'invalid', detail: 'not-executable' };
  }
}

/**
 * Environment handed to an operator gate. Deliberately built up, never spread from
 * `process.env`: the monitor inherits the session's environment, which carries auth
 * material an unattended third-party script has no business seeing.
 */
function gateEnv(routineId: string, hermitDir: string, lastFired: string | null): Record<string, string> {
  return {
    ...operatorScriptEnv(hermitDir),
    ROUTINE_ID: routineId,
    // Empty on a routine's first ever fire: the gate should read that as
    // "everything is new". Deliberately the last `fired`, not the last `started`
    // — a fire that died mid-run must re-report its items, not lose them.
    ROUTINE_LAST_FIRED: lastFired || '',
  };
}

/** The base environment for any operator script run unattended (gates, doctor checks). */
export function operatorScriptEnv(hermitDir: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HERMIT_DIR: path.resolve(hermitDir),
  };
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.LANG) env.LANG = process.env.LANG;
  if (process.env.CLAUDE_CONFIG_DIR !== undefined) env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  if (process.env.HERMIT_PLUGIN_ROOT !== undefined) env.HERMIT_PLUGIN_ROOT = process.env.HERMIT_PLUGIN_ROOT;
  return env;
}

/**
 * The first MAX_GATE_STDOUT bytes of a file, without reading the rest into memory.
 *
 * Deliberately not `readFileSync(...).slice(...)`: the gate's stdout is a file, not
 * a pipe, so nothing bounds how much a misbehaving gate writes before it exits or
 * times out. Slicing after the read would still materialize the whole thing — an
 * OOM in the routine monitor, which the operator sees as a dead monitor and a
 * watchdog re-arm.
 */
function readBoundedPrefix(filePath: string): string {
  const fh = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(MAX_GATE_STDOUT);
    const read = fs.readSync(fh, buf, 0, MAX_GATE_STDOUT, 0);
    return buf.toString('utf-8', 0, read);
  } finally {
    fs.closeSync(fh);
  }
}

/**
 * Run one command and return its first stdout line plus how it ended.
 *
 * stdout goes to a file, never a pipe, so a background helper cannot hold a
 * pipe read open. The gate runs in its own process group, which is killed after
 * every exit or timeout.
 */
function spawnGate(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  scratchDir: string,
): { firstLine: string; ok: boolean; detail?: string } {
  const outPath = path.join(scratchDir, `.gate-${process.pid}-${Date.now()}.out`);
  let fd: number | null = null;
  try {
    fs.mkdirSync(scratchDir, { recursive: true });
    fd = fs.openSync(outPath, 'w');
    const result: Json = Bun.spawnSync({
      cmd,
      cwd,
      env,
      stdio: ['ignore', fd, 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      detached: true,
    });
    try { process.kill(-result.pid, 'SIGKILL'); }
    catch { /* best effort: the group is already gone */ }
    fs.closeSync(fd);
    fd = null;
    return scriptRun(outPath, { timedOut: result.exitedDueToTimeout, signalCode: result.signalCode, exitCode: result.exitCode });
  } catch {
    return { firstLine: '', ok: false, detail: 'spawn' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(outPath); } catch { /* best effort */ }
  }
}

/**
 * spawnGate's async twin, for callers that run several scripts side by side (doctor
 * checks). Same contract: stdout to a file read only up to a bounded prefix, its own
 * process group killed after exit or timeout. `tag` keeps concurrent runs' files apart.
 */
export async function spawnScript(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  scratchDir: string,
  tag: string,
): Promise<ScriptRun> {
  const outPath = path.join(scratchDir, `.script-${process.pid}-${tag}-${Date.now()}.out`);
  let fd: number | null = null;
  let pid: number | undefined;
  try {
    fs.mkdirSync(scratchDir, { recursive: true });
    fd = fs.openSync(outPath, 'w');
    const child = Bun.spawn({ cmd, cwd, env, stdio: ['ignore', fd, 'ignore'], detached: true });
    pid = child.pid;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    await child.exited;
    clearTimeout(timer);
    fs.closeSync(fd);
    fd = null;
    return scriptRun(outPath, { timedOut, signalCode: child.signalCode, exitCode: child.exitCode });
  } catch {
    return { firstLine: '', ok: false, detail: 'spawn' };
  } finally {
    // The group outlives the script when it left a background child behind.
    if (pid !== undefined) { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(outPath); } catch { /* best effort */ }
  }
}

export type ScriptRun = { firstLine: string; ok: boolean; detail?: string };

/** A finished run's first stdout line and how it ended, shared by spawnGate and spawnScript. */
function scriptRun(outPath: string, ended: { timedOut: boolean; signalCode?: string | number | null; exitCode: number | null }): ScriptRun {
  let firstLine = '';
  try {
    firstLine = readBoundedPrefix(outPath).split('\n')[0].trim();
  } catch { /* no output is not an error by itself: the verdict check decides */ }
  if (ended.timedOut) return { firstLine, ok: false, detail: 'timeout' };
  if (ended.signalCode) return { firstLine, ok: false, detail: `signal:${ended.signalCode}` };
  if (ended.exitCode !== 0) return { firstLine, ok: false, detail: `exit:${ended.exitCode}` };
  return { firstLine, ok: true };
}

/**
 * Where the reflect provider parks its run verdict for the awake skill.
 *
 * Keyed by routine id, not by cron mark alone: nothing stops two routines from both
 * declaring `precheck: "reflect"` and coming due in the same minute, and a flat
 * `{ mark, reflect }` file would let the second overwrite the first: the mark check
 * in precheck.ts passes for both, so one routine would consume the other's verdict.
 */
export function reflectGatePath(hermitDir: string): string {
  return path.join(hermitDir, 'state', 'reflect-gate.json');
}

function readReflectGateFile(hermitDir: string): Json {
  try {
    const parsed = JSON.parse(fs.readFileSync(reflectGatePath(hermitDir), 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function readReflectGate(hermitDir: string, routineId: string): { mark?: string; reflect?: Json } | null {
  const entry = readReflectGateFile(hermitDir)?.[routineId];
  return entry && typeof entry === 'object' ? entry : null;
}

function writeReflectGate(hermitDir: string, routineId: string, mark: string, reflect: Json): void {
  try {
    const p = reflectGatePath(hermitDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    // Read-modify-write is safe here: the routine monitor polls its due routines
    // sequentially in one process, so there is no second writer to race.
    const next = { ...(readReflectGateFile(hermitDir) || {}), [routineId]: { mark, reflect } };
    writeFileAtomic(p, JSON.stringify(next, null, 2) + '\n');
  } catch { /* the wake still happens; the skill falls back to running the precheck itself */ }
}

function runReflectGate(hermitDir: string, routineId: string, timeoutMs: number, mark: string): GateVerdict {
  const pluginRoot = path.resolve(import.meta.dir, '../../..');
  const script = path.join(pluginRoot, 'scripts', 'reflect-precheck.ts');
  const projectRoot = projectRootOf(hermitDir);
  // reflect-precheck.ts pins its state-dir argv against the hermit dir it resolves
  // from cwd, so it must run from the project root with the absolute dir.
  const { firstLine, ok, detail } = spawnGate(
    [process.execPath, script, path.resolve(hermitDir), pluginRoot],
    projectRoot,
    // The builtin is plugin code, not third-party: it shells out to the archive
    // scripts and needs the ambient environment the monitor already has.
    { ...(process.env as Record<string, string>) },
    timeoutMs,
    path.join(hermitDir, 'state'),
  );
  if (!ok) return { verdict: 'error', detail: detail || 'spawn' };
  let reflect: Json = null;
  try { reflect = JSON.parse(firstLine); } catch { /* bad-verdict below */ }
  if (reflect?.status === 'empty') return { verdict: 'skip' };
  if (reflect?.status === 'run') {
    writeReflectGate(hermitDir, routineId, mark, reflect);
    return { verdict: 'wake', reflect };
  }
  return { verdict: 'error', detail: 'bad-verdict' };
}

// Shared by both new builtins: resolve <pluginRoot>/scripts/<scriptName>, spawn it
// from the project root with the ambient env (plugin code, not third-party), and
// hand back the raw spawnGate result for the caller's own verdict parsing.
function spawnBuiltinScript(hermitDir: string, scriptName: string, args: string[], timeoutMs: number) {
  const pluginRoot = path.resolve(import.meta.dir, '../../..');
  const script = path.join(pluginRoot, 'scripts', scriptName);
  return spawnGate(
    [process.execPath, script, ...args],
    projectRootOf(hermitDir),
    { ...(process.env as Record<string, string>) },
    timeoutMs,
    path.join(hermitDir, 'state'),
  );
}

/** The verdict-only contract shared by the doctor and later builtins and by operator scripts: first line SKIP or WAKE. */
function skipWakeVerdict({ firstLine, ok, detail }: { firstLine: string; ok: boolean; detail?: string }): GateVerdict {
  if (!ok) return { verdict: 'error', detail: detail || 'spawn' };
  if (firstLine === 'SKIP') return { verdict: 'skip' };
  if (firstLine === 'WAKE') return { verdict: 'wake' };
  return { verdict: 'error', detail: 'bad-verdict' };
}

export const HOLD_OTHER = 'other';
/** Longest `hold_notes` entry, shared with validate-config.ts; a longer one is clipped. */
export const HOLD_NOTE_MAX = 300;

/** The routine's `hold_notes` entry for `code`, or null when it declares none. The one test of what counts as declared. */
export function declaredHoldNote(routine: Json, code: string | undefined): string | null {
  const notes = routine?.hold_notes;
  return code && notes && typeof notes === 'object' && Object.hasOwn(notes, code) && typeof notes[code] === 'string'
    ? notes[code] : null;
}

/** An operator script's verdict: SKIP, WAKE, or `HOLD <code>` with the code kept only when the routine declares it. */
function scriptVerdict(routine: Json, run: { firstLine: string; ok: boolean; detail?: string }): GateVerdict {
  const hold = run.ok ? /^HOLD(?:\s+(\S+))?\s*$/.exec(run.firstLine) : null;
  if (!hold) return skipWakeVerdict(run);
  return { verdict: 'hold', code: declaredHoldNote(routine, hold[1]) === null ? HOLD_OTHER : hold[1] };
}

function runLaterGate(hermitDir: string, timeoutMs: number): GateVerdict {
  return skipWakeVerdict(spawnBuiltinScript(hermitDir, 'later.ts', ['due', path.resolve(hermitDir)], timeoutMs));
}

function runDoctorGate(hermitDir: string, timeoutMs: number): GateVerdict {
  return skipWakeVerdict(spawnBuiltinScript(hermitDir, 'doctor-check.ts', [path.resolve(hermitDir), '--gate'], timeoutMs));
}

function runMaintenanceGate(routine: Json, hermitDir: string, timeoutMs: number): GateVerdict {
  // The fallback scheduler can still fire a routine that was just turned off; this gate deletes, so off wins here.
  if (routine.enabled !== true) return { verdict: 'skip' };
  const run = spawnBuiltinScript(hermitDir, 'maintenance.ts', [path.resolve(hermitDir), '--gate'], timeoutMs);
  // A crash or timeout is a failed cleanup too: one notice and a retry, never a wake.
  return run.ok && run.firstLine === 'SKIP' ? { verdict: 'skip' } : { verdict: 'hold', code: MAINTENANCE_FAILED };
}

/**
 * The gate decision for one due routine.
 *
 * `mark` is the cron minute this fire is for (the value `due` is about to write as
 * `last_consumed_mark`), which is what ties a cached reflect verdict to its fire.
 * Callers must only reach here for routines that actually declare `precheck`.
 */
export function runGate(routine: Json, hermitDir: string, mark: string): GateVerdict {
  const projectRoot = projectRootOf(hermitDir);
  const resolved = resolveGate(routine?.precheck, projectRoot);
  if (resolved.kind === 'invalid') return { verdict: 'error', detail: resolved.detail, resolve: true };

  const timeoutMs = gateTimeoutMs(routine);
  if (resolved.kind === 'builtin') {
    if (resolved.name === BUILTIN_REFLECT) return runReflectGate(hermitDir, routine.id, timeoutMs, mark);
    if (resolved.name === BUILTIN_DOCTOR) return runDoctorGate(hermitDir, timeoutMs);
    if (resolved.name === BUILTIN_LATER) return runLaterGate(hermitDir, timeoutMs);
    if (resolved.name === BUILTIN_DREAM) return skipWakeVerdict(spawnBuiltinScript(hermitDir, 'dream.ts', ['gate', path.resolve(hermitDir)], timeoutMs));
    if (resolved.name === BUILTIN_MAINTENANCE) return runMaintenanceGate(routine, hermitDir, timeoutMs);
    return { verdict: 'error', detail: 'unknown-builtin' };
  }

  // Only reviewed text runs: a file changed by any route but `script-save` is reviewed first.
  try { adoptConfiguredScripts(hermitDir, () => readSettledConfig(hermitDir)); } catch { /* the pin check below decides */ }
  const key = pinKey(hermitDir, String(routine.precheck));
  if (!key) return { verdict: 'error', detail: 'outside-project', resolve: true };
  let reviewed: string | undefined;
  // A throw here (pins lock busy, unreadable runtime.json) must not abort the whole poll.
  try {
    const pin = pinState(hermitDir, key);
    if (pin.state === 'blocked') return { verdict: 'hold', code: SCRIPT_BLOCKED };
    if (pin.state !== 'pinned') {
      const review = reviewScript(hermitDir, key, 'gate', { approved: storedText(hermitDir, pin.entry?.hash) });
      if (review.outcome === 'refused') return { verdict: 'hold', code: SCRIPT_BLOCKED };
      if (review.outcome === 'failed') return { verdict: 'hold', code: SCRIPT_UNREVIEWED };
      reviewed = key;
    }
  } catch {
    return { verdict: 'hold', code: SCRIPT_UNREVIEWED };
  }

  const lastFired = (() => {
    try {
      return lastRoutineFire(path.join(hermitDir, 'state', 'routine-metrics.jsonl'), routine.id);
    } catch {
      return null;
    }
  })();

  const verdict = scriptVerdict(routine, spawnGate(
    [resolved.abs],
    projectRoot,
    gateEnv(routine.id, hermitDir, lastFired),
    timeoutMs,
    path.join(hermitDir, 'state'),
  ));
  return reviewed ? { ...verdict, reviewed } : verdict;
}
