import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, current, mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger } from '../scripts/lib/upgrade-ledger';
import { PLUGIN_ROOT, runBash } from './helpers/run';
import { hermit, withDir } from './helpers/workdir';

const MANIFEST = '.claude-plugin/plugin.json';

function fixture(cwd: string, route: 'marketplace' | 'env', pinned: boolean) {
  const dir = hermit(cwd);
  const cfg = path.join(cwd, 'profile');
  const root = path.join(cfg, 'plugins', 'cache', 'mp', 'hermitd', '1.0.1');
  fs.mkdirSync(root, { recursive: true });
  for (const folder of ['scripts', 'mod', 'state-templates', '.claude-plugin']) {
    fs.cpSync(path.join(PLUGIN_ROOT, folder), path.join(root, folder), { recursive: true });
  }
  fs.writeFileSync(path.join(root, MANIFEST), '{"name":"hermitd","version":"1.0.1"}');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), [
    '## [1.0.1]', '', '### Upgrade Instructions', '',
    '- Review the customized prompt.',
    '- [script] Check stale temporary files.',
    '  run: state-tmp-sweep .hermit',
    '  verify: state-tmp-sweep .hermit --check', '',
  ].join('\n'));
  const marketplace = path.join(cfg, 'plugins', 'marketplaces', 'mp', 'plugins');
  fs.mkdirSync(marketplace, { recursive: true });
  if (route === 'marketplace') fs.symlinkSync(PLUGIN_ROOT, path.join(marketplace, 'hermitd'));
  fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'hermitd@mp': [{ scope: 'local', projectPath: pinned ? cwd : path.join(cwd, 'other'), installPath: root, version: '1.0.1' }] },
  }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, '{"_hermit_versions":{"hermitd":"1.0.0"}}');
  fs.writeFileSync(path.join(dir, 'state', 'runtime.json'), JSON.stringify({ config_dir: cfg }));
  const runner = path.join(dir, 'bin', 'hermitd-run');
  fs.mkdirSync(path.dirname(runner));
  fs.copyFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'bin', 'hermitd-run'), runner);
  const bin = path.join(cwd, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n[ "$*" = "plugin list --json" ] || exit 1\necho "[]"\n', { mode: 0o755 });
  const env = {
    AGENT_DIR: dir,
    CLAUDE_CONFIG_DIR: cfg,
    HERMIT_PLUGIN_ROOT: route === 'env' ? PLUGIN_ROOT : '',
    PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH ?? ''}`,
  };
  const run = async (...args: string[]) => {
    const r = await runBash(runner, { cwd, env, args });
    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  return { dir, root, config, run, cfg, env };
}

for (const route of ['marketplace', 'env'] as const) {
  test(`hermitd-run from ${route} routes the upgrade to the pin and stamps it`, withDir(async cwd => {
    const f = fixture(cwd, route, true);
    const { attempt_id: id } = mint(f.dir, { source: 'evolve' });
    const attempt = ['--attempt', id];
    const upgrade = () => f.run('upgrade-run', ...attempt, '--context', 'full');
    expect(await upgrade()).toMatchObject({ state: 'migrating', needs_model: true, steps_pending: 2 });
    const step = await f.run('evolve-steps', 'next', ...attempt);
    expect(step).toMatchObject({ plugin_root: f.root, text: '- Review the customized prompt.' });
    expect(await f.run('evolve-steps', 'record', step.id, 'done', ...attempt)).toMatchObject({ status: 'done' });
    expect(await upgrade()).toMatchObject({ state: 'finalized', needs_model: false, steps_pending: 0 });
    expect(readLedger(f.dir)).toMatchObject([{ kind: 'prose', status: 'done' }, { kind: 'script', status: 'done' }]);
    expect(JSON.parse(fs.readFileSync(f.config, 'utf8'))._hermit_versions.hermitd).toBe('1.0.1');
  }));
}

test('hermitd-run uses the launched marketplace copy without a pin for this project', withDir(async cwd => {
  const f = fixture(cwd, 'marketplace', false);
  const marketplaceVersion = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, MANIFEST), 'utf8')).version;
  expect(await f.run('evolve-plan', f.dir)).toMatchObject({ to: marketplaceVersion, loaded_core_unpinned: false });
}));

test('boot joins the installed attempt and dispatches through the equivalent loaded copy', withDir(async cwd => {
  const { dir, root, config, run, cfg, env } = fixture(cwd, 'marketplace', true);
  const version = '1.0.1-07c8acec9d03';
  const pin = path.join(path.dirname(root), version);
  fs.cpSync(root, pin, { recursive: true });
  fs.mkdirSync(path.join(root, '.in_use'));
  fs.writeFileSync(path.join(root, '.in_use', 'session'), 'active');
  fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2, plugins: { 'hermitd@mp': [{ scope: 'local', projectPath: cwd, installPath: pin, version }] },
  }));
  const state = path.join(dir, 'state');
  fs.writeFileSync(path.join(state, '.boot-id'), 'boot');
  fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ config_dir: cfg, cc_session_id: 'session' }));
  const { attempt_id: id } = mint(dir, { source: 'update' });
  appendEvent(dir, id, 'stage', { stage: 'confirmed', state: 'updating' });
  appendEvent(dir, id, 'stage', { stage: 'pins_moved', state: 'updating', installed: { hermitd: version } });
  appendEvent(dir, id, 'stage', { stage: 'restarting', state: 'restarting' });
  const boot = Bun.spawnSync([process.execPath, path.join(root, 'scripts/harness-mod.ts'), 'loaded', 'session'], {
    cwd, env: { ...process.env, ...env, HERMIT_RESIDENT: '1' },
  });
  expect(boot.stdout.toString()).toContain('"decision":"ok"');
  expect(current(dir)?.stages.restarted).toBeTruthy();
  const queue = path.join(state, 'harness-queue');
  const entries = fs.readdirSync(queue).map(name => JSON.parse(fs.readFileSync(path.join(queue, name), 'utf8')));
  expect(entries).toMatchObject([{ commands: [{ arg: `unattended ${id}` }] }]);
  const attempt = ['--attempt', id];
  const upgrade = () => run('upgrade-run', ...attempt, '--context', 'full');
  expect(await upgrade()).toMatchObject({ state: 'migrating' });
  const step = await run('evolve-steps', 'next', ...attempt);
  expect(step.plugin_root).toBe(root);
  await run('evolve-steps', 'record', step.id, 'done', ...attempt);
  expect(await upgrade()).toMatchObject({ state: 'finalized' });
  expect(JSON.parse(fs.readFileSync(config, 'utf8'))._hermit_versions.hermitd).toBe('1.0.1');
}));

test('a different migration blocks the runner with both roots in the receipt', withDir(async cwd => {
  const { dir, root, config, env } = fixture(cwd, 'marketplace', true);
  const loaded = root + '-other';
  fs.cpSync(root, loaded, { recursive: true });
  fs.appendFileSync(path.join(loaded, 'scripts/state-tmp-sweep.ts'), '\n// changed');
  const { attempt_id: id } = mint(dir, { source: 'evolve' });
  const result = Bun.spawnSync([
    process.execPath, path.join(loaded, 'scripts/upgrade-run.ts'), '--attempt', id, '--context', 'full',
  ], { cwd, env: { ...process.env, ...env } });
  expect(JSON.parse(result.stdout.toString()).state).toBe('blocked');
  expect(readReceipt(dir, id).at(-1)).toMatchObject({
    event: 'blocked', reason: 'loaded_core_unpinned',
    detail: { executing_root: loaded, pins: [root], reason: 'payload_differs' },
  });
  expect(JSON.parse(fs.readFileSync(config, 'utf8'))._hermit_versions.hermitd).toBe('1.0.0');
}));
