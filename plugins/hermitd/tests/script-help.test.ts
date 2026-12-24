import { afterAll, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('script-help-');
afterAll(cleanup);

// A hatched-looking folder whose every file is listed, so a help call that writes anything fails.
function project() {
  const root = freshDir();
  const dir = path.join(root, '.hermit');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
  const listing = () => fs.readdirSync(root, { recursive: true }).map(String).sort();
  return { root, dir, config: path.join(dir, 'config.json'), listing };
}

async function help(script: string, args: string[], root: string, dir: string) {
  const result = await runScript(script, { args, cwd: root, env: { AGENT_DIR: dir } });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.startsWith('Usage:')).toBe(true);
  return result.stdout;
}

test('task help is read from the parser tables and writes nothing', async () => {
  const { root, dir, listing } = project();
  const before = listing();
  expect(await help('task.ts', ['--help'], root, dir)).toContain('task decide <state-dir>');
  const open = await help('task.ts', ['open', dir, '--title', 'x', '--help'], root, dir);
  expect(open).toContain("[--title '<title>']");
  expect(open).not.toContain('task note');
  expect(await help('task.ts', ['close', '-h'], root, dir)).toContain('task close <state-dir> <id>');
  // A help token as a flag's value is that value, not a help request.
  const valued = await runScript('task.ts', { args: ['list', dir, '--requester', '-h', '--bogus'], cwd: root, env: { AGENT_DIR: dir } });
  expect(JSON.parse(valued.stdout).error).toStartWith('invalid_flag:--bogus');
  expect(listing()).toEqual(before);
  const refused = await runScript('task.ts', { args: ['bogus', dir], cwd: root, env: { AGENT_DIR: dir } });
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({ error: 'invalid_verb', usage: [expect.stringContaining('|list|'), expect.stringContaining('--help')] });
});

test('routines help exits before any verb module runs', async () => {
  const { root, dir, listing } = project();
  const before = listing();
  expect(await help('routines.ts', ['-h'], root, dir)).toContain('routines finish <routine-id>');
  const due = await help('routines.ts', ['due', dir, '--help'], root, dir);
  expect(due.trim().split('\n')).toEqual(['Usage:', '  routines due <hermit-state-dir>']);
  expect(listing()).toEqual(before);
  const refused = await runScript('routines.ts', { args: ['resume'], cwd: root, env: { AGENT_DIR: dir } });
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toEqual({ error: 'usage', usage: ['routines resume [hermit-dir] <routine-id>'] });
});

test('settings-edit help needs no config file and usage refusals carry the syntax', async () => {
  const { root, dir, config, listing } = project();
  const before = listing();
  expect(await help('settings-edit.ts', ['--help'], root, dir)).toContain('settings-edit <config-file> history');
  const set = await help('settings-edit.ts', [config, 'set', '--help'], root, dir);
  expect(set.trim().split('\n')).toHaveLength(2);
  expect(set).toContain("set <dotted.path> '<value>'");
  expect(listing()).toEqual(before);
  const refused = await runScript('settings-edit.ts', { args: [config, 'set', 'timezone'], cwd: root });
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({ error: 'usage', usage: [expect.stringContaining('settings-edit <config-file> set')] });
  expect(fs.readFileSync(config, 'utf8')).toBe('{}\n');
});

test('channel-send help is never sent as message text', async () => {
  const { root, dir, listing } = project();
  const before = listing();
  expect(await help('channel-send.ts', [dir, '--help'], root, dir)).toContain('--notice');
  expect(await help('channel-send.ts', ['-h'], root, dir)).toContain('--tier client|maintainer');
  expect(listing()).toEqual(before);
  const refused = await runScript('channel-send.ts', { args: [dir], cwd: root, env: { AGENT_DIR: dir } });
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout)).toMatchObject({ error: 'usage', usage: expect.arrayContaining([expect.stringContaining('--notice')]) });
});

test('browser-host help returns before any setup step', async () => {
  const { root, dir, listing } = project();
  const before = listing();
  expect(await help('browser-host.ts', ['--help'], root, dir)).toContain('hermitd run browser-host');
  expect(listing()).toEqual(before);
});

test('terminal scripts answer help and write nothing', async () => {
  const { root, dir, listing } = project();
  const before = listing();
  expect(await help('trust-workspace.ts', ['apply', '--help'], root, dir)).toContain('trust-workspace apply');
  expect(await help('channel-token.ts', ['telegram', root, '-h'], root, dir)).toContain('hermitd run channel-token');
  expect(listing()).toEqual(before);
});

test('hermitd-start help boots nothing', async () => {
  const { root, dir, listing } = project();
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(root, 'called');
  const home = freshDir(); // Bun keeps its cache here
  for (const name of ['tmux', 'claude', 'systemctl', 'crontab']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const before = listing();
  for (const args of [['--help'], ['--resume', '-h'], ['--no-tmux', '--help']]) {
    const result = await runScript('hermitd-start.ts', { args, cwd: root, env: { AGENT_DIR: dir, HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith('Usage:');
  }
  expect(listing()).toEqual(before);
});

test('a help token inside a value or a check command is not a help request', async () => {
  const { root, dir } = project();
  const run = (script: string, args: string[]) => runScript(script, { args, cwd: root, env: { AGENT_DIR: dir } });
  const added = await run('later.ts', ['add', dir, '--claim', '-h', '--due', '2030-01-01T00:00:00Z', '--origin', 'operator']);
  expect(JSON.parse(added.stdout).id).toBeString();
  const trailing = await run('later.ts', ['add', dir, '--due', '2030-01-01T00:00:00Z', '--origin', 'operator', '--claim', '--claim-prefix', '--help']);
  expect(trailing.stdout).toStartWith('Usage:');
  const set = await run('messages.ts', ['set', dir, 'no_such_key', '--help']);
  expect(JSON.parse(set.stdout)).toEqual({ status: 'rejected', reason: 'unknown_key' });
  const asked = await run('messages.ts', ['set', dir, 'watchdog_wedge', 'text', '--help']);
  expect(asked.stdout).toStartWith('Usage:');
  expect(fs.existsSync(path.join(dir, 'state/messages.json'))).toBe(false);
  const watch = await run('watch-poll.ts', ['disk', '--every', '1s', '--', 'df', '-h']);
  expect(watch.stdout).toBe('');
  expect(JSON.parse(watch.stderr)).toEqual({ error: 'invalid_interval' });
});
