import fs from 'node:fs';
import path from 'node:path';
import { SECRET_NAME_RES } from './lib/backup';
import { hermitDir, resolvedMemoryDir } from './lib/cc-compat';
import { channelStateDirs } from './lib/channel-config';
import { exitError, failJson, printJson } from './lib/cli';
import { readSettledConfig } from './lib/config-read';
import { isGuest } from './lib/guest-marker';
import { sha256 } from './lib/hash';
import { checkWrite } from './lib/learned-skills';
import { scanCredentials, scanInjected, scanWith } from './lib/sanitize';

const MAX_ROWS = 75;
const MAX_FILES = 2_000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const LARGE_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
const CATEGORIES = new Set(['persona', 'instructions', 'user', 'memory', 'schedules', 'skills']);
const ROOT_FILES = new Map([
  ['MANIFEST.md', 'manifest'],
  ['HANDOVER.md', 'handover'],
  ['mcp.json', 'mcp'],
  ['channels.md', 'channels'],
]);
const LOCAL_MARKERS: [RegExp, string][] = [
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/, 'private_key'],
  [/\d{8,10}:[A-Za-z0-9_-]{35}/, 'bot_token'],
  [/(?:^|[^A-Za-z0-9])(?:key|token|secret|password)["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9_+./=-]{20,}/i, 'credential_assignment'],
];
const UTF8 = new TextDecoder('utf-8', { fatal: true });

type Flag = { path: string; reason: string };
type FileRow = { path: string; category: string; large: boolean; reason?: 'injection_marker' };
type Candidate = { path: string; kind: 'zip' | 'folder'; mtime: number };
type Refusal = 'outside_import_dir' | 'not_found' | 'empty' | 'too_big';

function refused(reason: Refusal) {
  return { status: 'refused', reason } as const;
}

function relativeInside(root: string, file: string): string | null {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    ? relative : null;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function bundleRoot(project: string, folder: string) {
  const imports = path.join(project, '.claude.local', 'imports');
  const relative = relativeInside(imports, folder);
  if (!relative) return refused('outside_import_dir');

  try {
    let current = fs.realpathSync(project);
    for (const part of ['.claude.local', 'imports', ...relative.split(path.sep)]) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) return refused('outside_import_dir');
      if (!stat.isDirectory()) return refused('not_found');
    }
    const root = fs.realpathSync(folder);
    const realImports = fs.realpathSync(imports);
    if (!relativeInside(realImports, root)) return refused('outside_import_dir');
    return { root };
  } catch (error) {
    if (missing(error)) return refused('not_found');
    throw error;
  }
}

function credentialReason(text: string): string | null {
  const known = scanCredentials(text);
  return known ? 'credential_marker' : scanWith(LOCAL_MARKERS, text);
}

function textContent(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try { return UTF8.decode(bytes); } catch { return null; }
}

function readFile(root: string, file: string, stat: fs.Stats): Buffer | 'outside' | 'changed' {
  try {
    const real = fs.realpathSync(file);
    if (!relativeInside(root, real)) return 'outside';

    // Bind the read to the inspected inode and size. Nonblocking open keeps
    // a file replaced by a FIFO from hanging the scan.
    const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) {
        return 'changed';
      }
      if (!relativeInside(root, fs.realpathSync(file))) return 'outside';
      const bytes = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const size = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!size) break;
        offset += size;
      }
      const after = fs.fstatSync(fd);
      return offset === stat.size && after.mtimeMs === current.mtimeMs && after.ctimeMs === current.ctimeMs
        ? bytes.subarray(0, offset) : 'changed';
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException)?.code === 'ELOOP') return 'changed';
    throw error;
  }
}

function manifestFields(content: string) {
  const header = content.split(/\r?\n/, 20).join('\n');
  const version = /^format:[ \t]*(\d+)[ \t]*$/im.exec(header)?.[1];
  const complete = /^complete:[ \t]*(yes|no)[ \t]*$/im.exec(header)?.[1]?.toLowerCase();
  return { format: version === undefined ? null : Number(version), complete: complete === undefined ? null : complete === 'yes' };
}

export function scanImport(dir: string, folder: string) {
  const bundle = bundleRoot(path.dirname(dir), path.resolve(folder));
  if ('status' in bundle) return bundle;
  const { root } = bundle;
  const hashes = new Map<string, string>();
  const categories = new Set<string>();
  const files: FileRow[] = [];
  const skipped: Flag[] = [];
  const secrets: Flag[] = [];
  const unknown: string[] = [];
  const skillRefusals: Flag[] = [];
  let fields: ReturnType<typeof manifestFields> = { format: null, complete: null };
  let fileCount = 0;
  let totalBytes = 0;
  let seen = false;

  function walk(directory: string, depth: number): Refusal | undefined {
    for (const name of fs.readdirSync(directory).sort()) {
      seen = true;
      const file = path.join(directory, name);
      const relative = path.relative(root, file).split(path.sep).join('/');
      const secretPath = credentialReason(relative);
      const stat = fs.lstatSync(file);

      if (stat.isFile()) {
        fileCount++;
        totalBytes += stat.size;
        if (fileCount > MAX_FILES || totalBytes > MAX_TOTAL_BYTES) return 'too_big';
      }

      if (secretPath) {
        secrets.push({ path: '[redacted]', reason: secretPath });
      } else if (SECRET_NAME_RES.some(pattern => pattern.test(name))) {
        secrets.push({ path: relative, reason: 'secret_filename' });
      } else if (depth > MAX_DEPTH) {
        skipped.push({ path: relative, reason: 'too_deep' });
      } else if (stat.isSymbolicLink()) {
        skipped.push({ path: relative, reason: 'symlink' });
      } else if (stat.isDirectory()) {
        const real = fs.realpathSync(file);
        if (!relativeInside(root, real) || real !== file) {
          skipped.push({ path: relative, reason: 'outside' });
        } else {
          const refusal = walk(file, depth + 1);
          if (refusal) return refusal;
        }
      } else if (!stat.isFile()) {
        skipped.push({ path: relative, reason: 'special_file' });
      } else if (stat.size > MAX_FILE_BYTES) {
        skipped.push({ path: relative, reason: 'too_large' });
      } else {
        inspect(file, relative, stat);
      }
    }
  }

  function inspect(file: string, relative: string, stat: fs.Stats) {
    const bytes = readFile(root, file, stat);
    if (typeof bytes === 'string') {
      skipped.push({ path: relative, reason: bytes });
      return;
    }
    const content = textContent(bytes);
    if (content === null) {
      skipped.push({ path: relative, reason: 'non_text' });
      return;
    }
    const secret = credentialReason(content);
    if (secret) {
      secrets.push({ path: relative, reason: secret });
      return;
    }

    const [top, skill, ...rest] = relative.split('/');
    const category = ROOT_FILES.get(relative)
      ?? (relative.includes('/') && CATEGORIES.has(top) ? top : 'unknown');
    if (relative === 'MANIFEST.md') fields = manifestFields(content);

    if (top === 'skills' && skill && rest.length && checkWrite(rest.join('/'), '', content)) {
      // The guard's error can include an author-supplied frontmatter key.
      skillRefusals.push({ path: relative, reason: 'skill_write_refused' });
    }
    hashes.set(relative, sha256(bytes));
    categories.add(category);
    if (category === 'unknown') unknown.push(relative);
    const row: FileRow = { path: relative, category, large: stat.size > LARGE_BYTES };
    if (scanInjected(content)) row.reason = 'injection_marker';
    files.push(row);
  }

  const refusal = walk(root, 1);
  if (refusal) return refused(refusal);
  if (!seen) return refused('empty');

  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  const categoryRows = [...categories].sort();
  // Skill files have their own refusal list, so the capped list shows everything else first.
  const fileRows = [...files.filter(row => row.category !== 'skills'), ...files.filter(row => row.category === 'skills')];
  return {
    status: 'ok',
    manifest: hashes.has('MANIFEST.md'),
    ...fields,
    digest: sha256(JSON.stringify([...hashes.keys()].sort().map(file => [file, hashes.get(file)]))),
    memory_dir: resolvedMemoryDir(dir),
    timezone: readSettledConfig(dir).timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    guest: !sessionId || isGuest(path.join(dir, 'state'), sessionId),
    categories: categoryRows.slice(0, MAX_ROWS),
    categories_truncated: categoryRows.length > MAX_ROWS,
    files: fileRows.slice(0, MAX_ROWS),
    files_truncated: files.length > MAX_ROWS,
    skipped: skipped.slice(0, MAX_ROWS),
    skipped_truncated: skipped.length > MAX_ROWS,
    secrets: secrets.slice(0, MAX_ROWS),
    secrets_truncated: secrets.length > MAX_ROWS,
    unknown: unknown.slice(0, MAX_ROWS),
    unknown_truncated: unknown.length > MAX_ROWS,
    skill_refusals: skillRefusals.slice(0, MAX_ROWS),
    skill_refusals_truncated: skillRefusals.length > MAX_ROWS,
  } as const;
}

function findCandidates(dir: string): Candidate[] {
  const candidates = new Map<string, Candidate>();
  function collect(directory: string, prefix: string) {
    try {
      for (const name of fs.readdirSync(directory)) {
        if (!name.startsWith(prefix) || credentialReason(name)) continue;
        const file = path.join(directory, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        const kind = stat?.isDirectory() ? 'folder' : stat?.isFile() && /\.zip$/i.test(name) ? 'zip' : null;
        if (kind && stat) candidates.set(file, { path: file, kind, mtime: stat.mtimeMs });
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  collect(path.dirname(dir), 'hermitd-import');
  for (const [channel, stateDir] of channelStateDirs(dir, readSettledConfig(dir))) {
    if (!/^[a-zA-Z0-9_-]+$/.test(channel)) continue;
    collect(path.join(stateDir, 'inbox'), '');
  }
  return [...candidates.values()].sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path)).slice(0, 5);
}

if (import.meta.main) {
  const [arg, ...rest] = process.argv.slice(2);
  if (!arg || rest.length) exitError();
  try {
    const dir = hermitDir();
    printJson(arg === '--find' ? { status: 'ok', candidates: findCandidates(dir) } : scanImport(dir, arg));
  } catch {
    failJson('import_scan_failed');
  }
}
