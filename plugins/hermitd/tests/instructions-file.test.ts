import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { nextStep, recordStep, runScriptStep } from '../scripts/evolve-steps';
import { contextPolicyHash } from '../scripts/lib/context-policy';
import { renameInstructions } from '../scripts/lib/instructions-file';
import { appendEvent, mint, pendingNotePage } from '../scripts/lib/upgrade-attempt';
import { ledgerPath, readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
import { auditScope, resolveScope, restoreUpgradeFiles, snapshotOperatorFiles } from '../scripts/lib/upgrade-scope';
import { changelogEntries, parseSteps } from '../scripts/lib/upgrade-steps';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const OLD = 'OPERATOR.md';
const NEW = 'INSTRUCTIONS.md';
const TEXT = 'You serve the purchasing team.';
const patterns = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates/deny-patterns.json'), 'utf8'));
const guards = ['Edit(*.hermit/INSTRUCTIONS.md)', 'Bash(*> *.hermit/INSTRUCTIONS.md*)', 'Bash(*>.hermit/INSTRUCTIONS.md*)'];
const old = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(NEW, OLD));

/** A project as an older core left it: the old file, its rules in `list`, and the ignore lines. */
function project(cwd: string, list: 'ask' | 'deny' | null = 'ask') {
  const dir = hermit(cwd);
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  };
  const read = (file: string) => fs.readFileSync(path.join(cwd, file), 'utf8');
  const has = (file: string) => fs.existsSync(path.join(cwd, file));
  fs.rmSync(path.join(dir, NEW), { force: true });
  put(`.hermit/${OLD}`, TEXT);
  put('.hermit/config.json', JSON.stringify({ _hermit_versions: { hermitd: '1.4.30' } }));
  put('.claude/settings.local.json', JSON.stringify({ permissions: list ? { [list]: old(['Bash(ssh *)', ...guards]) } : {} }));
  put('.gitignore', `# .hermit/${OLD} is private\n/.hermit/${OLD}\n/.hermit/${OLD}.bak\nnode_modules\n`);
  put('.worktreeinclude', `.hermit/${OLD}\n.hermit/config.json\n`);
  const rules = () => JSON.parse(read('.claude/settings.local.json')).permissions;
  const start = (source: string) => runScript('startup-context.ts', {
    cwd,
    env: { AGENT_DIR: dir, HERMIT_RESIDENT: '1', HERMIT_MANAGED: '', CLAUDE_CONFIG_DIR: path.join(dir, 'registry') },
    stdin: JSON.stringify({ source, session_id: 'resident' }),
  });
  return { dir, put, read, has, rules, start };
}

test('the guards under test are the ones hatch seeds', () => {
  const seeded = JSON.stringify(patterns);
  for (const rule of guards) expect(seeded).toContain(rule);
});

// The stamp is many releases behind and no upgrade has run: the start alone has to be enough.
for (const source of ['startup', 'resume', 'clear', 'compact']) test(`${source} on a skipped-release agent loads its instructions`, withDir(async cwd => {
  const p = project(cwd);
  const result = await p.start(source);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(TEXT);
  expect(p.has(`.hermit/${OLD}`)).toBe(false);
  expect(p.read(`.hermit/${NEW}`)).toBe(TEXT);
}));

test('a guest session never renames the file under a running agent', withDir(async cwd => {
  const p = project(cwd);
  await runScript('startup-context.ts', {
    cwd, env: { AGENT_DIR: p.dir, HERMIT_RESIDENT: '', HERMIT_MANAGED: '', CLAUDE_CONFIG_DIR: path.join(p.dir, 'registry') },
    stdin: JSON.stringify({ source: 'startup', session_id: 'guest' }),
  });
  expect(p.has(`.hermit/${OLD}`)).toBe(true);
  expect(p.has(`.hermit/${NEW}`)).toBe(false);
}));

for (const [mode, list] of [['Standard', 'ask'], ['Hardened', 'deny'], ['unseeded', null]] as const) {
  test(`${mode} permission rules follow the file and the old ones go`, withDir(cwd => {
    const p = project(cwd, list);
    renameInstructions(p.dir);
    expect(p.rules()).toEqual(list ? { [list]: ['Bash(ssh *)', ...guards] } : {});
    expect(p.read('.gitignore')).toBe(`# .hermit/${OLD} is private\n/.hermit/${NEW}\n/.hermit/${NEW}.bak\nnode_modules\n`);
    expect(p.read('.worktreeinclude')).toBe(`.hermit/${NEW}\n.hermit/config.json\n`);
    const after = [p.read('.claude/settings.local.json'), p.read('.gitignore')];
    renameInstructions(p.dir);
    expect([p.read('.claude/settings.local.json'), p.read('.gitignore')]).toEqual(after);
  }));
}

test('an ask rule the operator deleted is not offered again under the new name', withDir(cwd => {
  const p = project(cwd, null);
  p.put('.hermit/state/ask-offered.json', JSON.stringify(old(guards)));
  renameInstructions(p.dir);
  expect(JSON.parse(p.read('.hermit/state/ask-offered.json'))).toEqual(guards);
  expect(p.rules()).toEqual({});
}));

test('ignore files keep other bytes, links and the line for a backup that still exists', withDir(cwd => {
  const p = project(cwd);
  p.put(`.hermit/${OLD}.bak`, 'older text');
  const bytes = Buffer.concat([Buffer.from([0xe9, 0xff, 0x0a]), Buffer.from(`.hermit/${OLD}\r\n.hermit/${OLD}.bak\n`)]);
  fs.writeFileSync(path.join(cwd, 'shared-ignore'), bytes, { mode: 0o640 });
  fs.rmSync(path.join(cwd, '.gitignore'));
  fs.symlinkSync('shared-ignore', path.join(cwd, '.gitignore'));
  renameInstructions(p.dir);
  expect(fs.lstatSync(path.join(cwd, '.gitignore')).isSymbolicLink()).toBe(true);
  expect(fs.statSync(path.join(cwd, 'shared-ignore')).mode & 0o777).toBe(0o640);
  expect(fs.readFileSync(path.join(cwd, 'shared-ignore'))).toEqual(
    Buffer.concat([Buffer.from([0xe9, 0xff, 0x0a]), Buffer.from(`.hermit/${NEW}\r\n.hermit/${OLD}.bak\n.hermit/${NEW}.bak\n`)]));
}));

for (const [where, pattern] of [
  ['a bare name in .gitignore', 'OPERATOR.md\n'], ['the repository above the project', '/agent/.hermit/OPERATOR.*\n'],
  ['a pattern with an exception for the new name', 'OPERATOR.md\n!INSTRUCTIONS.md\n'],
] as const) {
  test(`a file ignored through ${where} is still ignored after the rename`, withDir(cwd => {
    const above = where.startsWith('the repository');
    const root = above ? path.join(cwd, 'agent') : cwd;
    const p = project(root);
    fs.writeFileSync(path.join(root, '.gitignore'), '');
    fs.appendFileSync(path.join(cwd, '.gitignore'), pattern);
    Bun.spawnSync(['git', 'init', '-q', cwd]);
    for (let run = 0; run < 2; run++) {
      renameInstructions(p.dir);
      expect(Bun.spawnSync(['git', 'check-ignore', '-q', `.hermit/${NEW}`], { cwd: root }).exitCode).toBe(0);
    }
    expect(p.has(`.hermit/${NEW}`)).toBe(true);
  }));
}

test('the exclude file that other worktrees share keeps its old line', withDir(cwd => {
  const p = project(cwd);
  fs.writeFileSync(path.join(cwd, '.gitignore'), '');
  Bun.spawnSync(['git', 'init', '-q', cwd]);
  p.put('.git/info/exclude', `.hermit/${OLD}\n`);
  renameInstructions(p.dir);
  expect(p.read('.git/info/exclude')).toBe(`.hermit/${OLD}\n\n/.hermit/${NEW}\n`);
}));

// Runs the real rename in a child that dies as a file is moved over `target`.
async function dieAt(dir: string, target: string, moment: 'before' | 'after') {
  const code = `import fs from 'node:fs';
    const real = fs.renameSync;
    fs.renameSync = (from, to) => {
      const hit = String(to).endsWith(${JSON.stringify(target)});
      if (hit && ${moment === 'before'}) process.exit(9);
      real(from, to);
      if (hit) process.exit(9);
    };
    const { renameInstructions } = await import(${JSON.stringify(path.join(PLUGIN_ROOT, 'scripts/lib/instructions-file.ts'))});
    renameInstructions(${JSON.stringify(dir)});`;
  return Bun.spawnSync(['bun', '-e', code]).exitCode;
}

for (const [target, moment] of [
  ['settings.local.json', 'before'], ['settings.local.json', 'after'], ['.gitignore', 'after'],
  ['.worktreeinclude', 'after'], [NEW, 'before'], [NEW, 'after'],
] as const) test(`dying ${moment} ${target} is written leaves the file covered, and the next start finishes`, withDir(async cwd => {
  const p = project(cwd);
  Bun.spawnSync(['git', 'init', '-q', cwd]);
  expect(await dieAt(p.dir, target, moment)).toBe(9);
  const present = [OLD, NEW].filter(name => p.has(`.hermit/${name}`));
  expect(present).toHaveLength(1);
  expect(p.rules().ask).toContain(`Edit(*.hermit/${present[0]})`);
  expect(Bun.spawnSync(['git', 'check-ignore', '-q', `.hermit/${present[0]}`], { cwd }).exitCode).toBe(0);
  expect((await p.start('startup')).stdout).toContain(TEXT);
  expect(p.rules()).toEqual({ ask: ['Bash(ssh *)', ...guards] });
  expect(p.read('.gitignore')).not.toContain(`/.hermit/${OLD}`);
}));

test('settings that are not valid JSON, which protect nothing, do not hold up the rename', withDir(async cwd => {
  const p = project(cwd);
  p.put('.claude/settings.local.json', `{ "permissions": { "ask": ["Edit(*.hermit/${OLD})"], } }`);
  expect((await p.start('startup')).stdout).toContain(TEXT);
  expect(p.read('.claude/settings.local.json')).toBe(`{ "permissions": { "ask": ["Edit(*.hermit/${NEW})"], } }`);
}));

test.skipIf(process.getuid?.() === 0)('a session that cannot get its instructions is told to do no work until they load', withDir(async cwd => {
  const p = project(cwd);
  fs.chmodSync(path.join(cwd, '.claude'), 0o555);
  try {
    for (const source of ['startup', 'clear', 'compact']) {
      const { stdout } = await p.start(source);
      expect(stdout).toContain('Do no work and run no routine.');
      expect(p.read(`.hermit/${OLD}`)).toBe(TEXT);
    }
  } finally { fs.chmodSync(path.join(cwd, '.claude'), 0o755); }
  expect((await p.start('startup')).stdout).toContain(TEXT);
  fs.rmSync(path.join(p.dir, NEW));
  fs.symlinkSync('gone.md', path.join(p.dir, NEW));
  expect((await p.start('compact')).stdout).toContain('Do no work and run no routine.');
}));

for (const [link, target] of [[NEW, OLD], [OLD, NEW]]) test(`${link} as a link to ${target} ends as one file with the text`, withDir(async cwd => {
  const p = project(cwd);
  if (target === NEW) fs.renameSync(path.join(p.dir, OLD), path.join(p.dir, NEW));
  fs.symlinkSync(target, path.join(p.dir, link));
  expect((await p.start('startup')).stdout).toContain(TEXT);
  expect(p.has(`.hermit/${OLD}`)).toBe(false);
  expect(fs.lstatSync(path.join(p.dir, NEW)).isFile()).toBe(true);
}));

test('a rule set only in the launch override moves too, and an upgrade does not take that for a stray edit', withDir(cwd => {
  const p = project(cwd, null);
  const file = '.hermit/claude-settings.json';
  p.put(file, JSON.stringify({ model: 'opus', permissions: { deny: [`Edit(*.hermit/${OLD})`] } }));
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  snapshotOperatorFiles(p.dir, id);
  renameInstructions(p.dir);
  expect(JSON.parse(p.read(file))).toEqual({ model: 'opus', permissions: { deny: [`Edit(*.hermit/${NEW})`] } });
  expect(auditScope(p.dir, id, 'hermitd@1.4.69#2', [], 'prose')).toMatchObject({ files: [] });
}));

test('a pattern shared by several agents keeps covering the ones not renamed yet', withDir(cwd => {
  const p = project(cwd);
  p.put('.gitignore', `**/.hermit/${OLD}\n`);
  p.put(`other/.hermit/${OLD}`, 'Other agent.');
  Bun.spawnSync(['git', 'init', '-q', cwd]);
  renameInstructions(p.dir);
  for (const file of [`.hermit/${NEW}`, `other/.hermit/${OLD}`]) {
    expect(Bun.spawnSync(['git', 'check-ignore', '-q', file], { cwd }).exitCode).toBe(0);
  }
}));

test('when git cannot answer, the new name is ignored anyway; without a repository nothing is written', withDir(cwd => {
  const p = project(cwd);
  p.put('.gitignore', `${OLD}\n`);
  fs.mkdirSync(path.join(cwd, '.git'));
  renameInstructions(p.dir);
  expect(p.read('.hermit/.gitignore')).toBe(`\n/${NEW}\n`);
  for (const file of ['.git', '.hermit/.gitignore', `.hermit/${NEW}`]) fs.rmSync(path.join(cwd, file), { recursive: true });
  p.put(`.hermit/${OLD}`, TEXT);
  renameInstructions(p.dir);
  expect(p.has('.hermit/.gitignore')).toBe(false);
}));

test('a new name that links to a file not there now is kept, and the session is told', withDir(async cwd => {
  const p = project(cwd);
  fs.symlinkSync('/nonexistent/policy.md', path.join(p.dir, NEW));
  expect((await p.start('startup')).stdout).toContain('Do no work and run no routine.');
  expect(fs.readlinkSync(path.join(p.dir, NEW))).toBe('/nonexistent/policy.md');
  expect(p.read(`.hermit/${OLD}`)).toBe(TEXT);
}));

test('lines and rules for another project keep its old name covered', withDir(cwd => {
  const p = project(cwd);
  p.put('.gitignore', `/.hermit/${OLD}\nother/.hermit/${OLD}\n`);
  p.put('.claude/settings.local.json', JSON.stringify({ permissions: { deny: [`Edit(${cwd}/.hermit/${OLD})`, `Edit(/srv/other/.hermit/${OLD})`] } }));
  renameInstructions(p.dir);
  expect(p.read('.gitignore')).toBe(`/.hermit/${NEW}\nother/.hermit/${OLD}\nother/.hermit/${NEW}\n`);
  expect(p.rules().deny).toEqual([`Edit(${cwd}/.hermit/${NEW})`, `Edit(/srv/other/.hermit/${OLD})`, `Edit(/srv/other/.hermit/${NEW})`]);
}));

const step: PendingStep = {
  id: 'hermitd@1.4.69#1', kind: 'script', plugin: 'hermitd', version: '1.4.69', text: 'Report both files', hash: 'hash',
  touches: [], plugin_root: PLUGIN_ROOT, run: 'instructions-check', verify: 'instructions-check',
};

test('both files: both kept and covered, the new one read, and one note in the upgrade report', withDir(async cwd => {
  const p = project(cwd);
  p.put(`.hermit/${NEW}`, 'You serve the warehouse.');
  const { stdout } = await p.start('startup');
  expect(stdout).toContain('You serve the warehouse.');
  expect(stdout).not.toContain(TEXT);
  expect(p.read(`.hermit/${OLD}`)).toBe(TEXT);
  expect(p.rules().ask.toSorted()).toEqual(['Bash(ssh *)', ...guards, ...old(guards)].toSorted());
  for (const name of [OLD, NEW]) expect(p.read('.gitignore').split('\n')).toContain(`/.hermit/${name}`);

  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  expect(await runScriptStep(p.dir, id, step, PLUGIN_ROOT)).toEqual({ status: 'done' });
  expect(await runScriptStep(p.dir, id, step, PLUGIN_ROOT)).toEqual({ status: 'done' });
  const { notes } = pendingNotePage(p.dir, id, 0);
  expect(notes).toHaveLength(1);
  expect(notes[0].text).toContain('follows only INSTRUCTIONS.md');

  fs.rmSync(path.join(p.dir, OLD));
  await p.start('startup');
  expect(p.rules().ask).toEqual(['Bash(ssh *)', ...guards]);
}));

test('a report interrupted before its step was recorded is not repeated', withDir(async cwd => {
  const p = project(cwd);
  p.put(`.hermit/${NEW}`, 'You serve the warehouse.');
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  await runScriptStep(p.dir, id, step, PLUGIN_ROOT);
  fs.rmSync(ledgerPath(p.dir));
  await runScriptStep(p.dir, id, { ...step, interrupted: true }, PLUGIN_ROOT);
  expect(pendingNotePage(p.dir, id, 0).notes).toHaveLength(1);
}));

// The 1.4.61 step as released: an agent that skipped it meets it after the rename.
test('a step from an older release works on the file under its new name', withDir(cwd => {
  const p = project(cwd);
  const changelog = fs.readFileSync(path.join(PLUGIN_ROOT, 'CHANGELOG.md'), 'utf8');
  const released = changelogEntries(changelog).flatMap(({ version, text }) => parseSteps('hermitd', version, text))
    .find(({ text, touches }) => text.includes('hermit-evolution') && touches.includes(`.hermit/${OLD}`))!;
  const pending = { ...released, plugin_root: PLUGIN_ROOT } as PendingStep;
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  renameInstructions(p.dir);
  const next = nextStep(p.dir, id, [pending]) as { text: string; touches: string[] };
  expect(next.text).toContain(`Check \`.hermit/${NEW}\``);
  expect(next.touches).toContain(`.hermit/${NEW}`);
  p.put(`.hermit/${NEW}`, 'Replaced by the step.');
  recordStep(p.dir, id, pending, 'done', {});
  expect(readLedger(p.dir).at(-1)).toMatchObject({ status: 'done', hash: released.hash, touched: [`.hermit/${NEW}`] });
}));

test('the upgrade step says nothing when there is one file', withDir(async cwd => {
  const p = project(cwd);
  await p.start('startup');
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  expect(await runScriptStep(p.dir, id, step, PLUGIN_ROOT)).toEqual({ status: 'done' });
  expect(pendingNotePage(p.dir, id, 0).notes).toEqual([]);
}));

// The offline pass takes its copies before the start that renames the file.
test('undoing an upgrade that began before the rename keeps the instructions', withDir(async cwd => {
  const p = project(cwd);
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  snapshotOperatorFiles(p.dir, id);
  await p.start('startup');
  expect(auditScope(p.dir, id, 'hermitd@1.4.69#2', [], 'prose')).toMatchObject({ files: [] });
  expect(restoreUpgradeFiles(p.dir, id)).toMatchObject({ files: [], operator_edits: [] });
  expect(p.read(`.hermit/${NEW}`)).toBe(TEXT);
  expect(p.has(`.hermit/${OLD}`)).toBe(false);
}));

test('a step that changed the instructions around the rename is undone through Edit, from the right copy', withDir(async cwd => {
  const p = project(cwd);
  const { attempt_id: id } = mint(p.dir, { source: 'evolve' });
  snapshotOperatorFiles(p.dir, id);
  p.put(`.hermit/${OLD}`, 'Overwritten by a step.');
  const stepId = 'hermitd@1.4.69#2';
  expect(auditScope(p.dir, id, stepId, [], 'prose')).toMatchObject({ files: [`.hermit/${OLD}`] });
  await p.start('startup');
  const back = resolveScope(p.dir, id, stepId, false) as { status: string; file: string; source: string };
  expect(back).toMatchObject({ status: 'operator_edit_required', file: `.hermit/${NEW}` });
  expect(fs.readFileSync(back.source, 'utf8')).toBe(TEXT);
  expect(p.has(`.hermit/${NEW}`)).toBe(true);
}));

test('setup on a folder with only the old file keeps its instructions', withDir(async cwd => {
  const p = project(cwd);
  for (const args of [[cwd], [cwd, '--reinit=true']]) {
    const result = await runScript('hatch-scaffold.ts', { args });
    expect(JSON.parse(result.stdout).operator_existed).toBe(true);
    expect(p.read(`.hermit/${NEW}`)).toBe(TEXT);
    expect(p.has(`.hermit/${OLD}`)).toBe(false);
  }
}));

test('the rename alone does not look like changed policy on the next start', withDir(async cwd => {
  const p = project(cwd);
  await p.start('startup');
  expect(JSON.parse(p.read('.hermit/state/context-clear.json')).policy_hash).toBe(contextPolicyHash(p.dir));
}));
