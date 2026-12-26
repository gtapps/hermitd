// Upgrade step: renames .hermit/OPERATOR.md to INSTRUCTIONS.md with the permission rules that guard it.
// Safe to run again: the rules change first, so a run that stopped halfway is finished by the next one.
import fs from 'node:fs';
import path from 'node:path';
import { assertStateDir } from './lib/cc-compat';
import { emitJson, exitError, failJson } from './lib/cli';
import { writeFileAtomic } from './lib/md-write';
import { mutateTask } from './lib/tasks';

const OLD = '.hermit/OPERATOR.md';
const NEW = '.hermit/INSTRUCTIONS.md';
// Not a longer name, such as a backup the operator keeps as OPERATOR.md.bak.
const NAMED = /\.hermit\/OPERATOR\.md(?![\w.-])/g;
// The permission rules, and the ones already offered to the operator.
const RULES = ['.claude/settings.json', '.claude/settings.local.json', '.hermit/state/ask-offered.json'];

try {
  const dir = assertStateDir(process.argv[2] ?? '');
  if (!dir) exitError('foreign_state_dir');
  const root = path.dirname(dir);
  const at = (name: string) => path.join(root, name);
  if (!fs.existsSync(at(OLD))) emitJson({ status: 'done' });
  if (fs.existsSync(at(NEW))) {
    // The upgrade report has no way to carry a script step's message, so the agent gets a task to pass it on.
    mutateTask(dir, 'open', undefined, {
      title: `Tell the operator: this agent has both ${NEW} and the older ${OLD}. It reads only ${NEW}, and the upgrade changed neither file, nor the permission rules that still name ${OLD}. They can move over what is still needed and remove ${OLD}.`,
      done: 'The operator was told', requester: 'agent', 'dedupe-key': 'upgrade:two-instruction-files',
    }, '');
    emitJson({ status: 'done', kept: 'both' });
  }
  for (const name of RULES) {
    if (!fs.existsSync(at(name))) continue;
    // A linked settings file stays a link.
    const file = fs.realpathSync(at(name));
    const text = fs.readFileSync(file, 'utf8');
    const next = text.replace(NAMED, NEW);
    if (next !== text) writeFileAtomic(file, next, fs.statSync(file).mode & 0o777, { enforceMode: true });
  }
  fs.renameSync(at(OLD), at(NEW));
  emitJson({ status: 'done', renamed: true });
} catch (error) { failJson(error, 'instructions_rename_failed'); }
