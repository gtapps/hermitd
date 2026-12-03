// The .hermit/bin/ha-agent-lab stub that stored task checks call: it must find
// the current plugin root without a baked plugin path.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTmp, tmpPath } from './helpers';

afterAll(cleanupTmp);

const PLUGIN_ROOT = join(import.meta.dir, '..');
const STUB = join(PLUGIN_ROOT, 'state-templates', 'bin', 'ha-agent-lab');

function run(env: Record<string, string>) {
  const result = Bun.spawnSync([STUB, '--help'], {
    env: { PATH: process.env.PATH ?? '', HOME: tmpPath(), ...env },
  });
  return { exit: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function configWith(count: number): string {
  const config = tmpPath();
  for (let i = 0; i < count; i++) {
    const plugins = join(config, 'plugins', 'marketplaces', `m${i}`, 'plugins');
    mkdirSync(plugins, { recursive: true });
    symlinkSync(PLUGIN_ROOT, join(plugins, 'hermitd-homeassistant'));
  }
  return config;
}

test('env override runs the plugin CLI', () => {
  const result = run({ HERMIT_HA_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_CONFIG_DIR: configWith(0) });
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain('usage: ha_agent_lab');
});

test('marketplace scan finds the installed plugin', () => {
  const result = run({ CLAUDE_CONFIG_DIR: configWith(1) });
  expect(result.exit).toBe(0);
  expect(result.stdout).toContain('usage: ha_agent_lab');
});

test('a foreign env override is ignored in favor of the scan', () => {
  const result = run({ HERMIT_HA_PLUGIN_ROOT: tmpPath(), CLAUDE_CONFIG_DIR: configWith(1) });
  expect(result.exit).toBe(0);
  expect(result.stderr).toContain('does not point at hermitd-homeassistant');
});

test('two marketplaces providing the plugin fail loud', () => {
  const result = run({ CLAUDE_CONFIG_DIR: configWith(2) });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain('Ambiguous');
});

test('no install exits nonzero', () => {
  const result = run({ CLAUDE_CONFIG_DIR: configWith(0) });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain('plugin not found');
});
