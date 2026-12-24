import { test, expect, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWrite, lint, LearnedSkills } from '../scripts/lib/learned-skills';

const draft = (name = 'sample', extra = '', body = 'Steps') => `---\nname: ${name}\ndescription: Example\n${extra}---\n${body}`;
test('write fence checks every deny reason and preserves existing keys', () => {
  for (const key of ['allowed-tools', 'model', 'context', 'agent']) {
    const text = draft('sample', `${key}: test\n`);
    expect(checkWrite('SKILL.md', '', text)).toContain(key);
    expect(checkWrite('SKILL.md', text, text + '\nMore')).toBeNull();
  }
  for (const body of ['!`echo hi`', '```!echo hi\n```']) {
    const text = draft('sample', '', body);
    expect(checkWrite('SKILL.md', '', text)).toContain('shell');
    expect(checkWrite('SKILL.md', text, text)).toBeNull();
  }
  expect(checkWrite('scripts/run.ts', '', '')).toContain('only');
  expect(checkWrite('references/../run.ts', '', '')).toContain('only');
  expect(checkWrite('SKILL.md', '', 'x'.repeat(20001))).toContain('20,000');
  expect(checkWrite('references/guide.md', '', 'Guide')).toBeNull();
  expect(checkWrite('templates/example.md', '', 'Example')).toBeNull();
  expect(checkWrite('SKILL.md', '', draft('sample', 'argument-hint: input\n'))).toBeNull();
});
test('lint checks frontmatter, names, and four warnings', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const dir = path.join(temp, 'sample'); fs.mkdirSync(dir);
  try {
    for (const text of ['---\nname: sample', '---\nname: [\n---\n', draft('other'), draft('BAD')]) {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
      expect(lint(dir).errors.length).toBeGreaterThan(0);
    }
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: Example\n---\nSteps');
    expect(lint(dir).errors).toEqual([]);
    fs.writeFileSync(path.join(dir, 'SKILL.md'), draft('sample', `when_to_use: ${'a'.repeat(1600)}\n`, '[ref](references/missing.md) #1 #2 #3 #4 #5 ' + 'b'.repeat(12001)));
    expect(lint(dir).errors).toEqual([]);
    expect(lint(dir).warnings.length).toBe(4);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('history keeps five whole folders; ledger owns learned, pins and archive-once', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  try {
    expect(lib.isLearned('sample')).toBe(false);
    lib.record('sample', 'patch'); expect(lib.isLearned('sample')).toBe(false);
    lib.record('sample', 'create'); expect(lib.isLearned('sample')).toBe(true);
    lib.record('sample', 'pin'); expect(lib.pins().has('sample')).toBe(true);
    lib.record('sample', 'unpin'); expect(lib.pins().size).toBe(0);
    for (let n = 0; n < 7; n++) {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), draft());
      fs.writeFileSync(path.join(dir, 'references', 'value'), String(n));
      lib.saveRevision('sample');
    }
    expect(fs.readdirSync(path.join(lib.state, 'skill-history', 'sample')).length).toBe(5);
    fs.writeFileSync(path.join(dir, 'references', 'value'), 'changed');
    expect(lib.restoreRevision('sample')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'references', 'value'), 'utf8')).toBe('6');
    expect(lib.archive('sample')).toBe(true);
    expect(lib.archivedOnce().has('sample')).toBe(true);
    expect(lib.restore('sample')).toBe(true);
    expect(lib.archivedOnce().has('sample')).toBe(true);
    expect(lib.archive('operator')).toBe(false);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('changedSince finds recent skills and ignores missing or incomplete roots', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  try {
    expect(lib.changedSince(Date.now() - 60_000)).toBe(false);
    fs.mkdirSync(lib.root, { recursive: true });
    fs.mkdirSync(path.join(lib.root, 'incomplete'));
    fs.writeFileSync(path.join(lib.root, 'stray'), 'not a skill folder');
    expect(lib.changedSince(Date.now() + 60_000)).toBe(false);
    fs.mkdirSync(path.join(lib.root, 'complete'));
    fs.writeFileSync(path.join(lib.root, 'complete', 'SKILL.md'), '---\nname: complete\n---\nSteps');
    expect(lib.changedSince(Date.now() - 60_000)).toBe(true);
    expect(lib.changedSince(Date.now() + 60_000)).toBe(false);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('an unchanged folder adds no revision and cannot push older ones out', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  const history = path.join(lib.state, 'skill-history');
  try {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), draft());
    fs.writeFileSync(path.join(dir, 'references', 'a.md'), 'a');
    fs.symlinkSync('a.md', path.join(dir, 'references', 'link.md'));
    lib.record('sample', 'create');
    for (let n = 0; n < 7; n++) lib.saveRevision('sample');
    expect(fs.readdirSync(path.join(history, 'sample')).length).toBe(1);
    expect(fs.readdirSync(history)).toEqual(['sample']);
    // Deleting a file is a change too, and rollback brings it back.
    fs.rmSync(path.join(dir, 'references', 'a.md'));
    expect(lib.saveChanged(0).map(report => report.skill)).toEqual(['sample']);
    expect(lib.restoreRevision('sample')).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'references', 'link.md'), 'utf8')).toBe('a');
    expect(lib.saveChanged(0)).toEqual([]);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('a rollback cut off halfway is finished by the next one, not reversed', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  const read = () => ['SKILL.md', 'references/a.md'].map(file => fs.readFileSync(path.join(dir, file), 'utf8'));
  try {
    for (const text of ['A', 'B', 'C']) {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), text); fs.writeFileSync(path.join(dir, 'references', 'a.md'), text);
      lib.saveRevision('sample');
    }
    // Stopped while copying the restored text, then after the undone revision left history.
    const copy = spyOn(fs, 'cpSync').mockImplementationOnce(() => { throw new Error('stopped'); });
    expect(() => lib.restoreRevision('sample')).toThrow('stopped');
    copy.mockRestore();
    expect(read()).toEqual(['C', 'C']);
    const move = fs.renameSync;
    const swap = spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(from) === dir) throw new Error('stopped'); move(from, to); });
    expect(() => lib.restoreRevision('sample')).toThrow('stopped');
    swap.mockRestore();
    expect(read()).toEqual(['C', 'C']);
    expect(lib.restoreRevision('sample')).toBe(true); expect(read()).toEqual(['B', 'B']);
    expect(lib.restoreRevision('sample')).toBe(true); expect(read()).toEqual(['A', 'A']);
    expect(lib.restoreRevision('sample')).toBe(false);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('revisions sort in save order within a millisecond and after the clock moves back', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md'); const history = path.join(lib.state, 'skill-history', 'sample');
  // A revision an older version named: its number comes from another process's clock.
  const old = path.join(history, `2026-01-01T00-00-00.000Z-${'987654321'.padStart(24, '0')}`);
  fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'SKILL.md'), 'A');
  try {
    for (const [text, time] of [['B', '2026-01-01T00:00:00.000Z'], ['C', '2025-12-31T23:00:00.000Z'], ['D', '2026-01-01T00:00:00.001Z']]) {
      fs.writeFileSync(file, text);
      const clock = spyOn(Date.prototype, 'toISOString').mockReturnValue(time);
      lib.saveRevision('sample'); clock.mockRestore();
    }
    expect(fs.readdirSync(history).sort().map(name => fs.readFileSync(path.join(history, name, 'SKILL.md'), 'utf8'))).toEqual(['A', 'B', 'C', 'D']);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('a read-only folder in one skill does not stop saves and rollbacks', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); const file = path.join(dir, 'SKILL.md'); const references = path.join(dir, 'references');
  fs.mkdirSync(references, { recursive: true }); fs.mkdirSync(lib.skillDir('other'));
  const scratch = path.join(lib.state, 'skill-history.tmp');
  try {
    fs.writeFileSync(file, 'A'); lib.saveRevision('sample');
    fs.writeFileSync(file, 'B'); fs.writeFileSync(path.join(references, 'a.md'), 'B'); lib.saveRevision('sample');
    fs.chmodSync(references, 0o555);
    expect(lib.restoreRevision('sample')).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('A');
    for (const text of ['one', 'two']) { fs.writeFileSync(path.join(lib.skillDir('other'), 'SKILL.md'), text); lib.saveRevision('other'); }
    expect(lib.restoreRevision('other')).toBe(true);
    expect(fs.readFileSync(path.join(lib.skillDir('other'), 'SKILL.md'), 'utf8')).toBe('one');
  } finally {
    const left = fs.existsSync(scratch) ? fs.readdirSync(scratch).map(name => path.join(scratch, name, 'references')) : [];
    for (const folder of [references, ...left]) if (fs.existsSync(folder)) fs.chmodSync(folder, 0o755);
    fs.rmSync(temp, { recursive: true });
  }
});
test('rollback refuses a missing skill folder', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'A'); lib.saveRevision('sample');
    fs.rmSync(dir, { recursive: true });
    expect(lib.restoreRevision('sample')).toBe(false); expect(fs.existsSync(dir)).toBe(false);
  } finally { fs.rmSync(temp, { recursive: true }); }
});
test('a file holding a link target is not mistaken for the link', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'learned-'));
  const lib = new LearnedSkills(path.join(temp, '.hermit'));
  const dir = lib.skillDir('sample'); const file = path.join(dir, 'references', 'a.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, 'SKILL.md'), draft()); fs.writeFileSync(file, 'link:../SKILL.md');
    lib.record('sample', 'create'); lib.saveRevision('sample');
    fs.rmSync(file); fs.symlinkSync('../SKILL.md', file);
    expect(lib.saveChanged(0)[0]?.errors.join()).toContain('may not contain links');
  } finally { fs.rmSync(temp, { recursive: true }); }
});
