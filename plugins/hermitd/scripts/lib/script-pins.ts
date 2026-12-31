// Script pins: the reviewed text of every script the agent runs unattended from config.
//
// A routine gate (`routines[].precheck`), a channel `send_script`, a script chat command
// (`chat_commands.<name>.script`), a doctor check (`doctor.checks[].script`), the lab's transcription engine (`.hermit/transcribe`), a watch (`monitors[]`, its command with the
// script it starts, lib/watch-text.ts) and an agent mod (`.claude/mods/<name>`, pinned as its whole folder, lib/mod-bundle.ts) run with no model and no permission check in the loop, so the
// only review their text gets is when it is saved. A pin records the hash of the text that was reviewed: through the classifier
// when `script-save` carried it in a Bash call, through a headless review when the file
// changed by any other route (lib/script-review.ts), or by `script-save approve`
// from someone who may change scripts. A gate whose file no longer matches its pin does not run
// until the new text is reviewed; a send script falls back to its approved text.
//
// State, all under `.hermit/state/`:
//   script-pins.json              { "<project-relative path>" | "watch:<id>": PinEntry }
//   script-pins/<sha256>          the pinned texts, checked against their name on every read
//   script-review-tickets/<key>   one review in flight per item; `script-save review-commit` needs it
//
// The settings gate refuses recognized writes to the pins file and the tickets, and the
// auto-mode policy covers other routes (docs/security.md § Script pins).

import { accessPolicy } from './access';
import { chatCommands } from './chat-commands';
import { projectSendScript } from './channel-config';
import fs from 'node:fs';
import path from 'node:path';

import { sha256 } from './hash';
import { acquireLockWithWait, releaseLock } from './lockfile';
import { writeFileAtomic } from './md-write';
import { listedMods, modKey, modNameOf, parseBundle, readModBundle, writeModFolder } from './mod-bundle';
import { resolveGate } from './routines/gate';
import { readConfigOrNull } from './config-read';
import { isWatchKey, watchKey, watchText } from './watch-text';

type Json = any;

export type PinKind = 'gate' | 'send' | 'mod' | 'command' | 'check' | 'skill' | 'watch';
const PIN_KINDS = new Set<PinKind>(['gate', 'send', 'mod', 'command', 'check', 'skill', 'watch']);

export type PinEntry = {
  /** The approved text's hash; empty while no text was ever approved. */
  hash: string;
  kind: PinKind;
  saved_at: string;
  /** The pin this one replaced, for `restore`. */
  previous?: string;
  /** A send script's reviewed text, waiting to replace `hash` once its notice went out. */
  staged?: string;
  /** Texts a review refused. They stay held until restored or approved. */
  blocked?: string[];
  /** The last review started for a text that differs from the pin, so one that ended with no verdict waits before the next. */
  retry?: { hash: string; at: string };
};

export type Pins = Record<string, PinEntry>;

/** pinned: the file is the reviewed text. changed: it is not and was never refused. */
export type PinState = 'pinned' | 'changed' | 'blocked' | 'unpinned' | 'missing';

const BLOCKED_KEEP = 10;

const stateDir = (hermitDir: string) => path.join(hermitDir, 'state');
const pinsFile = (hermitDir: string) => path.join(stateDir(hermitDir), 'script-pins.json');
const textDir = (hermitDir: string) => path.join(stateDir(hermitDir), 'script-pins');
const ticketFile = (hermitDir: string, key: string) => path.join(stateDir(hermitDir), 'script-review-tickets', `${hashText(key).slice(0, 16)}.json`);

export const hashText = (text: string | Buffer): string => sha256(text);

/** Heredoc bodies always end in a newline; a file may not. Compared with this on both sides. */
export function sameScript(a: string, b: string): boolean {
  const norm = (t: string) => (t.endsWith('\n') ? t : t + '\n');
  return norm(a) === norm(b);
}

export function readPins(hermitDir: string): Pins {
  try {
    const raw = JSON.parse(fs.readFileSync(pinsFile(hermitDir), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

/** Read-modify-write of the pins file under its own lock. */
export function updatePins<T>(hermitDir: string, mutate: (pins: Pins) => T): T {
  fs.mkdirSync(stateDir(hermitDir), { recursive: true });
  const lock = pinsFile(hermitDir) + '.lock';
  if (!acquireLockWithWait(lock, 5000)) throw new Error('pins_locked');
  try {
    const exists = fs.existsSync(pinsFile(hermitDir));
    const pins = readPins(hermitDir);
    const before = JSON.stringify(pins);
    const result = mutate(pins);
    // An unchanged store is not rewritten, so a held script costs one read a poll; a missing one is created.
    if (!exists || JSON.stringify(pins) !== before) {
      writeFileAtomic(pinsFile(hermitDir), JSON.stringify(pins, null, 2) + '\n');
      pruneTexts(hermitDir, pins);
    }
    return result;
  } finally {
    releaseLock(lock);
  }
}

/** The project root's real path, which pin keys are relative to. */
function realRoot(hermitDir: string): string {
  const root = path.dirname(path.resolve(hermitDir));
  try { return fs.realpathSync(root); } catch { return root; }
}

/**
 * The pin key for a configured script path: project-relative, symlinks resolved, so two
 * spellings of one file share a pin. Null when it leaves the project.
 */
export function pinKey(hermitDir: string, configured: string): string | null {
  const root = realRoot(hermitDir);
  const abs = path.resolve(root, configured.trim());
  let real = abs;
  try { real = fs.realpathSync(abs); } catch {
    try { real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { /* keep abs */ }
  }
  const rel = path.relative(root, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

const pinAbs = (hermitDir: string, key: string) => path.join(realRoot(hermitDir), key);

/** A script's text; a watch's is its command as config has it, with the script it starts; an agent mod's (`.claude/mods/<name>`) is its folder as a bundle (lib/mod-bundle.ts). */
export function readScript(hermitDir: string, key: string): string | null {
  if (modNameOf(key)) return readModBundle(pinAbs(hermitDir, key));
  if (isWatchKey(key)) {
    const watch = watchOf(readConfigOrNull(hermitDir), key);
    return watch ? watchText(hermitDir, watch.command) : null;
  }
  try { return fs.readFileSync(pinAbs(hermitDir, key), 'utf8'); } catch { return null; }
}

/** The watches config names well enough to run. */
export const watchEntries = (config: Json): { id: string; command: string; enabled?: boolean }[] =>
  (Array.isArray(config?.monitors) ? config.monitors : []).filter((entry: Json) => typeof entry?.id === 'string' && typeof entry.command === 'string');

/** The watch a key names. Of two with one id, the monitor runs the last that is on. */
export function watchOf(config: Json, key: string): { id: string; command: string } | undefined {
  const named = watchEntries(config).filter(entry => watchKey(entry.id) === key);
  return named.findLast(entry => entry.enabled === true) ?? named.at(-1);
}

export function pinState(hermitDir: string, key: string, pins: Pins = readPins(hermitDir), text = readScript(hermitDir, key)): { state: PinState; hash: string | null; entry: PinEntry | null } {
  const entry = pins[key] ?? null;
  if (text === null) return { state: 'missing', hash: null, entry };
  const hash = hashText(text);
  if (!entry) return { state: 'unpinned', hash, entry };
  if (entry.hash === hash) return { state: 'pinned', hash, entry };
  if (entry.blocked?.includes(hash)) return { state: 'blocked', hash, entry };
  return { state: 'changed', hash, entry };
}

function storeText(hermitDir: string, text: string): string {
  const hash = hashText(text);
  const file = path.join(textDir(hermitDir), hash);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(textDir(hermitDir), { recursive: true });
    writeFileAtomic(file, text, 0o600);
  }
  return hash;
}

/** A pinned text, or null when it is missing or no longer matches its name. */
export function storedText(hermitDir: string, hash: string | undefined): string | null {
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  try {
    const text = fs.readFileSync(path.join(textDir(hermitDir), hash), 'utf8');
    return hashText(text) === hash ? text : null;
  } catch {
    return null;
  }
}

function pruneTexts(hermitDir: string, pins: Pins): void {
  const keep = new Set<string>();
  for (const entry of Object.values(pins)) for (const h of [entry.hash, entry.previous, entry.staged]) if (h) keep.add(h);
  let names: string[];
  try { names = fs.readdirSync(textDir(hermitDir)); } catch { return; }
  for (const name of names) {
    if (!keep.has(name)) { try { fs.rmSync(path.join(textDir(hermitDir), name)); } catch { /* next prune */ } }
  }
}

/**
 * Pin `text` for `key`. `stage` holds a send script's new text beside the current one
 * until `promoteStaged`, so the notice about the change still goes out the approved way.
 */
export function commitPin(hermitDir: string, key: string, text: string, kind: PinKind, opts: { stage?: boolean } = {}): string {
  return updatePins(hermitDir, pins => {
    // Stored under the lock: another save prunes every text that no pin names yet.
    const hash = storeText(hermitDir, text);
    const prior = pins[key];
    const entry: PinEntry = prior ? { ...prior, kind } : { hash, kind, saved_at: '' };
    if (prior?.blocked) entry.blocked = prior.blocked.filter(h => h !== hash);
    if (!entry.blocked?.length) delete entry.blocked;
    if (opts.stage && prior?.hash && prior.hash !== hash) entry.staged = hash;
    else {
      if (prior?.hash && prior.hash !== hash) entry.previous = prior.hash;
      entry.hash = hash;
      delete entry.staged;
    }
    entry.saved_at = new Date().toISOString();
    pins[key] = entry;
    return hash;
  });
}

export function promoteStaged(hermitDir: string, key: string): void {
  updatePins(hermitDir, pins => {
    const entry = pins[key];
    if (!entry?.staged) return;
    if (entry.staged !== entry.hash) entry.previous = entry.hash;
    entry.hash = entry.staged;
    delete entry.staged;
  });
}

const placeholder = (kind: PinKind): PinEntry => ({ hash: '', kind, saved_at: '' });

export function recordBlocked(hermitDir: string, key: string, kind: PinKind, hash: string): void {
  updatePins(hermitDir, pins => {
    const entry = pins[key] ??= placeholder(kind);
    entry.blocked = [...(entry.blocked ?? []).filter(h => h !== hash), hash].slice(-BLOCKED_KEEP);
  });
}

/** A text that got no verdict is reviewed again at most this often. */
export const REVIEW_RETRY_MS = 60 * 60 * 1000;

/** Whether the last review of `hash` started under an hour ago. */
export const reviewedLately = (entry: PinEntry | null, hash: string | null, now: Date): boolean =>
  entry?.retry?.hash === hash && now.getTime() - Date.parse(entry!.retry!.at) < REVIEW_RETRY_MS;

/**
 * Record a review of `hash` starting now and open its ticket, which lasts `ticketMs` (0 opens none). False while the
 * last one of that text started under an hour ago, and while any review of this item is running.
 */
export function takeReview(hermitDir: string, key: string, kind: PinKind, hash: string, now: Date, ticketMs: number): boolean {
  return updatePins(hermitDir, pins => {
    const entry = pins[key] ??= placeholder(kind);
    if (reviewedLately(entry, hash, now) || readTicket(hermitDir, key)) return false;
    entry.retry = { hash, at: now.toISOString() };
    if (ticketMs) writeTicket(hermitDir, { path: key, hash, kind, expires_at: new Date(now.getTime() + ticketMs).toISOString() });
    return true;
  });
}

/** Write a script file, executable, without leaving a partial one behind. */
export function writeScript(hermitDir: string, key: string, text: string): void {
  const abs = pinAbs(hermitDir, key);
  const mod = modNameOf(key);
  if (mod) {
    const parsed = parseBundle(text, mod);
    if ('error' in parsed) throw new Error(`invalid_bundle:${parsed.error}`);
    writeModFolder(abs, parsed.files);
    return;
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeFileAtomic(abs, text, 0o755, { enforceMode: true });
}

/**
 * Undo, one step: a file that differs from its pin goes back to the pinned text; a file
 * that matches goes back to the pin before it, which becomes the pin.
 */
export function restorePin(hermitDir: string, key: string): { status: 'restored'; to: 'approved' | 'previous' } | { status: 'refused'; reason: string } {
  if (isWatchKey(key)) return { status: 'refused', reason: 'watch_has_no_restore' };
  const { state, entry } = pinState(hermitDir, key);
  if (!entry) return { status: 'refused', reason: 'not_pinned' };
  if (state !== 'pinned') {
    const text = storedText(hermitDir, entry.hash);
    if (text === null) return { status: 'refused', reason: 'approved_text_missing' };
    writeScript(hermitDir, key, text);
    // A staged send script is the text being undone: promoting it later would bring it back.
    updatePins(hermitDir, pins => { if (pins[key]) delete pins[key].staged; });
    return { status: 'restored', to: 'approved' };
  }
  const text = storedText(hermitDir, entry.previous);
  if (text === null) return { status: 'refused', reason: 'nothing_to_restore' };
  writeScript(hermitDir, key, text);
  updatePins(hermitDir, pins => {
    const e = pins[key];
    const current = e.hash;
    e.hash = e.previous!;
    e.previous = current;
    delete e.staged;
  });
  return { status: 'restored', to: 'previous' };
}

/** A review in flight. `failed` names why `review-commit` rejected the run's save. */
export type ReviewTicket = { path: string; hash: string; kind: PinKind; expires_at: string; failed?: string };

export function writeTicket(hermitDir: string, ticket: ReviewTicket): void {
  const file = ticketFile(hermitDir, ticket.path);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(ticket) + '\n', 0o600);
}

export function readTicket(hermitDir: string, key: string, now = new Date()): ReviewTicket | null {
  try {
    const t: Json = JSON.parse(fs.readFileSync(ticketFile(hermitDir, key), 'utf8'));
    if (t?.path !== key || typeof t?.hash !== 'string' || !PIN_KINDS.has(t.kind)) return null;
    return Date.parse(t.expires_at) > now.getTime() ? t : null;
  } catch {
    return null;
  }
}

export function clearTicket(hermitDir: string, key: string): void {
  try { fs.rmSync(ticketFile(hermitDir, key)); } catch { /* already gone */ }
}

/** The `doctor.checks` entries that name a script; config validation reports the rest. */
export function doctorChecks(config: Json): Json[] {
  const checks = config?.doctor?.checks;
  return Array.isArray(checks) ? checks.filter(c => typeof c?.script === 'string' && c.script.trim()) : [];
}

/** Every configured gate, send, command, doctor check and lab skill script, the lab's transcription engine, every watch and every listed agent mod, by pin key. */
export function configuredScripts(config: Json, hermitDir: string): Map<string, PinKind> {
  const out = new Map<string, PinKind>();
  const projectRoot = path.dirname(path.resolve(hermitDir));
  for (const r of Array.isArray(config.routines) ? config.routines : []) {
    if (r?.precheck === undefined || resolveGate(r.precheck, projectRoot).kind !== 'script') continue;
    const key = pinKey(hermitDir, String(r.precheck));
    if (key) out.set(key, 'gate');
  }
  for (const ch of Object.values(config.channels ?? {}) as Json[]) {
    const script = projectSendScript(ch);
    if (!script) continue;
    const key = pinKey(hermitDir, script);
    if (key && !out.has(key)) out.set(key, 'send');
  }
  for (const entry of Object.values(chatCommands(config))) {
    if (typeof entry?.script !== 'string' || !entry.script.trim()) continue;
    const key = pinKey(hermitDir, entry.script);
    if (key && !out.has(key)) out.set(key, 'command');
  }
  for (const check of doctorChecks(config)) {
    const key = pinKey(hermitDir, check.script);
    if (key && !out.has(key)) out.set(key, 'check');
  }
  if (fs.existsSync(path.join(hermitDir, 'transcribe'))) {
    const key = pinKey(hermitDir, path.resolve(hermitDir, 'transcribe'));
    if (key && !out.has(key)) out.set(key, 'check');
  }
  for (const script of Object.keys(accessPolicy(config).skill_actions)) {
    const key = pinKey(hermitDir, script);
    if (key && !out.has(key)) out.set(key, 'skill');
  }
  for (const watch of watchEntries(config)) out.set(watchKey(watch.id), 'watch');
  for (const name of listedMods(projectRoot)) if (!out.has(modKey(name))) out.set(modKey(name), 'mod');
  return out;
}

/**
 * An agent from before script pins has no pins file: its configured scripts are the ones
 * the operator approved under the earlier prompt, so they are pinned as they are, once.
 * Hatch seeds an empty file, so a new agent never takes this path. Returns what it pinned.
 */
export function adoptConfiguredScripts(hermitDir: string, config: () => Json): string[] {
  if (fs.existsSync(pinsFile(hermitDir))) return [];
  return pinConfiguredScripts(hermitDir, config()).pinned;
}

/** Pin every configured script on disk that has no approved text yet (`script-save pin-existing`), or `only` one kind. */
export function pinConfiguredScripts(hermitDir: string, config: Json, only?: PinKind): { pinned: string[]; missing: string[] } {
  const pinned: string[] = [];
  const missing: string[] = [];
  // Creates the store even when nothing is pinned, so adoption runs once.
  updatePins(hermitDir, () => undefined);
  for (const [key, kind] of configuredScripts(config, hermitDir)) {
    if (only && kind !== only) continue;
    const { state, entry } = pinState(hermitDir, key);
    if (state === 'missing') { missing.push(key); continue; }
    // A watch a review has looked at keeps what the review said.
    if (entry?.hash || (entry && kind === 'watch')) continue;
    commitPin(hermitDir, key, readScript(hermitDir, key)!, kind);
    pinned.push(key);
  }
  return { pinned, missing };
}
