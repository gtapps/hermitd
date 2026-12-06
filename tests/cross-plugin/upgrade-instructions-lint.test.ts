import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { compareReleasedSteps, lintUnreleased } from '../lib/upgrade-instructions-lint';

const root = path.resolve(import.meta.dir, '../..');
const unreleased = (items: string) => '## [Unreleased]\n\n### Upgrade Instructions\n\n' + items;

test('all plugins pass the Unreleased instruction lint', () => {
  const plugins = path.join(root, 'plugins');
  const issues = fs.readdirSync(plugins).flatMap(slug => {
    const file = path.join(plugins, slug, 'CHANGELOG.md');
    return fs.existsSync(file) ? lintUnreleased(slug, fs.readFileSync(file, 'utf8')) : [];
  });
  expect(issues).toEqual([]);
});

test('flags unsafe scripts, protected writes, sibling tags, bad touches and operator wording', () => {
  const script = '- [script] Check stale files.\n  run: state-tmp-sweep .hermit\n  verify: state-tmp-sweep .hermit --check';
  expect(lintUnreleased('hermitd-dev', unreleased(script))).toEqual([expect.stringContaining('runs as prose')]);
  const content = unreleased([
    '- [script] Malformed.\n  run: bash unsafe',
    '- [script] Permission change.\n  run: settings-edit .hermit/config.json set permission_mode auto\n  verify: settings-edit .hermit/config.json get permission_mode',
    '- Ask the hermit to run `hermitd update`.\n  touches: ../outside',
    '- **Operator action required:** Run `hermitd restart`.',
    '- Keep the literal `hermit` field.',
  ].join('\n'));
  expect(lintUnreleased('hermitd', content)).toEqual([
    expect.stringContaining('allowlisted run and verify'),
    expect.stringContaining('settings ask'),
    expect.stringContaining('invalid touches glob'),
    expect.stringContaining('use agent'),
    expect.stringContaining('host command needs'),
  ]);
});

test('released steps compare by id and hash without linting their wording', () => {
  const previous = '## [1.0.0]\n### Upgrade Instructions\n- Tell the hermit.\n';
  expect(lintUnreleased('hermitd', previous)).toEqual([]);
  expect(compareReleasedSteps('hermitd', previous, previous.replace('Tell the', 'Tell    the'))).toEqual([]);
  expect(compareReleasedSteps('hermitd', previous, previous.replace('Tell', 'Ask'))).toEqual([
    'hermitd@1.0.0#1: released upgrade step changed',
  ]);
});
