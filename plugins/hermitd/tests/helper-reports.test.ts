import { updateTaskFixture } from './helpers/plugin-update';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { storeHelperReport, submitHelperReport } from '../scripts/lib/helper-reports';
import { decodeTask, encodeTask, mutateTask, settleReportDelivery } from '../scripts/lib/tasks';
import { taskFixture } from './helpers/tasks';
import { postToSession } from '../scripts/lib/peer-post';
import { PLUGIN_ROOT, runScript } from './helpers/run';
import { parseTaskFlags } from '../scripts/task';
import { upgraded } from './helpers/access';

const author = 'helper:review';
const args = (id: string, kind = 'result') => [id, '--as', author, '--kind', kind];
const files = (dir: string) => fs.existsSync(path.join(dir, 'helper-reports')) ? fs.readdirSync(path.join(dir, 'helper-reports')) : [];

test('report passes repeatable file flags as an array in argv order', () => {
  for (const declared of [['/a'], ['/b', '/a']]) {
    expect(parseTaskFlags('report', [...args('T-1').slice(1), ...declared.flatMap(file => ['--file', file])]).file).toEqual(declared);
  }
});

test('attachment refusals leave the task and report store untouched', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const before = f.text(id);
    const projectState = path.join(f.dir, '../.claude.local/channels/custom');
    const userState = path.join(f.dir, '../home/.claude/channels/custom');
    const fifo = path.join(f.dir, 'fifo');
    expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
    f.put('config.json', upgraded({ channels: { custom: {} } }));
    for (const state of [projectState, userState]) {
      fs.mkdirSync(path.join(state, 'inbox'), { recursive: true });
      fs.writeFileSync(path.join(state, 'private'), 'private');
      fs.writeFileSync(path.join(state, 'inbox', 'photo.png'), 'photo');
    }
    const report = async (kind: string, file: string) => {
      const result = await runScript('task.ts', {
        cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, HOME: path.join(f.dir, '../home') },
        args: ['report', f.dir, ...args(id, kind), '--file', file], stdin: `Photo: ${file}`,
      });
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout);
    };
    for (const file of ['relative', path.join(f.dir, 'missing'), f.dir, fifo,
      path.join(projectState, 'private'), path.join(userState, 'private')]) {
      expect(await report('result', file)).toEqual({ status: 'refused', reason: 'invalid_file' });
      expect(f.text(id)).toBe(before);
      expect(files(f.dir)).toEqual([]);
    }
    expect(await report('note', path.join(projectState, 'inbox/photo.png'))).toEqual({ status: 'refused', reason: 'invalid_file' });
    expect(f.text(id)).toBe(before);
    expect(files(f.dir)).toEqual([]);
    for (const state of [projectState, userState]) {
      expect(await report('needs-input', path.join(state, 'inbox/photo.png'))).toMatchObject({ recorded: true });
      expect(decodeTask(f.text(id)).stall_status).toBe('Photo: photo.png');
    }
  } finally { f.cleanup(); }
});

test('reports use declared basenames, suffix collisions and replace the longest path first', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const first = path.join(f.dir, 'photo.png');
    const longer = first + '.preview';
    const second = path.join(f.dir, 'other/photo.png');
    const symlink = path.join(f.dir, 'alias.png');
    fs.mkdirSync(path.dirname(second));
    for (const file of [first, longer, second]) fs.writeFileSync(file, file);
    fs.symlinkSync(first, symlink);
    f.put('config.json', upgraded({ channels: { custom: {} } }));
    const result = await runScript('task.ts', {
      cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, HOME: path.join(f.dir, '../missing-home') },
      args: ['report', f.dir, ...args(id), ...[first, longer, second, first, symlink].flatMap(file => ['--file', file])],
      stdin: `Files: ${first}, ${longer}, ${second}, ${symlink}\n--- procedure ---\n${first}`,
    });
    expect(result.exitCode).toBe(0);
    const { report } = JSON.parse(result.stdout);
    const expected = 'Files: photo.png, photo.png.preview, photo-2.png, alias.png\n';
    expect(decodeTask(f.text(id)).result).toBe(expected);
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports', report + '.md'), 'utf8')).toBe(expected);
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports', report + '.procedure.md'), 'utf8')).toBe(first);
    const copies = path.join(f.dir, 'helper-reports', report + '.files');
    expect(fs.readdirSync(copies).sort()).toEqual(['alias.png', 'photo-2.png', 'photo.png', 'photo.png.preview']);
    fs.unlinkSync(first);
    expect(fs.readFileSync(path.join(copies, 'photo.png'), 'utf8')).toBe(first);
    expect(fs.readFileSync(path.join(copies, 'alias.png'), 'utf8')).toBe(first);
    expect(fs.statSync(path.join(copies, 'photo.png')).mode & 0o777).toBe(0o444);
    expect(files(f.dir).some(name => name.startsWith('.staging-'))).toBe(false);
  } finally { f.cleanup(); }
});

test('report names differ beyond case and only whole declared paths are replaced', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const upper = path.join(f.dir, 'Photo.png');
    const lower = path.join(f.dir, 'sub/photo.png');
    fs.mkdirSync(path.dirname(lower));
    for (const file of [upper, lower]) fs.writeFileSync(file, file);
    const { report } = await f.ok('report', [...args(id), '--file', upper, '--file', lower],
      `See ${upper}. Kept: ${upper}.bak and /x${lower} and ${lower}/extra`);
    expect(decodeTask(f.text(id)).result).toBe(`See Photo.png. Kept: ${upper}.bak and /x${lower} and ${lower}/extra`);
    expect(fs.readdirSync(path.join(f.dir, 'helper-reports', report + '.files')).sort()).toEqual(['Photo.png', 'photo-2.png']);
  } finally { f.cleanup(); }
});

test('attachment storage refuses a symlink at the report files directory', () => {
  const f = taskFixture(); try {
    const reports = path.join(f.dir, 'helper-reports');
    const staging = path.join(reports, '.staging-test');
    const target = path.join(f.dir, 'elsewhere');
    fs.mkdirSync(staging, { recursive: true });
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(reports, 'aaaaaaaaaa.files'));
    fs.writeFileSync(path.join(staging, 'photo.png'), 'photo');
    const attachments = { staging, names: new Map([['/source/photo.png', 'photo.png']]) };
    expect(() => storeHelperReport(f.dir, 'Report', { task: null, author }, () => 'aaaaaaaaaa', '', attachments)).toThrow('report_outside_state');
    expect(fs.readdirSync(target)).toEqual([]);
    expect(files(f.dir).sort()).toEqual(['.staging-test', 'aaaaaaaaaa.files']);
  } finally { f.cleanup(); }
});

test('a task write failure removes staging and moved attachments', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const before = f.text(id);
    const source = path.join(f.dir, 'photo.png');
    fs.writeFileSync(source, 'photo');
    fs.mkdirSync(path.join(f.dir, 'tasks', `${id}.md.${process.pid}.tmp`));
    await expect(submitHelperReport(f.dir, id, { as: author, kind: 'result', file: [source] }, 'Report')).rejects.toThrow('EISDIR');
    expect(f.text(id)).toBe(before);
    expect(files(f.dir).filter(name => name.startsWith('.staging-') || name.endsWith('.files') || name.endsWith('.files.json'))).toEqual([]);
  } finally { f.cleanup(); }
});

test('only decision listings expose the current report copies in declaration order', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const list = ['--id', id, '--json'];
    const rich = [...list, '--with-decisions'];
    expect((await f.ok('list', rich)).rows[0]).not.toHaveProperty('attachments');
    const declared = ['z.png', 'a.png'].map(name => path.join(f.dir, name));
    for (const file of declared) fs.writeFileSync(file, file);
    const { report } = await f.ok('report', [...args(id), ...declared.flatMap(file => ['--file', file])], 'Files');
    const folder = path.join(f.dir, 'helper-reports', report + '.files');
    expect((await f.ok('list', rich)).rows[0].attachments).toEqual(declared.map(file => path.join(folder, path.basename(file))));
    expect((await f.ok('list', list)).rows[0]).not.toHaveProperty('attachments');
    await f.ok('report', args(id), 'New report');
    expect((await f.ok('list', rich)).rows[0]).not.toHaveProperty('attachments');
  } finally { f.cleanup(); }
});

test('author report preserves exact text, binding and result; guest leaves task turn untouched', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    f.put('state/execution.json', { state: 'in_flight', cc_session_id: 'resident', at: new Date().toISOString() });
    f.put('state/task-turn.json', { frozen: true });
    const before = fs.readFileSync(path.join(f.dir, 'state/task-turn.json'), 'utf8');
    const body = '  Verdict.\n\n1. Decision.\n```ts\nconst café = "世界";  \n```\n';
    const receipt = await f.ok('report', args(id), body);
    expect(receipt).toMatchObject({ task: id, recorded: true, result_rev: 1, delivery: 'no_channel' });
    expect(receipt.report).toMatch(/^[a-z0-9]{10}$/);
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports', receipt.report + '.md'), 'utf8')).toBe(body);
    expect(JSON.parse(fs.readFileSync(path.join(f.dir, 'helper-reports', receipt.report + '.json'), 'utf8'))).toEqual({ task: id, author });
    expect(decodeTask(f.text(id)).result).toBe(body);
    expect(fs.readFileSync(path.join(f.dir, 'state/task-turn.json'), 'utf8')).toBe(before);
  } finally { f.cleanup(); }
});

test('immutable storage never overwrites a report and refuses symlinked files', () => {
  const f = taskFixture(); try {
    const binding = { task: null, author };
    storeHelperReport(f.dir, 'first', binding, () => 'aaaaaaaaaa');
    expect(() => storeHelperReport(f.dir, 'second', binding, () => 'aaaaaaaaaa')).toThrow('report_id_exhausted');
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports/aaaaaaaaaa.md'), 'utf8')).toBe('first');
    fs.symlinkSync(path.join(f.dir, 'config.json'), path.join(f.dir, 'helper-reports/bbbbbbbbbb.md'));
    expect(() => storeHelperReport(f.dir, 'second', binding, () => 'bbbbbbbbbb')).toThrow('report_outside_state');
  } finally { f.cleanup(); }
});

test('empty, oversized and symlinked directory submissions change nothing', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const before = f.text(id);
    for (const [text, reason] of [[' \n', 'empty'], ['é'.repeat(32769), 'report_too_long']]) {
      expect(await f.ok('report', args(id), text)).toEqual({ status: 'refused', reason });
      expect(files(f.dir)).toEqual([]);
      expect(f.text(id)).toBe(before);
    }
    const elsewhere = path.join(f.dir, 'elsewhere'); fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(f.dir, 'helper-reports'));
    expect(await f.ok('report', args(id), 'Body')).toEqual({ status: 'refused', reason: 'report_outside_state' });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(f.text(id)).toBe(before);
  } finally { f.cleanup(); }
});

test('stale helper, wrong worker class and closed task are refused before storage or delivery', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const before = f.text(id);
    for (const as of ['helper:stale', 'worker']) {
      expect(await f.ok('report', [id, '--as', as, '--kind', 'result'], 'Body')).toEqual({ status: 'refused', reason: 'not_owner' });
      expect(f.text(id)).toBe(before);
      expect(files(f.dir)).toEqual([]);
    }
    await f.ok('cancel', [id, '--actor', 'operator', '--reason-stdin'], 'Cancelled');
    expect(await f.ok('report', args(id), 'Body')).toEqual({ status: 'refused', reason: 'closed' });
    expect(files(f.dir)).toEqual([]);
    const worker = await f.open(['--owner', 'worker:a123456789']);
    expect(await f.ok('report', [worker.id, '--as', 'worker', '--kind', 'result'], 'Worker result')).toMatchObject({ recorded: true, result_rev: 1 });
  } finally { f.cleanup(); }
});

test('a worker result or question returns the record to the resident; a note keeps the worker', async () => {
  const f = taskFixture(); try {
    const task = (id: string) => decodeTask(f.text(id));
    for (const kind of ['result', 'needs-input']) {
      const { id } = await f.open(['--owner', 'worker:a123456789']);
      await f.ok('report', [id, '--as', 'worker', '--kind', 'note'], 'Progress');
      expect(task(id)).toMatchObject({ owner: 'worker:a123456789', last_worker: null });
      expect(await f.ok('report', [id, '--as', 'worker', '--kind', kind], 'Final')).toMatchObject({ recorded: true });
      expect(task(id)).toMatchObject({ owner: 'resident', last_worker: 'a123456789' });
    }
  } finally { f.cleanup(); }
});

test('consent-protected results reuse block protection with no stored report', async () => {
  const f = taskFixture(); try {
    const opened = mutateTask(f.dir, 'open', undefined, { title: 'Proposal', done: 'Verified', requester: 'agent', kind: 'proposal', owner: author, decision: JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 1 }), 'waiting-on': 'admin' }, '') as { id: string };
    const before = f.text(opened.id);
    expect(await f.ok('report', args(opened.id), 'Result')).toEqual({ status: 'refused', reason: 'consent_required' });
    expect(f.text(opened.id)).toBe(before);
    expect(files(f.dir)).toEqual([]);
  } finally { f.cleanup(); }
});

test('needs-input stalls on requester without setting a result; notes carry provenance', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    expect(await f.ok('report', args(id, 'needs-input'), 'Which option?\n1. A\n2. B')).toMatchObject({ recorded: true, result_rev: 0 });
    expect(decodeTask(f.text(id))).toMatchObject({ result: null, waiting_on: 'requester', stall_status: 'Which option?' });
    await f.ok('report', args(id, 'note'), 'Progress\ncontinued');
    expect(f.text(id)).toContain('[guest:review] Progress continued');
  } finally { f.cleanup(); }
});

test('a maintainer section waits on the maintainer and stays out of the requester message', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const text = 'I could not log in to the supplier site, so the prices are not checked.\n--- maintainer ---\nSupplier login returns 401;\n  renew the saved login.';
    expect(await f.ok('report', args(id, 'needs-input'), text)).toMatchObject({ recorded: true, result_rev: 0 });
    const record = decodeTask(f.text(id));
    expect(record).toMatchObject({ result: null, waiting_on: 'maintainer', stall_next: 'Supplier login returns 401; renew the saved login.' });
    const stored = fs.readFileSync(path.join(f.dir, 'helper-reports', record.report_id + '.md'), 'utf8');
    expect(stored).not.toContain('401');
    expect(stored).not.toContain('--- maintainer ---');
    const row = (await f.ok('list', ['--all', '--id', id, '--json', '--with-decisions'])).rows[0];
    expect(row).toMatchObject({ waiting_on: 'maintainer', next_step: 'Supplier login returns 401; renew the saved login.' });
  } finally { f.cleanup(); }
});

test('a near-miss maintainer delimiter is refused and records nothing, so the technical line never reaches the requester', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    for (const line of ['--- Maintainer ---', '---maintainer---', '**--- maintainer ---**', '## Maintainer', '- maintainer:']) {
      expect(await f.ok('report', args(id, 'needs-input'), `Could not log in.\n${line}\nSupplier login returns 401`))
        .toEqual({ status: 'refused', reason: 'maintainer_delimiter_malformed', expected: '--- maintainer ---' });
    }
    expect(decodeTask(f.text(id))).toMatchObject({ report_id: null, waiting_on: null });
    // A result may still carry a heading that names the maintainer.
    expect(await f.ok('report', args(id), 'Done\n## Maintainer\nNo action needed')).toMatchObject({ recorded: true });
  } finally { f.cleanup(); }
});

test('a maintainer section after the procedure block is kept out of the procedure', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const text = 'Could not log in.\n--- procedure ---\nRun the import.\n--- maintainer ---\nSupplier login returns 401';
    expect(await f.ok('report', args(id, 'needs-input'), text)).toMatchObject({ recorded: true });
    const record = decodeTask(f.text(id));
    expect(record).toMatchObject({ waiting_on: 'maintainer', stall_next: 'Supplier login returns 401' });
    const stored = fs.readFileSync(path.join(f.dir, 'helper-reports', record.report_id + '.md'), 'utf8');
    expect(stored).not.toContain('401');
    expect(fs.readFileSync(path.join(f.dir, 'helper-reports', record.report_id + '.procedure.md'), 'utf8').trim()).toBe('Run the import.');
  } finally { f.cleanup(); }
});

test('the report sends the maintainer line on the admin route itself and the requester part to the task chat', async () => {
  const f = taskFixture();
  const posts: { chat: string; content: string }[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === 'GET') return Response.json({ type: 0 });
    const chat = new URL(req.url).pathname.split('/')[2];
    posts.push({ chat, content: String((await req.json() as { content?: string }).content ?? '') });
    return Response.json({ id: String(posts.length) });
  } });
  try {
    const state = path.join(f.dir, 'channel');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test\n');
    f.put('config.json', upgraded({ channels: { discord: { enabled: true, state_dir: state, default_chat_id: 'HOME', maintainer_channel_id: 'MAINT' } } }));
    f.put('state/channel-chats.json', { discord: { chats: { TEAM: { type: 1, person: null } } } });
    const { id } = await f.open(['--owner', author, '--conversation', 'discord:TEAM']);
    const r = await runScript('task.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, HERMIT_DISCORD_API_URL: server.url.origin },
      args: ['report', f.dir, ...args(id, 'needs-input')], stdin: 'I could not log in, so nothing was checked.\n--- maintainer ---\nSupplier login returns 401' });
    expect(JSON.parse(r.stdout)).toMatchObject({ recorded: true, delivery: 'sent', maintainer_delivered: true });
    expect(posts.find(post => post.chat === 'TEAM')?.content).not.toContain('401');
    expect(posts.filter(post => post.chat === 'MAINT').map(post => post.content)).toEqual([expect.stringContaining('Supplier login returns 401')]);
  } finally { server.stop(true); f.cleanup(); }
});

test('an empty maintainer section is refused, so the requester never hears it was flagged', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    expect(await f.ok('report', args(id, 'needs-input'), 'Could not log in.\n--- maintainer ---\n  \n')).toEqual({ status: 'refused', reason: 'empty' });
    expect(decodeTask(f.text(id))).toMatchObject({ report_id: null, waiting_on: null });
  } finally { f.cleanup(); }
});

test('a maintainer section on a result is refused, since a result is the requester\'s message', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    expect(await f.ok('report', args(id), 'Done\n--- maintainer ---\nnote')).toEqual({ status: 'refused', reason: 'maintainer_needs_input_kind' });
    expect(decodeTask(f.text(id))).toMatchObject({ waiting_on: null, result: null });
  } finally { f.cleanup(); }
});

test('needs-input on an approved proposal waits on the admin unless it names the maintainer', async () => {
  const f = taskFixture(); try {
    const opened = mutateTask(f.dir, 'open', undefined, { title: 'Proposal', done: 'Verified', requester: 'agent', kind: 'proposal', owner: author, decision: JSON.stringify({ purpose: 'consent', authority: 'admin', generation: 1 }), 'waiting-on': 'admin' }, '') as { id: string };
    mutateTask(f.dir, 'decide', opened.id, { token: 'yes' }, '');
    expect(await f.ok('report', args(opened.id, 'needs-input'), 'Which option?')).toMatchObject({ recorded: true });
    expect(decodeTask(f.text(opened.id))).toMatchObject({ waiting_on: 'admin', stall_status: 'Which option?' });
    expect(await f.ok('report', args(opened.id, 'needs-input'), 'Still blocked\n--- maintainer ---\nAPI down')).toMatchObject({ recorded: true });
    expect(decodeTask(f.text(opened.id))).toMatchObject({ waiting_on: 'maintainer', stall_next: 'API down' });
  } finally { f.cleanup(); }
});

for (const scenario of ['sent', 'partial', 'failed', 'timeout', 'disabled', 'relay', 'no_channel', 'thread', 'shared', 'cap'] as const) {
  test.serial(`report delivery: ${scenario}`, async () => {
    const f = taskFixture();
    const platform = scenario === 'thread' ? 'telegram' : 'discord';
    const requests: { route: string; body: any }[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const route = new URL(req.url).pathname;
      if (req.method === 'GET') return Response.json({ type: 1 });
      requests.push({ route, body: await req.json() });
      if (scenario === 'timeout') return new Promise<Response>(() => {});
      if (scenario === 'failed' || scenario === 'partial' && requests.length > 1) return Response.json({ message: 'failed' }, { status: 500 });
      return Response.json({ ok: true, id: 'sent' });
    } });
    const state = path.join(f.dir, 'channel'); fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), `${platform.toUpperCase()}_BOT_TOKEN=test\n`);
    const env = {
      [platform === 'discord' ? 'HERMIT_DISCORD_API_URL' : 'HERMIT_TELEGRAM_API_URL']: server.url.toString().replace(/\/$/, ''),
      ...(scenario === 'timeout' ? { HERMIT_CHANNEL_SEND_TIMEOUT_MS: '1000' } : {}),
    };
    try {
      const key = scenario === 'relay' ? 'custom' : platform;
      f.put('config.json', upgraded({ channels: { [key]: { enabled: scenario !== 'disabled', state_dir: state, default_chat_id: 'CHAT' } } }));
      const conversation = scenario === 'no_channel' ? [] : ['--conversation', `${key}:CHAT${scenario === 'thread' ? '~42' : ''}`];
      const { id } = await f.open(['--owner', author, ...conversation]);
      if (scenario === 'shared') await f.open(['--conversation', 'discord:CHAT']);
      const attachment = path.join(f.dir, 'after.png');
      if (scenario === 'sent') fs.writeFileSync(attachment, 'image');
      const body = scenario === 'cap' ? 'x '.repeat(15000) : scenario === 'partial' ? 'x '.repeat(2000) : scenario === 'sent' ? 'Verdict.\n1. Decision. after.png' : 'Verdict.\n1. Decision.';
      const result = await runScript('task.ts', { cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, ...env }, args: ['report', f.dir, ...args(id), ...(scenario === 'sent' ? ['--file', attachment] : [])], stdin: scenario === 'sent' ? body.replace('after.png', attachment) + '\n--- procedure ---\nPrivate procedure' : body });
      expect(result.exitCode).toBe(0);
      const receipt = JSON.parse(result.stdout);
      const expected = scenario === 'disabled' || scenario === 'timeout' ? 'failed' : ['thread', 'shared', 'cap'].includes(scenario) ? 'sent' : scenario;
      expect(receipt.delivery).toBe(expected);
      if (scenario === 'thread') expect(requests[0].body.message_thread_id).toBe('42');
      if (scenario === 'shared') {
        const task = decodeTask(f.text(id));
        expect(requests[0].body.content).toBe(`${task.handle} · ${task.title}: ${body}`);
      }
      if (scenario === 'cap') {
        expect(requests.length).toBe(8);
        expect(requests[7].body.content).toContain('The rest of this report is on the task.');
      }
      expect(decodeTask(f.text(id))).toMatchObject({ report_id: receipt.report, report_kind: 'result', delivery: expected });
      if (scenario === 'sent') {
        expect(requests[0].body.content.trimEnd()).toBe(body);
        expect(decodeTask(f.text(id)).result).toBe(body + '\n');
        expect(fs.readFileSync(path.join(f.dir, 'helper-reports', receipt.report + '.md'), 'utf8')).toBe(body + '\n');
        expect(fs.readFileSync(path.join(f.dir, 'helper-reports', receipt.report + '.procedure.md'), 'utf8')).toBe('Private procedure');
      }
    } finally { server.stop(true); f.cleanup(); }
  });
}

test('CLI refuses a foreign root and accepts nested and worktree-shaped callers through the pinned root', async () => {
  const f = taskFixture(); const foreign = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const run = (cwd: string, dir: string) => runScript('task.ts', { cwd, env: { AGENT_DIR: f.dir }, args: ['report', dir, ...args(id)], stdin: 'Report' });
    const refused = await run(path.dirname(f.dir), foreign.dir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain('foreign_state_dir:');
    expect(files(foreign.dir)).toEqual([]);
    for (const name of ['nested/repo', '.claude/worktrees/helper']) {
      const cwd = path.join(path.dirname(f.dir), name); fs.mkdirSync(cwd, { recursive: true });
      expect((await run(cwd, f.dir)).exitCode).toBe(0);
    }
  } finally { f.cleanup(); foreign.cleanup(); }
});


test('receipt tracks result, stall and note across reportless rounds and stale delivery updates', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    const result = await f.ok('report', args(id), 'Done');
    await f.ok('note', [id, '--actor', 'hermit', '--done', 'Revised definition'], '');
    const row = async () => (await f.ok('list', ['--id', id, '--json'])).rows[0];
    expect(await row()).toMatchObject({ result: null, report_id: result.report, report_kind: 'result', delivery: 'no_channel' });
    for (const kind of ['needs-input', 'note']) {
      const receipt = await f.ok('report', args(id, kind), 'Progress');
      expect(settleReportDelivery(f.dir, id, result.report, 'failed')).toBe(false);
      expect(await row()).toMatchObject({ report_id: receipt.report, report_kind: kind, delivery: 'no_channel' });
    }
  } finally { f.cleanup(); }
});

for (const scalarTags of [false, true]) {
  test(`auto-close only closes decision-free results (scalar tags: ${scalarTags})`, async () => {
    const f = taskFixture(); try {
      for (const [kind, body, closes] of [
        ['result', 'Verdict\n- Step', true],
        ['result', 'Verdict\nDecisions:\n1. Choose', false],
        ['result', 'Verdict\nA sentence\n  2) Choose', false],
        ['needs-input', 'Question?', false],
        ['note', 'Progress', false],
      ] as const) {
        const { id } = await f.open(['--owner', author, '--tags', '["task","auto-close"]']);
        const before = decodeTask(f.text(id));
        before.tags = scalarTags ? '["task","auto-close"]' : ["task", "auto-close"];
        fs.writeFileSync(path.join(f.dir, 'tasks', id + '.md'), encodeTask(before));
        const receipt = await f.ok('report', args(id, kind), body);
        const record = decodeTask(f.text(id));
        expect(record.status).toBe(closes ? 'closed' : 'open');
        if (closes) {
          expect(record).toMatchObject({ closed_by: 'confirmed', closed_actor: author });
          expect(settleReportDelivery(f.dir, id, receipt.report, 'sent')).toBe(true);
        } else {
          if (kind === 'result') expect(record.waiting_on).toBe('requester');
          await f.ok('cancel', [id, '--actor', 'operator', '--reason-stdin'], 'Next case');
        }
      }
    } finally { f.cleanup(); }
  });
}

test('auto-close leaves a named approver or a check to close the record', async () => {
  const f = taskFixture(); try {
    for (const extra of [['--approver', 'discord:u2'], ['--check', 'true']]) {
      const { id } = await f.open(['--owner', author, '--tags', '["task","auto-close"]', ...extra]);
      expect(await f.ok('report', args(id, 'result'), 'Verdict\n- Step')).toMatchObject({ recorded: true });
      expect(decodeTask(f.text(id)).status).toBe('open');
    }
  } finally { f.cleanup(); }
});

test('an empty procedure does not create a file and a missing delimiter preserves the whole body', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author]);
    for (const body of ['Verdict\n  --- procedure ---  \n \n', 'Verdict\n--- procedure --- unmatched\n']) {
      const { report } = await f.ok('report', args(id), body);
      expect(fs.readFileSync(path.join(f.dir, 'helper-reports', report + '.md'), 'utf8')).toBe(body.includes('unmatched') ? body : 'Verdict\n');
      expect(files(f.dir)).not.toContain(report + '.procedure.md');
    }
    expect((await f.run('report', ['--no-task', '--as', author], 'Verdict')).exitCode).toBe(1);
  } finally { f.cleanup(); }
});

for (const closed of [false, true]) test(`recovery discovers interrupted delivery once (closed=${closed})`, async () => {
  const f = taskFixture();
  let sends = 0;
  const post = Promise.withResolvers<void>();
  const server = Bun.serve({ port: 0, fetch(req) {
    if (req.method === 'GET') return Response.json({ type: 1 });
    sends++;
    post.resolve();
    return new Promise<Response>(() => {});
  } });
  try {
    const state = path.join(f.dir, 'channel');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test\n');
    f.put('config.json', upgraded({ channels: { discord: { enabled: true, state_dir: state, default_chat_id: 'CHAT' } } }));
    const { id } = await f.open(['--owner', author, '--conversation', 'discord:CHAT', '--tags', closed ? '["auto-close"]' : '[]']);
    const proc = Bun.spawn([process.execPath, path.join(PLUGIN_ROOT, 'scripts/task.ts'), 'report', f.dir, ...args(id)], {
      cwd: path.dirname(f.dir), env: { ...process.env, AGENT_DIR: f.dir, HERMIT_DISCORD_API_URL: server.url.origin },
      stdin: new Blob(['Result']), stdout: 'ignore', stderr: 'ignore',
    });
    try {
      await Promise.race([post.promise, proc.exited.then(code => { throw new Error(`Report exited before delivery: ${code}`); })]);
      proc.kill('SIGKILL');
      await proc.exited;
      const record = decodeTask(f.text(id));
      expect(record).toMatchObject({ delivery: 'pending', report_kind: 'result' });
      expect(record.status).toBe(closed ? 'closed' : 'open');
      await updateTaskFixture(f.dir);
      const inventory = () => f.ok('list', ['--open', '--recover-reports']);
      expect(await inventory()).toMatchObject({ total: closed ? 0 : 1,
        recovery: [{ id, report_id: record.report_id, conversation: 'discord:CHAT' }], recovery_omitted: 0 });
      expect(await f.ok('list', ['--open'])).not.toHaveProperty('recovery');
      expect(await f.ok('receipt', [id])).toMatchObject({ status: 'claimed', row: { delivery: 'pending' } });
      expect((await inventory()).recovery).toEqual([]);
      expect(decodeTask(f.text(id)).delivery).toBe('pending');
      expect(sends).toBe(1);
      expect(files(f.dir)).toContain(record.report_id + '.md');
    } finally { proc.kill(); }
  } finally { server.stop(true); f.cleanup(); }
});

test('recovery limits recent unclaimed reports independently of open rows and ignores settled sends', async () => {
  const f = taskFixture(); try {
    const ids: string[] = [];
    const inventory = () => f.ok('list', ['--open', '--recover-reports', '--limit', '1']);
    for (let i = 0; i < 2; i++) {
      const { id } = await f.open(['--owner', author, '--tags', '["auto-close"]']);
      const { report } = await f.ok('report', args(id), 'Result');
      const record = decodeTask(f.text(id));
      record.conversation = 'discord:CHAT';
      record.delivery = 'pending';
      fs.writeFileSync(path.join(f.dir, 'tasks', id + '.md'), encodeTask(record));
      ids.push(report);
    }
    const first = await inventory();
    expect(first.recovery).toHaveLength(1);
    expect(first.recovery_omitted).toBe(1);
    const file = path.join(f.dir, 'helper-reports', first.recovery[0].report_id + '.md');
    const old = new Date(Date.now() - 8 * 86400000);
    fs.utimesSync(file, old, old);
    const next = await inventory();
    expect(next.recovery_omitted).toBe(0);
    const [row] = next.recovery;
    expect(row.report_id).toBe(ids.find(id => id !== first.recovery[0].report_id));
    expect(settleReportDelivery(f.dir, row.id, row.report_id, 'sent')).toBe(true);
    expect((await inventory()).recovery).toEqual([]);
    expect((await f.ok('receipt', [row.id])).row.delivery).toBe('sent');
  } finally { f.cleanup(); }
});

test('a receipt claims each report once, on open and auto-closed records, and leaves a follow-up watch to its caller', async () => {
  const f = taskFixture(); try {
    const { id } = await f.open(['--owner', author, '--tags', '["task","auto-close"]']);
    expect(await f.ok('receipt', [id])).toEqual({ status: 'none' });
    const first = await f.ok('report', args(id, 'needs-input'), 'Which branch?');
    const claimed = await f.ok('receipt', [id, '--report', first.report]);
    expect(claimed).toMatchObject({ status: 'claimed', row: { id, report_id: first.report, receipt_report_id: first.report, report_verdict: 'Which branch?' } });
    expect(await f.ok('receipt', [id])).toEqual({ status: 'already', report_id: first.report });
    expect((await f.ok('list', ['--all', '--id', id, '--json'])).rows[0]).not.toHaveProperty('receipt_report_id');

    const second = await f.ok('report', args(id), 'Done');
    expect(decodeTask(f.text(id)).status).toBe('closed');
    expect(await f.ok('receipt', [id, '--report', first.report])).toEqual({ status: 'stale', report_id: second.report });
    expect(settleReportDelivery(f.dir, id, second.report, 'sent')).toBe(true);
    expect(await f.ok('receipt', [id])).toMatchObject({ status: 'claimed', row: { receipt_report_id: second.report, delivery: 'sent' } });
    expect(settleReportDelivery(f.dir, id, second.report, 'failed')).toBe(true);
    expect(decodeTask(f.text(id)).receipt_report_id).toBe(second.report);

    const watched = await f.open(['--owner', author]);
    const report = await f.ok('report', args(watched.id), 'Denied by auto mode');
    const entry = { id: 'session-review', class: 'peer-idle', target: 'review', records: [{ record: watched.id, prior_report: null }], followup: 'Fix the build' };
    f.put('state/monitors.runtime.json', { monitors: [{ ...entry, followup: undefined }, { ...entry, retry: true }] });
    expect(await f.ok('receipt', [watched.id])).toMatchObject({ status: 'claimed' });
    const later = await f.ok('report', args(watched.id), 'Denied again');
    f.put('state/monitors.runtime.json', { monitors: [entry] });
    expect(await f.ok('receipt', [watched.id])).toMatchObject({ status: 'watched', followup: 'Fix the build', row: { report_id: later.report, report_verdict: 'Denied again' } });
    expect(decodeTask(f.text(watched.id)).receipt_report_id).toBe(report.report);
    expect(await f.ok('receipt', [watched.id, '--report', later.report])).toMatchObject({ status: 'claimed' });

    expect(await f.ok('receipt', ['T-20260101-000000'])).toEqual({ status: 'refused', reason: 'not_found' });
    const bad = await f.run('receipt', [id, '--report', 'NOT-AN-ID']);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout).toContain('invalid_report_id');
    expect(() => decodeTask(f.text(id).replace(`receipt_report_id: ${second.report}`, 'receipt_report_id: bad'))).toThrow('invalid_record');
  } finally { f.cleanup(); }
});

test('a stored helper result or question reaches the resident even while a session watch lists the record', async () => {
  const f = taskFixture();
  const sockets = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-'));
  const socket = path.join(sockets, 'in');
  const messages: string[] = [];
  let flushed = () => {};
  const server = net.createServer(connection => {
    let frame = '';
    connection.setEncoding('utf8');
    connection.on('data', chunk => { frame += chunk; });
    connection.on('end', () => {
      const text = JSON.parse(frame).message.content;
      if (text === 'FLUSH') flushed(); else messages.push(text);
    });
  });
  await once(server.listen(socket), 'listening');
  // Reports post before their process exits, so a later marker arrives after them.
  const settle = async () => {
    const done = new Promise<void>(resolve => { flushed = resolve; });
    await postToSession(socket, 'FLUSH');
    await done;
  };
  try {
    f.put('state/runtime.json', { inbox_socket: socket });
    const watched = await f.open(['--owner', author, '--title', 'Watched work']);
    const unwatched = await f.open(['--owner', 'helper:steer', '--title', 'Steered work']);
    const steer = (id: string, kind = 'result') => [id, '--as', 'helper:steer', '--kind', kind];
    f.put('state/monitors.runtime.json', { monitors: [{ id: 'session-review', class: 'peer-idle', target: 'review', records: [{ record: watched.id, prior_report: null }] }] });

    await f.ok('report', steer(unwatched.id, 'note'), 'Progress.');
    await settle();
    expect(messages).toEqual([]);

    await f.ok('report', args(watched.id, 'needs-input'), 'Which branch?');
    await f.ok('report', steer(unwatched.id), '1. Merge both PRs?');
    await settle();
    expect(messages).toEqual([`REPORT_STORED ${watched.id}`, `REPORT_STORED ${unwatched.id}`]);

    const worker = await f.open(['--owner', 'worker:a123456789']);
    await f.ok('report', [worker.id, '--as', 'worker', '--kind', 'result'], 'Worker result');
    await settle();
    expect(messages).toHaveLength(2);
  } finally {
    server.close();
    fs.rmSync(sockets, { recursive: true, force: true });
    f.cleanup();
  }
});
