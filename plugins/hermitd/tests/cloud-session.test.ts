import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { start } from '../scripts/cloud-session';
import { readCloudBindings } from '../scripts/lib/cloud-bindings';
import { isContainer } from '../scripts/lib/container';
import { mutateTask, readTasks, encodeTask } from '../scripts/lib/tasks';
import { PLUGIN_ROOT, runPinnedScript } from './helpers/run';
import { writeRegistryEntry } from './helpers/registry-fixture';
import { withDir, writeConfig } from './helpers/workdir';

const helper = 'LaptopHelper';
const environment = 'laptop';

function fixture(root: string, remote = true) {
  const dir = path.join(root, '.hermit');
  const promptFile = path.join(root, 'prompt.txt');
  fs.writeFileSync(promptFile, 'Work on this task.');
  writeConfig(root, { remote, remote_environments: { laptop: 'env_Test1' } });
  const task = (mutateTask(dir, 'open', undefined, {
    title: 'Example task title', done: 'Done', requester: 'operator', owner: 'helper:' + helper, 'note-stdin': true,
  }, 'Task record details.') as { id: string }).id;
  fs.writeFileSync(path.join(dir, 'state', 'runtime.json'), JSON.stringify({ peer_name: 'resident-at-home' }));
  const bin = path.join(root, 'fakebin');
  fs.mkdirSync(bin);
  const log = path.join(root, 'launch-argv');
  const killed = path.join(root, 'killed');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
case "$1" in
  new-session)
    printf '%s\\n' "$@" > "$FAKE_LOG"
    cat "\${12}" > "$FAKE_LOG.prompt"
    cat "\${14}" > "$FAKE_LOG.settings"
    ;;
  has-session) exit 0 ;;
  capture-pane) printf '%s\\n' "$FAKE_PANE" ;;
  kill-session) printf '%s\\n' "$@" > "$FAKE_KILLED" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = {
    PATH: bin + path.delimiter + process.env.PATH,
    FAKE_LOG: log, FAKE_KILLED: killed,
    FAKE_PANE: `Created cloud session: ${helper}\nView: https://claude.ai/code/session_Test123`,
  };
  const run = (verb: string, args: string[], overrides: Record<string, string> = {}, stdin?: string) =>
    runPinnedScript('cloud-session.ts', dir, [verb, dir, ...args], { env: { ...env, ...overrides }, cwd: root, stdin });
  const startArgs = ['--environment', environment, '--task', task, '--helper', helper, '--prompt-file', promptFile];
  return { root, dir, task, promptFile, log, killed, env, startArgs, run };
}

test('start refuses disabled remote control and unknown environments before tmux', withDir(async root => {
  const f = fixture(root, false);
  expect(JSON.parse((await f.run('start', f.startArgs)).stdout)).toEqual({ status: 'refused', reason: 'remote_off' });
  writeConfig(root, { remote: true });
  expect(JSON.parse((await f.run('start', f.startArgs)).stdout)).toEqual({ status: 'refused', reason: 'unknown_environment' });
  expect(fs.existsSync(f.log)).toBe(false);
}));

test.skipIf(isContainer())("the cloud pane sources the project's .env values from a private file, and the tmux client does not carry them", withDir(async root => {
  const f = fixture(root);
  fs.writeFileSync(path.join(root, '.env'), 'KEY_1803=made-up\n');
  fs.writeFileSync(path.join(root, 'fakebin/tmux'), `#!/bin/sh
case "$1" in
  new-session) printf '%s\\n' "$@" > "$FAKE_LOG"; printf %s "\${KEY_1803-absent}" > "$FAKE_LOG.client"
    sh -c "\${10%%prompt=*} printf %s \\"\\$KEY_1803\\"" > "$FAKE_LOG.pane" ;;
  capture-pane) printf '%s\\n' "$FAKE_PANE" ;;
esac
`, { mode: 0o755 });
  expect(JSON.parse((await f.run('start', f.startArgs, { KEY_1803: 'made-up' })).stdout).status).toBe('started');
  expect(fs.readFileSync(f.log, 'utf8')).not.toContain('made-up');
  expect(fs.readFileSync(f.log + '.client', 'utf8')).toBe('absent');
  expect(fs.readFileSync(f.log + '.pane', 'utf8')).toBe('made-up');
}));

test('start uses argv settings and registers the helper; lookup skips a closed task but keeps its binding', withDir(async root => {
  const f = fixture(root);
  const launched = await f.run('start', [...f.startArgs, '--model', 'opus', '--effort', 'high']);
  expect(launched.stdout).not.toContain('https://');
  expect(JSON.parse(launched.stdout)).toEqual({ status: 'started', session_id: 'session_Test123' });
  const argv = fs.readFileSync(f.log, 'utf8').trimEnd().split('\n');
  const settings = argv[argv.indexOf('--settings') + 1];
  expect(settings).toStartWith(path.join(f.dir, 'state') + path.sep);
  expect(fs.existsSync(settings)).toBe(false);
  expect(fs.existsSync(f.killed)).toBe(true);
  expect(JSON.parse(fs.readFileSync(f.log + '.settings', 'utf8'))).toEqual({ remote: { defaultEnvironmentId: 'env_Test1' } });
  const promptPath = argv[11];
  expect(promptPath).toBe(settings.replace(/\.json$/, '.prompt'));
  expect(fs.existsSync(promptPath)).toBe(false);
  expect(argv.slice(4, 8)).toEqual(['-c', root, '--', 'sh']);
  expect(argv.slice(12)).toEqual(['--settings', settings, '-n', helper, '--model', 'opus', '--effort', 'high', '--cloud']);
  const prompt = fs.readFileSync(f.log + '.prompt', 'utf8');
  expect(prompt).toStartWith('# Helper session\n');
  expect(prompt).toContain('TASK_REPORT <task-id> <result|needs-input|note>');
  expect(prompt).toContain('SendMessage to resident-at-home');
  expect(prompt).toContain(fs.readFileSync(path.join(PLUGIN_ROOT, 'prompts/rules.md'), 'utf8'));
  expect(prompt).toContain('Example task title');
  expect(prompt).toContain('Task record details.');
  expect(prompt).toEndWith('Work on this task.');
  expect(prompt).not.toContain('task report');
  expect(prompt).not.toContain('{{PROJECT_ROOT}}');
  expect(prompt).not.toContain(root);
  expect(argv).not.toContain('--permission-mode');
  const expected = { task: f.task, helper, environment, session_id: 'session_Test123' };
  expect(readCloudBindings(f.dir)).toEqual([{ ...expected, started_at: expect.any(String), ingested: [] }]);
  for (const args of [['--task', f.task], ['--from', 'bridge:session_Test123']]) {
    expect(JSON.parse((await f.run('lookup', args)).stdout)).toEqual(expected);
  }
  expect(JSON.parse((await f.run('lookup', ['--from', 'uds:session_Test123'])).stdout)).toEqual({ status: 'no_match' });
  const task = readTasks(f.dir)[0];
  fs.writeFileSync(path.join(f.dir, 'tasks', f.task + '.md'), encodeTask({
    ...task, status: 'closed', closed_by: 'cancelled', closed_at: new Date().toISOString(),
  }));
  expect(JSON.parse((await f.run('lookup', ['--task', f.task])).stdout)).toEqual({ status: 'no_match' });
  expect(readCloudBindings(f.dir)).toHaveLength(1);
}));

test('start caps bindings by evicting closed tasks and keeps an open task binding', withDir(async root => {
  const f = fixture(root);
  const row = (session_id: string, task: string) =>
    ({ session_id, task, helper, environment, started_at: new Date().toISOString(), ingested: [] });
  const closed = Array.from({ length: 200 }, (_, i) => row('session_Closed' + i, 'T-20000101-000000'));
  fs.writeFileSync(path.join(f.dir, 'state', 'cloud-sessions.json'), JSON.stringify([row('session_Old', f.task), ...closed]));
  expect(JSON.parse((await f.run('start', f.startArgs)).stdout).status).toBe('started');
  const ids = readCloudBindings(f.dir).map(entry => entry.session_id);
  expect(ids).toHaveLength(200);
  expect(ids[0]).toBe('session_Old');
  expect(ids).not.toContain('session_Closed0');
  expect(ids).not.toContain('session_Closed1');
  expect(ids.at(-1)).toBe('session_Test123');
}));

test('start cleans up after a login refusal', withDir(async root => {
  const f = fixture(root);
  expect(JSON.parse((await f.run('start', f.startArgs, { FAKE_PANE: 'please run /login' })).stdout))
    .toEqual({ error: 'not_logged_in' });
  expect(fs.existsSync(f.killed)).toBe(true);
  expect(fs.readdirSync(path.join(f.dir, 'state')).some(name => name.startsWith('hermit-cloud-'))).toBe(false);
}));

test('start times out and cleans up when the pane never reports a session', withDir(async root => {
  const f = fixture(root);
  const saved = { ...process.env };
  Object.assign(process.env, { ...f.env, FAKE_PANE: 'Waiting' });
  try {
    const result = await start(f.dir, { task: f.task, helper, environment, promptFile: f.promptFile }, 100);
    expect(result).toEqual({ error: 'launch_timeout' });
    expect(fs.existsSync(f.killed)).toBe(true);
    expect(readCloudBindings(f.dir)).toEqual([]);
  } finally {
    for (const key of Object.keys(f.env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}));

test('ingest binds the sender and task, posts only a receipt, and ignores the same prompt twice', withDir(async root => {
  const f = fixture(root);
  expect(JSON.parse((await f.run('start', f.startArgs)).stdout).status).toBe('started');
  const socket = path.join(root, 'in');
  const messages: string[] = [];
  const server = net.createServer(connection => {
    let frame = '';
    connection.setEncoding('utf8');
    connection.on('data', chunk => { frame += chunk; });
    connection.on('end', () => { messages.push(JSON.parse(frame).message.content); });
  });
  await once(server.listen(socket), 'listening');
  fs.writeFileSync(path.join(f.dir, 'state', 'runtime.json'), JSON.stringify({ inbox_socket: socket }));

  const body = 'Private report text.';
  const ingest = async (task: string, text = body) => {
    const result = await f.run('ingest', ['--from', 'bridge:session_Test123'], {},
      `TASK_REPORT ${task} result\n${text}`);
    expect(result.stdout).not.toContain(text);
    return JSON.parse(result.stdout);
  };
  try {
    expect(await ingest('T-20000101-000000')).toEqual({ status: 'failed', reason: 'wrong_task' });
    mutateTask(f.dir, 'note', f.task, { owner: 'resident' }, '');
    expect(await ingest(f.task)).toEqual({ status: 'failed', reason: 'not_owner' });
    mutateTask(f.dir, 'note', f.task, { owner: 'helper:' + helper }, '');
    const before = readTasks(f.dir)[0].result_rev;
    // The refused text above is not remembered, so the same report resent after the fix is stored.
    expect(await ingest(f.task)).toEqual({ status: 'stored' });
    expect(await ingest(f.task)).toEqual({ status: 'duplicate' });
    const record = readTasks(f.dir)[0];
    expect(record.result_rev).toBe(before + 1);
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports', record.report_id + '.md'), 'utf8')).toBe(body);
    // A second, different report is stored even when the hook saw both under one prompt id.
    expect(await ingest(f.task, 'Second report text.')).toEqual({ status: 'stored' });
    // A report after the task closed still matches its binding and is refused, never passed through.
    fs.writeFileSync(path.join(f.dir, 'tasks', f.task + '.md'), encodeTask({
      ...readTasks(f.dir)[0], status: 'closed', closed_by: 'cancelled', closed_at: new Date().toISOString(),
    }));
    expect(await ingest(f.task, 'Late report text.')).toEqual({ status: 'failed', reason: 'closed' });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  expect(messages).toEqual([
    `CLOUD_REPORT_FAILED ${f.task} wrong_task`,
    `CLOUD_REPORT_FAILED ${f.task} not_owner`,
    `CLOUD_REPORT_STORED ${f.task}`,
    `CLOUD_REPORT_STORED ${f.task}`,
    `CLOUD_REPORT_FAILED ${f.task} closed`,
  ]);
}));

async function inbox(socket: string) {
  const messages: string[] = [];
  const server = net.createServer(connection => {
    let frame = '';
    connection.setEncoding('utf8');
    connection.on('data', chunk => { frame += chunk; });
    connection.on('end', () => { messages.push(JSON.parse(frame).message.content); });
  });
  await once(server.listen(socket), 'listening');
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return { messages, close };
}

test('ingest from a local helper checks the registered sender, copies regular files from any folder and answers refusals', withDir(async root => {
  const f = fixture(root);
  const config = path.join(root, 'cfg');
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'shot.png'), 'png');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'secret');
  const helperSocket = path.join(root, 'h.sock');
  writeRegistryEntry(config, process.pid, { sessionId: 'sess-local', name: helper, cwd: work, messagingSocketPath: helperSocket });
  const resident = await inbox(path.join(root, 'r.sock'));
  const sender = await inbox(helperSocket);
  fs.writeFileSync(path.join(f.dir, 'state', 'runtime.json'), JSON.stringify({ inbox_socket: path.join(root, 'r.sock') }));
  const ingest = async (text: string, from = 'uds:' + helperSocket) =>
    JSON.parse((await f.run('ingest', ['--from', from], { CLAUDE_CONFIG_DIR: config }, `TASK_REPORT ${f.task} result\n${text}`)).stdout);
  try {
    // A socket no live session registered is not the task's helper.
    expect(await ingest('Report.', 'uds:' + path.join(root, 'other.sock'))).toEqual({ status: 'failed', reason: 'not_bound' });
    // A folder is not a file to attach.
    expect(await ingest(`FILE ${work}\nSee work.`)).toEqual({ status: 'failed', reason: 'invalid_file' });
    expect(await ingest(`FILE ${path.join(root, 'outside.txt')}\nFILE ${path.join(work, 'shot.png')}\nSee ${path.join(work, 'shot.png')}.`)).toEqual({ status: 'stored' });
    expect(await ingest(`FILE ${path.join(root, 'outside.txt')}\nFILE ${path.join(work, 'shot.png')}\nSee ${path.join(work, 'shot.png')}.`)).toEqual({ status: 'duplicate' });
    const record = readTasks(f.dir)[0];
    const reports = path.join(f.dir, 'helper-reports');
    expect(fs.readFileSync(path.join(reports, record.report_id + '.md'), 'utf8')).toBe('See shot.png.');
    expect(fs.readFileSync(path.join(reports, record.report_id + '.files', 'shot.png'), 'utf8')).toBe('png');
    expect(fs.readFileSync(path.join(reports, record.report_id + '.files', 'outside.txt'), 'utf8')).toBe('secret');
    expect(JSON.parse(fs.readFileSync(path.join(reports, record.report_id + '.json'), 'utf8')).author).toBe('helper:' + helper);
    // The binding is the task owner: a helper registered under another name is refused.
    mutateTask(f.dir, 'note', f.task, { owner: 'helper:someone-else' }, '');
    expect(await ingest('Another report.')).toEqual({ status: 'failed', reason: 'not_owner' });
    // Dedupe rows never surface as cloud bindings.
    expect(JSON.parse((await f.run('lookup', ['--task', f.task])).stdout)).toEqual({ status: 'no_match' });
  } finally {
    await resident.close();
    await sender.close();
  }
  expect(resident.messages).toEqual([`REPORT_STORED ${f.task}`]);
  expect(sender.messages).toEqual([`REPORT_REFUSED ${f.task} invalid_file`, `REPORT_REFUSED ${f.task} not_owner`]);
}));
