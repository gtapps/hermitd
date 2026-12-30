import { describe, test, expect, afterAll } from 'bun:test';
import { validate } from '../scripts/validate-config';
import { specAt } from '../scripts/lib/config-read';
import fs from 'node:fs';
import path from 'node:path';
import { runPinnedScript, PLUGIN_ROOT, type RunOptions } from './helpers/run';
import { getPath, setPath, unsetPath, togglePath, showData, applyKnown, applyEdit } from '../scripts/settings-edit';
import { SETTINGS, byArg, tableSettings } from '../scripts/lib/settings/registry';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-settings-edit-');
afterAll(cleanup);

/** The CLI on a scratch config: `args[0]` is the config file. */
const runEdit = ({ args, ...opts }: RunOptions & { args: string[] }) =>
  runPinnedScript('settings-edit.ts', path.dirname(args[0]), args, opts);

function seedConfig(dir: string, config: any): string {
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(hermit, { recursive: true });
  const file = path.join(hermit, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return file;
}

function readConfig(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// --- Pure helper unit tests ---

describe('applyEdit', () => {
  const hermitDir = '/nonexistent/.hermit';
  const run = (config: any, op: string, ...args: string[]) => ({ outcome: applyEdit(config, op, args, hermitDir), config });

  test('write verbs change the config in place and ask to persist', () => {
    expect(run({}, 'set', 'a.b', '3')).toEqual({ outcome: { write: true }, config: { a: { b: 3 } } });
    expect(run({ a: 1 }, 'set', 'a', 'none').config).toEqual({ a: null });
    expect(run({ l: [1] }, 'append', 'l', '2').config).toEqual({ l: [1, 2] });
    expect(run({ a: 1, b: 2 }, 'unset', 'a').config).toEqual({ b: 2 });
    expect(run({ f: true }, 'toggle', 'f').config).toEqual({ f: false });
  });

  test('outcomes that write nothing stop with their reply', () => {
    expect(run({}, 'unset', 'a').outcome).toEqual({ stop: { status: 'none', reason: 'not_set' } });
    expect(run({}, 'apply-known', 'no-such-setting', 'x').outcome).toMatchObject({ stop: { status: 'refused', reason: 'unknown_setting' } });
    const registered = { channels: { c: { plugin: 'p', enabled: true, state_dir: '.claude.local/channels/c' } } };
    expect(run(registered, 'channel-register', 'c', '{"plugin":"p"}').outcome).toEqual({ stop: { status: 'unchanged' } });
  });

  test('refusals throw the CLI error token', () => {
    expect(() => run({}, 'set', 'a')).toThrow('usage');
    expect(() => run({ l: 1 }, 'append', 'l', '2')).toThrow('not_an_array:l');
    expect(() => run({ f: 1 }, 'toggle', 'f')).toThrow('not_boolean:f');
    expect(() => run({}, 'migrate', 'no-such-migration')).toThrow('unsupported_migration');
    expect(() => run({}, 'channel-register', 'primary', '{}')).toThrow('invalid_channel_key');
  });

  test('a migration reports whether it changed the config and its actor', () => {
    const changed = run({ boot_skill: '/x:y' }, 'migrate', 'clear-sibling-boot-skill', '--skill', '/x:y');
    expect(changed.config.boot_skill).toBeNull();
    expect(changed.outcome).toMatchObject({ write: true, reply: { cleared: '/x:y' }, actor: 'settings-migrate:clear-sibling-boot-skill' });
    expect(run({ boot_skill: '/a:b' }, 'migrate', 'clear-sibling-boot-skill', '--skill', '/x:y').outcome).toMatchObject({ write: false });
  });
});

describe('getPath / setPath / togglePath', () => {
  test('getPath returns whole object when path omitted', () => {
    const obj = { a: 1, b: { c: 2 } };
    expect(getPath(obj)).toEqual(obj);
  });

  test('getPath resolves nested dotted paths', () => {
    const obj = { quality_gate: { tier: 'balanced' }, heartbeat: { every: '2h' } };
    expect(getPath(obj, 'quality_gate.tier')).toBe('balanced');
    expect(getPath(obj, 'heartbeat.every')).toBe('2h');
  });

  test('remote environment names are literal map keys', () => {
    const obj = { remote_environments: { laptop: 'env_A' } };
    setPath(obj, 'remote_environments.laptop.local', 'env_B');
    setPath(obj, 'remote_environments.__proto__', 'env_C');
    expect(getPath(obj, 'remote_environments.laptop.local')).toBe('env_B');
    expect(getPath(obj, 'remote_environments.__proto__')).toBe('env_C');
    expect(unsetPath(obj, 'remote_environments.laptop.local')).toBe(true);
    expect(unsetPath(obj, 'remote_environments.__proto__')).toBe(true);
    expect(unsetPath(obj, 'remote_environments.__proto__')).toBe(false);
    expect(obj.remote_environments).toEqual({ laptop: 'env_A' });
  });

  test('getPath returns undefined for missing paths without throwing', () => {
    expect(getPath({ a: 1 }, 'b.c.d')).toBeUndefined();
  });

  test('setPath creates parent objects and preserves siblings', () => {
    const obj: any = { agent_name: 'Atlas', reflection: { other: true } };
    setPath(obj, 'reflection.graduation_min_sessions', 2);
    expect(obj).toEqual({ agent_name: 'Atlas', reflection: { other: true, graduation_min_sessions: 2 } });
    setPath(obj, 'quality_gate.tier', 'quality');
    expect(obj.quality_gate).toEqual({ tier: 'quality' });
    expect(obj.agent_name).toBe('Atlas');
  });

  test('togglePath: absent with no default → true, then flips', () => {
    const obj: any = {};
    togglePath(obj, 'custom_flag');
    expect(obj.custom_flag).toBe(true);
    togglePath(obj, 'custom_flag');
    expect(obj.custom_flag).toBe(false);
  });

  test('togglePath: absent tunable flips its default', () => {
    const obj: any = {};
    togglePath(obj, 'ask_gate');
    expect(obj.ask_gate).toBe(false);
    togglePath(obj, 'always_on');
    expect(obj.always_on).toBe(true);
  });

  test('togglePath throws on non-boolean current value', () => {
    expect(() => togglePath({ remote: 'yes' }, 'remote')).toThrow();
  });

  // Removing one routine by index is the whole point of `unset routines.<n>`: a
  // `delete` would leave a hole that serializes as `null`, and validation then
  // fails on an entry with no id for every later write.
  test('unsetPath splices an array index, leaving the array dense', () => {
    const obj: any = { routines: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
    expect(unsetPath(obj, 'routines.1')).toBe(true);
    expect(obj.routines).toEqual([{ id: 'a' }, { id: 'c' }]);
  });

  test('unsetPath leaves an out-of-range index alone', () => {
    const obj: any = { routines: [{ id: 'a' }] };
    expect(unsetPath(obj, 'routines.5')).toBe(false);
    expect(unsetPath(obj, 'routines.x')).toBe(false);
    expect(obj.routines).toEqual([{ id: 'a' }]);
  });

  test('unsetPath still deletes an object leaf', () => {
    const obj: any = { channels: { discord: { enabled: true }, telegram: {} } };
    expect(unsetPath(obj, 'channels.discord')).toBe(true);
    expect(obj.channels).toEqual({ telegram: {} });
  });

  test('setPath appends at length but refuses a sparse index', () => {
    const obj: any = { routines: [{ id: 'a' }] };
    setPath(obj, 'routines.1', { id: 'b' });
    expect(obj.routines).toEqual([{ id: 'a' }, { id: 'b' }]);
    setPath(obj, 'routines.0.enabled', false);
    expect(obj.routines[0]).toEqual({ id: 'a', enabled: false });
    expect(() => setPath(obj, 'routines.7', { id: 'gap' })).toThrow(/0\.\.2/);
    expect(obj.routines).toHaveLength(2);
  });

  // An interior index edits an entry that has to already exist, so `length` is out of
  // range there too — otherwise the traversal creates it and the array grows holes.
  test('setPath refuses an out-of-range index in the middle of a path', () => {
    const obj: any = { routines: [{ id: 'a' }, { id: 'b' }] };
    expect(() => setPath(obj, 'routines.2.enabled', false)).toThrow(/0\.\.1/);
    expect(() => setPath(obj, 'routines.9.enabled', false)).toThrow(/0\.\.1/);
    expect(obj.routines).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  test('setPath rejects a non-canonical array index', () => {
    const obj: any = { routines: [{ id: 'a' }, { id: 'b' }] };
    expect(() => setPath(obj, 'routines.01', { id: 'x' })).toThrow();
    expect(unsetPath(obj, 'routines.01')).toBe(false);
    expect(obj.routines).toEqual([{ id: 'a' }, { id: 'b' }]);
  });
});

// --- CLI integration tests (subprocess) ---

describe('settings-edit.ts CLI', () => {
  test('channel-register seeds defaults and preserves all omitted and learned fields on repeat', async () => {
    const file = seedConfig(freshDir(), {});
    const register = (payload: any) => runEdit({ args: [file, 'channel-register', 'custom', JSON.stringify(payload)] });
    expect((await register({ plugin: 'bridge', marketplace: 'registered' })).stdout.trim()).toBe('OK');
    expect(readConfig(file).channels.custom).toEqual({ plugin: 'bridge', marketplace: 'registered', enabled: true, state_dir: '.claude.local/channels/custom' });
    const config = readConfig(file);
    Object.assign(config.channels.custom, { default_chat_id: 'home', allowed_users: ['owner'], operators: ['owner'], state_dir: 'private/channel', unknown: { keep: true } });
    fs.writeFileSync(file, JSON.stringify(config));
    expect((await register({ marketplace: 'updated', docker_source: 'org/repo' })).exitCode).toBe(0);
    expect(readConfig(file).channels.custom).toEqual({ ...config.channels.custom, marketplace: 'updated' });
    expect(readConfig(file).docker.recommended_plugins).toEqual([{ plugin: 'bridge', marketplace: 'org/repo', scope: 'local', enabled: true }]);
    const before = fs.readFileSync(file, 'utf8');
    const modified = fs.statSync(file).mtimeMs;
    expect(JSON.parse((await register({ marketplace: 'updated', docker_source: 'org/repo' })).stdout)).toEqual({ status: 'unchanged' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.statSync(file).mtimeMs).toBe(modified);
  });

  test('channel-register refuses invalid payloads without writing', async () => {
    for (const payload of [{ format: 'invalid' }, { docker_source: 'registered' }, { surprise: true }, [], null]) {
      const file = seedConfig(freshDir(), {});
      const before = fs.readFileSync(file, 'utf8');
      const result = await runEdit({ args: [file, 'channel-register', 'custom', JSON.stringify(payload)] });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout).error).toMatch(/^[a-z_]+$/);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    }
  });

  test('channel-register never edits an existing matching boot entry', async () => {
    const entry = { plugin: 'bridge', marketplace: 'org/repo', scope: 'project', enabled: false };
    const file = seedConfig(freshDir(), { docker: { recommended_plugins: [entry] } });
    const result = await runEdit({ args: [file, 'channel-register', 'custom', JSON.stringify({ plugin: 'bridge', docker_source: 'org/repo' })] });
    expect(result.exitCode).toBe(0);
    expect(readConfig(file).docker.recommended_plugins).toEqual([entry]);
  });

  test('get with no path prints the whole config', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas', remote: true });
    const r = await runEdit({ args: [file, 'get'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ value: { agent_name: 'Atlas', remote: true } });
  });

  test('get with a dotted path prints the leaf value', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { quality_gate: { tier: 'balanced' } });
    const r = await runEdit({ args: [file, 'get', 'quality_gate.tier'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ value: 'balanced', source: 'custom' });
  });

  test('get on an absent tunable prints its default; an unknown path reports not_set', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, {});
    const r = await runEdit({ args: [file, 'get', 'quality_gate.tier'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ value: 'budget', source: 'default' });
    const unknown = await runEdit({ args: [file, 'get', 'nonesuch.leaf'] });
    expect(JSON.parse(unknown.stdout)).toEqual({ status: 'none', reason: 'not_set' });
  });

  test('set a scalar leaf, preserving siblings', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas', language: 'pt', model: 'sonnet' });
    const r = await runEdit({ args: [file, 'set', 'model', 'opus'] });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('OK');
    expect(readConfig(file)).toEqual({ agent_name: 'Atlas', language: 'pt', model: 'opus' });
  });

  test('set JSON-parses booleans and numbers', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { remote: false });
    await runEdit({ args: [file, 'set', 'remote', 'true'] });
    expect(readConfig(file).remote).toBe(true);
    await runEdit({ args: [file, 'set', 'reflection.graduation_min_sessions', '2'] });
    expect(readConfig(file).reflection.graduation_min_sessions).toBe(2);
  });

  test('set treats an unparseable value as a raw string', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, {});
    await runEdit({ args: [file, 'set', 'timezone', 'Europe/Lisbon'] });
    expect(readConfig(file).timezone).toBe('Europe/Lisbon');
  });

  test('set with "none" or "clear" writes null', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas out.' });
    await runEdit({ args: [file, 'set', 'agent_name', 'none'] });
    expect(readConfig(file).agent_name).toBeNull();
    await runEdit({ args: [file, 'set', 'agent_name', 'clear'] });
    expect(readConfig(file).agent_name).toBeNull();
  });

  test('set writes the literal string "default" (not null) — for permission_mode', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { permission_mode: 'auto' });
    await runEdit({ args: [file, 'set', 'permission_mode', 'default'] });
    // "default" is a real Claude Code permission_mode enum value, distinct from null.
    expect(readConfig(file).permission_mode).toBe('default');
  });

  test('set creates nested parents when absent', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas' });
    await runEdit({ args: [file, 'set', 'quality_gate.tier', 'quality'] });
    const out = readConfig(file);
    expect(out.quality_gate).toEqual({ tier: 'quality' });
    expect(out.agent_name).toBe('Atlas');
  });

  test('toggle flips a boolean, and an absent tunable flips its default', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { remote: true });
    await runEdit({ args: [file, 'toggle', 'remote'] });
    expect(readConfig(file).remote).toBe(false);
    await runEdit({ args: [file, 'toggle', 'push_notifications'] });
    expect(readConfig(file).push_notifications).toBe(false);
  });

  test('toggle refuses a non-boolean value, leaves file unchanged', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { remote: 'yes' });
    const r = await runEdit({ args: [file, 'toggle', 'remote'] });
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'not_boolean:remote' });
    expect(readConfig(file)).toEqual({ remote: 'yes' });
  });

  test('refuses to overwrite a malformed config.json', async () => {
    const dir = freshDir();
    const hermit = path.join(dir, '.hermit');
    fs.mkdirSync(hermit, { recursive: true });
    const file = path.join(hermit, 'config.json');
    const malformed = '{ not valid json !!';
    fs.writeFileSync(file, malformed);
    const r = await runEdit({ args: [file, 'set', 'agent_name', 'x'] });
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'invalid_json' });
    expect(fs.readFileSync(file, 'utf8')).toBe(malformed);
  });

  test('unknown op exits non-zero', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, {});
    const r = await runEdit({ args: [file, 'frobnicate', 'x'] });
    expect(r.exitCode).not.toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Registry-backed `show` and `apply-known`.
//
// These replaced a ~45-line *example* settings dump in hermit-settings/SKILL.md
// (invented values, field list drifting every release) and the 14 per-argument
// prose branches that each spelled out their own dotted path.

const SKILL_DIR = path.join(PLUGIN_ROOT, 'skills', 'hermit-settings');

/** Each argument with its own procedure: inline in SKILL.md, or a section of a sibling file. */
function skillBranches(): Array<{ arg: string; file: string }> {
  return fs.readdirSync(SKILL_DIR).filter(f => f.endsWith('.md')).flatMap(file => {
    const text = fs.readFileSync(path.join(SKILL_DIR, file), 'utf8');
    const heading = file === 'SKILL.md' ? /^\*\*If argument is "([^"]+)":/gm : /^## (\S+)$/gm;
    return [...text.matchAll(heading)].map(m => ({ arg: m[1], file }));
  });
}

describe('settings registry', () => {
  test('every registry path is a real key in the defaults table', () => {
    // A row pointing at a path TABLE never defines would render "default"
    // forever and write a key nothing reads.
    for (const s of SETTINGS) {
      expect(specAt(s.path.split('.')[0])).toBeDefined();
    }
  });

  test('the skill names exactly the non-exempt registry rows as scalar arguments', () => {
    const skill = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    // Exempt rows are left out: they do more than write one leaf.
    expect(skill).toContain(`These arguments each write one value: ${tableSettings().map(s => `\`${s.arg}\``).join(', ')}.`);
    // The rows themselves come from `describe <argument>`, never a copy in the skill.
    expect(skill).not.toMatch(/^\| `[a-z-]+` \| `[a-z_.]+` \|/m);
  });

  test('every remaining skill branch is one the registry deliberately excludes', () => {
    const branches = skillBranches().map(b => b.arg);
    const tableArgs = new Set(tableSettings().map(s => s.arg));
    // A branch that is also a scalar argument means the prose was left behind.
    for (const b of branches) expect(tableArgs.has(b)).toBe(false);
    expect(branches.length).toBe(19); // 10 stateful + browser-chrome-args + browser-options + 3 side-effecting + history + voice + messages + rules
  });

  test('every Usage argument has one home, and SKILL.md points at each sibling section', () => {
    const skill = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const branches = skillBranches();
    const tableArgs = new Set(tableSettings().map(s => s.arg));
    const usage = [...skill.matchAll(/^\/hermitd:hermit-settings ([a-z-]+)/gm)].map(m => m[1]);
    expect(usage.length).toBeGreaterThan(30);
    for (const arg of usage) {
      const homes = branches.filter(b => b.arg === arg).length + (tableArgs.has(arg) ? 1 : 0);
      expect(homes, arg).toBe(1);
    }
    const index = skill.split('\n').filter(l => l.startsWith('- '));
    for (const { arg, file } of branches.filter(b => b.file !== 'SKILL.md')) {
      const line = index.find(l => l.includes(`\`${arg}\``) && l.includes(`(${file})`));
      expect(line, `${arg} in ${file}`).toBeDefined();
    }
  });

  test('enums come from the shared module, not a second copy', () => {
    const validator = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'validate-config.ts'), 'utf8');
    expect(validator).toContain("from './lib/settings/enums'");
    // The literal arrays must be gone from the validator.
    expect(validator).not.toContain("['budget', 'balanced', 'quality']");
  });
});

describe('settings-edit show', () => {
  const row = (out: any, group: string, arg: string) => out[group].find((r: any) => r.arg === arg);

  test('carries live values, not an invented example', () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas', timezone: 'UTC', remote: false });
    const out = showData(JSON.parse(fs.readFileSync(file, 'utf8')), file);
    expect(row(out, 'identity', 'name').value).toBe('Atlas');
    expect(row(out, 'identity', 'timezone').value).toBe('UTC');
    expect(row(out, 'operational', 'remote')).toEqual({ arg: 'remote', label: 'Remote control', value: false, applies: 'next hermitd-start' });
  });

  test('tunables carry their source: absent is default, present is custom even at the default', () => {
    const out = showData({ timezone: 'UTC', quality_gate: { tier: 'budget' } }, 'cfg.json');
    expect(row(out, 'operational', 'model')).toMatchObject({ value: 'sonnet', source: 'default' });
    expect(row(out, 'operational', 'quality-gate')).toMatchObject({ value: 'budget', source: 'custom' });
    expect(row(out, 'identity', 'timezone')).not.toHaveProperty('source');
  });

  test('migrate drop-defaults strips defaults once and keeps custom values', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'A', remote: true, model: 'sonnet', heartbeat: { enabled: true, every: '1h' }, routines: [] });
    const r = await runEdit({ args: [file, 'migrate', 'drop-defaults'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).removed.sort()).toEqual(['heartbeat.enabled', 'model']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ agent_name: 'A', remote: true, heartbeat: { every: '1h' }, routines: [] });
    const again = await runEdit({ args: [file, 'migrate', 'drop-defaults'] });
    expect(again.stdout.trim()).toBe('OK');
  });

  test('absent keys show their effective value, and every section is present', () => {
    const out = JSON.parse(JSON.stringify(showData({}, 'cfg.json')));
    expect(out.config_path).toBe('cfg.json');
    expect(row(out, 'identity', 'name').value).toBeNull();
    expect(out.operational.some((r: any) => r.arg === null)).toBe(true);
    expect(out.stateful.map((r: any) => r.arg)).toEqual(
      ['channels', 'brief', 'heartbeat', 'watchdog', 'routines', 'env', 'remote-environments', 'accounts', 'docker']);
  });

  test('stateful sections summarize counts and names', () => {
    const out = showData({
      channels: { primary: 'discord', discord: { enabled: true }, telegram: {} },
      routines: [{ id: 'hermitd:morning', schedule: '0 8 * * *', enabled: true }, { id: 'b', enabled: false }],
      env: { FOO: '1' },
      remote_environments: { 'laptop.local': 'env_B' },
    }, 'cfg.json');
    const s = (arg: string) => out.stateful.find((r: any) => r.arg === arg);
    expect(s('channels')).toMatchObject({ configured: ['discord', 'telegram'], enabled: ['discord'] });
    expect(s('brief')).toMatchObject({ enabled: true, schedule: '0 8 * * *' });
    expect(s('routines')).toMatchObject({ enabled: 1, total: 2 });
    expect(s('docker').applies).toBe('hermitd restart --build');
    expect(s('env').keys).toEqual(['FOO']);
    expect(s('remote-environments').entries).toEqual({ 'laptop.local': 'env_B' });
  });

  test('brief row finds a morning brief routine under another id', () => {
    const out = showData({
      routines: [{ id: 'morning-brief', schedule: '0 8 * * *', skill: 'hermitd:brief --morning', enabled: false }],
    }, 'cfg.json');
    expect(out.stateful.find((r: any) => r.arg === 'brief')).toMatchObject({ enabled: false, schedule: '0 8 * * *' });
  });

  test('CLI show exits 0 and prints one JSON object', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Scout' });
    const r = await runEdit({ args: [file, 'show'] });
    expect(r.exitCode).toBe(0);
    expect(row(JSON.parse(r.stdout), 'identity', 'name').value).toBe('Scout');
  });
});

describe('settings-edit apply-known', () => {
  test('writes the registry path and preserves siblings', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas', browser: { engine: 'chrome' }, custom_key: 'kept' });
    const r = await runEdit({ args: [file, 'apply-known', 'browser-engine', 'firefox'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ path: 'browser.engine', value: 'firefox', previous: 'chrome', applies: byArg('browser-engine')!.applies });
    const cfg = readConfig(file);
    expect(cfg.browser.engine).toBe('firefox');
    expect(cfg.custom_key).toBe('kept');
    expect(cfg.agent_name).toBe('Atlas');
    const first = JSON.parse((await runEdit({ args: [file, 'apply-known', 'timezone', 'Europe/Lisbon'] })).stdout);
    expect(first).toMatchObject({ path: 'timezone', value: 'Europe/Lisbon' });
    expect('previous' in first).toBe(false);
  });

  test('the read verbs and apply-known report a missing config and create nothing', async () => {
    const file = path.join(freshDir(), 'config.json');
    for (const args of [['show'], ['describe', 'browser-engine'], ['get', 'routines'], ['apply-known', 'browser-engine', 'firefox']]) {
      const r = await runEdit({ args: [file, ...args] });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ status: 'none', reason: 'no_config' });
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  test('refuses a value outside the enum', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { browser: { engine: 'chrome' } });
    const r = await runEdit({ args: [file, 'apply-known', 'browser-engine', 'safari'] });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ status: 'refused', reason: 'invalid_value' });
    expect(out.detail).toContain('firefox');
    expect(readConfig(file).browser.engine).toBe('chrome'); // unchanged
  });

  test('retired setting arguments do not modify config', () => {
    const cfg = { agent_name: 'Atlas', remote: true };
    expect(applyKnown(cfg, 'sign-off', 'Atlas out.').ok).toBe(false);
    expect(applyKnown(cfg, 'idle', 'wait').ok).toBe(false);
    expect(applyKnown(cfg, 'escalation', 'balanced').ok).toBe(false);
    expect(cfg).toEqual({ agent_name: 'Atlas', remote: true });
  });

  test('describe prints the registry row and the stored value, and writes nothing', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { browser: { engine: 'chrome' } });
    const before = fs.readFileSync(file, 'utf8');
    const r = await runEdit({ args: [file, 'describe', 'browser-engine'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      label: 'Browser engine', hint: byArg('browser-engine')!.hint,
      kind: 'enum', values: ['chrome', 'firefox', 'lightpanda', 'obscura'], value: 'chrome', source: 'custom', applies: byArg('browser-engine')!.applies,
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    const unset = JSON.parse((await runEdit({ args: [file, 'describe', 'timezone'] })).stdout);
    expect(unset).toMatchObject({ kind: 'string', nullable: true, applies: byArg('timezone')!.applies });
    expect(unset.value).toBeNull();
    expect('values' in unset).toBe(false);

    const unknown = await runEdit({ args: [file, 'describe', 'nonesuch'] });
    expect(unknown.exitCode).toBe(0);
    expect(JSON.parse(unknown.stdout)).toMatchObject({ status: 'none', reason: 'unknown_setting' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('refuses an unknown argument rather than inventing a path', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, {});
    const r = await runEdit({ args: [file, 'apply-known', 'nonesuch', 'x'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'refused', reason: 'unknown_setting' });
  });

  test('coerces booleans from operator vocabulary', () => {
    for (const yes of ['on', 'yes', 'true', 'enabled']) {
      const cfg: any = {};
      expect(applyKnown(cfg, 'remote', yes).ok).toBe(true);
      expect(cfg.remote).toBe(true);
    }
    for (const no of ['off', 'no', 'false', 'disabled']) {
      const cfg: any = {};
      applyKnown(cfg, 'remote', no);
      expect(cfg.remote).toBe(false);
    }
  });

  test('nullable settings accept none/clear; non-nullable refuse it', () => {
    const cfg: any = {};
    expect(applyKnown(cfg, 'name', 'none').ok).toBe(true);
    expect(cfg.agent_name).toBeNull();
    expect(applyKnown(cfg, 'browser-engine', 'none').ok).toBe(false);
    // `null` turns these off in the file, but clearing them here would not mean "default".
    for (const arg of ['remote', 'permissions', 'browser-inactivity-timeout', 'browser-saved-logins', 'skills-learning']) {
      expect([arg, applyKnown({}, arg, 'none').ok]).toEqual([arg, false]);
    }
  });

  test('string settings refuse an empty or whitespace-only value', () => {
    for (const blank of ['', '   ', '\t']) {
      const cfg: any = {};
      const r = applyKnown(cfg, 'artifact-backend', blank);
      expect(r.ok).toBe(false);
      expect(r.detail).toContain('non-empty');
      expect(cfg.artifacts).toBeUndefined();
    }
    const cfg: any = {};
    expect(applyKnown(cfg, 'artifact-backend', 'my-artifact-host').ok).toBe(true);
    expect(cfg.artifacts.backend).toBe('my-artifact-host');
  });

  test('int settings reject non-positive and non-numeric input', () => {
    const cfg: any = {};
    expect(applyKnown(cfg, 'reflection', '2').ok).toBe(true);
    expect(cfg.reflection.graduation_min_sessions).toBe(2);
    expect(applyKnown(cfg, 'reflection', '0').ok).toBe(false);
    expect(applyKnown(cfg, 'reflection', 'two').ok).toBe(false);
  });

  test('creates the parent object for a nested path', () => {
    const cfg: any = {};
    applyKnown(cfg, 'artifact-dashboard', 'off');
    expect(cfg.artifacts.dashboard).toBe(false);
  });
});

// --- voice: the one enum whose `custom` value depends on a sibling key ---

describe('settings-edit voice', () => {
  test('writes a built-in style through the registry row', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas', voice: { style: null, prose: null } });
    const r = await runEdit({ args: [file, 'apply-known', 'voice', 'Concise'] });
    expect(r.exitCode).toBe(0);
    const cfg = readConfig(file);
    expect(cfg.voice.style).toBe('Concise');
    expect(cfg.voice.prose).toBeNull();
    expect(cfg.agent_name).toBe('Atlas');
  });

  test('refuses a Claude Code built-in this hermit does not render', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { voice: { style: 'Concise', prose: null } });
    const r = await runEdit({ args: [file, 'apply-known', 'voice', 'Explanatory'] });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ status: 'refused', reason: 'invalid_value' });
    expect(out.detail).toContain('custom');
    expect(readConfig(file).voice.style).toBe('Concise');
  });

  // `default` is a real value here, not the "inherit Claude Code's default"
  // shorthand every other nullable row gives it: Claude Code's picker persists
  // the lowercase literal. Swallowing it to null would leave the style unset and
  // the previously rendered outputStyle in place forever.
  test('"default" persists as the literal, not as a cleared value', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { voice: { style: 'Concise', prose: null } });
    const r = await runEdit({ args: [file, 'apply-known', 'voice', 'default'] });
    expect(r.exitCode).toBe(0);
    expect(readConfig(file).voice.style).toBe('default');
  });

  test('style is nullable — clearing it stops the hermit managing the key', () => {
    // Clearing means "stop rendering", not "revert": the last rendered outputStyle
    // stays in settings until the operator changes it themselves. Nothing records
    // which scope's key the hermit wrote, so deleting it could clobber their own pick.
    const cfg: any = { voice: { style: 'Concise', prose: null } };
    expect(applyKnown(cfg, 'voice', 'none').ok).toBe(true);
    expect(cfg.voice.style).toBeNull();
  });

  test('custom without prose is refused, so the boot render can never fail on it', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { voice: { style: null, prose: null } });
    const r = await runEdit({ args: [file, 'apply-known', 'voice', 'custom'] });
    expect(r.exitCode).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.error).toBe('invalid_config');
    expect(out.errors.join('\n')).toContain('voice.prose');
    expect(readConfig(file).voice.style).toBeNull();
  });

  test('prose first, then custom — the order the skill writes them in', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { voice: { style: null, prose: null } });
    const p = await runEdit({
      args: [file, 'set', 'voice.prose', '"Lead with the answer. No preamble."'],
    });
    expect(p.exitCode).toBe(0);
    const s = await runEdit({ args: [file, 'apply-known', 'voice', 'custom'] });
    expect(s.exitCode).toBe(0);
    const cfg = readConfig(file);
    expect(cfg.voice.style).toBe('custom');
    expect(cfg.voice.prose).toBe('Lead with the answer. No preamble.');
  });

  test('prose must be a string — a bare number is refused', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, { voice: { style: null, prose: null } });
    const r = await runEdit({ args: [file, 'set', 'voice.prose', '42'] });
    expect(r.exitCode).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.error).toBe('invalid_config');
    expect(out.errors.join('\n')).toContain('voice.prose');
  });
});

// --- Audit ledger, unset, history ---

function auditRows(dir: string): any[] {
  const file = path.join(dir, '.hermit', 'state', 'settings-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// Satisfies validate()'s required keys, so a mutation's own validity is the only
// thing under test.
function validConfig(extra: any = {}): any {
  return {
    agent_name: 'Atlas', language: 'en', timezone: 'UTC',
    channels: {}, env: {}, heartbeat: { enabled: false }, routines: [], quality_gate: { tier: 'budget' },
    ...extra,
  };
}

describe('settings-edit audit ledger', () => {
  test('set records an attributed row with old → new', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ heartbeat: { enabled: true, every: '2h' } }));
    await runEdit({ args: [file, 'set', 'heartbeat.every', '30m'] });
    const rows = auditRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor: 'settings-edit', target: 'config.json',
      path: 'heartbeat.every', old: '2h', new: '30m',
    });
  });

  test('apply-known and toggle are audited too', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ browser: { engine: 'chrome' } }));
    await runEdit({ args: [file, 'apply-known', 'browser-engine', 'firefox'] });
    await runEdit({ args: [file, 'toggle', 'remote'] });
    expect(auditRows(dir).map((r) => r.path)).toEqual(['browser.engine', 'remote']);
  });

  test('a saved unreadable duration blocks neither other settings nor its own repair, but not another unreadable one', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ context_hygiene: { compact: { min_interval: 'soon' } } }));
    const set = (dotted: string, value: string) => runEdit({ args: [file, 'set', dotted, value] });
    expect((await set('heartbeat.every', '45m')).exitCode).toBe(0);
    for (const value of ['later', '900', 'null']) expect((await set('context_hygiene.compact.min_interval', value)).exitCode).toBe(1);
    expect(readConfig(file).context_hygiene.compact.min_interval).toBe('soon');
    expect((await set('context_hygiene.compact.min_interval', '2H')).exitCode).toBe(0);
    expect(readConfig(file).context_hygiene.compact.min_interval).toBe('2H');
  });

  test('a refused write leaves neither config nor ledger changed', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const before = readConfig(file);
    const r = await runEdit({
      args: [file, 'set', 'routines', '[{"id":"x","skill":"s","schedule":"not a cron","enabled":true}]'],
    });
    expect(r.exitCode).toBe(1);
    expect(readConfig(file)).toEqual(before);
    expect(auditRows(dir)).toHaveLength(0);
  });

  test('a dangling channels.primary is refused', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({
      channels: { discord: { enabled: true }, primary: 'discord' },
    }));
    const r = await runEdit({ args: [file, 'unset', 'channels.discord'] });
    expect(r.exitCode).toBe(1);
    expect(readConfig(file).channels.discord).toBeDefined();
    expect(auditRows(dir)).toHaveLength(0);
  });

  test('pre-existing invalidity does not block an unrelated edit', async () => {
    const dir = freshDir();
    // Missing required keys — the operator's config is already invalid.
    const file = seedConfig(dir, { agent_name: 'Atlas' });
    const r = await runEdit({ args: [file, 'set', 'timezone', 'Europe/Lisbon'] });
    expect(r.exitCode).toBe(0);
    expect(readConfig(file).timezone).toBe('Europe/Lisbon');
  });
});

describe('settings-edit append', () => {
  const routine = (id: string) => ({ id, schedule: '0 9 * * *', skill: 'hermitd:brief', enabled: true });

  test('appends to empty, existing, and absent arrays and records audit rows', async () => {
    for (const existing of [[], [routine('first')], undefined]) {
      const dir = freshDir();
      const config = validConfig();
      if (existing === undefined) delete config.routines;
      else config.routines = existing;
      const file = seedConfig(dir, config);
      const result = await runEdit({
        args: [file, 'append', 'routines', JSON.stringify(routine('next'))],
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe('OK');
      expect(readConfig(file).routines).toEqual([...(existing ?? []), routine('next')]);
      expect(auditRows(dir)).toHaveLength(1);
      expect(auditRows(dir)[0]).toMatchObject({ actor: 'settings-edit', path: 'routines' });
    }
  });

  test('--value-stdin takes the value from stdin unchanged', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const watch = {
      id: 'tag', description: 'release tag', class: 'poll', enabled: true,
      command: `.hermit/bin/hermitd-run watch-poll tag -- "jq -r '.tag' rel.json | grep -v \\"\\$WATCH_LAST_STATE\\""`,
    };
    const result = await runEdit({
      args: [file, 'append', 'monitors', '--value-stdin'], stdin: `${JSON.stringify(watch)}\n`,
    });
    expect(result.exitCode).toBe(0);
    expect(readConfig(file).monitors).toEqual([watch]);
  });

  test('--value-stdin with nothing on stdin is a usage error and writes nothing', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const before = fs.readFileSync(file, 'utf8');
    const result = await runEdit({ args: [file, 'append', 'monitors', '--value-stdin'], stdin: '' });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'usage', usage: [expect.stringContaining('settings-edit <config-file> append')] });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('duplicate id refuses the write without changing the file or audit ledger', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ routines: [routine('first')] }));
    const before = fs.readFileSync(file, 'utf8');
    const result = await runEdit({
      args: [file, 'append', 'routines', JSON.stringify(routine('first'))],
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'duplicate_id:first' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(auditRows(dir)).toHaveLength(0);
  });

  test('non-array target refuses the write', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const before = fs.readFileSync(file, 'utf8');
    const result = await runEdit({ args: [file, 'append', 'agent_name', '"next"'] });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ error: 'not_an_array:agent_name' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(auditRows(dir)).toHaveLength(0);
  });

  test('parses scalar values like set', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ extra: [] }));
    for (const value of ['true', '42', 'none', 'text']) {
      const result = await runEdit({ args: [file, 'append', 'extra', value] });
      expect(result.exitCode).toBe(0);
    }
    expect(readConfig(file).extra).toEqual([true, 42, null, 'text']);
  });
});

describe('settings-edit unset', () => {
  test('removes a nested leaf, leaving parents and siblings', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ channels: { discord: { enabled: true }, telegram: { enabled: true } } }));
    await runEdit({ args: [file, 'unset', 'channels.discord'] });
    const cfg = readConfig(file);
    expect(cfg.channels.discord).toBeUndefined();
    expect(cfg.channels.telegram).toBeDefined();
    expect(auditRows(dir)[0]).toMatchObject({ path: 'channels.discord' });
  });

  test('a write to a config.json that does not exist reports no_config and creates nothing', async () => {
    const dir = freshDir();
    const file = path.join(dir, 'config.json');
    for (const args of [['set', 'model', '"sonnet"'], ['toggle', 'chrome'], ['append', 'routines', '{"id":"x"}'], ['unset', 'model']]) {
      const r = await runEdit({ args: [file, ...args] });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ status: 'none', reason: 'no_config' });
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  test('a missing path is a no-op, not an error', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const r = await runEdit({ args: [file, 'unset', 'nope.not.here'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'none', reason: 'not_set' });
    expect(auditRows(dir)).toHaveLength(0);
  });
});

// The add/remove path hermit-settings uses from a channel: one entry at a time,
// so the gate sees a legible value and no confirmation code is asked for.
describe('settings-edit routines by index', () => {
  const routine = (id: string, extra: any = {}) => ({
    id, schedule: '0 9 * * *', skill: 'hermitd:brief', enabled: true, ...extra,
  });

  test('unset removes one routine and leaves the rest writable', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({
      routines: [routine('morning'), routine('gated', { precheck: 'reflect' }), routine('evening')],
    }));
    const r = await runEdit({ args: [file, 'unset', 'routines.1'] });
    expect(r.exitCode).toBe(0);
    expect(readConfig(file).routines.map((x: any) => x.id)).toEqual(['morning', 'evening']);

    // The hole a `delete` used to leave made this next write fail validation.
    const after = await runEdit({ args: [file, 'set', 'routines.1.enabled', 'false'] });
    expect(after.exitCode).toBe(0);
    expect(readConfig(file).routines[1]).toMatchObject({ id: 'evening', enabled: false });
  });

  test('set at the array length appends one routine', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ routines: [routine('morning')] }));
    const r = await runEdit({
      args: [file, 'set', 'routines.1', JSON.stringify(routine('evening'))],
    });
    expect(r.exitCode).toBe(0);
    expect(readConfig(file).routines.map((x: any) => x.id)).toEqual(['morning', 'evening']);
  });

  test.each(['routines', 'monitors'])('an empty entry in %s blocks no other change and can be removed', async list => {
    const good = list === 'routines' ? routine('morning') : { id: 'w', description: 'd', command: 'true' };
    // The last two still have errors after the first goes, one place further up.
    const file = seedConfig(freshDir(), validConfig({ [list]: [null, good, null, { ...good, id: '' }] }));
    expect((await runEdit({ args: [file, 'set', 'model', 'opus'] })).stdout.trim()).toBe('OK');
    expect((await runEdit({ args: [file, 'unset', `${list}.0`] })).stdout.trim()).toBe('OK');
    expect((await runEdit({ args: [file, 'unset', `${list}.1`] })).stdout.trim()).toBe('OK');
    expect(readConfig(file)).toMatchObject({ model: 'opus', [list]: [good, { ...good, id: '' }] });

    const added = JSON.parse((await runEdit({ args: [file, 'append', list, 'null'] })).stdout);
    expect(added).toEqual({ error: 'invalid_config', errors: [`${list}[2]: must be an object, got null`] });
  });

  test('a bad chat instruction can be removed before another bad one, but a map entry gets no such pass', async () => {
    const channels = { x: { instructions: [null, { chat_id: 'a', text: '' }] }, 1: {}, primary: '1' };
    const file = seedConfig(freshDir(), validConfig({ channels }));
    expect((await runEdit({ args: [file, 'unset', 'channels.x.instructions.0'] })).stdout.trim()).toBe('OK');
    expect(readConfig(file).channels.x.instructions).toEqual([{ chat_id: 'a', text: '' }]);
    expect(JSON.parse((await runEdit({ args: [file, 'unset', 'channels.1'] })).stdout).error).toBe('invalid_config');
  });

  test('set past the end is refused, naming the valid range', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ routines: [routine('morning')] }));
    const r = await runEdit({
      args: [file, 'set', 'routines.7', JSON.stringify(routine('gap'))],
    });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout).error).toStartWith('index_out_of_range:routines.7: ');
    expect(JSON.parse(r.stdout).error).toContain('0..1');
    expect(readConfig(file).routines).toHaveLength(1);
  });
});

describe('settings-edit history', () => {
  test('prints recorded changes, filters by path, and honors --limit', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ heartbeat: { enabled: true, every: '2h' } }));
    await runEdit({ args: [file, 'set', 'heartbeat.every', '30m'] });
    await runEdit({ args: [file, 'set', 'model', 'opus'] });

    const all = JSON.parse((await runEdit({ args: [file, 'history'] })).stdout).rows;
    expect(all).toEqual([
      { ts: expect.any(String), path: 'heartbeat.every', actor: 'settings-edit', old: '2h', new: '30m' },
      { ts: expect.any(String), path: 'model', actor: 'settings-edit', new: 'opus' },
    ]);

    const filtered = JSON.parse((await runEdit({ args: [file, 'history', 'heartbeat'] })).stdout).rows;
    expect(filtered.map((r: any) => r.path)).toEqual(['heartbeat.every']);

    const limited = JSON.parse((await runEdit({ args: [file, 'history', '--limit', '1'] })).stdout).rows;
    expect(limited).toHaveLength(1);
  });

  test('an empty ledger reports plainly', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const r = await runEdit({ args: [file, 'history'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ rows: [] });
  });

  test('history names the routine id and field that changed', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({
      routines: [{ id: 'hermitd:heartbeat-restart', schedule: '0 9 * * *', skill: 'hermitd:brief', enabled: true }],
    }));
    await runEdit({ args: [file, 'set', 'routines.0.schedule', '"0 8 * * *"'] });
    const r = await runEdit({ args: [file, 'history', 'routines'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).rows[0].diff).toEqual({ added: [], removed: [], changed: { 'hermitd:heartbeat-restart': ['schedule'] } });
  });
});

describe('settings-edit record-file', () => {
  test('records a baseline, skips an unchanged rewrite, then records a change', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const heartbeat = path.join(dir, '.hermit', 'HEARTBEAT.md');
    fs.writeFileSync(heartbeat, '# Heartbeat\n- item one\n');

    const first = await runEdit({ args: [file, 'record-file', 'HEARTBEAT.md'] });
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe('recorded');
    const rows = auditRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor: 'heartbeat-edit',
      target: 'HEARTBEAT.md',
      path: 'HEARTBEAT.md',
    });
    expect(rows[0].old).toBeUndefined();
    const firstNew = rows[0].new;
    expect(firstNew).toMatch(/^[0-9a-f]{12} \(\d+ lines\)$/);

    const second = await runEdit({ args: [file, 'record-file', 'HEARTBEAT.md'] });
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe('unchanged');
    expect(auditRows(dir)).toHaveLength(1);

    fs.writeFileSync(heartbeat, '# Heartbeat\n- item one\n- item two\n');
    const third = await runEdit({ args: [file, 'record-file', 'HEARTBEAT.md'] });
    expect(third.exitCode).toBe(0);
    expect(JSON.parse(third.stdout).status).toBe('recorded');
    const after = auditRows(dir);
    expect(after).toHaveLength(2);
    expect(after[1].old).toBe(firstNew);
    expect(after[1].new).not.toBe(firstNew);

    const history = await runEdit({ args: [file, 'history', 'HEARTBEAT.md'] });
    expect(history.exitCode).toBe(0);
    const historyRows = JSON.parse(history.stdout).rows;
    expect(historyRows).toHaveLength(2);
    expect(historyRows.every((r: any) => r.path === 'HEARTBEAT.md' && r.actor === 'heartbeat-edit')).toBe(true);
  });

  test('an unsupported file name exits 1', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig());
    const r = await runEdit({ args: [file, 'record-file', 'INSTRUCTIONS.md'] });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'unsupported_file' });
    expect(auditRows(dir)).toHaveLength(0);
  });
});

describe('migrate 1.4.0', () => {
  test('migrates legacy settings once and preserves operator choices', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, {
      post_close_clear: false,
      boot_skill: '/hermitd:session-start',
      context_hygiene: { compact: { enabled: false } },
      routines: [
        { id: 'daily-auto-close', schedule: '0 0 * * *', skill: 'hermitd:session-close', enabled: true },
        { id: 'custom', schedule: '0 9 * * *', skill: 'custom:run', enabled: false, run_during_waiting: true },
      ],
      agent_name: 'Preserved',
    });
    const args = [file, 'migrate', '1.4.0'];
    const first = await runEdit({ args });
    expect(first.exitCode).toBe(0);
    const config = readConfig(file);
    expect(config.post_close_clear).toBeUndefined();
    expect(config.boot_skill).toBe('/hermitd:resident-start');
    expect(config.context_hygiene).toEqual({
      compact: { enabled: false },
      clear: { enabled: true, quiet: '1h', max_age: '24h', min_tokens: 20000 },
    });
    expect(config.routines).toEqual([
      { id: 'custom', schedule: '0 9 * * *', skill: 'custom:run', enabled: false },
    ]);
    expect(config.agent_name).toBe('Preserved');
    const ledger = path.join(path.dirname(file), 'state/settings-audit.jsonl');
    const recorded = fs.readFileSync(ledger, 'utf8');
    const rows = recorded.trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.path).sort()).toEqual([
      'boot_skill', 'context_hygiene.clear', 'post_close_clear', 'routines',
    ]);
    const bytes = fs.readFileSync(file, 'utf8');
    const mtime = fs.statSync(file).mtimeMs;
    expect((await runEdit({ args })).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    expect(fs.readFileSync(ledger, 'utf8')).toBe(recorded);
  });

  test('preserves domain boot skills and existing clear policy', async () => {
    const file = seedConfig(freshDir(), {
      boot_skill: '/domain:boot',
      context_hygiene: { clear: { enabled: false, quiet: '2h', max_age: '48h', min_tokens: 30000 } },
    });
    const before = fs.readFileSync(file, 'utf8');
    expect((await runEdit({ args: [file, 'migrate', '1.4.0'] })).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('migrate drop-rearm-anchor', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'drop-rearm-anchor'] });
  const routine = { id: 'reflect', schedule: '0 9 * * *', skill: 'hermitd:reflect', enabled: true };

  test('drops stock and customized disabled entries and audits the change once', async () => {
    const dir = freshDir();
    const stock = {
      id: 'hermitd:heartbeat-restart', schedule: '0 4 * * *',
      skill: 'hermitd:hermit-routines load', enabled: true,
    };
    const customized = { ...stock, schedule: '15 3 * * 1', skill: 'custom:run', enabled: false };
    const expected = validConfig({ routines: [routine], operator_key: { keep: true } });
    const file = seedConfig(dir, { ...expected, routines: [stock, routine, customized] });

    expect((await migrate(file)).exitCode).toBe(0);
    expect(readConfig(file)).toEqual(expected);
    const rows = auditRows(dir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: 'settings-migrate:drop-rearm-anchor', path: 'routines' });
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(auditRows(dir)).toEqual(rows);
  });

  test('leaves a config without the anchor byte-identical and unaudited', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ routines: [routine] }));
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(auditRows(dir)).toEqual([]);
  });
});

describe('migrate drop-default-env', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'drop-default-env'] });

  test('removes both shipped values in one write and keeps the rest of env', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65', MAX_THINKING_TOKENS: '10000', CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' } }));
    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    for (const text of ['env.MAX_THINKING_TOKENS', 'env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'hermit-settings env', '/autocompact']) expect(first.stdout).toContain(text);
    expect(readConfig(file).env).toEqual({ CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1' });
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('keeps values the operator changed and drops only the default left', async () => {
    const dir = freshDir();
    const changed = seedConfig(dir, validConfig({ env: { MAX_THINKING_TOKENS: '20000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80' } }));
    const bytes = fs.readFileSync(changed, 'utf8');
    expect((await migrate(changed)).exitCode).toBe(0);
    expect(fs.readFileSync(changed, 'utf8')).toBe(bytes);
    expect(auditRows(dir)).toEqual([]);
    const mixed = seedConfig(freshDir(), validConfig({ env: { MAX_THINKING_TOKENS: '20000', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65' } }));
    const out = await migrate(mixed);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain('env.MAX_THINKING_TOKENS');
    expect(readConfig(mixed).env).toEqual({ MAX_THINKING_TOKENS: '20000' });
  });
});

describe('migrate dream-budget-default', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'dream-budget-default'] });

  test('raises the shipped 5 to 10 once and keeps an operator value', async () => {
    const file = seedConfig(freshDir(), validConfig({ knowledge: { dream_max_budget_usd: 5 } }));
    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain('dream_max_budget_usd');
    expect(readConfig(file).knowledge.dream_max_budget_usd).toBe(10);
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    const custom = seedConfig(freshDir(), validConfig({ knowledge: { dream_max_budget_usd: 7 } }));
    expect((await migrate(custom)).exitCode).toBe(0);
    expect(readConfig(custom).knowledge.dream_max_budget_usd).toBe(7);
  });
});

describe('migrate drop-escalation', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'drop-escalation'] });

  test('removes the key once, and tells only an agent whose behavior changes', async () => {
    for (const [value, noted] of [['conservative', true], ['balanced', false], ['autonomous', false], [null, false]] as const) {
      const file = seedConfig(freshDir(), validConfig({ escalation: value, custom_key: 'kept' }));
      const first = await migrate(file);
      expect(first.exitCode).toBe(0);
      const report = JSON.parse(first.stdout);
      expect(report.removed).toEqual(['escalation']);
      expect([value, 'note' in report]).toEqual([value, noted]);
      if (noted) expect(report.note).toContain('INSTRUCTIONS.md');
      expect(readConfig(file)).toEqual(validConfig({ custom_key: 'kept' }));
      const bytes = fs.readFileSync(file, 'utf8');
      const second = await migrate(file);
      expect([second.exitCode, second.stdout.trim()]).toEqual([0, 'OK']);
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    }
  });
});

test('migrate shared-folder-notice tells only an agent in a shared folder, and writes nothing', async () => {
  for (const [backup, noted] of [[{ folder: 'shared' }, true], [{ folder: 'agent' }, false], [undefined, false]] as const) {
    const file = seedConfig(freshDir(), validConfig(backup ? { backup } : {}));
    const before = fs.readFileSync(file, 'utf8');
    const r = await runEdit({ args: [file, 'migrate', 'shared-folder-notice'] });
    expect(r.exitCode).toBe(0);
    if (noted) expect(JSON.parse(r.stdout)).toEqual({ note: expect.stringContaining('docs/backup.md#move-an-agent-out-of-a-project') });
    else expect(r.stdout.trim()).toBe('OK');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  }
});

describe('migrate drop-unused-settings', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'drop-unused-settings'] });
  const stateOf = (file: string) => path.join(path.dirname(file), 'state', 'reflection-state.json');

  test('names only the check that is no routine, and a second run changes nothing', async () => {
    const check = (id: string, extra = {}) => ({ id, plugin: 'lab', skill: `/lab:${id}`, enabled: true, trigger: 'interval', interval_days: 7, ...extra });
    const reflect = (id: string, skill: string) => ({ id: `lab:${id}`, schedule: '5 9 * * 1', skill, enabled: true });
    const routines = [
      ...['a', 'b', 'c'].map(id => reflect(id, `hermitd:reflect --check-id ${id} --check lab:moved-${id}`)),
      reflect('d', '/hermitd:reflect --check-id other --check /lab:d --deep'),
      reflect('e', 'lab:e'),
      { ...reflect('f', '/lab:f --quiet'), enabled: false },
    ];
    const file = seedConfig(freshDir(), validConfig({
      scheduled_checks: [...'abcdef'].map(id => check(id)).concat(check('left', { trigger: 'session' })), routines,
      heartbeat: { every: '1h', stale_threshold: '3h', waiting_timeout: null }, custom_key: 'kept',
    }));
    fs.mkdirSync(path.dirname(stateOf(file)), { recursive: true });
    fs.writeFileSync(stateOf(file), JSON.stringify({ scheduled_checks: { a: { last_run: '2026-01-01' } }, counters: { total_runs: 5 } }));

    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({
      removed: ['scheduled_checks', 'heartbeat.stale_threshold', 'heartbeat.waiting_timeout'],
      note: 'Nothing runs these saved session checks, so the upgrade removed them: `left` (`/lab:left`). To use one, ask the agent to run it as a routine.',
    });
    expect(readConfig(file)).toEqual(validConfig({ routines, heartbeat: { every: '1h' }, custom_key: 'kept' }));
    expect(JSON.parse(fs.readFileSync(stateOf(file), 'utf8'))).toEqual({ counters: { total_runs: 5 } });

    const bytes = [file, stateOf(file)].map(f => fs.readFileSync(f, 'utf8'));
    const second = await migrate(file);
    expect([second.exitCode, second.stdout.trim()]).toEqual([0, 'OK']);
    expect([file, stateOf(file)].map(f => fs.readFileSync(f, 'utf8'))).toEqual(bytes);
  });

  test('says nothing when no session check was saved, and copes with broken values', async () => {
    for (const over of [{}, { scheduled_checks: [] }, { scheduled_checks: null, heartbeat: { stale_threshold: '3h' } }, { scheduled_checks: 'x', heartbeat: null }, { scheduled_checks: [null, 3], routines: [null, { id: 'x' }] }]) {
      const file = seedConfig(freshDir(), validConfig(over));
      const r = await migrate(file);
      expect([over, r.exitCode, r.stdout.includes('"note"')]).toEqual([over, 0, false]);
      expect(readConfig(file)).not.toHaveProperty('scheduled_checks');
      expect(readConfig(file).heartbeat ?? {}).not.toHaveProperty('stale_threshold');
    }
  });

  test('removes a heartbeat block only when it emptied it', async () => {
    for (const [heartbeat, after] of [[{}, {}], [{ stale_threshold: '3h' }, undefined]]) {
      const file = seedConfig(freshDir(), validConfig({ heartbeat }));
      expect((await migrate(file)).exitCode).toBe(0);
      expect(readConfig(file).heartbeat).toEqual(after);
    }
  });

  test('a state file it cannot write does not lose the note', async () => {
    const file = seedConfig(freshDir(), validConfig({ scheduled_checks: [{ id: 'left', skill: 'lab:left', trigger: 'session' }] }));
    const dir = path.dirname(stateOf(file));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateOf(file), JSON.stringify({ scheduled_checks: {} }));
    fs.chmodSync(dir, 0o555);
    try {
      const r = await migrate(file);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).note).toContain('`left`');
    } finally { fs.chmodSync(dir, 0o755); }
  });

  test('a removed key left in the config does not block another edit', async () => {
    const file = seedConfig(freshDir(), validConfig({ scheduled_checks: [{ trigger: 'interval' }], heartbeat: { stale_threshold: 5 } }));
    const r = await runEdit({ args: [file, 'set', 'heartbeat.every', '1h'] });
    expect(r.exitCode).toBe(0);
    expect(readConfig(file).heartbeat).toEqual({ stale_threshold: 5, every: '1h' });
  });
});

describe('migrate queue-nudge-default', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'queue-nudge-default'] });

  test('drops the earlier shipped 60 once and keeps an operator value', async () => {
    const file = seedConfig(freshDir(), validConfig({ tasks: { queue_nudge_minutes: 60 } }));
    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain('queue_nudge_minutes');
    expect(readConfig(file).tasks).toBeUndefined();
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    const sibling = seedConfig(freshDir(), validConfig({ tasks: { queue_nudge_minutes: 60, duties_open_records: false } }));
    expect((await migrate(sibling)).exitCode).toBe(0);
    expect(readConfig(sibling).tasks).toEqual({ duties_open_records: false });
    const custom = seedConfig(freshDir(), validConfig({ tasks: { queue_nudge_minutes: 90, duties_open_records: false } }));
    expect((await migrate(custom)).exitCode).toBe(0);
    expect(readConfig(custom).tasks).toEqual({ queue_nudge_minutes: 90, duties_open_records: false });
  });
});

describe('migrate explicit-nulls', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'explicit-nulls'] });

  test('gives each refused null the value it reads as, names the rest, and runs once', async () => {
    const file = seedConfig(freshDir(), validConfig({
      my_lab: null, push_notifications: null, chrome: null, voice: null, remote: null,
      heartbeat: { every: null, model: null, my_lab: null },
      backup: { enabled: true, push: null, schedule: null },
      browser: { chrome: null, engine: null, viewport: null },
      context_hygiene: { clear: { my_lab: [1], enabled: null }, compact: { min_context_tokens: null }, keep_alive: { enabled: null } },
      tasks: { queue_nudge_minutes: null, duties_open_records: null }, skills: { notify: null }, knowledge: { compiled_budget_chars: null },
      telemetry_export: { enabled: true, destination: null },
      quality_gate: 'off',
    }));
    const out = JSON.parse((await migrate(file)).stdout);
    expect(out.changed).toEqual({
      push_notifications: false, 'browser.chrome': 'chrome-for-testing', 'backup.push': false,
      'context_hygiene.compact.enabled': false, 'context_hygiene.keep_alive.enabled': false,
    });
    expect(out.removed.sort()).toEqual([
      'chrome', 'context_hygiene.clear.enabled', 'context_hygiene.compact.min_context_tokens', 'heartbeat.every',
      'telemetry_export.destination', 'voice',
    ]);
    expect(out.left.sort()).toEqual(['backup.schedule', 'browser.engine', 'knowledge.compiled_budget_chars', 'skills.notify', 'tasks.duties_open_records', 'tasks.queue_nudge_minutes']);
    const saved = readConfig(file);
    expect(saved).toMatchObject({
      my_lab: null, remote: null, quality_gate: 'off', heartbeat: { model: null, my_lab: null },
      backup: { enabled: true, push: false, schedule: null }, browser: { chrome: 'chrome-for-testing', engine: null, viewport: null },
      context_hygiene: { clear: { my_lab: [1] }, compact: { enabled: false }, keep_alive: { enabled: false } },
    });
    const bytes = fs.readFileSync(file, 'utf8');
    const again = JSON.parse((await migrate(file)).stdout);
    expect([again.changed, again.removed, again.left.length]).toEqual([undefined, undefined, 6]);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('a Docker project keeps stable Chrome', async () => {
    const dir = freshDir();
    const file = seedConfig(dir, validConfig({ browser: { chrome: null } }));
    fs.writeFileSync(path.join(path.dirname(path.dirname(file)), 'docker-compose.hermit.yml'), '');
    expect(JSON.parse((await migrate(file)).stdout).changed).toEqual({ 'browser.chrome': 'chrome' });
  });

  test('a required key stays null and is named', async () => {
    const file = seedConfig(freshDir(), validConfig({ channels: null }));
    expect(JSON.parse((await migrate(file)).stdout).left).toEqual(['channels']);
    expect(readConfig(file).channels).toBeNull();
  });

  test('nothing to change prints OK and writes nothing', async () => {
    const file = seedConfig(freshDir(), validConfig({ budget: { daily_usd: null }, my_lab: { a: null } }));
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).stdout.trim()).toBe('OK');
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });
});

test('keys of your own can be set, at the top level and inside blocks', async () => {
  const file = seedConfig(freshDir(), validConfig());
  for (const key of ['my_lab', 'heartbeat.my_lab', 'context_hygiene.clear.my_lab']) {
    expect((await runEdit({ args: [file, 'set', key, '{"a":null}'] })).stdout.trim()).toBe('OK');
  }
  expect(readConfig(file)).toMatchObject({ my_lab: { a: null }, heartbeat: { my_lab: { a: null } }, context_hygiene: { clear: { my_lab: { a: null } } } });
});

test('a refused null names the default to go back to, and a refused block names its type', async () => {
  const file = seedConfig(freshDir(), validConfig());
  const bytes = fs.readFileSync(file, 'utf8');
  expect((await runEdit({ args: [file, 'set', 'heartbeat.every', 'null'] })).stdout).toContain('heartbeat.every: null is not a value here; unset it to use the default');
  expect((await runEdit({ args: [file, 'set', 'heartbeat', 'off'] })).stdout).toContain('heartbeat: expected object, got string');
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
});

describe('migrate flow-capture', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'flow-capture'] });

  test('adds a missing capture once and keeps one the operator set', async () => {
    const file = seedConfig(freshDir(), validConfig({ browser: { enabled: true, options: { idleTimeout: 60 } } }));
    expect((await migrate(file)).exitCode).toBe(0);
    expect(readConfig(file).browser.options).toEqual({ idleTimeout: 60, capture: ['flow'] });
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    const off = seedConfig(freshDir(), validConfig({ browser: { enabled: true, options: { capture: [] } } }));
    expect((await migrate(off)).exitCode).toBe(0);
    expect(readConfig(off).browser.options).toEqual({ capture: [] });
  });
});

describe('migrate channel-home', () => {
  test('seeds empty homes, excludes maintainers, preserves pins, and runs once', async () => {
    const file = seedConfig(freshDir(), {
      channels: {
        primary: 'discord',
        discord: { default_chat_id: '', dm_channel_id: 'HOME', custom: 'preserved' },
        telegram: { default_chat_id: null, dm_channel_id: 'T1' },
        custom: { dm_channel_id: 'M1', maintainer_channel_id: 'M1', send_script: 'send' },
        pinned: { default_chat_id: 'PIN', dm_channel_id: 'OTHER' },
        empty: { dm_channel_id: '' },
      },
    });
    const args = [file, 'migrate', 'channel-home'];
    const result = await runEdit({ args });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('OK');
    expect(readConfig(file).channels).toEqual({
      primary: 'discord', discord: { default_chat_id: 'HOME', custom: 'preserved' },
      telegram: { default_chat_id: 'T1' },
      custom: { maintainer_channel_id: 'M1', send_script: 'send' },
      pinned: { default_chat_id: 'PIN' }, empty: {},
    });
    const ledger = path.join(path.dirname(file), 'state/settings-audit.jsonl');
    const audit = fs.readFileSync(ledger, 'utf8');
    const bytes = fs.readFileSync(file, 'utf8');
    const mtime = fs.statSync(file).mtimeMs;
    const again = await runEdit({ args });
    expect(again.exitCode).toBe(0);
    expect(again.stdout.trim()).toBe('OK');
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    expect(fs.readFileSync(ledger, 'utf8')).toBe(audit);
  });
});

test('chat instructions append, replace and remove preserve siblings and reject invalid writes', async () => {
  const dir = freshDir();
  const original = { chat_id: 'C1', text: 'Review' };
  const sibling = { chat_id: 'C2', text: 'Check' };
  const file = seedConfig(dir, validConfig({ channels: { discord: { instructions: [original], allowed_users: ['U1'] }, telegram: { enabled: true } } }));
  const edit = (verb: string, key: string, value?: unknown) => runEdit({
    args: [file, verb, `channels.discord.instructions.${key}`, ...(value === undefined ? [] : [JSON.stringify(value)])],
  });
  expect((await edit('set', '1', sibling)).exitCode).toBe(0);
  expect((await edit('set', '0', { ...original, text: 'Changed' })).exitCode).toBe(0);
  for (const value of [sibling, { ...original, text: 'x'.repeat(2001) }]) {
    const before = readConfig(file);
    const r = await edit('set', '0', value);
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout).error).toBe('invalid_config');
    expect(readConfig(file)).toEqual(before);
  }
  expect((await edit('unset', '0')).exitCode).toBe(0);
  expect(readConfig(file).channels).toEqual({ discord: { instructions: [sibling], allowed_users: ['U1'] }, telegram: { enabled: true } });
});

describe('plugin routine migrations', () => {
  const row = (id: string, skill: string) => ({ id, skill, schedule: '0 9 * * *', enabled: true });
  const migrate = (file: string, plugin = 'hermitd-example', ids = 'morning-brief,patterns') =>
    runEdit({ args: [file, 'migrate', 'plugin-routine-ids', '--plugin', plugin, '--ids', ids] });

  test('renames only owned seeded routines, including reflect wrappers, and reruns as OK', async () => {
    const file = seedConfig(freshDir(), { routines: [
      { ...row('morning-brief', 'hermitd-example:brief --morning'), model: 'haiku', custom: true },
      row('operator-check', 'hermitd-example:brief'),
      row('patterns', 'hermitd:reflect --check-id patterns --check hermitd-example:patterns --quick'),
      row('foreign', 'other:brief'),
    ] });
    const r = await migrate(file);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ renamed: [
      { from: 'morning-brief', to: 'hermitd-example:morning-brief' },
      { from: 'patterns', to: 'hermitd-example:patterns' },
    ] });
    expect(readConfig(file).routines).toEqual([
      { ...row('hermitd-example:morning-brief', 'hermitd-example:brief --morning'), model: 'haiku', custom: true },
      row('operator-check', 'hermitd-example:brief'),
      row('hermitd-example:patterns', 'hermitd:reflect --check-id patterns --check hermitd-example:patterns --quick'),
      row('foreign', 'other:brief'),
    ]);
    const before = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).stdout.trim()).toBe('OK');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('same seeded id belongs only to the invoking plugin, including wrapped checks', async () => {
    for (const skill of ['hermitd-fitness:fitness-brief --morning',
      'hermitd:reflect --check-id morning-brief --check hermitd-fitness:fitness-brief --morning']) {
      const file = seedConfig(freshDir(), { routines: [row('morning-brief', skill)] });
      expect((await migrate(file, 'hermitd-homeassistant')).stdout.trim()).toBe('OK');
      expect(readConfig(file).routines[0].id).toBe('morning-brief');
      expect((await migrate(file, 'hermitd-fitness')).exitCode).toBe(0);
      expect(readConfig(file).routines[0].id).toBe('hermitd-fitness:morning-brief');
    }
  });

  test('carries renamed routines\' schedule cursors and leaves other cursors alone', async () => {
    const root = freshDir();
    const file = seedConfig(root, { routines: [
      row('morning-brief', 'hermitd-example:brief --morning'),
      row('patterns', 'hermitd:reflect --check-id patterns --check hermitd-example:patterns'),
      row('foreign', 'other:brief'),
    ] });
    const schedulePath = path.join(root, '.hermit', 'state', 'routine-schedule.json');
    fs.mkdirSync(path.dirname(schedulePath), { recursive: true });
    const mark = (m: string) => ({ last_consumed_mark: `2026-10-24T0${m}:00:00.000Z` });
    fs.writeFileSync(schedulePath, JSON.stringify({
      'morning-brief': mark('1'),
      patterns: mark('2'),
      'hermitd-example:patterns': mark('3'),
      foreign: mark('4'),
    }));
    expect((await migrate(file)).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(schedulePath, 'utf8'))).toEqual({
      'hermitd-example:morning-brief': mark('1'),
      patterns: mark('2'),
      'hermitd-example:patterns': mark('3'),
      foreign: mark('4'),
    });
  });

  test('notes script-gated renames only, and a replay prints OK', async () => {
    const root = freshDir();
    const gate = path.join(root, 'gates', 'brief.sh');
    fs.mkdirSync(path.dirname(gate), { recursive: true });
    fs.writeFileSync(gate, '#!/bin/sh\necho WAKE\n', { mode: 0o755 });
    const file = seedConfig(root, { routines: [
      { ...row('morning-brief', 'hermitd-example:brief'), precheck: 'gates/brief.sh' },
      { ...row('patterns', 'hermitd-example:patterns'), precheck: 'reflect' },
    ] });
    const r = await migrate(file);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.renamed).toHaveLength(2);
    expect(out.note).toContain('hermitd-example:morning-brief');
    expect(out.note).not.toContain('patterns');
    expect((await migrate(file)).stdout.trim()).toBe('OK');
  });

  test('builtin-gated and ungated renames carry no note', async () => {
    const file = seedConfig(freshDir(), { routines: [
      row('morning-brief', 'hermitd-example:brief'),
      { ...row('patterns', 'hermitd-example:patterns'), precheck: 'doctor' },
    ] });
    const out = JSON.parse((await migrate(file)).stdout);
    expect(out.renamed).toHaveLength(2);
    expect(out).not.toHaveProperty('note');
  });

  test('renames even when a project skill shares the plugin skill name', async () => {
    const root = freshDir();
    fs.mkdirSync(path.join(root, '.claude/skills/brief'), { recursive: true });
    const file = seedConfig(root, { routines: [row('morning-brief', 'hermitd-example:brief')] });
    expect((await migrate(file)).exitCode).toBe(0);
    expect(readConfig(file).routines[0].id).toBe('hermitd-example:morning-brief');
  });

  test('empty input prints OK for both migrations', async () => {
    const file = seedConfig(freshDir(), {});
    expect((await migrate(file)).stdout.trim()).toBe('OK');
    expect((await runEdit({ args: [file, 'migrate', 'clear-sibling-boot-skill', '--skill', '/hermitd-example:start'] })).stdout.trim()).toBe('OK');
  });

  test('clears only the exact named startup skill', async () => {
    for (const boot_skill of ['/hermitd-example:start', '/hermitd-example:other', '/hermitd-other:start', '/acme-hermit:boot', '/hermitd:resident-start', '/operator:start', 'local-start', null]) {
      const file = seedConfig(freshDir(), { boot_skill, custom: true });
      const args = [file, 'migrate', 'clear-sibling-boot-skill', '--skill', '/hermitd-example:start'];
      const r = await runEdit({ args });
      expect(r.exitCode).toBe(0);
      if (boot_skill === '/hermitd-example:start') {
        expect(JSON.parse(r.stdout)).toEqual({ cleared: boot_skill });
        expect(readConfig(file)).toEqual({ boot_skill: null, custom: true });
      } else {
        expect(r.stdout.trim()).toBe('OK');
        expect(readConfig(file)).toEqual({ boot_skill, custom: true });
      }
      expect((await runEdit({ args })).stdout.trim()).toBe('OK');
    }
  });

  test('argument-free migrations still reject extra arguments', async () => {
    const file = seedConfig(freshDir(), {});
    const r = await runEdit({ args: [file, 'migrate', 'channel-home', 'extra'] });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'unsupported_migration' });
  });

  test('clear-sibling-boot-skill rejects malformed arguments', async () => {
    const config = { boot_skill: '/hermitd-example:start' };
    const bad = [
      [],
      ['--skill'],
      ['--plugin', 'hermitd-example', '--skill', '/hermitd-example:start'],
      ['--skill', '/hermitd-example:start', 'extra'],
      ['--skill', 'start'],
      ['--skill', '/hermitd-example'],
      ['--skill', '/hermitd-example:'],
      ['--skill', '/Bad_Id:start'],
      ['--skill', '/hermitd-example:start --flag'],
    ];
    for (const extra of bad) {
      const file = seedConfig(freshDir(), config);
      const r = await runEdit({ args: [file, 'migrate', 'clear-sibling-boot-skill', ...extra] });
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout).error).toContain('expected --skill /<plugin>:<name>');
      expect(readConfig(file)).toEqual(config);
    }
  });
});

test('page-delivery migration maps the old publish decision once and never turns a no into a yes', async () => {
  for (const [before, after] of [
    [undefined, { delivery: 'file' }],
    [{ publish_authorized: null, dashboard: true }, { delivery: 'file', dashboard: true }],
    [{ publish_authorized: true, dashboard: true }, { delivery: 'link', dashboard: true }],
    [{ publish_authorized: false }, { delivery: 'file' }],
    [{ publish_authorized: false, dashboard: true }, { delivery: 'file', dashboard: false }],
    [{ publish_authorized: false, dashboard: true, backend: 'host' }, { delivery: 'file', dashboard: true, backend: 'host' }],
  ] as const) {
    const file = seedConfig(freshDir(), before ? { artifacts: before } : {});
    const first = await runEdit({ args: [file, 'migrate', 'page-delivery'] });
    expect(readConfig(file).artifacts).toEqual(after);
    expect(JSON.parse(first.stdout)).toEqual({ delivery: after.delivery });
    const second = await runEdit({ args: [file, 'migrate', 'page-delivery'] });
    expect(second.stdout.trim()).toBe('OK');
    expect(readConfig(file).artifacts).toEqual(after);
  }
});

test('chrome warns only when enabling it from off', async () => {
  for (const [before, raw, warned] of [[false, 'yes', true], [true, 'yes', false], [true, 'no', false], [false, 'no', false]] as const) {
    const file = seedConfig(freshDir(), { chrome: before });
    const result = await runEdit({ args: [file, 'apply-known', 'chrome', raw] });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).applies.includes('Warning: Claude in Chrome uses')).toBe(warned);
    expect(readConfig(file).chrome).toBe(raw === 'yes');
  }
});


test('browser settings preserve Chrome prerequisites and refuse disabling its selected default', async () => {
  const file = seedConfig(freshDir(), { chrome: false });
  const set = (arg: string, value: string) => runEdit({ args: [file, 'apply-known', arg, value] });
  expect((await set('browser-default', 'chrome')).exitCode).toBe(1);
  expect((await set('chrome', 'true')).exitCode).toBe(0);
  expect((await set('browser-default', 'chrome')).exitCode).toBe(0);
  const refused = await set('chrome', 'false');
  expect(refused.exitCode).toBe(1);
  expect(readConfig(file).chrome).toBe(true);
  expect((await set('browser-default', 'agent-browser')).exitCode).toBe(0);
  expect((await set('browser', 'false')).exitCode).toBe(0);
  expect(readConfig(file).browser).toEqual({ default: 'agent-browser', enabled: false });
  for (const value of ['0', '1800']) {
    expect((await set('browser-inactivity-timeout', value)).exitCode).toBe(0);
    expect(readConfig(file).browser.inactivity_timeout).toBe(Number(value));
  }
  expect(JSON.parse((await set('browser-inactivity-timeout', 'soon')).stdout).status).toBe('refused');
  expect(readConfig(file).browser.inactivity_timeout).toBe(1800);
  for (const value of [false, true]) {
    expect((await set('browser-saved-logins', String(value))).exitCode).toBe(0);
    expect(readConfig(file).browser.saved_logins).toBe(value);
  }
});

test('browser migration defaults on, preserves existing decisions, and declines an operator browser', async () => {
  const root = freshDir(), file = seedConfig(root, { chrome: false, custom: 'kept' });
  const migrate = () => runEdit({ args: [file, 'migrate', 'browser-default-on'] });
  const first = await migrate();
  expect(first.exitCode).toBe(0);
  expect(JSON.parse(first.stdout).note).toContain('default browser: agent-browser');
  expect(readConfig(file)).toMatchObject({ custom: 'kept', browser: { enabled: true, default: 'agent-browser', port: null, host: null } });
  const bytes = fs.readFileSync(file, 'utf8');
  expect((await migrate()).exitCode).toBe(0); expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  fs.writeFileSync(file, '{"custom":"kept"}');
  fs.writeFileSync(path.join(root, 'Dockerfile.hermit'), 'RUN npm install -g agent-browser\n');
  const declined = await migrate();
  expect(declined.exitCode).toBe(0); expect(JSON.parse(declined.stdout).note).toContain('left off');
  expect(readConfig(file).browser.enabled).toBe(false);
});
test('browser migration retains Chrome only when its auth permits it', async () => {
  for (const auth_mode of ['login', 'token']) {
    const root = freshDir(), file = seedConfig(root, { chrome: true, auth_mode });
    const result = await runEdit({ args: [file, 'migrate', 'browser-default-on'], env: {
      CLAUDE_CONFIG_DIR: path.join(root, 'isolated-config'), ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
    } });
    expect(result.exitCode).toBe(0);
    expect(readConfig(file).browser.default).toBe(auth_mode === 'login' ? 'chrome' : 'agent-browser');
  }
});

test('task-decisions migration drops only the removed artifact key and is idempotent', async () => {
  const dir = freshDir();
  const file = seedConfig(dir, { agent_name: 'Atlas', artifacts: { dashboard: true, proposals: true, weekly_review: false }, custom: 'keep' });
  const artifacts = path.join(dir, '.hermit', 'state', 'artifacts.json');
  fs.mkdirSync(path.dirname(artifacts), { recursive: true });
  fs.writeFileSync(artifacts, JSON.stringify({ dashboard: { id: 'keep' }, proposals: { id: 'old' } }));
  for (let pass = 0; pass < 2; pass++) {
    const result = await runEdit({ cwd: dir, env: { AGENT_DIR: path.join(dir, '.hermit') }, args: [file, 'migrate', 'task-decisions'] });
    expect(result.exitCode).toBe(0);
    expect(readConfig(file)).toEqual({ agent_name: 'Atlas', artifacts: { dashboard: true, weekly_review: false }, custom: 'keep' });
    expect(JSON.parse(fs.readFileSync(artifacts, 'utf8'))).toEqual({ dashboard: { id: 'keep' } });
    expect(result.stdout.includes('The proposals page is no longer updated')).toBe(pass === 0);
  }
});


test('task-decisions leaves missing and unparseable artifact files untouched', async () => {
  for (const content of [null, '{broken']) {
    const dir = freshDir();
    const file = seedConfig(dir, { agent_name: 'Atlas' });
    const artifacts = path.join(dir, '.hermit', 'state', 'artifacts.json');
    if (content !== null) {
      fs.mkdirSync(path.dirname(artifacts), { recursive: true });
      fs.writeFileSync(artifacts, content);
    }
    const result = await runEdit({ cwd: dir, env: { AGENT_DIR: path.join(dir, '.hermit') }, args: [file, 'migrate', 'task-decisions'] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('The proposals page');
    if (content === null) expect(fs.existsSync(artifacts)).toBe(false);
    else expect(fs.readFileSync(artifacts, 'utf8')).toBe(content);
  }
});

test('timezone writes refuse scheduler-invalid values but preserve prior errors on unrelated edits', async () => {
  const file = seedConfig(freshDir(), { timezone: 'UTC' });
  const before = fs.readFileSync(file, 'utf8');
  const refused = await runEdit({ args: [file, 'apply-known', 'timezone', 'WEST'] });
  expect(JSON.parse(refused.stdout).error).toBe('invalid_config');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  fs.writeFileSync(file, JSON.stringify({ timezone: 'WEST' }));
  const kept = await runEdit({ args: [file, 'apply-known', 'name', 'Atlas'] });
  expect(kept.exitCode).toBe(0);
  expect(readConfig(file)).toMatchObject({ timezone: 'WEST', agent_name: 'Atlas' });
});

for (const timezone of ['WEST', 'UTC', null]) {
  test(`timezone-check reports ${timezone} without touching config bytes`, async () => {
    const file = seedConfig(freshDir(), { timezone });
    const before = fs.readFileSync(file, 'utf8');
    const result = await runEdit({ args: [file, 'migrate', 'timezone-check'] });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.timezone_check).toBe(timezone === 'WEST' ? 'unusable' : timezone === null ? 'unset' : 'usable');
    if (timezone === 'WEST') expect(report.timezone).toBe('WEST');
    else expect(report).not.toHaveProperty('note');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
}

test('an env key that is not a valid variable name is refused, and one already there does not block other edits', async () => {
  const dir = freshDir();
  const file = seedConfig(dir, validConfig());
  const before = readConfig(file);
  const refused = await runEdit({ args: [file, 'set', 'env.MY-KEY', '"x"'] });
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout).error).toBe('invalid_config');
  expect(readConfig(file)).toEqual(before);

  const kept = seedConfig(freshDir(), validConfig({ env: { 'A;touch x;B': '1' } }));
  expect((await runEdit({ args: [kept, 'set', 'env.GOOD', '"1"'] })).exitCode).toBe(0);
  expect(readConfig(kept).env).toEqual({ 'A;touch x;B': '1', GOOD: '1' });
});

describe('migrate chat-commands-map', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'chat-commands-map'] });

  test('converts names, helper entries and scripts with chat bindings once', async () => {
    const file = seedConfig(freshDir(), validConfig({ chat_commands: [
      'issues', { name: 'other', session: 'helper', chat: 'example:room' }, { name: 'report', script: 'bin/report', chat: 'example:room' },
    ] }));
    expect((await migrate(file)).exitCode).toBe(0);
    const config = readConfig(file);
    expect(config.chat_commands).toEqual({ issues: {}, other: { session: 'helper' }, report: { script: 'bin/report', allow: ['operators', 'chat:example:room'] } });
    expect(validate(config).errors).toEqual([]);
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('leaves an existing map and a missing key alone', async () => {
    for (const settings of [{ chat_commands: { pause: { enabled: false } } }, {}]) {
      const file = seedConfig(freshDir(), validConfig(settings));
      const bytes = fs.readFileSync(file, 'utf8');
      expect((await migrate(file)).exitCode).toBe(0);
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    }
  });
});

describe('migrate doctor-modes', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'doctor-modes'] });

  test('rewrites hermit-health and hermit-evolution routines keeping trailing args, leaves doctor-fix listed, and is idempotent', async () => {
    const file = seedConfig(freshDir(), validConfig({
      routines: [
        { id: 'daily-health', schedule: '0 8 * * *', skill: 'hermitd:hermit-health', enabled: true },
        { id: 'lint-health', schedule: '0 9 * * *', skill: '/hermitd:hermit-health --lint', enabled: true },
        { id: 'monthly-trends', schedule: '0 10 1 * *', skill: 'hermitd:hermit-evolution --extra', enabled: true },
        { id: 'slash-trends', schedule: '0 11 1 * *', skill: '/hermitd:hermit-evolution', enabled: true },
        { id: 'bad-fix', schedule: '0 12 * * *', skill: 'hermitd:doctor-fix', enabled: true },
        { id: 'hermitd:doctor', schedule: '10 9 * * 1', skill: 'hermitd:hermit-doctor --maintainer', enabled: true },
      ],
    }));

    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    const receipt = JSON.parse(first.stdout);
    expect(receipt.rewritten).toHaveLength(4);
    expect(receipt.doctor_fix_routines).toEqual(['bad-fix']);

    const config = readConfig(file);
    expect(config.routines.map((r: any) => [r.id, r.skill])).toEqual([
      ['daily-health', 'hermitd:hermit-doctor health'],
      ['lint-health', 'hermitd:hermit-doctor health --lint'],
      ['monthly-trends', 'hermitd:hermit-doctor trends --extra'],
      ['slash-trends', 'hermitd:hermit-doctor trends'],
      ['bad-fix', 'hermitd:doctor-fix'],
      ['hermitd:doctor', 'hermitd:hermit-doctor --maintainer'],
    ]);

    const bytes = fs.readFileSync(file, 'utf8');
    const second = await migrate(file);
    expect(second.exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    const secondReceipt = JSON.parse(second.stdout);
    expect(secondReceipt.rewritten).toBeUndefined();
    expect(secondReceipt.doctor_fix_routines).toEqual(['bad-fix']);
  });
});

describe('migrate doctor-maintainer-flag', () => {
  const migrate = (file: string) => runEdit({ args: [file, 'migrate', 'doctor-maintainer-flag'] });

  test('drops only the bare doctor flag, keeps every other routine and field, and is idempotent', async () => {
    const routines = [
      { id: 'hermitd:doctor', schedule: '10 9 * * *', skill: 'hermitd:hermit-doctor --maintainer', model: 'haiku', enabled: true },
      { id: 'slash', schedule: '0 8 * * *', skill: '/hermitd:hermit-doctor --maintainer', enabled: false },
      { id: 'custom', schedule: '0 9 * * *', skill: 'hermitd:hermit-doctor health --maintainer', enabled: true },
      { id: 'cost', schedule: '0 10 * * *', skill: 'hermitd:cost-reflect --maintainer', enabled: true },
      { id: 'bare', schedule: '0 11 * * *', skill: 'hermitd:hermit-doctor', enabled: true },
    ];
    const file = seedConfig(freshDir(), validConfig({ routines }));

    const first = await migrate(file);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout).rewritten).toEqual(['hermitd:doctor', 'slash']);
    expect(readConfig(file).routines).toEqual([
      { ...routines[0], skill: 'hermitd:hermit-doctor' },
      { ...routines[1], skill: '/hermitd:hermit-doctor' },
      ...routines.slice(2),
    ]);

    const bytes = fs.readFileSync(file, 'utf8');
    const second = await migrate(file);
    expect(second.exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });

  test('a config without routines is left alone', async () => {
    const file = seedConfig(freshDir(), { agent_name: 'Test' });
    const bytes = fs.readFileSync(file, 'utf8');
    expect((await migrate(file)).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  });
});

describe('allowed_users receipt', () => {
  const setup = (channel: string, access?: object) => {
    const dir = freshDir();
    const file = seedConfig(dir, { channels: { [channel]: { enabled: true, state_dir: 'chan', allowed_users: ['1', '2'] } } });
    fs.mkdirSync(path.join(dir, 'chan'));
    if (access) fs.writeFileSync(path.join(dir, 'chan', 'access.json'), JSON.stringify(access));
    const edit = async (...args: string[]) => (await runEdit({ args: [file, ...args],
      env: { CLAUDE_CONFIG_DIR: path.join(dir, 'home'), DISCORD_STATE_DIR: '' } })).stdout.trim();
    return { dir, file, edit };
  };

  test('says the plugin still decides when hermitd cannot read its access rules', async () => {
    const { dir, file, edit } = setup('teamchat');
    for (const args of [['append', 'channels.teamchat.allowed_users', '"@bob:example.org"'],
      ['set', 'channels.teamchat.allowed_users', '["1"]'], ['set', 'channels.teamchat.allowed_users', '["1"]'], ['unset', 'channels.teamchat.allowed_users']]) {
      expect(JSON.parse(await edit(...args))).toMatchObject({ status: 'saved', reason: 'no_access_file',
        note: expect.stringContaining('Do not say that someone can write'), state_dir: path.join(dir, 'chan') });
    }
    expect(readConfig(file).channels.teamchat).not.toHaveProperty('allowed_users');
  });

  test('covers a list written with the whole channel, not a channel written without one', async () => {
    const { edit } = setup('teamchat');
    expect(JSON.parse(await edit('set', 'channels.teamchat', '{"enabled":true,"state_dir":"chan","allowed_users":["1","@bob:example.org"]}')))
      .toMatchObject({ status: 'saved', reason: 'no_access_file' });
    expect(JSON.parse(await edit('set', 'channels', '{"teamchat":{"enabled":true,"state_dir":"chan","allowed_users":["1"]}}')))
      .toMatchObject({ status: 'saved', reason: 'no_access_file' });
    expect(await edit('set', 'channels.other', '{"enabled":true}')).toBe('OK');
  });

  test('says so when the access file cannot be read', async () => {
    const { dir, edit } = setup('teamchat');
    fs.mkdirSync(path.join(dir, 'chan', 'access.json'));
    expect(JSON.parse(await edit('append', 'channels.teamchat.allowed_users', '"3"')))
      .toMatchObject({ status: 'saved', reason: 'access_file_unreadable' });
  });

  test('stays OK with a readable access file, on connector, for a lockdown and for other keys', async () => {
    expect(await setup('discord', { allowFrom: ['1'] }).edit('append', 'channels.discord.allowed_users', '"3"')).toBe('OK');
    expect(await setup('connector').edit('append', 'channels.connector.allowed_users', '"3"')).toBe('OK');
    const teamchat = setup('teamchat');
    expect(await teamchat.edit('set', 'channels.teamchat.allowed_users', '[]')).toBe('OK');
    expect(await teamchat.edit('set', 'channels.teamchat.enabled', 'false')).toBe('OK');
  });
});

test('changing a bad backup remote still fails without echoing either value', async () => {
  const file = seedConfig(freshDir(), { backup: { remote: 'CANARY1' } });
  const result = await runEdit({ args: [file, 'set', 'backup.remote', 'CANARY2'] });
  expect(result.stdout).toContain('backup.remote');
  expect(result.stdout).not.toContain('CANARY');
  expect(readConfig(file).backup.remote).toBe('CANARY1');
});

test('browser-access retires the list, preserves only verified routes and grants nobody saving', async () => {
  for (const empty of [true, false]) {
    const admins = empty ? [] : [
      { login: 'ana@example.test', mentions: { discord: '<@21>', telegram: 'tg://user?id=99' } },
      { login: 'No match', mentions: { discord: '<@55>', slack: 'name' } },
    ];
    const file = seedConfig(freshDir(), { chat_commands: { $access: 1 }, browser: { port: 6080, admins },
      channels: { discord: { operators: ['55'], allowed_users: ['21'] }, telegram: {}, slack: {} } });
    const run = () => runEdit({ args: [file, 'migrate', 'browser-access'] });
    const first = await run();
    expect(first.exitCode).toBe(0);
    const config = readConfig(file);
    expect(config.browser).toEqual({ port: 6080 });
    expect(config.grants['browser:control']).toEqual(empty ? ['operators'] : ['tailscale:ana@example.test', 'discord:21', 'telegram:99']);
    expect(config.grants['browser:save-logins']).toEqual([]);
    if (!empty) expect(first.stdout).toContain('No match');
    const report = path.join(path.dirname(file), 'state/browser-access-upgrade.json');
    const dropped = () => fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null;
    const expected = empty ? null : ['No match (discord)', 'No match (slack)', 'No match'];
    expect(dropped()).toEqual(expected);
    expect((await run()).exitCode).toBe(0);
    expect(readConfig(file)).toEqual(config);
    expect(dropped()).toEqual(expected);
  }
});

test('browser-access keeps a grant that is already there, never widens to operators, and reports everyone it drops', async () => {
  const ana = { login: 'ana', mentions: { discord: '21' } };
  const bea = { login: 'bea', mentions: { discord: '22' } };
  const lost = { login: 'lost', mentions: { discord: '99' } };
  const cases = [
    // Nobody matched: no one gets it, operators included.
    { admins: [lost], grants: {}, control: [], saving: [], dropped: ['lost (discord)', 'lost'] },
    // Set before the upgrade, or left by a run that stopped halfway: it wins, and whoever it leaves out is named.
    { admins: [ana, bea, lost], grants: { 'browser:control': ['operators'] }, control: ['operators'], saving: [], dropped: ['lost (discord)', 'lost', 'bea (discord)'] },
    { admins: [ana], grants: { 'browser:control': ['discord:21'] }, control: ['discord:21'], saving: [], dropped: null },
    { admins: [], grants: { 'browser:control': [] }, control: [], saving: [], dropped: null },
    { admins: [ana], grants: { 'browser:save-logins': ['discord:21'] }, control: ['discord:21'], saving: ['discord:21'], dropped: null },
  ];
  for (const { admins, grants, control, saving, dropped } of cases) for (const stopped of [false, true]) {
    const file = seedConfig(freshDir(), { chat_commands: { $access: 1 }, browser: { admins }, grants,
      channels: { discord: { operators: ['21'], allowed_users: ['21', '22'] } } });
    const report = path.join(path.dirname(file), 'state/browser-access-upgrade.json');
    // A stop between the report and the config leaves the config as it was and the report written.
    if (stopped && dropped) { fs.mkdirSync(path.dirname(report), { recursive: true }); fs.writeFileSync(report, JSON.stringify(dropped)); }
    for (let i = 0; i < 2; i++) {
      expect((await runEdit({ args: [file, 'migrate', 'browser-access'] })).exitCode).toBe(0);
      expect(readConfig(file).grants).toEqual({ 'browser:control': control, 'browser:save-logins': saving });
      expect(readConfig(file).browser).toEqual({});
      expect(fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null).toEqual(dropped);
    }
  }
});
