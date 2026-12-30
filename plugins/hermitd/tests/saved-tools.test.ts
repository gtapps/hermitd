// Tools added with `claude mcp add`, in the backup: a list in Git, whole entries in the private
// copy only, and what stays when they are lost. Every key here is made up.

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { toolId, toolList } from '../scripts/lib/saved-tools';
import { latestSnapshot, snapshotsDir } from '../scripts/lib/snapshot';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-saved-tools-');
afterAll(cleanup);

const gitEnv = { XDG_CONFIG_HOME: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0', GIT_CONFIG_PARAMETERS: '' };
const http = (host: string) => ({ type: 'http', url: `https://${host}/mcp` });

function agent(folder: string | undefined = 'agent') {
  const root = fs.realpathSync(freshDir());
  const configDir = freshDir();
  const hermit = path.join(root, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({ timezone: 'UTC', backup: { enabled: true, folder } }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8', env: { ...process.env, ...gitEnv } });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const a = {
    root, hermit, configDir, git,
    stateFile: path.join(configDir, '.claude.json'),
    /** Claude Code's file as `claude mcp add` leaves it, with things in it that are nobody's business. */
    tools(local: object, user: object = {}, started = '2026-01-01T00:00:00.000Z') {
      fs.writeFileSync(a.stateFile, JSON.stringify({
        firstStartTime: started, oauthAccount: { emailAddress: 'sign-in@example.com' }, mcpServers: user,
        projects: { [root]: { mcpServers: local, history: ['private-line'] }, '/other': { mcpServers: { neighbour: http('neighbour.example') } } },
      }));
    },
    run: (script: string, args: string[], env = {}) => runScript(script, { args, cwd: root, env: { ...gitEnv, CLAUDE_CONFIG_DIR: a.configDir, ...env } }),
    /** One nightly run. The copy it made is dated `daysAgo`. */
    async night(daysAgo = 0) {
      const before = new Set(a.copies());
      const out = await a.run('backup.ts', ['run']);
      const made = a.copies().find(name => !before.has(name))!;
      if (daysAgo) {
        const old = new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace(/[-:]|\.\d+/g, '');
        fs.renameSync(path.join(snapshotsDir(a.configDir, root), made), path.join(snapshotsDir(a.configDir, root), old));
      }
      return out;
    },
    copies: (): string[] => { try { return fs.readdirSync(snapshotsDir(a.configDir, root)).sort(); } catch { return []; } },
    list: () => JSON.parse(fs.readFileSync(path.join(hermit, 'added-tools.json'), 'utf8')),
    saved: () => fs.readdirSync(path.join(latestSnapshot(a.configDir, root)!, '.claude.local/claude-tools')).sort(),
    async lost() {
      const { stdout } = await a.run('doctor-check.ts', [hermit, '--report-only']);
      return { row: JSON.parse(stdout).checks.find((c: any) => c.id === 'lost-tools'), stdout };
    },
  };
  return a;
}

/** A second installation: the same files, and a Claude Code that starts for the first time. */
const NEW_PLACE = '2026-06-01T00:00:00.000Z';

describe('keys', () => {
  // One a screen can recognize, and one that none can.
  test.each(['Zq81madeUPvalue00Zq81madeUP99', 'marmalade'])('are only in the private copy (%s)', async (key) => {
    const a = agent();
    const entries: Record<string, any> = {
      web: { type: 'http', url: `https://${key}:${key}@mcp.example.com:8443/s/${key}/mcp?k=${key}#${key}`, headers: { [key]: `Bearer ${key}` }, oauth: { clientId: key }, [key]: key },
      local: { type: 'stdio', command: `TOKEN=${key} npx`, args: ['-y', key], env: { [key]: key } },
      odd: { type: key, url: `${key} is no address`, headersHelper: `echo ${key}` },
    };
    a.tools(entries, { mine: { type: 'sse', url: `https://user.example/${key}`, headers: { A: key } } });
    const first = await a.night();
    const list = a.list();
    expect(list.servers).toEqual({
      mine: { type: 'sse', scope: 'user', host: 'user.example', left_out: ['path', 'headers'] },
      web: { type: 'http', scope: 'local', host: 'mcp.example.com:8443', left_out: ['login', 'path', 'query', 'fragment', 'headers', 'oauth', 'other'] },
      local: { type: 'stdio', scope: 'local', left_out: ['command', 'args', 'env'] },
      odd: { type: 'other', scope: 'local', left_out: ['address', 'headersHelper'] },
    });
    for (const [name, entry] of Object.entries(entries)) {
      const file = path.join(latestSnapshot(a.configDir, a.root)!, '.claude.local/claude-tools', `${name}.json`);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(entry);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }

    // Lost, so that the doctor and the next copy speak of them too.
    a.tools({}, {}, NEW_PLACE);
    const { row, stdout } = await a.lost();
    expect(row).toMatchObject({ status: 'warn', detail: expect.stringContaining('mine (user.example), web (mcp.example.com:8443), local (local program), odd (other)') });
    const second = await a.night();
    const gate = await a.run('doctor-check.ts', [a.hermit]);
    expect(Bun.spawnSync(['grep', '-rlF', key, a.hermit]).stdout.toString()).toBe('');
    for (const text of [a.git('log', '--all', '-p'), first.stdout, first.stderr, second.stdout, second.stderr, stdout, gate.stdout, gate.stderr]) expect(text).not.toContain(key);
  });

  test('in a name or a host are left out too', () => {
    const file = path.join(freshDir(), '.claude.json');
    const key = 'k9f3a7b2c1d4e5f6a7';
    fs.writeFileSync(file, JSON.stringify({ firstStartTime: 'x', mcpServers: { [key]: http(`${key}.example.com`), 'unnamed-66f78494': http('one.example'), A1bcdefghijklmnopq: http('two.example'), cap: http('AbCdEfGhIjKlMnOpQrStUv.example.com'), uuid: http('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.example.com'), 'eu-1': http('mcp.eu-central-1.example.com') } }));
    const list = toolList(null, '/a', file)!;
    expect(JSON.stringify(list)).not.toContain(key);
    expect(Object.values(list.servers).map(tool => tool.host)).toEqual([undefined, 'one.example', 'two.example', undefined, undefined, 'mcp.eu-central-1.example.com']);
    expect(Object.keys(list.servers)[0]).toMatch(/^unnamed-[0-9a-f]{8}$/);
  });

  test('only server entries this agent uses are copied, in a private folder', async () => {
    const a = agent();
    a.tools({ both: http('local.example') }, { both: http('user.example') });
    await a.night();
    expect(a.saved()).toEqual(['both.json']);
    expect(a.list().servers.both).toMatchObject({ scope: 'local', host: 'local.example' });
    const copy = latestSnapshot(a.configDir, a.root)!;
    expect(fs.statSync(path.join(copy, '.claude.local/claude-tools')).mode & 0o777).toBe(0o700);
    for (const other of ['sign-in@example.com', 'private-line', 'neighbour']) expect(Bun.spawnSync(['grep', '-rlF', other, copy]).stdout.toString()).toBe('');
  });
});

describe('a lost tool', () => {
  test('stays in the newest copy past 7 days, until it is back', async () => {
    const a = agent();
    a.tools({ stock: { type: 'stdio', command: 'npx', env: { K: 'made-up' } }, crm: http('crm.example') });
    await a.night(12);
    a.tools({}, {}, NEW_PLACE);
    for (const day of [10, 8, 1, 0]) await a.night(day);
    expect(a.copies()).toHaveLength(2);
    expect(a.saved()).toEqual(['crm.json', 'stock.json']);
    expect((await a.lost()).row.detail).toContain('2 tool(s)');

    // Back in either scope counts.
    a.tools({}, { stock: { type: 'stdio', command: 'other' } }, NEW_PLACE);
    expect((await a.lost()).row.detail).toContain('1 tool(s)');
    await a.night();
    expect(a.list().servers.stock).toEqual({ type: 'stdio', scope: 'user', left_out: ['command'] });
    expect(fs.readFileSync(path.join(latestSnapshot(a.configDir, a.root)!, '.claude.local/claude-tools/stock.json'), 'utf8')).toContain('other');
  });

  test('is dropped from both once its entry is deleted', async () => {
    const a = agent();
    a.tools({ stock: http('stock.example'), crm: http('crm.example') });
    await a.night();
    a.tools({}, {}, NEW_PLACE);
    await a.night();
    const file = path.join(a.hermit, 'added-tools.json');
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete list.servers.stock;
    fs.writeFileSync(file, JSON.stringify(list));
    await a.night();
    expect(a.saved()).toEqual(['crm.json']);
    expect(Object.keys(a.list().servers)).toEqual(['crm']);
  });

  test.each(['{ "servers": {,} }', '{ "servers": { "crm": null } }'])('is not forgotten when an edit breaks the list (%s)', async (broken) => {
    const a = agent();
    a.tools({ crm: http('crm.example') });
    await a.night();
    a.tools({}, {}, NEW_PLACE);
    const file = path.join(a.hermit, 'added-tools.json');
    fs.writeFileSync(file, broken);
    await a.night();
    expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    expect(a.saved()).toEqual(['crm.json']);
    expect((await a.lost()).row).toMatchObject({ status: 'warn', detail: expect.stringContaining('not valid') });
  });

  test('is not one that was removed on purpose', async () => {
    const a = agent();
    a.tools({ stock: http('stock.example'), crm: http('crm.example') });
    await a.night();
    a.tools({ crm: http('crm.example') });
    expect((await a.lost()).row).toBeUndefined();
    await a.night();
    expect(a.saved()).toEqual(['crm.json']);
    expect(Object.keys(a.list().servers)).toEqual(['crm']);
  });

  test('is one the folder left behind when it moved', () => {
    const file = path.join(freshDir(), '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ firstStartTime: 'x', projects: { '/old': { mcpServers: { crm: http('crm.example') } } } }));
    expect(toolList(toolList(null, '/old', file), '/new', file)!.servers.crm).toMatchObject({ missing: true, host: 'crm.example' });
  });
});

test.each([
  ['absent', null], ['half-written', '{"firstStartTime":"x","mcpSer'], ['not started yet', '{"hasCompletedOnboarding":true}'],
  ['with a broken entry', '{"firstStartTime":"x","mcpServers":{"crm":null}}'], ['with an empty entry', '{"firstStartTime":"x","mcpServers":{"crm":{}}}'], ['with no servers at all', '{"firstStartTime":"x","mcpServers":null}'], ['of another shape', '{"firstStartTime":"x","mcpServers":[]}'], ['with an odd project', '{"firstStartTime":"x","projects":[]}'],
])('a file that is %s empties nothing and loses nothing', async (_, body) => {
  const a = agent();
  a.tools({ crm: http('crm.example') });
  await a.night();
  const { servers } = a.list();
  if (body === null) fs.rmSync(a.stateFile); else fs.writeFileSync(a.stateFile, body);
  await a.night(); await a.night();
  expect(a.list()).toMatchObject({ status: 'skipped', servers });
  expect(a.list().servers.crm.missing).toBeUndefined();
  expect(a.saved()).toEqual(['crm.json']);
  expect((await a.lost()).row).toBeUndefined();
});

test('a folder that is not the agent\'s own gets the private copy only', async () => {
  const a = agent('shared');
  a.tools({ crm: http('crm.example') });
  await a.night();
  fs.writeFileSync(a.stateFile, '{');
  await a.night();
  expect(a.saved()).toEqual(['crm.json']);
  expect(fs.existsSync(path.join(a.hermit, 'added-tools.json'))).toBe(false);
});

test('a copy put back whole, before there is a repository, commits no key and loses no tool', async () => {
  const a = agent();
  a.tools({ stock: { ...http('stock.example'), headers: { A: 'marmalade' } } });
  await a.night(12);
  const copy = latestSnapshot(a.configDir, a.root)!;
  // The first copy already holds the list.
  expect(JSON.parse(fs.readFileSync(path.join(copy, '.hermit/added-tools.json'), 'utf8')).servers.stock.host).toBe('stock.example');
  for (const name of fs.readdirSync(a.root)) fs.rmSync(path.join(a.root, name), { recursive: true });
  for (const name of fs.readdirSync(copy).filter(name => name !== 'claude-memory')) fs.cpSync(path.join(copy, name), path.join(a.root, name), { recursive: true });
  // As on another machine that got the copy: no earlier copies beside it.
  a.configDir = freshDir();
  a.stateFile = path.join(a.configDir, '.claude.json');
  a.tools({}, {}, NEW_PLACE);
  await a.run('backup.ts', ['adopt']);
  await a.night();
  expect(a.git('ls-files')).toContain('.hermit/added-tools.json');
  expect(a.git('log', '--all', '-p')).not.toContain('marmalade');
  expect((await a.lost()).row.detail).toContain('stock (stock.example/mcp)');
  expect(a.saved()).toEqual(['stock.json']);
});

test('the last tool dismissed stays dismissed when the file cannot be read', async () => {
  const a = agent();
  a.tools({ crm: http('crm.example') });
  await a.night();
  a.tools({}, {}, NEW_PLACE);
  await a.night();
  fs.writeFileSync(path.join(a.hermit, 'added-tools.json'), JSON.stringify({ ...a.list(), servers: {} }));
  fs.rmSync(a.stateFile);
  await a.night();
  expect(a.saved()).toEqual([]);
});

describe('names', () => {
  test('in any script are kept, and none leaves the folder', async () => {
    const a = agent();
    const plain = ['estoque-ação', '在庫', 'склад_2', 'मौसम', '__proto__', 'constructor', 'google-analytics-4-server'];
    const odd = ['../../escape', '/abs', '..', '.hidden', 'a/b', 'a\\b', 'line\nbreak', '長'.repeat(90)];
    a.tools(JSON.parse(`{${[...plain, ...odd].map(name => `${JSON.stringify(name)}:{"type":"http","url":"https://x.example/"}`).join(',')}}`));
    await a.night();
    expect(a.saved().filter(name => !name.startsWith('unnamed-'))).toEqual(plain.map(name => `${name}.json`).sort());
    expect(a.saved().filter(name => name.startsWith('unnamed-'))).toHaveLength(odd.length);
    expect(plain.map(toolId)).toEqual(plain);

    // A list someone edited names no file outside either.
    const file = path.join(a.hermit, 'added-tools.json');
    fs.writeFileSync(file, JSON.stringify({ place: 'old', servers: { '../../escape': { type: 'http' }, 在庫: { type: 'http' } } }));
    a.tools({}, {}, NEW_PLACE);
    await a.night();
    expect(a.saved()).toEqual(['在庫.json']);
  });
});

test('Claude Code\'s own file inside the agent\'s folder leaves Git and stays on disk', async () => {
  const a = agent();
  a.configDir = path.join(a.root, '.claude');
  fs.mkdirSync(path.join(a.configDir, 'backups'), { recursive: true });
  a.stateFile = path.join(a.configDir, '.claude.json');
  a.tools({ crm: { ...http('crm.example'), headers: { A: 'marmalade' } } });
  const files = ['.claude/.claude.json', '.claude/backups/.claude.json.backup.1', '.claude/.claude.json.backup', '.claude/.claude.json~', '.claude/.claude.json-old'];
  for (const rel of files.slice(1)) fs.copyFileSync(a.stateFile, path.join(a.root, rel));
  a.git('add', '-f', ...files); a.git('commit', '-q', '-m', 'earlier');
  const earlier = a.git('rev-parse', 'HEAD').trim();
  fs.appendFileSync(a.stateFile, '\n');

  await a.night();
  expect(a.git('ls-files').split('\n').filter(rel => rel.includes('.claude.json'))).toEqual([]);
  expect(a.git('log', '-p', '--diff-filter=AM', `${earlier}..`)).not.toContain('marmalade');
  for (const rel of files) expect(fs.readFileSync(path.join(a.root, rel), 'utf8')).toContain('marmalade');
  const copy = fs.readdirSync(snapshotsDir(a.configDir, a.root)).at(-1)!;
  const saved = fs.readdirSync(path.join(snapshotsDir(a.configDir, a.root), copy), { recursive: true }) as string[];
  expect(saved.filter(rel => rel.includes('.claude.json'))).toEqual([]);
  expect(saved).toContain('.claude.local/claude-tools/crm.json');
});
