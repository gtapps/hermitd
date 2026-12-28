import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScriptStep } from '../../plugins/hermitd/scripts/evolve-steps';
import { mint } from '../../plugins/hermitd/scripts/lib/upgrade-attempt';
import { changelogEntries, parseSteps } from '../../plugins/hermitd/scripts/lib/upgrade-steps';
import { hermit, withDir } from '../../plugins/hermitd/tests/helpers/workdir';
import { unreleasedEntries } from '../../scripts/changelog';

const root = path.resolve(import.meta.dir, '../../plugins/hermitd');
// The entry moves from changelog.d/ to CHANGELOG.md at the release.
const { version, text } = changelogEntries(`## [Unreleased]\n\n${unreleasedEntries('hermitd')}\n\n${fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')}`)
  .find(entry => entry.text.includes('migrate ask-rules'))!;

test('the upgrade takes back every ask rule 1.4.68 added and keeps the lab\'s, with no model', withDir(async cwd => {
  const dir = hermit(cwd);
  // 1.4.68 seeded today's `hardened` list as ask rules, with the instructions file under its old name.
  const seeds = JSON.parse(fs.readFileSync(path.join(root, 'state-templates/deny-patterns.json'), 'utf8').replaceAll('INSTRUCTIONS.md', 'OPERATOR.md'));
  const settings = path.join(cwd, '.claude/settings.local.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ permissions: { ask: [...seeds.hardened, 'Bash(lab-deploy *)'], deny: seeds.deny } }));
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state/hatch-options.json'), JSON.stringify({ target: 'local' }));
  fs.renameSync(path.join(dir, 'INSTRUCTIONS.md'), path.join(dir, 'OPERATOR.md'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    _hermit_versions: { hermitd: '1.4.68' }, approvals: 'open', enroll_chats: 'open', approval_chats: 'console', channels: {}, routines: [],
  }));

  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const steps = parseSteps('hermitd', version, text).filter(step => step.kind === 'script');
  for (const step of steps) expect([step.run, await runScriptStep(dir, id, { ...step, plugin_root: root })]).toEqual([step.run, { status: 'done' }]);

  expect(JSON.parse(fs.readFileSync(settings, 'utf8')).permissions.ask).toEqual(['Bash(lab-deploy *)']);
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  expect(config).not.toHaveProperty('enroll_chats');
  expect(config).not.toHaveProperty('approval_chats');
}), 60_000);
