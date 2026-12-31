import { it, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { taskFixture } from './helpers/tasks';
import { runScript } from './helpers/run';
import { normalizeItemKey } from '../scripts/lib/heartbeat-items';
import { mutateTask } from '../scripts/lib/tasks';
import { acquireLock, releaseLock } from '../scripts/lib/lockfile';
import { pendingDecisions } from '../scripts/lib/decisions';
import { startHttpStub } from './helpers/http-stub';
import { upgraded } from './helpers/access';

const ITEM = normalizeItemKey('- Check the carrier page until the tea order has arrived [note]')!;
const HASH = '0123456789abcdef';
const ask = (dir: string, kind: string, key: string, args: string[], stdin = '', env: Record<string, string> = {}) =>
  runScript('heartbeat.ts', { args: ['ask', kind, dir, key, ...args], env: { AGENT_DIR: dir, ...env }, stdin });

function telegram(dir: string, url: string) {
  const tokens = path.join(dir, '..', '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(tokens, { recursive: true });
  fs.writeFileSync(path.join(tokens, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  return { HERMIT_TELEGRAM_API_URL: url };
}
const telegramConfig = { channels: { telegram: { enabled: true, maintainer_channel_id: '12345', allowed_users: ['12345'], operators: ['12345'], state_dir: '.claude.local/channels/telegram' } } };

it('ask refuses its own arguments and question text before the writer lock', async () => {
  const f = taskFixture();
  try {
    const lock = path.join(f.dir, 'state/tasks.lock');
    expect(acquireLock(lock)).toBe(true);
    const error = async (kind: string, key: string, args: string[], stdin = 'Stop?') => JSON.parse((await ask(f.dir, kind, key, args, stdin)).stdout).error;
    try {
      expect(await error('watch', ITEM, ['--title', 'Stop?'])).toBe('invalid_arguments');
      expect(await error('stop', ITEM, ['--title'])).toBe('invalid_arguments');
      expect(await error('stop', ITEM, ['--title', 'Stop?', '--decision', '{}'])).toBe('invalid_arguments');
      expect(await error('stop', ITEM, ['--done', 'Stop?'])).toBe('invalid_arguments');
      expect(await error('stop', `${ITEM} --answer yes`, ['--title', 'Stop?'])).toBe('invalid_key');
      expect(await error('stop', HASH, ['--title', 'Stop?'])).toBe('invalid_key');
      expect(await error('restore', ITEM, ['--title', 'Put it back?'])).toBe('invalid_key');
      expect(await error('stop', ITEM, ['--title', ' '])).toBe('missing_title');
      expect(await error('stop', ITEM, ['--title', 'Stop?'], ' ')).toBe('missing_client');
      expect(await error('stop', ITEM, ['--title', 'Stop?'])).toBe('lock_unavailable');
      expect(await error('restore', HASH, ['--title', 'Put it back?'])).toBe('lock_unavailable');
    } finally { releaseLock(lock); }
    expect((await f.ok('list', ['--all', '--json'])).rows).toEqual([]);
  } finally { f.cleanup(); }
});

it('ask stop opens one unbound question in one write, sends it once, and never asks again', async () => {
  const stub = startHttpStub();
  const f = taskFixture();
  try {
    f.put('config.json', upgraded(telegramConfig));
    const env = telegram(f.dir, stub.url);
    const first = JSON.parse((await ask(f.dir, 'stop', ITEM, ['--title', 'Stop checking the carrier page?'], 'The tea arrived. Stop checking the carrier page?', env)).stdout);
    expect(first).toMatchObject({ created: true, notice: { status: 'delivered' } });
    const [row] = (await f.ok('list', ['--json', '--with-decisions'])).rows;
    expect(row).toMatchObject({ id: first.id, requester: 'agent', dedupe_key: `heartbeat-stop:${ITEM}`, waiting_on: 'admin', conversation: null });
    expect(JSON.parse(row.decision)).toEqual({ purpose: 'input', authority: 'admin', generation: 1, resume: `/hermitd:heartbeat edit --remove ${ITEM} --answer {answer}` });
    expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'The tea arrived. Stop checking the carrier page?']]);
    expect(pendingDecisions(f.dir)).toMatchObject({ ok: true, records: [{ delivered: 1 }] });

    const skipped = { status: 'skipped', reason: 'already_asked' };
    expect(JSON.parse((await ask(f.dir, 'stop', ITEM, ['--title', 'Stop?'], 'Again?', env)).stdout)).toEqual(skipped);
    mutateTask(f.dir, 'close', first.id, { local: true, by: 'confirmed', actor: 'operator', 'reason-stdin': true }, 'Keep checking');
    expect((await f.ok('list', ['--json'])).rows).toEqual([]);
    expect(JSON.parse((await ask(f.dir, 'stop', ITEM, ['--title', 'Stop?'], 'Again?', env)).stdout)).toEqual(skipped);
    expect(stub.requests).toHaveLength(1);
  } finally { stub.stop(); f.cleanup(); }
});

it('ask restore opens the consent question the quarantine tick reads and sends it only for a new record', async () => {
  const stub = startHttpStub();
  const f = taskFixture();
  try {
    f.put('config.json', upgraded(telegramConfig));
    const env = telegram(f.dir, stub.url);
    const first = JSON.parse((await ask(f.dir, 'restore', HASH, ['--title', 'Put back the check I removed?'], 'One check was removed. Put it back?', env)).stdout);
    expect(first).toMatchObject({ created: true, notice: { status: 'delivered' } });
    const [row] = (await f.ok('list', ['--json', '--with-decisions'])).rows;
    expect(row).toMatchObject({ id: first.id, requester: 'agent', dedupe_key: `heartbeat-quarantine:${HASH}`, waiting_on: 'admin', conversation: null });
    expect(JSON.parse(row.decision)).toEqual({ purpose: 'consent', authority: 'admin', generation: 1, resume: '/hermitd:heartbeat run' });

    const again = JSON.parse((await ask(f.dir, 'restore', HASH, ['--title', 'Put it back?'], 'Again?', env)).stdout);
    expect(again).toMatchObject({ id: first.id, created: false });
    expect(again.notice).toBeUndefined();
    expect(stub.requests).toHaveLength(1);
  } finally { stub.stop(); f.cleanup(); }
});

it('task open on the command line cannot ask for once-only dedupe', async () => {
  const f = taskFixture();
  try {
    const r = await runScript('task.ts', { args: ['open', f.dir, '--title', 'x', '--done', 'y', '--requester', 'agent', '--once'], env: { AGENT_DIR: f.dir } });
    expect(JSON.parse(r.stdout).error).toStartWith('invalid_flag:--once');
  } finally { f.cleanup(); }
});
