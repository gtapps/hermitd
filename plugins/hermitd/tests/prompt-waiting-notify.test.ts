// Contract tests for scripts/prompt-waiting-notify.ts, the Notification hook the
// resident's launch overlay registers for `permission_prompt`. Exercised as a
// subprocess (stdin in, exit code and stub requests out); every case exits 0.

import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { startHttpStub } from './helpers/http-stub';
import { claimNotice, waitingStep } from '../scripts/prompt-waiting-notify';
import { upgraded } from './helpers/access';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);
const readFindings = (dir: string) => {
  const file = hermit(dir, 'state', 'watchdog-events.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

function setupChannelWorkdir(configExtra: object = {}, allowFrom: string[] = []): Workdir {
  const wd = setupWorkdir();
  const stateDir = path.join(wd.dir, '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  fs.writeFileSync(path.join(stateDir, 'access.json'), JSON.stringify({ dmPolicy: 'pairing', allowFrom }));
  fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
    always_on: true,
    ...configExtra,
    channels: {
      primary: 'telegram',
      telegram: { enabled: true, default_chat_id: '12345', allowed_users: ['u1'], state_dir: '.claude.local/channels/telegram' },
    },
  })));
  return wd;
}

function writeTranscript(dir: string, lines: object[]): string {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

const toolUse = (id: string, name: string, input: object) =>
  ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string) =>
  ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

const PAYLOAD = {
  session_id: 's1',
  hook_event_name: 'Notification',
  message: 'Claude needs your permission',
  notification_type: 'permission_prompt',
};

const run = (payload: object, dir: string, stubUrl: string, env: Record<string, string> = {}) =>
  runScript('prompt-waiting-notify.ts', {
    stdin: JSON.stringify(payload),
    cwd: dir,
    env: { HERMIT_MANAGED: '1', HERMIT_TELEGRAM_API_URL: stubUrl, ...env },
  });

describe('prompt-waiting-notify', () => {
  test('a waiting prompt sends one notice naming the step but not the command', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      const transcript = writeTranscript(wd.dir, [
        toolUse('t1', 'Read', { file_path: '/x' }), toolResult('t1'),
        toolUse('t2', 'Bash', { command: 'rm -f "$O/secret.zip"', description: 'Build upload zips' }),
      ]);
      const r = await run({ ...PAYLOAD, transcript_path: transcript }, wd.dir, stub.url);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe('');
      expect(stub.requests).toHaveLength(1);
      const text = stub.requests[0].body.text;
      expect(text).toContain('If a chat shows the request, answer it there');
      expect(text).not.toContain("can't answer");
      expect(text).toContain('Bash: Build upload zips');
      expect(text).not.toContain('secret.zip');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('with a paired approver the relayed prompt is the only message', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir({}, ['u1']);
    try {
      await run(PAYLOAD, wd.dir, stub.url);
      expect(stub.requests).toHaveLength(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a channel without an access.json gets a notice that does not rule chat out', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      fs.rmSync(path.join(wd.dir, '.claude.local', 'channels', 'telegram', 'access.json'));
      await run(PAYLOAD, wd.dir, stub.url);
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0].body.text).toContain('If a chat shows the request, answer it there');
      expect(stub.requests[0].body.text).not.toContain("can't answer");
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a second notification inside the window stays quiet', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      await run(PAYLOAD, wd.dir, stub.url);
      await run(PAYLOAD, wd.dir, stub.url);
      expect(stub.requests).toHaveLength(1);
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('sends nothing for other notification types, unmanaged sessions, a disabled notice or a guest', async () => {
    const stub = startHttpStub();
    const wd = setupChannelWorkdir();
    try {
      await run({ ...PAYLOAD, notification_type: 'idle_prompt' }, wd.dir, stub.url);
      await run(PAYLOAD, wd.dir, stub.url, { HERMIT_MANAGED: '' });
      const { markGuest } = await import('../scripts/lib/guest-marker');
      markGuest(hermit(wd.dir, 'state'), 's1');
      await run(PAYLOAD, wd.dir, stub.url);
      expect(stub.requests).toHaveLength(0);
    } finally {
      stub.stop();
      wd.cleanup();
    }
    const stub2 = startHttpStub();
    const off = setupChannelWorkdir({ notices: { prompt_waiting: false } });
    try {
      await run(PAYLOAD, off.dir, stub2.url);
      expect(stub2.requests).toHaveLength(0);
    } finally {
      stub2.stop();
      off.cleanup();
    }
  });

  test('with no reachable channel the notice lands in Findings', async () => {
    const stub = startHttpStub();
    const wd = setupWorkdir();
    try {
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ always_on: true })));
      const r = await run(PAYLOAD, wd.dir, stub.url);
      expect(r.exitCode).toBe(0);
      expect(stub.requests).toHaveLength(0);
      expect(readFindings(wd.dir)).toContain('waiting');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('a primary chat with no send path puts the notice in Findings', async () => {
    const stub = startHttpStub();
    const wd = setupWorkdir();
    try {
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
      always_on: true, channels: { primary: 'custom', custom: { enabled: true, default_chat_id: 'C1' } },
    })));
      const r = await run(PAYLOAD, wd.dir, stub.url);
      expect(r.exitCode).toBe(0);
      expect(stub.requests).toHaveLength(0);
      expect(readFindings(wd.dir)).toContain('waiting');
    } finally {
      stub.stop();
      wd.cleanup();
    }
  });

  test('malformed stdin exits 0 quietly', async () => {
    const wd = setupChannelWorkdir();
    try {
      const r = await runScript('prompt-waiting-notify.ts', { stdin: 'not json', cwd: wd.dir, env: { HERMIT_MANAGED: '1' } });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe('');
    } finally {
      wd.cleanup();
    }
  });
});

describe('waitingStep', () => {
  test('returns null once every tool call has a result, or with no transcript', () => {
    const wd = setupWorkdir();
    try {
      expect(waitingStep(writeTranscript(wd.dir, [toolUse('a', 'Bash', { command: 'ls' }), toolResult('a')]))).toBeNull();
      expect(waitingStep(path.join(wd.dir, 'missing.jsonl'))).toBeNull();
      expect(waitingStep(undefined)).toBeNull();
    } finally {
      wd.cleanup();
    }
  });

  test('names a pending call without a description by its tool alone', () => {
    const wd = setupWorkdir();
    try {
      expect(waitingStep(writeTranscript(wd.dir, [toolUse('a', 'Write', { file_path: '/etc/x', content: 'y' })]))).toBe('Write');
    } finally {
      wd.cleanup();
    }
  });
});

describe('claimNotice', () => {
  test('claims once per window and again after it', () => {
    const wd = setupWorkdir();
    try {
      const dir = path.join(wd.dir, '.hermit');
      const now = Date.parse('2026-12-14T00:00:00Z');
      expect(claimNotice(dir, now)).toBe(true);
      expect(claimNotice(dir, now + 30_000)).toBe(false);
      expect(claimNotice(dir, now + 61_000)).toBe(true);
    } finally {
      wd.cleanup();
    }
  });
});
