// The private copy of an agent's files, state and secrets included. It stays on this machine,
// outside the agent's folder and outside Git. A file that did not change is linked to the
// previous copy, so a week of copies costs little more than one.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_STATE_RE, LEFTOVER_DIRS, STATE, WORKTREES, ownPaths } from './backup';
import { memoryDirFor, transcriptPathKey } from './cc-compat';
import type { toolFiles } from './saved-tools';
import { utcISOStamp } from './time';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// A full disk stops every agent on the host.
const MIN_FREE_BYTES = 2 * 1024 ** 3;
// The agent's own files are small, and matter most when the disk is in trouble.
const MIN_FREE_FOR_OWN = 256 * 1024 ** 2;
const LARGE_BYTES = 100 * 1024 ** 2;
const NAME_RE = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
const TMP_PREFIX = '.tmp-';
// Where a copy has the entries of added tools. Git refuses it, also after a whole copy was put back.
const TOOLS = '.claude.local/claude-tools';
// Checkouts, downloads and installs: each can be fetched again.
const SKIP_NAMES = new Set(['.git', ...LEFTOVER_DIRS]);
const SKIP_PATHS = new Set([WORKTREES, '.claude.local/nemo-speech', '.claude.local/whisper.cpp', TOOLS]);

/** `tooLarge`: work files left out for their size. `lowDisk`: only the agent's own files fit. */
export type SnapshotResult = { at: string; skipped: string[]; tooLarge: string[]; lowDisk: boolean } | { error: string };

interface Entry { src: string; rel: string; stat: fs.Stats; own: boolean }

export function snapshotsDir(configDir: string, root: string): string {
  // The key alone is the same for `a-b` and `a_b`, and a copy holds secrets.
  return `${mirrorDir(configDir, root)}-${createHash('sha256').update(root).digest('hex').slice(0, 8)}`;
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

export function takeSnapshot(
  root: string, configDir: string, { whole = false, now = new Date(), freeBytes, tools }: { whole?: boolean; now?: Date; freeBytes?: number; tools?: ReturnType<typeof toolFiles> } = {},
): SnapshotResult {
  const dir = snapshotsDir(configDir, root);
  // An agent folder can hold the config folder itself, or a link to it, so both sides are real paths.
  const realConfig = fs.existsSync(configDir) ? fs.realpathSync(configDir) : path.resolve(configDir);
  const skipFiles = new Set(['hermit-backups', '.credentials.json'].map(name => path.join(realConfig, name)));
  let entries: Entry[] = [];
  const skipped: string[] = [];
  const tooLarge: string[] = [];

  const walk = (from: string, rel: string, own: boolean) => {
    if (SKIP_NAMES.has(path.basename(rel)) || CLAUDE_STATE_RE.test(path.basename(rel)) || SKIP_PATHS.has(rel)) return;
    // The agent's own folders can be links elsewhere, and so can the state folder.
    const follow = rel === STATE || (own && !rel.includes('/'));
    try {
      const src = follow ? fs.realpathSync(from) : from;
      if (skipFiles.has(src)) return;
      const stat = fs.lstatSync(src);
      if (stat.isDirectory()) {
        const names = fs.readdirSync(src);
        // A project the agent works on has its own history.
        if (!own && names.includes('.git')) return;
        entries.push({ src, rel, stat, own });
        for (const name of names) walk(path.join(src, name), `${rel}/${name}`, own);
      } else if (!own && stat.isFile() && stat.size > LARGE_BYTES) tooLarge.push(rel);
      else if (stat.isFile() || stat.isSymbolicLink()) entries.push({ src, rel, stat, own });
    } catch (e: any) {
      // A file can go away while the agent runs. A name that is not UTF-8 lost bytes in decoding, so it looks gone.
      if (e?.code !== 'ENOENT' || rel.includes('\uFFFD')) skipped.push(rel);
    }
  };

  let tmp: string | null = null;
  try {
    const names = fs.readdirSync(root);
    const known = [...ownPaths(root), 'CLAUDE.local.md', '.claude.local', ...names.filter(name => /^\.env(?:\..+)?$/.test(name))];
    for (const rel of known) walk(path.join(root, rel), rel, true);
    let memory = 'claude-memory';
    while (names.includes(memory)) memory += '-copy';
    walk(memoryDirFor(root, configDir), memory, true);
    for (const rel of whole ? names.filter(name => !known.includes(name)) : []) walk(path.join(root, rel), rel, false);

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(dir), 0o700);
    fs.chmodSync(dir, 0o700);
    // For a config folder inside the agent's own repository.
    fs.writeFileSync(path.join(path.dirname(dir), '.gitignore'), '*\n');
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
    let free = freeBytes;
    if (free === undefined) {
      const disk = fs.statfsSync(dir);
      free = disk.bavail * disk.bsize;
    }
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
        if (entry.stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(entry.src), dest); continue; }
        fs.copyFileSync(entry.src, dest, fs.constants.COPYFILE_FICLONE);
        fs.utimesSync(dest, entry.stat.atime, entry.stat.mtime);
        fs.chmodSync(dest, entry.stat.mode & 0o777);
      } catch (e: any) {
        if (e?.code === 'ENOSPC') throw e;
        if (e?.code !== 'ENOENT') skipped.push(entry.rel);
      }
    }
    if (tools) {
      const dest = path.join(tmp, TOOLS);
      fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
      for (const [id, body] of tools.files) fs.writeFileSync(path.join(dest, `${id}.json`), body, { mode: 0o600 });
      // A lost tool may be nowhere else by the time someone asks for it, so the newest copy always has it.
      // The agent's own folder has one only after a whole copy was put back.
      for (const from of [root, ...(previous ? [previous] : [])].map(dir => path.join(dir, TOOLS)).filter(dir => fs.existsSync(dir))) {
        for (const file of fs.readdirSync(from)) {
          const id = file.replace(/\.json$/, '');
          if (tools.files.has(id) || !tools.keep(id)) continue;
          fs.copyFileSync(path.join(from, file), path.join(dest, file));
          fs.chmodSync(path.join(dest, file), 0o600);
        }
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
