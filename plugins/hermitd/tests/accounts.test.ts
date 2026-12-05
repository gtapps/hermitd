import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accountEnv, accountErrors, linkSessions, missingPlugins, onMountedVolume, sessionsLinked, unlinkSessions } from '../scripts/lib/accounts';
import { mutateTask } from '../scripts/lib/tasks';
import { runPinnedScript, SCRIPTS_DIR } from './helpers/run';
import { withDir, writeConfig } from './helpers/workdir';

// A `claude` that reports sign-in from a marker in its config folder, lists
// `<config>/agents.json`, and logs the argv and auth env it was given.
function fixture(root: string, accounts: object = {}) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(root, 'claude.log'))}, JSON.stringify({ args, cwd: process.cwd(), dir, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, key: process.env.ANTHROPIC_API_KEY ?? null }) + '\\n');
if (args[0] === 'auth') { const loggedIn = fs.existsSync(path.join(dir, 'signed-in')); console.log(JSON.stringify(loggedIn ? { loggedIn, authMethod: 'claude.ai', orgName: 'Example Org', subscriptionType: 'team' } : { loggedIn })); process.exit(loggedIn ? 0 : 1); }
else if (args[0] === 'agents') console.log(fs.existsSync(path.join(dir, 'agents.json')) ? fs.readFileSync(path.join(dir, 'agents.json'), 'utf8') : '[]');
`, { mode: 0o755 });
  const agent = path.join(root, 'agent-config');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(work, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(work, 'signed-in'), '');
  writeConfig(root, { accounts });
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}`, CLAUDE_CONFIG_DIR: agent, CLAUDE_CODE_OAUTH_TOKEN: 'agent-token', ANTHROPIC_API_KEY: 'agent-key' };
  const run = async (...args: string[]) => {
    const result = await runPinnedScript('accounts.ts', path.join(root, '.hermit'), [args[0], path.join(root, '.hermit'), ...args.slice(1)], { cwd: root, env });
    return { ...result, json: result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null };
  };
  const log = () => fs.readFileSync(path.join(root, 'claude.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { agent, work, run, log };
}

test('validates account names and entries', () => {
  expect(accountErrors({ work: { config_dir: '/x', label: 'Work' } })).toEqual([]);
  expect(accountErrors({ default: { config_dir: '/x' } })).toEqual(['accounts: invalid name "default"']);
  expect(accountErrors({ 'a.b': { config_dir: '/x' } })).toEqual(['accounts: invalid name "a.b"']);
  expect(accountErrors({ work: { config_dir: 'relative' } })).toEqual(['accounts.work.config_dir: must be an absolute path']);
  expect(accountErrors({ work: '/x' })).toEqual(['accounts.work: must be an object']);
});

test('account env points at the folder and drops credentials that outrank its login', () => {
  const env = accountEnv('/work', { PATH: '/bin', ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_API_KEY: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c', CLAUDE_CONFIG_DIR: '/own' });
  expect(env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/work' });
  expect(accountEnv('/work', { CLAUDE_CODE_USE_BEDROCK: '1' })).toEqual({ CLAUDE_CONFIG_DIR: '/work' });
});

test('links and restores the session registry', withDir(dir => {
  const { agent, work } = fixture(dir);
  fs.writeFileSync(path.join(work, 'sessions', 'old.json'), '{}');
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = agent;
  try {
    expect(linkSessions(work)).toBe('linked');
    expect(sessionsLinked(work)).toBe(true);
    expect(linkSessions(work)).toBe('already_linked');
    expect(fs.existsSync(path.join(work, 'sessions.hermitd-bak', 'old.json'))).toBe(true);
    expect(unlinkSessions(work)).toBe('restored');
    expect(fs.lstatSync(path.join(work, 'sessions')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(work, 'sessions', 'old.json'))).toBe(true);
    expect(unlinkSessions(work)).toBe('not_linked');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }
}));

test('names project plugins the account has not installed', withDir(dir => {
  const { work } = fixture(dir);
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'a@m': true, 'b@m': true, 'c@m': false } }));
  fs.mkdirSync(path.join(work, 'plugins'));
  fs.writeFileSync(path.join(work, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'a@m': [] } }));
  expect(missingPlugins(work, dir)).toEqual(['b@m']);
}));

test('tells a mounted volume from the container layer', withDir(dir => {
  const mountinfo = path.join(dir, 'mountinfo');
  fs.writeFileSync(mountinfo, '1 0 0:1 / / rw - overlay overlay rw\n2 1 0:2 / /home/claude/.claude rw - ext4 /dev/sda rw\n');
  expect(onMountedVolume('/home/claude/.claude/accounts/work', mountinfo, true)).toBe(true);
  expect(onMountedVolume('/home/claude/.work', mountinfo, true)).toBe(false);
  expect(onMountedVolume('/anything', mountinfo, false)).toBeNull();
}));

test('preflight refuses unusable folders and reports the account', withDir(async dir => {
  const { agent, work, run } = fixture(dir, { taken: { config_dir: '/x' } });
  expect((await run('preflight', 'work', path.join(dir, 'missing'))).json).toMatchObject({ status: 'refused', reason: 'missing_folder' });
  expect((await run('preflight', 'work', agent)).json).toMatchObject({ status: 'refused', reason: 'agent_config' });
  expect((await run('preflight', 'default', work)).json).toMatchObject({ status: 'refused', reason: 'reserved_name' });
  expect((await run('preflight', 'taken', work)).json).toMatchObject({ status: 'refused', reason: 'exists' });
  fs.writeFileSync(path.join(work, 'sessions', `${process.pid}.json`), '{}');
  expect((await run('preflight', 'work', work)).json).toMatchObject({ status: 'refused', reason: 'live_sessions' });
  fs.rmSync(path.join(work, 'sessions', `${process.pid}.json`));
  fs.rmSync(path.join(work, 'signed-in'));
  expect((await run('preflight', 'work', work)).json).toMatchObject({ status: 'refused', reason: 'signed_out', then: '/login' });
  fs.writeFileSync(path.join(work, 'signed-in'), '');
  const ok = await run('preflight', 'work', work);
  expect(ok.exitCode).toBe(0);
  expect(ok.json).toMatchObject({ status: 'ok', org: 'Example Org', plan: 'team', warnings: [] });
  expect(sessionsLinked(work)).toBe(false);
}));

test('check links a configured account and run uses its folder without agent credentials', withDir(async dir => {
  const { agent, work, run, log } = fixture(dir);
  writeConfig(dir, { accounts: { work: { config_dir: work } } });
  expect((await run('check', 'other')).json).toMatchObject({ status: 'refused', reason: 'unknown_account', accounts: ['work'] });
  expect((await run('check', 'work')).json).toEqual({ status: 'ok', config_dir: work, sessions: 'linked' });
  expect(fs.realpathSync(path.join(work, 'sessions'))).toBe(fs.realpathSync(path.join(agent, 'sessions')));
  const launched = await run('run', 'work', '--bg', '--name', 'helper', 'do the work');
  expect(launched.exitCode).toBe(0);
  expect(log().at(-1)).toMatchObject({ args: ['--bg', '--name', 'helper', 'do the work'], cwd: dir, dir: work, oauth: null, key: null });
  expect((await run('run', 'gone', 'agents', '--json')).json).toMatchObject({ status: 'refused', reason: 'unknown_account' });
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'launch-')));
  expect((await run('run', 'work', '--cwd', elsewhere, '--bg', 'x')).exitCode).toBe(0);
  expect(log().at(-1)).toMatchObject({ args: ['--bg', 'x'], cwd: elsewhere });
  expect((await run('run', 'work', '--cwd', 'relative', 'agents')).json).toEqual({ error: 'invalid_cwd' });
}));

test('release refuses while a record or helper uses the account, and unlink restores', withDir(async dir => {
  const { work, run } = fixture(dir);
  writeConfig(dir, { accounts: { work: { config_dir: work } } });
  await run('check', 'work');
  const stateDir = path.join(dir, '.hermit');
  const { id } = mutateTask(stateDir, 'open', undefined, { title: 'Example helper work', done: 'Done', requester: 'operator' }, '') as { id: string };
  mutateTask(stateDir, 'note', id, { owner: 'helper:work-helper', account: 'work' }, '');
  expect((await run('release', 'work')).json).toMatchObject({ status: 'refused', reason: 'in_use', records: [id] });
  mutateTask(stateDir, 'cancel', id, { actor: 'operator', 'reason-stdin': true }, 'No longer needed.');
  fs.writeFileSync(path.join(work, 'agents.json'), JSON.stringify([{ id: 'a1b2c3d4', name: 'work-helper' }]));
  expect((await run('release', 'work')).json).toMatchObject({ status: 'refused', reason: 'in_use', helpers: ['work-helper'] });
  fs.rmSync(path.join(work, 'agents.json'));
  expect((await run('release', 'work')).json).toEqual({ status: 'ok', config_dir: work });
  expect((await run('unlink', work)).json).toEqual({ status: 'ok', sessions: 'restored' });
  expect(sessionsLinked(work)).toBe(false);
}));

test('task records carry the helper account, keep it for the same helper, and reset it for a new one', withDir(dir => {
  writeConfig(dir, {});
  const stateDir = path.join(dir, '.hermit');
  const { id } = mutateTask(stateDir, 'open', undefined, { title: 'Example helper work', done: 'Done', requester: 'operator' }, '') as { id: string };
  expect(() => mutateTask(stateDir, 'note', id, { account: 'work' }, '')).toThrow('account_without_owner');
  expect(() => mutateTask(stateDir, 'note', id, { owner: 'helper:h', account: 'default' }, '')).toThrow('invalid_account');
  mutateTask(stateDir, 'note', id, { owner: 'helper:h', account: 'work' }, '');
  expect(fs.readFileSync(path.join(stateDir, 'tasks', `${id}.md`), 'utf8')).toContain('account: work');
  mutateTask(stateDir, 'note', id, { owner: 'helper:h' }, '');
  expect(fs.readFileSync(path.join(stateDir, 'tasks', `${id}.md`), 'utf8')).toContain('account: work');
  mutateTask(stateDir, 'note', id, { owner: 'helper:other' }, '');
  expect(fs.readFileSync(path.join(stateDir, 'tasks', `${id}.md`), 'utf8')).toContain('account: null');
}));

test('no account code reads a credential file', () => {
  for (const file of ['accounts.ts', 'lib/accounts.ts']) {
    expect(fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf8')).not.toMatch(/\.credentials\.json|hermit-setup-token|readTokenValue/);
  }
});
