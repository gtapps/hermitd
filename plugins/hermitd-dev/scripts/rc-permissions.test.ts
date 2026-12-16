import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { permissionDiff } from './rc-permissions';

const script = '/plugins/hermitd-dev/scripts/rc-server.ts';
const old = 'Bash(.hermit/bin/hermitd-run rc-server start)';
const custom = ['Bash(.hermit/bin/hermitd-run rc-server *)', 'Bash(git status)', 'Read(README.md)'];

test('clean/default configuration never gains an RC grant', () => {
  expect(permissionDiff([], script, false, false)).toEqual({ add: [], remove: [] });
});

test('only exact legacy grants are in the removal diff and opt-in is per exact command', () => {
  const allow = [...custom, old];
  const diff = permissionDiff(allow, script, true, false);
  expect(diff).toEqual({ remove: [old], add: ['start', 'status', 'stop', 'gc'].map(verb => 'Bash(bun ' + script + ' ' + verb + ')') });
  const applied = [...allow.filter(rule => !diff.remove.includes(rule)), ...diff.add];
  expect(applied).toEqual([...custom, ...diff.add]);
  expect(permissionDiff(applied, script, true, false)).toEqual({ add: [], remove: [] });
  expect(permissionDiff(applied, script, true, true).add).toEqual(['Bash(bun ' + script + ' sweep)']);
  expect(() => permissionDiff([], '/tmp/*/rc-server.ts', true, true)).toThrow('unsupported_plugin_path');
});

test('an install path with spaces still permits a legacy-only diff', () => {
  const withSpaces = '/path with spaces/rc-server.ts';
  expect(permissionDiff([old, ...custom], withSpaces, false, false)).toEqual({ add: [], remove: [old] });
  expect(() => permissionDiff([old], withSpaces, true, false)).toThrow('unsupported_plugin_path');
});

test('reading an affected configuration cannot apply a declined change or modify custom fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-grants-'));
  const file = path.join(dir, '.claude/settings.local.json');
  fs.mkdirSync(path.dirname(file));
  const content = JSON.stringify({ custom: true, permissions: { allow: [...custom, old], deny: ['Bash(no)'] } });
  fs.writeFileSync(file, content);
  try {
    for (const mode of ['legacy-only', 'gate', 'gate-and-sweep']) {
      const result = Bun.spawnSync([process.execPath, path.join(import.meta.dir, 'rc-permissions.ts'), mode], { cwd: dir });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).files['.claude/settings.local.json'].remove).toEqual([old]);
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }
    expect(fs.existsSync(path.join(dir, '.claude/settings.json'))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true }); }
});
