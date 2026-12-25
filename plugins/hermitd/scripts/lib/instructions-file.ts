// Renames .hermit/OPERATOR.md to INSTRUCTIONS.md on an agent set up before the file had that name. The session-start
// hook runs it before it reads the file, because that hook always belongs to the core the session
// loaded: an older core still running keeps the name it reads, and no start or compaction on this
// core comes before it. Every step can be repeated, so the next run finishes an interrupted one.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { auditConfigChange } from './config-audit';
import { writeFileAtomic } from './md-write';

export const OLD_INSTRUCTIONS = 'OPERATOR.md';
export const INSTRUCTIONS = 'INSTRUCTIONS.md';

export const OLD_PATH = `.hermit/${OLD_INSTRUCTIONS}`;
export const NEW_PATH = `.hermit/${INSTRUCTIONS}`;
const SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'] as const;
const IGNORES = ['.gitignore', '.git/info/exclude', '.worktreeinclude'];

const names = (entry: unknown): entry is string => typeof entry === 'string' && entry.includes(OLD_PATH);
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** Each old entry followed by its twin for the new name, or only the twin once the old name is gone. */
function carry(entries: readonly unknown[], keepOld: (entry: string) => boolean): unknown[] {
  return entries.flatMap(entry => {
    if (!names(entry) || entry.startsWith('#')) return [entry];
    const twin = entry.replaceAll(OLD_PATH, NEW_PATH);
    return [...(keepOld(entry) ? [entry] : []), ...(entries.includes(twin) ? [] : [twin])];
  });
}

function rewrite(file: string, encoding: 'utf8' | 'latin1', change: (text: string) => string): boolean {
  let text: string;
  try { text = fs.readFileSync(file, encoding); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  if (!text.includes(OLD_PATH)) return false;
  const next = change(text);
  if (next === text) return false;
  // A linked settings or ignore file stays a link.
  const real = fs.realpathSync(file);
  writeFileAtomic(real, Buffer.from(next, encoding), fs.statSync(real).mode & 0o777, { enforceMode: true });
  return true;
}

/** The parsed file before and after `change`, or null when there was nothing to write. */
function rewriteJson(file: string, change: (value: any) => any): { before: any; after: any } | null {
  let before: any;
  let after: any;
  const written = rewrite(file, 'utf8', text => {
    before = JSON.parse(text);
    after = change(structuredClone(before));
    return Bun.deepEquals(before, after) ? text : JSON.stringify(after, null, 2) + '\n';
  });
  return written ? { before, after } : null;
}

function carryRules(root: string, dir: string, keepOld: boolean): void {
  for (const name of SETTINGS) {
    const written = rewriteJson(path.join(root, name), settings => {
      for (const list of ['allow', 'ask', 'deny']) {
        const rules = settings?.permissions?.[list];
        if (Array.isArray(rules)) settings.permissions[list] = carry(rules, () => keepOld);
      }
      return settings;
    });
    if (written) auditConfigChange(dir, written.before, written.after, 'instructions-rename', name);
  }
  // The ask rules already offered: one the operator deleted must not come back under the new name.
  rewriteJson(path.join(dir, 'state/ask-offered.json'), offered => Array.isArray(offered) ? carry(offered, () => keepOld) : offered);
  for (const name of IGNORES) {
    // latin1 keeps every byte of a line that is not valid UTF-8.
    rewrite(path.join(root, name), 'latin1', text => carry(text.split('\n'), line =>
      keepOld || (line.includes(`${OLD_PATH}.bak`) && exists(path.join(dir, `${OLD_INSTRUCTIONS}.bak`)))).join('\n'));
  }
}

/** A pattern without the full path, or in another ignore file, can cover the old name and not the new one. */
function keepIgnored(root: string): void {
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const ignored = (file: string) => git('check-ignore', '-q', file).status === 0;
  if (!ignored(OLD_PATH) || ignored(NEW_PATH)) return;
  const [exclude, prefix = ''] = git('rev-parse', '--git-path', 'info/exclude', '--show-prefix').stdout.split('\n');
  const file = path.resolve(root, exclude);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `\n/${prefix}${NEW_PATH}\n`);
}

/** Both files exist, so neither was touched and only the new one is read. */
export function hasBothInstructions(dir: string): boolean {
  return exists(path.join(dir, OLD_INSTRUCTIONS)) && exists(path.join(dir, INSTRUCTIONS));
}

/**
 * Permission rules and ignore lines for the new name go in before the rename, and the old ones come out
 * after it, so the file is covered throughout. With both files present, both stay covered. Throws when a
 * rule cannot be carried over, with the file still under its old name.
 */
export function renameInstructions(dir: string): void {
  const root = path.dirname(dir);
  const old = path.join(dir, OLD_INSTRUCTIONS);
  if (exists(old)) {
    carryRules(root, dir, true);
    keepIgnored(root);
    if (exists(path.join(dir, INSTRUCTIONS))) return;
    fs.renameSync(old, path.join(dir, INSTRUCTIONS));
  }
  carryRules(root, dir, false);
}
