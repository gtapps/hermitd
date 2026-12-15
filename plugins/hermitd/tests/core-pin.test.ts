import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { setupWorkdir } from './helpers/workdir';
import { runPinnedScript, runScript, PLUGIN_ROOT } from './helpers/run';
import { loadedCoreUnpinned, pinnedCoreRoot, pinnedCoreRoots, targetCoreRoot } from '../scripts/lib/core-pin';
import { coreInstallPath } from '../scripts/lib/update-sequence';
import { MOD_LOADED_FILE } from '../scripts/lib/harness-mod';
import { finalize } from '../scripts/evolve-finalize';

/** A project whose agent records `configDir` as its Claude Code profile, with the given core pins. */
function project(pins: object[] | null) {
  const wd = setupWorkdir();
  const hermitDir = path.join(wd.dir, '.hermit');
  const configDir = path.join(wd.dir, 'profile');
  fs.writeFileSync(path.join(hermitDir, 'state', 'runtime.json'), JSON.stringify({ config_dir: configDir }));
  const writePins = (pins: readonly object[]) => {
    fs.mkdirSync(path.join(configDir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': pins } }));
  };
  if (pins) writePins(pins);
  const cache = (version: string) => {
    const root = path.join(configDir, 'plugins', 'cache', 'hermitd', 'hermitd', version);
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hermitd', version }));
    return root;
  };
  return { wd, hermitDir, configDir, cache, writePins };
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

  test('a pin spelled through a symlink matches the real path a script runs from', () => {
    const p = project([]);
    try {
      const pinned = p.cache('1.4.51');
      const link = path.join(p.wd.dir, 'linked-profile');
      fs.symlinkSync(p.configDir, link);
      const viaLink = path.join(link, path.relative(p.configDir, pinned));
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': [pin('local', p.wd.dir, viaLink)] } }));
      expect(loadedCoreUnpinned(p.hermitDir, fs.realpathSync(pinned))).toBe(false);
    } finally { p.wd.cleanup(); }
  });

  test('ranks applicable pins using the update sequence scope order', () => {
    const p = project([]);
    try {
      const local = p.cache('local');
      const projectRoot = p.cache('project');
      const user = p.cache('user');
      const pins = [
        pin('user', undefined, user),
        pin('project', p.wd.dir, projectRoot),
        pin('local', p.wd.dir, local),
        { scope: 'local', projectPath: p.wd.dir },
      ];
      for (const [entries, expected] of [[pins, local], [pins.slice(0, 2), projectRoot], [pins.slice(0, 1), user]] as const) {
        p.writePins(entries);
        expect(pinnedCoreRoot(p.hermitDir)).toBe(expected);
        expect(coreInstallPath(entries.map(entry => ({ ...entry, id: 'hermitd@hermitd', enabled: true })), p.wd.dir)).toBe(expected);
      }
    } finally { p.wd.cleanup(); }
  });

  test('matches a symlink-spelled project path', () => {
    const p = project([]);
    try {
      const root = p.cache('local');
      const linkedProject = path.join(p.wd.dir, 'linked-project');
      fs.symlinkSync(p.wd.dir, linkedProject);
      p.writePins([pin('local', linkedProject, root)]);
      expect(pinnedCoreRoots(p.hermitDir)).toEqual([root]);
      expect(pinnedCoreRoot(p.hermitDir)).toBe(root);
    } finally { p.wd.cleanup(); }
  });

  test('prefers the fresh loaded root and ranks pins only without a fresh root', () => {
    const p = project([]);
    try {
      const local = p.cache('local');
      const user = p.cache('user');
      p.writePins([pin('local', p.wd.dir, local), pin('user', undefined, user)]);
      const state = path.join(p.hermitDir, 'state');
      fs.writeFileSync(path.join(p.hermitDir, 'config.json'), '{}');
      fs.writeFileSync(path.join(state, '.boot-id'), 'boot');
      fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ config_dir: p.configDir, cc_session_id: 'session' }));
      const record = path.join(state, MOD_LOADED_FILE);
      expect(targetCoreRoot(p.hermitDir)).toBe(local);
      const fresh = { session_id: 'session', boot_id: 'boot', root: user };
      for (const [loaded, expected] of [
        [fresh, user],
        [{ ...fresh, root: p.cache('unpinned') }, null],
        [{ ...fresh, session_id: 'old-session' }, local],
        [{ ...fresh, boot_id: 'old-boot' }, local],
        [{ ...fresh, root: undefined }, local],
      ] as const) {
        fs.writeFileSync(record, JSON.stringify(loaded));
        expect(targetCoreRoot(p.hermitDir)).toBe(expected);
      }
    } finally { p.wd.cleanup(); }
  });

  test('requires config.json even when the profile has a user pin', () => {
    const p = project([]);
    try {
      p.writePins([pin('user', undefined, p.cache('user'))]);
      expect(targetCoreRoot(p.hermitDir)).toBeNull();
    } finally { p.wd.cleanup(); }
  });

  test('pinned-root prints nothing and exits zero without a hermit directory', async () => {
    const p = project(null);
    try {
      const r = await runScript('lib/core-pin.ts', {
        cwd: p.wd.dir,
        args: ['pinned-root'],
        env: { AGENT_DIR: path.join(p.wd.dir, 'missing', '.hermit') },
      });
      expect(r).toEqual({ exitCode: 0, stdout: '', stderr: '' });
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

  // A managed session exports the marketplace checkout as CLAUDE_PLUGIN_ROOT, and every Bash
  // call inherits it. The plan must judge and read the copy it runs from.
  const plan = async (p: ReturnType<typeof project>, envRoot: string) => {
    fs.writeFileSync(path.join(p.hermitDir, 'config.json'), JSON.stringify({ _hermit_versions: { hermitd: '0.0.1' } }));
    fs.writeFileSync(path.join(p.wd.dir, 'plugins.json'), '[]');
    const r = await runPinnedScript('evolve-plan.ts', p.hermitDir, [p.hermitDir, `--plugin-list-json=${path.join(p.wd.dir, 'plugins.json')}`],
      { env: { CLAUDE_PLUGIN_ROOT: envRoot } });
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };

  test('evolve-plan run from the pinned copy is pinned whatever CLAUDE_PLUGIN_ROOT says', async () => {
    const p = project([]);
    try {
      const marketplace = p.cache('9.9.9');
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': [pin('local', p.wd.dir, PLUGIN_ROOT)] } }));
      const d = await plan(p, marketplace);
      expect(d.loaded_core_unpinned).toBe(false);
      expect(d.to).toBe(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version);
    } finally { p.wd.cleanup(); }
  });

  test('evolve-plan run from an unpinned copy stays unpinned when CLAUDE_PLUGIN_ROOT names the pin', async () => {
    const p = project([]);
    try {
      const pinned = p.cache('1.4.47');
      fs.writeFileSync(path.join(p.configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'hermitd@hermitd': [pin('local', p.wd.dir, pinned)] } }));
      expect((await plan(p, pinned)).loaded_core_unpinned).toBe(true);
    } finally { p.wd.cleanup(); }
  });
});

test('equal manifests cannot hide changed migrations or escaping links', () => {
  const p = project([]);
  try {
    const loaded = p.cache('1.4.59');
    const pinned = loaded + '-07c8acec9d03';
    const migration = path.join(loaded, 'scripts', 'migration.ts');
    fs.mkdirSync(path.dirname(migration));
    fs.writeFileSync(migration, 'before');
    fs.cpSync(loaded, pinned, { recursive: true });
    p.writePins([pin('user', undefined, pinned)]);
    const config = path.join(p.hermitDir, 'config.json');
    const original = '{"_hermit_versions":{"hermitd":"1.4.58"}}';
    fs.writeFileSync(config, original);
    expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(false);
    fs.writeFileSync(migration, 'after!');
    expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(true);
    const result = finalize({ hermitDir: p.hermitDir, core: '1.4.59', pluginRoot: loaded, siblings: [] });
    expect(result.errors.map(error => error.code)).toContain('core_unpinned');
    expect(fs.readFileSync(config, 'utf8')).toBe(original);
    fs.writeFileSync(migration, 'before');
    for (const root of [loaded, pinned]) fs.symlinkSync(config, path.join(root, 'escape'));
    expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(true);
  } finally { p.wd.cleanup(); }
});

test('a shadowed user pin allows its exact path but not a separately fetched copy', () => {
  const p = project([]);
  try {
    const user = p.cache('1.4.59');
    const copy = user + '-copy';
    fs.cpSync(user, copy, { recursive: true });
    p.writePins([pin('user', undefined, user), pin('local', p.wd.dir, p.cache('1.4.58'))]);
    expect(loadedCoreUnpinned(p.hermitDir, user)).toBe(false);
    expect(loadedCoreUnpinned(p.hermitDir, copy)).toBe(true);
  } finally { p.wd.cleanup(); }
});

test('a directory swapped for a link during traversal cannot establish identity', () => {
  const p = project([]);
  const open = fs.opendirSync;
  try {
    const loaded = p.cache('1.4.59');
    const pinned = loaded + '-copy';
    fs.cpSync(loaded, pinned, { recursive: true });
    p.writePins([pin('user', undefined, pinned)]);
    const child = path.join(loaded, '.claude-plugin');
    let swapped = false;
    fs.opendirSync = (dir, options) => {
      if (dir === child) {
        fs.renameSync(child, path.join(p.wd.dir, 'original'));
        fs.symlinkSync(path.join(pinned, '.claude-plugin'), child);
        swapped = true;
      }
      return open(dir, options);
    };
    expect(loadedCoreUnpinned(p.hermitDir, loaded)).toBe(true);
    expect(swapped).toBe(true);
  } finally {
    fs.opendirSync = open;
    p.wd.cleanup();
  }
});
