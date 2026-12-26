import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { nextStep, recordStep } from '../scripts/evolve-steps';
import { mint } from '../scripts/lib/upgrade-attempt';
import { readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
import { auditScope, restoreUpgradeFiles, snapshotOperatorFiles } from '../scripts/lib/upgrade-scope';
import { changelogEntries, parseSteps } from '../scripts/lib/upgrade-steps';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const OLD = '.hermit/OPERATOR.md';
const NEW = '.hermit/INSTRUCTIONS.md';
const TEXT = 'You serve the purchasing team.';
const IGNORES = ['.gitignore', '.worktreeinclude', '.git/info/exclude'];
const seeded = fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates/deny-patterns.json'), 'utf8');
const { deny, ask } = JSON.parse(seeded);

/** A project as an older core left it. The version stamp is many releases behind and no upgrade has run. */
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
  put('.hermit/config.json', JSON.stringify({ _hermit_versions: { hermitd: '1.4.30' } }));
  put('.claude/settings.local.json', JSON.stringify({ permissions }));
  put('.hermit/state/ask-offered.json', JSON.stringify(ask));
  for (const file of IGNORES) put(file, `${OLD}\n`);
  const start = (source: string, resident = '1') => runScript('startup-context.ts', {
    cwd,
    env: { AGENT_DIR: dir, HERMIT_RESIDENT: resident, HERMIT_MANAGED: '', CLAUDE_CONFIG_DIR: path.join(dir, 'registry') },
    stdin: JSON.stringify({ source, session_id: resident ? 'resident' : 'guest' }),
  });
  return { dir, put, read, has, start };
}

for (const source of ['startup', 'resume', 'clear', 'compact']) test(`${source} on a skipped-release agent loads its instructions`, withDir(async cwd => {
  const p = project(cwd);
  expect((await p.start(source)).stdout).toContain(TEXT);
  expect(p.has(OLD)).toBe(false);
  expect(p.read(NEW)).toBe(TEXT);
}));

test('a guest session never renames the file under a running agent', withDir(async cwd => {
  const p = project(cwd);
  await p.start('startup', '');
  expect(p.has(OLD)).toBe(true);
}));

for (const [mode, permissions] of [['Standard', { deny, ask }], ['Hardened', { deny: [...deny, ...ask] }], ['unseeded', {}]] as const) {
  test(`${mode}: the rules follow the file, and no ignore file is touched`, withDir(async cwd => {
    const p = project(cwd, permissions);
    await p.start('startup');
    expect(JSON.parse(p.read('.claude/settings.local.json'))).toEqual({ permissions });
    expect(JSON.parse(p.read('.hermit/state/ask-offered.json'))).toEqual(ask);
    for (const file of IGNORES) expect(p.read(file)).toBe(`${OLD}\n`);
    expect(p.has('.hermit/.gitignore')).toBe(false);
  }));
}

test('a rename that stopped after the rules is finished by the next start', withDir(async cwd => {
  const p = project(cwd);
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), JSON.stringify({ permissions: { deny, ask } }));
  expect((await p.start('startup')).stdout).toContain(TEXT);
  expect(JSON.parse(p.read('.claude/settings.local.json'))).toEqual({ permissions: { deny, ask } });
}));

test.skipIf(process.getuid?.() === 0)('a session that cannot get its instructions is told to do no work until they load', withDir(async cwd => {
  const p = project(cwd);
  fs.chmodSync(path.join(cwd, '.claude'), 0o555);
  try {
    for (const source of ['startup', 'compact']) expect((await p.start(source)).stdout).toContain('Do no work and run no routine.');
    expect(p.read(OLD)).toBe(TEXT);
  } finally { fs.chmodSync(path.join(cwd, '.claude'), 0o755); }
  expect((await p.start('startup')).stdout).toContain(TEXT);
}));

test('both files: nothing changes, the new one is read and the operator is told', withDir(async cwd => {
  const p = project(cwd);
  fs.writeFileSync(path.join(cwd, NEW), 'You serve the warehouse.');
  const rules = p.read('.claude/settings.local.json');
  const { stdout } = await p.start('startup');
  expect(stdout).toContain('You serve the warehouse.');
  expect(stdout).not.toContain(TEXT);
  expect(stdout).toContain('Only INSTRUCTIONS.md is read. Tell the operator');
  expect(p.read(OLD)).toBe(TEXT);
  expect(p.read('.claude/settings.local.json')).toBe(rules);
}));

// The offline pass takes its copies before the start that renames the file.
test('an upgrade that began before the rename does not question it, and undoing it keeps the file', withDir(async cwd => {
  const p = project(cwd);
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  snapshotOperatorFiles(p.dir, id);
  await p.start('startup');
  expect(auditScope(p.dir, id, 'hermitd@9.9.9#1', [], 'prose')).toMatchObject({ files: [] });
  expect(restoreUpgradeFiles(p.dir, id)).toMatchObject({ files: [], operator_edits: [] });
  expect(p.read(NEW)).toBe(TEXT);
}));

// The 1.4.61 step as released, met by an agent that skipped it.
for (const both of [false, true]) test(`a step from an older release works on the file the agent reads, both files=${both}`, withDir(async cwd => {
  const p = project(cwd);
  const changelog = fs.readFileSync(path.join(PLUGIN_ROOT, 'CHANGELOG.md'), 'utf8');
  const step = changelogEntries(changelog).flatMap(({ version, text }) => parseSteps('hermitd', version, text))
    .find(({ text, touches }) => text.includes('hermit-evolution') && touches.includes(OLD))!;
  await p.start('startup');
  if (both) p.put(OLD, TEXT);
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  const next = nextStep(p.dir, id, [{ ...step, plugin_root: PLUGIN_ROOT } as PendingStep]) as { text: string; touches: string[] };
  expect(next.text).toContain(`Check \`${NEW}\``);
  expect(next.touches).toContain(NEW);
  fs.writeFileSync(path.join(cwd, NEW), 'Edited by the step.');
  recordStep(p.dir, id, { ...step, plugin_root: PLUGIN_ROOT } as PendingStep, 'done', {});
  expect(readLedger(p.dir).at(-1)).toMatchObject({ status: 'done', hash: step.hash, touched: [NEW] });
}));

test('setup on a folder with only the old file keeps its instructions', withDir(async cwd => {
  const p = project(cwd);
  for (const args of [[cwd], [cwd, '--reinit=true']]) {
    expect(JSON.parse((await runScript('hatch-scaffold.ts', { args })).stdout).operator_existed).toBe(true);
    expect(p.read(NEW)).toBe(TEXT);
    expect(p.has(OLD)).toBe(false);
  }
}));
