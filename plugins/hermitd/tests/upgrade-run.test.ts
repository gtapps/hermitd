import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { upgradeRun } from '../scripts/upgrade-run';
import { mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger } from '../scripts/lib/upgrade-ledger';
import { hermit, withDir } from './helpers/workdir';

function fixture(cwd: string, prose = '') {
  const dir = hermit(cwd);
  fs.writeFileSync(path.join(dir, 'config.json'), '{"_hermit_versions":{"hermitd":"1.0.0"}}');
  const root = path.join(cwd, 'plugin');
  for (const folder of ['.claude-plugin', 'state-templates/bin', 'scripts']) fs.mkdirSync(path.join(root, folder), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), '{"version":"1.0.1"}');
  fs.writeFileSync(path.join(root, 'state-templates/config.json.template'), '{}');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'),
    '## [1.0.1]\n\n### Upgrade Instructions\n\n' + prose +
    '- [script] Check stale temporary files.\n  run: state-tmp-sweep .hermit\n  verify: state-tmp-sweep .hermit --check\n');
  fs.writeFileSync(path.join(root, 'scripts/state-tmp-sweep.ts'), "console.log('OK');");
  const list = path.join(cwd, 'plugins.json');
  fs.writeFileSync(list, '[]');
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  return { dir, id, root, list };
}

test('offline runs deterministic scripts and finalizes once', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  const first = await upgradeRun(dir, id, 'offline', root, list);
  expect(first).toMatchObject({ state: 'finalized', needs_model: false, steps_pending: 0 });
  expect(readLedger(dir)).toMatchObject([{ status: 'done' }]);
  const receipt = readReceipt(dir, id);
  expect(await upgradeRun(dir, id, 'full', root, list)).toEqual(first);
  expect(readReceipt(dir, id)).toEqual(receipt);
}));

test('full stops at the first prose instruction', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd, '- Review the customized prompt.\n');
  expect(await upgradeRun(dir, id, 'full', root, list)).toMatchObject({
    state: 'migrating', needs_model: true, steps_pending: 2, finalized: null,
  });
  expect(readLedger(dir)).toEqual([]);
}));

test('pre-build leaves script execution and finalize for the next context', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  expect(await upgradeRun(dir, id, 'pre-build', root, list)).toMatchObject({ steps_pending: 1, finalized: null });
  expect(readLedger(dir)).toEqual([]);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))._hermit_versions.hermitd).toBe('1.0.0');
}));

test('the old container Bun does not end an upgrade before the image is built', withDir(async cwd => {
  const { dir, id, root, list } = fixture(cwd);
  const meta = path.join(root, '.claude-plugin/hermit-meta.json');
  fs.writeFileSync(meta, '{"required_bun_version":">=99.0.0"}');
  await upgradeRun(dir, id, 'pre-build', root, list);
  expect(readReceipt(dir, id).some(row => row.event === 'blocked')).toBe(false);
  expect(readLedger(dir)).toEqual([]);
  expect(await upgradeRun(dir, id, 'offline', root, list)).toMatchObject({ state: 'blocked' });
  expect(readReceipt(dir, id).at(-1)).toMatchObject({ event: 'blocked', reason: 'bun_below_floor' });
}));
