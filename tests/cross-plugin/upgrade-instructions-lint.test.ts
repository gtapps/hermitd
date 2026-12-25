import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { changelogEntries } from '../../plugins/hermitd/scripts/lib/upgrade-steps';
import { unreleased as unreleasedEntries } from '../../scripts/changelog';
import { compareReleasedSteps, lintEntries } from '../lib/upgrade-instructions-lint';

const root = path.resolve(import.meta.dir, '../..');
const unreleased = (items: string) => '## [Unreleased]\n\n### Upgrade Instructions\n\n' + items;

const slugs = fs.readdirSync(path.join(root, 'plugins'))
  .filter(slug => fs.existsSync(path.join(root, 'plugins', slug, 'CHANGELOG.md')));

test('all plugins pass the unreleased instruction lint', () => {
  expect(slugs.flatMap(slug => lintEntries(slug, `## [Unreleased]\n\n${unreleasedEntries(slug)}`))).toEqual([]);
});

test('unreleased entries are files in changelog.d, not a section of CHANGELOG.md', () => {
  const misplaced = slugs.filter(slug => changelogEntries(fs.readFileSync(path.join(root, 'plugins', slug, 'CHANGELOG.md'), 'utf8'))
    .some(({ version }) => version === 'Unreleased'));
  expect(misplaced.map(slug => `move [Unreleased] from plugins/${slug}/CHANGELOG.md to plugins/${slug}/changelog.d/<branch>.md`)).toEqual([]);
});

test('flags unsafe scripts, protected writes, sibling tags, bad touches and operator wording', () => {
  const script = '- [script] Check stale files.\n  run: state-tmp-sweep .hermit\n  verify: state-tmp-sweep .hermit --check';
  expect(lintEntries('hermitd-dev', unreleased(script))).toEqual([expect.stringContaining('runs as prose')]);
  const content = unreleased([
    '- [script] Malformed.\n  run: bash unsafe',
    '- [script] Permission change.\n  run: settings-edit .hermit/config.json set permission_mode auto\n  verify: settings-edit .hermit/config.json get permission_mode',
    '- Ask the hermit to run `hermitd update`.\n  touches: ../outside',
    '- **Operator action required:** Run `hermitd restart`.',
    '- Keep the literal `hermit` field.',
  ].join('\n'));
  expect(lintEntries('hermitd', content)).toEqual([
    expect.stringContaining('allowlisted run and verify'),
    expect.stringContaining('settings ask'),
    expect.stringContaining('invalid touches glob'),
    expect.stringContaining('use agent'),
    expect.stringContaining('host command needs'),
  ]);
});

test('released steps compare by id and hash without linting their wording', () => {
  const previous = '## [1.0.0]\n### Upgrade Instructions\n- Tell the hermit.\n';
  expect(lintEntries('hermitd', previous, new Set(['1.0.0']))).toEqual([]);
  expect(compareReleasedSteps('hermitd', previous, previous.replace('Tell the', 'Tell    the'))).toEqual([]);
  expect(compareReleasedSteps('hermitd', previous, previous.replace('Tell', 'Ask'))).toEqual([
    'hermitd@1.0.0#1: released upgrade step changed',
  ]);
});
