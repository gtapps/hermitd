import { test, expect } from 'bun:test';
import { taskFixture } from './helpers/tasks';

test('a channel binds a resident task once and can recover a recorded revision or cancellation', async () => {
  const f = taskFixture();
  try {
    f.put('config.json', { channels: { custom: { plugin: 'test-channel', attributes: { thread_id: 'thread_id' } } } });
    const request = { plugin: 'test-channel', chat: 'room:1', user: 'user', origin: 'msg', binding: 'a'.repeat(64) };
    const call = (extra: object) => f.ok('channel', [], JSON.stringify({ ...request, ...extra }));
    const open = { title: 'Review', done: 'Verified' };
    const { id } = await call(open);
    expect(id).toMatch(/^T-/);
    expect(await call(open)).toMatchObject({ id, created: false });
    expect(await call({ id, chat: 'other' })).toMatchObject({ status: 'refused' });
    expect(await call({ id, user: 'other' })).toMatchObject({ status: 'refused' });
    expect(await call({ id, binding: 'b'.repeat(64) })).toMatchObject({ status: 'refused' });
    f.put('config.json', { channels: { custom: { plugin: 'test-channel', allowed_users: ['other'] } } });
    expect(await call({ id })).toMatchObject({ status: 'refused' });
    f.put('config.json', { channels: { custom: { plugin: 'test-channel' } } });
    const { result_rev } = await f.ok('block', [id, '--result-stdin'], 'verified');
    expect(await call({ id, result_rev })).toMatchObject({ id, result: 'verified' });
    expect(await call({ id, result_rev: result_rev + 1 })).not.toHaveProperty('result');
    await f.ok('cancel', [id, '--actor', 'operator', '--reason', 'withdrawn']);
    expect(await call({ id, result_rev })).toEqual({ status: 'cancelled' });
    expect(await call(open)).toEqual({ status: 'cancelled' });
  } finally { f.cleanup(); }
});
