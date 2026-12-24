import { test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { LearnedSkills } from '../scripts/lib/learned-skills';
import { markGuest } from '../scripts/lib/guest-marker';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
const { freshDir, cleanup } = freshDirFactory('skill-lint-');
afterAll(cleanup);
function hookOpts(dir: string, payload: Record<string, unknown>) {
  return { cwd: dir, env: { AGENT_DIR: path.join(dir, '.hermit') }, stdin: JSON.stringify(payload) };
}
async function write(dir: string, content: string, name = 'sample') {
  const file = path.join(dir, '.claude/skills', name, 'SKILL.md');
  const opts = hookOpts(dir, { tool_name: 'Write', session_id: 'resident', tool_input: { file_path: file, content } });
  await runScript('skill-guard.ts', opts);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content);
  return runScript('skill-lint.ts', opts);
}
function fixture() { const dir = freshDir(); fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true }); return dir; }
test('post hook records create then patch and emits warnings as context', async () => {
  const dir = fixture();
  expect((await write(dir, '---\nname: sample\ndescription: Test\n---\nSteps')).exitCode).toBe(0);
  const result = await write(dir, '---\nname: sample\ndescription: Test\n---\n[ref](references/missing.md)');
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('Missing reference');
  expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('no restart or new session');
  const ledger = fs.readFileSync(path.join(dir, '.hermit/state/skill-ledger.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(ledger.map(row => row.action)).toEqual(['create', 'patch']);
  expect(ledger[1].lint.warnings.length).toBe(1);
});
test('post hook corrects changed skills after Edit and Bash, but not references or guests', async () => {
  const editedDir = fixture();
  await write(editedDir, '---\nname: sample\n---\nSteps');
  const file = path.join(editedDir, '.claude/skills/sample/SKILL.md');
  const edit = hookOpts(editedDir, {
    tool_name: 'Edit', session_id: 'resident', tool_input: { file_path: file, old_string: 'Steps', new_string: 'Updated steps' },
  });
  await runScript('skill-guard.ts', edit);
  fs.writeFileSync(file, '---\nname: sample\n---\nUpdated steps');
  const editResult = await runScript('skill-lint.ts', edit);
  expect(JSON.parse(editResult.stdout).hookSpecificOutput.additionalContext).toContain('no restart or new session');

  const bashDir = fixture();
  const skillFile = path.join(bashDir, '.claude/skills/sample/SKILL.md');
  fs.mkdirSync(path.dirname(skillFile), { recursive: true });
  fs.writeFileSync(skillFile, '---\nname: sample\n---\nSteps');
  const bash = hookOpts(bashDir, { tool_name: 'Bash', session_id: 'resident', duration_ms: 60_000 });
  const bashResult = await runScript('skill-lint.ts', bash);
  expect(JSON.parse(bashResult.stdout).hookSpecificOutput.additionalContext).toContain('no restart or new session');

  const freshBashDir = fixture();
  const freshBash = hookOpts(freshBashDir, { tool_name: 'Bash', session_id: 'resident', duration_ms: 60_000 });
  expect((await runScript('skill-lint.ts', freshBash)).stdout).toBe('');

  const referenceDir = fixture();
  await write(referenceDir, '---\nname: sample\n---\nSteps');
  const reference = path.join(referenceDir, '.claude/skills/sample/references/guide.md');
  fs.mkdirSync(path.dirname(reference), { recursive: true });
  fs.writeFileSync(reference, 'Guide');
  const referenceOpts = hookOpts(referenceDir, {
    tool_name: 'Write', session_id: 'resident', tool_input: { file_path: reference, content: 'Guide' },
  });
  await runScript('skill-guard.ts', referenceOpts);
  expect((await runScript('skill-lint.ts', referenceOpts)).stdout).toBe('');

  const worker = hookOpts(bashDir, { tool_name: 'Bash', session_id: 'resident', agent_id: 'worker', duration_ms: 60_000 });
  expect((await runScript('skill-lint.ts', worker)).stdout).toBe('');

  markGuest(path.join(bashDir, '.hermit/state'), 'visitor');
  const guest = hookOpts(bashDir, { tool_name: 'Bash', session_id: 'visitor', duration_ms: 60_000 });
  expect((await runScript('skill-lint.ts', guest)).stdout).toBe('');
});
test('post hook exits 2 for each lint error and leaves written content', async () => {
  for (const text of ['---\nname: sample', '---\nname: [\n---\n', '---\nname: other\n---\n', '---\nname: BAD\n---\n']) {
    const dir = fixture(); const result = await write(dir, text);
    expect(result.exitCode).toBe(2); expect(result.stderr.length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(dir, '.claude/skills/sample/SKILL.md'), 'utf8')).toBe(text);
    expect(fs.readFileSync(path.join(dir, '.hermit/state/skill-ledger.jsonl'), 'utf8')).toContain('errors');
  }
});

test('invalid folder names reach lint and still record the write', async () => {
  const dir = fixture();
  const result = await write(dir, '---\nname: Bad_Name\n---\nSteps', 'Bad_Name');
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('Invalid skill name');
  expect(fs.readFileSync(path.join(dir, '.hermit/state/skill-ledger.jsonl'), 'utf8')).toContain('Bad_Name');
});

const skill = (body: string, extra = '') => `---\nname: sample\ndescription: Test\n${extra}---\n${body}`;
const bashCall = (dir: string, extra: Record<string, unknown> = {}) =>
  runScript('skill-lint.ts', hookOpts(dir, { tool_name: 'Bash', session_id: 'resident', duration_ms: 1000, ...extra }));
const actions = (dir: string) => new LearnedSkills(path.join(dir, '.hermit')).ledger().map(row => row.action);
test('rollback after a shell write restores the text from just before it', async () => {
  const dir = fixture(); const file = path.join(dir, '.claude/skills/sample/SKILL.md');
  const rollback = () => runScript('skills.ts', { args: ['rollback', 'sample'], cwd: dir, env: { AGENT_DIR: path.join(dir, '.hermit') } });
  await write(dir, skill('v1')); await write(dir, skill('v2'));
  fs.writeFileSync(file, skill('v3'));
  expect((await bashCall(dir)).exitCode).toBe(0);
  expect(actions(dir)).toEqual(['create', 'patch', 'patch']);
  await rollback(); expect(fs.readFileSync(file, 'utf8')).toBe(skill('v2'));
  // The rollback itself ran through Bash and is not a new change.
  await bashCall(dir);
  expect(actions(dir)).toEqual(['create', 'patch', 'patch', 'rollback']);
  await rollback(); expect(fs.readFileSync(file, 'utf8')).toBe(skill('v1'));
  expect(JSON.parse((await rollback()).stdout).reason).toBe('no_revision');
});
test('shell writes that break the rules are reported and left in place', async () => {
  const dir = fixture(); const folder = path.join(dir, '.claude/skills/sample');
  await write(dir, skill('v1'));
  const broken = skill('Passo !`id`', 'allowed-tools: Bash\n').replace('name: sample', 'name: other');
  fs.writeFileSync(path.join(folder, 'SKILL.md'), broken);
  fs.mkdirSync(path.join(folder, 'scripts')); fs.writeFileSync(path.join(folder, 'scripts/run.sh'), 'id');
  const result = await bashCall(dir);
  expect(result.exitCode).toBe(2);
  for (const text of ['Learned skill sample', 'must equal folder name', 'allowed-tools', 'may contain only', 'skills rollback sample']) expect(result.stderr).toContain(text);
  expect(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')).toBe(broken);
  expect((await bashCall(dir)).exitCode).toBe(0);
});
test('a references change and lint warnings are caught after Bash', async () => {
  const dir = fixture(); const folder = path.join(dir, '.claude/skills/sample');
  await write(dir, skill('v1'));
  fs.mkdirSync(path.join(folder, 'references')); fs.writeFileSync(path.join(folder, 'references/guide.md'), '!`id`');
  expect((await bashCall(dir)).stderr).toContain('Inline shell blocks');
  fs.writeFileSync(path.join(folder, 'SKILL.md'), skill('[ref](references/missing.md)'));
  expect((await bashCall(dir)).stdout).toContain('sample: Missing reference');
});
test('a change outside the command window is saved without a report', async () => {
  const dir = fixture(); const lib = new LearnedSkills(path.join(dir, '.hermit'));
  await write(dir, skill('v1'));
  fs.writeFileSync(path.join(lib.skillDir('sample'), 'SKILL.md'), skill('!`id`'));
  expect(lib.saveChanged(Date.now() + 60_000)).toEqual([]);
  expect(actions(dir)).toEqual(['create']);
  const history = path.join(lib.state, 'skill-history/sample');
  expect(fs.readFileSync(path.join(history, fs.readdirSync(history).sort().at(-1)!, 'SKILL.md'), 'utf8')).toBe(skill('!`id`'));
  expect(lib.restoreRevision('sample')).toBe(true);
  expect(fs.readFileSync(path.join(lib.skillDir('sample'), 'SKILL.md'), 'utf8')).toBe(skill('v1'));
});
test('Bash checks leave operator skills alone and skip workers and guests', async () => {
  const dir = fixture(); const root = path.join(dir, '.claude/skills');
  fs.mkdirSync(path.join(root, 'operator/scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'operator/SKILL.md'), '---\nname: other\nallowed-tools: Bash\n---\n!`id`');
  expect((await bashCall(dir)).exitCode).toBe(0);
  expect(fs.existsSync(path.join(dir, '.hermit/state/skill-history'))).toBe(false);
  expect(actions(dir)).toEqual([]);
  await write(dir, skill('v1')); fs.writeFileSync(path.join(root, 'sample/SKILL.md'), skill('!`id`'));
  markGuest(path.join(dir, '.hermit/state'), 'visitor');
  for (const extra of [{ agent_id: 'worker' }, { session_id: 'visitor' }]) {
    const result = await bashCall(dir, extra);
    expect([result.exitCode, result.stdout, result.stderr]).toEqual([0, '', '']);
  }
  expect(actions(dir)).toEqual(['create']);
});
test('overlapping hooks save one change once and keep the older revisions', async () => {
  const dir = fixture(); const file = path.join(dir, '.claude/skills/sample/SKILL.md');
  for (const version of ['v1', 'v2', 'v3', 'v4']) await write(dir, skill(version));
  fs.writeFileSync(file, skill('v5'));
  await Promise.all(Array.from({ length: 6 }, () => bashCall(dir)));
  const history = path.join(dir, '.hermit/state/skill-history/sample');
  expect(fs.readdirSync(history).sort().map(name => fs.readFileSync(path.join(history, name, 'SKILL.md'), 'utf8')))
    .toEqual(['v1', 'v2', 'v3', 'v4', 'v5'].map(version => skill(version)));
  expect(actions(dir).length).toBe(5);
});
test('a learned skill replaced by a link is reported', async () => {
  const dir = fixture(); const file = path.join(dir, '.claude/skills/sample/SKILL.md');
  await write(dir, skill('v1'));
  fs.writeFileSync(path.join(dir, 'elsewhere.md'), skill('!`id`')); fs.rmSync(file); fs.symlinkSync(path.join(dir, 'elsewhere.md'), file);
  const result = await bashCall(dir);
  expect(result.exitCode).toBe(2); expect(result.stderr).toContain('may not contain links: SKILL.md');
});
test('a skill folder replaced by a link has its real text saved and checked', async () => {
  const dir = fixture(); const folder = path.join(dir, '.claude/skills/sample'); const other = path.join(dir, 'other');
  await write(dir, skill('v1'));
  fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'SKILL.md'), skill('v2'));
  fs.rmSync(folder, { recursive: true }); fs.symlinkSync(other, folder);
  await bashCall(dir);
  fs.writeFileSync(path.join(other, 'SKILL.md'), skill('!`id`'));
  expect((await bashCall(dir)).stderr).toContain('Inline shell blocks');
  const lib = new LearnedSkills(path.join(dir, '.hermit'));
  expect(lib.restoreRevision('sample')).toBe(true);
  expect(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')).toBe(skill('v2'));
  // The folder behind the link is not hermitd's to change.
  expect(fs.readFileSync(path.join(other, 'SKILL.md'), 'utf8')).toBe(skill('!`id`'));
});
test('a busy history keeps lint feedback and stays inside the hook timeout', async () => {
  const dir = fixture(); const lib = new LearnedSkills(path.join(dir, '.hermit'));
  await write(dir, skill('v1')); lib.record('second', 'create');
  fs.mkdirSync(lib.skillDir('second')); fs.writeFileSync(path.join(lib.skillDir('second'), 'SKILL.md'), 'x');
  const lock = path.join(lib.state, 'skill-history.lock');
  fs.writeFileSync(lock, String(process.pid));
  const result = await write(dir, '---\nname: other\n---\n');
  expect(result.exitCode).toBe(2); expect(result.stderr).toContain('must equal folder name');
  const started = Date.now();
  expect((await bashCall(dir)).exitCode).toBe(0);
  expect(Date.now() - started).toBeLessThan(3000);
  fs.unlinkSync(lock);
  expect(lib.restoreRevision('sample')).toBe(true);
  expect(fs.readFileSync(path.join(lib.skillDir('sample'), 'SKILL.md'), 'utf8')).toBe(skill('v1'));
});
