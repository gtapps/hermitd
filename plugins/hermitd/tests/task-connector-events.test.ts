import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeTask, mutateTask, noticeTaskChange, type TaskEvent } from '../scripts/lib/tasks';
import { runScript } from './helpers/run';
import { taskFixture } from './helpers/tasks';

const GRANT = 'gAbCdEfGh';
const CHAT = `connector:c-${GRANT}`;
const REQUESTER = `connector:${GRANT}`;
// These tests temporarily share the process-wide socket environment variable.
const savedSocket = process.env.HERMIT_CONNECTOR_SOCKET;
afterEach(() => {
  if (savedSocket === undefined) delete process.env.HERMIT_CONNECTOR_SOCKET;
  else process.env.HERMIT_CONNECTOR_SOCKET = savedSocket;
});

const label = (post: TaskEvent) => `${post.name}:${post.data.status}`;

function socketServer(ready?: Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-events-'));
  const socket = path.join(dir, 'connector.sock');
  const posts: TaskEvent[] = [];
  const received = new EventTarget();
  const server = Bun.serve({ unix: socket, async fetch(req) {
    if (req.method !== 'POST' || new URL(req.url).pathname !== '/task-events') return new Response(null, { status: 404 });
    await ready;
    posts.push(await req.json() as TaskEvent);
    received.dispatchEvent(new Event('post'));
    return Response.json({ status: 'queued' });
  } });
  process.env.HERMIT_CONNECTOR_SOCKET = socket;
  return {
    posts, socket,
    waitFor(expected: string[]) {
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          received.removeEventListener('post', check);
          reject(new Error(`Waiting for ${expected.join(', ')}. Received ${JSON.stringify(posts)}`));
        }, 3000);
        function check() {
          if (!expected.every((name, i) => posts[i] && label(posts[i]) === name)) return;
          clearTimeout(timeout);
          received.removeEventListener('post', check);
          resolve();
        }
        received.addEventListener('post', check);
        check();
      });
    },
    stop() {
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test.serial('a connector-bound task posts its status throughout its lifecycle', async () => {
  const f = taskFixture();
  const server = socketServer();
  const expected: string[] = [];
  const waitFor = (...names: string[]) => {
    expected.push(...names);
    return server.waitFor(expected);
  };
  try {
    const { id } = mutateTask(f.dir, 'open', undefined,
      { requester: REQUESTER, title: 'Report', done: 'Sent', conversation: CHAT }, '') as { id: string };
    await waitFor('task.updated:working');
    expect(server.posts[0]).toEqual({ chat_id: `c-${GRANT}`, name: 'task.updated',
      data: { task_id: id, title: 'Report', status: 'working', updated_at: expect.any(String) } });

    mutateTask(f.dir, 'note', id, { actor: 'hermit' }, 'Halfway');
    mutateTask(f.dir, 'block', id, {
      decision: JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1, options: ['PDF', 'Sheet'] }),
      'waiting-on': REQUESTER, 'status-line': 'Which format?', next: 'send it',
    }, '');
    await waitFor('task.updated:input_required', 'task.input_required:input_required');
    expect(server.posts[2]).toMatchObject({ chat_id: `c-${GRANT}`, name: 'task.input_required',
      data: { task_id: id, status: 'input_required', question: 'Which format?', options: ['PDF', 'Sheet'] } });

    const answered = mutateTask(f.dir, 'answer', id, { local: true, reply: 'pdf' }, '');
    expect(answered).toEqual({ status: 'match', id, answer: 'PDF', generation: 1, resume: null, next: expect.any(String) });
    await waitFor('task.updated:working');

    mutateTask(f.dir, 'close', id, { by: 'confirmed', actor: 'operator', 'reason-stdin': true }, 'Sent');
    await waitFor('task.updated:completed');
    const { id: other } = mutateTask(f.dir, 'open', undefined, { requester: REQUESTER, title: 'Other', done: 'x' }, '') as { id: string };
    await waitFor('task.updated:working');
    mutateTask(f.dir, 'cancel', other, { actor: 'operator', 'reason-stdin': true }, 'Not needed');
    await waitFor('task.updated:cancelled');
    expect(server.posts.map(label)).toEqual(expected);
    expect(server.posts.at(-1)?.data.task_id).toBe(other);
    expect(decodeTask(f.text(id))).toMatchObject({ status: 'closed', closed_by: 'confirmed' });
  } finally { server.stop(); f.cleanup(); }
});

test.serial('the CLI exits while its detached notifier can still complete the request', async () => {
  const f = taskFixture();
  const gate = Promise.withResolvers<void>();
  const server = socketServer(gate.promise);
  try {
    const result = await runScript('task.ts', {
      cwd: path.dirname(f.dir), env: { AGENT_DIR: f.dir, HERMIT_CONNECTOR_SOCKET: server.socket },
      args: ['open', f.dir, '--title', 'From the CLI', '--requester', REQUESTER, '--done', 'Done', '--conversation', CHAT],
    });
    expect(result.exitCode).toBe(0);
    expect(server.posts).toHaveLength(0);
    gate.resolve();
    await server.waitFor(['task.updated:working']);
    expect(server.posts[0]).toMatchObject({ name: 'task.updated', data: { title: 'From the CLI', status: 'working' } });
  } finally { gate.resolve(); server.stop(); f.cleanup(); }
});

test.serial('only visible task changes and questions for the connector person are posted', () => {
  const f = taskFixture();
  try {
    const posts: TaskEvent[] = [];
    const notify = (events: TaskEvent[]) => { posts.push(...events); };
    delete process.env.HERMIT_CONNECTOR_SOCKET;
    const { id } = mutateTask(f.dir, 'open', undefined,
      { requester: REQUESTER, title: 'Report', done: 'Sent', conversation: CHAT }, '') as { id: string };
    const record = decodeTask(f.text(id));
    noticeTaskChange(f.dir, null, record, notify);
    expect(posts).toEqual([]);

    process.env.HERMIT_CONNECTOR_SOCKET = '/nonexistent/connector.sock';
    noticeTaskChange(f.dir, record, { ...record, body: record.body + 'note' }, notify);
    for (const other of [{ conversation: 'discord:123', requester: 'discord:u1' }, { conversation: 'connector:c-short', requester: 'operator' }]) {
      noticeTaskChange(f.dir, null, { ...record, ...other }, notify);
    }
    const admin = { ...record, waiting_on: 'admin', decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1 }) };
    noticeTaskChange(f.dir, record, admin, notify);
    // An admin question asked in no chat of theirs does not reach them as a task either.
    noticeTaskChange(f.dir, null, { ...admin, requester: 'agent', title: 'Which vault?' }, notify);
    expect(posts).toEqual([]);

    noticeTaskChange(f.dir, record, { ...record, title: 'Report v2' }, notify);
    expect(posts.splice(0)).toMatchObject([{ name: 'task.updated', data: { title: 'Report v2', status: 'working' } }]);
    const requesterTask = { ...record, conversation: null };
    const asked = { ...requesterTask, waiting_on: REQUESTER, stall_status: 'Go ahead?',
      decision: JSON.stringify({ purpose: 'input', authority: 'requester', generation: 2 }) };
    noticeTaskChange(f.dir, requesterTask, asked, notify);
    expect(posts).toMatchObject([
      { chat_id: `c-${GRANT}`, name: 'task.updated', data: { status: 'input_required' } },
      { chat_id: `c-${GRANT}`, name: 'task.input_required', data: { question: 'Go ahead?', options: ['yes', 'no'] } },
    ]);
  } finally { f.cleanup(); }
});
