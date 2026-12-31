#!/usr/bin/env bun
import { bunProblem } from './lib/host-bun';
import { stampInterrupted } from './lib/routines/unfinished';
import { runningAgents } from './lib/docker-folder';
/**
 * Boot script for hermit autonomous sessions.
 *
 * Reads .hermit/config.json and starts Claude Code
 * in a tmux session with the configured channels and options.
 *
 * Usage:
 *     bun scripts/hermitd-start.ts              # from project root
 *     bun scripts/hermitd-start.ts --no-tmux    # run in current terminal
 */

import { launcherEnv, project, projectDefaults } from './lib/project-env-load';
import fs from 'node:fs';
import { ensureDisplay } from './browser-display';
import { startConnector } from './lib/connector';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import { acquireLock, acquireLockWithWait, releaseLock } from './lib/lockfile';
import { publishesToClaude, readConfigOrNull, readConfigRaw, settleConfig } from './lib/config-read';
import { isHelp, printUsage, readJson } from './lib/cli';
import { auditConfigChange } from './lib/config-audit';
import { writeRuntimeJson, readRuntimeJson, readRuntimeState, refuseProjectionRoot, STATE_DIR, RUNTIME_JSON, RUNTIME_TMP, LIFECYCLE_LOCK, updateRuntimeField } from './lib/runtime';
import { localISOStamp } from './lib/time';
import { tmuxSessionAlive, getSessionName } from './lib/tmux';
import { AuthMode, defaultConfigDir, readTokenValue, resolveAuthMode, TOKEN_ENV_VAR } from './lib/setup-token';
import { markWorkspaceTrusted, updateClaudeState } from './lib/claude-state';
import { residentLiveness, bootOwner, REAL_LIVENESS_DEPS } from './lib/resident-liveness';
import { isContainer, MANAGED_SECURITY_SETTINGS } from './lib/container';
import { acceptBypass, bypassAccepted } from './lib/bypass-acceptance';
import { LOCKED, loadMessages } from './lib/messages';
import { chromeAuthNote } from './lib/credential-probe';
import { pyTruthy, isDict, iterChannelConfigs, getEnabledChannels, channelStateDirKey, SHELL_NAME_RE } from './lib/channel-config';
import { clearLeakedProjectEnv, plainName, projectExports, withoutProjectEnv } from './lib/project-env';
import { cmpSemver } from './lib/semver';
import { outputStyleFor } from './lib/voice';
import { generatedAutoMode, mergeOperatorAutoMode, operatorAutoModeFingerprint } from './lib/settings/operator-auto-mode';
import { overlayHooks } from './lib/settings/overlay-hooks';
import { registerProject } from './lib/host-registry';
import { writeFileAtomic } from './lib/md-write';
import { repoState } from './lib/backup';
import { memoryLocation, memoryNotSaved } from './lib/cc-compat';
import { labSets, serverVariables, unapprovedServers } from './lib/project-servers';
import { renderHelperPrompt, renderReportProtocol, withReportProtocol } from './lib/helper-prompt';
import { buildResidentPrompt, resolveResumeTarget } from './lib/resident-prompt';
export { resolveResumeTarget } from './lib/resident-prompt';

type Json = any;

const CONFIG_PATH = '.hermit/config.json';
const PROFILE_LEVELS: Record<string, number> = { minimal: 0, standard: 1, strict: 2 };

/**
 * Which launch this is. Decided once at `main()` from the tmux flag and tmux's
 * availability, and passed down rather than re-derived — `config.always_on` is
 * not written until much later in the boot, so anything reading that flag to
 * decide launch behavior gets last boot's answer on a first run.
 */
type BootMode = 'interactive' | 'tmux';

/**
 * The hook profile a launch gets when nobody has said otherwise.
 *
 * A managed (tmux) hermit runs unattended, so it defaults to `strict` — the
 * tighter setting for the hooks that read the profile (the dev hermit's
 * git-push-guard). A Docker hermit boots through tmux inside its container, so
 * it gets this default too; compose sets no profile. An interactive launch
 * stays `standard`: the operator is present. The profile no longer gates any
 * permission rule: the config.json / INSTRUCTIONS.md / settings guards are
 * native `permissions.deny` / `permissions.ask` entries seeded once at hatch,
 * and those reach every session regardless of profile.
 */
function defaultProfileFor(bootMode: BootMode): string {
  return bootMode === 'tmux' ? 'strict' : 'standard';
}

/**
 * Resolve the hook profile for this launch, and say where it came from.
 *
 * Precedence is ambient > config > mode default. Ambient wins because it is the
 * deployment speaking (an operator's one-off `AGENT_HOOK_PROFILE=… hermitd-start`,
 * or a hand-added compose line), which is more specific than a value committed
 * to config.json.
 *
 * Every source is validated and floored the same way. That is a change: the old
 * code computed a profile, then only wrote it to `process.env` when nothing was
 * already there — so an ambient `minimal`, or an ambient typo, bypassed both the
 * validation and the "non-negotiable" always-on floor entirely and became what
 * the session actually ran at. An invalid value falls back to the mode default
 * rather than the global one, so a garbled managed launch fails safe (strict)
 * instead of quietly weakening itself.
 */
function resolveHookProfile(
  config: Json,
  bootMode: BootMode,
): { profile: string; source: 'ambient' | 'config' | 'default'; warning: string | null } {
  const fallback = defaultProfileFor(bootMode);
  const ambient = process.env.AGENT_HOOK_PROFILE;
  const configured = (config?.env ?? {}).AGENT_HOOK_PROFILE;

  let source: 'ambient' | 'config' | 'default' = 'default';
  let raw: unknown = undefined;
  if (ambient !== undefined && ambient !== '') {
    source = 'ambient';
    raw = ambient;
  } else if (configured !== undefined && configured !== null && configured !== '') {
    source = 'config';
    raw = configured;
  }

  let warning: string | null = null;
  let profile = fallback;
  if (source !== 'default') {
    // Normalized the way the hooks themselves read it (hook-input.ts
    // hookProfile()), so an ambient `Strict` resolves to strict rather than
    // being rejected as invalid and silently demoted to the mode default. A
    // non-string config value has no normalized form and so falls through to
    // the warning, rather than being mislabelled as the mode default.
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (normalized in PROFILE_LEVELS) {
      profile = normalized;
    } else {
      warning = `[hermit] Warning: invalid AGENT_HOOK_PROFILE=${String(raw)} from ${source}, using ${fallback}`;
      source = 'default';
    }
  }

  // The always-on floor, applied to every source rather than only to config.
  if (bootMode === 'tmux') {
    const floor = 'standard'; // non-negotiable minimum for a managed session
    if (PROFILE_LEVELS[profile] < PROFILE_LEVELS[floor]) {
      warning = `[hermit] Warning: AGENT_HOOK_PROFILE=${profile} below always-on floor, forcing to ${floor}`;
      profile = floor;
    }
  }

  return { profile, source, warning };
}

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));

/** Python shlex.quote: safe chars pass through, everything else single-quoted. */
function shlexQuote(s: string): string {
  if (s === '') return "''";
  if (!/[^A-Za-z0-9_@%+=:,./-]/.test(s)) return s;
  return "'" + s.replaceAll("'", "'\"'\"'") + "'";
}

/** Join args into a shell-safe string using shlexQuote. */
function shlexJoin(args: string[]): string {
  return args.map(shlexQuote).join(' ');
}

/** True when config.json exists but did not parse as an object: its settled
 *  `channels` is empty, so the boot settings sweep must not act on it. */
let configReadFailed = false;

/** Load config.json through the settled read path every other script uses. */
function loadConfig(): Json {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.log(`[hermit] No config found at ${CONFIG_PATH}`);
    console.log('[hermit] Run /hermitd:hatch inside Claude Code first.');
    process.exit(1);
  }

  // Malformed JSON does not abort the boot: it settles to defaults (validate-config
  // and doctor surface the corruption). Settling never seeds operator-owned
  // containers, so a missing or broken `routines` or `env` boots empty rather
  // than resurrecting entries the operator removed.
  const raw = readConfigRaw(path.dirname(CONFIG_PATH));
  configReadFailed = !isDict(raw);
  return settleConfig(raw ?? undefined);
}

// One-way ratchet: an always-on boot moves the doctor schedule to daily.
// Only exact known defaults move forward; operator-customized schedules are
// left alone. Does not downgrade the schedule on stop; a box that reverts to
// interactive keeps daily doctor, which is harmless.
//
// The set has three entries, not one, because it must recognize schedules from
// every prior template generation: '0 10 * * 1' is the pre-clustering weekly
// default, '10 9 * * 1' is the current (clustered) weekly default, and
// '0 10 * * *' is what THIS ratchet itself already wrote for any hermit that
// went always-on before clustering shipped — those live fleet hermits are the
// primary reason for the entry, since without it they'd read as "custom" and
// never pick up the clustered daily schedule (the CHANGELOG's evolve-time
// migration is the primary path for already-installed hermits; this ratchet is
// the deterministic backstop for installs that skip that step, or that switch
// from interactive to always-on later).
const KNOWN_DEFAULT_SCHEDULES = ['0 10 * * 1', '10 9 * * 1', '0 10 * * *'];
const DOCTOR_DAILY_SCHEDULE = '10 9 * * *';

function applyAlwaysOnDoctorSchedule(config: Json): void {
  const routine = Array.isArray(config.routines)
    ? config.routines.find((r: Json) => r?.id === 'hermitd:doctor')
    : null;
  if (routine && KNOWN_DEFAULT_SCHEDULES.includes(routine.schedule)) {
    routine.schedule = DOCTOR_DAILY_SCHEDULE;
  }
}

// `always_on` and the doctor ratchet are the only fields boot owns, so they are
// patched onto the RAW object and that is what gets written, like hermitd-stop.
// Writing the settled view would stamp every default as an operator-set value and
// bake read-path normalization into the file. The file is re-read here rather than
// reusing the boot-time read: the session is already running by now, and a write
// it made in between must survive. A config that does not parse as an object is
// left untouched.
function markAlwaysOn(): void {
  const raw = readConfigRaw(path.dirname(CONFIG_PATH));
  if (!isDict(raw)) return;
  const before = structuredClone(raw);
  raw.always_on = true;
  applyAlwaysOnDoctorSchedule(raw);
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(raw, null, 2) + '\n');
    auditConfigChange(path.dirname(CONFIG_PATH), before, raw, 'hermitd-start');
  } catch {}
}

/** Print a notice when the loaded plugin and the applied config stamp disagree.
 *  Which way they disagree decides the remedy, so the direction is compared, never
 *  just equality: plugin newer means an upgrade is pending, plugin OLDER means this
 *  boot resolved a stale copy and evolve is the wrong tool (it would no-op, or
 *  downgrade the applied stamp). Unparseable either side stays silent.
 *
 *  The remedy differs from check-upgrade.sh's on purpose: that one runs from the
 *  SessionStart hook against the installed plugin (a `claude plugin list` entry), while
 *  bin/hermitd-run resolves PLUGIN_ROOT by scanning the marketplace clone, which never
 *  appears in that listing — so this surface points at the marketplace refresh. */
function checkForUpgrade(config: Json): void {
  const pluginJson = path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json');
  try {
    const pluginVer = JSON.parse(fs.readFileSync(pluginJson, 'utf-8')).version ?? '0.0.0';
    const configVer = (config._hermit_versions ?? {})['hermitd'] ?? '0.0.0';
    const rel = cmpSemver(pluginVer, configVer);
    if (rel > 0) {
      console.log(`[hermit] Upgrade available: v${configVer} -> v${pluginVer}`);
      console.log(config.always_on === true
        ? '[hermit] The agent applies it after this start, then restarts once when quiet.'
        : '[hermit] Type /hermitd:hermit-evolve in the agent session, from a terminal or the Claude app');
    } else if (rel < 0) {
      console.log(`[hermit] Stale plugin runtime: boot scripts loaded v${pluginVer} from ${PLUGIN_ROOT},`);
      console.log(`[hermit] older than this hermit's applied state v${configVer}. hermit-evolve cannot fix this.`);
      console.log('[hermit] Run: claude plugin marketplace update hermitd');
    }
  } catch {}
}

/** Check that required tools are available. */
function checkPrerequisites(): Json {
  const errors: string[] = [];

  // PATH, not a missing install, is the usual culprit here: a watchdog systemd
  // unit baked before the Environment=PATH fix starts us with a near-empty PATH,
  // so both probes below miss tools that are demonstrably present.

  // Claude Code
  if (!Bun.which('claude')) {
    errors.push(
      'claude: Claude Code CLI not on PATH. Install from https://claude.ai/download, ' +
        'or re-run `hermitd watchdog install` if this started from a systemd unit.',
    );
  }

  // tmux (optional but recommended)
  const hasTmux = Bun.which('tmux') !== null;

  // bun (required runtime for hooks/scripts since the bun migration)
  const hasBun = Bun.which('bun') !== null;
  if (!hasBun) {
    errors.push(
      'bun: required runtime not on PATH. Install with `curl -fsSL https://bun.sh/install | bash`, ' +
        'or re-run `hermitd watchdog install` if this started from a systemd unit.',
    );
  } else {
    // Already running under bun, so Bun.version is a free in-process probe.
    const bunVersion = Bun.version.trim();
    let required = '1.5.0';
    try {
      const metaPath = path.join(PLUGIN_ROOT, '.claude-plugin', 'hermit-meta.json');
      const declared = JSON.parse(fs.readFileSync(metaPath, 'utf-8')).required_bun_version;
      if (pyTruthy(declared)) required = String(declared);
    } catch {} // unreadable meta — fall back to the baseline floor
    const problem = bunProblem(required, bunVersion, process.execPath);
    if (problem) errors.push(problem.text);
  }

  if (errors.length) {
    for (const err of errors) console.log(`[hermit] ERROR: ${err}`);
    process.exit(1);
  }

  return { tmux: hasTmux, bun: hasBun };
}

/** Check for stale runtime state from a previous run and warn. */
function checkStaleRuntime(config: Json, sessionName: string): 'unclean' | 'planned' {
  const runtime = readRuntimeJson();
  if (runtime === null) return 'planned';
  let cause: 'unclean' | 'planned' = 'planned';

  const mode = runtime.runtime_mode;
  const shutdownCompleted = runtime.shutdown_completed_at;

  if (!shutdownCompleted) {
    if (mode === 'tmux' || mode === 'docker') {
      // Check if the tmux session from the previous run still exists
      const prevTmux = 'tmux_session' in runtime ? runtime.tmux_session : '';
      const verdict = residentLiveness(runtime, prevTmux, REAL_LIVENESS_DEPS());
      if (verdict.state === 'dead' || verdict.state === 'orphan') {
        const plannedAge = Date.now() - Date.parse(runtime.planned_restart_at);
        if (plannedAge >= 0 && plannedAge < 5 * 60 * 1000) {
          console.log(`[hermit] Restarted by the watchdog: ${runtime.watchdog_restart_reason}`);
          delete runtime.watchdog_restart_reason;
        } else {
          console.log(
            `[hermit] Warning: Previous session crashed (tmux session "${prevTmux}" is gone).`,
          );
          console.log('[hermit] /resident-start will offer recovery.');
          runtime.last_error = 'unclean_shutdown';
          cause = 'unclean';
        }
        delete runtime.planned_restart_at;
        writeRuntimeJson(runtime);
      }
    } else if (mode === 'interactive' && readJson(path.join(STATE_DIR, 'execution.json'))?.state === 'in_flight') {
      // Interactive exits never stamp shutdown_completed_at; only a turn left running is unclean.
      console.log('[hermit] Warning: Previous interactive session ended during a turn.');
      console.log('[hermit] /resident-start will offer recovery.');
      runtime.last_error = 'unclean_shutdown';
      cause = 'unclean';
      writeRuntimeJson(runtime);
    }
  }

  if (runtime.last_error === 'session_died_on_boot') {
    console.log('[hermit] Note: previous start failed (tmux session died on boot).');
  }

  // Check for interrupted transitions
  const transition = runtime.transition;
  if (pyTruthy(transition)) {
    const target = 'transition_target' in runtime ? runtime.transition_target : 'unknown';
    console.log(`[hermit] Warning: Interrupted transition detected: ${transition} (target: ${target})`);
    console.log('[hermit] /resident-start will resume or clean up.');
  }
  return cause;
}

/**
 * Clears shutdown_requested_at/shutdown_completed_at on an existing runtime.json
 * before a fresh hermitd-start boot. A deliberate start supersedes any prior
 * shutdown intent. Mutates `existing` in place.
 */
function clearShutdownStampsOnBoot(existing: Json): void {
  existing.shutdown_requested_at = null;
  existing.shutdown_completed_at = null;
}

/**
 * Records a boot without a resume id as a context reset, so chat carry-over
 * replays recent messages to the new session and the watchdog stops counting
 * cost rows from the previous one. A resumed session keeps its context and its
 * stamp. Mutates `existing` in place.
 */
function stampFreshSessionOnBoot(existing: Json, resume: string | undefined): void {
  if (!resume) existing.last_context_reset_at = new Date().toISOString();
}

/**
 * Stamps a fresh per-process nonce at state/.boot-id on every boot.
 * `routines.ts arm` (the hermit-routines diff planner) compares this against the
 * boot_id stored in its state/cron-registry.json mirror: a mismatch means the
 * mirror describes a prior process's CronCreates, which durable:false already
 * killed on exit, so the planner treats every enabled routine as CREATE with no
 * matching DELETE (nothing live to tear down). Written unconditionally, before
 * hermit-routines load's first run, so the very first load after boot always
 * sees a mismatch and does a full (and correct) re-registration.
 */
function writeBootId(): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    let previous: string;
    try { previous = fs.statSync(path.join(STATE_DIR, '.boot-id')).mtime.toISOString(); }
    catch { previous = new Date().toISOString(); }
    fs.writeFileSync(path.join(STATE_DIR, 'routine-recovery-since'), previous + '\n');
    fs.writeFileSync(path.join(STATE_DIR, '.boot-id'), randomUUID() + '\n');
  } catch {}
}

/**
 * Empties the watch registry (state/monitors.runtime.json) at each launch. Called
 * beside writeBootId, after the duplicate-session exit, so an "already running" start
 * leaves the live session's registry alone. Every entry names an ad-hoc Monitor task
 * or idle subscription of the previous process, which died with it, so a leftover
 * entry is stale. A `/clear` never runs hermitd-start, so its surviving
 * monitors keep their entries. Config-watch duties and the watch poller's process
 * list are reset for the new session as well; the poller's record of each watch's chat
 * stays, because it decides whether saved event files are kept. Missing files stay missing.
 * Ad-hoc and removed config watch-poll state files are deleted at launch.
 */
function clearWatchRegistry(): void {
  let chats: Json;
  try { chats = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'watch-monitor.runtime.json'), 'utf-8')).chats; } catch {}
  for (const [name, empty] of [
    ['monitors.runtime.json', { monitors: [], last_cleared: new Date().toISOString() }],
    ['watch-duties.json', { watches: {} }],
    ['watch-monitor.runtime.json', { watches: [], chats, updated_at: new Date().toISOString() }],
  ] as const) {
    const file = path.join(STATE_DIR, name);
    if (!fs.existsSync(file)) continue;
    try {
      writeFileAtomic(file, JSON.stringify(empty) + '\n');
    } catch (error: any) {
      console.log(`[hermit] WARNING: ${name} not cleared (${error?.message ?? error}).`);
    }
  }
  const pollDir = path.join(STATE_DIR, 'watch-poll');
  let names: string[] = [];
  try {
    names = fs.readdirSync(pollDir);
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      console.log(`[hermit] WARNING: watch-poll not cleared (${error?.message ?? error}).`);
    }
  }
  if (names.length === 0) return;
  const config = readConfigOrNull(path.dirname(CONFIG_PATH));
  const savedIds = config === null ? null : new Set((Array.isArray(config.monitors) ? config.monitors : []).map((watch: Json) => watch?.id));
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    if (!name.startsWith('adhoc-') && (savedIds === null || savedIds.has(name.slice(0, -5)))) continue;
    try {
      fs.unlinkSync(path.join(pollDir, name));
    } catch (error: any) {
      console.log(`[hermit] WARNING: watch-poll/${name} not cleared (${error?.message ?? error}).`);
    }
  }
}

/**
 * A chat !effort is a per-request override the core mod keeps in state; a configured
 * effort is re-asserted at boot, so it drops the override too.
 */
function clearEffortOverrideOnBoot(config: Json): void {
  if (pyTruthy(config.effort)) fs.rmSync(path.join(STATE_DIR, 'effort-override.json'), { force: true });
}

/** Acquire exclusive lifecycle lock. Exits on contention. */
function acquireLifecycleLock(): void {
  if (process.platform === 'win32') {
    console.log('[hermit] Always-on mode requires Linux, macOS, or WSL2. See https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/faq.md.');
    process.exit(1);
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (!acquireLock(LIFECYCLE_LOCK)) {
    console.log('[hermit] Another lifecycle operation in progress. Aborting.');
    process.exit(1);
  }
  // The Python flock released automatically on process death (and on exec,
  // via O_CLOEXEC). The link-based lock needs an explicit unlink — release
  // it on every exit path, including the process.exit() calls sprinkled
  // through boot.
  process.on('exit', () => releaseLock(LIFECYCLE_LOCK));
}

const CHANNEL_PLUGINS: Record<string, string> = {
  discord: 'discord@claude-plugins-official',
  telegram: 'telegram@claude-plugins-official',
  imessage: 'imessage@claude-plugins-official',
};

/**
 * Return registered marketplaces as [{name: string, repo: string|null}, ...].
 *
 * Returns null when the call fails or the output is unrecognized — caller
 * must treat null as "skip pre-flight" (fail-soft). A returned list (even
 * empty) means the check ran and is authoritative.
 */
function fetchRegisteredMarketplaces(): Json[] | null {
  try {
    const result = spawnSync('claude', ['plugin', 'marketplace', 'list', '--json'], {
      timeout: 10_000,
      encoding: 'utf-8',
    });
    if (result.status !== 0) return null;
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data)) return null;
    const entries: Json[] = [];
    for (const item of data) {
      if (isDict(item) && typeof item.name === 'string') {
        entries.push({
          name: item.name,
          repo: typeof item.repo === 'string' ? item.repo : null,
        });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

/** Resolve a state_dir path (absolute pass-through, relative against cwd). */
function resolveStateDir(stateDir: string): string {
  return path.isAbsolute(stateDir) ? stateDir : path.join(process.cwd(), stateDir);
}

/** A channel's configured state_dir, or the conventional default. */
function channelStateDir(name: string, cfg: Json): string {
  return pyTruthy(cfg.state_dir) ? cfg.state_dir : path.join('.claude.local', 'channels', name);
}

/** Read one line from stdin (Python input(): prompt to stdout, EOF → ''). */
function inputLine(promptText: string): string {
  process.stdout.write(promptText);
  const buf = Buffer.alloc(1);
  let line = '';
  try {
    while (true) {
      const n = fs.readSync(0, buf, 0, 1, null);
      if (n === 0) break; // EOF
      const ch = buf.toString('utf-8', 0, n);
      if (ch === '\n') break;
      line += ch;
    }
  } catch {
    return ''; // unreadable stdin — Python raises EOFError, caller used ''
  }
  return line;
}

/**
 * The peer name requested via --name: safe for an `@` mention, no quoting
 * needed. This is what we ASK Claude Code to register, computed before the
 * session exists — a collision with a live session of the same name gets
 * silently renamed by Claude Code, which this can't observe or correct.
 *
 * Letters, marks and digits of any script are kept, so "Inês" stays "Inês".
 * NFC keeps a decomposed name equal to the composed one a peer types, and a
 * mark following a dropped character goes with it, so the invisible emoji
 * variation selector in "❤️" does not survive as a name on its own.
 * An `agent_name` with no letters or digits at all ("🤖", "❤️") sanitizes to
 * the empty string, so the tmux-session fallback is keyed on the sanitized
 * result, not on `agent_name` being unset — otherwise `--remote-control` would
 * be launched with an empty name. `hermit` is the last resort for the same
 * reason, since `tmux_session_name` is operator-editable and can sanitize away too.
 */
function sanitizePeerName(raw: string): string {
  return raw.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_-]+\p{M}*/gu, '-').replace(/^-+|-+$/g, '');
}

function peerName(config: Json): string {
  return sanitizePeerName(String(config.agent_name ?? ''))
    || sanitizePeerName(getSessionName(config))
    || 'hermit';
}

/** Absolute path to a file in the hermit dir. Resolved per call, not at import:
 *  STATE_DIR is cwd-relative and the boot's cwd is the project root. */
function hermitFile(name: string): string {
  return path.resolve(path.dirname(STATE_DIR), name);
}

function readShippedPrompt(name: string): string {
  try {
    return fs.readFileSync(path.join(PLUGIN_ROOT, 'prompts', name), 'utf8');
  } catch {
    console.log(`[hermit] Shipped prompt prompts/${name} not found or unreadable; refusing to launch. Reinstall the hermitd plugin.`);
    process.exit(1);
  }
}

/** An operator-owned `.hermit/<name>` prompt, or null when absent or blank. */
function readPromptOverride(name: string): string | null {
  try {
    const text = fs.readFileSync(hermitFile(name), 'utf8');
    return text.trim() ? text : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.log(`[hermit] WARNING: .hermit/${name} is unreadable; using the shipped prompt.`);
    }
    return null;
  }
}

function writeSystemPrompts(residentName: string): void {
  // Read every source before writing either generated prompt.
  const rules = readShippedPrompt('rules.md');
  // Warn on an unreadable override, and refuse cleanly when the shipped prompt it would fall back to is missing.
  if (readPromptOverride('resident-prompt.md') === null) readShippedPrompt('resident.md');
  const resident = buildResidentPrompt(hermitFile('..'));
  const vars = { PROJECT_ROOT: hermitFile('..'), RESIDENT_NAME: residentName };
  const helperOverride = readPromptOverride('helper-prompt.md');
  const reportTemplate = readShippedPrompt('helper-report.md');
  // The operator's file gets the known values without renderTemplate's
  // leftover check: a stray `{{...}}` there must not stop boot. The report
  // protocol is the plugin's either way, in the file's slot or appended.
  const helper = helperOverride !== null
    ? withReportProtocol(
      Object.entries(vars).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, value), helperOverride),
      renderReportProtocol(reportTemplate, 'local', vars))
    : `${renderHelperPrompt(readShippedPrompt('helper.md'), 'local', vars, reportTemplate)}\n${rules}`;
  writeFileAtomic(path.resolve(STATE_DIR, 'helper-system-prompt.md'), helper);
  writeFileAtomic(path.resolve(STATE_DIR, 'resident-system-prompt.md'), resident);
}

/** `<name>@<marketplace>` for a channel, or undefined when config names none. */
function channelPluginId(channel: string, chCfg: Json): string | undefined {
  if (CHANNEL_PLUGINS[channel]) return CHANNEL_PLUGINS[channel];
  // Third-party channel plugins (custom marketplaces, forks, operator-built channels).
  const marketplace = chCfg?.marketplace;
  return pyTruthy(marketplace) ? `${chCfg?.plugin ?? channel}@${marketplace}` : undefined;
}

// Independent sessions, including spawn-session helpers, use this file as
// --settings. A channel plugin's MCP server starts wherever the plugin is
// enabled, --channels or not, and a second connection can take the resident's inbound
// messages (Slack Socket Mode hands each event to one connection), so those sessions
// get every enabled channel's plugin off.
// Nobody watches a helper, so its permission prompts are refused instead of holding it, unless
// the lab's own settings file says it waits. Sessions opened from the Claude app get their own
// file without that: the person who opened one is there to answer.
// Limits the lab saved for the agent hold in helpers too. `allow` and `environment` stay out: they
// would let a helper do more. Each list keeps "$defaults", or it would replace Claude Code's own rules.
// A helper starts under Claude Code's background process, which can be older than a key, and then its MCP servers
// get the variable's name instead of the value. So the file carries the values that the agent's own `.mcp.json` names.
// `remote` off holds in helpers too. The gate's file stays without it: a person opens the gate, whatever `remote` says.
function writeHelperSettings(config: Json): void {
  const enabledPlugins: Record<string, false> = {};
  const enabled = getEnabledChannels(config);
  for (const [channel, chCfg] of iterChannelConfigs(config)) {
    const id = enabled.includes(channel) ? channelPluginId(channel, chCfg) : undefined;
    if (id) enabledPlugins[id] = false;
  }
  const own = readJson(hermitFile('claude-settings.json'));
  const waits = own?.permissions?.denyInsteadOfPrompting === false;
  const autoMode: Record<string, string[]> = {};
  for (const list of ['soft_deny', 'hard_deny']) {
    const saved = own?.autoMode?.[list];
    if (Array.isArray(saved) && saved.every(item => typeof item === 'string')) {
      autoMode[list] = ['$defaults', ...saved.filter(item => item !== '$defaults')];
    }
  }
  const root = hermitFile('..');
  const ownFolder = config.backup?.folder === 'agent' && repoState(root, 'agent') !== 'inside_project';
  const env = Object.fromEntries((ownFolder ? serverVariables(root, defaultConfigDir()) : [])
    .filter(name => plainName(name) && process.env[name]).map(name => [name, process.env[name]]));
  const helper = {
    enabledPlugins,
    // As in the launch overlay: hermitd's own checks stay on.
    disableAllHooks: false,
    ...(Object.keys(env).length ? { env } : {}),
    ...(waits ? {} : { permissions: { denyInsteadOfPrompting: true } }),
    ...(Object.keys(autoMode).length ? { autoMode } : {}),
    ...(remoteOff(config) ? { disableRemoteControl: true } : {}),
  };
  writeFileAtomic(path.resolve(STATE_DIR, 'helper-settings.json'), `${JSON.stringify(helper, null, 2)}\n`, 0o600, { enforceMode: true });
  writeFileAtomic(path.resolve(STATE_DIR, 'remote-control-settings.json'), `${JSON.stringify({ enabledPlugins }, null, 2)}\n`);
}

function remoteOff(config: Json): boolean {
  return !pyTruthy('remote' in config ? config.remote : true);
}

function bypassUnaccepted(config: Json): boolean {
  return config.permission_mode === 'bypassPermissions' && !isContainer() && !bypassAccepted(path.dirname(CONFIG_PATH));
}

/** Whether a person runs this start at a terminal. The agent's own shells carry HERMIT_RESIDENT,
 *  and a container's terminal has nobody at it. */
function atTerminal(): boolean {
  return process.stdin.isTTY && process.stdout.isTTY && !launcherEnv.HERMIT_RESIDENT && !isContainer();
}

/** Ask for bypass mode once, only when a person is at the terminal. */
function askBypassOnce(config: Json): void {
  if (!bypassUnaccepted(config) || !atTerminal()) return;
  console.log('[hermit] WARNING: in bypass mode the agent runs commands on this machine without asking first.');
  console.log('[hermit] It is intended for containers and VMs only, and you accept responsibility for what the agent does.');
  console.log("[hermit] Your answer is saved for this agent and also covers Claude Code's own bypass mode warning.");
  if (inputLine('[hermit] Accept bypass mode for this agent? [y/N] ').trim().toLowerCase() !== 'y') {
    console.log('[hermit] Aborted. Change permission_mode in config.json or use a container.');
    process.exit(1);
  }
  if (!acceptBypass(path.dirname(CONFIG_PATH))) {
    console.log('[hermit] Aborted: .hermit/claude-settings.json is not a valid JSON object. Fix or delete it, then start again.');
    process.exit(1);
  }
}

/** Tell the operator once that the agent runs in auto mode because bypass mode was never accepted.
 *  The marker is written only after a send that worked, and goes away once the reason does. */
function notifyBypassUnaccepted(config: Json): void {
  const marker = path.join(STATE_DIR, 'bypass-unaccepted-notified');
  if (!bypassUnaccepted(config)) return fs.rmSync(marker, { force: true });
  if (fs.existsSync(marker)) return;
  const hermitDir = path.resolve(path.dirname(CONFIG_PATH));
  const text = loadMessages(hermitDir, config.language).t('start_bypass_unaccepted', { command: LOCKED.host_restart });
  const sent = spawnSync(process.execPath, ['--config=/dev/null', '--no-env-file', path.join(import.meta.dir, 'channel-send.ts'), hermitDir, '--tier', 'maintainer', '-'], {
    input: text, timeout: 12_000, stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (sent.status === 0) fs.writeFileSync(marker, '');
}

/** Build the claude launch command from config. */
function buildClaudeCommand(config: Json, tools: Json, opts?: { resume?: string; managedSettingsPath?: string; unattended?: boolean }): string[] {
  // Claude Code watches new skills live only when this directory exists at launch.
  fs.mkdirSync(path.join(process.cwd(), '.claude', 'skills'), { recursive: true });
  const cmd = ['claude'];

  let enabledChannels = getEnabledChannels(config);
  if (enabledChannels.length) {
    // Bun is required for all channel plugins.
    if (!pyTruthy(tools.bun)) {
      const names = enabledChannels.join(', ');
      console.log(`[hermit] WARNING: channels skipped (${names}) — bun is not installed.`);
      console.log('[hermit]   Install bun: https://bun.sh');
      console.log('[hermit]   Then run /hermitd:channel-setup to activate.');
      enabledChannels = [];
    }

    const activeChannels: string[] = [];
    for (const [channel, chCfg] of iterChannelConfigs(config)) {
      if (!enabledChannels.includes(channel)) continue;

      // Warn if the token file is missing — still add the channel so the
      // plugin can surface its own auth error.
      const stateDir = channelStateDir(channel, chCfg);
      if (!fs.existsSync(path.join(resolveStateDir(stateDir), '.env'))) {
        console.log(`[hermit] WARNING: channel "${channel}" has no token configured.`);
        console.log('[hermit]   Run /hermitd:channel-setup to add it.');
      }

      activeChannels.push(channel);
    }

    if (activeChannels.length) {
      const channelCfgs: Json = Object.fromEntries(iterChannelConfigs(config));
      const registered = fetchRegisteredMarketplaces(); // null = skip pre-flight
      const registeredNames = new Set((registered ?? []).map((e: Json) => e.name));

      const channelArgs: string[] = [];
      for (const channel of activeChannels) {
        const id = channelPluginId(channel, channelCfgs[channel]);
        if (id) {
          const pluginId = `plugin:${id}`;
          if (registered !== null) {
            const at = pluginId.indexOf('@');
            const marketplaceName = at !== -1 ? pluginId.slice(at + 1) : '';
            if (at !== -1 && marketplaceName) {
              if (!registeredNames.has(marketplaceName)) {
                const repoMatch = registered.find((e: Json) => e.repo === marketplaceName) ?? null;
                if (repoMatch) {
                  console.log(
                    `[hermit] WARNING: channel "${channel}" — "${marketplaceName}" is a repo path, not a marketplace name.`,
                  );
                  console.log(`[hermit]   That repo IS registered as "${repoMatch.name}".`);
                  console.log(
                    `[hermit]   Fix: set channels.${channel}.marketplace = "${repoMatch.name}" in config.json`,
                  );
                } else {
                  console.log(
                    `[hermit] WARNING: channel "${channel}" — marketplace "${marketplaceName}" is not registered with claude.`,
                  );
                  console.log('[hermit]   Fix: claude plugin install <plugin> --marketplace <repo> --scope local');
                }
                console.log(
                  `[hermit]   Dropping "${channel}" from --channels to avoid silent boot with no channels active.`,
                );
                continue;
              }
            }
          }
          channelArgs.push(pluginId);
        } else {
          if (channel.startsWith('-')) {
            console.log(
              `[hermit] WARNING: channel "${channel}" starts with "-" — refusing to pass as a bare arg (looks like a CLI flag).`,
            );
            continue;
          }
          console.log(
            `[hermit] WARNING: unrecognized channel "${channel}" — expected discord, telegram, or imessage (or set channels.${channel}.marketplace in config.json)`,
          );
          channelArgs.push(channel);
        }
      }

      if (channelArgs.length) {
        cmd.push('--channels', ...channelArgs);
      }
    }
  }

  const name = peerName(config);

  // Add remote control for web/mobile access (with session name)
  if (pyTruthy('remote' in config ? config.remote : false)) {
    cmd.push('--remote-control', name);
  }

  if (name) {
    cmd.push('--name', name);
  }

  if (pyTruthy(config.chrome)) {
    const note = chromeAuthNote(config);
    if (note) {
      console.log(`[hermit] WARNING: ${note}`);
      cmd.push('--no-chrome');
    } else {
      cmd.push('--chrome');
    }
  } else {
    cmd.push('--no-chrome');
  }

  let mode = 'permission_mode' in config ? config.permission_mode : 'auto';
  // Exiting here would crash-loop the container under its restart policy, so a
  // locked image starts in auto mode and says how to apply the config change.
  if (mode === 'bypassPermissions' && isContainer()
    && readJson(opts?.managedSettingsPath ?? MANAGED_SECURITY_SETTINGS)?.permissions?.disableBypassPermissionsMode === 'disable') {
    console.log('[hermit] WARNING: the image locks bypass mode; starting in auto mode. hermitd restart --build applies the config change.');
    mode = 'auto';
  }
  if (bypassUnaccepted(config)) {
    console.log('[hermit] WARNING: nobody has accepted bypass mode for this agent on this machine; starting in auto mode. Run `hermitd restart` in a terminal to accept it.');
    mode = 'auto';
  }

  // The launch overlay carries resident safety gates as well as classifier policy.
  // A resident without its pause gate must not boot.
  const overlay = renderLaunchOverlay(config, opts?.unattended ? { bypass: mode === 'bypassPermissions' } : undefined);
  if (!overlay) process.exit(1);
  writeSystemPrompts(name);
  writeHelperSettings(config);
  cmd.push('--settings', overlay);
  cmd.push('--append-system-prompt-file', path.resolve(STATE_DIR, 'resident-system-prompt.md'));

  if (pyTruthy(config.model)) {
    cmd.push('--model', config.model);
  }

  // Re-asserted on every boot, with clearEffortOverrideOnBoot, so a chat !effort change
  // reverts on restart instead of silently becoming permanent. NOT the same lever as
  // config.env.CLAUDE_CODE_EFFORT_LEVEL, which pins the session (see the how-to-use guide).
  if (pyTruthy(config.effort)) {
    cmd.push('--effort', config.effort);
  }

  if (mode === 'bypassPermissions') {
    cmd.push('--dangerously-skip-permissions');
  } else if (['acceptEdits', 'plan', 'dontAsk', 'auto'].includes(mode)) {
    cmd.push('--permission-mode', mode);
  } else if (mode !== 'default' && mode !== null) {
    console.log(`[hermit] WARNING: unknown permission_mode "${mode}" — skipping (using default)`);
  }

  // Same session id, not --fork-session: Claude Code re-follows a remote MCP task only
  // in the session that started it, so a fork would drop it on every watchdog restart.
  if (opts?.resume) cmd.push('--resume', opts.resume);
  return cmd;
}

/**
 * Write config env vars to .claude/settings.local.json.
 *
 * Claude Code reads the `env` key from settings.json and exports those
 * values to hooks and Bash tool calls. It does NOT reach plugin MCP servers
 * (anthropics/claude-code#11927, open), so anything a channel plugin needs is
 * also hydrated into process.env here — see the channel loop below.
 *
 * Auth vars (ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR) are NOT written here —
 * they must be in the shell env before claude launches. OAuth credentials
 * live in .credentials.json (written by `claude /login`).
 */
/**
 * Returns the resolved hook profile so the caller can report it. Returned rather
 * than stashed in a module variable: the launch banner is printed before this
 * runs, so a side-channel global is read while still unset and the line never
 * appears.
 */
function resolveHermitEnv(config: Json): Record<string, string> {
  const env = { ...(config.env ?? {}) };
  delete env.AGENT_HOOK_PROFILE;
  // main() names the skipped keys; validate-config refuses them on write.
  for (const key of Object.keys(env)) if (!SHELL_NAME_RE.test(key)) delete env[key];
  for (const [chName, chCfg] of iterChannelConfigs(config)) {
    const key = channelStateDirKey(chName);
    if (!key) continue;
    env[key] = resolveStateDir(channelStateDir(chName, chCfg));
  }
  for (const key of Object.keys(env)) {
    env[key] = process.env[key] || env[key];
  }
  return env;
}

/**
 * Config-derived keys an earlier start exported that the launcher no longer provides.
 * A tmux server keeps the environment of whoever started it, so a removed key survives
 * a restart unless the env file unsets it. `seen` is cumulative because a diff against
 * the previous start alone would let the server's copy back in on the second restart.
 * A key the launcher's own environment provides (`ambient`) is left alone, so a value
 * moved to a shell, `.env` or compose file keeps winning over config.
 */
export function reconcileEnvKeys(seen: unknown, current: string[], forwarded: string[], ambient: string[] = []): { stale: string[]; seen: string[] } {
  const stored = Array.isArray(seen) ? seen.filter((k): k is string => typeof k === 'string') : [];
  const stale = stored.filter(k => !forwarded.includes(k) && !ambient.includes(k));
  return { stale, seen: [...new Set([...stored, ...current])] };
}

/**
 * Claude Code opens its own /login menu when a claude.ai login has expired, and asks before it
 * continues a conversation that started on another account. Messages from chat then queue behind
 * either one unread, the `reauth` reply and the code included, so the agent's session starts with
 * both off. `config.env` can set each to "0".
 */
const DIALOG_OFF_ENV_VARS = ['DISABLE_LOGIN_COMMAND', 'CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG'];

const UPGRADE_ENV_VARS = ['HERMIT_UPGRADE_ATTEMPT', 'HERMIT_UPGRADE_ACTOR'];

/**
 * The environment handed to the tmux client, taken before this script adds anything.
 * A tmux server keeps the environment of whoever started it and gives it to every later
 * session, another agent's included, so the config keys, setup token, hook profile and
 * connector socket travel only in the agent's own launch file. A sign-in agent also
 * drops an inherited setup token, which would outrank its sign-in. Started from inside
 * the agent (a restart it asked for, its own shell), this environment is that launch
 * file's, so what it exported (`configKeys` included) is dropped too. The upgrade attempt
 * an update hands its own scripts ends with that update, so a restart it runs drops it.
 */
export function tmuxClientEnv(env: NodeJS.ProcessEnv, mode: AuthMode, configKeys: string[] = []): NodeJS.ProcessEnv {
  const copy = { ...env };
  if (mode === 'login') delete copy[TOKEN_ENV_VAR];
  for (const key of UPGRADE_ENV_VARS) delete copy[key];
  if (copy.HERMIT_RESIDENT) {
    for (const key of [TOKEN_ENV_VAR, 'AGENT_HOOK_PROFILE', 'HERMIT_CONNECTOR_SOCKET', 'HERMIT_MANAGED', 'HERMIT_RESIDENT', ...DIALOG_OFF_ENV_VARS, ...configKeys]) delete copy[key];
  }
  return copy;
}

/** The launch file the agent's tmux pane sources, then removes. Names are written raw, so only valid ones are. */
export function buildLaunchEnv(stale: string[], forwarded: string[], env: NodeJS.ProcessEnv, mode: AuthMode): string {
  stale = stale.filter(key => SHELL_NAME_RE.test(key));
  forwarded = forwarded.filter(key => SHELL_NAME_RE.test(key));
  // Claude Code substitutes the loaded copy's root into skill and agent text and sets it for
  // hooks. This script runs from the marketplace checkout, which no install pin names, so an
  // exported or inherited value would point every Bash call at the wrong copy.
  let content = `unset CLAUDE_PLUGIN_ROOT\n`;
  // A tmux server started during an update can hold that update's attempt.
  content += `unset ${UPGRADE_ENV_VARS.join(' ')}\n`;
  for (const key of stale) content += `unset ${key}\n`;
  // A tmux server started by another start can hold a setup token.
  if (mode === 'login') content += `unset ${TOKEN_ENV_VAR}\n`;
  // A tmux server started for another agent can hold that agent's Claude folder.
  content += `unset CLAUDE_CONFIG_DIR\n`;
  // HERMIT_MANAGED marks this as THE unattended managed session — the one path
  // ask-gate.ts denies AskUserQuestion on. It rides the process-scoped env-file
  // only (sourced then rm'd by the tmux shell), never settings.local.json
  // or the docker-compose env block, so a hand-launched `claude` in the same
  // always_on project — or a `docker exec` maintenance shell — never inherits it
  // and is correctly treated as attended.
  content += `export HERMIT_MANAGED=1\nexport HERMIT_RESIDENT=1\n`;
  // Before the forwarded values, so one from `config.env` wins.
  for (const key of DIALOG_OFF_ENV_VARS) content += `export ${key}=1\n`;
  for (const v of forwarded) {
    const val = env[v];
    if (val !== undefined) content += `export ${v}=${shlexQuote(val)}\n`;
  }
  // Last, so neither `config.env` nor the tmux server can make a live agent read as an eval run.
  content += 'unset EVAL_HERMIT_RESIDENT\n';
  return content;
}

function writeSettingsEnv(
  config: Json,
  bootMode: BootMode = 'interactive',
): { profile: string; source: string } {
  const settingsPath = '.claude/settings.local.json';
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

  // A file that exists but doesn't parse is NOT an empty file. Falling back to
  // {} and writing would rewrite it from scratch and destroy whatever the
  // operator has in it — including their own /config choices, which now live
  // alongside the keys this function writes. Suppress only the WRITE: the rest
  // of this function has process-scoped side effects (AGENT_HOOK_PROFILE and
  // every channel's *_STATE_DIR reach the session through process.env, not
  // through this file), and skipping those would silently drop the always-on
  // hook profile and leave channel MCP servers without a state dir.
  let settings: Json = {};
  let skipWrite = false;
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      if (!isDict(parsed)) throw new Error('not a JSON object');
      settings = parsed;
    } catch {
      console.log(
        `[hermit] WARNING: ${settingsPath} is not valid JSON — skipping boot settings write so the file is left intact. Fix or remove it, then restart.`,
      );
      skipWrite = true;
    }
  }

  const envVars = resolveHermitEnv(config);
  Object.assign(process.env, envVars);
  const resolved = resolveHookProfile(config, bootMode);
  if (resolved.warning) console.log(resolved.warning);
  process.env.AGENT_HOOK_PROFILE = resolved.profile;

  const removed: string[] = [];
  if (isDict(settings.env)) {
    for (const key of Object.keys(settings.env)) {
      if (key === 'AGENT_HOOK_PROFILE' || key in envVars || key.endsWith('_BOT_TOKEN')
        || (!configReadFailed && key.endsWith('_STATE_DIR'))) {
        delete settings.env[key];
        removed.push(key);
      }
    }
  }
  if ('language' in settings) {
    delete settings.language;
    removed.push('language');
  }
  const style = outputStyleFor(config.voice);
  if (style !== null && settings.outputStyle === style) {
    delete settings.outputStyle;
    removed.push('outputStyle');
  }
  if (removed.length) {
    console.log(`[hermit] Cleaned launch settings from settings.local.json: ${removed.join(', ')}`);
  }

  // hermitd-start does not own sandbox.enabled — that's a hatch/operator decision;
  // hermit-evolve migrates existing installs. Here we only strip the obsolete
  // enableWeakerNestedSandbox key that older versions wrote on container boot.
  let sandbox = settings.sandbox || {};
  if (!isDict(sandbox)) sandbox = {};
  delete sandbox.enableWeakerNestedSandbox;
  if (pyTruthy(sandbox)) {
    settings.sandbox = sandbox;
  } else {
    delete settings.sandbox;
  }

  // Cross-session inbox: the `accept` lives in the launch overlay
  // (renderLaunchOverlay), the only scope that can loosen this key — a
  // project/local file may tighten it, never lower strictness, so an `accept`
  // written here was silently inert. Clean up the one earlier boots wrote, but
  // leave an operator's own `hold`/`refuse`: that direction tightens, so it is a
  // live opt-out rather than our own leftover.
  if (settings.crossSessionInbound === 'accept') delete settings.crossSessionInbound;

  // Messages to a session on ANOTHER machine travel through Anthropic's servers;
  // same-machine peers never do. `remote` is this hermit's own switch for leaving
  // the box, so it decides here too — off means every cross-machine send needs the
  // operator's approval first, even under bypassPermissions. A `true` from any
  // settings scope applies, so this can tighten but never loosen.
  if (remoteOff(config)) settings.isolatePeerMachines = true;
  else delete settings.isolatePeerMachines;

  // Turn off `/auto-mode-setup`. Once auto mode has blocked a few actions and the
  // session still has no autoMode.environment entries, Claude Code offers to run it
  // in a dialog at the end of a turn — a modal on a session nobody is watching, which
  // blocks every inbound prompt until the watchdog restarts the hermit. Turning the
  // command off turns the offer off with it.
  //
  // Here rather than the launch overlay: only autoMode is barred from project scope,
  // so skillOverrides can live in the file boot already owns — and this file also
  // covers the sessions the overlay misses (a manual resume, a docker exec attach,
  // a guest session in the same directory), which meet the same dialog.
  //
  // Written only when absent. Nothing else writes this key (Claude Code sets it from
  // the /skills menu or an operator's own edit), so a value here is a deliberate one,
  // and since no settings scope outranks this file it is the operator's only way back
  // to the command.
  let skillOverrides = settings.skillOverrides || {};
  if (!isDict(skillOverrides)) skillOverrides = {};
  if (!('auto-mode-setup' in skillOverrides)) skillOverrides['auto-mode-setup'] = 'off';
  settings.skillOverrides = skillOverrides;

  // Malformed file — warned above, left byte-for-byte intact. The profile is
  // still resolved and exported, so a bad settings file cannot silently drop the
  // session to a weaker set of deny patterns.
  if (skipWrite) return { profile: resolved.profile, source: resolved.source };

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');

  if (pyTruthy(envVars)) {
    console.log(`[hermit] Env: ${Object.keys(envVars).length} vars exported to the resident process`);
  }

  // Narrowed to the declared shape: `warning` is already consumed above, and
  // handing it back would let a caller print it a second time.
  return { profile: resolved.profile, source: resolved.source };
}

// `Artifact` covers the built-in tool. The claude-artifacts server's names are matched
// one by one, and a refresh reads the page before it publishes. Deleting still asks.
const ARTIFACT_PUBLISH_ALLOW = ['Artifact',
  ...['publish_files', 'get_artifact', 'list_files'].map((tool) => `mcp__claude-artifacts__${tool}`)];

/**
 * Render config.voice into the settings key and (for a custom voice) the style
 * file, every boot.
 *
 * config.json is the truth and this is its render, the same relationship
 * config.env has with the settings env block — so an operator who changed their
 * voice from a chat gets it applied at the next restart with nothing else to run.
 * The op no-ops when `voice.style` is unset, which is what leaves an operator's
 * own /config pick alone on an install that never answered the voice question.
 *
 * Runs as a plain OS process before the session exists, so it is outside the
 * auto-mode classifier entirely.
 */
function applyVoiceRender(config: Json): void {
  // Gate in-process: an unset voice.style is a
  // no-op in the op anyway, and most installs never answer the voice question —
  // no reason to pay a bun startup and a second config read to learn that on
  // every boot. The gate asks the shared resolver, so there is still exactly one
  // place that decides what a voice block means.
  const style = outputStyleFor(config.voice);
  if (style === null) return;
  // The `outputStyle` key itself now rides the launch overlay (renderLaunchOverlay),
  // so the op has work left only for `custom`, where it renders the style file the
  // key points at. A built-in style needs no subprocess to reach the session.
  if (config.voice?.style !== 'custom') {
    console.log(`[hermit] Voice: outputStyle ${style} in the launch overlay`);
    return;
  }
  const script = path.join(PLUGIN_ROOT, 'scripts', 'apply-settings.ts');
  const r = spawnSync('bun', [script, '.claude/settings.local.json', 'voice-render'], { stdio: 'pipe', encoding: 'utf-8' });
  if (r.status !== 0) {
    console.log(`[hermit] WARNING: voice render failed: ${(r.stdout || r.stderr || '').trim()} — continuing boot.`);
    return;
  }
  let out: Json = null;
  try { out = JSON.parse(r.stdout); } catch { /* unexpected stdout: skip the notice, keep booting */ }
  if (out?.status === 'applied') {
    console.log(`[hermit] Voice: outputStyle ${out.style} in the launch overlay, style file rendered`);
  }
}

/**
 * True when the operator has set `crossSessionInbound` in their own user settings.
 * Unreadable or malformed counts as unset — the same fail-open the rest of boot
 * takes on a settings file it cannot parse.
 */
function userScopeSetsInbound(): boolean {
  try {
    const raw = fs.readFileSync(path.join(defaultConfigDir(), 'settings.json'), 'utf-8');
    return 'crossSessionInbound' in (JSON.parse(raw) ?? {});
  } catch {
    return false;
  }
}

/**
 * Render the per-session auto-mode classifier overlay and return its absolute
 * path (null when it could not be written — boot continues without it).
 *
 * Why a launch-time overlay rather than a settings file: since Claude Code
 * 2.1.207 the classifier reads autoMode only from user scope, managed
 * settings, or --settings. A project-local write is silently ignored
 * (anthropics/claude-code#87545), and a user-scope write would apply this
 * project's policy to every other Claude session on the machine — with no
 * cross-project locking, two hermits booting could also clobber each other's
 * merge. The overlay is per-hermit, rewritten from scratch every boot (so it
 * self-heals and never accumulates drift), and passed only to the session this
 * boot launches.
 *
 * Written via tmp + rename so a crash mid-write can never leave the launch
 * pointing at a half-written file.
 *
 * `unattended` is set when nobody is at the terminal: questions that would hold the
 * agent there get the answer that changes least, unless the lab gave its own.
 */
function renderLaunchOverlay(config: Json, unattended?: { bypass: boolean }): string | null {
  const autoMode = generatedAutoMode();
  // Cross-session inbox. Claude Code holds an inbound peer message purely on
  // permission class: a prompting receiver (auto/acceptEdits/dontAsk — the hermit
  // default) holds anything from a sender that identifies as bypassPermissions,
  // and a bypassPermissions receiver holds everything that doesn't. A held message
  // opens a dialog nobody is watching on an unattended hermit and is dropped when
  // it expires — including the watchdog's own socket wake. `accept` here is the
  // only scope that can reach it: project and local settings may only TIGHTEN
  // crossSessionInbound, while --settings sits directly below managed policy.
  //
  // Delivery is not authority — a peer message can't answer a permission prompt or
  // change configuration, so accepting one widens what the hermit reads, not what
  // it may do.
  //
  // An operator's own value in user settings wins: writing the key here would
  // silently override the hold or refuse they set for every session on the machine.
  // A project- or local-scope refuse still opts out, since that direction tightens.
  // `disableAllHooks` is set here so hermitd's own checks stay on, whatever another settings file says.
  const overlay: Json = { autoMode, disableAllHooks: false, env: resolveHermitEnv(config), hooks: overlayHooks(PLUGIN_ROOT) };
  const style = outputStyleFor(config.voice);
  if (style !== null) overlay.outputStyle = style;
  if (!userScopeSetsInbound()) overlay.crossSessionInbound = 'accept';
  // Leaving out --remote-control is not enough: the user's settings or Claude Code's default can still connect.
  if (remoteOff(config)) overlay.disableRemoteControl = true;
  // `config.env` reaches this process only later in the boot, but the agent already runs with it.
  const agentEnv = { ...process.env, ...resolveHermitEnv(config) };
  const configDir = agentEnv.CLAUDE_CONFIG_DIR || defaultConfigDir();
  // Unset, Claude Code may ask before the switch it otherwise makes by itself.
  if (unattended && !labSets(process.cwd(), configDir, 'switchModelsOnFlag')) overlay.switchModelsOnFlag = true;
  // Bypass mode starts these servers without asking, so there is no question to avoid.
  const { off: serversOff, unchecked } = unattended && !unattended.bypass
    ? unapprovedServers(process.cwd(), configDir, agentEnv) : { off: [], unchecked: [] };
  if (unchecked.length) console.log(`[hermit] WARNING: could not check whether these MCP servers are approved: ${unchecked.join(', ')}. If one is not, Claude Code asks about it in the terminal.`);
  if (serversOff.length) {
    overlay.disabledMcpjsonServers = serversOff;
    console.log(`[hermit] MCP servers off, because nobody approved them: ${serversOff.join(', ')}. To use one, add its name to enabledMcpjsonServers in .claude/settings.local.json, or run \`claude\` in this folder and approve it. Then restart the agent.`);
  }
  if (publishesToClaude(config)) overlay.permissions = { allow: [...ARTIFACT_PUBLISH_ALLOW] };

  const overridePath = hermitFile('claude-settings.json');
  let operatorAutoMode: unknown;
  if (fs.existsSync(overridePath)) {
    try {
      const override = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
      if (!isDict(override)) throw new Error('not a JSON object');
      const generated = { ...overlay };
      Object.assign(overlay, override, generated);
      overlay.env = { ...(isDict(override.env) ? override.env : {}), ...generated.env };
      if (generated.permissions) {
        const own = isDict(override.permissions) ? override.permissions : {};
        overlay.permissions = { ...own, ...generated.permissions };
        if (generated.permissions.allow && Array.isArray(own.allow)) overlay.permissions.allow = [...generated.permissions.allow, ...own.allow];
      }
      if (serversOff.length && Array.isArray(override.disabledMcpjsonServers)) {
        overlay.disabledMcpjsonServers = [...override.disabledMcpjsonServers, ...serversOff];
      }
      operatorAutoMode = override.autoMode;
      const merged = mergeOperatorAutoMode(generated.autoMode, operatorAutoMode);
      overlay.autoMode = merged.autoMode;
      for (const warning of merged.warnings) console.log(`[hermit] WARNING: ${warning}`);
      let malformedHooks = false;
      if ('hooks' in override) {
        if (!isDict(override.hooks)) {
          malformedHooks = true;
        } else {
          for (const [event, entries] of Object.entries(override.hooks)) {
            if (!Array.isArray(entries)) {
              malformedHooks = true;
              continue;
            }
            overlay.hooks[event] = [...(generated.hooks[event] ?? []), ...entries];
          }
        }
      }
      if (malformedHooks) {
        console.log('[hermit] WARNING: claude-settings.json `hooks` is not an object of event arrays; ignoring the malformed operator hooks. Its other keys still applied.');
      }
      if (!('crossSessionInbound' in generated)) delete overlay.crossSessionInbound;
    } catch {
      console.log('[hermit] WARNING: claude-settings.json is not a valid JSON object; ignoring the operator override.');
    }
  }

  const file = path.resolve(STATE_DIR, 'claude-settings.overlay.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeFileAtomic(file, JSON.stringify(overlay, null, 2) + '\n');
  } catch (e: any) {
    console.log(`[hermit] launch overlay not written (${e?.message ?? e}): refusing to start without pause-gate, ask-gate, worktree-gate and permission-denied-notify`);
    return null;
  }
  const fingerprintFile = path.resolve(STATE_DIR, 'operator-auto-mode.json');
  try {
    writeFileAtomic(fingerprintFile, JSON.stringify({ fingerprint: operatorAutoModeFingerprint(operatorAutoMode) }) + '\n');
  } catch (e: any) {
    // A stale fingerprint would make the watchdog restart on every tick.
    try { fs.rmSync(fingerprintFile, { force: true }); } catch {}
    console.log(`[hermit] WARNING: approval-rules fingerprint not written (${e?.message ?? e}); rule changes apply at the next start`);
  }
  return file;
}

/** Seed workspace trust once at boot. */
function seedWorkspaceTrust(): void {
  seedClaudeState('workspace trust', (state) => markWorkspaceTrusted(state, process.cwd()));
}

/** Read-modify-write of Claude Code's state file; `apply` mutates and returns false to skip the write. */
function seedClaudeState(label: string, apply: (state: Json) => boolean): void {
  try {
    updateClaudeState(apply);
  } catch (error: any) {
    console.log(`[hermit] WARNING: ${label} not seeded (${error?.message ?? error}): continuing boot.`);
  }
}

/** Pre-confirm the Chrome intro so an unattended argv boot prompt can run. */
function seedChromeOnboarding(cmd: string[]): void {
  if (!cmd.includes('--chrome')) return;
  seedClaudeState('Chrome onboarding', (state) => {
    if (state.hasCompletedClaudeInChromeOnboarding === true) return false;
    state.hasCompletedClaudeInChromeOnboarding = true;
    return true;
  });
}

/** Claude Code offers its fullscreen view on up to three launches, over a running agent. Count it as offered. */
function seedFullscreenOffer(): void {
  seedClaudeState('fullscreen offer', (state) => {
    if (state.fullscreenUpsellSeenCount >= 3) return false;
    state.fullscreenUpsellSeenCount = 3;
    return true;
  });
}

/**
 * Claude Code skips an MCP server for 15 minutes after any session failed to start it
 * (mcp-needs-auth-cache.json). Drop the launch's channel entries so a restart inside
 * that window still connects its channels.
 */
function clearChannelFailureCache(cmd: string[]): void {
  const at = cmd.indexOf('--channels');
  if (at === -1) return;
  const prefixes: string[] = [];
  for (const arg of cmd.slice(at + 1)) {
    if (arg.startsWith('--')) break;
    const m = arg.match(/^plugin:([^@]+)@/);
    if (m) prefixes.push(`plugin:${m[1]}:`);
  }
  const file = path.join(defaultConfigDir(), 'mcp-needs-auth-cache.json');
  try {
    const cache = readJson(file);
    if (!isDict(cache)) return;
    const stale = Object.keys(cache).filter((key) => prefixes.some((p) => key.startsWith(p)));
    if (!stale.length) return;
    for (const key of stale) delete cache[key];
    writeFileAtomic(file, JSON.stringify(cache, null, 2) + '\n');
    console.log(`[hermit] Cleared cached channel start failure: ${stale.join(', ')}`);
  } catch (error: any) {
    console.log(`[hermit] WARNING: cached channel start failure not cleared (${error?.message ?? error}): continuing boot.`);
  }
}

/**
 * os.execvp replacement: Bun cannot replace the process image, so spawn the
 * command with inherited stdio and exit with its status. The lifecycle lock
 * is released first — Python's flock fd was O_CLOEXEC and released on exec.
 */
function execvp(cmd: string[]): never {
  releaseLock(LIFECYCLE_LOCK);
  const env = { ...process.env };
  for (const key of UPGRADE_ENV_VARS) delete env[key];
  const res = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit', env });
  process.exit(res.status ?? 1);
}

/**
 * Export an installed setup-token into this process's environment.
 *
 * Both launch paths depend on this running first: the interactive execvp path
 * inherits process.env directly, and the tmux path copies forwardVars into the
 * env-file it sources. An already-set env var wins, matching the CLI's own
 * precedence and letting an operator override the installed token for one boot.
 *
 * The token is read from disk at every process start, which is what makes
 * renewal work without touching the host: write a new token file, bounce the
 * process, done — no container recreate, no .env edit.
 */
export function hydrateSetupTokenEnv(mode: AuthMode = 'token'): void {
  // Login mode: the hermit runs on the stored claude.ai credential, and a
  // setup-token in the environment would take precedence over it for API calls —
  // which is exactly the credential the operator chose to stop using. An inherited
  // one (a stale .env, a parent shell, a leftover compose value) is removed rather
  // than merely not set, since "don't add it" would not undo an inheritance.
  if (mode === 'login') {
    if (process.env[TOKEN_ENV_VAR]) {
      delete process.env[TOKEN_ENV_VAR];
      console.log(`[hermitd-start] auth_mode: login — ignoring ${TOKEN_ENV_VAR} from the environment`);
    }
    return;
  }
  if (mode === 'external') return; // an env credential already outranks both files
  if (process.env[TOKEN_ENV_VAR]) return;
  const token = readTokenValue(defaultConfigDir());
  if (token) process.env[TOKEN_ENV_VAR] = token;
}

/**
 * True when this project's Docker hermit service is running. Fail-soft: a
 * missing compose file, absent docker, timeout, or non-zero status all read as
 * "not running" so a plain host boot is never blocked by the probe itself.
 */
export function dockerHermitRunning(): boolean {
  if (!fs.existsSync('docker-compose.hermit.yml')) return false;
  try { return runningAgents(process.cwd()).length > 0; } catch { return false; }
}

/**
 * Decide whether to refuse booting a second instance beside a live one for this
 * project — the host↔Docker split-brain guard. Returns an operator-facing reason
 * (multi-line) to refuse, or null to proceed. Pure of side effects so it's unit
 * testable; the process.exit wrapper is refuseIfAnotherInstanceAlive.
 *
 * Same-namespace boots are already serialized by the lifecycle lock the caller
 * holds; the cross-namespace (host vs container) case is covered by the shared
 * liveness signal. Skipped inside a container (the entrypoint owns that guard)
 * and when HERMIT_FORCE_BOOT=1 (split-state recovery).
 */
export function shouldRefuseBoot(bootMode: BootMode): string[] | null {
  if (isContainer() || process.env.HERMIT_FORCE_BOOT === '1') return null;
  if (dockerHermitRunning()) {
    return [
      "This project's Docker hermit is running — a second host instance would fight it for state and channels.",
      'Stop it first: hermitd stop   (attach: hermitd attach)',
      'Override (split-state recovery only): HERMIT_FORCE_BOOT=1',
    ];
  }
  const rt = readRuntimeJson();
  const verdict = residentLiveness(rt, rt?.tmux_session ?? '', REAL_LIVENESS_DEPS());
  const owner = bootOwner(verdict, bootMode);
  if (owner) {
    return [
      `A ${owner.mode} instance appears to be alive for this project (state activity ${owner.age_secs}s ago).`,
      'Stop it first (hermitd stop), or override with HERMIT_FORCE_BOOT=1.',
    ];
  }
  return null;
}

function refuseIfAnotherInstanceAlive(bootMode: BootMode): void {
  const reason = shouldRefuseBoot(bootMode);
  if (reason) {
    for (const line of reason) console.log(`[hermit] ${line}`);
    process.exit(1);
  }
}

/**
 * Whether a surviving always-on tmux boot should register the watchdog scheduler.
 * Docker is skipped (the entrypoint loop already ticks); an explicit
 * `watchdog.scheduler_enabled: false` is the durable opt-out. Absent or
 * malformed is not `false`, so this only skips for a real opt-out. Pure of
 * side effects so the gate is unit-testable without tmux.
 */
export function shouldInstallWatchdogScheduler(
  runtimeMode: string,
  schedulerEnabled: unknown,
): boolean {
  return runtimeMode !== 'docker' && schedulerEnabled !== false;
}

/**
 * Register the watchdog OS scheduler after a surviving tmux boot. Re-runs install
 * every boot (idempotent, self-repairing); never fails the boot on a child error.
 * Spawn is injectable so tests need no tmux and no real watchdog process.
 */
export function maybeInstallWatchdogScheduler(
  runtimeMode: string,
  schedulerEnabled: unknown,
  spawn: (
    command: string,
    args: string[],
    options: { stdio: 'inherit' },
  ) => unknown = spawnSync,
): void {
  if (!shouldInstallWatchdogScheduler(runtimeMode, schedulerEnabled)) return;
  spawn(
    process.execPath,
    ['--config=/dev/null', '--no-env-file', path.join(import.meta.dir, 'hermitd-watchdog.ts'), 'install'],
    { stdio: 'inherit' },
  );
}

/** Prepare voice transcription without delaying or failing the boot. */
export function maybePrepareTranscription(
  enabled: unknown,
  launch: (command: string, args: string[], options: SpawnOptions) => {
    once(event: 'error', listener: (error: Error) => void): unknown;
    unref(): void;
  } = spawn,
): void {
  if (enabled === false) return;
  try {
    const child = launch(process.execPath, [path.join(import.meta.dir, 'transcribe.ts'), '--prepare'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, AGENT_DIR: path.resolve(path.dirname(CONFIG_PATH)) },
    });
    child.once('error', () => {});
    child.unref();
  } catch {}
}

/**
 * Decide what to do when tmux reports the session already exists: refusal lines,
 * or null to report "already running" and exit 0. Pure of side effects so it's
 * unit testable, like shouldRefuseBoot above.
 *
 * A duplicate means the session predates this invocation, so this process never
 * observed its boot and cannot assume lifecycle state was written. A plain
 * double-run has a healthy runtime.json and is waved through; a hermit whose
 * state was lost underneath it (project dir recreated, state cleaned, a botched
 * migration) is refused — 'invalid' as hard as 'missing', since a corrupt record
 * may hold the only copy of state (see RuntimeRead in lib/runtime.ts).
 * Deliberately rebuilds nothing either way: runtime.json is the declared single
 * source of truth (skills/resident-start/SKILL.md), so a synthesized record would
 * defeat the recovery branches that read it.
 *
 * Parseable is not the same as usable: a stub record (no runtime_mode, or no
 * tmux_session while a session of that name is demonstrably alive) dead-ends
 * bin/hermitd-attach exactly like a missing file does ("Unknown runtime mode" /
 * "No tmux session recorded"). updateRuntimeField() seeds `{}` on a missing
 * read, so an interrupted hermitd-stop leaves precisely that stub behind —
 * checking the fields, not just the JSON, is what keeps the loop broken.
 *
 * Callers must also not mutate config on this path: no boot happened, so
 * always_on / applyAlwaysOnDoctorSchedule() must not fire — the doctor ratchet
 * only takes effect via a new session's `hermit-routines load`, so writing it
 * here would desync config from the scheduler actually running.
 */
export function duplicateSessionRefusal(sessionName: string): string[] | null {
  const runtime = readRuntimeState();
  let detail: string;
  if (runtime.kind === 'missing') {
    detail = 'state/runtime.json is missing';
  } else if (runtime.kind === 'invalid') {
    detail = `state/runtime.json is unusable: ${runtime.reason}`;
  } else if (!pyTruthy(runtime.data.runtime_mode) || !pyTruthy(runtime.data.tmux_session)) {
    detail = 'state/runtime.json records no live session (runtime_mode/tmux_session are empty)';
  } else {
    return null;
  }

  return [
    `ERROR: session "${sessionName}" is running, but ${detail}.`,
    'Lifecycle state cannot be rebuilt from a session already in flight — attach,',
    'the watchdog and session recovery stay degraded until the session restarts.',
    'Recover:',
    '  hermitd stop',
    '  hermitd start',
    `To inspect it first: tmux -u attach -t ${sessionName}`,
  ];
}

export function registerHostProjectOnBoot(project = process.cwd(), root = PLUGIN_ROOT): void {
  try { registerProject(project, root); } catch { /* Registry failure must never prevent startup. */ }
}

const DEFAULT_BOOT_SKILL = '/hermitd:resident-start';

/**
 * The always-on bootstrap prompt, or null when no step is queued. An operator's
 * boot_skill can name a skill no installed plugin ships (a launch can precede
 * hermit-evolve), so its step falls back to resident-start. A bare slash command
 * would pass that clause to the skill as arguments, so a lone operator step
 * uses the sentence form.
 */
export function bootstrapPrompt(opts: {
  hbEnabled: boolean;
  hasRoutines: boolean;
  autoSession: boolean;
  bootSkill: string;
}): string | null {
  const custom = opts.autoSession && opts.bootSkill !== DEFAULT_BOOT_SKILL;
  const steps: string[] = [];
  // `hermit-routines load` arms both monitors, so the heartbeat skill is a boot
  // step only where no routine load will run.
  if (opts.hbEnabled && !opts.hasRoutines) steps.push('/hermitd:heartbeat start');
  if (opts.hasRoutines) steps.push('/hermitd:hermit-routines load');
  if (custom) steps.push(`${opts.bootSkill} (if that skill does not exist, invoke ${DEFAULT_BOOT_SKILL} instead)`);
  else if (opts.autoSession) steps.push(opts.bootSkill);
  if (steps.length === 0) return null;
  if (steps.length === 1) return custom ? `Always-on bootstrap. Invoke ${steps[0]}.` : steps[0];
  const numbered = steps.map((s, i) => `(${i + 1}) ${s}`).join(', ');
  return `Always-on bootstrap. Invoke these skills in order: ${numbered}.`;
}

async function main(): Promise<void> {
  const noTmuxFlag = process.argv.includes('--no-tmux');
  const resumeIndex = process.argv.indexOf('--resume');

  refuseProjectionRoot('hermitd-start');
  // Config first: which credential to hydrate is a config question now, and the
  // answer decides whether a token file is read at all.
  const config = loadConfig();
  const clientEnv = withoutProjectEnv(launcherEnv, project);
  // A setting the operator's shell holds against the file stays with the server, so a restart
  // without that shell keeps it. Inside the agent the launcher is the agent's own session.
  const shellSettings = Object.keys(project.defaults).filter(name => !(name in projectDefaults));
  if (!launcherEnv.HERMIT_RESIDENT) for (const name of shellSettings) clientEnv[name] = launcherEnv[name];
  const authMode = resolveAuthMode(config, defaultConfigDir());
  // Inside the agent these are the last launch's defaults, which would win over `config.env`.
  // A value the project's `.env` gives does win over it, so that one stays.
  if (launcherEnv.HERMIT_RESIDENT) for (const key of DIALOG_OFF_ENV_VARS) if (!(key in projectDefaults)) delete process.env[key];
  const configKeys = Object.keys(resolveHermitEnv(config));
  const priorRuntime = readRuntimeJson();
  const envKeysSeen = priorRuntime?.env_keys_seen;
  // Names only. The server may hold a setting another agent's shell gave it, so this agent's own
  // file yields to the server only for a name its operator once set in the shell.
  const shellNames: string[] = [...new Set<string>([
    ...(Array.isArray(priorRuntime?.shell_names_seen) ? priorRuntime.shell_names_seen : []),
    ...(launcherEnv.HERMIT_RESIDENT ? [] : shellSettings),
  ])];
  const tmuxEnv = tmuxClientEnv(clientEnv, authMode, [...configKeys, ...(Array.isArray(envKeysSeen) ? envKeysSeen : [])]);
  hydrateSetupTokenEnv(authMode);
  acquireLifecycleLock();
  // The watchdog let go of the lock before this start took it. A start at a terminal may have
  // moved the agent to the foreground in between.
  if (process.argv.includes('--from-watchdog') && readRuntimeJson()?.runtime_mode === 'interactive') {
    console.log('[hermit] The agent moved to a terminal. Nothing to restart.');
    process.exit(1);
  }
  checkForUpgrade(config);
  const tools = checkPrerequisites();

  // Singleton guard (under the lifecycle lock): don't boot a second instance
  // beside a live one for this project. Boot mode mirrors the tmux/interactive
  // branch chosen further down.
  const bootMode = noTmuxFlag || !pyTruthy(tools.tmux) ? 'interactive' : 'tmux';
  refuseIfAnotherInstanceAlive(bootMode);
  const memoryNote = memoryNotSaved(memoryLocation(path.resolve(path.dirname(CONFIG_PATH))));
  if (memoryNote && config.backup?.enabled === true) console.log(`[hermit] Memory: ${memoryNote} (https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#memory-in-another-folder)`);

  let resumeId: string | undefined;
  let promptChanged = false;
  if (resumeIndex !== -1) {
    if (bootMode === 'interactive') {
      console.log('[hermit] --resume applies to always-on boots only');
    } else {
      const runtime = readRuntimeJson() ?? {};
      const arg = process.argv[resumeIndex + 1];
      const target = resolveResumeTarget(
        arg && !arg.startsWith('--') ? { ...runtime, cc_session_id: arg } : runtime,
        process.cwd(),
        runtime.config_dir,
      );
      if ('id' in target) resumeId = target.id;
      else {
        promptChanged = target.skip === 'prompt-changed';
        console.log(`[hermit] resume skipped: ${target.skip}`);
      }
    }
  }

  const sessionName = getSessionName(config);

  // Setup-mode gate: docker-setup touches this marker before first boot so channel
  // pairing commands land on an idle REPL prompt rather than racing the bootstrap turn.
  // Consumed (deleted) here — one-shot, so a crashed setup doesn't suppress bootstrap permanently.
  const setupMarker = path.join(STATE_DIR, '.setup-mode');
  const setupMode = fs.existsSync(setupMarker);
  if (setupMode) {
    try {
      fs.unlinkSync(setupMarker);
    } catch {}
    console.log('[hermit] Setup mode — skipping bootstrap prompt (one-shot)');
  }

  // send-keys races the TUI init on slow boots — argv does not.
  const hb = 'heartbeat' in config ? config.heartbeat : {};
  const autoSession = pyTruthy('auto_session' in config ? config.auto_session : true);
  const hbEnabled = pyTruthy('enabled' in hb ? hb.enabled : false);
  const hasRoutines = pyTruthy(config.routines);
  // Only the operator chooses a replacement bootstrap skill. When set, it
  // replaces resident-start; the chosen skill owns any core startup it needs.
  const bootSkill = config.boot_skill || DEFAULT_BOOT_SKILL;
  const bootstrap = bootstrapPrompt({ hbEnabled, hasRoutines, autoSession, bootSkill });

  // Bootstrap fires only in always-on mode; interactive runs are operator-driven.
  const isAlwaysOn = !noTmuxFlag && pyTruthy(tools.tmux);
  const willBootstrap = bootstrap !== null && !setupMode && isAlwaysOn;
  const resume = willBootstrap ? resumeId : undefined;
  askBypassOnce(config);
  const cmd = buildClaudeCommand(config, tools, { resume, unattended: isAlwaysOn });
  if (willBootstrap) cmd.push(bootstrap);

  const interruptionCause = checkStaleRuntime(config, sessionName);

  console.log(`[hermit] Resume: ${resume ?? (promptChanged ? 'fresh (resident prompt changed)' : 'fresh')}`);

  // Print launch info
  const agentName = config.agent_name;
  const language = config.language;
  const timezone = config.timezone;
  if (pyTruthy(agentName)) {
    const identityParts = [agentName];
    if (pyTruthy(language)) identityParts.push(language);
    if (pyTruthy(timezone)) identityParts.push(timezone);
    console.log(`[hermit] Agent: ${identityParts.join(', ')}`);
  } else {
    console.log('[hermit] Agent: (unnamed)');
  }
  console.log(`[hermit] Project: ${path.basename(process.cwd())}`);
  console.log(`[hermit] Model: ${config.model || 'default'}`);
  console.log(`[hermit] Effort: ${config.effort || 'default'}`);
  console.log(`[hermit] Channels: ${getEnabledChannels(config).join(', ') || 'none'}`);
  console.log(`[hermit] Remote: ${pyTruthy(config.remote) ? 'enabled' : 'disabled'}`);
  console.log(`[hermit] Chrome: ${cmd.includes('--chrome') ? 'enabled' : 'disabled'}`);
  const bypassRefused = config.permission_mode === 'bypassPermissions' && !cmd.includes('--dangerously-skip-permissions');
  console.log(`[hermit] Permissions: ${bypassRefused ? 'auto' : config.permission_mode || 'auto'}`);

  const skippedKeys = isDict(config.env) ? Object.keys(config.env).filter(key => !SHELL_NAME_RE.test(key)) : [];
  if (skippedKeys.length) {
    console.log(`[hermit] WARNING: skipped config.env keys that are not valid variable names: ${skippedKeys.map(key => JSON.stringify(key)).join(', ')}. Rename or remove them with /hermitd:hermit-settings env.`);
  }
  const ignoredNames = Object.keys(project.ignored);
  if (ignoredNames.length) {
    console.log(`[hermit] WARNING: the agent starts without these .env names, which change how the shell, Bun, Claude Code or hermitd run or are not valid variable names: ${ignoredNames.map(name => JSON.stringify(name)).join(', ')}`);
  }
  const hookProfile = writeSettingsEnv(config, bootMode);
  // Named at launch because it decides which deny patterns enforce, and a hermit
  // that silently resolved a weaker profile than the operator expected is
  // otherwise invisible until something gets through that should not have.
  console.log(`[hermit] Hook profile: ${hookProfile.profile} (${hookProfile.source})`);
  // After writeSettingsEnv — both write .claude/settings.local.json, and the
  // render must land on the file that call already rewrote, not be overwritten by it.
  applyVoiceRender(config);
  seedWorkspaceTrust();
  seedChromeOnboarding(cmd);
  if (isAlwaysOn) seedFullscreenOffer();
  clearChannelFailureCache(cmd);
  startConnector(process.cwd(), sessionName, { container: isContainer(), env: tmuxEnv });
  maybePrepareTranscription(config.transcription?.enabled);

  if (noTmuxFlag || !pyTruthy(tools.tmux)) {
    if (!noTmuxFlag && !pyTruthy(tools.tmux)) {
      console.log('[hermit] tmux not found — running in current terminal.');
      console.log('[hermit] Install tmux for persistent sessions.');
    }
    stampInterrupted(path.dirname(STATE_DIR), interruptionCause);
    // Fresh boot marker for hermit-routines' cron-registry diff (see helper).
    writeBootId();
    clearWatchRegistry();
    clearEffortOverrideOnBoot(config);
    // Create or update runtime.json for interactive mode
    const existing = readRuntimeJson();
    if (existing === null) {
      writeRuntimeJson({
        version: 1,
        session_id: null,
        created_at: localISOStamp(),
        runtime_mode: 'interactive',
        launch_prompt: null,
        tmux_session: null,
        peer_name: peerName(config),
        transition: null,
        transition_target: null,
        transition_started_at: null,
        shutdown_requested_at: null,
        shutdown_completed_at: null,
        last_error: null,
        last_shell_snapshot_at: null,
      });
    } else {
      // Preserve lifecycle fields for resident-start recovery.
      existing.version = 1;
      existing.runtime_mode = 'interactive';
      existing.launch_prompt = null;
      existing.tmux_session = null;
      existing.peer_name = peerName(config);
      clearShutdownStampsOnBoot(existing);
      writeRuntimeJson(existing);
    }
    console.log(`[hermit] Running: ${shlexJoin(cmd)}`);
    writeRuntimeJson({ ...(readRuntimeJson() ?? {}), last_start_error: null, last_start_error_notified: null });
    notifyBypassUnaccepted(config);
    delete process.env.HERMIT_MANAGED;
    delete process.env.EVAL_HERMIT_RESIDENT;
    process.env.HERMIT_RESIDENT = '1';
    execvp(cmd);
  }

  // Start tmux session (handles "already exists" as a graceful exit)
  //
  // tmux starts a new shell that does NOT inherit the caller's environment.
  // Auth vars must be in shell env before claude launches.
  // *_STATE_DIR vars must be OS env because MCP servers (channel plugins)
  // inherit shell env but don't read settings.local.json.
  const forwardVars = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', TOKEN_ENV_VAR, 'AGENT_HOOK_PROFILE', 'HERMIT_CONNECTOR_SOCKET', ...configKeys, ...shellSettings];
  const projectKeys = Object.keys(project.values);
  // Started from inside the agent (a helper, its own shell), this environment is the
  // agent's own launch environment, stale keys included, so it cannot vouch for any of them.
  const ambient = process.env.HERMIT_RESIDENT ? [] : Object.keys(process.env);
  const envKeys = reconcileEnvKeys(envKeysSeen, [...configKeys, ...projectKeys], [...forwardVars, ...projectKeys], ambient);
  const envFile = path.join('/tmp', `.hermit-env-${sessionName}`);
  for (const name of forwardVars) delete projectDefaults[name];
  const ownValues = { ...project.values };
  for (const [name, value] of Object.entries(projectDefaults)) {
    if (value === '' || shellNames.includes(name)) continue;
    ownValues[name] = value;
    delete projectDefaults[name];
  }
  // The last line succeeds, so one refused name cannot stop the launch.
  const envContent = buildLaunchEnv(envKeys.stale, forwardVars, process.env, authMode)
    + projectExports({ values: ownValues, defaults: projectDefaults }) + 'true\n';
  // Unlink-then-create-0600 rather than write-then-chmod: this file now carries
  // the long-lived setup-token alongside any API key, it sits on a predictable
  // path in a world-writable tmpdir, and write-then-chmod leaves it briefly
  // world-readable. 'wx' also refuses to follow a pre-planted symlink.
  fs.rmSync(envFile, { force: true });
  fs.writeFileSync(envFile, envContent, { flag: 'wx', mode: 0o600 });
  fs.chmodSync(envFile, 0o600);

  const launch = `. ${shlexQuote(envFile)} && rm -f ${shlexQuote(envFile)} && ${shlexJoin(cmd)}`;
  // The pane's own shell may be zsh or fish, where a name such as `path` or `status` is special.
  // bash and not sh: a POSIX shell stops at a name it refuses, which config.env can hold.
  const shellCmd = isContainer() ? launch : `exec bash -c ${shlexQuote(launch)}`;
  // Stamp provenance before Claude can consume its argv prompt. Keep the old
  // lifecycle record byte-for-byte if tmux refuses to create the session.
  const runtimeFile = path.join(STATE_DIR, 'runtime.json');
  const runtimeBeforeLaunch = fs.existsSync(runtimeFile) ? fs.readFileSync(runtimeFile, 'utf8') : null;
  const runtimeMode = isContainer() ? 'docker' : 'tmux';
  // Create or update runtime.json as the single source of lifecycle truth
  const existing = readRuntimeJson();
  const foregroundBefore = existing?.runtime_mode === 'interactive';
  if (existing === null) {
    writeRuntimeJson({
      version: 1,
      session_id: null,
      created_at: localISOStamp(),
      runtime_mode: runtimeMode,
      launch_prompt: willBootstrap ? bootstrap : null,
      tmux_session: sessionName,
      peer_name: peerName(config),
      session_pid: null, // not started until SessionStart stamps it; the watchdog reads both
      launched_at: new Date().toISOString(),
      transition: null,
      transition_target: null,
      transition_started_at: null,
      shutdown_requested_at: null,
      shutdown_completed_at: null,
      last_error: null,
      last_shell_snapshot_at: null,
      env_keys_seen: envKeys.seen,
      shell_names_seen: shellNames,
    });
  } else {
    // Preserve lifecycle fields for resident-start recovery.
    existing.version = 1;
    existing.runtime_mode = runtimeMode;
    existing.env_keys_seen = envKeys.seen;
    existing.shell_names_seen = shellNames;
    existing.launch_prompt = willBootstrap ? bootstrap : null;
    existing.tmux_session = sessionName;
    existing.peer_name = peerName(config);
    existing.session_pid = null; // the previous session's pid says nothing about this launch
    existing.launched_at = new Date().toISOString();
    existing.last_start_error = null;
    existing.last_start_error_notified = null;
    stampFreshSessionOnBoot(existing, resume);
    clearShutdownStampsOnBoot(existing);
    writeRuntimeJson(existing);
  }

  clearLeakedProjectEnv(project, tmuxEnv);
  const result = spawnSync('tmux', ['new-session', '-d', '-s', sessionName, shellCmd], {
    encoding: 'utf-8',
    env: tmuxEnv,
  });
  if (result.status !== 0) {
    if (runtimeBeforeLaunch === null) fs.unlinkSync(runtimeFile);
    else fs.writeFileSync(runtimeFile, runtimeBeforeLaunch);
    // The env file's only cleanup is the `rm -f` inside shellCmd, which runs in
    // the session tmux was asked to create. No session, no cleanup — so a failed
    // launch would strand a 0600 file holding the forwarded API key / setup token
    // on a predictable path in a world-writable tmpdir. Remove it on every
    // failure path before deciding what to report.
    fs.rmSync(envFile, { force: true });

    const stderrMsg = result.stderr ? result.stderr.trim() : '';
    if (stderrMsg.includes('duplicate session')) {
      const refusal = duplicateSessionRefusal(sessionName);
      if (refusal) {
        for (const line of refusal) console.log(`[hermit] ${line}`);
        process.exit(1);
      }
      console.log(`[hermit] Session "${sessionName}" already running (always-on).`);
      console.log(`[hermit] Attach: hermitd attach  (or: tmux -u attach -t ${sessionName})`);
      console.log('[hermit] Send tasks via channel, or run hermitd stop to shut down.');
      process.exit(0);
    } else {
      console.log('[hermit] ERROR: tmux new-session failed.');
      if (stderrMsg) console.log(`[hermit]   tmux: ${stderrMsg}`);
      process.exit(1);
    }
  }

  console.log(`[hermit] Started tmux session: ${sessionName}`);

  // Detect runtime mode
  if (runtimeMode === 'tmux') registerHostProjectOnBoot();

  stampInterrupted(path.dirname(STATE_DIR), interruptionCause);
  // Fresh boot marker for hermit-routines' cron-registry diff (see helper).
  writeBootId();
  clearWatchRegistry();
  clearEffortOverrideOnBoot(config);

  config.always_on = true;
  markAlwaysOn();

  // Verify the session survived the boot period
  await sleep(3); // Wait for Claude to boot — increase if on slow hardware
  if (!tmuxSessionAlive(sessionName)) {
    console.log(`[hermit] ERROR: tmux session "${sessionName}" died after creation.`);
    console.log('[hermit] The shell command inside tmux likely failed.');
    console.log('[hermit] Common causes: `claude` not in PATH, missing ANTHROPIC_API_KEY.');
    console.log('[hermit] To debug: tmux -u new-session -s hermit-debug then run `claude` manually.');
    // Same secret-hygiene reason as the spawn-failure branch above: tmux created
    // the session, but a shell that died before reaching `rm -f` (a non-POSIX
    // default shell, a failed `.`) leaves the 0600 env file behind, and neither
    // exit below comes back to clean it up.
    fs.rmSync(envFile, { force: true });
    if (!atTerminal()) {
      // Keep the tmux record so the watchdog tries again. A session that began and died this
      // early still counts as a failed start, which the watchdog reads from the missing pid.
      updateRuntimeField({ session_pid: null, last_error: 'session_died_on_boot' });
      process.exit(1);
    }
    console.log('[hermit] Falling back to interactive mode...');
    const stale = readRuntimeJson();
    stale.runtime_mode = 'interactive';
    stale.tmux_session = null;
    stale.last_error = 'session_died_on_boot';
    writeRuntimeJson(stale);
    writeRuntimeJson({ ...(readRuntimeJson() ?? {}), last_start_error: null, last_start_error_notified: null });
    delete process.env.HERMIT_MANAGED;
    delete process.env.EVAL_HERMIT_RESIDENT;
    process.env.HERMIT_RESIDENT = '1';
    // The watchdog leaves the foreground session alone while it runs. Once it ends, hand the
    // agent back, unless another start took over, an earlier foreground session may still be open,
    // or `hermitd stop` turned the agent off. A start in progress decides first who has it.
    const bootId = () => fs.readFileSync(path.join(STATE_DIR, '.boot-id'), 'utf8');
    const boot = bootId();
    process.on('exit', () => {
      if (!acquireLockWithWait(LIFECYCLE_LOCK, 60_000)) return;
      if (!foregroundBefore && bootId() === boot && readRuntimeJson()?.runtime_mode === 'interactive' && readConfigRaw(path.dirname(CONFIG_PATH))?.always_on === true) {
        updateRuntimeField({ runtime_mode: runtimeMode, tmux_session: sessionName, session_pid: null });
      }
      releaseLock(LIFECYCLE_LOCK);
    });
    // A person is here now, so Claude Code's own questions come back.
    renderLaunchOverlay(config);
    execvp(cmd);
  }

  notifyBypassUnaccepted(config);

  const display = await ensureDisplay();
  if ('blocker' in display && display.blocker !== 'unsupported') {
    const message = display.blocker === 'display_setup_pending'
      ? 'setup pending; run hermitd run browser-host in the host terminal'
      : display.blocker;
    console.log(`[hermit] Browser display: ${message}`);
  }
  maybeInstallWatchdogScheduler(
    runtimeMode,
    config.watchdog?.scheduler_enabled,
  );

  if (!hbEnabled) {
    console.log('[hermit] Heartbeat: disabled');
  } else {
    const every = 'every' in hb ? hb.every : '30m';
    if (!hasRoutines) {
      console.log(`[hermit] Bootstrap: /hermitd:heartbeat start queued (every ${every})`);
    } else {
      console.log(`[hermit] Heartbeat: armed by the routine load (every ${every})`);
    }
  }
  if (hasRoutines) {
    console.log('[hermit] Bootstrap: /hermitd:hermit-routines load queued');
  }
  if (autoSession) {
    console.log(`[hermit] Bootstrap: ${bootSkill} queued`);
  }

  console.log('[hermit] Mode: always-on (session stays open between tasks)');
  console.log(`[hermit] Attach: hermitd attach  (or: tmux -u attach -t ${sessionName})`);
  console.log('[hermit] Stop: hermitd stop');
}

export {
  CONFIG_PATH,
  STATE_DIR,
  RUNTIME_JSON,
  RUNTIME_TMP,
  LIFECYCLE_LOCK,
  PROFILE_LEVELS,
  CHANNEL_PLUGINS,
  loadConfig,
  applyAlwaysOnDoctorSchedule,
  markAlwaysOn,
  checkForUpgrade,
  checkPrerequisites,
  isContainer,
  writeRuntimeJson,
  readRuntimeJson,
  readRuntimeState,
  checkStaleRuntime,
  clearShutdownStampsOnBoot,
  stampFreshSessionOnBoot,
  writeBootId,
  clearWatchRegistry,
  acquireLifecycleLock,
  fetchRegisteredMarketplaces,
  iterChannelConfigs,
  getEnabledChannels,
  resolveStateDir,
  buildClaudeCommand,
  peerName,
  readShippedPrompt,
  renderLaunchOverlay,
  seedWorkspaceTrust,
  seedChromeOnboarding,
  seedFullscreenOffer,
  clearChannelFailureCache,
  resolveHermitEnv,
  writeSettingsEnv,
  applyVoiceRender,
  shlexQuote,
  shlexJoin,
  main,
};

if (import.meta.main) {
  // Help returns before anything is read, locked or booted.
  if (process.argv.slice(2).some(isHelp)) {
    printUsage(['hermitd-start [--resume [<session-id>]]   start the agent in tmux; --resume continues the last conversation',
      'hermitd-start --no-tmux   run it in this terminal']);
    process.exit(0);
  }
  await main();
}
