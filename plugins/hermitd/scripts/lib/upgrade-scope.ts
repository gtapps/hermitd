import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from './config-write';
import { sha256 } from './hash';
import { writeFileAtomic } from './md-write';
import { appendEvent, attemptDir, join, readReceipt, withLock } from './upgrade-attempt';
import { latestLedgerRows, recordLedgerRow } from './upgrade-ledger';
import { carrySettings, NEW_PATH, OLD_PATH } from './instructions-file';
import { OPERATOR_OWNED_FILES } from './upgrade-steps';

const REFRESH_MS = 30_000;
// Only the native Edit prompt changes the agent's standing instructions.
const STANDING = [NEW_PATH, OLD_PATH];
const CONFIG = '.hermit/config.json';
const SETTINGS = '.hermit/claude-settings.json';

type FileState = { hash: string; mode: number };
export type FileHashes = Record<string, FileState>;
type Capture = { state: FileState; bytes: Buffer };
type Change = { file: string; before: FileState | null; after: Capture | null };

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

/**
 * An upgrade can start before the session start that renames the instructions file. Its copies then follow
 * the rename, so a later audit or restore sees one unchanged file, not one deleted and one created.
 */
function followRename(root: string, folder: string): void {
  if (fs.existsSync(path.join(root, OLD_PATH)) || !fs.existsSync(path.join(root, NEW_PATH))) return;
  const violations = path.join(folder, 'violations');
  const buckets = fs.existsSync(violations) ? fs.readdirSync(violations).map(name => path.join('violations', name)) : [];
  for (const [copies, manifest] of [['before', 'before/manifest.json'], ['last', 'hashes.json'], ...buckets.map(name => [name, `${name}/manifest.json`])]) {
    const hashes = readHashes(path.join(folder, manifest));
    if (!hashes || !(OLD_PATH in hashes) || NEW_PATH in hashes) continue;
    const saved = path.join(folder, copies, OLD_PATH);
    if (fs.existsSync(saved)) fs.renameSync(saved, path.join(folder, copies, NEW_PATH));
    hashes[NEW_PATH] = hashes[OLD_PATH];
    delete hashes[OLD_PATH];
    // The rename also carried the permission rules in this file. A file no step changed has only its first copy.
    const settings = [copies, 'before'].map(name => path.join(folder, name, SETTINGS)).find(file => fs.existsSync(file));
    if (hashes[SETTINGS] && settings) {
      carrySettings(settings, root);
      hashes[SETTINGS].hash = sha256(fs.readFileSync(settings));
    }
    save(folder, manifest, JSON.stringify(hashes) + '\n');
  }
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

function track(folder: string, hashes: FileHashes, changes: Change[]): void {
  if (!changes.length) return;
  for (const { file, after } of changes) {
    if (after) {
      save(folder, path.join('last', file), after.bytes);
      hashes[file] = after.state;
    } else delete hashes[file];
  }
  save(folder, 'hashes.json', JSON.stringify(hashes) + '\n');
}

function stateEqual(a: FileState | null, b: FileState | null): boolean {
  return a?.hash === b?.hash && a?.mode === b?.mode;
}

export function auditScope(dir: string, id: string, stepId: string, touches: string[], kind: string) {
  return withLock(dir, 'scope_audit', () => {
    const folder = attemptDir(dir, id);
    followRename(path.dirname(dir), folder);
    const baseline = readHashes(path.join(folder, 'hashes.json'));
    if (!baseline) throw new Error('missing_upgrade_snapshot');
    const live = scan(path.dirname(dir));
    const changes = [...new Set([...Object.keys(baseline), ...live.keys()])].flatMap(file => {
      const before = baseline[file] ?? null;
      const after = live.get(file) ?? null;
      return stateEqual(before, after?.state ?? null) ? [] : [{ file, before, after }];
    });
    const allowed = touches.map(pattern => new Bun.Glob(pattern));
    const violations = kind === 'script' ? [] : changes.filter(change => !allowed.some(glob => glob.match(change.file)));
    const outside = new Set(violations.map(change => change.file));
    const inside = changes.filter(change => !outside.has(change.file));
    let saved_to: string | null = null;
    if (violations.length) {
      const bucket = path.join('violations', sha256(stepId).slice(0, 20));
      const found: Record<string, FileState | null> = {};
      for (const change of violations) {
        found[change.file] = change.after?.state ?? null;
        if (change.after) save(folder, path.join(bucket, change.file), change.after.bytes);
      }
      save(folder, path.join(bucket, 'manifest.json'), JSON.stringify(found) + '\n');
      saved_to = path.join(folder, bucket);
    }
    track(folder, baseline, inside);
    return { touched: inside.map(change => change.file), files: violations.map(change => change.file), saved_to };
  }, { attemptId: id, refreshMs: REFRESH_MS });
}

function sourceCopy(folder: string, file: string, expected: FileState): string {
  for (const source of ['last', 'before']) {
    const rel = path.join(source, file);
    if (capture(folder, rel)?.state.hash === expected.hash) return path.join(folder, rel);
  }
  throw new Error('missing_upgrade_copy');
}

export function resolveScope(dir: string, id: string, stepId: string, keep: boolean, sourceAttempt = id) {
  return withLock(dir, 'scope_decision', () => {
    const folder = attemptDir(dir, sourceAttempt);
    const root = path.dirname(dir);
    followRename(root, folder);
    const found = readHashes(path.join(folder, 'violations', sha256(stepId).slice(0, 20), 'manifest.json'));
    const baseline = readHashes(path.join(folder, 'hashes.json'));
    if (!found || !baseline) throw new Error('missing_upgrade_snapshot');
    const changes: Change[] = [];
    for (const [file, observed] of Object.entries(found)) {
      if (!OPERATOR_OWNED_FILES.some(pattern => new Bun.Glob(pattern).match(file))) throw new Error('unsafe_upgrade_path');
      const before = baseline[file] ?? null;
      const after = capture(root, file);
      if (!stateEqual(observed, after?.state ?? null) && (keep || !stateEqual(before, after?.state ?? null))) {
        throw new Error('scope_files_changed');
      }
      changes.push({ file, before, after });
    }
    if (keep) {
      track(folder, baseline, changes);
      return { status: 'done' as const, files: changes.map(change => change.file) };
    }
    const operator = changes.find(change => STANDING.includes(change.file) && !stateEqual(change.before, change.after?.state ?? null));
    if (operator) return { status: 'operator_edit_required' as const, file: operator.file, source: operator.before && sourceCopy(folder, operator.file, operator.before) };

    for (const { file, before, after } of changes) {
      if (stateEqual(before, after?.state ?? null)) continue;
      const restore = () => {
        if (!stateEqual(capture(root, file)?.state ?? null, after?.state ?? null)) throw new Error('scope_files_changed');
        const destination = checkedPath(root, file);
        if (!before) {
          fs.unlinkSync(destination);
          return;
        }
        ensureDirectories(root, file, 0o755);
        writeFileAtomic(destination, fs.readFileSync(sourceCopy(folder, file, before)), before.mode, { enforceMode: true });
      };
      if (file === CONFIG) withConfigLock(dir, restore);
      else restore();
    }
    return { status: 'reverted' as const, files: changes.map(change => change.file) };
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

    const root = path.dirname(dir);
    followRename(root, attemptDir(dir, id));
    const { before, last, folder } = getUpgradeCopies(dir, id);
    const files: string[] = [];
    const skipped: string[] = [];
    const operator_edits: { file: string; source: string | null }[] = [];
    for (const file of new Set([...Object.keys(before), ...Object.keys(last)])) {
      if (file === CONFIG || !OPERATOR_OWNED_FILES.some(pattern => new Bun.Glob(pattern).match(file))) continue;
      const original = before[file] ?? null;
      const final = last[file] ?? null;
      if (stateEqual(original, final)) continue;

      const destination = checkedPath(root, file);
      const live = capture(root, file);
      if (live?.state.hash !== final?.hash || (!live && fs.lstatSync(destination, { throwIfNoEntry: false }))) {
        skipped.push(file);
        continue;
      }
      const source = original ? checkedPath(folder, path.join('before', file)) : null;
      const saved = source && capture(folder, path.join('before', file));
      if (original && (!saved || saved.state.hash !== original.hash)) throw new Error('missing_upgrade_copy');
      if (STANDING.includes(file)) {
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

    const latest = latestLedgerRows(dir);
    const restored = new Set(files);
    for (const row of latest.values()) {
      if (row.attempt_id === id && row.status !== 'reverted' && row.touched.some(file => restored.has(file))) {
        recordLedgerRow(dir, { ...row, status: 'reverted', at: new Date().toISOString() });
      }
    }
    const result = { files, skipped, operator_edits };
    appendEvent(dir, id, 'restored', result);
    return result;
  }, { attemptId: id, refreshMs: REFRESH_MS });
}
