// The MCP servers in an agent's own `.mcp.json`: approved at setup and by the upgrade, with nothing started that nobody approved.
// Usage: bun run test hermitd -- project-servers.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { allowProjectServers, labSets, mcpScope, unapprovedServers } from '../scripts/lib/project-servers';
import { scriptDisposition } from '../scripts/evolve-steps';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-project-servers-');
afterAll(cleanup);

const PROJECT = '.claude/settings.json', LOCAL = '.claude/settings.local.json', LAUNCH = '.hermit/claude-settings.json', USER = 'user';
const SECRET = 'fake-key-4711';

function folder(settings: Record<string, object | string> = {}, names = ['crm', 'mail'], config: object = { backup: { folder: 'agent' } }) {
  const project = fs.realpathSync(freshDir()), root = path.join(project, 'agent'), configDir = freshDir();
  const at = (rel: string) => rel === USER ? path.join(configDir, 'settings.json') : path.join(root, rel);
  const write = (rel: string, body: object | string) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), typeof body === 'string' ? body : JSON.stringify(body));
  };
  write('.hermit/config.json', { agent_name: 'Ana', timezone: 'UTC', ...config });
  write('.mcp.json', { mcpServers: Object.fromEntries(names.map(name => [name, { command: 'run', env: { KEY: SECRET } }])) });
  for (const [rel, body] of Object.entries(settings)) write(rel, body);
  const read = (rel: string) => { try { return JSON.parse(fs.readFileSync(at(rel), 'utf8')); } catch { return undefined; } };
  const run = async (...args: string[]) => {
    const res = await runScript('backup.ts', { args, cwd: root, env: { CLAUDE_CONFIG_DIR: configDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', HERMIT_BACKUP_TOKEN: '' } });
    expect(res.exitCode).toBe(0);
    expect(res.stdout + res.stderr).not.toContain(SECRET);
    return JSON.parse(res.stdout);
  };
  return { project, root, configDir, at, write, read, run, allow: () => allowProjectServers(root, configDir) };
}

describe('approving the servers of an agent\'s own folder', () => {
  test('with no servers yet, only the setting is added and the rest of the file stays', () => {
    const f = folder({ [PROJECT]: { model: 'opus' } }, []);
    expect(f.allow()).toEqual({ status: 'allowed' });
    expect(f.read(PROJECT)).toEqual({ model: 'opus', enableAllProjectMcpServers: true });
    expect(f.allow()).toEqual({ status: 'unchanged' });
  });

  test.each([PROJECT, LOCAL, LAUNCH, USER])('a server approved in %s goes on, the other stays off', (scope) => {
    const f = folder({ [scope]: { enabledMcpjsonServers: ['crm'] } });
    expect(f.allow()).toEqual({ status: 'allowed', servers_kept_off: ['mail'] });
    expect(f.read(PROJECT)).toMatchObject({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ['mail'] });
    // The report is the same when the first run stopped before it was written.
    expect(f.allow()).toEqual({ status: 'unchanged', servers_kept_off: ['mail'] });
  });

  test.each([LOCAL, LAUNCH, USER])('a refusal in %s also holds after a move, whatever approves the server', (scope) => {
    for (const approved of [{ enabledMcpjsonServers: ['crm', 'mail'] }, { enableAllProjectMcpServers: true }]) {
      const other = scope === USER ? LOCAL : USER;
      const f = folder({ [other]: approved, [scope]: { disabledMcpjsonServers: ['mail'] } });
      expect(f.allow().servers_kept_off).toEqual(['mail']);
      expect(f.read(PROJECT)).toEqual({ disabledMcpjsonServers: ['mail'], enableAllProjectMcpServers: true });
    }
  });

  test('a setting that is true already stays, and takes over a refusal of this machine', () => {
    const f = folder({ [PROJECT]: { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['gone'] }, [USER]: { disabledMcpjsonServers: ['crm'] } });
    expect(f.allow()).toEqual({ status: 'allowed', servers_kept_off: ['crm'] });
    expect(f.read(PROJECT)).toEqual({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ['gone', 'crm'] });
    expect(f.allow().status).toBe('unchanged');
  });

  test('a false that another file overrides is not reported', () => {
    const f = folder({ [PROJECT]: { enableAllProjectMcpServers: true }, [USER]: { enableAllProjectMcpServers: false } });
    expect(f.allow()).toEqual({ status: 'unchanged' });
    expect(mcpScope(f.root, f.configDir, true)).toBe('project');
  });

  test('servers that all run already keep running', () => {
    const f = folder({ [LOCAL]: { enableAllProjectMcpServers: true } });
    expect(f.allow()).toEqual({ status: 'allowed' });
    expect(f.read(PROJECT)).toEqual({ enableAllProjectMcpServers: true });
  });

  test.each([PROJECT, LOCAL, LAUNCH, USER])('false in %s is left alone', (scope) => {
    const f = folder({ [scope]: { enableAllProjectMcpServers: false } });
    expect(f.allow()).toEqual({ status: 'unchanged', kept_false: true });
    expect(f.read(PROJECT)).toEqual(scope === PROJECT ? { enableAllProjectMcpServers: false } : undefined);
    expect(mcpScope(f.root, f.configDir, true)).toBe('local');
  });

  test.each([PROJECT, LOCAL, '.mcp.json'])('with an unreadable %s nothing is written', (file) => {
    const f = folder({ [file]: '{ broken' });
    expect(f.allow()).toEqual({ status: 'waiting', reason: 'settings_unreadable' });
    expect(fs.existsSync(f.at(PROJECT))).toBe(file === PROJECT);
  });

  test('writes through a linked settings file', () => {
    const f = folder({ 'shared.json': {}, [LOCAL]: {} }, []);
    fs.symlinkSync(f.at('shared.json'), f.at(PROJECT));
    f.allow();
    expect(f.read('shared.json')).toEqual({ enableAllProjectMcpServers: true });
    expect(fs.lstatSync(f.at(PROJECT)).isSymbolicLink()).toBe(true);
  });
});

describe('the backup commands', () => {
  test('setup approves and commits, then a server goes to .mcp.json and is saved alone', async () => {
    const f = folder({}, ['old']);
    expect((await f.run('status')).mcp_scope).toBe('local');
    expect(await f.run('adopt')).toMatchObject({ status: 'adopted', servers_kept_off: ['old'] });
    expect(execFileSync('git', ['show', 'HEAD:.claude/settings.json'], { cwd: f.root, encoding: 'utf8' })).toContain('enableAllProjectMcpServers');
    expect((await f.run('status')).mcp_scope).toBe('project');
    f.write('.mcp.json', { mcpServers: { crm: { type: 'http', url: 'https://x.test', headers: { Authorization: 'Bearer ${CRM_KEY}' } } } });
    f.write('other.md', 'mine');
    expect((await f.run('run', '--message', 'Add the CRM', '.mcp.json')).result).toBe('committed');
    expect(execFileSync('git', ['show', '--format=%s', '--name-only'], { cwd: f.root, encoding: 'utf8' }).trim().split(/\n+/)).toEqual(['Add the CRM', '.mcp.json']);
  });

  test('the upgrade runs it with nobody asked, and its note names what stays off', async () => {
    const f = folder({ [PROJECT]: { enabledMcpjsonServers: ['crm'] } }, ['crm', 'mail'], { backup: { folder: 'agent', enabled: false } });
    const text = 'backup project-servers';
    expect(scriptDisposition(f.root, { kind: 'script', run: text, verify: text } as any)).toBe('script');
    const first = await f.run('project-servers');
    expect(first).toMatchObject({ status: 'allowed', servers_kept_off: ['mail'] });
    expect(first.note).toContain('`mail`');
    expect(first.note).not.toContain('`crm`');
    expect((await f.run('project-servers')).note).toBe(first.note);
  });

  test('the note says that a false was kept', async () => {
    const f = folder({ [LOCAL]: { enableAllProjectMcpServers: false, disabledMcpjsonServers: ['crm'] } });
    const { note } = await f.run('project-servers');
    expect(note).toStartWith('`enableAllProjectMcpServers` is set to false');
    // Without that, a server taken off the list would stop the next start.
    expect(note).toContain('Then add it to `enabledMcpjsonServers`');
  });

  test('a folder that is not the agent\'s own is left alone', async () => {
    const shared = folder({}, ['crm'], { backup: { folder: 'shared' } });
    const undecided = folder({}, ['crm'], {});
    const inside = folder();
    execFileSync('git', ['init', '-q', inside.project]);
    for (const f of [shared, undecided, inside]) {
      expect(await f.run('project-servers')).toEqual({ status: 'skipped', reason: 'not_own_folder' });
      expect(f.read(PROJECT)).toBeUndefined();
      f.write(PROJECT, { enableAllProjectMcpServers: true });
      expect((await f.run('status')).mcp_scope).toBe('local');
    }
  });
});

// Claude Code's own answer, with the arguments it was asked with. `approved` stands for a source no file here shows.
function withClaude<T>(approved: string[], run: () => T): { result: T; asked: string[] } {
  const bin = freshDir(), log = path.join(bin, 'log'), before = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash
echo "$*" >> '${log}'
case " ${approved.join(' ')} " in *" \${@: -1} "*) echo '  Status: Connected';; *) echo '  Status: ⏸ Pending approval (run claude here)';; esac
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${before}`;
  try {
    const result = run();
    return { result, asked: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  } finally { process.env.PATH = before; }
}

describe('the servers an unattended start turns off', () => {
  test('only those nobody approved, from the folders above too', () => {
    const f = folder({ [LOCAL]: { enabledMcpjsonServers: ['crm'] } });
    fs.writeFileSync(path.join(f.project, '.mcp.json'), JSON.stringify({ mcpServers: { above: { command: 'run' } } }));
    const { result, asked } = withClaude([], () => unapprovedServers(f.root, f.configDir));
    expect(result).toEqual({ off: ['mail', 'above'], unchecked: [] });
    expect(asked).toEqual(['mcp get -- mail', 'mcp get -- above']);
  });

  test.each([PROJECT, LOCAL, LAUNCH, USER])('none that %s approves or already refuses, and Claude Code is not asked', (scope) => {
    for (const settings of [{ enableAllProjectMcpServers: true }, { enabledMcpjsonServers: ['crm'], disabledMcpjsonServers: ['mail'] }]) {
      const f = folder({ [scope]: settings });
      expect(withClaude([], () => unapprovedServers(f.root, f.configDir))).toEqual({ result: { off: [], unchecked: [] }, asked: [] });
    }
  });

  test('none that Claude Code knows an approval for, asked with the launch settings', () => {
    const f = folder({ [LAUNCH]: { model: 'opus' } });
    const { result, asked } = withClaude(['crm'], () => unapprovedServers(f.root, f.configDir));
    expect(result.off).toEqual(['mail']);
    expect(asked[0]).toBe(`--settings ${f.at(LAUNCH)} mcp get -- crm`);
  });

  test('none when a settings file is broken or Claude Code gives no answer', () => {
    const broken = folder({ [LOCAL]: '{broken' });
    expect(withClaude([], () => unapprovedServers(broken.root, broken.configDir)).result.off).toEqual([]);
    const f = folder(), before = process.env.PATH;
    process.env.PATH = freshDir();
    try { expect(unapprovedServers(f.root, f.configDir)).toEqual({ off: [], unchecked: ['crm', 'mail'] }); } finally { process.env.PATH = before; }
  });
});

test('slow checks share one time limit, and what they did not settle is reported', () => {
  const f = folder(), bin = freshDir(), before = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/bash\nexec sleep 20\n', { mode: 0o755 });
  process.env.PATH = `${bin}:${before}`;
  try { expect(unapprovedServers(f.root, f.configDir, process.env, 200)).toEqual({ off: [], unchecked: ['crm', 'mail'] }); } finally { process.env.PATH = before; }
}, 10_000);

test.each([PROJECT, LOCAL, LAUNCH, USER])('a key the lab set in %s is seen, whatever its value', (scope) => {
  const f = folder({ [scope]: { switchModelsOnFlag: false } });
  expect(labSets(f.root, f.configDir, 'switchModelsOnFlag')).toBe(true);
  expect(labSets(f.root, f.configDir, 'model')).toBe(false);
  f.write(scope, '{broken');
  expect(labSets(f.root, f.configDir, 'model')).toBe(true);
});
