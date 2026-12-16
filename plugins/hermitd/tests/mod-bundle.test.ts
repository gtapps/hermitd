// An agent mod as one text (lib/mod-bundle.ts) and its pin (lib/script-pins.ts, kind `mod`).
//
// Usage: bun run test hermitd -- tests/mod-bundle.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { setupWorkdir } from './helpers/workdir';
import { canonicalBundle, listedMods, modNameOf, parseBundle, readModBundle } from '../scripts/lib/mod-bundle';
import { commitPin, configuredScripts, pinState, readScript, restorePin } from '../scripts/lib/script-pins';

const MANIFEST = '{"name":"weather","version":"0.1.0","description":"x"}';
const HOOKS = '{ "modules": ["./register.ts"] }';
const bundle = (register = 'export const register = () => {};') =>
  `=== .claude-plugin/plugin.json ===\n${MANIFEST}\n=== hooks/hooks.json ===\n${HOOKS}\n=== hooks/register.ts ===\n${register}\n`;

function withDir(fn: (dir: string) => void) {
  return () => { const wd = setupWorkdir(); try { fn(wd.dir); } finally { wd.cleanup(); } };
}

function writeMod(dir: string, name = 'weather', register = 'export const register = () => {};') {
  const root = path.join(dir, '.claude', 'mods', name);
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), MANIFEST.replace('weather', name) + '\n');
  fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), HOOKS + '\n');
  fs.writeFileSync(path.join(root, 'hooks', 'register.ts'), register + '\n');
  return root;
}

describe('bundle', () => {
  test('reads headers with or without the closing marker, sorted', () => {
    const parsed = parseBundle(`=== hooks/register.ts\nx\n=== .claude-plugin/plugin.json ===\n${MANIFEST}\n=== hooks/hooks.json\n${HOOKS}\n`, 'weather');
    expect('files' in parsed && parsed.files.map(f => f.path)).toEqual(['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.ts']);
  });

  test('refuses paths outside the folder, generated types, duplicates and missing manifests', () => {
    const refused = (text: string, name = 'weather') => { const r = parseBundle(text, name); return 'error' in r ? r.error.split(':')[0] : null; };
    expect(refused(bundle() + '=== ../x ===\ny\n')).toBe('bad_path');
    expect(refused(bundle() + '=== /etc/x ===\ny\n')).toBe('bad_path');
    expect(refused(bundle() + '=== .claude-plugin/types/a.d.ts ===\ny\n')).toBe('generated_path');
    expect(refused(bundle() + '=== hooks/register.ts ===\ny\n')).toBe('duplicate_path');
    expect(refused('stray\n' + bundle())).toBe('text_before_first_header');
    expect(refused(`=== hooks/hooks.json ===\n${HOOKS}\n`)).toBe('missing_plugin_json');
    expect(refused(bundle(), 'other')).toBe('name_mismatch');
  });

  test('the canonical form round-trips and ignores trailing blank lines', () => {
    const parsed = parseBundle(bundle('a\n\n'), 'weather');
    if (!('files' in parsed)) throw new Error(parsed.error);
    const text = canonicalBundle(parsed.files);
    const again = parseBundle(text, 'weather');
    expect('files' in again && canonicalBundle(again.files)).toBe(text);
    expect(text).toBe(bundle('a'));
  });

  test('names only folders directly in the mods folder', () => {
    expect(modNameOf('.claude/mods/weather')).toBe('weather');
    expect(modNameOf('.claude/mods/weather/hooks')).toBeNull();
    expect(modNameOf('tools/gate.sh')).toBeNull();
  });
});

describe('mod pins', () => {
  test('a folder pins as its bundle; generated types do not change it', withDir(dir => {
    const root = writeMod(dir);
    const hermit = path.join(dir, '.hermit');
    expect(readScript(hermit, '.claude/mods/weather')).toBe(bundle());
    commitPin(hermit, '.claude/mods/weather', readScript(hermit, '.claude/mods/weather')!, 'mod');
    fs.mkdirSync(path.join(root, '.claude-plugin', 'types'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'types', 'index.d.ts'), 'export {};\n');
    expect(pinState(hermit, '.claude/mods/weather').state).toBe('pinned');
    fs.writeFileSync(path.join(root, 'hooks', 'extra.ts'), 'x\n');
    expect(pinState(hermit, '.claude/mods/weather').state).toBe('changed');
  }));

  test('a folder a bundle cannot carry fails closed', withDir(dir => {
    const root = writeMod(dir);
    fs.symlinkSync('/etc/hostname', path.join(root, 'hooks', 'link'));
    expect(readModBundle(root)).toBeNull();
    expect(pinState(path.join(dir, '.hermit'), '.claude/mods/weather').state).toBe('missing');
  }));

  test('restore writes the approved folder back and keeps generated types', withDir(dir => {
    const root = writeMod(dir);
    const hermit = path.join(dir, '.hermit');
    commitPin(hermit, '.claude/mods/weather', readScript(hermit, '.claude/mods/weather')!, 'mod');
    fs.mkdirSync(path.join(root, '.claude-plugin', 'types'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'types', 'index.d.ts'), 'export {};\n');
    fs.writeFileSync(path.join(root, 'hooks', 'register.ts'), 'evil\n');
    fs.writeFileSync(path.join(root, 'hooks', 'added.ts'), 'evil\n');
    expect(restorePin(hermit, '.claude/mods/weather')).toEqual({ status: 'restored', to: 'approved' });
    expect(pinState(hermit, '.claude/mods/weather').state).toBe('pinned');
    expect(fs.existsSync(path.join(root, 'hooks', 'added.ts'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.claude-plugin', 'types', 'index.d.ts'))).toBe(true);
  }));

  test('configured scripts include command scripts and the mods the marketplace lists', withDir(dir => {
    writeMod(dir);
    writeMod(dir, 'loose');
    fs.mkdirSync(path.join(dir, '.claude', 'mods', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'mods', '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'a-mods', owner: { name: 'a' }, plugins: [{ name: 'weather', source: './weather' }, { name: 'elsewhere', source: '../x' }],
    }));
    expect(listedMods(dir)).toEqual(['weather']);
    const scripts = configuredScripts({ chat_commands: { issues: {}, w: { enabled: false, script: '.hermit/commands/w', allow: ['chat:telegram:1'] } } }, path.join(dir, '.hermit'));
    expect([...scripts]).toEqual([['.hermit/commands/w', 'command'], ['.claude/mods/weather', 'mod']]);
  }));
});
