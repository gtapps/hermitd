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
const IGNORES = ['.gitignore', '.worktreeinclude'];

const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const real = (file: string) => { try { return fs.realpathSync(file); } catch { return null; } };

/** A named folder or `**` in front of `.hermit/` can be another project, whose file keeps its old name. */
const otherFolder = (entry: string, root: string) => /(?:[^/*(>\s!]|\*\*)\/\.hermit\/OPERATOR\.md/.test(entry.replaceAll(`${root}/.hermit/`, '.hermit/'));

/** Each old entry followed by its twin for the new name, or only the twin once the old name is gone. */
function carry(entries: readonly unknown[], root: string, keepOld: (entry: string) => boolean): unknown[] {
  return entries.flatMap(entry => {
    if (typeof entry !== 'string' || !entry.includes(OLD_PATH) || entry.startsWith('#')) return [entry];
    const twin = entry.replaceAll(OLD_PATH, NEW_PATH);
    return [...(keepOld(entry) || otherFolder(entry, root) ? [entry] : []), ...(entries.includes(twin) ? [] : [twin])];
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
  const target = fs.realpathSync(file);
  writeFileAtomic(target, Buffer.from(next, encoding), fs.statSync(target).mode & 0o777, { enforceMode: true });
  return true;
}

/** The parsed file before and after `change`, or null when no JSON was written. */
function rewriteJson(file: string, keepOld: boolean, change: (value: any) => any): { before: any; after: any } | null {
  let result: { before: any; after: any } | null = null;
  rewrite(file, 'utf8', text => {
    let before: any;
    try { before = JSON.parse(text); } catch {
      // Claude Code reads no rule from it either, so it must not hold up the rename. Its rules are right once it is repaired.
      return keepOld ? text : text.replaceAll(OLD_PATH, NEW_PATH);
    }
    const after = change(structuredClone(before));
    if (Bun.deepEquals(before, after)) return text;
    result = { before, after };
    return JSON.stringify(after, null, 2) + '\n';
  });
  return result;
}

export function carryPermissions(settings: any, root: string, keepOld: boolean): any {
  for (const list of ['allow', 'ask', 'deny']) {
    const rules = settings?.permissions?.[list];
    if (Array.isArray(rules)) settings.permissions[list] = carry(rules, root, () => keepOld);
  }
  return settings;
}

export function carrySettings(file: string, root: string, keepOld = false): { before: any; after: any } | null {
  return rewriteJson(file, keepOld, settings => carryPermissions(settings, root, keepOld));
}

function carryRules(root: string, dir: string, keepOld: boolean): void {
  for (const name of SETTINGS) {
    const written = carrySettings(path.join(root, name), root, keepOld);
    if (written) auditConfigChange(dir, written.before, written.after, 'instructions-rename', name);
  }
  // The launch override. A session reads it only at launch, so hermitd-start covers the first one (carryPermissions).
  carrySettings(path.join(dir, 'claude-settings.json'), root, keepOld);
  // The ask rules already offered: one the operator deleted must not come back under the new name.
  rewriteJson(path.join(dir, 'state/ask-offered.json'), keepOld, offered => Array.isArray(offered) ? carry(offered, root, () => keepOld) : offered);
  for (const name of IGNORES) {
    // latin1 keeps every byte of a line that is not valid UTF-8.
    rewrite(path.join(root, name), 'latin1', text => carry(text.split('\n'), root, line =>
      keepOld || (line.includes(`${OLD_PATH}.bak`) && exists(path.join(dir, `${OLD_INSTRUCTIONS}.bak`)))).join('\n'));
  }
}

function inRepository(dir: string): boolean {
  return exists(path.join(dir, '.git')) || (path.dirname(dir) !== dir && inRepository(path.dirname(dir)));
}

/**
 * Any other pattern can cover the old name and not the new one: a bare name, or a line in another ignore file.
 * Git's exclude file is shared by every worktree of the repository, so its lines are added to, never removed.
 * When git is missing or refuses the repository, nobody can tell, so the new name is ignored.
 */
function keepIgnored(root: string, dir: string): void {
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const ignored = (file: string) => git('check-ignore', '-q', file).status;
  const before = ignored(OLD_PATH);
  if (before === 1 || (before !== 0 && !inRepository(root))) return;
  // This place needs no git and outranks a negated pattern anywhere else.
  const places = [[path.join(dir, '.gitignore'), `/${INSTRUCTIONS}`]];
  if (before === 0) {
    const [exclude, prefix = ''] = git('rev-parse', '--git-path', 'info/exclude', '--show-prefix').stdout.split('\n');
    places.unshift([path.resolve(root, exclude), `/${prefix}${NEW_PATH}`]);
  }
  for (const [file, line] of places) {
    if (ignored(NEW_PATH) === 0) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `\n${line}\n`);
  }
}

/** Text or a path from a changelog older than the rename, with the name the file has now. */
export function currentName(dir: string, text: string): string {
  return exists(path.join(dir, INSTRUCTIONS)) && !exists(path.join(dir, OLD_INSTRUCTIONS)) ? text.replaceAll(OLD_INSTRUCTIONS, INSTRUCTIONS) : text;
}

/** Both files exist, so neither was touched and only the new one is read. */
export function hasBothInstructions(dir: string): boolean {
  return exists(path.join(dir, OLD_INSTRUCTIONS)) && exists(path.join(dir, INSTRUCTIONS));
}

/**
 * Permission rules and ignore lines for the new name go in before the rename, and the old ones come out
 * after it, so the file is covered throughout. With both files present, both stay covered. Throws when a
 * rule cannot be written, with the file still under its old name.
 */
export function renameInstructions(dir: string): void {
  const root = path.dirname(dir);
  const from = path.join(dir, OLD_INSTRUCTIONS);
  const to = path.join(dir, INSTRUCTIONS);
  if (exists(from)) {
    carryRules(root, dir, true);
    keepIgnored(root, dir);
    // One of the names can be a link to the other. One file stays, under the new name.
    const same = real(to) !== null && real(to) === real(from);
    if (!exists(to) || (same && fs.lstatSync(to).isSymbolicLink())) fs.renameSync(from, to);
    else if (same) fs.unlinkSync(from);
    else return;
  }
  carryRules(root, dir, false);
}
