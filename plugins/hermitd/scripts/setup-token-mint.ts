#!/usr/bin/env bun
/**
 * Drives `claude setup-token` to mint a fresh long-lived credential, with two
 * front doors over one state machine:
 *
 *   - terminal: the operator is at a shell (`hermitd-docker setup-token`), so
 *     the URL prints to stdout and the login code is read from stdin.
 *   - relay:    the agent asks in the chats the lab chose (`send.agent_login`) and
 *     reads the reply and the login code back from the channel log, only from
 *     someone who may sign it in (`agent_login`). No model in the loop: the
 *     watchdog spawns it when the login is dead, and `ask` when it is due.
 *
 * At a terminal the skill (/hermitd:relogin) drives the same machine one step at
 * a time via the stepwise verbs. The settings gate keeps those out of chat turns.
 *
 * Security shape: the one-time OAuth URL and the login code cross the channel;
 * the token never does. It goes tmux pane stream -> installToken() -> 0600 file,
 * and is never printed, logged, or returned to a caller. cleanupMint() destroys
 * both places it lands (the capture file and the tmux scrollback) on every exit
 * path, including aborts.
 *
 * Usage: bun scripts/setup-token-mint.ts <verb> [args]
 *   terminal                  attended end-to-end mint (stdin/stdout)
 *   relay [--renew]           ack-first channel-relayed mint; --renew before it has expired
 *   ask                       start `relay --renew` in the background, for the skill
 *   start                     begin a mint session
 *   await-url                 print the OAuth URL once it appears
 *   submit-code <code>        paste a login code into the running mint
 *   await-token-and-install   capture the token, install it, print the digest
 *   finish                    restart the session so the new token takes effect
 *   abort                     tear down a running mint
 *   probe [hermitDir]         doctor's expiry probe — one line: OK | EXPIRED |
 *                             EXPIRES:<iso8601> (see hermit-meta.json)
 *   stamp-auth-mode           record what this install already authenticates with
 *
 * The stepwise verbs print one JSON object; a failure is {"error":"<token>"} with
 * exit 1. `probe` keeps the expiry-probe protocol; `terminal` and `relay` are the
 * operator's and the watchdog's front doors, not skill verbs.
 *
 * Two auth modes over the same machine. In `token` mode the pane runs
 * `claude setup-token` and the scraped token is installed directly. In `login`
 * mode the pane runs `claude auth login --claudeai` against a STAGING
 * CLAUDE_CONFIG_DIR: this script never writes the live `.credentials.json`,
 * because the resident session refreshes that file roughly every 8h and would
 * silently undo a renewal written underneath it. Instead the staged credential
 * is left in place with a pointer at `state/pending-credential.json`, and the
 * watchdog moves it into position inside its own kill→verify→start boundary,
 * where nothing else is running to race it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  AuthMode,
  defaultConfigDir,
  detectAuthModeFromVolume,
  envAuthPresent,
  fileLoginUsable,
  installToken,
  isPlausibleToken,
  loginStatus,
  mintCaptureFilePath,
  mintSessionName,
  readTokenRecord,
  resolveAuthMode,
  signInSwitchesAccount,
  tokenModeActive,
} from './lib/setup-token';
import { sendToChannel, targetOf } from './lib/channel-send';
import { clearLoginNeeded, loginChats, loginReplies, readLoginNeeded, writeLoginNeeded } from './lib/agent-login';
import { tmuxSessionAlive } from './lib/tmux';
import { projectPane } from './lib/project-env';
import { readSettledConfig } from './lib/config-read';
import { homeRoute } from './lib/access';
import { LOCKED, loadMessages, friendlyDate } from './lib/messages';
import { readRuntimeJson } from './lib/runtime';
import { flagValue, exitError, printJson, snakeToken } from './lib/cli';
import { writeFileAtomic } from './lib/md-write';
import { requestRestart } from './lib/request-restart';

const HERMIT_DIR = process.env.HERMIT_DIR || '.hermit';
const MINT_SESSION = mintSessionName();
const CAPTURE_FILE = mintCaptureFilePath();
const PANE_ENV_FILE = `${CAPTURE_FILE}.env`;
const MARKER_FILE = path.join(HERMIT_DIR, 'state', 'reauth-relay.json');
/** Where a relayed claude.ai sign-in lands until the watchdog commits it. */
const LOGIN_STAGING_DIR = path.join(defaultConfigDir(), '.hermit-login-staging');
/** Carries no secret — just where the staged credential is and when it got there. */
const PENDING_CREDENTIAL_FILE = path.join(HERMIT_DIR, 'state', 'pending-credential.json');
/**
 * Written when the relay's own send fails. The watchdog honours it for 24h, which
 * is what stops a hermit with no channel (or a dead one) from respawning a relay
 * nobody can answer on every tick.
 */
const RELAY_UNREACHABLE_FILE = path.join(HERMIT_DIR, 'state', 'relay-unreachable.json');

// A tmux pane hard-wraps its output, and both artifacts we scrape are long: the
// OAuth URL (~250 chars) and the minted token (~110). A wrapped token would be
// silently truncated by the extractor and installed as garbage, taking the
// hermit dark with no obvious cause — so the mint pane is created far wider
// than either can be. This width is load-bearing, not cosmetic.
const MINT_COLS = 400;
const MINT_ROWS = 50;

const URL_TIMEOUT_MS = 90_000;
const TOKEN_TIMEOUT_MS = 180_000;
const ACK_TIMEOUT_MS = 24 * 3600_000;
const CODE_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 2_000;

const MINT_CONFIG: any = readSettledConfig(HERMIT_DIR);
const MESSAGES = loadMessages(HERMIT_DIR, MINT_CONFIG.language);

// Which credential this run mints. Resolved from config + volume at process start;
// `terminal`/`relay` accept `--target login|token` to override it for one run, which
// is how `hermitd-docker login` switches a hermit that is currently on a token.
let AUTH_TARGET: AuthMode = resolveAuthMode(MINT_CONFIG, defaultConfigDir());

// ---------- pane-stream parsing (shapes confirmed live against CC 2.1.216) ----------

const OSC8_TARGET_RE = /\x1b\]8;;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
const PLAIN_URL_RE = /https:\/\/[^\s\x07"'<>]+/g;
const TOKEN_RE = /sk-ant-[A-Za-z0-9_-]{20,}/g;

/**
 * The OAuth URL from a pipe-pane stream.
 *
 * The visible pane text is hard-wrapped and elided mid-URL, so scraping what a
 * human sees yields a broken link — capture-pane is unusable here even with -J
 * (confirmed live). The complete URL survives as the OSC-8 hyperlink target,
 * which is why this reads the escape sequence rather than the rendered text.
 * Longest candidate wins, so a truncated visible copy can never outrank it.
 */
export function extractUrl(stream: string): string | null {
  const candidates: string[] = [];
  for (const m of stream.matchAll(OSC8_TARGET_RE)) candidates.push(m[1]);
  for (const m of Bun.stripANSI(stream).matchAll(PLAIN_URL_RE)) candidates.push(m[0]);

  const oauth = candidates
    .map((u) => u.trim().replace(/[)\],.]+$/, ''))
    .filter((u) => u.includes('oauth'));
  if (oauth.length === 0) return null;
  return oauth.sort((a, b) => b.length - a.length)[0];
}

/** The minted token, or null. Last match wins — the token is the final thing printed. */
export function extractToken(stream: string): string | null {
  const matches = [...Bun.stripANSI(stream).matchAll(TOKEN_RE)].map((m) => m[0]);
  for (let i = matches.length - 1; i >= 0; i--) {
    if (isPlausibleToken(matches[i])) return matches[i];
  }
  return null;
}

/** First inbound channel message after `sinceIso` that looks like an ack. */
export function findAck(rows: { text: string }[]): boolean {
  return rows.some((r) => /\breauth\b/i.test(r.text || ''));
}

/**
 * First inbound message after `sinceIso` that looks like a login code. The code
 * is an opaque string the operator pastes, so this takes the first non-ack
 * message and trims it rather than pattern-matching a format that may change.
 */
export function findCode(rows: { text: string }[]): string | null {
  for (const r of rows) {
    const t = (r.text || '').trim();
    if (!t || /\breauth\b/i.test(t)) continue;
    if (t.split(/\s+/).length > 3) continue; // prose, not a pasted code
    return t;
  }
  return null;
}

// ---------- tmux mint session ----------

function tmux(args: string[], env = process.env): { status: number; stdout: string } {
  const r = spawnSync('tmux', args, { encoding: 'utf-8', timeout: 10_000, env });
  return { status: r.status ?? 1, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
}

function mintSessionAlive(): boolean {
  return tmuxSessionAlive(MINT_SESSION);
}

function readStream(): string {
  try {
    return fs.readFileSync(CAPTURE_FILE, 'utf8');
  } catch {
    return '';
  }
}

export function readMarker(): any | null {
  try {
    return JSON.parse(fs.readFileSync(MARKER_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** `asked`: the chats the request reached, which `ask` waits for. */
function writeMarker(stage: string, mode: string, asked?: string[]): void {
  try {
    fs.mkdirSync(path.dirname(MARKER_FILE), { recursive: true });
    const existing = readMarker();
    fs.writeFileSync(
      MARKER_FILE,
      JSON.stringify(
        {
          pid: process.pid,
          mode,
          stage,
          started_at: existing?.started_at ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...((asked ??= existing?.pid === process.pid ? existing.asked : undefined) && { asked }),
        },
        null,
        2
      ) + '\n'
    );
  } catch {}
}

function clearMarker(): void {
  try {
    fs.unlinkSync(MARKER_FILE);
  } catch {}
}

/** Single-quote a path for the shell command `pipe-pane` runs. */
function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Create the capture file fresh, refusing to follow anything already at that
 * path. The path is predictable and lives in a world-writable tmpdir, and
 * pipe-pane appends to it through a shell redirect — which would happily follow
 * a pre-planted symlink and hand the minted token to whoever planted it.
 * O_CREAT|O_EXCL ('wx') does not follow symlinks, so it fails loudly instead.
 */
function createCaptureFile(): void {
  fs.rmSync(CAPTURE_FILE, { force: true });
  fs.closeSync(fs.openSync(CAPTURE_FILE, 'wx', 0o600));
  fs.chmodSync(CAPTURE_FILE, 0o600);
}

/**
 * A fresh 0700 staging dir for a claude.ai sign-in. Emptied first: a half-finished
 * earlier attempt could otherwise leave a stub `.credentials.json` that the success
 * poll would have to distinguish from the real thing.
 */
function resetLoginStaging(): void {
  fs.rmSync(LOGIN_STAGING_DIR, { recursive: true, force: true });
  fs.mkdirSync(LOGIN_STAGING_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(LOGIN_STAGING_DIR, 0o700);
}

/** Throw away a staged sign-in and the pointer at it. Safe when neither exists. */
function discardStagedLogin(): void {
  fs.rmSync(LOGIN_STAGING_DIR, { recursive: true, force: true });
  try {
    fs.unlinkSync(PENDING_CREDENTIAL_FILE);
  } catch {}
}

export function readPendingCredential(): { staged_dir: string; staged_at: string } | null {
  try {
    const p = JSON.parse(fs.readFileSync(PENDING_CREDENTIAL_FILE, 'utf8'));
    return typeof p?.staged_dir === 'string' ? p : null;
  } catch {
    return null;
  }
}

/**
 * The pane command for a mode. Login mode points the CLI at the staging dir and
 * never at the live one — that redirection is the whole reason a renewal cannot be
 * clobbered by the resident session's own 8-hourly refresh.
 *
 * Takes its inputs rather than reading module state so the shape can be asserted
 * without starting tmux.
 */
export function mintCommand(mode: AuthMode, stagingDir: string): string {
  return mode === 'login'
    ? `CLAUDE_CONFIG_DIR=${shQuote(stagingDir)} claude auth login --claudeai; sleep 20`
    : 'claude setup-token; sleep 20';
}

/** Whether this process started a sign-in, so its cleanup never touches one made elsewhere. */
let minted = false;

/** Start the sign-in in a wide detached pane, streaming to a 0600 capture file. */
function startMint(mode: string): void {
  cleanupMint();
  minted = true;
  createCaptureFile();
  if (AUTH_TARGET === 'login') resetLoginStaging();

  const pane = projectPane(process.cwd(), PANE_ENV_FILE, AUTH_TARGET);
  const command = mintCommand(AUTH_TARGET, LOGIN_STAGING_DIR);
  // Linger briefly after the CLI exits so the token stays streamable even if the
  // poller is between ticks when the process ends.
  const r = tmux([
    'new-session', '-d', '-s', MINT_SESSION,
    '-x', String(MINT_COLS), '-y', String(MINT_ROWS),
    pane.prefix ? `exec sh -c ${shQuote(pane.prefix + command)}` : command,
  ], pane.env);
  if (r.status !== 0) {
    fs.rmSync(PANE_ENV_FILE, { force: true });
    throw new Error('failed to start mint session');
  }
  tmux(['pipe-pane', '-o', '-t', MINT_SESSION, `cat >> ${shQuote(CAPTURE_FILE)}`]);
  writeMarker('started', mode);
}

/**
 * Paste a login code into the mint pane (text then Enter — bracketed-paste bug).
 *
 * `-l --` is load-bearing: without it tmux parses the code as a key sequence, so
 * a code that happens to start with `-` is read as an option (the send fails
 * silently and the flow times out on a link already burned), and one that
 * matches a key name is sent as that key rather than as text.
 */
function submitCode(code: string): void {
  tmux(['send-keys', '-l', '-t', MINT_SESSION, '--', code]);
  Bun.sleepSync(500);
  tmux(['send-keys', '-t', MINT_SESSION, 'Enter']);
}

/**
 * Destroy every copy of the token: the capture file and the pane scrollback it
 * was printed into. Safe to call when nothing is running.
 */
export function killMintPane(): void {
  tmux(['kill-session', '-t', MINT_SESSION]);
  for (const file of [CAPTURE_FILE, PANE_ENV_FILE]) {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

/**
 * Full teardown: the pane, plus any staged sign-in and the pointer at it. This is
 * the abort/failure path. A login-mode SUCCESS calls killMintPane() instead,
 * because the staged credential has to outlive this process — the watchdog is what
 * moves it into place.
 */
export function cleanupMint(): void {
  killMintPane();
  discardStagedLogin();
}

async function waitFor<T>(
  probe: () => T | null,
  timeoutMs: number,
  onTick?: () => void
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const got = probe();
    if (got !== null && got !== undefined) return got;
    onTick?.();
    await Bun.sleep(POLL_MS);
  }
  return null;
}

// ---------- operator I/O adapters ----------

/** notify() reports delivery: an unreachable operator must stop the flow, not stall it. */
type OperatorIO = {
  notify(text: string): Promise<boolean>;
  awaitAck(sinceIso: string): Promise<boolean>;
  awaitCode(sinceIso: string): Promise<string | null>;
};

const terminalIO: OperatorIO = {
  async notify(text) {
    console.log(text);
    return true;
  },
  async awaitAck() {
    return true; // the operator is already here
  },
  async awaitCode() {
    process.stdout.write('Paste the login code (or press Enter to skip): ');
    for await (const line of console) return line.trim() || null;
    return null;
  },
};

/**
 * The chats this run asked in. Once somebody replies, it is their chat alone: the link goes there and the code comes
 * from there. A login code pasted anywhere else, or by anyone who may not sign the agent in, is never taken.
 */
let askedIn: string[] = [];
/** An expired login that someone signed in elsewhere, such as on the host, needs no reply any more. */
let expiredAt: string | null = null;
const signedInElsewhere = () => expiredAt !== null && readLoginNeeded(HERMIT_DIR)?.since !== expiredAt;

/** `sensitive` keeps the sign-in link out of the searchable channel log. */
const tell = async (chats: string[], text: string): Promise<string[]> => {
  const reached: string[] = [];
  for (const key of chats) if ((await sendToChannel(HERMIT_DIR, text, { target: targetOf(key), sensitive: true })).ok) reached.push(key);
  return reached;
};

const channelIO: OperatorIO = {
  async notify(text) {
    const reached = await tell(askedIn, text);
    if (reached.length) askedIn = reached;
    return reached.length > 0;
  },
  async awaitAck(sinceIso) {
    const chat = await waitFor(
      () => signedInElsewhere() ? '' : loginReplies(HERMIT_DIR, sinceIso, askedIn).find(row => findAck([row]))?.chat ?? null,
      ACK_TIMEOUT_MS
    );
    if (chat) askedIn = [chat];
    return !!chat;
  },
  async awaitCode(sinceIso) {
    return await waitFor(() => findCode(loginReplies(HERMIT_DIR, sinceIso, askedIn)), CODE_TIMEOUT_MS);
  },
};

/** The home chat hears once per expiry that the agent is off: no link, no reason, and no claim that anyone was told. */
async function tellHome(): Promise<void> {
  const needed = readLoginNeeded(HERMIT_DIR);
  const home = homeRoute(MINT_CONFIG)?.to;
  if (!needed || needed.home_told || !home || askedIn.includes(home)) return;
  if ((await tell([home], MESSAGES.t('agent_offline'))).length) writeLoginNeeded(HERMIT_DIR, { ...needed, home_told: true });
}

// ---------- the shared flow ----------

/** `renew`: the login still works, so nobody is told the agent is off and a failed ask holds nothing back. */
async function runMintFlow(io: OperatorIO, mode: string, requireAck: boolean, renew = false): Promise<number> {
  const startedAt = new Date().toISOString();

  if (requireAck) {
    writeMarker('awaiting-ack', mode);
    const since = renew ? null : readLoginNeeded(HERMIT_DIR)?.since ?? startedAt;
    askedIn = loginChats(HERMIT_DIR);
    if (since) writeLoginNeeded(HERMIT_DIR, { home_told: false, ...readLoginNeeded(HERMIT_DIR), since, waits_on: 'host' });
    expiredAt = since;
    const reached = await io.notify(MESSAGES.t(renew ? 'mint_renew_prompt' : 'mint_ack_prompt', { keyword: LOCKED.keyword }));
    if (reached) writeMarker('awaiting-ack', mode, askedIn);
    if (since && reached) writeLoginNeeded(HERMIT_DIR, { ...readLoginNeeded(HERMIT_DIR)!, waits_on: 'chat' });
    if (since) await tellHome();
    // No way to reach the operator means no way to finish: bail now rather than
    // minting a link nobody will see and then waiting on a reply that can't come.
    if (!reached) {
      clearMarker();
      // No chat was chosen, or none could be reached: the login waits on the host. Stamping
      // it is what keeps the watchdog from respawning this same relay on its next tick.
      if (!renew) writeRelayUnreachable();
      return fail(askedIn.length ? 'operator_unreachable' : 'waits_on_host');
    }
    const acked = await io.awaitAck(startedAt);
    if (!acked) {
      clearMarker();
      return fail('no_ack');
    }
  }

  writeMarker('minting', mode);
  startMint(mode);

  const url = await waitFor(() => extractUrl(readStream()), URL_TIMEOUT_MS);
  if (!url) return abortMint('no_sign_in_link');

  writeMarker('awaiting-code', mode);
  await io.notify(MESSAGES.t('mint_open_link', { url }));
  // The code window opens only once the link is out. Anchoring it earlier (at
  // the ack) would let ordinary chatter between "reauth" and the link — an "ok",
  // a "sure" — be picked up as the login code and pasted into the pane, failing
  // the mint on a one-time link that is now burned.
  const linkAt = new Date().toISOString();

  // In login mode success is a file appearing in the staging dir, not a token on the
  // pane: `claude auth login` prints no credential. Everything else — the 15s
  // browser-completed grace window, then ask for a code — is the same in both modes.
  const captured = () =>
    AUTH_TARGET === 'login'
      ? fileLoginUsable(LOGIN_STAGING_DIR)
        ? 'staged'
        : null
      : extractToken(readStream());

  let got = await waitFor(captured, 15_000);
  if (!got) {
    const code = await io.awaitCode(linkAt);
    if (code) submitCode(code);
    got = await waitFor(captured, TOKEN_TIMEOUT_MS);
  }

  if (!got) {
    cleanupMint();
    clearMarker();
    await io.notify(MESSAGES.t('mint_failed'));
    return fail(AUTH_TARGET === 'login' ? 'no_sign_in_captured' : 'no_token_captured');
  }

  // Drop the marker on success too, not just on failure: it is the "a renewal is
  // in flight" flag that the /relogin preflight and the watchdog both read, and
  // leaving it behind makes the next renewal look already-running.
  if (AUTH_TARGET === 'login') {
    const { expiresAt, accountChanged } = writePendingCredential();
    clearLoginNeeded(HERMIT_DIR);
    // killMintPane, not cleanupMint: the staged credential and its pointer have to
    // survive until the watchdog commits them inside the restart boundary.
    killMintPane();
    clearMarker();
    // Always confirm: the operator just pasted a code and is waiting to hear that it
    // landed. Only the renewal date is conditional — an undated credential gets the
    // dateless phrasing rather than silence.
    await io.notify(
      expiresAt
        ? MESSAGES.t('mint_signed_in', { date: friendlyDate(MESSAGES, expiresAt) })
        : MESSAGES.t('mint_signed_in_undated'),
    );
    const helpers = accountChanged ? liveHelpers() : [];
    if (accountChanged) await io.notify(MESSAGES.t('mint_account_changed'));
    if (helpers.length) await io.notify(MESSAGES.t('mint_helpers_stall', { helpers: helpers.join(', ') }));
    console.log(JSON.stringify({ ok: true, expires_at: expiresAt }));
    return 0;
  }

  const record = installToken(HERMIT_DIR, defaultConfigDir(), got);
  writeAuthMode('token');
  clearLoginNeeded(HERMIT_DIR);
  cleanupMint();
  clearMarker();

  await io.notify(MESSAGES.t('mint_signed_in', { date: friendlyDate(MESSAGES, record.expires_at) }));
  console.log(JSON.stringify({ ok: true, expires_at: record.expires_at }));
  return 0;
}

/**
 * Point at the staged sign-in and report when it lapses. The ISO string is derived
 * here rather than by the caller so an undated credential surfaces as null — the
 * operator-facing date formatter renders an invalid date as "in about a year",
 * which on a ~30-day login would be a lie the operator acts on.
 */
function writePendingCredential(): { expiresAt: string | null; accountChanged: boolean } {
  const { expiresAt } = loginStatus(LOGIN_STAGING_DIR);
  // Decided while both identities are on disk: the watchdog commit overwrites the live one.
  const accountChanged = signInSwitchesAccount(LOGIN_STAGING_DIR);
  fs.mkdirSync(path.dirname(PENDING_CREDENTIAL_FILE), { recursive: true });
  // Atomic: the watchdog reads this file from another process on its own schedule,
  // so a torn read would look like "no credential pending" and skip the commit.
  writeFileAtomic(
    PENDING_CREDENTIAL_FILE,
    JSON.stringify({ staged_dir: LOGIN_STAGING_DIR, staged_at: new Date().toISOString(), account_changed: accountChanged }, null, 2) + '\n',
  );
  return { expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(), accountChanged };
}

/** Background helpers running on the agent's own config folder, by name. Unreadable reads as none. */
function liveHelpers(): string[] {
  const listed = spawnSync('claude', ['agents', '--json'], { encoding: 'utf8' });
  try {
    if (listed.status !== 0) return [];
    return (JSON.parse(listed.stdout) as { id?: string | null; name?: string }[])
      .filter(row => row.id).map(row => row.name ?? row.id!);
  } catch {
    return [];
  }
}

function writeRelayUnreachable(): void {
  try {
    fs.mkdirSync(path.dirname(RELAY_UNREACHABLE_FILE), { recursive: true });
    writeFileAtomic(
      RELAY_UNREACHABLE_FILE,
      JSON.stringify({ at: new Date().toISOString() }, null, 2) + '\n',
    );
  } catch {}
}

/**
 * Record which credential this hermit now runs on. Routed through settings-edit's
 * CLI rather than an fs write: that is where the validation and the audit ledger
 * live, and the module exports only pure helpers.
 */
function writeAuthMode(value: 'login' | 'token', hermitDir: string = HERMIT_DIR): void {
  spawnSync(
    process.execPath,
    [
      path.join(import.meta.dir, 'settings-edit.ts'),
      path.join(hermitDir, 'config.json'),
      'set',
      'auth_mode',
      value,
    ],
    { stdio: 'ignore', env: { ...process.env, AGENT_DIR: path.resolve(hermitDir) } },
  );
}

function fail(token: string): number {
  printJson({ error: token });
  return 1;
}

/** Give up: tear down the mint, drop the marker, report the failure. */
function abortMint(reason: string): number {
  cleanupMint();
  clearMarker();
  return fail(reason);
}

// ---------- verbs ----------

/**
 * Where the stamp should look for credentials. The session's own `config_dir`
 * (stamped into runtime.json by startup-context.ts) carries a value set in user or
 * managed settings, which this process cannot observe any other way — the same
 * reason the watchdog adopts it before any auth decision.
 */
function stampConfigDir(): string {
  const runtime = readRuntimeJson(path.join(HERMIT_DIR, 'state'));
  if (typeof runtime?.config_dir === 'string' && runtime.config_dir) return runtime.config_dir;
  return defaultConfigDir();
}

async function main(): Promise<void> {
  const verb = process.argv[2] ?? '';
  let code = 0;

  // `--target login|token` overrides the resolved mode for this run only — nothing
  // is written to config until a credential actually exists.
  // `flagValue` reports a trailing `--target` (no value) as undefined, which would
  // silently fall through to the resolved mode — so the flag's presence decides
  // whether a value is required, not whether one was found.
  const target = process.argv.includes('--target') ? (flagValue(process.argv, '--target') ?? '') : undefined;
  if (target === 'login' || target === 'token') AUTH_TARGET = target;
  else if (target !== undefined) exitError('invalid_target');

  // One staged sign-in at a time. Starting a second would reset the staging dir out
  // from under a credential the watchdog has already been told to commit.
  if (verb === 'start' || verb === 'terminal' || verb === 'relay') {
    if (readPendingCredential()) exitError('credential_pending');
  }

  switch (verb) {
    case 'terminal':
      code = await runMintFlow(terminalIO, 'terminal', false);
      break;

    case 'relay': {
      // clearMarker() unconditionally: runMintFlow already drops the marker on
      // both its own exits, and a throw would otherwise leave one behind that
      // the watchdog reads as a relay still in flight.
      let succeeded = false;
      try {
        code = await runMintFlow(channelIO, 'relay', true, process.argv.includes('--renew'));
        succeeded = code === 0;
        if (succeeded) requestRestart(HERMIT_DIR, 'reauth');
      } finally {
        // A successful login-mode run deliberately leaves the staged credential and
        // its pointer behind for the watchdog. Only a failure gets the full teardown.
        if (succeeded) killMintPane();
        else if (minted) cleanupMint();
        clearMarker();
      }
      break;
    }

    // The skill's way in from anywhere but a terminal: the script asks, reads the reply and finishes on its own.
    case 'ask': {
      if (readPendingCredential()) exitError('credential_pending');
      if (AUTH_TARGET === 'external') exitError('external_credential');
      if (readMarker()) { printJson({ status: 'in_progress' }); break; }
      if (!loginChats(HERMIT_DIR).length) { printJson({ status: 'host_only' }); break; }
      const relay = spawn(process.execPath, [import.meta.path, 'relay', '--renew', '--target', AUTH_TARGET], { detached: true, stdio: 'ignore' });
      relay.unref();
      let ended = false;
      relay.on('exit', () => { ended = true; }).on('error', () => { ended = true; });
      // The caller tells people the request went out, so it hears that only once a chat has it. The relay ends by itself when none does.
      let asked: string[] | undefined;
      while (!asked && !ended) {
        await Bun.sleep(100);
        const marker = readMarker();
        if (marker?.pid === relay.pid) asked = marker.asked;
      }
      printJson(asked ? { status: 'asked', chats: asked } : { status: 'not_delivered' });
      break;
    }

    case 'start':
      startMint('skill');
      console.log(JSON.stringify({ ok: true, stage: 'started' }));
      break;

    case 'await-url': {
      const url = await waitFor(() => extractUrl(readStream()), URL_TIMEOUT_MS);
      if (!url) {
        code = abortMint('no_sign_in_link');
      } else {
        writeMarker('awaiting-code', 'skill');
        console.log(JSON.stringify({ ok: true, url }));
      }
      break;
    }

    case 'submit-code': {
      const value = process.argv[3];
      if (!value) {
        code = fail('usage');
      } else if (!mintSessionAlive()) {
        code = fail('no_mint_in_progress');
      } else {
        submitCode(value);
        printJson({ ok: true, stage: 'code_submitted' });
      }
      break;
    }

    case 'await-token-and-install': {
      if (AUTH_TARGET === 'login') {
        const staged = await waitFor(
          () => (fileLoginUsable(LOGIN_STAGING_DIR) ? true : null),
          TOKEN_TIMEOUT_MS,
        );
        if (!staged) {
          code = abortMint('no_sign_in_captured');
        } else {
          const { expiresAt, accountChanged } = writePendingCredential();
          clearLoginNeeded(HERMIT_DIR);
          killMintPane();
          clearMarker();
          console.log(JSON.stringify({
            ok: true, expires_at: expiresAt, account_changed: accountChanged,
            ...(accountChanged ? { live_helpers: liveHelpers() } : {}),
          }));
        }
        break;
      }
      const token = await waitFor(() => extractToken(readStream()), TOKEN_TIMEOUT_MS);
      if (!token) {
        code = abortMint('no_token_captured');
      } else {
        const record = installToken(HERMIT_DIR, defaultConfigDir(), token);
        writeAuthMode('token');
        clearLoginNeeded(HERMIT_DIR);
        cleanupMint();
        clearMarker();
        console.log(JSON.stringify({ ok: true, expires_at: record.expires_at }));
      }
      break;
    }

    case 'abort':
      cleanupMint();
      clearMarker();
      console.log(JSON.stringify({ ok: true, stage: 'aborted' }));
      break;

    // Final step of the proactive (/relogin) path. A verb rather than the skill
    // shelling out to the watchdog directly, so the whole flow stays inside one
    // sealed permission entry — a skill that runs over a channel can't afford a
    // command that prompts, since an unanswerable prompt is a denial.
    case 'finish':
      if (requestRestart(HERMIT_DIR, 'reauth')) printJson({ ok: true, stage: 'restarting' });
      else code = fail('watchdog_missing');
      break;

    case 'status': {
      // token_mode keys on the credential itself, not the expiry record — a
      // leftover record on a hermit that no longer uses token auth must not
      // report as token mode. Same definition the watchdog and entrypoint use.
      // Kept alongside auth_mode because `hermitd-docker login` parses it.
      const record = readTokenRecord(HERMIT_DIR);
      const loginExpiry = AUTH_TARGET === 'login' ? loginStatus().expiresAt : null;
      const stage: string | undefined = readMarker()?.stage;
      console.log(
        JSON.stringify({
          ok: true,
          auth_mode: AUTH_TARGET,
          token_mode: tokenModeActive(defaultConfigDir()),
          expires_at:
            AUTH_TARGET === 'login'
              ? loginExpiry === null
                ? null
                : new Date(loginExpiry).toISOString()
              : (record?.expires_at ?? null),
          pending: readPendingCredential() !== null,
          in_progress: stage ? snakeToken(stage) : null,
        })
      );
      break;
    }

    case 'probe': {
      // Expiry probe for core's own setup-token credential, declared in
      // .claude-plugin/hermit-meta.json and run by doctor's credential-expiry
      // check. Protocol (doctor-check.ts runExpiryProbe): exactly one line of
      // stdout — OK | EXPIRED | EXPIRES:<iso8601>.
      //
      // A hermit not using token auth has no record and prints OK: there is
      // nothing to check, which is materially different from "expired". Note
      // this never reads the token file itself — expiry lives in the record.
      //
      // Takes an optional dir positionally so the declared probe command can
      // stay argument-free while tests can point it at a fixture.
      //
      // One probe, both modes: which credential is live is a property of the
      // install, not of the declaration, so hermit-meta.json declares a single
      // `claude-subscription` entry and this branch decides what to measure.
      try {
        if (AUTH_TARGET === 'external') {
          // An env credential is nobody's to renew from here.
          console.log('OK');
        } else if (AUTH_TARGET === 'login') {
          const { state, expiresAt } = loginStatus();
          if (state === 'usable') {
            console.log(expiresAt === null ? 'OK' : `EXPIRES:${new Date(expiresAt).toISOString()}`);
          } else if (state === 'lapsed') {
            // Spent, absent or unreadable: the sign-in the hermit runs on is gone,
            // and it needs the same relogin the operator gets for an expired token.
            console.log('EXPIRED');
          } else {
            // No verdict is a probe failure, which doctor shows as a warning.
            code = fail('auth_status_unavailable');
          }
        } else {
          const record = readTokenRecord(process.argv[3] || HERMIT_DIR);
          console.log(record ? `EXPIRES:${record.expires_at}` : 'OK');
        }
      } catch {
        // Never let a probe failure read as a credential problem; doctor
        // reports an unparseable line as "probe failed" on its own.
        console.log('OK');
      }
      break;
    }

    // Stamps `auth_mode` on an install that predates the key, from what is
    // actually on the credential volume. Run by hermit-evolve; asks nothing, and
    // never overrides an operator's explicit choice.
    case 'stamp-auth-mode': {
      const configDir = stampConfigDir();
      if (envAuthPresent() || MINT_CONFIG.auth_mode === 'login' || MINT_CONFIG.auth_mode === 'token') {
        console.log(JSON.stringify({ ok: true, source: 'kept' }));
        break;
      }
      const detected = detectAuthModeFromVolume(configDir);
      if (!detected) {
        console.log(JSON.stringify({ ok: true, source: 'unresolved' }));
        break;
      }
      writeAuthMode(detected);
      console.log(JSON.stringify({ ok: true, auth_mode: detected, source: 'detected' }));
      break;
    }

    default:
      exitError();
  }

  process.exit(code);
}

if (import.meta.main) {
  main().catch((e) => {
    if (minted) cleanupMint();
    exitError(`mint_failed:${e instanceof Error ? e.message : e}`);
  });
}
