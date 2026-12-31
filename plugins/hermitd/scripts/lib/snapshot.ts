// The private copy of an agent's files, state and secrets included. It stays on this machine,
// outside the agent's folder and outside Git. A file that did not change is linked to the
// previous copy, so a week of copies costs little more than one.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_STATE_RE, LEFTOVER_DIRS, STATE, WORKTREES, claudeFiles, ownPaths } from './backup';
import { memoryLocation, transcriptPathKey } from './cc-compat';
import { copyLog } from './channel-log';
import { TOKEN_FILENAME } from './setup-token';
import { utcISOStamp } from './time';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// A full disk stops every agent on the host.
const MIN_FREE_BYTES = 2 * 1024 ** 3;
// The agent's own files are small, and matter most when the disk is in trouble.
export const MIN_FREE_FOR_OWN = 256 * 1024 ** 2;
const LARGE_BYTES = 100 * 1024 ** 2;
const NAME_RE = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
const TMP_PREFIX = '.tmp-';
// Checkouts, downloads and installs: each can be fetched again.
const SKIP_NAMES = new Set(['.git', ...LEFTOVER_DIRS]);
const SKIP_PATHS = new Set([WORKTREES, '.claude.local/nemo-speech', '.claude.local/whisper.cpp']);

/** `tooLarge`: work files left out for their size. `lowDisk`: only the agent's own files fit. */
export type SnapshotResult = { at: string; skipped: string[]; tooLarge: string[]; lowDisk: boolean } | { error: string };

interface Entry { src: string; rel: string; stat: fs.Stats; own: boolean }

export function snapshotsDir(configDir: string, root: string): string {
  // The key alone is the same for `a-b` and `a_b`, and a copy holds secrets.
  return `${mirrorDir(configDir, root)}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
}

/** Makes `snapshotsDir`, for its owner only. */
export function privateDir(configDir: string, root: string): string {
  const dir = snapshotsDir(configDir, root);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(dir), 0o700);
  fs.chmodSync(dir, 0o700);
  // For a config folder inside the agent's own repository.
  fs.writeFileSync(path.join(path.dirname(dir), '.gitignore'), '*\n');
  return dir;
}

/** Where the backup's removed mirror mode kept its repository. */
export function mirrorDir(configDir: string, root: string): string {
  return path.join(configDir, 'hermit-backups', transcriptPathKey(root));
}

/** The dated copies in `dir`, oldest first. Anything else in there is not ours. */
function copies(dir: string): string[] {
  try { return fs.readdirSync(dir).filter(name => NAME_RE.test(name)).sort(); } catch { return []; }
}

export function latestSnapshot(configDir: string, root: string): string | null {
  const dir = snapshotsDir(configDir, root);
  const name = copies(dir).at(-1);
  return name ? path.join(dir, name) : null;
}

/** Why a path is not in the backup file. */
export type LeftOutReason = 'can_be_installed_again' | 'helper_checkout' | 'git_history' | 'own_repository' | 'over_100_mb'
  | 'not_a_file' | 'broken_link' | 'claude_sign_in' | 'claude_transcripts' | 'nightly_copies' | 'git_in_another_folder' | 'git_borrows_objects';
export interface LeftOut { path: string; reason: LeftOutReason }

/** Real folders and files in the backup file, also when the agent has a link there: a restore changes what is in them. */
export const NEVER_LINKS = ['.hermit', '.hermit/config.json', '.claude', STATE, '.hermit/bin', '.hermit/memory-mirror', '.hermit/memory-mirror/memory', '.hermit/claude-settings.json', '.claude/settings.local.json'];

/** What a Claude Code config folder may not put in the file, by name, or null when `dir` is not one. An agent can hold more than the one it uses. */
function claudeConfigFiles(dir: string, names: string[]): Map<string, LeftOutReason> | null {
  const signIn = names.filter(name => name === '.credentials.json' || name === TOKEN_FILENAME || CLAUDE_STATE_RE.test(name));
  const chats = names.filter(name => name === 'projects' || name === 'history.jsonl');
  // Another program can have a `.credentials.json` too.
  if (!signIn.length || (!chats.length && path.basename(dir) !== '.claude')) return null;
  return new Map<string, LeftOutReason>([...signIn.map(name => [name, 'claude_sign_in'] as const), ...chats.map(name => [name, 'claude_transcripts'] as const),
    ['backups', 'claude_sign_in'], ['hermit-backups', 'nightly_copies']]);
}

/** Collects entries under an agent's folder. `file` is for the backup file: it follows NEVER_LINKS and says what it leaves out. */
function walker(root: string, configDir: string, file: boolean) {
  // An agent folder can hold the config folder itself, or a link to it, so both sides are real paths.
  const realConfig = fs.existsSync(configDir) ? fs.realpathSync(configDir) : path.resolve(configDir);
  const skipFiles = new Map<string, LeftOutReason>([
    [path.join(realConfig, 'hermit-backups'), 'nightly_copies'], [path.join(realConfig, '.credentials.json'), 'claude_sign_in'],
  ]);
  if (file) {
    skipFiles.set(path.join(realConfig, TOKEN_FILENAME), 'claude_sign_in');
    // From the config folder too: a linked `.claude` can lead to one outside the agent's folder.
    for (const base of [root, path.dirname(realConfig)]) {
      for (const [rel, reason] of Object.entries(claudeFiles(base))) {
        skipFiles.set(path.join(base, rel), reason === 'claude-state' ? 'claude_sign_in' : 'claude_transcripts');
      }
    }
  }
  const names = fs.readdirSync(root);
  let memory = 'claude-memory';
  while (names.includes(memory)) memory += '-copy';
  const entries: Entry[] = [];
  const skipped: string[] = [];
  const leftOut: LeftOut[] = [];

  /** `all`: a Git folder, where a branch can have the name of a cache. */
  const walk = (from: string, rel: string, own: boolean, all = false) => {
    const leave = (reason: LeftOutReason) => { leftOut.push({ path: rel, reason }); };
    const base = path.basename(rel);
    if (all ? base.endsWith('.lock') : SKIP_NAMES.has(base) || SKIP_PATHS.has(rel)) {
      if (!all) leave(base === '.git' ? 'git_history' : rel === WORKTREES ? 'helper_checkout' : 'can_be_installed_again');
      return;
    }
    // The agent's own folders can be links elsewhere, and so can the state folder.
    const follow = rel === STATE || (own && !rel.includes('/')) || (file && NEVER_LINKS.includes(rel));
    try {
      const src = follow ? fs.realpathSync(from) : from;
      const secret = skipFiles.get(src);
      if (secret) { leave(secret); return; }
      const stat = fs.lstatSync(src);
      if (stat.isDirectory()) {
        const names = fs.readdirSync(src);
        // A project the agent works on has its own history.
        if (!own && names.includes('.git')) { leave('own_repository'); return; }
        entries.push({ src, rel, stat, own });
        for (const [name, reason] of (file && !all && claudeConfigFiles(src, names)) || []) skipFiles.set(path.join(src, name), reason);
        for (const name of names) walk(path.join(src, name), `${rel}/${name}`, own, all);
      } else if (!own && stat.isFile() && stat.size > LARGE_BYTES) leave('over_100_mb');
      else if (stat.isFile() || stat.isSymbolicLink()) entries.push({ src, rel, stat, own });
      else leave('not_a_file');
    } catch (e: any) {
      if (file && e?.code === 'ENOENT' && fs.lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) {
        // Kept as it is, unless a restore needs a real file or folder there.
        if (rel === memory || NEVER_LINKS.includes(rel)) leave('broken_link');
        else entries.push({ src: from, rel, stat: fs.lstatSync(from), own });
        return;
      }
      // A file can go away while the agent runs. A name that is not UTF-8 lost bytes in decoding, so it looks gone.
      if (e?.code !== 'ENOENT' || rel.includes('\uFFFD')) skipped.push(rel);
    }
  };

  const known = [...ownPaths(root), 'CLAUDE.local.md', '.claude.local', ...names.filter(name => /^\.env(?:\..+)?$/.test(name))];
  return {
    entries, skipped, leftOut, walk, memory,
    walkKnown: () => { for (const rel of known) walk(path.join(root, rel), rel, true); },
    walkRest: () => { for (const rel of names.filter(name => !known.includes(name))) walk(path.join(root, rel), rel, false); },
  };
}

function freeBytesIn(dir: string): number {
  const disk = fs.statfsSync(dir);
  return disk.bavail * disk.bsize;
}

/** Copies one file or link, with its time and mode. */
function copyEntry({ src, stat }: Entry, dest: string): void {
  if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dest); return; }
  fs.copyFileSync(src, dest, fs.constants.COPYFILE_FICLONE);
  fs.utimesSync(dest, stat.atime, stat.mtime);
  fs.chmodSync(dest, stat.mode & 0o777);
}

export function takeSnapshot(
  root: string, configDir: string, { whole = false, now = new Date(), freeBytes }: { whole?: boolean; now?: Date; freeBytes?: number } = {},
): SnapshotResult {
  const dir = snapshotsDir(configDir, root);
  let tmp: string | null = null;
  try {
    const { skipped, leftOut, walk, memory, walkKnown, walkRest, entries: found } = walker(root, configDir, false);
    let entries = found;
    walkKnown();
    const location = memoryLocation(path.join(root, '.hermit'), configDir);
    // A folder inside the agent's own can be in the copy already.
    if (location.kind === 'default' || (location.kind === 'agent' && !entries.some(({ src }) => src === location.dir))) {
      walk(location.dir, memory, true);
    }
    if (whole) walkRest();
    const tooLarge = leftOut.filter(({ reason }) => reason === 'over_100_mb').map(({ path: rel }) => rel);

    privateDir(configDir, root);
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(TMP_PREFIX)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }

    const previous = latestSnapshot(configDir, root);
    // Folders the previous copy holds itself: under a link in it are live files, never to be shared.
    const held = new Set(['.']);
    const unchanged = new Set(entries.filter(({ rel, stat }) => {
      if (!previous || !held.has(path.dirname(rel))) return false;
      try {
        if (stat.isDirectory() && fs.lstatSync(path.join(previous, rel)).isDirectory()) held.add(rel);
        if (!stat.isFile()) return false;
        const old = fs.lstatSync(path.join(previous, rel));
        return old.isFile() && old.size === stat.size && Math.trunc(old.mtimeMs) === Math.trunc(stat.mtimeMs)
          && (old.mode & 0o777) === (stat.mode & 0o777);
      } catch { return false; }
    }));
    const needed = () => entries.reduce((sum, e) => sum + (e.stat.isFile() && !unchanged.has(e) ? e.stat.size : 0), 0);
    const free = freeBytes ?? freeBytesIn(dir);
    const lowDisk = free - needed() < MIN_FREE_BYTES;
    if (lowDisk) {
      entries = entries.filter(e => e.own);
      if (free - needed() < MIN_FREE_FOR_OWN) return { error: 'low_disk' };
    }

    // Two runs within one second: the earlier copy may be the only one from before a change.
    const nameOf = (stamp: string) => stamp.replace(/[-:]/g, '');
    let at = utcISOStamp(now);
    for (let n = 1; fs.existsSync(path.join(dir, nameOf(at))); n++) at = utcISOStamp(new Date(now.getTime() + n * 1000));
    const name = nameOf(at);
    tmp = path.join(dir, TMP_PREFIX + name);
    fs.mkdirSync(tmp, { mode: 0o700 });
    for (const entry of entries) {
      const dest = path.join(tmp, entry.rel);
      if (entry.stat.isDirectory()) { fs.mkdirSync(dest, { recursive: true, mode: 0o700 }); continue; }
      if (unchanged.has(entry)) {
        try { fs.linkSync(path.join(previous!, entry.rel), dest); continue; } catch { /* no links on this disk: copy */ }
      }
      try {
        copyEntry(entry, dest);
      } catch (e: any) {
        if (e?.code === 'ENOSPC') throw e;
        if (e?.code !== 'ENOENT') skipped.push(entry.rel);
      }
    }
    fs.renameSync(tmp, path.join(dir, name));

    const cutoff = now.getTime() - KEEP_MS;
    // An older copy may be the only one with what this one could not read or had no room for.
    for (const old of skipped.length || (whole && lowDisk) ? [] : copies(dir).slice(0, -1)) {
      if (Date.parse(old.replace(NAME_RE, '$1-$2-$3T$4:$5:$6Z')) < cutoff) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    }
    return { at, skipped, tooLarge, lowDisk };
  } catch (e: any) {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    return { error: String(e?.message ?? e) };
  }
}

/**
 * Where the memory of a collected agent is: `path` in the copy, or null when it is not there.
 * `in_place`: Claude Code uses that same folder of the agent, so a restore leaves it there.
 */
export interface CollectedMemory { path: string | null; in_place: boolean; where: 'default' | 'agent' | 'outside' | 'shared'; dir: string | null }
export interface Collected {
  /** Each folder and file copied, and each link, which is listed and not copied. */
  folders: { path: string; mode: number }[]; files: { path: string; mode: number }[]; links: { path: string; target: string }[];
  leftOut: LeftOut[]; memory: CollectedMemory; git: boolean; vanished: number;
}

/** Copies the whole agent into the empty folder `into`, for the backup file. Throws rather than leave out what it could not read. */
export function collectAgent(root: string, configDir: string, into: string): Collected {
  const { entries, skipped, leftOut, walk, memory: name, walkKnown, walkRest } = walker(root, configDir, true);
  walkKnown();
  walkRest();
  const isFolder = (rel: string) => entries.some(entry => entry.rel === rel && entry.stat.isDirectory());

  // Git goes in whole, or not at all: half of it cannot be used.
  const gitAt = leftOut.findIndex(({ path: rel }) => rel === '.git');
  const gitDir = path.join(root, '.git');
  let git = false;
  if (gitAt >= 0) {
    leftOut.splice(gitAt, 1);
    if (!fs.statSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) leftOut.push({ path: '.git', reason: 'git_in_another_folder' });
    else if (fs.existsSync(path.join(gitDir, 'objects/info/alternates'))) leftOut.push({ path: '.git', reason: 'git_borrows_objects' });
    else { walk(gitDir, '.git', true, true); git = true; }
  }

  const location = memoryLocation(path.join(root, '.hermit'), configDir);
  const { dir } = location;
  let memory: CollectedMemory = { path: null, in_place: false, where: location.kind === 'unknown' ? 'shared' : location.kind, dir };
  if (dir) {
    // By its written path: a folder in the agent's own can be, or be under, a link elsewhere.
    let inside: string | undefined;
    for (let folder = dir; !inside && folder !== path.dirname(folder); folder = path.dirname(folder)) {
      if (fs.existsSync(folder) && fs.realpathSync(folder) === fs.realpathSync(root)) inside = path.relative(folder, dir);
    }
    if (inside && isFolder(inside)) memory = { path: inside, in_place: true, where: 'agent', dir };
    else if (inside || location.kind === 'default') {
      walk(dir, name, true);
      memory = { path: isFolder(name) ? name : null, in_place: false, where: inside ? 'agent' : 'default', dir };
    }
  }

  if (skipped.length) throw new Error(`unreadable: ${skipped.slice(0, 20).join(', ')}`);
  // Room for this copy and for the file made from it.
  const size = entries.reduce((sum, { stat }) => sum + (stat.isFile() ? stat.size : 0), 0);
  if (freeBytesIn(into) - 2 * size < MIN_FREE_FOR_OWN) throw new Error('low_disk');

  const out: Collected = { folders: [], files: [], links: [], leftOut, memory, git, vanished: 0 };
  const log = `${STATE}/channel-log.sqlite`;
  for (const entry of entries) {
    const { rel, stat } = entry;
    const dest = path.join(into, rel);
    if (rel === `${log}-wal` || rel === `${log}-shm`) continue;
    try {
      if (stat.isDirectory()) {
        fs.mkdirSync(dest, { mode: 0o700 });
        out.folders.push({ path: rel, mode: stat.mode & 0o777 });
      } else if (stat.isSymbolicLink()) out.links.push({ path: rel, target: fs.readlinkSync(entry.src) });
      else {
        if (rel === log) copyLog(path.join(root, '.hermit'), dest);
        else copyEntry(entry, dest);
        out.files.push({ path: rel, mode: stat.mode & 0o777 });
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e?.code === 'ENOSPC' ? new Error('low_disk') : new Error(`unreadable: ${rel}`);
      out.vanished++;
    }
  }
  return out;
}
