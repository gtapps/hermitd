import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { leftoverDeclarations } from '../scripts/lib/evolve-leftover-check';
import { changelogEntries, OPERATOR_OWNED_FILES, parseSteps } from '../scripts/lib/upgrade-steps';
import { hermit, withDir } from './helpers/workdir';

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
  const scoped = parseSteps('hermitd', '2.0.0', '### Upgrade Instructions\n\n1. Edit the prompt.\n   touches: .hermit/INSTRUCTIONS.md\n2. **Operator action required:** Restart.');
  expect(scoped[0].legacy_scope).toBeUndefined();
});

test('removing an allowed list as the upgrade step says keeps the same operators', withDir(cwd => {
  const step = entries.flatMap(({ version, text }) => parseSteps('hermitd', version, text))
    .find(({ text }) => text.includes("set channels.<name>.operators '<JSON array>' &&"))!;
  expect(step).toMatchObject({ kind: 'prose', touches: ['.hermit/config.json'] });
  // The receipt summary cuts longer text, and the deferred question is resumed from it.
  expect(step.text.length).toBeLessThanOrEqual(1200);
  const file = hermit(cwd, 'config.json');
  const roles = () => {
    const { allowed_users, operators } = JSON.parse(fs.readFileSync(file, 'utf8')).channels.discord;
    // How a released version of that step's time read the lists: listed people only, the first one when none is named.
    return ['owner', 'helper', 'guest'].map(user => allowed_users && !allowed_users.includes(user) ? 'none'
      : (operators ?? allowed_users.slice(0, 1)).includes(user) ? 'operator' : 'member');
  };
  const command = step.text.match(/`([^`]+ && [^`]+ unset channels\.<name>\.allowed_users)`/)![1]
    .replaceAll('.hermit/bin/hermitd-run settings-edit', `bun '${path.join(import.meta.dir, '../scripts/settings-edit.ts')}'`)
    .replaceAll('<name>', 'discord').replace('<JSON array>', '["owner"]');
  // Without `operators` the first listed ID; with it, the IDs that are also on the list.
  for (const operators of [undefined, ['owner', 'guest']]) {
    const home = { enabled: true, default_chat_id: 'home', allowed_users: ['owner', 'helper'], operators };
    fs.writeFileSync(file, JSON.stringify({ channels: { discord: home } }));
    expect(roles()).toEqual(['operator', 'member', 'none']);
    expect(spawnSync('bash', ['-c', command], { cwd, encoding: 'utf8' }).status).toBe(0);
    expect(roles()).toEqual(['operator', 'member', 'member']);
  }
}));
