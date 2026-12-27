// The private copy of an agent's files, state and secrets included. It stays on this machine,
// outside the agent's folder and outside Git. A file that did not change is linked to the
// previous copy, so a week of copies costs little more than one.

import fs from 'node:fs';
import path from 'node:path';
import { WORKTREES, ownPaths } from './backup';
import { memoryDirFor, transcriptPathKey } from './cc-compat';
import { utcISOStamp } from './time';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// A full disk stops every agent on the host.
const MIN_FREE_BYTES = 2 * 1024 ** 3;
const NAME_RE = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
const TMP_PREFIX = '.tmp-';
// Checkouts, downloads and installs: each can be fetched again.
const SKIP_NAMES = new Set(['.git', 'node_modules']);
const SKIP_PATHS = new Set([WORKTREES, '.claude.local/nemo-speech', '.claude.local/whisper.cpp']);

export type SnapshotResult = { at: string; skipped: string[] } | { error: string };

interface Entry { src: string; rel: string; stat: fs.Stats }

export function snapshotsDir(configDir: string, root: string): string {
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
  root: string, configDir: string, { now = new Date(), freeBytes }: { now?: Date; freeBytes?: number } = {},
): SnapshotResult {
  const dir = snapshotsDir(configDir, root);
  // An agent folder can hold the config folder itself.
  const skipFiles = new Set([path.dirname(dir), path.join(configDir, '.credentials.json')].map(p => path.resolve(p)));
  const entries: Entry[] = [];
  const skipped: string[] = [];

  const walk = (src: string, rel: string, follow = false) => {
    if (SKIP_NAMES.has(path.basename(src)) || SKIP_PATHS.has(rel) || skipFiles.has(path.resolve(src))) return;
    try {
      const stat = follow ? fs.statSync(src) : fs.lstatSync(src);
      if (stat.isDirectory()) {
        const names = fs.readdirSync(src);
        entries.push({ src, rel, stat });
        for (const name of names) walk(path.join(src, name), `${rel}/${name}`);
      } else if (stat.isFile() || stat.isSymbolicLink()) entries.push({ src, rel, stat });
    } catch (e: any) {
      if (e?.code !== 'ENOENT') skipped.push(rel); // a file can go away while the agent runs
    }
  };

  let tmp: string | null = null;
  try {
    const envFiles = fs.readdirSync(root).filter(name => /^\.env(?:\..+)?$/.test(name));
    for (const rel of [...ownPaths(root), 'CLAUDE.local.md', '.claude.local', ...envFiles]) walk(path.join(root, rel), rel, true);
    walk(memoryDirFor(root, configDir), 'claude-memory', true);

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(dir), 0o700);
    fs.chmodSync(dir, 0o700);
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(TMP_PREFIX)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }

    const previous = latestSnapshot(configDir, root);
    const unchanged = new Set(entries.filter(({ rel, stat }) => {
      if (!previous || !stat.isFile()) return false;
      try {
        const old = fs.lstatSync(path.join(previous, rel));
        return old.isFile() && old.size === stat.size && Math.trunc(old.mtimeMs) === Math.trunc(stat.mtimeMs)
          && (old.mode & 0o777) === (stat.mode & 0o777);
      } catch { return false; }
    }));
    const needed = entries.reduce((sum, e) => sum + (e.stat.isFile() && !unchanged.has(e) ? e.stat.size : 0), 0);
    let free = freeBytes;
    if (free === undefined) {
      const disk = fs.statfsSync(dir);
      free = disk.bavail * disk.bsize;
    }
    if (free - needed < MIN_FREE_BYTES) return { error: 'low_disk' };

    const at = utcISOStamp(now);
    const name = at.replace(/[-:]/g, '');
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
    const target = path.join(dir, name);
    fs.rmSync(target, { recursive: true, force: true }); // two runs within one second
    fs.renameSync(tmp, target);

    const cutoff = now.getTime() - KEEP_MS;
    for (const old of copies(dir).slice(0, -1)) {
      if (Date.parse(old.replace(NAME_RE, '$1-$2-$3T$4:$5:$6Z')) < cutoff) fs.rmSync(path.join(dir, old), { recursive: true, force: true });
    }
    return { at, skipped };
  } catch (e: any) {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    return { error: String(e?.message ?? e) };
  }
}
