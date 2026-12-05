import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir } from './helpers/workdir';
import { loadedCoreUnpinned, pinnedCoreRoots } from '../scripts/lib/core-pin';
import { finalize } from '../scripts/evolve-finalize';

/** A project whose agent records `configDir` as its Claude Code profile, with the given core pins. */
function project(pins: object[] | null) {
  const wd = setupWorkdir();
  const hermitDir = path.join(wd.dir, '.hermit');
  const configDir = path.join(wd.dir, 'profile');
  fs.writeFileSync(path.join(hermitDir, 'state', 'runtime.json'), JSON.stringify({ config_dir: configDir }));
  if (pins) {
    fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': pins } }));
  }
  const cache = (version: string) => {
    const root = path.join(configDir, 'plugins', 'cache', 'hermitd', 'hermitd', version);
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hermitd', version }));
    return root;
  };
  return { wd, hermitDir, configDir, cache };
}

const pin = (scope: string, projectPath: string | undefined, installPath: string) =>
  ({ scope, ...(projectPath ? { projectPath } : {}), installPath, version: path.basename(installPath) });

describe('core pin', () => {
  test('a dependency-fetched copy is unpinned while the project pins an older one in both scopes', () => {
    const p = project([]);
    try {
      const pinned = p.cache('1.4.47');
      const fetched = p.cache('1.4.49');
      const pins = [pin('project', p.wd.dir, pinned), pin('local', p.wd.dir, pinned)];
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': pins } }));
      expect(pinnedCoreRoots(p.hermitDir)).toEqual([pinned, pinned]);
      expect(loadedCoreUnpinned(p.hermitDir, fetched)).toBe(true);
      expect(loadedCoreUnpinned(p.hermitDir, pinned)).toBe(false);
    } finally { p.wd.cleanup(); }
  });

  test('user scope counts; another project\'s pin, no file or no entry never block', () => {
    const p = project(null);
    try {
      const loaded = p.cache('1.4.49');
      // No installed_plugins.json: a development or --plugin-dir install.
      expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(false);
      const write = (pins: object[]) => {
        fs.mkdirSync(path.join(p.configDir, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': pins } }));
      };
      write([pin('project', '/elsewhere', p.cache('1.4.40'))]);
      expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(false);
      write([pin('user', undefined, loaded), pin('project', p.wd.dir, p.cache('1.4.47'))]);
      expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(false);
    } finally { p.wd.cleanup(); }
  });

  test('evolve-finalize refuses to stamp an unpinned copy and leaves config untouched', () => {
    const p = project([]);
    try {
      const pinned = p.cache('1.4.47');
      const fetched = p.cache('1.4.49');
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': [pin('project', p.wd.dir, pinned)] } }));
      const original = '{"_hermit_versions":{"hermitd":"1.4.47"}}';
      fs.writeFileSync(path.join(p.hermitDir, 'config.json'), original);
      const refused = finalize({ hermitDir: p.hermitDir, core: '1.4.49', pluginRoot: fetched, siblings: [] });
      expect(refused.ok).toBe(false);
      expect(refused.errors.map(e => e.code)).toContain('core_unpinned');
      expect(fs.readFileSync(path.join(p.hermitDir, 'config.json'), 'utf8')).toBe(original);
      // The pinned copy itself stamps as before.
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': [pin('project', p.wd.dir, fetched)] } }));
      expect(finalize({ hermitDir: p.hermitDir, core: '1.4.49', pluginRoot: fetched, siblings: [] }).ok).toBe(true);
    } finally { p.wd.cleanup(); }
  });
});
