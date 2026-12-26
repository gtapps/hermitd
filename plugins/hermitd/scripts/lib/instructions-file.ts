// Renames .hermit/OPERATOR.md to INSTRUCTIONS.md on an agent set up before the file had that name. The
// session-start hook runs it before it reads the file: that hook belongs to the core the session loaded, so
// no start or compaction on this core comes before the rename, and an older core still running keeps its name.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './md-write';

export const OLD_PATH = '.hermit/OPERATOR.md';
export const NEW_PATH = '.hermit/INSTRUCTIONS.md';
// The permission rules that guard the file, and the ones already offered to the operator.
const RULES = ['.claude/settings.json', '.claude/settings.local.json', '.hermit/state/ask-offered.json'];

/** Does nothing when both files exist. Rules go first, so a run that stops halfway is finished by the next one. */
export function renameInstructions(dir: string): void {
  const root = path.dirname(dir);
  const from = path.join(root, OLD_PATH);
  const to = path.join(root, NEW_PATH);
  if (!fs.existsSync(from) || fs.existsSync(to)) return;
  for (const name of RULES) {
    if (!fs.existsSync(path.join(root, name))) continue;
    // A linked settings file stays a link.
    const file = fs.realpathSync(path.join(root, name));
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(OLD_PATH)) writeFileAtomic(file, text.replaceAll(OLD_PATH, NEW_PATH), fs.statSync(file).mode & 0o777, { enforceMode: true });
  }
  fs.renameSync(from, to);
}

/** Text or a path from a changelog older than the rename, with the name the agent reads now. */
export function currentName(dir: string, text: string): string {
  return fs.existsSync(path.join(path.dirname(dir), NEW_PATH)) ? text.replaceAll('OPERATOR.md', 'INSTRUCTIONS.md') : text;
}
