import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { leftoverDeclarations } from '../scripts/lib/evolve-leftover-check';
import { changelogEntries, OPERATOR_OWNED_FILES, parseSteps } from '../scripts/lib/upgrade-steps';

const changelog = fs.readFileSync(path.join(import.meta.dir, '../CHANGELOG.md'), 'utf8');
const entries = changelogEntries(changelog);
const real = (version: string) => parseSteps('hermitd', version, entries.find(entry => entry.version === version)!.text);

test('released prose is grouped and leftover markers retain their exact declaration text', () => {
  const steps = real('1.4.33');
  expect(steps.map(step => [step.id, step.kind])).toEqual([
    ['hermitd@1.4.33#1', 'prose'], ['hermitd@1.4.33#2', 'marker'], ['hermitd@1.4.33#3', 'prose'],
  ]);
  expect(steps[0].text).toContain('Inspect installed routines');
  expect(steps[1].marker).toBe('leftover_check');
  const declarations = leftoverDeclarations([{ plugin: 'hermitd', slice: changelog }]);
  const legacy = entries.flatMap(({ version, text }) => text.split('\n')
    .filter(line => /^\s*(?:\d+\.\s+)?\*\*Leftover check:\*\*/.test(line))
    .map(text => ({ plugin: 'hermitd', version, text })));
  expect(declarations).toEqual(legacy);
});

test('joins repeated Upgrade Instructions and preserves conditional prose and fences', () => {
  const repeated = real('1.2.42');
  expect(repeated).toHaveLength(1);
  expect(repeated[0].text).toContain('dashboard-design');
  expect(repeated[0].text).toContain('heartbeat-restart');
  expect(repeated[0].text).toContain('session_on_watch');
  const fenced = real('1.0.39');
  expect(fenced).toHaveLength(1);
  expect(fenced[0].text).toContain('- Review proposals/');
  expect(fenced[0].text).toContain('quality_gate.tier');
  const onYes = real('1.0.25');
  expect(onYes.some(step => step.kind === 'prose' && step.text.includes('On **Yes**:') && step.text.includes('On **No**:'))).toBe(true);
});

test('tagged core commands split prose, while sibling commands stay prose', () => {
  const text = [
    '### Upgrade Instructions',
    'Run `/hermitd:hermit-evolve`. The evolve skill handles:',
    '1. Keep the existing file.',
    '2. [script] Check stale temporary files.',
    '   run: state-tmp-sweep .hermit',
    '   verify: state-tmp-sweep .hermit --check',
    '3. Save the prompt.',
    '   touches: `.hermit/resident-prompt.md`, .claude/skills/**',
    '4. **Operator action required:** Restart the image.',
  ].join('\n');
  const parsed = parseSteps('hermitd', '2.0.0', text);
  expect(parsed.map(step => step.kind)).toEqual(['prose', 'script', 'prose', 'marker']);
  expect(parsed[0].text).not.toContain('The evolve skill handles');
  expect(parsed[1]).toMatchObject({
    id: 'hermitd@2.0.0#2', run: 'state-tmp-sweep .hermit', verify: 'state-tmp-sweep .hermit --check',
  });
  expect(parsed[2].touches).toEqual(['.hermit/resident-prompt.md', '.claude/skills/**']);
  expect(parseSteps('sibling', '2.0.0', text)[1]).toMatchObject({ kind: 'prose', tagged_script: true });
  expect(parseSteps('hermitd', '2.0.0', text.replace('Check stale', 'Check    stale'))[1].hash).toBe(parsed[1].hash);
  expect(OPERATOR_OWNED_FILES).toContain('.claude/skills/**');
  expect(OPERATOR_OWNED_FILES).toContain('.hermit/config.json');
});

test('ignores pseudo-steps and headings inside fenced examples', () => {
  const text = '### Upgrade Instructions\n1. Read the example:\n\n~~~md\n## [9.9.9]\n- [script] fake\n~~~\n2. Continue.';
  expect(parseSteps('hermitd', '1.0.0', text).map(step => step.kind)).toEqual(['prose']);
  expect(changelogEntries('## [1.0.0]\n' + text).map(entry => entry.version)).toEqual(['1.0.0']);
});

test('only an entry with no touches or script item keeps its prose unscoped', () => {
  expect(real('1.4.42')[0]).toMatchObject({ kind: 'prose', legacy_scope: true });
  const scoped = parseSteps('hermitd', '2.0.0', '### Upgrade Instructions\n\n1. Edit the prompt.\n   touches: .hermit/OPERATOR.md\n2. **Operator action required:** Restart.');
  expect(scoped[0].legacy_scope).toBeUndefined();
});
