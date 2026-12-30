import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from './hash';
import { writeFileAtomic } from './md-write';
import { appendEvent, attemptDir, join, listAttempts, readReceipt, withLock } from './upgrade-attempt';
import { latestLedgerRows, readLedger, readRows, recordLedgerRow } from './upgrade-ledger';
import { OPERATOR_OWNED_FILES } from './upgrade-steps';

const REFRESH_MS = 30_000;
// The agent's instructions, under both names: an upgrade can hold steps from before and after the rename.
const INSTRUCTIONS = ['.hermit/INSTRUCTIONS.md', '.hermit/OPERATOR.md'];
const CONFIG = '.hermit/config.json';

type FileState = { hash: string; mode: number };
export type FileHashes = Record<string, FileState>;
type Capture = { state: FileState; bytes: Buffer };
/** `copy` holds the file as the step found it, null for a new file. */
export type UnlistedFile = { file: string; copy: string | null };

function checkedPath(root: string, file: string): string {
  const full = path.resolve(root, file);
  if (!file || path.isAbsolute(file) || !full.startsWith(root + path.sep) || path.relative(root, full) !== file) {
    throw new Error('unsafe_upgrade_path');
  }
  return full;
}

function ensureDirectories(root: string, file: string, mode = 0o700): void {
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error('unsafe_upgrade_path');
  let dir = root;
  for (const component of path.dirname(file).split(path.sep)) {
    if (component === '.') continue;
    dir = checkedPath(root, path.relative(root, path.join(dir, component)));
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) fs.mkdirSync(dir, { mode });
    else if (!info.isDirectory()) throw new Error('unsafe_upgrade_path');
  }
}

function capture(root: string, file: string): Capture | null {
  const full = checkedPath(root, file);
  const info = fs.lstatSync(full, { throwIfNoEntry: false });
  // A file whose path leaves the project through a symlinked folder is not captured.
  if (!info || !info.isFile() || fs.realpathSync(full) !== path.join(fs.realpathSync(root), file)) return null;
  const bytes = fs.readFileSync(full);
  return { bytes, state: { hash: sha256(bytes), mode: info.mode & 0o777 } };
}

function scan(root: string): Map<string, Capture> {
  const files = new Set(OPERATOR_OWNED_FILES.flatMap(pattern => pattern.includes('*')
    ? [...new Bun.Glob(pattern).scanSync({ cwd: root, dot: true, onlyFiles: true, followSymlinks: false })]
    : [pattern]));
  const captured = new Map<string, Capture>();
  for (const file of [...files].sort()) {
    const data = capture(root, file);
    if (data) captured.set(file, data);
  }
  return captured;
}

function readHashes(file: string): FileHashes | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as FileHashes; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function save(root: string, file: string, bytes: Buffer | string): void {
  const full = checkedPath(root, file);
  ensureDirectories(root, file);
  writeFileAtomic(full, bytes, 0o600, { enforceMode: true });
}

export function snapshotOperatorFiles(dir: string, id: string): string {
  const snapshot = path.join(attemptDir(dir, id), 'before');
  return withLock(dir, 'snapshot', () => {
    const folder = attemptDir(dir, id);
    const manifest = path.join(snapshot, 'manifest.json');
    let files = readHashes(manifest);
    if (!files) {
      files = {};
      for (const [file, data] of scan(path.dirname(dir))) {
        save(folder, path.join('before', file), data.bytes);
        files[file] = data.state;
      }
      save(folder, 'before/manifest.json', JSON.stringify(files) + '\n');
    }
    if (!readHashes(path.join(folder, 'hashes.json'))) save(folder, 'hashes.json', JSON.stringify(files) + '\n');
    return snapshot;
  }, { attemptId: id, refreshMs: REFRESH_MS });
}

function stateEqual(a: FileState | null, b: FileState | null): boolean {
  return a?.hash === b?.hash && a?.mode === b?.mode;
}

// One record for each run of a step: every recorded outcome adds a ledger row, so a record a crash left behind is not used again.
const stepFile = (dir: string, stepId: string) => path.join('steps',
  `${sha256(stepId).slice(0, 20)}-${readRows(dir).filter(row => row.step_id === stepId).length}.json`);

/** Records the operator's files as a step finds them, so it answers only for later changes. A step picked up again keeps its first record. */
export function startStep(dir: string, id: string, stepId: string, interrupted = false): void {
  withLock(dir, 'step_start', () => {
    snapshotOperatorFiles(dir, id);
    const folder = attemptDir(dir, id);
    const name = stepFile(dir, stepId);
    const held = readHashes(path.join(folder, name));
    // How the files were when a started step was picked up again: anyone may have changed them in between.
    if (held || interrupted) save(folder, name + '.found', JSON.stringify(Object.fromEntries([...scan(path.dirname(dir))].map(([file, data]) => [file, data.state]))) + '\n');
    if (held) return;
    // Named by content, so a retried step never replaces an earlier copy.
    const keep = (file: string, state: FileState, bytes: () => Buffer | undefined) => {
      const data = savedCopy(folder, file, state) ? undefined : bytes();
      if (data) save(folder, path.join('copies', state.hash), data);
    };
    let start: FileHashes = {};
    if (interrupted) {
      const from = listAttempts(dir).map(attempt => attemptDir(dir, attempt.attempt_id)).find(other => readHashes(path.join(other, name)));
      // Started by a version that kept no record.
      if (!from) return;
      start = readHashes(path.join(from, name))!;
      for (const [file, state] of Object.entries(start)) {
        keep(file, state, () => {
          const copy = savedCopy(from, file, state);
          return copy ? capture(from, copy)?.bytes : undefined;
        });
      }
    } else {
      for (const [file, data] of scan(path.dirname(dir))) {
        start[file] = data.state;
        keep(file, data.state, () => data.bytes);
      }
    }
    save(folder, name, JSON.stringify(start) + '\n');
  }, { attemptId: id, refreshMs: REFRESH_MS });
}

// `last/` holds copies in attempts begun by an earlier version.
function savedCopy(folder: string, file: string, state: FileState): string | null {
  return [path.join('before', file), path.join('copies', state.hash), path.join('last', file)]
    .find(copy => capture(folder, copy)?.state.hash === state.hash) ?? null;
}

/** What changed during a step, and which of those files it did not declare. */
export function auditScope(dir: string, id: string, stepId: string, touches: string[], kind: string) {
  return withLock(dir, 'scope_audit', () => {
    const folder = attemptDir(dir, id);
    const baseline = readHashes(path.join(folder, 'hashes.json'));
    if (!baseline) throw new Error('missing_upgrade_snapshot');
    const name = stepFile(dir, stepId);
    const record = readHashes(path.join(folder, name));
    const found = readHashes(path.join(folder, name + '.found'));
    const start = record ?? baseline;
    const live = scan(path.dirname(dir));
    const changes = [...new Set([...Object.keys(start), ...live.keys()])].flatMap(file => {
      const before = start[file] ?? null;
      const after = live.get(file)?.state ?? null;
      return stateEqual(before, after) ? [] : [{ file, before, after }];
    });
    const allowed = touches.map(pattern => new Bun.Glob(pattern));
    // Script steps do not declare their files, so what changed while one ran counts as its own.
    const outside = kind === 'script' ? [] : changes.filter(change => !allowed.some(glob => glob.match(change.file)));
    // Undo takes back only what the upgrade alone changed. A file someone else changed first stays out, and so does an
    // unlisted one or one that changed while the step was interrupted, which someone else may have done, and everything when no
    // record shows how the step found the files.
    const own = record ? changes.filter(change => !outside.includes(change) && stateEqual(baseline[change.file] ?? null, change.before) &&
      (!found || stateEqual(found[change.file] ?? null, change.before))) : [];
    for (const { file, after } of own) {
      if (after) baseline[file] = after;
      else delete baseline[file];
    }
    if (own.length) save(folder, 'hashes.json', JSON.stringify(baseline) + '\n');
    return {
      touched: changes.map(change => change.file),
      unlisted: outside.map(({ file, before }): UnlistedFile => {
        const copy = before && savedCopy(folder, file, before);
        return { file, copy: copy && path.relative(path.dirname(dir), path.join(folder, copy)) };
      }),
    };
  }, { attemptId: id, refreshMs: REFRESH_MS });
}

function getUpgradeCopies(dir: string, id: string): { before: FileHashes; last: FileHashes; folder: string } {
  const folder = attemptDir(dir, id);
  const before = readHashes(path.join(folder, 'before', 'manifest.json'));
  const last = readHashes(path.join(folder, 'hashes.json'));
  if (!before || !last) throw new Error('missing_upgrade_snapshot');
  return { before, last, folder };
}

export function restoreUpgradeFiles(dir: string, id: string) {
  return withLock(dir, 'restore', () => {
    const attempt = join(dir, id);
    if (!attempt) throw new Error('unknown_attempt');
    const previous = readReceipt(dir, id).findLast(event => event.event === 'restored');
    if (previous) return { files: previous.files, skipped: previous.skipped, operator_edits: previous.operator_edits };

    const { before, last, folder } = getUpgradeCopies(dir, id);
    const root = path.dirname(dir);
    const files: string[] = [];
    const skipped: string[] = [];
    const operator_edits: { file: string; source: string | null }[] = [];
    const latest = latestLedgerRows(dir);
    // A retry can succeed without touching again what an earlier try changed.
    const rows = readLedger(dir).filter(row => row.attempt_id === id);
    const stepped = new Set(rows.flatMap(row => row.touched));
    for (const file of new Set([...Object.keys(before), ...Object.keys(last), ...stepped])) {
      if (file === CONFIG || !OPERATOR_OWNED_FILES.some(pattern => new Bun.Glob(pattern).match(file))) continue;
      const original = before[file] ?? null;
      const final = last[file] ?? null;
      if (stateEqual(original, final)) {
        // Not the upgrade's alone: left as it is, but named.
        if (stepped.has(file) && !stateEqual(original, capture(root, file)?.state ?? null)) skipped.push(file);
        continue;
      }

      const destination = checkedPath(root, file);
      const live = capture(root, file);
      if (live?.state.hash !== final?.hash || (!live && fs.lstatSync(destination, { throwIfNoEntry: false }))) {
        skipped.push(file);
        continue;
      }
      const source = original ? checkedPath(folder, path.join('before', file)) : null;
      const saved = source && capture(folder, path.join('before', file));
      if (original && (!saved || saved.state.hash !== original.hash)) throw new Error('missing_upgrade_copy');
      if (INSTRUCTIONS.includes(file)) {
        operator_edits.push({ file, source });
        continue;
      }
      if (original && saved) {
        ensureDirectories(root, file, 0o755);
        writeFileAtomic(destination, saved.bytes, original.mode, { enforceMode: true });
      } else {
        fs.unlinkSync(destination);
      }
      files.push(file);
    }

    const restored = new Set(files);
    for (const row of latest.values()) {
      if (row.attempt_id === id && row.status !== 'reverted' &&
          rows.some(other => other.step_id === row.step_id && other.touched.some(file => restored.has(file)))) {
        recordLedgerRow(dir, { ...row, status: 'reverted', at: new Date().toISOString() });
      }
    }
    const result = { files, skipped, operator_edits };
    appendEvent(dir, id, 'restored', result);
    return result;
  }, { attemptId: id, refreshMs: REFRESH_MS });
}
