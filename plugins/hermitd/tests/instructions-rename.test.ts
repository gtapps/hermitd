import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScriptStep } from '../scripts/evolve-steps';
import { readTasks } from '../scripts/lib/tasks';
import { mint } from '../scripts/lib/upgrade-attempt';
import { readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
import { auditScope, restoreUpgradeFiles, snapshotOperatorFiles } from '../scripts/lib/upgrade-scope';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const OLD = '.hermit/OPERATOR.md';
const NEW = '.hermit/INSTRUCTIONS.md';
const TEXT = 'You serve the purchasing team.';
const IGNORES = ['.gitignore', '.worktreeinclude', '.git/info/exclude'];
const LOCAL = '.claude/settings.local.json';
const { deny, ask } = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates/deny-patterns.json'), 'utf8'));
const STEP: PendingStep = {
  id: 'hermitd@9.9.9#1', plugin: 'hermitd', version: '9.9.9', kind: 'script', text: 'Rename the file.', hash: 'fixture',
  touches: [], plugin_root: PLUGIN_ROOT, run: 'instructions-rename .hermit', verify: 'instructions-rename .hermit',
};

/** A project as an older core left it. */
function project(cwd: string, permissions: object = { deny, ask }) {
  const dir = hermit(cwd);
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text.replaceAll(NEW, OLD));
  };
  const read = (file: string) => fs.readFileSync(path.join(cwd, file), 'utf8');
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  fs.rmSync(path.join(cwd, NEW), { force: true });
  put(OLD, TEXT);
  put(LOCAL, JSON.stringify({ permissions }));
  put('.hermit/state/ask-offered.json', JSON.stringify(ask));
  for (const file of IGNORES) put(file, `${OLD}\n`);
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const upgrade = (step = STEP) => runScriptStep(dir, id, step);
  return { dir, id, put, read, has, upgrade };
}

for (const [mode, permissions] of [['Standard', { deny, ask }], ['Hardened', { deny: [...deny, ...ask] }], ['unseeded', {}]] as const) {
  test(`${mode}: the file and its rules are renamed, and no ignore file is touched`, withDir(async cwd => {
    const p = project(cwd, permissions);
    expect(await p.upgrade()).toEqual({ status: 'done' });
    expect(p.has(OLD)).toBe(false);
    expect(p.read(NEW)).toBe(TEXT);
    expect(JSON.parse(p.read(LOCAL))).toEqual({ permissions });
    expect(JSON.parse(p.read('.hermit/state/ask-offered.json'))).toEqual(ask);
    for (const file of IGNORES) expect(p.read(file)).toBe(`${OLD}\n`);
    expect(readTasks(p.dir)).toEqual([]);
  }));
}

test('a rename that stopped after the rules is finished when the step runs again', withDir(async cwd => {
  const p = project(cwd);
  fs.writeFileSync(path.join(cwd, LOCAL), JSON.stringify({ permissions: { deny, ask } }));
  expect(await p.upgrade({ ...STEP, interrupted: true })).toEqual({ status: 'done' });
  expect(p.read(NEW)).toBe(TEXT);
  expect(JSON.parse(p.read(LOCAL))).toEqual({ permissions: { deny, ask } });
}));

test.skipIf(process.getuid?.() === 0)('a rule that cannot be changed fails the step and leaves the file, and a retry finishes it', withDir(async cwd => {
  const p = project(cwd);
  fs.chmodSync(path.join(cwd, '.claude'), 0o555);
  try {
    expect(await p.upgrade()).toEqual({ status: 'failed' });
    expect(p.read(OLD)).toBe(TEXT);
    expect(p.has(NEW)).toBe(false);
  } finally { fs.chmodSync(path.join(cwd, '.claude'), 0o755); }
  expect(await p.upgrade()).toEqual({ status: 'done' });
  expect(p.read(NEW)).toBe(TEXT);
}));

test('both files: nothing changes and the agent gets one task to tell the operator', withDir(async cwd => {
  const p = project(cwd);
  fs.writeFileSync(path.join(cwd, NEW), 'You serve the warehouse.');
  const rules = p.read(LOCAL);
  expect(await p.upgrade()).toEqual({ status: 'done' });
  expect(p.read(OLD)).toBe(TEXT);
  expect(p.read(NEW)).toBe('You serve the warehouse.');
  expect(p.read(LOCAL)).toBe(rules);
  const tasks = readTasks(p.dir);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ status: 'open', owner: 'resident', waiting_on: null });
  expect(tasks[0].title).toContain('Tell the operator');
}));

test('an agent without the old file has nothing to do', withDir(async cwd => {
  const p = project(cwd);
  fs.rmSync(path.join(cwd, OLD));
  expect(await p.upgrade()).toEqual({ status: 'done' });
  expect(p.has(NEW)).toBe(false);
}));

test('a longer name, such as a backup, is not changed', withDir(async cwd => {
  const p = project(cwd);
  const env = { ARCHIVE: `${OLD}.bak`, FILE: OLD };
  p.put(LOCAL, JSON.stringify({ env }));
  await p.upgrade();
  expect(JSON.parse(p.read(LOCAL))).toEqual({ env: { ...env, FILE: NEW } });
}));

test('undoing the upgrade keeps the file and offers the saved copy', withDir(async cwd => {
  const p = project(cwd);
  await p.upgrade();
  expect(readLedger(p.dir).at(-1)).toMatchObject({ status: 'done', touched: expect.arrayContaining([OLD, NEW]) });
  const { files, operator_edits } = restoreUpgradeFiles(p.dir, p.id) as { files: string[]; operator_edits: { file: string; source: string | null }[] };
  expect(files).toEqual([]);
  expect(operator_edits.find(edit => edit.file === OLD)!.source).toEndWith(`before/${OLD}`);
  expect(p.read(NEW)).toBe(TEXT);
}));

test('a step from before the rename is still checked on the old file', withDir(async cwd => {
  const p = project(cwd);
  snapshotOperatorFiles(p.dir, p.id);
  p.put(OLD, 'Edited by the step.');
  expect(auditScope(p.dir, p.id, 'hermitd@1.4.61#1', [OLD], 'prose')).toMatchObject({ unlisted: [], touched: [OLD] });
  p.put(OLD, 'Edited again.');
  expect(auditScope(p.dir, p.id, 'hermitd@1.4.62#1', [], 'prose')).toMatchObject({ unlisted: [{ file: OLD }] });
}));

test('starting a session never renames the file', withDir(async cwd => {
  const p = project(cwd);
  for (const source of ['startup', 'compact']) {
    await runScript('startup-context.ts', {
      cwd, env: { AGENT_DIR: p.dir, HERMIT_RESIDENT: '1', HERMIT_MANAGED: '', CLAUDE_CONFIG_DIR: path.join(p.dir, 'registry') },
      stdin: JSON.stringify({ source, session_id: 'resident' }),
    });
  }
  expect(p.has(OLD)).toBe(true);
  expect(p.has(NEW)).toBe(false);
}));
