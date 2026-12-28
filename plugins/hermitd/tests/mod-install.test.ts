// The agent's own mods: mod-install, mod-remove and the core mod's verdict (scripts/mod-install.ts,
// scripts/mod-remove.ts, lib/mod-pins.ts).
//
// Claude Code's plugin CLI is a stand-in `claude` on PATH that keeps install records in a JSON
// file and writes `enabledPlugins` keys the way the real one does, so scope, key order and the
// verified install record are all observable.
//
// Usage: bun run test hermitd -- tests/mod-install.test.ts   (from the repo root)

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript, PLUGIN_ROOT } from './helpers/run';
import { setupWorkdir } from './helpers/workdir';
import { checkMod, reviewMod } from '../scripts/lib/mod-pins';
import { commitPin, pinState, readPins, readScript, readTicket, writeTicket } from '../scripts/lib/script-pins';
import { decideSettingsGate } from '../scripts/settings-gate';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const readJson = (p: string): any => { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } };

const MANIFEST = (name: string) => `{"name":"${name}","version":"0.1.0","description":"x"}`;
const bundle = (name = 'weather', register = 'export const register = () => {};') =>
  `=== .claude-plugin/plugin.json ===\n${MANIFEST(name)}\n=== hooks/hooks.json ===\n{ "modules": ["./register.ts"] }\n=== hooks/register.ts ===\n${register}\n`;

// The stand-in CLI. Records: { id, scope, enabled, projectPath, readFromFolder }.
const STUB = `
const fs = require('node:fs'); const path = require('node:path');
const state = process.env.STUB_STATE; const cwd = process.cwd();
const db = JSON.parse(fs.readFileSync(state, 'utf8'));
fs.appendFileSync(state + '.log', JSON.stringify({ argv: process.argv.slice(2), cwd }) + '\\n');
const save = () => fs.writeFileSync(state, JSON.stringify(db));
const file = scope => path.join(cwd, '.claude', scope === 'project' ? 'settings.json' : 'settings.local.json');
const keys = (scope, fn) => { let s = {}; try { s = JSON.parse(fs.readFileSync(file(scope), 'utf8')); } catch {} s.enabledPlugins = s.enabledPlugins || {}; fn(s.enabledPlugins); fs.mkdirSync(path.dirname(file(scope)), { recursive: true }); fs.writeFileSync(file(scope), JSON.stringify(s, null, 2)); };
const [, sub, a, b, c] = process.argv.slice(2);
if (sub === 'validate') { const bad = fs.existsSync(path.join(a, 'BAD')); console.log(JSON.stringify(bad ? { success: false, manifest: { errors: [] }, contents: [{ errors: [{ message: a + '/hooks/register.ts does not parse' }] }] } : { success: true })); process.exit(bad ? 1 : 0); }
if (sub === 'marketplace') process.exit(0);
if (sub === 'list') { console.log(JSON.stringify(db.records)); process.exit(0); }
if (sub === 'install') {
  if (db.failInstall) { console.error('boom'); process.exit(1); }
  const scope = c; const name = a.split('@')[0];
  db.records = db.records.filter(r => !(r.id === a && r.scope === scope && r.projectPath === cwd));
  db.records.push({ id: a, scope, enabled: true, projectPath: cwd, readFromFolder: path.join(cwd, '.claude/mods', name) });
  keys(scope, k => { k[a] = true; }); save(); process.exit(0);
}
if (sub === 'uninstall') {
  const scope = c; const before = db.records.length;
  db.records = db.records.filter(r => !(r.id === a && r.scope === scope));
  if (db.records.length === before) { console.error('not found'); process.exit(1); }
  keys(scope, k => { delete k[a]; }); save(); process.exit(0);
}
process.exit(2);
`;

type Rig = { dir: string; env: Record<string, string>; db: () => any; calls: () => { argv: string[]; cwd: string }[] };

function withRig(fn: (r: Rig) => Promise<void> | void, opts: { hermitdScope?: 'local' | 'project' | 'user' } = {}) {
  return async () => {
    const wd = setupWorkdir();
    try {
      const dir = wd.dir;
      const bin = path.join(dir, 'fakebin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}\n${STUB}`, { mode: 0o755 });
      const scope = opts.hermitdScope ?? 'local';
      const state = path.join(dir, 'stub.json');
      fs.writeFileSync(state, JSON.stringify({ records: [{ id: 'hermitd@hermitd', scope, enabled: true, projectPath: scope === 'user' ? undefined : dir }] }));
      if (scope !== 'user') fs.writeFileSync(path.join(dir, '.claude', scope === 'project' ? 'settings.json' : 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'hermitd@hermitd': true } }));
      fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ agent_name: 'Ada Bot', timezone: 'UTC' }));
      fs.writeFileSync(hermit(dir, 'state', 'script-pins.json'), '{}');
      await fn({
        dir, env: { AGENT_DIR: hermit(dir), PATH: `${bin}:${process.env.PATH}`, STUB_STATE: state },
        db: () => readJson(state),
        calls: () => fs.readFileSync(state + '.log', 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)),
      });
    } finally { wd.cleanup(); }
  };
}

const install = (r: Rig, args: string[], stdin = bundle()) => runScript('mod-install.ts', { args, stdin, env: r.env }).then(o => JSON.parse(o.stdout));
const settingsKeys = (dir: string, file: string) => Object.keys(readJson(path.join(dir, '.claude', file))?.enabledPlugins ?? {});

describe('mod-install', () => {
  test('saves, pins, lists, installs in hermitd\'s scope from the agent root and verifies the record', withRig(async r => {
    expect(await install(r, ['weather', '--bundle-stdin', '--chat-command'])).toEqual({ status: 'installed', name: 'weather', id: 'weather@ada-bot-mods', scope: 'local', reload: 'mod_not_loaded' });
    expect(pinState(hermit(r.dir), '.claude/mods/weather').state).toBe('pinned');
    expect(readJson(path.join(r.dir, '.claude/mods/.claude-plugin/marketplace.json')).plugins).toEqual([{ name: 'weather', source: './weather' }]);
    expect(settingsKeys(r.dir, 'settings.local.json')).toEqual(['hermitd@hermitd', 'weather@ada-bot-mods']);
    expect(readJson(hermit(r.dir, 'config.json')).chat_commands).toEqual({ weather: {} });
    const installs = r.calls().filter(c => c.argv[1] === 'install');
    expect(installs).toEqual([{ argv: ['plugin', 'install', 'weather@ada-bot-mods', '--scope', 'local'], cwd: r.dir }]);
  }));

  test('a project-scope hermitd gets project-scope mods, keyed after it', withRig(async r => {
    const settings = path.join(r.dir, '.claude', 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { 'weather@ada-bot-mods': true, 'hermitd@hermitd': true } }));
    expect((await install(r, ['weather', '--bundle-stdin'])).scope).toBe('project');
    expect(settingsKeys(r.dir, 'settings.json')).toEqual(['hermitd@hermitd', 'weather@ada-bot-mods']);
  }, { hermitdScope: 'project' }));

  test('a user-scope hermitd gets local mods', withRig(async r => {
    expect((await install(r, ['weather', '--bundle-stdin'])).scope).toBe('local');
  }, { hermitdScope: 'user' }));

  test('a re-install of an installed mod rewrites and re-pins it without another install', withRig(async r => {
    await install(r, ['weather', '--bundle-stdin']);
    const out = await install(r, ['weather', '--bundle-stdin'], bundle('weather', 'export const register = () => { /* v2 */ };'));
    expect(out.status).toBe('installed');
    expect(readScript(hermit(r.dir), '.claude/mods/weather')).toContain('v2');
    expect(pinState(hermit(r.dir), '.claude/mods/weather').state).toBe('pinned');
    expect(r.calls().filter(c => c.argv[1] === 'install')).toHaveLength(1);
  }));

  test('a bad bundle, a failed validate or a failed install leaves nothing behind', withRig(async r => {
    expect(await install(r, ['weather', '--bundle-stdin'], bundle('other'))).toEqual({ error: 'invalid_bundle:name_mismatch' });
    expect((await install(r, ['weather', '--bundle-stdin'], bundle() + '=== BAD ===\nx\n')).error).toBe('invalid_mod:hooks/register.ts does not parse');
    expect(await install(r, ['pause', '--bundle-stdin', '--chat-command'], bundle('pause'))).toEqual({ error: 'reserved_name' });
    fs.writeFileSync(path.join(r.dir, 'stub.json'), JSON.stringify({ ...r.db(), failInstall: true }));
    expect((await install(r, ['weather', '--bundle-stdin'])).error).toStartWith('install_failed');
    expect(fs.existsSync(path.join(r.dir, '.claude/mods/weather'))).toBe(false);
    expect(readPins(hermit(r.dir))['.claude/mods/weather']).toBeUndefined();
  }));

  test('review-commit pins only the folder under review, as it is on disk', withRig(async r => {
    await install(r, ['weather', '--bundle-stdin']);
    const key = '.claude/mods/weather';
    fs.writeFileSync(path.join(r.dir, key, 'hooks/register.ts'), 'export const register = () => { /* edited */ };\n');
    const edited = readScript(hermit(r.dir), key)!;
    const commit = (text: string) => runScript('mod-install.ts', { args: ['review-commit', 'weather', '--bundle-stdin'], stdin: text, env: r.env }).then(o => JSON.parse(o.stdout));
    expect(await commit(edited)).toEqual({ error: 'no_review_open' });
    const { hash } = pinState(hermit(r.dir), key);
    writeTicket(hermit(r.dir), { path: key, hash: hash!, kind: 'mod', expires_at: new Date(Date.now() + 60_000).toISOString() });
    expect(await commit(bundle())).toEqual({ error: 'content_mismatch' });
    // A save that breaks off removes the ticket, so the review counts as no verdict.
    const texts = hermit(r.dir, 'state', 'script-pins');
    fs.renameSync(texts, `${texts}.aside`);
    fs.writeFileSync(texts, '');
    expect((await commit(edited)).error).toStartWith('mod_install_failed:');
    expect(readTicket(hermit(r.dir), key)).toBeNull();
    fs.rmSync(texts);
    fs.renameSync(`${texts}.aside`, texts);
    writeTicket(hermit(r.dir), { path: key, hash: hash!, kind: 'mod', expires_at: new Date(Date.now() + 60_000).toISOString() });
    // A reviewer that drops the closing header marker still saves the same files.
    expect(await commit(edited.replaceAll(' ===\n', '\n'))).toEqual({ status: 'saved', path: key, reload: 'mod_not_loaded' });
    expect(pinState(hermit(r.dir), key).state).toBe('pinned');
  }));

  test('pin-existing pins listed mods as they are, moves misplaced keys after hermitd and removes a stray settings file', withRig(async r => {
    const mods = path.join(r.dir, '.claude/mods');
    for (const name of ['prs', 'issues']) {
      fs.mkdirSync(path.join(mods, name, '.claude-plugin'), { recursive: true });
      fs.mkdirSync(path.join(mods, name, 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(mods, name, '.claude-plugin/plugin.json'), MANIFEST(name));
      fs.writeFileSync(path.join(mods, name, 'hooks/hooks.json'), '{ "modules": ["./register.ts"] }');
      fs.writeFileSync(path.join(mods, name, 'hooks/register.ts'), 'export const register = () => {};');
    }
    fs.mkdirSync(path.join(mods, '.claude-plugin'));
    fs.writeFileSync(path.join(mods, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'resident-mods', owner: { name: 'x' }, plugins: [{ name: 'prs', source: './prs' }, { name: 'issues', source: './issues' }] }));
    // issues at project scope (loads before a local hermitd); prs enabled only by a settings file a wrong-cwd install left.
    fs.writeFileSync(path.join(r.dir, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'issues@resident-mods': true } }));
    fs.writeFileSync(path.join(r.dir, 'stub.json'), JSON.stringify({ records: [...r.db().records, { id: 'issues@resident-mods', scope: 'project', enabled: true, projectPath: r.dir, readFromFolder: path.join(mods, 'issues') }] }));
    fs.mkdirSync(path.join(mods, '.claude'));
    fs.writeFileSync(path.join(mods, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'prs@resident-mods': true } }));

    const first = JSON.parse((await runScript('mod-install.ts', { args: ['pin-existing'], env: r.env })).stdout);
    expect(first).toMatchObject({ status: 'ok', pinned: ['prs', 'issues'], removed_stray_settings: true });
    expect(first.moved.sort()).toEqual(['issues', 'prs']);
    expect(settingsKeys(r.dir, 'settings.local.json')).toEqual(['hermitd@hermitd', 'prs@resident-mods', 'issues@resident-mods']);
    expect(settingsKeys(r.dir, 'settings.json')).toEqual([]);
    expect(fs.existsSync(path.join(mods, '.claude'))).toBe(false);
    expect(fs.existsSync(hermit(r.dir, 'state', 'mod-pins-adopted.json'))).toBe(true);

    expect(JSON.parse((await runScript('mod-install.ts', { args: ['pin-existing'], env: r.env })).stdout)).toEqual({ status: 'ok', pinned: [], moved: [] });
  }));

  test('pin-existing tells the operator which mods could not be reinstalled', withRig(async r => {
    await install(r, ['weather', '--bundle-stdin']);
    const db = r.db();
    const records = db.records.map((p: any) => (p.id === 'weather@ada-bot-mods' ? { ...p, scope: 'project' } : p));
    fs.writeFileSync(path.join(r.dir, 'stub.json'), JSON.stringify({ records, failInstall: true }));
    const out = JSON.parse((await runScript('mod-install.ts', { args: ['pin-existing'], env: r.env })).stdout);
    expect(out).toMatchObject({ status: 'ok', moved: [], failed: ['weather'] });
    expect(out.note).toContain('weather');
  }));

  test('pin-existing does not call a mod the operator turned off a failed one', withRig(async r => {
    await install(r, ['weather', '--bundle-stdin']);
    const records = r.db().records.map((p: any) => (p.id === 'weather@ada-bot-mods' ? { ...p, enabled: false } : p));
    fs.writeFileSync(path.join(r.dir, 'stub.json'), JSON.stringify({ records }));
    fs.writeFileSync(path.join(r.dir, '.claude/settings.local.json'), JSON.stringify({ enabledPlugins: { 'weather@ada-bot-mods': false, 'hermitd@hermitd': true } }));
    const out = JSON.parse((await runScript('mod-install.ts', { args: ['pin-existing'], env: r.env })).stdout);
    expect(out).toEqual({ status: 'ok', pinned: [], moved: [] });
    expect(settingsKeys(r.dir, 'settings.local.json')).toEqual(['hermitd@hermitd', 'weather@ada-bot-mods']);
  }));

  test('mod-remove uninstalls it and drops its listing, command and pin, keeping the files', withRig(async r => {
    await install(r, ['weather', '--bundle-stdin', '--chat-command']);
    const out = JSON.parse((await runScript('mod-remove.ts', { args: ['weather'], env: r.env })).stdout);
    expect(out).toEqual({ status: 'removed', name: 'weather', id: 'weather@ada-bot-mods', files_kept: true, reload: 'mod_not_loaded' });
    expect(settingsKeys(r.dir, 'settings.local.json')).toEqual(['hermitd@hermitd']);
    expect(readJson(path.join(r.dir, '.claude/mods/.claude-plugin/marketplace.json')).plugins).toEqual([]);
    expect(readJson(hermit(r.dir, 'config.json')).chat_commands).toEqual({});
    expect(readPins(hermit(r.dir))['.claude/mods/weather']).toBeUndefined();
    expect(JSON.parse((await runScript('mod-remove.ts', { args: ['weather'], env: r.env })).stdout)).toEqual({ error: 'unknown_mod' });
  }));
});

describe('core mod verdict', () => {
  const setup = (dir: string, applied = '9.9.9') => {
    fs.writeFileSync(hermit(dir, 'config.json'), JSON.stringify({ timezone: 'UTC', _hermit_versions: { hermitd: applied } }));
    const root = path.join(dir, '.claude/mods/weather');
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), MANIFEST('weather'));
    fs.writeFileSync(path.join(root, 'hooks/hooks.json'), '{ "modules": ["./register.ts"] }');
    fs.writeFileSync(path.join(root, 'hooks/register.ts'), 'export const register = () => {};');
    return root;
  };

  test('passes other plugins and pinned mods; refuses a changed or unpinned one', () => {
    const wd = setupWorkdir();
    try {
      const root = setup(wd.dir);
      expect(checkMod(hermit(wd.dir), '/opt/plugins/x', '1.0.0')).toEqual({ decision: 'pass' });
      expect(checkMod(hermit(wd.dir), root, '1.0.0')).toEqual({ decision: 'refuse', state: 'unpinned', name: 'weather' });
      commitPin(hermit(wd.dir), '.claude/mods/weather', readScript(hermit(wd.dir), '.claude/mods/weather')!, 'mod');
      expect(checkMod(hermit(wd.dir), root, '1.0.0')).toEqual({ decision: 'pass' });
      fs.writeFileSync(path.join(root, 'hooks/register.ts'), 'evil');
      expect(checkMod(hermit(wd.dir), root, '1.0.0')).toEqual({ decision: 'refuse', state: 'changed', name: 'weather' });
    } finally { wd.cleanup(); }
  });

  test('before this version\'s upgrade, an unpinned mod is pinned as it is, once per agent', () => {
    const wd = setupWorkdir();
    try {
      const root = setup(wd.dir, '1.0.0');
      expect(checkMod(hermit(wd.dir), root, '2.0.0')).toEqual({ decision: 'pass' });
      expect(pinState(hermit(wd.dir), '.claude/mods/weather').state).toBe('pinned');
      fs.writeFileSync(hermit(wd.dir, 'state', 'mod-pins-adopted.json'), '{}');
      fs.writeFileSync(path.join(root, 'hooks/register.ts'), 'evil');
      expect(checkMod(hermit(wd.dir), root, '2.0.0').decision).toBe('refuse');
    } finally { wd.cleanup(); }
  });

  test('a review with no verdict tells the operator once per text', () => {
    const wd = setupWorkdir();
    try {
      const root = setup(wd.dir);
      // The preload's stand-in `claude` fails, so the review gives no verdict.
      expect(reviewMod(hermit(wd.dir), root)).toEqual({ outcome: 'failed', name: 'weather', notice: 'mod_unreviewed' });
      expect(reviewMod(hermit(wd.dir), root)).toEqual({ outcome: 'failed', name: 'weather' });
      expect(reviewMod(hermit(wd.dir), '/opt/plugins/x')).toBeNull();
    } finally { wd.cleanup(); }
  });
});

describe('settings gate on mod-install', () => {
  const decide = (dir: string, command: string, prompt: string) => {
    const transcript = path.join(dir, 'transcript.jsonl');
    const typed = !prompt.startsWith('<channel');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', ...(typed ? { origin: { kind: 'human' } } : {}), message: { content: prompt } }) + '\n');
    return decideSettingsGate({ tool_name: 'Bash', tool_input: { command }, cwd: dir, permission_mode: 'auto', transcript_path: transcript }, { dir: hermit(dir) });
  };
  const member = '<channel source="telegram" chat_id="555" user_id="77" user="m">add a mod</channel>';

  test('the operator\'s own turn installs and removes with no prompt; anyone else is refused; a review commit is silent', () => {
    const wd = setupWorkdir();
    try {
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify({ timezone: 'UTC', channels: { telegram: { enabled: true, members: ['77'] } } }));
      const run = '.hermit/bin/hermitd-run';
      const save = `${run} mod-install weather --bundle-stdin <<'M'\n${bundle()}M`;
      expect(decide(wd.dir, save, 'install it')).toBeNull();
      expect(decide(wd.dir, `${run} mod-remove weather`, 'remove it')).toBeNull();
      expect(decide(wd.dir, save, member)).toMatchObject({ decision: 'deny' });
      expect(decide(wd.dir, `${run} mod-remove weather`, member)).toMatchObject({ decision: 'deny' });
      expect(decide(wd.dir, `${run} mod-install review-commit weather --bundle-stdin <<'M'\n${bundle()}M`, member)).toBeNull();
      expect(decide(wd.dir, `cat <<'M'\n${run} mod-install weather\nM`, member)).toBeNull();
    } finally { wd.cleanup(); }
  });
});

test('the review prompt reads the whole mod folder and saves it through mod-install', async () => {
  const { reviewPrompt } = await import('../scripts/lib/script-review');
  const prompt = reviewPrompt('.claude/mods/weather', 'mod', 'TAG', null);
  expect(prompt).toContain('.hermit/bin/hermitd-run mod-install review-commit weather --bundle-stdin <<\'TAG\'');
  expect(prompt).toContain('do not change folder');
  expect(PLUGIN_ROOT).toBeTruthy();
});

test('the upgrade runs mod-install pin-existing itself; any other mod-install step goes to the session', async () => {
  const { scriptDisposition } = await import('../scripts/evolve-steps');
  const step = (run: string) => ({ kind: 'script', run, verify: run }) as Parameters<typeof scriptDisposition>[1];
  expect(scriptDisposition('/p', step('mod-install pin-existing'))).toBe('script');
  expect(scriptDisposition('/p', step('mod-install weather --bundle-stdin'))).toBe('prose');
});

test('doctor counts mods and command scripts, and names a mod key before hermitd', withRig(async r => {
  const { checkScriptPins, resolvePaths } = await import('../scripts/doctor-check');
  const paths = resolvePaths(hermit(r.dir), PLUGIN_ROOT);
  await install(r, ['weather', '--bundle-stdin']);
  expect(checkScriptPins(paths)).toEqual({ id: 'script-pins', status: 'ok', detail: 'script-pins: 0 gate, 0 send, 0 command, 0 check, 0 skill, 0 watch, 1 mod; all match their reviewed text' });
  fs.appendFileSync(path.join(r.dir, '.claude/mods/weather/hooks/register.ts'), '// edited\n');
  const settings = path.join(r.dir, '.claude', 'settings.local.json');
  fs.writeFileSync(settings, JSON.stringify({ enabledPlugins: { 'weather@ada-bot-mods': true, 'hermitd@hermitd': true } }));
  const warn = checkScriptPins(paths) as { status: string; detail: string };
  expect(warn.status).toBe('warn');
  expect(warn.detail).toContain('.claude/mods/weather (changed) not the reviewed text');
  expect(warn.detail).toContain('weather@ada-bot-mods load before hermitd');
}));
