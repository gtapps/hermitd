import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changelogEntries, parseSteps } from '../../plugins/hermitd/scripts/lib/upgrade-steps';
import { combine, entryFiles, release, unreleasedEntries } from '../../scripts/changelog';

const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true }); });

const HISTORY = '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n### Fixed\n\n- Old fix.\n';
function project(entries: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-')); roots.push(root);
  fs.mkdirSync(path.join(root, 'plugins/p/changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins/p/CHANGELOG.md'), HISTORY);
  for (const [name, text] of Object.entries(entries)) fs.writeFileSync(path.join(root, 'plugins/p/changelog.d', name), text);
  return root;
}

const FIRST = `### Fixed

- First fix.

### Upgrade Instructions

1. [script] Sweep.
   run: state-tmp-sweep .hermit
   verify: state-tmp-sweep .hermit --check

**Operator action required:** Run \`hermitd restart\`.
`;
const SECOND = `### Upgrade Instructions

1. Read the file:
   \`\`\`sh
# not a heading
   \`\`\`
   touches: .hermit/HEARTBEAT.md

### Added

- Second thing,
  on two lines.

### Fixed

- Second fix.
`;
const COMBINED = `### Added

- Second thing,
  on two lines.

### Fixed

- First fix.
- Second fix.

### Upgrade Instructions

1. [script] Sweep.
   run: state-tmp-sweep .hermit
   verify: state-tmp-sweep .hermit --check
2. Read the file:
   \`\`\`sh
# not a heading
   \`\`\`
   touches: .hermit/HEARTBEAT.md

**Operator action required:** Run \`hermitd restart\`.`;

test('combines entries by section in numeric file order, with steps renumbered and notes last', () => {
  const root = project({ '1000-second.md': SECOND, '999-first.md': FIRST, 'notes.txt': 'ignored' });
  expect(entryFiles('p', root).map(file => path.basename(file))).toEqual(['999-first.md', '1000-second.md']);
  expect(unreleasedEntries('p', root)).toBe(COMBINED);
  expect(parseSteps('hermitd', '1.0.1', COMBINED).map(step => step.kind)).toEqual(['script', 'prose', 'marker']);
});

test('numbered and bulleted notes also go after the steps of later files', () => {
  const upgrade = (text: string) => ({ name: 'x.md', text: `### Upgrade Instructions\n\n${text}` });
  expect(combine([
    upgrade('1. First step.\n2. **Operator action required:** Restart.\n- **Leftover check:** Old name.\n  Ask once.'),
    upgrade('- Second step.'),
  ])).toBe('### Upgrade Instructions\n\n1. First step.\n2. Second step.\n\n**Operator action required:** Restart.\n\n**Leftover check:** Old name.\n  Ask once.');
});

test('a combined entry parses into the same steps as its files', () => {
  const texts = [
    '1. **Note:** Example only.\n   run: state-tmp-sweep .hermit\n   verify: state-tmp-sweep .hermit --check',
    '1. [script] No directives.\n2. **Leftover check:** Old name.',
  ].map(text => `### Upgrade Instructions\n\n${text}`);
  const kinds = (text: string) => parseSteps('hermitd', '1.0.1', text).map(step => step.kind);
  expect(kinds(combine(texts.map(text => ({ name: 'x.md', text }))))).toEqual(texts.flatMap(kinds));
});

test('release writes the dated entry above the history and deletes the files', () => {
  const root = project({ '999-first.md': FIRST, '1000-second.md': SECOND });
  release('p', '1.0.1', '2026-02-02', root);
  expect(fs.readFileSync(path.join(root, 'plugins/p/CHANGELOG.md'), 'utf8'))
    .toBe(HISTORY.replace('## [1.0.0]', () => `## [1.0.1] - 2026-02-02\n\n${COMBINED}\n\n## [1.0.0]`));
  expect(entryFiles('p', root)).toEqual([]);
  expect(() => release('p', '1.0.2', '2026-02-03', root)).toThrow('has no entries');
});

test('release refuses a version that is already in the changelog and keeps the files', () => {
  const root = project({ '999-first.md': FIRST });
  expect(() => release('p', '1.0.0', '2026-02-02', root)).toThrow('already there');
  expect(entryFiles('p', root)).toHaveLength(1);
});

test('a plugin without entries has nothing unreleased', () => {
  const root = project();
  expect(unreleasedEntries('p', root)).toBe('');
  fs.rmdirSync(path.join(root, 'plugins/p/changelog.d'));
  expect(unreleasedEntries('p', root)).toBe('');
});

test('text the combined entry would lose or misplace is an error naming the file', () => {
  for (const [text, problem] of [
    ['### Fixes\n\n- One.', 'heading must be one of'],
    ['## [Unreleased]\n\n### Fixed\n\n- One.', 'heading must be one of'],
    ['- No heading.', 'expected a list item'],
    ['### Fixed\n\nPlain text.', 'expected a list item'],
    ['### Fixed\n\n- One.\nnot indented', 'expected a list item'],
    ['### Upgrade Instructions\n\n1. One.\n   ```sh\n   ls', 'never closed'],
    ['### Upgrade Instructions\n\n1. \n   [script] Sweep.', 'expected a list item'],
    ['### Upgrade Instructions\n\n**Move the file** before cleanup.', 'expected a list item'],
    ['### Fixed\n\n**Operator action required:** Restart.', 'expected a list item'],
    ['### Upgrade Instructions\n\n1. One.\n\n**Note:** Read by the parser as part of the step above.', 'expected a list item'],
    ['### Upgrade Instructions\n', 'no list items under ### Upgrade Instructions'],
    ['### Fixed\n\n### Added\n\n- One.', 'no list items under ### Fixed'],
    ['', 'no list items under any heading'],
  ]) {
    expect(() => combine([{ name: 'bad.md', text }])).toThrow(problem);
    expect(() => combine([{ name: 'bad.md', text }])).toThrow('bad.md');
  }
});

test('a real release entry comes back unchanged', () => {
  const changelog = fs.readFileSync(path.resolve(import.meta.dir, '../../plugins/hermitd/CHANGELOG.md'), 'utf8');
  const body = changelogEntries(changelog).find(entry => entry.version === '1.4.68')!.text.split('\n').slice(2).join('\n');
  expect(combine([{ name: 'x', text: body }])).toBe(body);
});

test('two PRs with their own entries merge without a conflict', () => {
  const root = project();
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stderr: 'pipe' });
    if (run.exitCode !== 0) throw new Error(run.stdout.toString() + run.stderr.toString());
  };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  for (const [branch, text] of [['1-first', FIRST], ['2-second', SECOND]]) {
    git('checkout', '-q', '-b', branch, 'main');
    fs.mkdirSync(path.join(root, 'plugins/p/changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(root, `plugins/p/changelog.d/${branch}.md`), text);
    git('add', '-A');
    git('commit', '-qm', branch);
  }
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '--no-edit', '1-first');
  git('merge', '-q', '--no-ff', '--no-edit', '2-second');
  expect(unreleasedEntries('p', root)).toBe(COMBINED);
});
