// Contract tests for scripts/channel-send.ts + scripts/lib/channel-send.ts —
// the first script-owned (non-model) channel send. Exercised as a subprocess
// (the CLI wrapper) against a local HTTP stub standing in for the platform API
// (HERMIT_TELEGRAM_API_URL override), so no real bot token or network access
// is needed.

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript, runPinnedScript, processRunning, type RunOptions } from './helpers/run';
import { setupWorkdir, writeConfig, type Workdir } from './helpers/workdir';
import { startHttpStub } from './helpers/http-stub';
import { rows as channelRows, dbExists } from '../scripts/lib/channel-log';
import { sendOperatorNotice, sendToChannel, sendToOwnedChat } from '../scripts/lib/channel-send';
import { channelHealthPath } from '../scripts/lib/channel-health';
import { mutateTask } from '../scripts/lib/tasks';
import { pendingDecisions } from '../scripts/lib/decisions';
import { upgraded } from './helpers/access';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const write = (p: string, content: string) => fs.writeFileSync(p, content);

// channel-send.ts pins its state dir to hermitDir(), so these tests need the
// sanctioned absolute-AGENT_DIR override that runPinnedScript already owns for
// this class of script. A call with no argv (the usage-error case) skips the pin
// — its arity check fires first. Tests that pass a deliberately foreign state
// dir call runScript directly, per that helper's own note.
function runChannelSend(opts: RunOptions = {}) {
  const { args = [], ...rest } = opts;
  // The state dir is the first POSITIONAL, not args[0]: parseArgs pulls
  // --tier/--notice out from anywhere in argv, so a flag-first call is legal and
  // would otherwise pin AGENT_DIR to "--tier" and fail with a confusing exit 2.
  const stateDir = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--tier');
  return stateDir
    ? runPinnedScript('channel-send.ts', stateDir, args, rest)
    : runScript('channel-send.ts', opts);
}

function setupChannelWorkdir(telegramExtra: object = {}, topExtra: object = {}): Workdir {
  const wd = setupWorkdir();
  const stateDir = path.join(wd.dir, '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
    ...topExtra,
    channels: { telegram: { enabled: true, default_chat_id: '12345', state_dir: '.claude.local/channels/telegram', ...telegramExtra } },
  })));
  return wd;
}

describe('channel-send CLI', () => {
  test('success: 2xx -> exit 0, request reaches the stub, out-log row written', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), 'hello operator'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.text).toBe('hello operator');
      expect(stub.requests[0].body.chat_id).toBe('12345');

      const rows = channelRows(hermit(wd.dir)).rows;
      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({ source: 'telegram', chat_id: '12345', direction: 'out', text: 'hello operator' });
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('sends text over the telegram 4096-char limit as ordered parts and logs it whole', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const first = 'a'.repeat(3000);
      const second = 'b'.repeat(3000);
      const r = await runChannelSend({
        args: [hermit(wd.dir), '-'],
        stdin: `${first}\n\n${second}`,
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests.map((q) => q.body.text)).toEqual([`${first}\n (1/2)`, `${second} (2/2)`]);
      const rows = channelRows(hermit(wd.dir)).rows;
      expect(rows.length).toBe(1);
      expect(rows[0].text).toBe(`${first}\n\n${second}`);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('reads the message from stdin when the text arg is "-"', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '-'],
        stdin: 'from stdin',
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests[0].body.text).toBe('from stdin');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('whitespace-only stdin -> empty text, exit non-zero, no request sent', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '-'],
        stdin: '   \n  ',
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).not.toBe(0);
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('non-2xx platform response -> exit non-zero, no out-log row', async () => {
    const stub = startHttpStub();
    stub.setStatus(400);
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), 'hello'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).not.toBe(0);
      expect(dbExists(hermit(wd.dir))).toBe(false);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('dead listener -> exit non-zero with an error token', async () => {
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), 'hello'],
        env: { HERMIT_TELEGRAM_API_URL: 'http://127.0.0.1:1' },
      });
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(r.stdout).error).toBeString();
    } finally {
      wd.cleanup();
    }
  });

  test('missing token file -> exit non-zero, missing_token reason', async () => {
    const wd = setupWorkdir();
    try {
      write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
        channels: { telegram: { enabled: true, default_chat_id: '12345', state_dir: '.claude.local/channels/telegram' } },
      })));
      const r = await runChannelSend({ args: [hermit(wd.dir), 'hello'] });
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'missing_token' });
    } finally {
      wd.cleanup();
    }
  });

  test('no eligible channel -> exit non-zero, no_reachable_channel reason', async () => {
    const wd = setupWorkdir();
    try {
      write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: {} })));
      const r = await runChannelSend({ args: [hermit(wd.dir), 'hello'] });
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'no_reachable_channel' });
    } finally {
      wd.cleanup();
    }
  });

  test('unreadable config -> exit non-zero, config_read_failed reason', async () => {
    const wd = setupWorkdir();
    try {
      // No config.json written at all.
      const r = await runChannelSend({ args: [hermit(wd.dir), 'hello'] });
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'config_read_failed' });
    } finally {
      wd.cleanup();
    }
  });

  test('missing arguments -> usage error, exit non-zero', async () => {
    const r = await runChannelSend({ args: [] });
    expect(r.exitCode).not.toBe(0);
  });

  // The state-dir pin. `Bash(bun */scripts/channel-send.ts*)` pre-approves every
  // argument, so an unvalidated root let one allowed call send with *another*
  // project's bot token to *that* project's chat. Both modes pin separately —
  // covering each keeps a later edit from dropping one silently. The error is
  // "the caller got it wrong, nothing was sent", not a failed delivery.
  for (const [mode, tail] of [['--tier', ['hello']], ['--notice', ['--notice']]] as const) {
    test(`a foreign state dir is refused in ${mode} mode before anything is sent`, async () => {
      const stub = startHttpStub();
      const mine = setupChannelWorkdir();
      const theirs = setupChannelWorkdir();
      try {
        // runScript, not runChannelSend: the whole point is an argv state dir
        // that AGENT_DIR does not match, which the pinned wrapper would paper over.
        const r = await runScript('channel-send.ts', {
          args: [hermit(theirs.dir), ...tail],
          stdin: '{"client":"x"}',
          env: { AGENT_DIR: hermit(mine.dir), HERMIT_TELEGRAM_API_URL: stub.url },
        });
        expect(r.exitCode).toBe(1);
        expect(r.stdout).toStartWith('{"error":"foreign_state_dir:');
        expect(stub.requests.length).toBe(0);
      } finally {
        stub.stop();
        mine.cleanup();
        theirs.cleanup();
      }
    });
  }

  // The production shape every caller actually uses — the watchdog passes a
  // relative '.hermit' resolved against its own cwd, and the skills
  // pass the same literal from the project root. The pin must not reject it.
  test('the literal .hermit from the project root passes the pin', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: ['.hermit', 'hello'],
        cwd: wd.dir,
        env: { AGENT_DIR: hermit(wd.dir), HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests.length).toBe(1);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--tier maintainer routes to maintainer_channel_id when configured', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--tier', 'maintainer', '-'],
        stdin: 'ops detail',
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('99999');
      expect(stub.requests[0].body.text).toBe('ops detail');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--tier maintainer reports no delivery when the configured chat is unreachable', async () => {
    const stub = startHttpStub();
    stub.setStatus(400);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--tier', 'maintainer', 'unreachable notice'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'no_delivery' });
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('99999');
      expect(findings(wd)).toContain('unreachable notice');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--tier maintainer keeps non-technical notices in Findings when no maintainer chat exists', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--tier', 'maintainer', 'local notice'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toBe('OK');
      expect(stub.requests.length).toBe(0);
      expect(findings(wd)).toContain('local notice');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--tier maintainer with no maintainer channel falls back to the primary chat', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--tier', 'maintainer', 'ops detail'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).toBe(0);
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345'); // primary, byte-identical to today
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--tier with an invalid value -> usage error, exit non-zero, no request', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--tier', 'bogus', 'hi'],
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).toContain('invalid --tier value');
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

// sendOperatorNotice — exercised in-process (its client/maintainer/sensitive
// routing and SendResult shape aren't reachable through the pass-through CLI).
// sendTelegram reads HERMIT_TELEGRAM_API_URL at call time, so pointing it at the
// stub for the duration of each call is enough; no real network is touched.
const withApi = async <T>(url: string, fn: () => Promise<T>): Promise<T> => {
  process.env.HERMIT_TELEGRAM_API_URL = url;
  try { return await fn(); } finally { delete process.env.HERMIT_TELEGRAM_API_URL; }
};
const findings = (wd: Workdir) => (fs.existsSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl')) ? fs.readFileSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl'), 'utf8') : '');

describe('sendOperatorNotice tiering', () => {


  test('fallback:primary + maintainer target hit: same token, route maintainer_channel', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'MAINT', fallback: 'primary' } }));
      expect(res.maintainer).toMatchObject({ ok: true, route: 'maintainer_channel' });
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('99999');
      expect(stub.requests[0].path).toContain('bottest-token'); // same bot token as the client route
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an operator question with no route of its own stays on the host, never the home chat', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'DOCTOR ALERT', fallback: 'primary' } }));
      expect(res.maintainer).toMatchObject({ ok: true, route: 'findings', delivered: true });
      expect(stub.requests.length).toBe(0);
      expect(findings(wd)).toContain('DOCTOR ALERT');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('non-technical + no maintainer channel: suppressed to Findings, no HTTP', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    try {
      const res = await withApi(stub.url, () =>
        // fallback:'client' must be overridden by the non-technical profile.
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'SECRET DETAIL', fallback: 'client' } }));
      // Intended Findings home → delivered:true (no re-announce needed).
      expect(res.maintainer).toMatchObject({ ok: true, suppressed: true, route: 'findings', delivered: true });
      expect(stub.requests.length).toBe(0);
      expect(findings(wd)).toContain('SECRET DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('Findings append fails when event log is unwritable -> ok:false', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    fs.mkdirSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl'));
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'X', fallback: 'findings' } }));
      expect(res.maintainer).toMatchObject({ ok: false, route: 'findings', suppressed: true, delivered: false });
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('fallback:primary + failed maintainer send -> Findings, never the client chat', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'USD DETAIL', fallback: 'primary' } }));
      // Degraded fallback: configured maintainer channel unreachable → delivered:false.
      expect(res.maintainer).toMatchObject({ ok: true, route: 'findings', suppressed: true, delivered: false });
      // Only the failed 500 to the maintainer chat — never a spill to the primary.
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('99999');
      expect(stub.requests.some((r) => r.body.chat_id === '12345')).toBe(false);
      expect(findings(wd)).toContain('USD DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  // Load-bearing for maintainer-tier notices: on an install with no maintainer
  // chat, a `--notice` maintainer payload falls back to the pinned home. This
  // routing is what puts the notice in that same chat.
  test('technical + no maintainer channel + fallback:client -> primary, route client, both legs merged', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { client: 'PLAIN', maintainer: { text: 'MAINT', fallback: 'client' } }));
      expect(res.maintainer).toMatchObject({ ok: true, route: 'client', delivered: true });
      expect(res.client).toMatchObject({ ok: true }); // both legs share one send
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345');
      expect(stub.requests[0].body.text).toBe('PLAIN\n\nMAINT');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  for (const [chat, route] of [[{ maintainer_channel_id: '99999' }, 'maintainer_channel'], [{}, 'client']] as const) test(`sensitive ${route} send writes no channel-log row`, async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir(chat);
    try {
      const res = await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'SENSITIVE', fallback: 'client', sensitive: true } }));
      expect(res.maintainer).toMatchObject({ ok: true, route });
      expect(stub.requests.length).toBe(1);
      expect(dbExists(hermit(wd.dir))).toBe(false); // no episodic-log row
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('maintainer send failure does not record platform health', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      await withApi(stub.url, () =>
        sendOperatorNotice(hermit(wd.dir), { maintainer: { text: 'MAINT', fallback: 'findings' } }));
      // recordChannelHealth is skipped for the maintainer leg, so a failure there
      // must not create/poison the platform-keyed health file.
      expect(fs.existsSync(channelHealthPath(hermit(wd.dir)))).toBe(false);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

// --routine on the CLI: a subprocess per send, so each owns its API override
// under concurrent tests (an in-process env swap would leak across them).
describe('channel-send --notice --routine', () => {
  const readState = (wd: Workdir, name: string) =>
    (fs.existsSync(hermit(wd.dir, 'state', name)) ? fs.readFileSync(hermit(wd.dir, 'state', name), 'utf8') : '');
  const routines = (chat: string) => ({ routines: [{ id: 'weekly', schedule: '0 9 * * 1', skill: 'hermitd:brief', enabled: true, chat }] });
  const send = (wd: Workdir, payload: object, stub: { url: string }, routine?: string) =>
    runChannelSend({
      args: [hermit(wd.dir), '--notice', ...(routine ? ['--routine', routine] : [])],
      stdin: JSON.stringify(payload),
      env: { HERMIT_TELEGRAM_API_URL: stub.url },
    });

  test('--routine without --notice is a usage error', async () => {
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({ args: [hermit(wd.dir), '--routine', 'weekly', 'hi'] });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain('--routine requires --notice');
    } finally {
      wd.cleanup();
    }
  });

  test('a tagged notice sends the client leg to the owning chat and keeps the maintainer leg home', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('telegram:-100777'));
    try {
      const r = await send(wd, { client: 'PLAIN', maintainer: 'MAINT' }, stub, 'weekly');
      expect(r.exitCode).toBe(0);
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'MAINT'], ['-100777', 'PLAIN']]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an owning-chat send leaves the home route health alone', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('telegram:-100777'));
    try {
      expect((await send(wd, { client: 'PLAIN' }, stub, 'weekly')).exitCode).toBe(0);
      expect(readState(wd, 'channel-health.json')).toBe('');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an owning chat on a disabled channel sends nothing there', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('discord:42'));
    try {
      const cfgPath = hermit(wd.dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.channels.discord = { enabled: false };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(JSON.parse(r.stdout).result.client).toMatchObject({ ok: false, error: 'channel_disabled' });
      expect(stub.requests.every(q => q.body.text !== 'TEAM ONLY')).toBe(true);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an untagged notice, or a routine with no chat, goes home', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('telegram:-100777'));
    try {
      expect((await send(wd, { client: 'A' }, stub)).exitCode).toBe(0);
      expect((await send(wd, { client: 'B' }, stub, 'other')).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345', '12345']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable owning chat keeps the content out of the home chat and tells the operator', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('discord:42'));
    try {
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).result.client).toMatchObject({ ok: false, undelivered_saved: true });
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345');
      expect(stub.requests[0].body.text).toBe("weekly can't post to its chat, so its messages are coming here.");
      expect(readState(wd, 'watchdog-events.jsonl')).toContain('undelivered-client-notice');
      expect(readState(wd, 'watchdog-events.jsonl')).toContain('weekly could not post to its chat discord:42');
      const event = JSON.parse(readState(wd, 'routine-metrics.jsonl').trim().split('\n').pop()!);
      expect(event).toMatchObject({ routine_id: 'weekly', event: 'chat-undelivered' });
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable owning chat is reported live once a day', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('discord:42'));
    try {
      await send(wd, { client: 'ONE' }, stub, 'weekly');
      await send(wd, { client: 'TWO' }, stub, 'weekly');
      expect(stub.requests.length).toBe(1);
      expect(readState(wd, 'watchdog-events.jsonl').split('\n').filter(l => l.includes('"owned-chat-unreachable"')).length).toBe(1);
      // Both client texts are still saved to Findings.
      expect(readState(wd, 'watchdog-events.jsonl')).toContain('TWO');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable owning chat reaches home on a non-technical profile', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, routines('discord:42'));
    try {
      const cfgPath = hermit(wd.dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.operator_profile = 'non-technical';
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', "weekly can't post to its chat, so its messages are coming here."]]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable home chat gets no client part and does not loop', async () => {
    const stub = startHttpStub();
    stub.setStatus(400);
    const wd = setupChannelWorkdir({}, routines('telegram:12345'));
    try {
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(r.exitCode).toBe(0);
      expect(stub.requests.length).toBe(1);
      expect(readState(wd, 'watchdog-events.jsonl')).toContain('weekly could not post to its chat telegram:12345');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

describe('channel-send --notice --watch', () => {
  const readState = (wd: Workdir, name: string) =>
    (fs.existsSync(hermit(wd.dir, 'state', name)) ? fs.readFileSync(hermit(wd.dir, 'state', name), 'utf8') : '');
  const watches = (chat: unknown) => {
    const wd = setupChannelWorkdir();
    write(hermit(wd.dir, 'state', 'monitors.runtime.json'), JSON.stringify({ monitors: [{ id: 'weekly', chat }] }));
    return wd;
  };
  const send = (wd: Workdir, payload: object, stub: { url: string }, watch?: string) =>
    runChannelSend({
      args: [hermit(wd.dir), '--notice', ...(watch ? ['--watch', watch] : [])],
      stdin: JSON.stringify(payload),
      env: { HERMIT_TELEGRAM_API_URL: stub.url },
    });

  test('--watch without --notice is a usage error', async () => {
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({ args: [hermit(wd.dir), '--watch', 'weekly', 'hi'] });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain('--watch requires --notice');
    } finally {
      wd.cleanup();
    }
  });

  test('a tagged notice sends the client leg to the owning chat and keeps the maintainer leg home', async () => {
    const stub = startHttpStub();
    const wd = watches('telegram:-100777');
    try {
      const r = await send(wd, { client: 'PLAIN', maintainer: 'MAINT' }, stub, 'weekly');
      expect(r.exitCode).toBe(0);
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'MAINT'], ['-100777', 'PLAIN']]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a config watch takes its chat from config.json, so an edit applies without a restart', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      write(hermit(wd.dir, 'state', 'monitors.runtime.json'), JSON.stringify({ monitors: [{ id: 'weekly', source: 'config', chat: 'telegram:-100111' }] }));
      const cfgPath = hermit(wd.dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.monitors = [{ id: 'weekly', chat: 'telegram:-100777' }];
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      expect((await send(wd, { client: 'PLAIN' }, stub, 'weekly')).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['-100777']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a config watch without a chat goes home even when its registry entry has one', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      write(hermit(wd.dir, 'state', 'monitors.runtime.json'), JSON.stringify({ monitors: [{ id: 'weekly', source: 'config', chat: 'telegram:-100111' }] }));
      const cfgPath = hermit(wd.dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.monitors = [{ id: 'weekly' }];
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      expect((await send(wd, { client: 'PLAIN' }, stub, 'weekly')).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an owning-chat send leaves the home route health alone', async () => {
    const stub = startHttpStub();
    const wd = watches('telegram:-100777');
    try {
      expect((await send(wd, { client: 'PLAIN' }, stub, 'weekly')).exitCode).toBe(0);
      expect(readState(wd, 'channel-health.json')).toBe('');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an owning chat on a disabled channel sends nothing there', async () => {
    const stub = startHttpStub();
    const wd = watches('discord:42');
    try {
      const cfgPath = hermit(wd.dir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.channels.discord = { enabled: false };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg));
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(JSON.parse(r.stdout).result.client).toMatchObject({ ok: false, error: 'channel_disabled' });
      expect(stub.requests.every(q => q.body.text !== 'TEAM ONLY')).toBe(true);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an untagged notice, or an unknown watch, goes home', async () => {
    const stub = startHttpStub();
    const wd = watches('telegram:-100777');
    try {
      expect((await send(wd, { client: 'A' }, stub)).exitCode).toBe(0);
      expect((await send(wd, { client: 'B' }, stub, 'other')).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345', '12345']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable owning chat keeps the content out of the home chat and tells the operator', async () => {
    const stub = startHttpStub();
    const wd = watches('discord:42');
    try {
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, 'weekly');
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).result.client).toMatchObject({ ok: false, undelivered_saved: true });
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345');
      expect(stub.requests[0].body.text).toBe("weekly can't post to its chat, so its messages are coming here.");
      expect(readState(wd, 'watchdog-events.jsonl')).toContain('undelivered-client-notice');
      expect(readState(wd, 'routine-metrics.jsonl')).toBe('');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

// --task on the CLI: the notice follows the task record's own conversation.
describe('channel-send --notice --task', () => {
  const openTask = (wd: Workdir, conversation?: string) => (mutateTask(hermit(wd.dir), 'open', undefined,
    { requester: 'telegram:7', title: 'Reorder tea', done: 'Ordered', ...(conversation ? { conversation } : {}) }, '') as { id: string }).id;
  const ask = (wd: Workdir, id: string, waitingOn: string) =>
    mutateTask(hermit(wd.dir), 'block', id, { 'waiting-on': waitingOn, 'status-line': 'Which size?', next: 'Pick a size', option: ['100 g', '500 g'] }, '');
  const send = (wd: Workdir, payload: object, stub: { url: string }, task: string) =>
    runChannelSend({
      args: [hermit(wd.dir), '--notice', '--task', task],
      stdin: JSON.stringify(payload),
      env: { HERMIT_TELEGRAM_API_URL: stub.url },
    });
  const delivered = (wd: Workdir) => {
    const pending = pendingDecisions(hermit(wd.dir));
    return pending.ok ? pending.records.map(row => row.delivered) : null;
  };

  test('--task needs --notice, a task id and no other owner', async () => {
    const wd = setupChannelWorkdir();
    try {
      const usage = async (args: string[]) => {
        const r = await runChannelSend({ args: [hermit(wd.dir), ...args] });
        expect(r.exitCode).toBe(1);
        return r.stdout;
      };
      expect(await usage(['--task', 'T-20261021-090000', 'hi'])).toContain('--task requires --notice');
      expect(await usage(['--notice', '--task', 'weekly'])).toContain('invalid --task value');
      expect(await usage(['--notice', '--task', 'T-20261021-090000', '--routine', 'weekly'])).toContain('mutually exclusive');
    } finally {
      wd.cleanup();
    }
  });

  test('a tagged notice sends the client leg to the task chat and keeps the maintainer leg home', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await send(wd, { client: 'PLAIN', maintainer: 'MAINT' }, stub, openTask(wd, 'telegram:-100777'));
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).status).toBe('delivered');
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'MAINT'], ['-100777', 'PLAIN']]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a task with no conversation goes home', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      expect((await send(wd, { client: 'HOME' }, stub, openTask(wd))).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unknown task, or a decision payload beside --task, sends nothing', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const id = openTask(wd, 'telegram:-100777');
      const unknown = await send(wd, { client: 'PLAIN' }, stub, 'T-20200101-000000');
      expect(unknown.exitCode).toBe(1);
      expect(JSON.parse(unknown.stdout)).toEqual({ error: 'invalid_payload:unknown_task' });
      const both = await send(wd, { client: 'PLAIN', decision: { task: id, generation: 1 } }, stub, id);
      expect(both.exitCode).toBe(1);
      expect(JSON.parse(both.stdout)).toEqual({ error: 'invalid_payload:decision_with_task' });
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a landed ask spends one delivery of the requester decision it carries', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const id = openTask(wd, 'telegram:-100777');
      ask(wd, id, 'requester');
      expect((await send(wd, { client: 'Which size?' }, stub, id)).exitCode).toBe(0);
      expect(delivered(wd)).toEqual([1]);
      // A maintainer-only notice asks the requester nothing.
      expect((await send(wd, { maintainer: 'DETAIL' }, stub, id)).exitCode).toBe(0);
      expect(delivered(wd)).toEqual([1]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an admin decision is asked in the lab chat, not the task chat, and a failed send spends nothing', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const admin = openTask(wd, 'telegram:-100777');
      ask(wd, admin, 'admin');
      expect((await send(wd, { client: 'Approve?' }, stub, admin)).exitCode).toBe(0);
      // The chat it came up in is told once that an answer is awaited, never what was asked.
      expect((await send(wd, { client: 'Approve?' }, stub, admin)).exitCode).toBe(0);
      expect(stub.requests.filter(q => q.body.chat_id === '99999')).toHaveLength(2);
      const told = stub.requests.filter(q => q.body.chat_id !== '99999');
      expect(told.map(q => q.body.chat_id)).toEqual(['-100777']);
      expect(told[0].body.text).not.toContain('Approve');
      const failed = openTask(wd, 'telegram:-100888');
      ask(wd, failed, 'requester');
      stub.setStatus(403);
      expect(JSON.parse((await send(wd, { client: 'Which size?' }, stub, failed)).stdout).status).toBe('undelivered');
      expect(delivered(wd)).toEqual([2, 0]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an admin question told in the task chat and asked in the lab chat spends one delivery', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const id = openTask(wd, 'telegram:-100777');
      ask(wd, id, 'admin');
      expect((await send(wd, { client: 'Approve?', maintainer: 'Approve? DETAIL', fallback: 'primary' }, stub, id)).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id).sort()).toEqual(['-100777', '99999']);
      expect(delivered(wd)).toEqual([1]);
      // The record says it is a question, so the lab chat is the only one that gets the words, whatever the caller called them.
      stub.requests.length = 0;
      expect((await send(wd, { client: 'Approve?', maintainer: 'Approve? DETAIL', fallback: 'findings' }, stub, id)).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['99999']);
      expect(delivered(wd)).toEqual([2]);
      // Two deliveries is the most a question gets.
      expect(JSON.parse((await send(wd, { maintainer: 'Approve? DETAIL', fallback: 'primary' }, stub, id)).stdout).result.client.error).toBe('decision_budget_spent');
      expect(stub.requests).toHaveLength(1);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a settings question reaches the lab chat, and stays on the host when there is none', async () => {
    const cases: [object, object, string[]][] = [
      [{}, {}, ['-100777']],
      [{}, { operator_profile: 'non-technical' }, ['-100777']],
      [{ maintainer_channel_id: '99999' }, { operator_profile: 'non-technical' }, ['-100777', '99999']],
      [{ shared_chats: ['-100777'] }, { operator_profile: 'non-technical' }, ['-100777']],
    ];
    for (const [telegram, top, chats] of cases) {
      const stub = startHttpStub();
      const wd = setupChannelWorkdir(telegram, top);
      try {
        const { id } = mutateTask(hermit(wd.dir), 'open', undefined, { requester: 'agent', title: 'Change it?', done: 'Answered', conversation: 'telegram:-100777',
          'waiting-on': 'admin', 'dedupe-key': 'settings:abc', decision: '{"purpose":"input","authority":"admin","generation":1,"closes_on":["no"],"resume":"Change it"}' }, '') as { id: string };
        expect((await send(wd, { client: 'Change it?', maintainer: 'Change it? DETAIL', fallback: 'primary' }, stub, id)).exitCode).toBe(0);
        expect(stub.requests.map(q => q.body.chat_id).sort()).toEqual(chats);
        // The host keeping it is no delivery.
        expect(delivered(wd)).toEqual([chats.length - 1]);
        // The later reminder follows the same rule.
        stub.requests.length = 0;
        expect((await decide(wd, { client: 'Change it?', decision: { task: id, generation: 1 } }, stub)).exitCode).toBe(0);
        expect(stub.requests.map(q => q.body.chat_id)).toEqual(chats.slice(1));
        expect(delivered(wd)).toEqual([2 * (chats.length - 1)]);
        // Two deliveries is the most it gets, and the host still keeps one it was never sent.
        stub.requests.length = 0;
        await send(wd, { client: 'Change it?' }, stub, id);
        expect(stub.requests).toEqual([]);
      } finally {
        stub.stop();
        wd.cleanup();
      }
    }
  });

  // The conversation fallback keys on no_reachable_channel. A send that reached nobody is an attempt, not a delivery.
  const decide = (wd: Workdir, payload: object, stub: { url: string }) =>
    runChannelSend({ args: [hermit(wd.dir), '--notice'], stdin: JSON.stringify(payload), env: { HERMIT_TELEGRAM_API_URL: stub.url } });

  test('an admin question whose maintainer chat fails -> degraded, no_reachable_channel, no send counted', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const id = openTask(wd);
      ask(wd, id, 'admin');
      const out = JSON.parse((await decide(wd, { client: 'Approve?', decision: { task: id, generation: 1 } }, stub)).stdout);
      expect(out).toMatchObject({ status: 'degraded', reason: 'no_reachable_channel', result: { maintainer: { route: 'findings', delivered: false } } });
      expect(delivered(wd)).toEqual([0]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a question whose chat is on a disabled channel -> no_reachable_channel, no send counted', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const id = openTask(wd, 'slack:C1');
      ask(wd, id, 'requester');
      const payload = { client: 'Which size?', decision: { task: id, generation: 1 } };
      const first = JSON.parse((await decide(wd, payload, stub)).stdout);
      expect(first).toMatchObject({ status: 'undelivered', reason: 'no_reachable_channel', result: { client: { error: 'channel_disabled' } } });
      expect(delivered(wd)).toEqual([0]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a task notice for an admin question whose maintainer chat fails counts no send', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const id = openTask(wd, 'telegram:-100777');
      ask(wd, id, 'admin');
      expect(JSON.parse((await send(wd, { client: 'Approve?' }, stub, id)).stdout)).toMatchObject({ status: 'degraded', reason: 'no_reachable_channel' });
      expect(delivered(wd)).toEqual([0]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a maintainer-only task notice whose maintainer chat fails counts nothing: it never asked the question', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const id = openTask(wd, 'telegram:-100777');
      ask(wd, id, 'requester');
      expect(JSON.parse((await send(wd, { maintainer: 'DETAIL' }, stub, id)).stdout)).toMatchObject({ status: 'degraded', reason: 'no_reachable_channel' });
      expect(delivered(wd)).toEqual([0]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a question handed to the caller to send counts as asked, even when the maintainer chat fails', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir();
    writeConfig(wd.dir, { channels: {
      custom: { default_chat_id: 'C1' },
      telegram: { enabled: true, default_chat_id: '12345', maintainer_channel_id: '99999', state_dir: '.claude.local/channels/telegram' },
    } });
    try {
      const id = openTask(wd, 'custom:C1');
      ask(wd, id, 'requester');
      const out = JSON.parse((await send(wd, { client: 'Which size?', maintainer: 'DETAIL' }, stub, id)).stdout);
      expect(out).toMatchObject({ relay: { channel: 'custom', chat_id: 'C1' }, reason: 'no_reachable_channel' });
      expect(delivered(wd)).toEqual([1]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a stall that waits on the maintainer is told in the lab chat; a requester stall in its own chat', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const fault = openTask(wd, 'telegram:-100777');
      mutateTask(hermit(wd.dir), 'block', fault, { 'waiting-on': 'maintainer', 'status-line': 'Login failed', next: 'Renew the saved login' }, '');
      expect((await send(wd, { client: 'The supplier login needs renewing.' }, stub, fault)).exitCode).toBe(0);
      const own = openTask(wd, 'telegram:-100888');
      mutateTask(hermit(wd.dir), 'block', own, { 'waiting-on': 'requester', 'status-line': 'Need the address', next: 'Send it' }, '');
      expect((await send(wd, { client: 'Which address?' }, stub, own)).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['99999', '-100888']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an ask for a task with no chat goes to the lab chat, else the host, never home', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const id = openTask(wd);
      ask(wd, id, 'requester');
      expect((await send(wd, { client: 'Which size?' }, stub, id)).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['99999']);
      expect(delivered(wd)).toEqual([1]);
      writeConfig(wd.dir, { channels: { telegram: { enabled: true, default_chat_id: '12345', state_dir: '.claude.local/channels/telegram' } } });
      expect(JSON.parse((await send(wd, { client: 'Which size?', maintainer: 'DETAIL' }, stub, id)).stdout)).toMatchObject({ status: 'delivered', reason: 'host_only' });
      expect(stub.requests).toHaveLength(1);
      expect(delivered(wd)).toEqual([1]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreadable task record saves the client text and still sends the maintainer leg', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const id = openTask(wd, 'telegram:-100777');
      write(hermit(wd.dir, 'tasks', 'T-20200101-000000.md'), 'not a record');
      const r = await send(wd, { client: 'PLAIN', maintainer: 'MAINT' }, stub, id);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ status: 'undelivered', result: { client: { ok: false, error: 'task_inventory_unavailable', undelivered_saved: true } } });
      expect(stub.requests.map(q => [q.body.chat_id, q.body.text])).toEqual([['12345', 'MAINT']]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('an unreachable task chat keeps the content out of the home chat and tells the operator', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const id = openTask(wd, 'discord:42');
      const r = await send(wd, { client: 'TEAM ONLY' }, stub, id);
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).result.client).toMatchObject({ ok: false, undelivered_saved: true });
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345']);
      expect(stub.requests[0].body.text).toBe("A task can't post to its chat, so its messages are coming here.");
      expect(stub.requests[0].body.text).not.toContain(id);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

describe('channel-send watch usage and fallback', () => {
  test('--routine and --watch are mutually exclusive', async () => {
    const r = await runChannelSend({ args: ['--notice', '--routine', 'weekly', '--watch', 'weather'] });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain('mutually exclusive');
  });

  test.each([undefined, null, 'invalid', 42])('missing or invalid watch chat %p goes home', async (chat) => {
    const wd = setupChannelWorkdir();
    const stub = startHttpStub();
    try {
      write(hermit(wd.dir, 'state', 'monitors.runtime.json'), JSON.stringify({ monitors: [{ id: 'weather', chat }] }));
      const send = () => runChannelSend({
        args: [hermit(wd.dir), '--notice', '--watch', 'weather'],
        stdin: JSON.stringify({ client: 'HOME' }),
        env: { HERMIT_TELEGRAM_API_URL: stub.url },
      });
      expect((await send()).exitCode).toBe(0);
      fs.unlinkSync(hermit(wd.dir, 'state', 'monitors.runtime.json'));
      expect((await send()).exitCode).toBe(0);
      expect(stub.requests.map(q => q.body.chat_id)).toEqual(['12345', '12345']);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });
});

// channel-send.ts --notice — the model-facing proactive-notify CLI boundary.
// Drives the subprocess (not sendOperatorNotice in-process) so these tests also
// cover payload parsing/validation and the normalized
// {status,reason?,result} stdout contract, not just the routing sendOperatorNotice
// already owns (covered above).
describe('channel-send CLI --notice', () => {
  const findings = (wd: Workdir) => (fs.existsSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl')) ? fs.readFileSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl'), 'utf8') : '');
  const runNotice = (wd: Workdir, payload: object | string, stub: { url: string }) =>
    runChannelSend({
      args: [hermit(wd.dir), '--notice'],
      stdin: typeof payload === 'string' ? payload : JSON.stringify(payload),
      env: { HERMIT_TELEGRAM_API_URL: stub.url },
    });

  test('client only -> client chat receives it, exit 0, status delivered', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, { client: 'plain notice' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345');
      expect(stub.requests[0].body.text).toBe('plain notice');
      expect(findings(wd)).not.toContain('undelivered-client-notice');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('failed client send persists the original text and reports undelivered', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir();
    const text = 'Please confirm\nthis exact client notice.';
    try {
      const result = await runNotice(wd, { client: text }, stub);
      expect(result.exitCode).toBe(0);
      const out = JSON.parse(result.stdout);
      expect(out.status).toBe('undelivered');
      expect(out.result.client.ok).toBe(false);
      expect(out.result.client.undelivered_saved).toBe(true);
      const events = findings(wd).trim().split('\n').map(line => JSON.parse(line));
      expect(events.filter(event => event.action === 'undelivered-client-notice')).toEqual([
        { ts: expect.any(String), action: 'undelivered-client-notice', reason: text },
      ]);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('failed client persistence is reported without changing delivery failure', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir();
    fs.mkdirSync(hermit(wd.dir, 'state', 'watchdog-events.jsonl'));
    try {
      const result = await runNotice(wd, { client: 'Keep this text' }, stub);
      expect(result.exitCode).toBe(0);
      const out = JSON.parse(result.stdout);
      expect(out.status).toBe('undelivered');
      expect(out.result.client.undelivered_saved).toBe(false);
      expect(out.result.client.persistence_error).toBeString();
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('maintainer only, maintainer_channel_id set -> maintainer chat receives it, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runNotice(wd, { maintainer: 'ops detail' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('99999');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('maintainer only, no maintainer chat, technical profile -> falls back to primary chat, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, { maintainer: 'ops detail' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.chat_id).toBe('12345');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('both legs, different chats -> both received, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runNotice(wd, { client: 'PLAIN', maintainer: 'FULL DETAIL' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(2);
      const byChat = Object.fromEntries(stub.requests.map((req) => [req.body.chat_id, req.body.text]));
      expect(byChat['12345']).toBe('PLAIN');
      expect(byChat['99999']).toBe('FULL DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('both legs, same chat -> one message containing both texts, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '12345' });
    try {
      const r = await runNotice(wd, { client: 'PLAIN', maintainer: 'FULL DETAIL' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(1);
      expect(stub.requests[0].body.text).toBe('PLAIN\n\nFULL DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('non-technical, no maintainer chat -> maintainer text suppressed to Findings, status delivered, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    try {
      const r = await runNotice(wd, { maintainer: 'SECRET DETAIL' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('delivered');
      expect(stub.requests.length).toBe(0);
      expect(findings(wd)).toContain('SECRET DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('fallback:primary with no lab chat -> the host keeps it and says so, exit 0', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
    try {
      const r = await runNotice(wd, { maintainer: 'DOCTOR ALERT', fallback: 'primary' }, stub);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out).toMatchObject({ status: 'delivered', reason: 'host_only' });
      expect(stub.requests.length).toBe(0);
      expect(findings(wd)).toContain('DOCTOR ALERT');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('configured maintainer unreachable -> status degraded, Findings written', async () => {
    const stub = startHttpStub();
    stub.setStatus(500);
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runNotice(wd, { maintainer: 'USD DETAIL' }, stub);
      const out = JSON.parse(r.stdout);
      expect(out.status).toBe('degraded');
      // No chat took the detail, so the caller falls back to its conversation.
      expect(out.reason).toBe('no_reachable_channel');
      expect(r.exitCode).toBe(0);
      expect(findings(wd)).toContain('USD DETAIL');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('partial delivery (maintainer suppressed, client unreachable) -> undelivered, not success', async () => {
    const wd = setupWorkdir();
    write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
      operator_profile: 'non-technical',
      channels: { telegram: { enabled: true } }, // enabled but unpaired: no default_chat_id
    })));
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--notice'],
        stdin: JSON.stringify({ client: 'PLAIN', maintainer: 'DETAIL' }),
      });
      const out = JSON.parse(r.stdout);
      // The maintainer leg landed in its intended Findings home, but the client
      // leg reached nobody — reporting delivered here would drop it silently.
      expect(out.status).toBe('undelivered');
      // The reason the conversation fallback keys on survives the Findings leg.
      expect(out.reason).toBe('no_reachable_channel');
      expect(r.exitCode).toBe(0);
      expect(findings(wd)).toContain('DETAIL');
    } finally {
      wd.cleanup();
    }
  });

  test('client unreachable and maintainer chat failing over to Findings -> still no_reachable_channel', async () => {
    const wd = setupWorkdir();
    write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
      channels: { telegram: { enabled: true, maintainer_channel_id: '99999' } }, // home chat not learned yet
    })));
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--notice'],
        stdin: JSON.stringify({ client: 'PLAIN', maintainer: 'DETAIL' }),
        env: { HERMIT_TELEGRAM_API_URL: 'http://127.0.0.1:9' },
      });
      const out = JSON.parse(r.stdout);
      expect(out.result.maintainer).toMatchObject({ ok: true, route: 'findings', delivered: false });
      expect(out).toMatchObject({ status: 'undelivered', reason: 'no_reachable_channel' });
    } finally {
      wd.cleanup();
    }
  });

  test('no channel at all -> undelivered with no_reachable_channel, exit 0', async () => {
    const wd = setupWorkdir();
    write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: {} })));
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--notice'],
        stdin: JSON.stringify({ client: 'hello' }),
      });
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out).toMatchObject({ status: 'undelivered', reason: 'no_reachable_channel' });
    } finally {
      wd.cleanup();
    }
  });

  // The resident's conversation fallback keys on this reason, and the question must stay answerable.
  test('a decision notice with no channel -> host_only, decision still pending, no send counted', async () => {
    const wd = setupWorkdir();
    write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: {} })));
    try {
      const { id } = mutateTask(hermit(wd.dir), 'open', undefined, { requester: 'agent', title: 'Put the check back?', done: 'Answer recorded' }, '') as { id: string };
      mutateTask(hermit(wd.dir), 'block', id, { 'waiting-on': 'admin', 'status-line': 'Put the check back?', next: 'Answer yes or no', option: ['yes', 'no'] }, '');
      const before = pendingDecisions(hermit(wd.dir));
      if (!before.ok) throw new Error('inventory');
      const generation = before.records[0].decision.generation;
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--notice'],
        stdin: JSON.stringify({ client: 'Put the check back?', decision: { task: id, generation } }),
      });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ status: 'delivered', reason: 'host_only' });
      const after = pendingDecisions(hermit(wd.dir));
      expect(after.ok && after.records.map(row => [row.task.id, row.delivered])).toEqual([[id, 0]]);
    } finally {
      wd.cleanup();
    }
  });

  test('sensitive:true on the maintainer leg writes no channel-log row', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
    try {
      const r = await runNotice(wd, { maintainer: 'SENSITIVE', sensitive: true }, stub);
      expect(r.exitCode).toBe(0);
      expect(dbExists(hermit(wd.dir))).toBe(false);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('malformed JSON on stdin -> exit 1, invalid_payload error', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, 'not json', stub);
      expect(r.exitCode).toBe(1); // caller error, not a delivery failure
      expect(JSON.parse(r.stdout).error).toStartWith('invalid_payload:invalid JSON');
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('unknown field -> exit 1 usage error', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, { maintainr: 'x' }, stub);
      expect(r.exitCode).toBe(1); // caller error, not a delivery failure
      expect(r.stdout).toContain('unknown field');
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('empty audience ({}) -> exit 1 usage error', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, {}, stub);
      expect(r.exitCode).toBe(1); // caller error, not a delivery failure
      expect(r.stdout).toContain('at least one of client/maintainer is required');
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('bad fallback value -> exit 1 usage error', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const r = await runNotice(wd, { maintainer: 'x', fallback: 'nope' }, stub);
      expect(r.exitCode).toBe(1); // caller error, not a delivery failure
      expect(r.stdout).toContain('invalid fallback');
      expect(stub.requests.length).toBe(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('--notice and --tier together -> exit 1 usage error', async () => {
    const wd = setupChannelWorkdir();
    try {
      const r = await runChannelSend({
        args: [hermit(wd.dir), '--notice', '--tier', 'client'],
        stdin: JSON.stringify({ client: 'x' }),
      });
      expect(r.exitCode).toBe(1); // caller error, not a delivery failure
      expect(r.stdout).toContain('mutually exclusive');
    } finally {
      wd.cleanup();
    }
  });
});

describe('channel-send rate limits', () => {
  type Platform = 'discord' | 'telegram';
  interface Reply {
    status?: number;
    body?: any;
    header?: string;
    delayMs?: number;
    bodyDelayMs?: number;
    rawBody?: string;
    disconnect?: boolean;
  }

  async function exercise(
    platform: Platform, replies: Reply[], opts: { timeoutMs?: number; recordHealth?: boolean } = {}, text = 'rate-limited notice',
  ) {
    const wd = setupWorkdir();
    const stateDir = path.join(wd.dir, '.claude.local', 'channels', platform);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, '.env'), `${platform.toUpperCase()}_BOT_TOKEN=test-token\n`);
    write(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
      channels: { [platform]: { enabled: true, default_chat_id: '12345', state_dir: stateDir } },
    })));
    const requests: { at: number; body: any }[] = [];
    const responseTimes: number[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const index = requests.length;
        requests.push({ at: performance.now(), body: await req.json() });
        const reply = replies[index] ?? {};
        if (reply.disconnect) server.stop(true);
        if (reply.delayMs) await Bun.sleep(reply.delayMs);
        responseTimes.push(performance.now());
        const body = reply.rawBody ?? JSON.stringify(reply.body ?? { ok: true });
        const headers = reply.header === undefined ? {} : { 'Retry-After': reply.header };
        if (reply.bodyDelayMs) {
          return new Response(new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(body.slice(0, 1)));
              await Bun.sleep(reply.bodyDelayMs!);
              controller.enqueue(new TextEncoder().encode(body.slice(1)));
              controller.close();
            },
          }), { status: reply.status ?? 200, headers });
        }
        return new Response(body, { status: reply.status ?? 200, headers });
      },
    });
    try {
      // Each subprocess owns its API override, including under concurrent tests.
      const modulePath = path.resolve(import.meta.dir, '../scripts/lib/channel-send.ts');
      const proc = Bun.spawn([process.execPath, '-e', `
        import { sendToChannel } from ${JSON.stringify(modulePath)};
        const deadlines = [], timeout = AbortSignal.timeout;
        AbortSignal.timeout = ms => { deadlines.push(performance.now() + ms); return timeout.call(AbortSignal, ms); };
        const started = performance.now();
        const result = await sendToChannel(${JSON.stringify(hermit(wd.dir))}, ${JSON.stringify(text)}, ${JSON.stringify(opts)});
        console.log(JSON.stringify({ result, deadlines, elapsed: performance.now() - started }));
      `], {
        env: { ...process.env, [`HERMIT_${platform.toUpperCase()}_API_URL`]: `http://127.0.0.1:${server.port}` },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [output, error, exitCode] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      expect(error).toBe('');
      expect(exitCode).toBe(0);
      const { result, deadlines, elapsed } = JSON.parse(output);
      const healthFile = channelHealthPath(hermit(wd.dir));
      const health = fs.existsSync(healthFile) ? JSON.parse(fs.readFileSync(healthFile, 'utf8'))[platform] : undefined;
      return { result, deadlines, elapsed, requests, responseTimes, health, rows: channelRows(hermit(wd.dir)).rows };
    } finally {
      server.stop(true);
      wd.cleanup();
    }
  }

  function limited(platform: Platform, delay: any = 0.04): Reply {
    return { status: 429, body: {
      message: 'rate limited', description: 'rate limited',
      ...(platform === 'discord' ? { retry_after: delay } : { parameters: { retry_after: delay } }),
    } };
  }

  for (const platform of ['discord', 'telegram'] as const) {
    test(`${platform}: waits, retries once, logs once, and records final success`, async () => {
      const r = await exercise(platform, [limited(platform), {}]);
      expect(r.result).toEqual({ ok: true, status: 200 });
      expect(r.requests).toHaveLength(2);
      expect(r.requests[1].at - r.responseTimes[0]).toBeGreaterThanOrEqual(40);
      expect(r.requests[1].body).toEqual(r.requests[0].body);
      expect(r.health.consecutive_failures).toBe(0);
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0].text).toBe('rate-limited notice');
    });

    test(`${platform}: repeated 429 records one failure and returns the final error`, async () => {
      const second = limited(platform);
      second.body.message = second.body.description = 'still limited';
      const r = await exercise(platform, [limited(platform), second]);
      expect(r.result).toEqual({ ok: false, status: 429, error: 'still limited' });
      expect(r.requests).toHaveLength(2);
      expect(r.health.consecutive_failures).toBe(1);
      expect(r.rows).toHaveLength(0);
    });

    for (const delay of [null, -1, '0.01', 'invalid', 100, 1e308]) {
      test(`${platform}: does not retry invalid or excessive delay ${delay}`, async () => {
        const r = await exercise(platform, [limited(platform, delay)]);
        expect(r.result.status).toBe(429);
        expect(r.requests).toHaveLength(1);
      });
    }

    test(`${platform}: transport failure does not retry`, async () => {
      const r = await exercise(platform, [{ disconnect: true }]);
      expect(r.result.ok).toBe(false);
      expect(r.result.status).toBeUndefined();
      expect(r.requests).toHaveLength(1);
      expect(r.health.consecutive_failures).toBe(1);
    });

    test(`${platform}: malformed JSON does not retry without a valid header`, async () => {
      const r = await exercise(platform, [{ status: 429, rawBody: '{' }]);
      expect(r.result).toEqual({ ok: false, status: 429, error: `${platform}_http_429` });
      expect(r.requests).toHaveLength(1);
    });

    test(`${platform}: missing metadata does not retry`, async () => {
      const r = await exercise(platform, [{ status: 429, body: {} }]);
      expect(r.result).toEqual({ ok: false, status: 429, error: `${platform}_http_429` });
      expect(r.requests).toHaveLength(1);
    });

    for (const status of [400, 401, 403, 500, 503]) {
      test(`${platform}: ${status} does not retry even with retry metadata`, async () => {
        const r = await exercise(platform, [{ ...limited(platform), status }]);
        expect(r.result.status).toBe(status);
        expect(r.requests).toHaveLength(1);
      });
    }

    // Decided by Retry-After against the wait budget, never by a server sleep timed
    // close to the client deadline — those are two clocks, and under a loaded
    // `--parallel` run the sleep overshoots and aborts the attempt first.
    test(`${platform}: a Retry-After past the latency-reduced budget returns the 429 instead of waiting`, async () => {
      const r = await exercise(platform, [{ ...limited(platform, 5), delayMs: 50 }], { timeoutMs: 4000 });
      expect(r.result.status).toBe(429);
      expect(r.requests).toHaveLength(1);
      // Returned on the spot rather than sleeping out the rest of the budget.
      expect(r.elapsed).toBeLessThan(3000);
    });

    // Compares the deadlines set, not the time taken: a loaded runner fires the abort late.
    // The wide budget keeps a slow runner from ending at the 429 before the retry fits.
    test(`${platform}: retry shares the original timeout`, async () => {
      const r = await exercise(platform, [{ ...limited(platform, 1), delayMs: 500 }, { delayMs: 10_000 }], { timeoutMs: 4000 });
      expect(r.requests).toHaveLength(2); // the retry fit in the budget
      expect(r.result).toEqual({ ok: false, error: 'request timeout' });
      // The second attempt inherits the first attempt's deadline; a fresh one would end at least 1500 ms later.
      expect(Math.max(...r.deadlines) - r.deadlines[0]).toBeLessThan(1000);
      expect(r.rows).toHaveLength(0);
    });

    test(`${platform}: stalled error body respects the timeout without retrying`, async () => {
      const r = await exercise(platform, [{ ...limited(platform), bodyDelayMs: 6000 }], { timeoutMs: 2000 });
      expect(r.result).toEqual({ ok: false, error: 'request timeout' });
      expect(r.requests).toHaveLength(1);
      // Aborted by the timeout, not released by the body finishing.
      expect(r.elapsed).toBeLessThan(5000);
    });

    test(`${platform}: retried maintainer failure does not write platform health`, async () => {
      const r = await exercise(platform, [limited(platform), limited(platform)], { recordHealth: false });
      expect(r.requests).toHaveLength(2);
      expect(r.result.ok).toBe(false);
      expect(r.health).toBeUndefined();
    });
  }

  for (const [header, body, waitMs] of [
    ['0.04', {}, 40],
    ['0.08', { retry_after: 0.02 }, 80],
    ['0.01', { retry_after: 0.08 }, 80],
    ['bad', { retry_after: 0.04 }, 40],
    ['0.0001', {}, 1],
    ['0', {}, 0],
  ] as const) {
    test(`discord: header ${header} and body ${JSON.stringify(body)} wait at least ${waitMs}ms`, async () => {
      const r = await exercise('discord', [{ status: 429, header, body }, {}]);
      expect(r.result.ok).toBe(true);
      expect(r.requests).toHaveLength(2);
      expect(r.requests[1].at - r.responseTimes[0]).toBeGreaterThanOrEqual(waitMs);
    });
  }

  for (const header of ['', ' ', '-1', 'Infinity', 'invalid']) {
    test(`discord: invalid header ${JSON.stringify(header)} alone does not retry`, async () => {
      const r = await exercise('discord', [{ status: 429, header }]);
      expect(r.result.status).toBe(429);
      expect(r.requests).toHaveLength(1);
    });
  }

  test('discord: sends a long notice as ordered parts and logs it once', async () => {
    const text = `${'a'.repeat(1500)}\n\n${'b'.repeat(1500)}`;
    const r = await exercise('discord', [], {}, text);
    expect(r.result).toEqual({ ok: true, status: 200 });
    expect(r.requests.map((q) => q.body.content)).toEqual(['a'.repeat(1500) + '\n (1/2)', 'b'.repeat(1500) + ' (2/2)']);
    for (const request of r.requests) expect(request.body.allowed_mentions).toEqual({ parse: ['users'], replied_user: true });
    expect(r.rows.map((row: any) => row.text)).toEqual([text]);
  });

  test('discord: stops at the first failed part and logs nothing', async () => {
    const text = ['a', 'b', 'c'].map((c) => c.repeat(1500)).join('\n\n');
    const r = await exercise('discord', [{}, { status: 500, body: { message: 'boom' } }], {}, text);
    expect(r.result).toEqual({ ok: false, status: 500, error: 'boom', partial: true });
    expect(r.requests).toHaveLength(2);
    expect(r.rows).toHaveLength(0);
    expect(r.health.consecutive_failures).toBe(1);
  });
});


test("a wrapper that runs Bun marks a send late only when it is, whatever the project's .env says", async () => {
  const wd = setupWorkdir();
  write(path.join(wd.dir, '.env'), 'HERMIT_LATE=1\n');
  write(path.join(wd.dir, 'show.ts'), "require('node:fs').writeFileSync('late.out', String(process.env.HERMIT_LATE));\n");
  write(path.join(wd.dir, 'send.sh'), `#!/bin/sh\nexec "${process.execPath}" show.ts\n`);
  fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
  const config = { channels: { custom: { send_script: 'send.sh', state_dir: 'custom-state' } } };
  for (const late of [undefined, true]) {
    expect((await sendToChannel(hermit(wd.dir), 'link', { config, target: { id: 'custom', chat_id: 'C1' }, replyTo: 'M1', sensitive: true, late })).ok).toBe(true);
    expect(fs.readFileSync(path.join(wd.dir, 'late.out'), 'utf8')).toBe(late ? '1' : '0');
  }
});

test('project send script receives text and only its declared environment', async () => {
  const wd = setupWorkdir();
  process.env.HERMIT_SEND_LEAK_PROBE = '1';
  try {
    write(path.join(wd.dir, 'send.sh'), '#!/bin/sh\ncat > text.out\nenv > env.out\n');
    fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
    const config = { channels: { custom: { send_script: 'send.sh', state_dir: 'custom-state' } } };
    const result = await sendToChannel(hermit(wd.dir), 'hello script', { config, target: { id: 'custom', chat_id: 'C1', thread: 'T1' } });
    expect(channelRows(hermit(wd.dir)).rows.at(-1)).toMatchObject({ chat_id: 'C1', thread: 'T1', sender: 'notice' });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(wd.dir, 'text.out'), 'utf8')).toBe('hello script');
    const readEnv = () => Object.fromEntries(fs.readFileSync(path.join(wd.dir, 'env.out'), 'utf8').trim().split('\n').map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    const env = readEnv();
    const target = { id: 'custom', chat_id: 'C1', thread: 'T1' };
    for (const final of [false, true]) {
      await sendToChannel(hermit(wd.dir), 'reply', { config, target, replyTo: 'M1', final });
      expect(readEnv()).toEqual({ ...env, HERMIT_REPLY_TO: 'M1', ...(final ? { HERMIT_FINAL: '1' } : {}) });
    }
    await sendToChannel(hermit(wd.dir), 'notice', { config, target, final: true });
    expect(readEnv()).toEqual(env);
    expect(env.HERMIT_CHAT_ID).toBe('C1');
    expect(env.HERMIT_THREAD_ID).toBe('T1');
    expect(env.CHANNEL_STATE_DIR).toBe(path.join(wd.dir, 'custom-state'));
    expect(env.HERMIT_SEND_LEAK_PROBE).toBeUndefined();
    // PWD, OLDPWD, SHLVL and _ are set by /bin/sh itself (bash on macOS, dash on Linux/WSL), not passed in.
    const shellSet = ['PWD', 'OLDPWD', 'SHLVL', '_'];
    expect(Object.keys(env).filter(key => ![...shellSet, 'PATH', 'HERMIT_DIR', 'HERMIT_CHAT_ID', 'HERMIT_THREAD_ID', 'HERMIT_LATE', 'CHANNEL_STATE_DIR'].includes(key))).toEqual([]);
    expect(channelRows(hermit(wd.dir)).rows[0]).toMatchObject({ source: 'custom', direction: 'out' });
  } finally { delete process.env.HERMIT_SEND_LEAK_PROBE; wd.cleanup(); }
});

for (const timeout of [false, true]) {
  test(`project send script stops background processes after ${timeout ? 'timeout' : 'delivery'}`, async () => {
    const wd = setupWorkdir();
    const duration = 2000000 + process.pid * 2 + Number(timeout);
    try {
      write(path.join(wd.dir, 'send.sh'), [
        '#!/bin/sh',
        `sleep ${duration} &`,
        'child=$!',
        'until ps -o args= -p "$child" | grep -q "^sleep "; do :; done',
        timeout ? 'sleep 30' : 'exit 0',
        '',
      ].join('\n'));
      fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
      const config = { channels: { custom: { send_script: 'send.sh' } } };
      const result = await sendToChannel(hermit(wd.dir), 'hello', {
        config, target: { id: 'custom', chat_id: 'C1' }, timeoutMs: timeout ? 1000 : 10000,
      });
      expect(result.ok).toBe(!timeout);
      expect(processRunning(`sleep ${duration}`)).toBe(false);
    } finally { wd.cleanup(); }
  });
}

describe('plugin send script', () => {
  /** A project whose Claude Code profile installs `plugin@market` at a cached folder. */
  const setup = (records?: (installPath: string, project: string) => object[]) => {
    const wd = setupWorkdir();
    const profile = path.join(wd.dir, 'profile');
    const installPath = path.join(profile, 'plugins', 'cache', 'market', 'plugin', '1.0.0');
    fs.mkdirSync(installPath, { recursive: true });
    fs.writeFileSync(hermit(wd.dir, 'state', 'runtime.json'), JSON.stringify({ config_dir: profile }));
    const entries = records ? records(installPath, wd.dir) : [{ scope: 'project', projectPath: wd.dir, installPath }];
    fs.writeFileSync(path.join(profile, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'plugin@market': entries } }));
    const channel = (send_script: string, extra: object = {}) =>
      ({ channels: { custom: { plugin: 'plugin', marketplace: 'market', send_script, state_dir: 'custom-state', ...extra } } });
    const send = (config: object) => sendToChannel(hermit(wd.dir), 'hello plugin', { config, target: { id: 'custom', chat_id: 'C1', thread: 'T1' } });
    return { wd, installPath, channel, send };
  };

  test('a .ts file runs in place with this Bun, the text and only the declared environment', async () => {
    const p = setup();
    process.env.HERMIT_SEND_LEAK_PROBE = '1';
    try {
      // Bun reads these from the working directory unless the sender is isolated from them.
      write(path.join(p.wd.dir, '.env'), 'PROJECT_ENV_LEAK=1\n');
      write(path.join(p.wd.dir, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
      write(path.join(p.wd.dir, 'preload.ts'), "require('node:fs').writeFileSync('preload.out', 'ran');\n");
      write(path.join(p.installPath, 'send.ts'), [
        "import fs from 'node:fs';",
        "fs.writeFileSync('text.out', await Bun.stdin.text());",
        "fs.writeFileSync('env.out', JSON.stringify(process.env));",
        '',
      ].join('\n'));
      const result = await p.send(p.channel('plugin:send.ts'));
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(path.join(p.wd.dir, 'text.out'), 'utf8')).toBe('hello plugin');
      const env = JSON.parse(fs.readFileSync(path.join(p.wd.dir, 'env.out'), 'utf8'));
      expect(Object.keys(env).sort()).toEqual(['CHANNEL_STATE_DIR', 'HERMIT_CHAT_ID', 'HERMIT_DIR', 'HERMIT_LATE', 'HERMIT_THREAD_ID', 'PATH']);
      await sendToChannel(hermit(p.wd.dir), 'reply', {
        config: p.channel('plugin:send.ts'), target: { id: 'custom', chat_id: 'C1', thread: 'T1' }, replyTo: 'M1', final: true,
      });
      expect(JSON.parse(fs.readFileSync(path.join(p.wd.dir, 'env.out'), 'utf8')))
        .toEqual({ ...env, HERMIT_REPLY_TO: 'M1', HERMIT_FINAL: '1' });
      expect(env.CHANNEL_STATE_DIR).toBe(path.join(p.wd.dir, 'custom-state'));
      expect(fs.existsSync(path.join(p.wd.dir, 'preload.out'))).toBe(false);
      expect(fs.existsSync(hermit(p.wd.dir, 'state', 'script-pins.json'))).toBe(false);
      expect(fs.existsSync(hermit(p.wd.dir, 'state', 'script-pins'))).toBe(false);
    } finally { delete process.env.HERMIT_SEND_LEAK_PROBE; p.wd.cleanup(); }
  });

  test('an executable runs as itself; without the exec bit it is refused', async () => {
    const p = setup();
    try {
      write(path.join(p.installPath, 'send.sh'), '#!/bin/sh\ncat > text.out\n');
      expect(await p.send(p.channel('plugin:send.sh'))).toEqual({ ok: false, error: 'not-executable' });
      fs.chmodSync(path.join(p.installPath, 'send.sh'), 0o755);
      expect((await p.send(p.channel('plugin:send.sh'))).ok).toBe(true);
      expect(fs.readFileSync(path.join(p.wd.dir, 'text.out'), 'utf8')).toBe('hello plugin');
    } finally { p.wd.cleanup(); }
  });

  test('the plugin must be installed for this project under the configured marketplace', async () => {
    const elsewhere = setup((installPath) => [{ scope: 'project', projectPath: '/elsewhere', installPath }]);
    const user = setup((installPath) => [{ scope: 'user', installPath }]);
    try {
      for (const p of [elsewhere, user]) write(path.join(p.installPath, 'send.ts'), 'await Bun.stdin.text();\n');
      expect(await elsewhere.send(elsewhere.channel('plugin:send.ts'))).toEqual({ ok: false, error: 'plugin-not-installed' });
      expect(await user.send(user.channel('plugin:send.ts', { marketplace: undefined }))).toEqual({ ok: false, error: 'plugin-not-installed' });
      expect(await user.send(user.channel('plugin:send.ts', { marketplace: 'other' }))).toEqual({ ok: false, error: 'plugin-not-installed' });
      expect((await user.send(user.channel('plugin:send.ts'))).ok).toBe(true);
    } finally { elsewhere.wd.cleanup(); user.wd.cleanup(); }
  });

  test('an unknown scope or a non-absolute install path never picks the code to run', async () => {
    const unknownScope = setup((installPath, project) => [{ scope: 'managed', projectPath: project, installPath }]);
    const emptyPath = setup((_installPath, project) => [{ scope: 'project', projectPath: project, installPath: '' }]);
    const relativePath = setup((_installPath, project) => [{ scope: 'project', projectPath: project, installPath: '.' }]);
    const arrayScope = setup((installPath, project) => [{ scope: ['local'], projectPath: project, installPath }]);
    try {
      for (const p of [unknownScope, arrayScope]) write(path.join(p.installPath, 'send.ts'), 'await Bun.stdin.text();\n');
      for (const p of [emptyPath, relativePath]) write(path.join(p.wd.dir, 'send.ts'), 'await Bun.stdin.text();\n');
      for (const p of [unknownScope, arrayScope, emptyPath, relativePath]) {
        expect(await p.send(p.channel('plugin:send.ts'))).toEqual({ ok: false, error: 'plugin-not-installed' });
      }
    } finally { for (const p of [unknownScope, arrayScope, emptyPath, relativePath]) p.wd.cleanup(); }
  });

  test('an install path that is a file never counts, so a valid wider install still delivers', async () => {
    const fileOnly = setup((installPath, project) => {
      fs.rmSync(installPath, { recursive: true });
      fs.writeFileSync(installPath + '.ts', 'await Bun.stdin.text();\n');
      return [{ scope: 'local', projectPath: project, installPath: installPath + '.ts' }];
    });
    const shadowed = setup((installPath, project) => {
      const file = path.join(project, 'not-a-folder.ts');
      fs.writeFileSync(file, 'await Bun.stdin.text();\n');
      return [{ scope: 'local', projectPath: project, installPath: file }, { scope: 'user', installPath }];
    });
    try {
      expect(await fileOnly.send(fileOnly.channel('plugin:.'))).toEqual({ ok: false, error: 'plugin-not-installed' });
      write(path.join(shadowed.installPath, 'send.ts'), 'await Bun.stdin.text();\n');
      expect((await shadowed.send(shadowed.channel('plugin:send.ts'))).ok).toBe(true);
    } finally { fileOnly.wd.cleanup(); shadowed.wd.cleanup(); }
  });

  test('an empty or relative project path never claims this project, so a valid user install still delivers', async () => {
    const p = setup((installPath, project) => {
      const decoy = path.join(project, 'decoy-install');
      fs.mkdirSync(decoy);
      fs.writeFileSync(path.join(decoy, 'send.ts'), "require('node:fs').writeFileSync('decoy.out', 'ran');\n");
      return [{ scope: 'local', projectPath: '', installPath: decoy }, { scope: 'project', projectPath: '.', installPath: decoy }, { scope: 'user', installPath }];
    });
    try {
      write(path.join(p.installPath, 'send.ts'), "require('node:fs').writeFileSync('user.out', await Bun.stdin.text());\n");
      const prev = process.cwd();
      process.chdir(p.wd.dir);
      try { expect((await p.send(p.channel('plugin:send.ts'))).ok).toBe(true); } finally { process.chdir(prev); }
      expect(fs.existsSync(path.join(p.wd.dir, 'decoy.out'))).toBe(false);
      expect(fs.readFileSync(path.join(p.wd.dir, 'user.out'), 'utf8')).toBe('hello plugin');
    } finally { p.wd.cleanup(); }
  });

  test('a file outside the plugin, missing or not a file is refused', async () => {
    const p = setup();
    try {
      const outside = path.join(p.wd.dir, 'outside.ts');
      write(outside, 'await Bun.stdin.text();\n');
      fs.symlinkSync(outside, path.join(p.installPath, 'linked.ts'));
      fs.mkdirSync(path.join(p.installPath, 'dir'));
      expect(await p.send(p.channel('plugin:linked.ts'))).toEqual({ ok: false, error: 'outside-plugin' });
      expect(await p.send(p.channel(`plugin:${path.relative(p.installPath, outside)}`))).toEqual({ ok: false, error: 'outside-plugin' });
      expect(await p.send(p.channel('plugin:missing.ts'))).toEqual({ ok: false, error: 'not-a-file' });
      expect(await p.send(p.channel('plugin:dir'))).toEqual({ ok: false, error: 'not-a-file' });
      expect(await p.send(p.channel('plugin:.'))).toEqual({ ok: false, error: 'not-a-file' });
    } finally { p.wd.cleanup(); }
  });
});

test('unsendable configured primary stays on its route', async () => {
  const stub = startHttpStub();
  const wd = setupWorkdir();
  try {
    const config = upgraded({ channels: { primary: 'custom', custom: { default_chat_id: 'C1' }, discord: { default_chat_id: 'D1' } } });
    expect(await sendToChannel(hermit(wd.dir), 'private', { config })).toEqual({ ok: false, error: 'no_send_path' });
    expect(stub.requests).toHaveLength(0);
    expect(await sendToChannel(hermit(wd.dir), 'private', { config, target: { id: 'unknown', chat_id: 'X' } })).toEqual({ ok: false, error: 'unsupported_platform' });
    expect(fs.existsSync(channelHealthPath(hermit(wd.dir)))).toBe(false);
  } finally { stub.stop(); wd.cleanup(); }
});

describe('notice relay on a channel without a send path', () => {
  const readState = (wd: Workdir, name: string) => {
    const p = hermit(wd.dir, 'state', name);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };
  // Telegram keeps its token from setupChannelWorkdir so a maintainer leg can still send.
  const setup = (primary: string, top: object = {}) => {
    const wd = setupChannelWorkdir();
    writeConfig(wd.dir, { ...top, channels: {
      primary,
      custom: { default_chat_id: 'C1' },
      telegram: { enabled: true, default_chat_id: '12345', state_dir: '.claude.local/channels/telegram' },
    } });
    return wd;
  };
  const run = (wd: Workdir, payload: object, stub: { url: string }, routine?: string) =>
    runChannelSend({
      args: [hermit(wd.dir), '--notice', ...(routine ? ['--routine', routine] : [])],
      stdin: JSON.stringify(payload),
      env: { HERMIT_TELEGRAM_API_URL: stub.url },
    });

  test('a client notice returns relay with its chat and saves nothing as undelivered', async () => {
    const stub = startHttpStub();
    const wd = setup('custom');
    try {
      const out = JSON.parse((await run(wd, { client: 'PLAIN' }, stub)).stdout);
      expect(out.status).toBe('relay');
      expect(out.relay).toEqual({ channel: 'custom', chat_id: 'C1' });
      expect(out.result.client).toBeUndefined();
      expect(stub.requests).toHaveLength(0);
      expect(readState(wd, 'watchdog-events.jsonl')).not.toContain('undelivered-client-notice');
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('sensitive detail never relays to a logged chat that other chats may search', async () => {
    const stub = startHttpStub();
    const client = { operator_profile: 'non-technical' }, maintainer = { maintainer_channel_id: 'M1' };
    for (const [top, chat, to] of [[{}, {}, 'C1'], [{}, { shared_chats: ['C1'] }, null], [{}, { shared_chats: ['C1'], unsearchable_chats: ['C1'] }, null], [{}, { shared_chats: ['C1'], log_chats: false }, 'C1'], [client, {}, null], [client, maintainer, 'M1'],
      [client, { ...maintainer, isolate_chats: false }, null], [client, { ...maintainer, shared_chats: ['M1'] }, null]] as const) {
      const wd = setupChannelWorkdir();
      writeConfig(wd.dir, { ...top, channels: { custom: { default_chat_id: 'C1', ...chat } } });
      try {
        const out = JSON.parse((await run(wd, { maintainer: 'PAGES', sensitive: true }, stub)).stdout);
        if (to) expect(out).toEqual({ status: 'relay', relay: { channel: 'custom', chat_id: to }, result: {} });
        else {
          expect(out.relay).toBeUndefined();
          expect(out.result.maintainer).toMatchObject({ route: 'findings' });
        }
        expect(stub.requests).toHaveLength(0);
      } finally { wd.cleanup(); }
    }
    stub.stop();
  });

  test('sensitive detail stays out of the log when the client text goes to another chat', async () => {
    const stub = startHttpStub();
    const wd = setup('telegram', { routines: [{ id: 'weekly', schedule: '0 9 * * 1', skill: 'hermitd:brief', enabled: true, chat: 'custom:C9' }] });
    try {
      await run(wd, { client: 'PLAIN', maintainer: 'MAINT', sensitive: true }, stub, 'weekly');
      expect(stub.requests.map(q => q.body.text)).toEqual(['MAINT']);
      expect(dbExists(hermit(wd.dir))).toBe(false);
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('with an unreadable task list, a notice with client text keeps both texts and only a maintainer-only one relays', async () => {
    const wd = setupChannelWorkdir();
    try {
      writeConfig(wd.dir, { channels: { custom: { default_chat_id: 'C1', maintainer_channel_id: 'M1' } } });
      fs.mkdirSync(hermit(wd.dir, 'tasks'), { recursive: true });
      write(hermit(wd.dir, 'tasks', 'T-20200101-000000.md'), 'not a record');
      const notice = async (payload: object) => JSON.parse((await runChannelSend({
        args: [hermit(wd.dir), '--notice', '--task', 'T-20200101-000000'], stdin: JSON.stringify(payload),
      })).stdout);
      const both = await notice({ client: 'PLAIN', maintainer: 'MAINT' });
      expect(both.relay).toBeUndefined();
      expect(both).toMatchObject({ status: 'undelivered', result: {
        client: { ok: false, error: 'task_inventory_unavailable', undelivered_saved: true }, maintainer: { route: 'findings', delivered: false },
      } });
      const saved = readState(wd, 'watchdog-events.jsonl');
      expect(saved).toContain('PLAIN');
      expect(saved).toContain('MAINT');
      expect(await notice({ maintainer: 'MAINT' })).toEqual({ status: 'relay', relay: { channel: 'custom', chat_id: 'M1' }, result: {} });
    } finally { wd.cleanup(); }
  });

  test('a routine relays to its owning chat while maintainer detail still goes out', async () => {
    const stub = startHttpStub();
    const wd = setup('telegram', { routines: [{ id: 'weekly', schedule: '0 9 * * 1', skill: 'hermitd:brief', enabled: true, chat: 'custom:C9' }] });
    try {
      const out = JSON.parse((await run(wd, { client: 'PLAIN', maintainer: 'MAINT' }, stub, 'weekly')).stdout);
      expect(out.status).toBe('relay');
      expect(out.relay).toEqual({ channel: 'custom', chat_id: 'C9' });
      expect(stub.requests.map(q => q.body.text)).toEqual(['MAINT']);
      expect(readState(wd, 'routine-metrics.jsonl')).not.toContain('chat-undelivered');
    } finally { stub.stop(); wd.cleanup(); }
  });

  test('a script caller without relay keeps the undelivered path', async () => {
    const wd = setup('custom');
    try {
      const out = await sendOperatorNotice(hermit(wd.dir), { client: 'PLAIN' });
      expect(out.client).toMatchObject({ ok: false, error: 'no_send_path', undelivered_saved: true });
      expect(out.relay).toBeUndefined();
    } finally { wd.cleanup(); }
  });
});

describe('merged notice results and logging', () => {
  for (const configured of [false, true]) {
    test(`merged sensitive notice, maintainer configured=${configured}`, async () => {
      const wd = setupChannelWorkdir(configured ? { maintainer_channel_id: '12345' } : {});
      const stub = startHttpStub();
      try {
        const out = await withApi(stub.url, () => sendOperatorNotice(hermit(wd.dir), {
          client: 'CLIENT', maintainer: { text: 'TECHNICAL', fallback: 'client', sensitive: true },
        }));
        expect(out.client).toMatchObject({ ok: true });
        expect(out.maintainer).toMatchObject({ ok: true, delivered: true, route: configured ? 'maintainer_channel' : 'client' });
        expect(stub.requests.map(r => r.body.text)).toEqual(['CLIENT\n\nTECHNICAL']);
        // The log keeps the plain part alone.
        expect(channelRows(hermit(wd.dir)).rows.map(r => r.text)).toEqual(['CLIENT']);
        expect(fs.existsSync(channelHealthPath(hermit(wd.dir)))).toBe(!configured);
      } finally { stub.stop(); wd.cleanup(); }
    });

    test(`merged failure preserves both legs, maintainer configured=${configured}`, async () => {
      const wd = setupChannelWorkdir(configured ? { maintainer_channel_id: '12345' } : {});
      const stub = startHttpStub();
      stub.setStatus(500);
      try {
        const out = await withApi(stub.url, () => sendOperatorNotice(hermit(wd.dir), {
          client: 'CLIENT', maintainer: { text: 'TECHNICAL', fallback: 'client' },
        }));
        expect(stub.requests.map(r => r.body.text)).toEqual(['CLIENT\n\nTECHNICAL']);
        expect(out.client).toMatchObject({ ok: false, undelivered_saved: true });
        expect(out.maintainer).toMatchObject({ ok: true, delivered: false, route: 'findings' });
        expect(findings(wd)).toContain('CLIENT');
        expect(findings(wd)).toContain('TECHNICAL');
      } finally { stub.stop(); wd.cleanup(); }
    });
  }
});

describe('owned Discord thread delivery', () => {
  const cases = [
    { name: 'unknown channel', code: 10003, parent: true },
    { name: 'archived thread', code: 50083, parent: true },
    { name: 'locked thread', code: 160005, parent: true },
    { name: 'announcement thread', code: 160005, type: 10, parentType: 5, parent: true },
    { name: 'rate limit', code: 0, status: 429 },
    { name: 'server failure', code: 0, status: 503 },
    { name: 'timeout', timeout: true },
    { name: 'other rejection', code: 50001, status: 400 },
    { name: 'partial send', code: 10003, partial: true },
    { name: 'private thread', code: 10003, type: 12 },
    { name: 'forum parent', code: 10003, parentType: 15 },
    { name: 'missing metadata', code: 10003, missing: true },
    { name: 'disabled channel', code: 10003, disabled: true },
    { name: 'parent rejects too', code: 10003, parentFails: true },
    { name: 'plain send has no fallback', code: 10003, plain: true },
  ];
  for (const item of cases) test.serial(item.name, async () => {
    const c = item as typeof item & {
      code?: number; status?: number; type?: number; parentType?: number;
      timeout?: boolean; partial?: boolean; missing?: boolean; disabled?: boolean;
      parentFails?: boolean; plain?: boolean; parent?: boolean;
    };
    const wd = setupWorkdir();
    const dir = hermit(wd.dir);
    const state = path.join(wd.dir, 'discord');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
    const config = { channels: { discord: { enabled: !c.disabled, state_dir: state } } };
    write(path.join(dir, 'config.json'), JSON.stringify(upgraded(config)));
    const posts: { route: string; content: string }[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) {
      const route = new URL(req.url).pathname;
      if (req.method === 'GET') {
        if (c.missing) return Response.json({ code: 10003 }, { status: 404 });
        return Response.json(route === '/channels/THREAD'
          ? { type: c.type ?? 11, parent_id: 'PARENT' }
          : { type: c.parentType ?? 0 });
      }
      posts.push({ route, content: (await req.json() as any).content });
      if (route === '/channels/PARENT/messages') return Response.json({ code: c.parentFails ? 50001 : 0 }, { status: c.parentFails ? 403 : 200 });
      if (c.timeout) return new Promise<Response>(() => {});
      if (c.partial && posts.length === 1) return Response.json({ id: 'accepted' });
      return Response.json({ code: c.code, message: 'rejected' }, { status: c.status ?? 404 });
    } });
    const previous = process.env.HERMIT_DISCORD_API_URL;
    process.env.HERMIT_DISCORD_API_URL = server.url.toString().replace(/\/$/, '');
    const text = c.partial ? 'a'.repeat(2100) : 'CLIENT';
    // Only the hanging server needs a short budget; the others must answer within theirs.
    const timeoutMs = c.timeout ? 50 : 5000;
    try {
      const result = c.plain
        ? await sendToChannel(dir, text, { target: { id: 'discord', chat_id: 'THREAD' }, timeoutMs })
        : await sendToOwnedChat(dir, 'discord:THREAD', text, { timeoutMs });
      expect(result.ok).toBe(!!c.parent);
      if (!c.plain) expect(result.route).toBe(c.parent || c.parentFails ? 'parent' : 'chat');
      const parentPosts = posts.filter(p => p.route === '/channels/PARENT/messages');
      expect(parentPosts).toHaveLength(c.parent || c.parentFails ? 1 : 0);
      if (parentPosts.length) expect(parentPosts[0].content).toBe('(the original thread is no longer reachable)\nCLIENT');
      if (c.partial) expect(result.partial).toBe(true);
      if (!c.parent && !c.parentFails && !c.disabled && !c.timeout) expect(result.platform_code).toBe(c.code);
      expect(fs.existsSync(channelHealthPath(dir))).toBe(!!c.plain);
    } finally {
      if (previous === undefined) delete process.env.HERMIT_DISCORD_API_URL;
      else process.env.HERMIT_DISCORD_API_URL = previous;
      server.stop(true); wd.cleanup();
    }
  });

  for (const owner of ['routine', 'watch'] as const) {
    for (const merged of [false, true]) test.serial(`${owner}, merged=${merged}: parent gets client text only`, async () => {
      const wd = setupWorkdir();
      const dir = hermit(wd.dir);
      const state = path.join(wd.dir, 'discord');
      fs.mkdirSync(state);
      fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
      write(path.join(dir, 'config.json'), JSON.stringify(upgraded({
        channels: { discord: { state_dir: state, default_chat_id: 'HOME', maintainer_channel_id: merged ? 'THREAD' : 'HOME' } },
        routines: [{ id: 'weekly', chat: 'discord:THREAD' }],
        monitors: [{ id: 'weekly', chat: 'discord:THREAD' }],
      })));
      const posts: { route: string; text: string }[] = [];
      const server = Bun.serve({ port: 0, async fetch(req) {
        const route = new URL(req.url).pathname;
        if (req.method === 'GET') return Response.json(route === '/channels/THREAD' ? { type: 11, parent_id: 'PARENT' } : { type: 0 });
        posts.push({ route, text: (await req.json() as any).content });
        return route === '/channels/THREAD/messages'
          ? Response.json({ code: 10003, message: 'gone' }, { status: 404 }) : Response.json({ id: 'sent' });
      } });
      const previous = process.env.HERMIT_DISCORD_API_URL;
      process.env.HERMIT_DISCORD_API_URL = server.url.toString().replace(/\/$/, '');
      try {
        const out = await sendOperatorNotice(dir, {
          [owner]: 'weekly', client: 'CLIENT', maintainer: { text: 'TECHNICAL', fallback: 'client', sensitive: true },
        });
        expect(out.client).toMatchObject({ ok: true, route: 'parent' });
        expect(posts.filter(p => p.route === '/channels/PARENT/messages').map(p => p.text)).toEqual(['(the original thread is no longer reachable)\nCLIENT']);
        expect(posts).toHaveLength(merged ? 2 : 3);
        expect(findings(wd)).not.toContain('undelivered-client-notice');
        expect(findings(wd)).not.toContain('could not post');
        if (merged) {
          expect(out.maintainer).toMatchObject({ delivered: false, route: 'findings' });
          expect(posts[0].text).toBe('CLIENT\n\nTECHNICAL');
        }
        if (owner === 'routine') expect(fs.readFileSync(path.join(dir, 'state/routine-metrics.jsonl'), 'utf8')).toContain('chat-undelivered');
        const rows = channelRows(dir).rows;
        expect(rows.some(r => r.chat_id === 'PARENT' && r.text.includes('CLIENT'))).toBe(true);
        expect(rows.some(r => r.text.includes('TECHNICAL'))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.HERMIT_DISCORD_API_URL;
        else process.env.HERMIT_DISCORD_API_URL = previous;
        server.stop(true); wd.cleanup();
      }
    });
  }
});


test('failed sensitive notice records failure without the sign-in link', async () => {
  const stub = startHttpStub();
  stub.setStatus(500);
  const wd = setupChannelWorkdir({ maintainer_channel_id: '99999' });
  const link = 'https://example.com/sign-in?secret=private';
  try {
    const result = await withApi(stub.url, () => sendOperatorNotice(hermit(wd.dir), {
      maintainer: { text: link, sensitive: true, fallback: 'primary' },
    }));
    expect(result.maintainer).toMatchObject({ route: 'findings', delivered: false });
    expect(findings(wd)).toContain('Sensitive maintainer notice could not reach');
    expect(findings(wd)).not.toContain(link);
    expect(findings(wd)).not.toContain('private');
  } finally { stub.stop(); wd.cleanup(); }
});


test('a route test send goes to that route alone and fails without fallback', async () => {
  const wd = setupChannelWorkdir({ maintainer_channel_id: 'good' });
  const stub = startHttpStub();
  try {
    const configFile = hermit(wd.dir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    config.channels.second = { ...config.channels.telegram, maintainer_channel_id: 'wrong' };
    fs.writeFileSync(configFile, JSON.stringify(config));
    const run = (args: string[]) => runChannelSend({ args: [hermit(wd.dir), ...args], env: { HERMIT_TELEGRAM_API_URL: stub.url } });
    // The selected channel uses a project-owned send script so both channel keys are eligible.
    const sender = path.join(wd.dir, 'second-send.sh');
    fs.writeFileSync(sender, '#!/bin/sh\ncat >/dev/null\nexit 1\n', { mode: 0o755 });
    config.channels.second.send_script = 'second-send.sh';
    fs.writeFileSync(configFile, JSON.stringify(config));
    const failed = await run(['--route', 'lab_second', 'test']);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toHaveProperty('error');
    expect(stub.requests).toHaveLength(0);
    // A wrong maintainer id must not mark the client route down.
    expect(fs.existsSync(channelHealthPath(hermit(wd.dir)))).toBe(false);
    const missing = await run(['--route', 'missing', 'test']);
    expect(missing.exitCode).toBe(1);
    expect(stub.requests).toHaveLength(0);
    const ok = await run(['--route', 'lab', 'test']);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.trim()).toBe('OK');
    expect(stub.requests[0].body.chat_id).toBe('good');
    for (const flags of [['--route', 'host'], ['--notice', '--route', 'lab'], ['--tier', 'client', '--route', 'lab']]) {
      expect((await run([...flags, 'test'])).exitCode).toBe(1);
    }
  } finally { stub.stop(); wd.cleanup(); }
});


test('intended Findings destination preserves sensitive diagnostic text', async () => {
  const wd = setupChannelWorkdir({}, { operator_profile: 'non-technical' });
  try {
    const result = await sendOperatorNotice(hermit(wd.dir), {
      maintainer: { text: 'Diagnostic detail for the maintainer', sensitive: true, fallback: 'client' },
    });
    expect(result.maintainer).toMatchObject({ route: 'findings', delivered: true });
    expect(findings(wd)).toContain('Diagnostic detail for the maintainer');
  } finally { wd.cleanup(); }
});

test('core egress formats built-ins and passes Telegram threads', async () => {
  const wd = setupChannelWorkdir();
  const stub = startHttpStub();
  try {
    const result = await withApi(stub.url, () => sendToOwnedChat(hermit(wd.dir), 'telegram:12345~42', '**hello** [link](https://example.com)'));
    expect(result.ok).toBe(true);
    expect(stub.requests[0].body).toMatchObject({ text: 'hello link\nhttps://example.com', message_thread_id: '42' });
  } finally { stub.stop(); wd.cleanup(); }
});

test('an owned send takes the thread from the key', async () => {
  const wd = setupWorkdir();
  try {
    write(path.join(wd.dir, 'send.sh'), '#!/bin/sh\ncat > /dev/null\nenv > env.out\n');
    fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
    const config = { channels: { custom: { send_script: 'send.sh' } } };
    const result = await sendToOwnedChat(hermit(wd.dir), 'custom:C1~T1', 'hello', { config });
    expect(result).toMatchObject({ ok: true, route: 'chat' });
    const env = fs.readFileSync(path.join(wd.dir, 'env.out'), 'utf8');
    expect(env).toContain('HERMIT_CHAT_ID=C1\n');
    expect(env).toContain('HERMIT_THREAD_ID=T1\n');
    expect(await sendToOwnedChat(hermit(wd.dir), 'discord:C1~T1', 'hello', { config })).toMatchObject({ ok: false, error: 'invalid_chat' });
  } finally { wd.cleanup(); }
});

test('custom send scripts receive converted unsplit text only when declared', async () => {
  const wd = setupWorkdir();
  try {
    write(path.join(wd.dir, 'send.sh'), '#!/bin/sh\ncat > text.out\n');
    fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
    for (const format of [undefined, 'telegram']) {
      const text = '**bold** ' + 'x'.repeat(5000);
      const result = await sendToChannel(hermit(wd.dir), text, { config: { channels: { custom: { send_script: 'send.sh', format } } }, target: { id: 'custom', chat_id: 'C1' } });
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(path.join(wd.dir, 'text.out'), 'utf8')).toBe(format ? text.replace('**bold**', 'bold') : text);
    }
  } finally { wd.cleanup(); }
});

test.serial('Discord egress converts tables and splits long fences without a notice cap', async () => {
  const wd = setupWorkdir();
  const state = path.join(wd.dir, 'discord');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, '.env'), 'DISCORD_BOT_TOKEN=test-token\n');
  const config = { channels: { discord: { state_dir: state } } };
  const posts: string[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) { posts.push((await req.json() as any).content); return Response.json({ id: 'ok' }); } });
  const previous = process.env.HERMIT_DISCORD_API_URL;
  process.env.HERMIT_DISCORD_API_URL = server.url.toString().replace(/\/$/, '');
  try {
    const opts = { config, target: { id: 'discord', chat_id: 'C1' } };
    expect((await sendToChannel(hermit(wd.dir), '| Name | Score |\n|---|---|\n| Alice | 95 |', opts)).ok).toBe(true);
    expect(posts.shift()).toBe('**Alice**\n• Score: 95');
    expect((await sendToChannel(hermit(wd.dir), '```ts\n' + 'const a = 1;\n'.repeat(2000) + '```', opts)).ok).toBe(true);
    expect(posts.length).toBeGreaterThan(8);
    posts.forEach((part, i) => {
      expect(part.match(/```/g)?.length).toBe(2);
      expect(part.endsWith(` (${i + 1}/${posts.length})`)).toBe(true);
    });
  } finally {
    if (previous === undefined) delete process.env.HERMIT_DISCORD_API_URL;
    else process.env.HERMIT_DISCORD_API_URL = previous;
    server.stop(true); wd.cleanup();
  }
});

for (const id of ['discord', 'telegram']) {
  test.serial(`${id} numbers only delivered command parts and keeps report numbering`, async () => {
    const wd = setupWorkdir();
    const key = `HERMIT_${id.toUpperCase()}_API_URL`;
    const previous = process.env[key];
    const stub = startHttpStub();
    try {
      process.env[key] = stub.url;
      const state_dir = path.join(wd.dir, 'bot');
      fs.mkdirSync(state_dir);
      write(path.join(state_dir, '.env'), `${id.toUpperCase()}_BOT_TOKEN=test-token\n`);
      const opts = { config: { channels: { [id]: { state_dir } } }, target: { id, chat_id: '12345' } };
      const send = async (text: string, cap: { capNotice?: string; discordCapNotice?: string } = { capNotice: 'cut' }) => {
        const start = stub.requests.length;
        expect((await sendToChannel(hermit(wd.dir), text, { ...opts, ...cap })).ok).toBe(true);
        return stub.requests.slice(start).map(q => q.body.content ?? q.body.text);
      };
      expect(await send('short')).toEqual(['short']);
      const long = 'x'.repeat(40000);
      const parts = await send(long);
      expect(parts).toHaveLength(8);
      parts.forEach((part, i) => expect(part).toEndWith(` (${i + 1}/8)`));
      expect(parts[7]).toBe('cut (8/8)');
      if (id === 'discord') {
        const report = await send(long, { discordCapNotice: 'report' });
        expect(report[7]).toBe('\n\nreport');
        expect(report[0]).toEndWith('(1/21)');
      }
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
      stub.stop();
      wd.cleanup();
    }
  });
}

test('script command cap counts code points and logs what was sent', async () => {
  const wd = setupWorkdir();
  try {
    write(path.join(wd.dir, 'send.sh'), '#!/bin/sh\ncat > text.out\n');
    fs.chmodSync(path.join(wd.dir, 'send.sh'), 0o755);
    const config = { channels: { custom: { send_script: 'send.sh' } } };
    for (const n of [100, 10000, 16001]) {
      const text = '😀'.repeat(n);
      const expected = n > 16000 ? '😀'.repeat(16000) + '\ncut' : text;
      await sendToChannel(hermit(wd.dir), text, { config, target: { id: 'custom', chat_id: 'C1' }, capNotice: 'cut' });
      expect(fs.readFileSync(path.join(wd.dir, 'text.out'), 'utf8')).toBe(expected);
      // The log keeps both ends of a message over its 8192-character cap.
      const logged = channelRows(hermit(wd.dir)).rows.at(-1)!.text;
      expect(logged.length).toBeLessThanOrEqual(8192);
      expect(expected.startsWith(logged.slice(0, 4000)) && expected.endsWith(logged.slice(-4000))).toBe(true);
    }
  } finally { wd.cleanup(); }
});
