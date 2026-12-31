// Contract tests for scripts/user-prompt-pipeline.ts — the single UserPromptSubmit
// process — covering the two things the seven-hook shape could not express.
//
// 1. Shutdown is terminal. While a shutdown is pending, no later stage runs: not
//    status (which used to send and block on its own after a FAILED shutdown send,
//    discarding the shutdown relay instruction), not pause/resume, not a harness
//    command. Each of those was reachable by construction before, because no hook
//    could see what another had already done.
// 2. One disposition per prompt. A block prints the decision JSON alone — mixed
//    context text alongside it does not parse as a decision and the block is lost.
//
// Driven as a subprocess against a local HTTP stub, mirroring shutdown-gate.test.ts
// and channel-status-responder.test.ts.

import { afterAll, describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { writeRegistryEntry } from './helpers/registry-fixture';
import { runScript } from './helpers/run';
import { setupWorkdir, type Workdir } from './helpers/workdir';
import { seedTask, markAsked } from './helpers/tasks';
import { readTasks, encodeTask, mutateTask } from '../scripts/lib/tasks';
import { assistantEntry } from './helpers/transcript';
import { markGuest } from '../scripts/lib/guest-marker';
import { commandAction } from '../scripts/lib/access';
import { envelopeSender } from '../scripts/lib/chat-commands';
import { run as conversationStage } from '../scripts/lib/prompt-stages/conversation';
import { run as cloudReportStage } from '../scripts/lib/prompt-stages/helper-report';
import { run as idleNoticeStage } from '../scripts/lib/prompt-stages/idle-notice';
import { reportKey } from '../scripts/lib/cloud-bindings';
import { parseChannelEnvelope } from '../scripts/lib/channel-envelope';
import { startHttpStub } from './helpers/http-stub';
import { rows as channelRows, inboundSince, prune } from '../scripts/lib/channel-log';
import { historyFor, reconcileChannels } from '../scripts/lib/channel-recovery';
import { runPromptPipeline } from '../scripts/user-prompt-pipeline';
import { upgraded } from './helpers/access';

const hermit = (dir: string, ...p: string[]) => path.join(dir, '.hermit', ...p);

// In-process pipeline run, the hook's stdout captured: for cases with no channel send
// or plugin-root override. Hook stdin handling stays on spawned runs.
async function pipe(opts: { stdin: string; cwd: string; env?: { AGENT_DIR?: string } }) {
  let stdout = '';
  await runPromptPipeline(opts.stdin, false, { dir: opts.env?.AGENT_DIR ?? path.join(opts.cwd, '.hermit'), write: (text) => { stdout += text; } });
  return { exitCode: 0, stdout, stderr: '' };
}

const workdirs: Workdir[] = [];
afterAll(() => {
  for (const wd of workdirs.splice(0)) wd.cleanup();
});

function trackedWorkdir(): Workdir {
  const wd = setupWorkdir();
  workdirs.push(wd);
  return wd;
}

describe('an eval case', () => {
  const blocked = async (env: Record<string, string>, source: string, id: string) => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify({ channels: { evalchannel: { allowed_users: ['member-1'] }, 'old': { enabled: false } } }));
    const r = await runScript('user-prompt-pipeline.ts', { cwd: wd.dir, env: { HERMIT_MANAGED: '', HERMIT_RESIDENT: '', CLAUDE_JOB_DIR: '', EVAL_HERMIT_RESIDENT: '', ...env },
      stdin: JSON.stringify({ prompt: `<channel source="${source}" chat_id="c" user_id="${id}">hi</channel>` }) });
    return r.stdout.includes('Eval case: the settings admit no');
  };
  test('a person or channel the settings do not have stops the case, and only in an eval run', async () => {
    const run = { EVAL_HERMIT_RESIDENT: '1' };
    expect(await Promise.all([blocked(run, 'evalchannel', 'member-1'), blocked(run, 'evalchannel', 'membr-1'), blocked(run, 'evalchanel', 'member-1'), blocked(run, 'old', 'member-1'),
      blocked(run, 'plugin:evalchannel:evalchannel', 'member-1'), blocked(run, 'plugin:evalchannel:evalchannel', 'membr-1'), blocked(run, 'plugin:old:old', 'member-1'),
      blocked({}, 'evalchannel', 'membr-1'), blocked({ ...run, HERMIT_RESIDENT: '1' }, 'evalchannel', 'membr-1')])).toEqual([false, true, true, true, false, true, true, false, false]);
  });
});

describe('cloud helper report intake', () => {
  const task = 'T-20261122-120000';
  const sender = 'bridge:session_Test123';
  const report = `TASK_REPORT ${task} result\nPrivate report body.`;
  const wrap = (from: string, text: string) =>
    `<cross-session-message from="${from}" from-name="helper" from-mode="auto">\n${text}`;

  function binding(wd: Workdir, ingested: string[] = []) {
    fs.writeFileSync(hermit(wd.dir, 'state', 'cloud-sessions.json'), JSON.stringify([{
      session_id: 'session_Test123', task, helper: 'LaptopHelper', environment: 'laptop',
      started_at: '2026-11-22T12:00:00Z', ingested,
    }]));
  }

  test('matches only a bound outer bridge sender and a valid header for its task', () => {
    const wd = trackedWorkdir();
    binding(wd);
    const dir = hermit(wd.dir);
    const calls: string[][] = [];
    const dispatch = (...args: string[]) => { calls.push(args); };
    const runStage = (prompt: string) => cloudReportStage({
      dir, prompt, promptId: 'first', envelope: null, transcriptPath: null,
      config: () => null, sender: async () => null, runtime: () => null,
    }, dispatch);
    for (const prompt of [
      'Plain operator prompt',
      wrap('bridge:session_Unknown', report),
      wrap('uds:session_Test123', report),
      wrap('uds:session_Test123', wrap(sender, report)),
      wrap(sender, report.replace(task, 'T-20261122-120001')),
      wrap(sender, report.replace('result', 'unknown')),
      wrap(sender, '\n' + report),
    ]) expect(runStage(prompt)).toBeUndefined();
    expect(calls).toEqual([]);
    expect(runStage(wrap(sender, report))).toEqual({ block: 'Cloud helper report intercepted' });
    expect(calls).toEqual([[dir, sender, report]]);
    binding(wd, [reportKey(report)]);
    expect(runStage(wrap(sender, report))).toEqual({ block: 'Cloud helper report intercepted' });
    expect(calls).toHaveLength(1);
  });

  test('resident blocks a matched report but a guest receives the ordinary prompt path', async () => {
    const wd = trackedWorkdir();
    binding(wd, [reportKey(report)]);
    markGuest(hermit(wd.dir, 'state'), 'guest-session');
    const runHook = (session_id: string) => pipe({
      stdin: JSON.stringify({ prompt: wrap(sender, report), prompt_id: 'first', session_id }),
      cwd: wd.dir, env: { AGENT_DIR: hermit(wd.dir) },
    });
    const resident = await runHook('resident-session');
    expect(resident.exitCode).toBe(0);
    expect(JSON.parse(resident.stdout)).toEqual({ decision: 'block', reason: 'Cloud helper report intercepted' });
    expect(resident.stdout).not.toContain('Private report body.');
    const guest = await runHook('guest-session');
    expect(guest.exitCode).toBe(0);
    expect(guest.stdout).not.toContain('"decision":"block"');
  });
});

describe('local helper report intake', () => {
  const socket = 'uds:/run/user/1000/cc-socks/4242.sock';
  const wrap = (from: string, text: string) =>
    `<cross-session-message from="${from}" from-name="helper" from-mode="prompting">\n${text}\n</cross-session-message>`;

  test('intercepts a report for a task a helper owns and leaves every other peer message to the model', () => {
    const wd = trackedWorkdir();
    const dir = hermit(wd.dir);
    const { id: owned } = seedTask(dir, 'open', undefined, ['--title', 'Helper work', '--requester', 'discord:u1', '--done', 'Reported', '--owner', 'helper:shop-review']);
    const { id: resident } = seedTask(dir, 'open', undefined, ['--title', 'Own work', '--requester', 'discord:u1', '--done', 'Done']);
    const report = `TASK_REPORT ${owned} result\nPrivate report body.`;
    const calls: string[][] = [];
    const runStage = (prompt: string) => cloudReportStage({
      dir, prompt, promptId: 'first', envelope: null, transcriptPath: null, config: () => null, sender: async () => null, runtime: () => null,
    }, (...args: string[]) => { calls.push(args); });
    for (const prompt of [
      wrap(socket, 'Plain question from a peer.'),
      wrap(socket, report.replace(owned, resident)),
      wrap(socket, report.replace(owned, 'T-20000101-000000')),
      wrap('uds:relative.sock', report),
    ]) expect(runStage(prompt)).toBeUndefined();
    expect(calls).toEqual([]);
    expect(runStage(wrap(socket, report))).toEqual({ block: 'Helper report intercepted' });
    expect(calls).toEqual([[dir, socket, report]]);
  });
});

describe('idle notice for an already relayed helper report', () => {
  const notice = (name: string, tail = 'is idle now, it finished a turn at 11:10. Its harness reports: «Stored report 0123456789.»') =>
    `[Cross-session idle notice] "${name}", which you asked to be notified about, ${tail}`;

  // One open task per record, with the given report and receipt ids.
  function setup(records: { report: string | null; receipt: string | null }[]) {
    const wd = trackedWorkdir();
    const dir = hermit(wd.dir);
    const ids = records.map(({ report, receipt }) => {
      const { id } = seedTask(dir, 'open', undefined, ['--title', 'Helper work', '--requester', 'discord:u1', '--done', 'Reported']);
      const record = readTasks(dir).find(task => task.id === id)!;
      fs.writeFileSync(path.join(dir, 'tasks', id + '.md'), encodeTask({ ...record, report_id: report, receipt_report_id: receipt }));
      return id as string;
    });
    return { wd, dir, ids };
  }
  const entry = (target: string, records: { record: string; prior_report: string | null }[], extra: Record<string, unknown> = {}) =>
    ({ id: `session-${target}-1`, class: 'peer-idle', source: 'adhoc', target, records, started_at: '2026-12-14T09:00:00Z', ...extra });
  const writeRegistry = (dir: string, monitors: unknown[]) =>
    fs.writeFileSync(path.join(dir, 'state', 'monitors.runtime.json'), JSON.stringify({ monitors, last_cleared: null }));
  const readRegistry = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'state', 'monitors.runtime.json'), 'utf8')).monitors;
  const runStage = (dir: string, prompt: string) => idleNoticeStage({
    dir, prompt, envelope: null, transcriptPath: null, config: () => null, sender: async () => null, runtime: () => null,
  });
  const NEW = 'aaaaaaaaaa';
  const OLD = 'bbbbbbbbbb';

  test('absorbs the notice and clears the watch when every listed report was claimed', () => {
    const { dir, ids } = setup([{ report: NEW, receipt: NEW }]);
    const other = entry('other-helper', [{ record: ids[0], prior_report: null }]);
    writeRegistry(dir, [entry('helper-a', [{ record: ids[0], prior_report: OLD }]), other]);
    expect(runStage(dir, notice('helper-a'))).toEqual({ block: 'Helper helper-a went idle after its report was relayed; watch cleared' });
    expect(readRegistry(dir)).toEqual([other]);
  });

  test('leaves every notice the agent still has to act on', () => {
    const cases: [string, { report: string | null; receipt: string | null }[], (ids: string[]) => unknown[], string?][] = [
      ['no report yet', [{ report: null, receipt: null }], ids => [entry('h', [{ record: ids[0], prior_report: null }])]],
      ['unchanged baseline', [{ report: OLD, receipt: OLD }], ids => [entry('h', [{ record: ids[0], prior_report: OLD }])]],
      ['report not claimed', [{ report: NEW, receipt: OLD }], ids => [entry('h', [{ record: ids[0], prior_report: OLD }])]],
      ['poll to stop', [{ report: NEW, receipt: NEW }], ids => [entry('h', [{ record: ids[0], prior_report: null }], { poll_task_id: 'b1' })]],
      ['queued switch', [{ report: NEW, receipt: NEW }], ids => [entry('h', [{ record: ids[0], prior_report: null }], { switch: { record: ids[0], model: 'opus' } })]],
      ['no records', [{ report: NEW, receipt: NEW }], () => [entry('h', [])]],
      ['one of two records unclaimed', [{ report: NEW, receipt: NEW }, { report: NEW, receipt: null }],
        ids => [entry('h', ids.map(record => ({ record, prior_report: null })))]],
      ['a second session with the same name still working', [{ report: NEW, receipt: NEW }, { report: null, receipt: null }],
        ids => [entry('h', [{ record: ids[0], prior_report: null }]), entry('h', [{ record: ids[1], prior_report: null }])]],
      ['unknown record', [{ report: NEW, receipt: NEW }], () => [entry('h', [{ record: 'T-20000101-000000', prior_report: null }])]],
      ['unwatched name', [{ report: NEW, receipt: NEW }], ids => [entry('other', [{ record: ids[0], prior_report: null }])]],
      ['exit notice', [{ report: NEW, receipt: NEW }], ids => [entry('h', [{ record: ids[0], prior_report: null }])], 'has exited before going idle.'],
    ];
    for (const [label, records, monitors, tail] of cases) {
      const { dir, ids } = setup(records);
      const registry = monitors(ids);
      writeRegistry(dir, registry);
      expect([label, runStage(dir, notice('h', tail))]).toEqual([label, undefined]);
      expect([label, readRegistry(dir)]).toEqual([label, registry]);
    }
  });

  test('a missing registry or an ordinary prompt passes through', () => {
    const { dir } = setup([]);
    expect(runStage(dir, notice('h'))).toBeUndefined();
    expect(runStage(dir, 'Plain operator prompt')).toBeUndefined();
  });

  test('the resident hook blocks the notice and a guest session does not', async () => {
    const { wd, dir, ids } = setup([{ report: NEW, receipt: NEW }]);
    markGuest(path.join(dir, 'state'), 'guest-session');
    const registry = [entry('helper-a', [{ record: ids[0], prior_report: null }])];
    const runHook = (session_id: string) => pipe({
      stdin: JSON.stringify({ prompt: notice('helper-a'), prompt_id: 'p1', session_id }), cwd: wd.dir, env: { AGENT_DIR: dir },
    });
    writeRegistry(dir, registry);
    const guest = await runHook('guest-session');
    expect(guest.stdout).not.toContain('"decision":"block"');
    expect(readRegistry(dir)).toEqual(registry);
    const resident = await runHook('resident-session');
    expect(JSON.parse(resident.stdout)).toEqual({ decision: 'block', reason: 'Helper helper-a went idle after its report was relayed; watch cleared' });
    expect(readRegistry(dir)).toEqual([]);
  });
});

function envelope(body: string, user = 'u1', chatId = '12345'): string {
  return `<channel source="telegram" chat_id="${chatId}" user="${user}" user_id="${user}">${body}</channel>`;
}

function setupChannelWorkdir(channelExtra: Record<string, unknown> = {}): Workdir {
  const wd = trackedWorkdir();
  const stateDir = path.join(wd.dir, '.claude.local', 'channels', 'telegram');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, '.env'), 'TELEGRAM_BOT_TOKEN=test-token\n');
  fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({
    timezone: 'UTC',
    channels: {
      telegram: {
        enabled: true, default_chat_id: '12345', allowed_users: ['u1'],
        state_dir: '.claude.local/channels/telegram', ...channelExtra,
      },
    },
  })));
  return wd;
}

function setupThreadWorkdir(): Workdir {
  const wd = trackedWorkdir();
  fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], bot_user_id: '777' } } })));
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 11, parent_id: 'parent', guild_id: 'guild' } } } }));
  return wd;
}

/** `!permission-mode` is open to nobody until the lab says so. */
function openPermissionMode(wd: Workdir): void {
  const file = hermit(wd.dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), grants: { 'security:permission-mode': ['operators'] } }));
}

function threadEnvelope(body: string, user = 'u1'): string {
  return `<channel source="discord" chat_id="thread" user="${user}" user_id="${user}">${body}</channel>`;
}

/** The conversation stage, with the sender the pipeline would hand it. */
const stageOn = (ctx: any) => conversationStage({ ...ctx, sender: () => envelopeSender(ctx.dir, ctx.config(), ctx.envelope) });

async function runThread(wd: Workdir, body: string, _stubUrl: string) {
  return pipe({ stdin: JSON.stringify({ prompt: threadEnvelope(body) }), cwd: wd.dir });
}

function writeRuntime(wd: Workdir, patch: Record<string, unknown>): void {
  const p = hermit(wd.dir, 'state', 'runtime.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, ...patch }));
}

// A shutdown in flight, plus the pane facts a harness command needs — so the
// harness stage is refused for the shutdown, not for a missing tmux session.
const PENDING_SHUTDOWN = {
  shutdown_requested_at: '2026-07-24T09:00:00+0000',
  shutdown_completed_at: null,
  runtime_mode: 'headless',
  tmux_session: 'hermit-test',
};

async function run(wd: Workdir, body: string, stubUrl: string) {
  return runScript('user-prompt-pipeline.ts', {
    stdin: JSON.stringify({ prompt: envelope(body) }),
    cwd: wd.dir,
    env: { HERMIT_TELEGRAM_API_URL: stubUrl },
  });
}

// Task records the pipeline reads, written in-process through the task writer.
function openTask(_cwd: string, dir: string, args: string[]) {
  const fill = (flag: string, value: string) => args.includes(flag) ? [] : [flag, value];
  const opened = seedTask(dir, 'open', undefined, [...fill('--title', 'Review result'), ...fill('--requester', 'discord:u1'), ...fill('--done', 'Result verified'), ...args]);
  return { exitCode: 0, stdout: JSON.stringify(opened) };
}

function taskCli(opts: { args: string[]; stdin?: string }) {
  const [verb, dir, id, ...rest] = opts.args;
  return { exitCode: 0, stdout: JSON.stringify(seedTask(dir, verb, id, rest, opts.stdin ?? '')) };
}

function openThreadTask(wd: Workdir, key: string, owner: string, muted: boolean) {
  return openTask(wd.dir, hermit(wd.dir),
    ['--owner', owner, '--muted', String(muted), '--requester', `${key.split(':')[0]}:u1`, '--conversation', key]);
}

describe('user-prompt-pipeline: shutdown is terminal', () => {
  test('/status during a pending shutdown → one send, one block, status never answers', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, PENDING_SHUTDOWN);

      const r = await run(wd, '!status', stub.url);

      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ decision: 'block' });
      // Exactly one outbound message: the shutdown reply. Two would mean the
      // status stage answered the same prompt.
      expect(stub.requests.length).toBe(1);
      // And the block is the ONLY thing on stdout — no [Now:], no reply reminder.
      expect(r.stdout).not.toContain('[Now:');
      expect(r.stdout).not.toContain('[status]');
    } finally {
      stub.stop();
    }
  });

  test('an allowlisted channel message blocked by pending shutdown does not open the turn marker', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, PENDING_SHUTDOWN);

      const r = await run(wd, 'any updates?', stub.url);

      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ decision: 'block' });
      expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(false);
      // The other half of the contract: the message is still operator activity.
      expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
    } finally {
      stub.stop();
    }
  });

  test('/status during a pending shutdown with a FAILED send → shutdown relay only, status never answers', async () => {
    const wd = setupChannelWorkdir();
    writeRuntime(wd, PENDING_SHUTDOWN);

    // Dead listener: the shutdown send fails. Previously the prompt then fell
    // through and the status stage composed its own relay, swallowing the
    // shutdown instruction the model was supposed to act on. No stub here on
    // purpose — both stages read the same HERMIT_TELEGRAM_API_URL, so a request
    // count could not tell the two senders apart; the discriminator is that the
    // `[status]` relay is absent while the `[shutdown]` one is present.
    const r = await run(wd, '!status', 'http://127.0.0.1:1');

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('[shutdown]');
    expect(r.stdout).not.toContain('[status]');
    expect(r.stdout).not.toContain('"decision"'); // a failed send must not block
  });

  test('a harness command during a pending shutdown is refused, not acknowledged', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, PENDING_SHUTDOWN);

      const r = await run(wd, '!model opus', stub.url);

      expect(r.exitCode).toBe(0);
      // The Stop-stage drain refuses to deliver a command during shutdown, so
      // recording one here would acknowledge something that never lands.
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
      expect(r.stdout).not.toContain('[harness-command]');
    } finally {
      stub.stop();
    }
  });

  test('an unsettable permission mode is refused with a reason, and records nothing', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      openPermissionMode(wd);
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      // plan mode would silence the very channel this request arrived on.
      const r = await run(wd, '!permission-mode plan', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('refused "/permission-mode plan"');
      expect(r.stdout).toContain('replying');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    } finally {
      stub.stop();
    }
  });

  test('a settable permission mode is recorded for the Stop hook', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      openPermissionMode(wd);
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '!permission-mode acceptEdits', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('[harness-command]');
      expect(r.stdout).not.toContain('refused');
      const pending = JSON.parse(fs.readFileSync(hermit(wd.dir, 'state', 'pending-harness-command.json'), 'utf-8'));
      expect(pending).toMatchObject({ command: '/permission-mode', arg: 'acceptEdits' });
    } finally {
      stub.stop();
    }
  });

  test('a trusted /advisor <model> never records a Stop command', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '!advisor opus', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    } finally {
      stub.stop();
    }
  });

  // /code-review is model-invocable, so the stage must NOT claim it: no marker, no
  // refusal, no context line — it reaches the model as an ordinary channel message.
  test('a code review is not intercepted and records nothing', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '/code-review low', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    } finally {
      stub.stop();
    }
  });

  test('doctor leaves the Stop hook marker unwritten', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '!doctor', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    } finally {
      stub.stop();
    }
  });

  // Addressing is resolved before the harness grammar, so a Telegram group's
  // `/cmd@thebot` reaches the parser — and one aimed at another bot does not.
  test('a harness command addressed to this bot reaches the pending marker', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir({ bot_username: 'ourbot' });
      openPermissionMode(wd);
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '!permission-mode@ourbot auto', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('[harness-command]');
      const pending = JSON.parse(fs.readFileSync(hermit(wd.dir, 'state', 'pending-harness-command.json'), 'utf-8'));
      expect(pending).toMatchObject({ command: '/permission-mode', arg: 'auto' });
    } finally {
      stub.stop();
    }
  });

  test('a harness command addressed to another bot writes no marker', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir({ bot_username: 'ourbot' });
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test', shutdown_requested_at: null, shutdown_completed_at: null });

      const r = await run(wd, '!model@otherbot opus', stub.url);

      expect(r.exitCode).toBe(0);
      expect(r.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    } finally {
      stub.stop();
    }
  });

  test('/resume during a pending shutdown does not clear an existing pause', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();
      const pausePath = hermit(wd.dir, 'state', 'pause.json');
      fs.mkdirSync(path.dirname(pausePath), { recursive: true });
      fs.writeFileSync(pausePath, JSON.stringify({ paused: true, reason: 'operator', by: 'u1' }));
      writeRuntime(wd, PENDING_SHUTDOWN);

      const r = await run(wd, '!resume', stub.url);

      expect(r.exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(pausePath, 'utf-8')).paused).toBe(true);
      expect(r.stdout).not.toContain('[pause]');
    } finally {
      stub.stop();
    }
  });
});

// A delivered switch applies, but the model's self-perception does not follow it —
// so the transcript, not the model, answers "which model am I running".
describe('user-prompt-pipeline: switch verification', () => {
  const verifyMarker = (dir: string) => hermit(dir, 'state', 'harness-switch-verify.json');

  // Relative to now, never a pinned wall-clock date: readSwitchVerify drops a
  // marker older than SWITCH_VERIFY_TTL_SECS (24h), so an absolute delivered_at
  // passes until that instant and then fails forever.
  const DELIVERED_AT = new Date(Date.now() - 60_000).toISOString();
  /** After observed completion, with no artificial grace window. */
  const POST_SWITCH_AT = new Date(Date.parse(DELIVERED_AT) + 30_000).toISOString();
  /** Before the switch, so this is the pre-switch model. */
  const PRE_SWITCH_AT = new Date(Date.parse(DELIVERED_AT) - 5_000).toISOString();

  function seedDeliveredSwitch(wd: Workdir, arg = 'fable'): void {
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));
    fs.mkdirSync(path.dirname(verifyMarker(wd.dir)), { recursive: true });
    fs.writeFileSync(verifyMarker(wd.dir), JSON.stringify({
      command: '/model',
      arg,
      by: 'operator',
      delivered_at: DELIVERED_AT,
    }));
  }

  function writeTranscript(wd: Workdir, entries: Array<{ model: string; timestamp: string }>): string {
    const file = path.join(wd.dir, 'transcript.jsonl');
    // Pinned fixture builder — see tests/helpers/transcript.ts.
    fs.writeFileSync(file, `${entries
      .map((e) => assistantEntry({ model: e.model, timestamp: e.timestamp }))
      .join('\n')}\n`);
    return file;
  }

  async function runWith(wd: Workdir, transcript: string | null, sessionId?: string) {
    return pipe({
      stdin: JSON.stringify({
        prompt: 'which model are you on?',
        ...(transcript ? { transcript_path: transcript } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      }),
      cwd: wd.dir,
    });
  }

  test('reports the transcript model once the switch is observable, then clears the marker', async () => {
    const wd = trackedWorkdir();
    seedDeliveredSwitch(wd);
    const transcript = writeTranscript(wd, [{ model: 'claude-fable-5', timestamp: POST_SWITCH_AT }]);

    const r = await runWith(wd, transcript);

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('"/model fable" delivered');
    expect(r.stdout).toContain('transcript now reports model claude-fable-5');
    expect(fs.existsSync(verifyMarker(wd.dir))).toBe(false);
  });

  // The marker belongs to the RESIDENT — a guest reporting it would announce a switch
  // that never touched its own session, and clear the marker before the resident read it.
  test('a guest session reports nothing and leaves the marker for the resident', async () => {
    const wd = trackedWorkdir();
    seedDeliveredSwitch(wd);
    const transcript = writeTranscript(wd, [{ model: 'claude-fable-5', timestamp: POST_SWITCH_AT }]);
    markGuest(hermit(wd.dir, 'state'), 'guest-1');

    const r = await runWith(wd, transcript, 'guest-1');

    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain('delivered');
    expect(fs.existsSync(verifyMarker(wd.dir))).toBe(true);
  });

  // The bug this whole path exists to prevent: answering from the PRE-switch entry.
  test('holds the marker while only pre-switch entries exist, and never names that model', async () => {
    const wd = trackedWorkdir();
    seedDeliveredSwitch(wd);
    const transcript = writeTranscript(wd, [{ model: 'claude-sonnet-5', timestamp: PRE_SWITCH_AT }]);

    const r = await runWith(wd, transcript);

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('not yet observable');
    expect(r.stdout).not.toContain('claude-sonnet-5');
    expect(fs.existsSync(verifyMarker(wd.dir))).toBe(true);
  });

  test('a payload without a transcript_path holds the marker rather than guessing', async () => {
    const wd = trackedWorkdir();
    seedDeliveredSwitch(wd);

    const r = await runWith(wd, null);

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('not yet observable');
    expect(fs.existsSync(verifyMarker(wd.dir))).toBe(true);
  });

  test('no marker means the stage says nothing', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));
    const transcript = writeTranscript(wd, [{ model: 'claude-fable-5', timestamp: POST_SWITCH_AT }]);

    const r = await runWith(wd, transcript);

    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain('[harness-command]');
  });

  // A permission mode leaves no trace in the transcript, so the model-freshness gate above
  // must not get to it first — held there it would sit behind an assistant entry that says
  // nothing about it, and describe itself in model terms while doing so.
  test('answers a permission-mode switch from the pane, not the transcript gate', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));
    fs.mkdirSync(path.dirname(verifyMarker(wd.dir)), { recursive: true });
    fs.writeFileSync(verifyMarker(wd.dir), JSON.stringify({
      command: '/permission-mode',
      arg: 'acceptEdits',
      by: 'operator',
      delivered_at: new Date().toISOString(),
    }));
    // Only a pre-switch entry exists — the gate would hold a /model marker here.
    const transcript = writeTranscript(wd, [{ model: 'claude-sonnet-5', timestamp: '2020-01-01T00:00:00.000Z' }]);

    const r = await runWith(wd, transcript);

    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toContain('not yet observable');
    expect(r.stdout).toContain('[harness-command]');
    // No tmux session in this fixture, so the honest answer is "could not read it back".
    expect(r.stdout).toContain('could not be read back');
    expect(fs.existsSync(verifyMarker(wd.dir))).toBe(false);
  });
});

describe('user-prompt-pipeline: fail-open contract', () => {
  test('malformed stdin exits 0 and still runs the payload-independent stages', async () => {
    // A prompt did arrive — MAX_STDIN_BYTES truncation is what cuts it mid-JSON —
    // so the turn must still be recorded and timestamped.
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));

    const r = await runScript('user-prompt-pipeline.ts', { stdin: '{broken', cwd: wd.dir });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('[Now:');
    expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(true);
  });

  test('allowlisted channel /status records activity without opening the turn marker', async () => {
    const stub = startHttpStub();
    try {
      const wd = setupChannelWorkdir();

      const r = await run(wd, '!status', stub.url);

      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout.trim())).toMatchObject({ decision: 'block' });
      expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(false);
      expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
    } finally {
      stub.stop();
    }
  });

  // Issue #835: a channel-only conversation left last-operator-action.json frozen (the
  // write was delegated to a channel-responder skill step the model skipped), so the
  // midnight post-close /clear fired mid-exchange. The pipeline now hands the raw config
  // to record-operator-action, which applies the same allowed_users gate.
  test('allowlisted channel sender advances the clock and opens the turn marker', async () => {
    const wd = setupChannelWorkdir();

    const r = await pipe({
      stdin: JSON.stringify({ prompt: envelope('any updates?', 'u1') }),
      cwd: wd.dir,
    });

    expect(r.exitCode).toBe(0);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(true);
  });

  test('non-allowlisted channel sender leaves the clock and turn marker untouched', async () => {
    const wd = setupChannelWorkdir();

    const r = await pipe({
      stdin: JSON.stringify({ prompt: envelope('any updates?', 'u2') }),
      cwd: wd.dir,
    });

    expect(r.exitCode).toBe(0);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(false);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(false);
  });

  test('empty stdin exits 0 and emits nothing', async () => {
    const wd = trackedWorkdir();
    const r = await runScript('user-prompt-pipeline.ts', { stdin: '', cwd: wd.dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  test('an over-cap prompt is truncated but still recorded', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));

    const r = await pipe({
      stdin: JSON.stringify({ prompt: 'x'.repeat(1024 * 1024 + 512) }),
      cwd: wd.dir,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('[Now:');
    expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
  });

  test('an ordinary prompt still records the operator-action markers', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ timezone: 'UTC' })));

    const r = await pipe({
      stdin: JSON.stringify({ prompt: 'do a thing' }),
      cwd: wd.dir,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('[Now:');
    expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
    expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(true);
  });
});

test('listed passive chat without mention does not record activity or open a turn', async () => {
  const wd = setupChannelWorkdir({ passive_chats: ['12345'], bot_username: 'hermitbot' });
  const result = await pipe({
    stdin: JSON.stringify({ prompt: envelope('ordinary group chatter') }), cwd: wd.dir,
  });
  expect(result.exitCode).toBe(0);
  expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(false);
  expect(fs.existsSync(hermit(wd.dir, 'state', 'operator-turn-open.json'))).toBe(false);
});

test('listed passive chat with allowed self-mention still records activity', async () => {
  const wd = setupChannelWorkdir({ passive_chats: ['12345'], bot_username: 'hermitbot' });
  const result = await pipe({
    stdin: JSON.stringify({ prompt: envelope('hello @hermitbot') }), cwd: wd.dir,
  });
  expect(result.exitCode).toBe(0);
  expect(fs.existsSync(hermit(wd.dir, 'state', 'last-operator-action.json'))).toBe(true);
});

describe('user-prompt-pipeline: resident gate', () => {
  for (const scenario of [
    { name: 'foreign live incumbent', pid: process.ppid, blocked: true },
    { name: 'own parent', pid: process.pid },
    { name: 'marker only', marker: true, blocked: true },
    { name: 'foreign incumbent with plain prompt', pid: process.ppid, plain: true },
    { name: 'no session_pid' },
    { name: 'foreign incumbent from a subdirectory', pid: process.ppid, subdir: true, blocked: true },
  ]) {
    test(scenario.name, async () => {
      const wd = setupChannelWorkdir();
      const sessionId = 'resident-gate-test';
      const configDir = path.join(wd.dir, 'config');
      if (scenario.pid) writeRegistryEntry(configDir, scenario.pid);
      writeRuntime(wd, { session_pid: scenario.pid, config_dir: configDir });
      const stateDir = hermit(wd.dir, 'state');
      if (scenario.marker) fs.writeFileSync(path.join(stateDir, `.guest-${sessionId}`), '');
      const snapshot = () => fs.readdirSync(stateDir, { recursive: true }).sort().map(name => {
        const file = path.join(stateDir, String(name));
        return [name, fs.statSync(file).isFile() ? fs.readFileSync(file, 'hex') : null];
      });
      const before = snapshot();
      const logPath = hermit(wd.dir, 'state', 'channel-log.sqlite');
      const logBefore = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'hex') : null;
      const cwd = scenario.subdir ? path.join(wd.dir, 'nested') : wd.dir;
      fs.mkdirSync(cwd, { recursive: true });
      // Spawned: the gate checks the hook process's own parent chain.
      const r = await runScript('user-prompt-pipeline.ts', {
        stdin: JSON.stringify({ prompt: scenario.plain ? 'hello' : envelope('hello'), session_id: sessionId }),
        cwd,
      });
      expect(r.exitCode).toBe(0);
      if (scenario.blocked) {
        expect(JSON.parse(r.stdout.trim())).toEqual({
          decision: 'block',
          reason: scenario.marker ? 'guest session: channel message left to the resident' : 'channel message left to the resident session',
        });
        expect(r.stdout.trim().split('\n')).toHaveLength(1);
        expect(fs.existsSync(path.join(stateDir, 'last-operator-action.json'))).toBe(false);
        expect(fs.existsSync(path.join(stateDir, 'operator-turn-open.json'))).toBe(false);
        expect(snapshot()).toEqual(before);
        expect(fs.existsSync(logPath) ? fs.readFileSync(logPath, 'hex') : null).toBe(logBefore);
      } else {
        expect(r.stdout).not.toContain('"decision":"block"');
        if (!scenario.plain) expect(r.stdout).toContain('[channel reply reminder]');
      }
    });
  }
});


describe('task thread admission', () => {
  for (const several of [false, true]) test('bind by work count, several=' + several, async () => {
    const wd = trackedWorkdir();
    const dir = hermit(wd.dir);
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'] } } })));
    fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 11, parent_id: 'parent', fetched_at: new Date().toISOString() } } } }));
    await openThreadTask(wd, 'discord:thread', 'resident', false);
    const task = readTasks(dir)[0];
    mutateTask(dir, 'open', undefined, { requester: 'agent', conversation: 'discord:thread', title: 'Question', done: 'Answer', 'waiting-on': 'chat', decision: JSON.stringify({ purpose: 'input', authority: 'chat', generation: 1 }) }, '', true);
    if (several) fs.writeFileSync(hermit(wd.dir, 'tasks', 'T-20261101-120000.md'), encodeTask({ ...task, id: 'T-20261101-120000', handle: 'second' }));
    const result = await pipe({ stdin: JSON.stringify({ prompt: '<channel source="discord" chat_id="thread" user="u1" user_id="u1">continue</channel>' }), cwd: wd.dir });
    if (several) {
      expect(result.stdout).toContain('open tasks');
      expect(result.stdout).toContain(task.handle);
      expect(result.stdout).toContain('second');
      expect(result.stdout).toContain('; ask which one]');
      expect(result.stdout).not.toContain('owner=resident');
    } else {
      expect(result.stdout).toContain('[task thread discord:thread: owner=resident');
      expect(result.stdout).toContain('agent questions waiting in this thread: 1 (asked in this chat: "Question" at ');
    }
  });

  for (const scenario of [
    { name: 'worker thread inside passive parent passes', task: true, owner: 'worker:a1b2c3d4e5f6a7b8c', muted: false, body: 'continue', blocked: false },
    { name: 'helper thread inside passive parent passes', task: true, owner: 'helper:review', muted: false, body: 'continue', blocked: false },
    { name: 'resident thread inside passive parent passes', task: true, owner: 'resident', muted: false, body: 'continue', blocked: false },
    { name: 'muted thread is blocked', task: true, owner: 'worker:a1b2c3d4e5f6a7b8c', muted: true, body: 'continue', blocked: true },
    { name: 'muted thread with mention passes', task: true, owner: 'worker:a1b2c3d4e5f6a7b8c', muted: true, body: '<@777> continue', blocked: false },
    { name: 'closed unmuted thread passes', task: true, closed: true, owner: 'worker:a1b2c3d4e5f6a7b8c', muted: false, body: 'continue', blocked: false },
    { name: 'closed muted thread is blocked', task: true, closed: true, owner: 'resident', muted: true, body: 'continue', blocked: true },
    { name: 'closed muted thread with mention passes', task: true, closed: true, owner: 'resident', muted: true, body: '<@777> continue', blocked: false },
    { name: 'stranger in closed thread is blocked', task: true, closed: true, user: 'stranger', owner: 'resident', muted: false, body: 'continue', blocked: true },
    { name: 'mute in closed thread passes', task: true, closed: true, owner: 'resident', muted: false, body: '!mute', blocked: false },
    { name: 'unmute in closed thread passes', task: true, closed: true, owner: 'resident', muted: true, body: '!unmute', blocked: false },
    { name: 'closed muted DM is not muted afterwards', task: true, closed: true, chatType: 1, owner: 'resident', muted: true, body: 'continue', blocked: false },
    { name: 'chat without a record stays blocked', task: false, owner: 'resident', muted: false, body: 'continue', blocked: true },
  ]) {
    test(scenario.name, async () => {
      const wd = trackedWorkdir();
      const dir = hermit(wd.dir);
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], passive_chats: ['parent'], bot_user_id: '777' } } })));
      fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: scenario.chatType ?? 11, parent_id: scenario.chatType ? null : 'parent', guild_id: 'guild', fetched_at: new Date().toISOString() } } } }));
      if (scenario.task) {
        const opened = await openThreadTask(wd, 'discord:thread', scenario.owner, scenario.muted);
        expect(opened.exitCode).toBe(0);
        if (scenario.closed) {
          const cancelled = await taskCli({ args: ['cancel', dir, JSON.parse(opened.stdout).id, '--actor', 'discord:u1', '--reason-stdin'], stdin: 'Finished' });
          expect(cancelled.exitCode).toBe(0);
        }
      }
      const result = await pipe({
        stdin: JSON.stringify({ prompt: `<channel source="discord" chat_id="thread" user="${scenario.user ?? 'u1'}" user_id="${scenario.user ?? 'u1'}">${scenario.body}</channel>` }), cwd: wd.dir,
      });
      expect(result.exitCode).toBe(0);
      if (scenario.blocked) {
        expect(JSON.parse(result.stdout).decision).toBe('block');
        expect(result.stdout).not.toContain('[task thread');
      } else {
        if (scenario.closed) {
          expect(result.stdout).not.toContain('[task thread');
          expect(result.stdout).not.toContain('SendMessage');
          if (scenario.body === '!mute' || scenario.body === '!unmute') {
            expect(result.stdout).toContain('[closed task thread discord:thread: task=');
            expect(result.stdout).toContain(`[conversation command: ${scenario.body.slice(1)}]`);
          }
        } else {
          expect(result.stdout).toContain(`[task thread discord:thread: owner=${scenario.owner === 'resident' ? 'resident' : scenario.owner.startsWith('helper:') ? 'helper' : 'worker'}, muted=${scenario.muted}, waiting=false]`);
        }
        expect(result.stdout).toContain('[channel reply reminder]');
        expect(result.stdout).not.toContain('[waiting task');
      }
    });
  }

  test('unauthorized reply into a task thread stays blocked', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], passive_chats: ['parent'], bot_user_id: '777' } } })));
    fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 11, parent_id: 'parent', guild_id: 'guild', fetched_at: new Date().toISOString() } } } }));
    expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', false)).exitCode).toBe(0);
    const result = await pipe({
      stdin: JSON.stringify({ prompt: '<channel source="discord" chat_id="thread" user="stranger" user_id="stranger">continue</channel>' }), cwd: wd.dir,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(result.stdout).not.toContain('[task thread');
  });

  for (const worker of [null, 'a1b2c3d4e5f6a7b8c']) test(`a waiting record is annotated as waiting (last worker: ${worker})`, async () => {
    const wd = trackedWorkdir();
    const dir = hermit(wd.dir);
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], passive_chats: ['parent'], bot_user_id: '777' } } })));
    fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 11, parent_id: 'parent', guild_id: 'guild', fetched_at: new Date().toISOString() } } } }));
    const opened = await openThreadTask(wd, 'discord:thread', 'resident', false);
    expect(opened.exitCode).toBe(0);
    const id = JSON.parse(opened.stdout).id;
    if (worker) {
      for (const owner of [`worker:${worker}`, 'resident']) {
        expect((await taskCli({ args: ['note', dir, id, '--owner', owner] })).exitCode).toBe(0);
      }
    }
    const blocked = await taskCli({ args: ['block', dir, id, '--waiting-on', 'discord:u1', '--status-line', 'Need input', '--next', 'Answer'] });
    expect(blocked.exitCode).toBe(0);
    const result = await pipe({
      stdin: JSON.stringify({ prompt: '<channel source="discord" chat_id="thread" user="u1" user_id="u1">continue</channel>' }), cwd: wd.dir,
    });
    expect(result.stdout).toContain('[task thread discord:thread: owner=resident, muted=false, waiting=true]');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`[waiting task ${id}: Need input; next: Answer`);
    if (worker) expect(result.stdout).toContain(`last_worker=${worker}`);
    else expect(result.stdout).not.toContain('last_worker=');
    expect(result.stdout).toContain(`hermitd-run task block .hermit ${id} --result-stdin`);
    expect(result.stdout).toContain(`hermitd-run task note .hermit ${id} --clear-waiting`);
    expect(result.stdout).toContain(`requester explicitly says the work is done: .hermit/bin/hermitd-run task close .hermit ${id} --by confirmed --actor discord:u1 --chat discord:thread --user u1 --reason '<quote of the message>'`);
    expect(result.stdout).toContain('nothing is owed when this message does not change the task');
    // A maintainer wait keeps its technical next step out of the requester's thread.
    expect((await taskCli({ args: ['block', dir, id, '--waiting-on', 'maintainer', '--status-line', 'Need input', '--next', 'Supplier login 401'] })).exitCode).toBe(0);
    const maintainerWait = await pipe({
      stdin: JSON.stringify({ prompt: '<channel source="discord" chat_id="thread" user="u1" user_id="u1">any news?</channel>' }), cwd: wd.dir,
    });
    expect(maintainerWait.stdout).toContain(`[waiting task ${id}: Need input; next: the maintainer fixes it`);
    expect(maintainerWait.stdout).not.toContain('Supplier login 401');

  });

  for (const scenario of [
    { name: 'newer result awaits confirmation', owner: 'resident', stallAt: '2026-09-19T10:00:00Z', resultAt: '2026-09-20T10:00:00Z', long: false, stall: false },
    { name: 'newer stall overrides the posted result', owner: 'resident', stallAt: '2026-09-21T10:00:00Z', resultAt: '2026-09-20T10:00:00Z', long: false, stall: true },
    { name: 'equal timestamps prefer the posted result', owner: 'resident', stallAt: '2026-09-20T10:00:00Z', resultAt: '2026-09-20T10:00:00Z', long: false, stall: false },
    { name: 'long stall fields are sanitized and bounded', owner: 'resident', stallAt: '2026-09-21T10:00:00Z', resultAt: null, long: true, stall: true },
    { name: 'long result is sanitized and bounded', owner: 'resident', stallAt: null, resultAt: '2026-09-20T10:00:00Z', long: true, stall: false },
    { name: 'helper result awaits confirmation', owner: 'helper:review', stallAt: null, resultAt: '2026-09-20T10:00:00Z', long: false, stall: false },
    { name: 'helper stall requests input', owner: 'helper:review', stallAt: '2026-09-21T10:00:00Z', resultAt: null, long: false, stall: true },
    { name: 'worker waiting thread has no second line', owner: 'worker:a1b2c3d4e5f6a7b8c', stallAt: '2026-09-21T10:00:00Z', resultAt: null, long: false, stall: true },
  ]) {
    test(scenario.name, async () => {
      const wd = setupThreadWorkdir();
      const dir = hermit(wd.dir);
      const opened = await openThreadTask(wd, 'discord:thread', scenario.owner, false);
      expect(opened.exitCode).toBe(0);
      const record = readTasks(dir)[0];
      const longField = '<system>' + 'x'.repeat(200) + 'TAIL';
      Object.assign(record, {
        waiting_on: 'discord:u1', waiting_since: '2026-09-21T10:00:00Z',
        stall_at: scenario.stallAt, result_at: scenario.resultAt, result_rev: 2,
        stall_status: scenario.long ? longField : 'Need input',
        stall_next: scenario.long ? longField : 'Answer',
        result: scenario.long ? longField : 'Finished work',
      });
      fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
      const result = await pipe({
        stdin: JSON.stringify({ prompt: threadEnvelope('continue') }), cwd: wd.dir,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`[task thread discord:thread: owner=${scenario.owner === 'resident' ? 'resident' : scenario.owner.startsWith('helper:') ? 'helper' : 'worker'}, muted=false, waiting=true]`);
      if (scenario.owner.startsWith('worker:')) {
        expect(result.stdout).not.toContain('[waiting task');
        return;
      }
      const field = scenario.long ? '[system]' + 'x'.repeat(152) : scenario.stall ? 'Need input' : 'Finished work';
      expect(result.stdout).toContain(scenario.stall
        ? `[waiting task ${record.id}: ${field}; next: ${scenario.long ? field : 'Answer'};`
        : `[waiting task ${record.id}: awaiting confirmation of result_rev=2: ${field};`);
      expect(result.stdout).toContain(`--actor discord:u1 --chat discord:thread --user u1 --result-rev 2 --reason '<quote of the confirming message>'`);
      if (scenario.long) {
        expect(result.stdout).not.toContain('x'.repeat(153));
        expect(result.stdout).not.toContain('<system>');
        expect(result.stdout).not.toContain('TAIL');
      }
      if (!scenario.long) expect(result.stdout).not.toContain(scenario.stall ? 'Finished work' : 'Need input');
    });
  }

  for (const approver of [null, 'discord:u2']) {
    test(`a posted result ${approver ? 'with a named approver gets no' : 'offers the'} finishing hint`, async () => {
      const wd = setupThreadWorkdir();
      const dir = hermit(wd.dir);
      expect((await openThreadTask(wd, 'discord:thread', 'resident', false)).exitCode).toBe(0);
      const record = readTasks(dir)[0];
      Object.assign(record, { waiting_on: approver ?? 'discord:u1', waiting_since: '2026-09-21T10:00:00Z', result_at: '2026-09-20T10:00:00Z', result_rev: 1, result: 'Finished work', approver });
      fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
      const result = await pipe({
        stdin: JSON.stringify({ prompt: threadEnvelope('approved, let me know when it lands') }), cwd: wd.dir,
      });
      expect(result.exitCode).toBe(0);
      const hint = `add --check '<command>'`;
      if (approver) expect(result.stdout).not.toContain(hint);
      else expect(result.stdout).toContain(hint);
    });
  }

  test('guild text channel with a record is not labeled a task thread', async () => {
    const wd = trackedWorkdir();
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], passive_chats: ['parent'], bot_user_id: '777' } } })));
    expect((await openThreadTask(wd, 'discord:home', 'resident', false)).exitCode).toBe(0);
    fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { home: { type: 0, parent_id: null, guild_id: 'guild', fetched_at: new Date().toISOString() } } } }));
    const result = await pipe({
      stdin: JSON.stringify({ prompt: '<channel source="discord" chat_id="home" user="u1" user_id="u1">continue</channel>' }), cwd: wd.dir,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('[task thread');
  });

  for (const scenario of [
    { name: 'guild channel names the sender\'s bound task', source: 'discord', chat: 'home', owner: 'helper:review', requester: 'discord:u1', bound: true },
    { name: 'chat without a record names the sender\'s bound task on any channel', source: 'telegram', chat: '12345', owner: 'helper:review', requester: 'telegram:u1', bound: true },
    { name: 'worker-owned task is not named', source: 'discord', chat: 'home', owner: 'worker:a1b2c3d4e5f6a7b8c', requester: 'discord:u1', bound: false },
    { name: 'resident-owned task is not named', source: 'discord', chat: 'home', owner: 'resident', requester: 'discord:u1', bound: false },
    { name: 'another requester\'s bound task is not named', source: 'discord', chat: 'home', owner: 'helper:review', requester: 'discord:u2', bound: false },
    { name: 'the bound task\'s own thread gets no bound-task line', source: 'discord', chat: 'thread', owner: 'helper:review', requester: 'discord:u1', bound: false },
  ]) {
    test(scenario.name, async () => {
      const wd = trackedWorkdir();
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: {
        discord: { allowed_users: ['u1', 'u2'], bot_user_id: '777' }, telegram: { allowed_users: ['u1'] },
      } })));
      fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: {
        home: { type: 0, parent_id: null, guild_id: 'guild', fetched_at: new Date().toISOString() },
        thread: { type: 11, parent_id: 'home', guild_id: 'guild', fetched_at: new Date().toISOString() },
      } } }));
      const conversation = scenario.source === 'discord' ? 'discord:thread' : 'telegram:67890';
      expect((await openTask(wd.dir, hermit(wd.dir), ['--title', 'Refactor watch reports', '--owner', scenario.owner, '--requester', scenario.requester, '--conversation', conversation])).exitCode).toBe(0);
      const result = await pipe({
        stdin: JSON.stringify({ prompt: `<channel source="${scenario.source}" chat_id="${scenario.chat}" user="u1" user_id="u1">also cover unprompted reports</channel>` }), cwd: wd.dir,
      });
      expect(result.exitCode).toBe(0);
      if (scenario.bound) expect(result.stdout).toMatch(/\[bound tasks: T-[\w-]+ "Refactor watch reports"\]/);
      else expect(result.stdout).not.toContain('[bound tasks');
    });
  }
});

describe('conversation commands', () => {
  for (const scenario of ['sole', 'matching', 'several', 'unknown', 'empty']) {
    test(`shared-chat restart: ${scenario}`, async () => {
      const wd = setupChannelWorkdir();
      const count = scenario === 'empty' ? 0 : scenario === 'sole' ? 1 : 2;
      for (let i = 0; i < count; i++) {
        expect((await openTask(wd.dir, hermit(wd.dir), ['--title', `Work ${i}`, '--requester', 'telegram:u1', '--conversation', 'telegram:12345'])).exitCode).toBe(0);
      }
      expect((await openTask(wd.dir, hermit(wd.dir), ['--title', 'Other chat', '--requester', 'telegram:u1', '--conversation', 'telegram:elsewhere'])).exitCode).toBe(0);
      const records = readTasks(hermit(wd.dir)).filter(task => task.conversation === 'telegram:12345');
      const body = scenario === 'matching' ? `!restart ${records[0].handle}` : scenario === 'unknown' ? '!restart missing' : '!restart';
      const result = await run(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      if (scenario === 'sole' || scenario === 'matching') expect(result.stdout).toContain(`[conversation command: restart task=${records[0].id}]`);
      else if (scenario === 'empty') expect(result.stdout).toContain('[conversation command outside a task thread]');
      else {
        expect(result.stdout).toContain('[conversation command: restart needs a handle:');
        for (const record of records) expect(result.stdout).toContain(record.handle);
        expect(result.stdout).not.toContain('Other chat');
      }
    });
  }

  for (const [body, annotation] of [
    ['!model sonnet', 'conversation command: helper-switch --model sonnet'],
    ['!effort xhigh', 'conversation command: helper-switch --effort xhigh'],
    ['!effort turbo', 'conversation command refused: !effort needs one valid value'],
    ['!model', 'conversation command refused: !model needs one valid value'],
    ['!model sonnet extra', 'conversation command refused: !model needs one valid value'],
    ['!model bad;model', 'conversation command refused: !model needs one valid value'],
    ['!model --effort', 'conversation command refused: !model needs one valid value'],
  ]) {
    test(`routes helper ${body} before the harness recorder`, async () => {
      const wd = setupThreadWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
      expect((await openThreadTask(wd, 'discord:thread', 'helper:review', false)).exitCode).toBe(0);
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`[${annotation}]`);
      expect(result.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    });
  }
  for (const [owner, body, annotation] of [
    ['worker:a1b2c3d4e5f6a7b8c', '!clear', '[conversation command: restart]'],
    ['helper:review', '!model sonnet', '[conversation command: helper-switch --model sonnet]'],
  ]) {
    test(`a member's ${body} in a task thread acts on that thread unless a grant narrows it`, async () => {
      const wd = setupThreadWorkdir();
      const file = hermit(wd.dir, 'config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.channels.discord.allowed_users = ['u1', 'u2'];
      fs.writeFileSync(file, JSON.stringify(config));
      expect((await openThreadTask(wd, 'discord:thread', owner, false)).exitCode).toBe(0);
      const member = () => pipe({ stdin: JSON.stringify({ prompt: threadEnvelope(body, 'u2') }), cwd: wd.dir });
      expect((await member()).stdout).toContain(annotation);
      const name = body.split(' ')[0].slice(1);
      config.grants = { [commandAction(name)]: ['operators'] };
      fs.writeFileSync(file, JSON.stringify(config));
      const narrowed = (await member()).stdout;
      expect(narrowed).toContain(`!${name} refused: it is open only to operators.`);
      expect(narrowed).not.toContain(annotation);
    });
  }
  for (const body of ['!help', '!mute', '!unmute', '!restart']) {
    test(`annotates ${body}, including while muted`, async () => {
      const wd = setupThreadWorkdir();
      expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', true)).exitCode).toBe(0);
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`[conversation command: ${body.slice(1)}]`);
    });
  }
  for (const body of ['!model sonnet', '!effort high']) {
    test(`refuses ${body} before the harness recorder`, async () => {
      const wd = setupThreadWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
      expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', false)).exitCode).toBe(0);
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('[conversation command refused: per-conversation model/effort not supported]');
      expect(result.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    });
  }
  for (const owner of ['worker:a1b2c3d4e5f6a7b8c', 'helper:review']) test(`!clear in a ${owner.split(':')[0]} thread restarts the worker instead of clearing the resident`, async () => {
    const wd = setupThreadWorkdir();
    writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
    expect((await openThreadTask(wd, 'discord:thread', owner, false)).exitCode).toBe(0);
    const result = await runThread(wd, '!clear', 'http://127.0.0.1:1');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('[conversation command: restart]');
    expect(result.stdout).not.toContain('[harness-command]');
    expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
  });
  for (const body of ['!compact', '!compact keep the current task', '!advisor opus', '!permission-mode plan']) {
    test(`refuses ${body} in a worker thread before the harness recorder`, async () => {
      const wd = setupThreadWorkdir();
      openPermissionMode(wd);
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
      expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', false)).exitCode).toBe(0);
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`[conversation command refused: ${body.split(' ')[0]} does not reach the resident from a task thread]`);
      expect(result.stdout).not.toContain('[harness-command]');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    });
  }
  for (const body of ['!clear', '!model sonnet']) {
    test(`${body} in a resident-owned thread is left to the harness recorder`, async () => {
      const wd = setupThreadWorkdir();
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
      expect((await openThreadTask(wd, 'discord:thread', 'resident', false)).exitCode).toBe(0);
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('[task thread discord:thread: owner=resident');
      expect(result.stdout).not.toContain('[conversation command');
    });
  }
  for (const body of ['!mute', '!unmute', '!restart']) {
    test(`${body} outside a task thread`, async () => {
      const wd = setupThreadWorkdir();
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.stdout).toContain('[conversation command outside a task thread]');
    });
  }
  test('non-allowed senders get no conversation annotations', async () => {
    const wd = setupThreadWorkdir();
    expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', false)).exitCode).toBe(0);
    for (const body of ['!help', '!mute', '!unmute', '!restart', '!model sonnet', '!effort high']) {
      const result = await pipe({ stdin: JSON.stringify({ prompt: threadEnvelope(body, 'stranger') }), cwd: wd.dir });
      expect(result.stdout).not.toContain('[conversation command');
      expect(result.stdout).not.toContain('[task thread');
    }
  });
  test('malformed conversation commands and !fork are ordinary text', async () => {
    const wd = setupThreadWorkdir();
    expect((await openThreadTask(wd, 'discord:thread', 'worker:a1b2c3d4e5f6a7b8c', false)).exitCode).toBe(0);
    for (const body of ['!mute now', '!restart now', '!fork task', '/mute']) {
      const result = await runThread(wd, body, 'http://127.0.0.1:1');
      expect(result.stdout).toContain('[task thread');
      expect(result.stdout).not.toContain('[conversation command:');
    }
  });
});


describe('shared chat task routing', () => {
  test('two open DM tasks are listed separately from requester-bound tasks', async () => {
    const wd = setupChannelWorkdir();
    for (const title of ['Renew domain', 'Review invoice']) {
      expect((await openTask(wd.dir, hermit(wd.dir), ['--title', title, '--owner', `helper:${title === 'Renew domain' ? 'domain' : 'invoice'}`, '--requester', 'telegram:u1', '--conversation', 'telegram:12345'])).exitCode).toBe(0);
    }
    const records = readTasks(hermit(wd.dir));
    for (const record of records) {
      Object.assign(record, { waiting_on: 'telegram:u1', waiting_since: new Date().toISOString(), result: 'Done', result_at: new Date().toISOString(), result_rev: 1 });
      fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
    }
    const result = await run(wd, 'continue', 'http://127.0.0.1:1');
    expect(result.stdout).toContain('[open tasks in this chat: total=2 omitted=0;');
    expect(result.stdout).not.toContain('[task thread');
    expect(result.stdout).toContain('a message continuing one of these steers it; new work opens its own task; if unsure which, ask once naming them.');
    expect(result.stdout.match(/\[waiting task /g)).toHaveLength(1);
    for (const record of records) {
      expect(result.stdout).toContain(record.handle);
      expect(result.stdout).toContain(`${record.id} result_rev=1 actor=telegram:u1`);
    }
    expect(result.stdout).toContain('\n[bound tasks:');
    expect((await run(wd, '!mute', 'http://127.0.0.1:1')).stdout).toContain('[conversation command outside a task thread]');
    writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
    expect((await run(wd, '!clear', 'http://127.0.0.1:1')).stdout).not.toContain('[conversation command: restart]');
  });

  test.each([['telegram', '12345', 'u1'], ['discord', '400000000000000001', '100000000000000001'], ['imessage', 'iMessage;-;+1555', '+1555']])('the waiting line of a %s chat carries its key and sender id', async (source, chat, user) => {
    const wd = trackedWorkdir();
    const dir = hermit(wd.dir);
    fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { [chat]: { type: 1 } } } }));
    mutateTask(dir, 'open', undefined, { requester: `${source}:${user}`, title: 'Draft the note', done: 'Accepted', conversation: `${source}:${chat}` }, '');
    const [record] = readTasks(dir);
    Object.assign(record, { waiting_on: 'requester', waiting_since: new Date().toISOString(), result: 'Done', result_at: new Date().toISOString(), result_rev: 1 });
    fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
    const context = async (sender: string, config: object) => {
      const prompt = `<channel source="${source}" chat_id="${chat}"${sender}>ok</channel>`;
      return (await stageOn({ dir, prompt, envelope: parseChannelEnvelope(prompt), transcriptPath: null,
        config: () => ({ channels: { [source]: config } }), runtime: () => ({}) } as any))?.context ?? '';
    };
    const known = await context(` user_id="${user}"`, { allowed_users: [user] });
    const claim = `--chat '${source}:${chat}' --user ${user}`;
    expect(known).toContain(`task answer .hermit <id> ${claim} --reply <token>`);
    expect(known).toContain(`task note .hermit <id> --clear-waiting ${claim};`);
    expect(known).toContain(`--actor <actor> ${claim} --result-rev`);
    expect(known).not.toContain('<chat>');
    for (const [sender, printed] of [['', '<user>'], [' user="O\'Neil"', '<user>'], [' user="~"', '<user>'], [' user="Ann Lee"', '<user>'], [' user="--local"', '<user>'],
      [' user="Жанна२"', 'Жанна२'], [' user="田中"', '田中']]) {
      expect(await context(sender!, {})).toContain(`task answer .hermit <id> --chat '${source}:${chat}' --user ${printed} --reply <token>`);
    }
  });

  test('a result-less waiting DM row offers no confirmed close and keeps its last worker', async () => {
    const wd = setupChannelWorkdir();
    expect((await openTask(wd.dir, hermit(wd.dir), ['--title', 'Pick supplier', '--owner', 'resident', '--requester', 'telegram:u1', '--conversation', 'telegram:12345'])).exitCode).toBe(0);
    const [record] = readTasks(hermit(wd.dir));
    Object.assign(record, { waiting_on: 'telegram:u1', waiting_since: new Date().toISOString(), last_worker: 'a1b2c3d4e5f6a7b8c' });
    fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
    const result = await run(wd, 'use the October list', 'http://127.0.0.1:1');
    expect(result.stdout).toContain(`[waiting task ${record.id} last_worker=a1b2c3d4e5f6a7b8c actor=telegram:u1;`);
    expect(result.stdout).not.toContain('--by confirmed');
  });
});


test('five waiting DM rows cost less than twice the single-record thread context', async () => {
  const wd = setupThreadWorkdir();
  const dir = hermit(wd.dir);
  for (let i = 0; i < 5; i++) {
    if (i === 1) fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 1 } } } }));
    expect((await openTask(wd.dir, dir, ['--title', `Task ${i}`, '--owner', 'resident', '--requester', 'discord:u1', '--conversation', 'discord:thread'])).exitCode).toBe(0);
  }
  for (const record of readTasks(dir)) {
    Object.assign(record, { waiting_on: 'discord:u1', waiting_since: new Date().toISOString(), result: 'Finished work', result_at: new Date().toISOString(), result_rev: 1 });
    fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
  }
  const prompt = threadEnvelope('continue');
  const ctx = () => ({ dir, prompt, envelope: parseChannelEnvelope(prompt), transcriptPath: null, config: () => ({ channels: { discord: { allowed_users: ['u1'] } } }), runtime: () => ({}) });
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 11, parent_id: 'parent', guild_id: 'guild' } } } }));
  const otherRecords = readTasks(dir).slice(1);
  for (const record of otherRecords) fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask({ ...record, conversation: null }));
  const single = (await stageOn(ctx()))?.context ?? '';
  for (const record of otherRecords) fs.writeFileSync(hermit(wd.dir, 'tasks', `${record.id}.md`), encodeTask(record));
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { thread: { type: 1 } } } }));
  const shared = (await stageOn(ctx()))?.context ?? '';
  expect(shared).toContain('total=5 omitted=0');
  expect(shared.length).toBeLessThan(single.length * 2);
  // Measured: single=667 chars, shared-five=1161 chars.
  console.log(`waiting context chars: single=${single.length}, shared-five=${shared.length}`);
});

test('a primary sender sees the count of admin decisions including unscoped ones', async () => {
  const wd = trackedWorkdir();
  const dir = hermit(wd.dir);
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { dm: { type: 1 }, other: { type: 0 } } } }));
  const admin = (conversation?: string) => mutateTask(dir, 'open', undefined, { requester: 'agent', title: 'Question', done: 'Answered', 'waiting-on': 'admin',
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1 }), ...(conversation ? { conversation } : {}) }, '');
  mutateTask(dir, 'open', undefined, { requester: 'agent', kind: 'proposal', title: 'Unscoped proposal', done: 'Done' }, '');
  admin('discord:dm');
  admin('discord:other');
  const asked = readTasks(dir).find(task => task.conversation === 'discord:dm')!.waiting_since;
  const here = ` (asked in this chat: "Question" at ${asked})`;
  const context = async (user: string, channel: object = {}) => {
    const old = { channels: { discord: { operators: ['u1'], allowed_users: ['u1', 'u2'], maintainer_channel_id: 'lab', ...channel } } };
    const settings = upgraded(old);
    fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(settings));
    const prompt = `<channel source="discord" chat_id="dm" user="${user}" user_id="${user}">hello</channel>`;
    return (await stageOn({ dir, prompt, envelope: parseChannelEnvelope(prompt), transcriptPath: null,
      config: () => settings, runtime: () => ({}) } as any))?.context ?? '';
  };
  // Only the one that came up here was asked here so far; once the others are too, all count.
  expect(await context('u1', { maintainer_channel_id: 'dm' })).toContain('waiting on you: 1');
  markAsked(dir, 'discord:dm');
  expect(await context('u1', { maintainer_channel_id: 'dm' })).toContain(`[admin decisions waiting on you: 3${here}; answer with .hermit/bin/hermitd-run task answer .hermit --chat 'discord:dm' --user u1 --reply <token>]`);
  expect(await context('u2', { maintainer_channel_id: 'dm' })).not.toContain('admin decisions waiting');
  // Asked in the lab chat, none of them waits on a reply here.
  fs.rmSync(hermit(wd.dir, 'state', 'decision-deliveries.json'));
  markAsked(dir, 'discord:lab');
  expect(await context('u1')).not.toContain('admin decisions waiting');
  // With no chat for these questions they wait on the host, and no turn names one, not even where it came up.
  const none = await context('u1', { maintainer_channel_id: undefined });
  expect(none).not.toContain('admin decisions waiting');
  expect(none).not.toContain('Question');
});

test('a waiting proposal is named with its time, only in the chat that was asked', async () => {
  const wd = trackedWorkdir();
  const dir = hermit(wd.dir);
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { dm: { type: 1 } } } }));
  for (const [title, conversation] of [['Arquivar relatórios', 'discord:dm'], ['Private to another chat', 'discord:other']]) {
    mutateTask(dir, 'open', undefined, { requester: 'agent', kind: 'proposal', title, done: 'Done', conversation }, '');
  }
  const asked = readTasks(dir).find(task => task.conversation === 'discord:dm')!.waiting_since;
  const settings = upgraded({ channels: { discord: { operators: ['u1'], allowed_users: ['u1', 'u2'], maintainer_channel_id: 'dm' } } });
  fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(settings));
  for (const user of ['u1', 'u2']) {
    const prompt = `<channel source="discord" chat_id="dm" user="${user}" user_id="${user}">sim</channel>`;
    const context = (await stageOn({ dir, prompt, envelope: parseChannelEnvelope(prompt), transcriptPath: null,
      config: () => settings, runtime: () => ({}) } as any))?.context ?? '';
    expect(context).toContain(` (asked in this chat: "Arquivar relatórios" at ${asked}); answer with`);
    expect(context).not.toContain('Private to another chat');
  }
});


for (const scenario of [
  { name: 'allowed sender in shared chat with open task stays awake', user: 'u1', conversation: 'discord:dm', blocked: false },
  { name: 'unauthorized sender in shared chat stays blocked', user: 'stranger', conversation: 'discord:dm', blocked: true },
  { name: 'bound task in another chat grants no passive admission', user: 'u1', conversation: 'discord:other', blocked: true },
]) test(scenario.name, async () => {
  const wd = trackedWorkdir();
  fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { discord: { allowed_users: ['u1'], passive_chats: ['dm'], bot_user_id: '777' } } })));
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { dm: { type: 1 } } } }));
  expect((await openThreadTask(wd, scenario.conversation, 'helper:review', false)).exitCode).toBe(0);
  const result = await pipe({ stdin: JSON.stringify({ prompt: `<channel source="discord" chat_id="dm" user="${scenario.user}" user_id="${scenario.user}">continue</channel>` }), cwd: wd.dir });
  expect(result.exitCode).toBe(0);
  if (scenario.blocked) expect(JSON.parse(result.stdout).decision).toBe('block');
  else {
    expect(result.stdout).toContain('[open tasks in this chat:');
    expect(result.stdout).toContain('[channel reply reminder]');
  }
});

for (const [format, ts, sent] of [
  ['UTC', (at: Date) => at.toISOString(), true],
  ['no milliseconds', (at: Date) => at.toISOString().replace(/\.\d+Z/, 'Z'), true],
  ['offset', (at: Date) => new Date(at.getTime() + 3600000).toISOString().replace('Z', '+01:00'), true],
  ['missing', () => null, false],
  ['epoch seconds', (at: Date) => (at.getTime() / 1000).toFixed(6), false],
  ['epoch milliseconds', (at: Date) => String(at.getTime()), false],
  ['RFC 2822', (at: Date) => at.toUTCString(), false],
  ['a word', () => 'yesterday', false],
  ['no zone', (at: Date) => at.toISOString().slice(0, -1), false],
  ['future', () => '2099-01-01T00:00:00.000Z', false],
] as const) {
  test(`a message is kept, found and recoverable when the channel sends its time as ${format}`, async () => {
    const wd = setupChannelWorkdir();
    const dir = hermit(wd.dir);
    const started = Date.now();
    const at = new Date(Math.floor(started / 1000) * 1000 - 60000);
    const value = ts(at);
    await pipe({ cwd: wd.dir, stdin: JSON.stringify({ prompt: `<channel source="telegram" chat_id="12345" user="u1"${value === null ? '' : ` ts="${value}"`}>hello</channel>` }) });

    const [row] = channelRows(dir).rows;
    if (sent) expect(row.ts).toBe(at.toISOString());
    else expect(Date.parse(row.ts)).toBeGreaterThanOrEqual(started);
    expect(inboundSince(dir, new Date(started - 3600000).toISOString())).toHaveLength(1);
    expect(historyFor(dir, 'telegram:12345')?.rows.map(r => r.text)).toEqual(['hello']);
    expect(prune(dir, 90)).toEqual({ ok: true, deleted: 0 });
    expect((await reconcileChannels(dir, Date.now() + 7 * 3600000)).pending).toBe(false);
  });
}

for (const scenario of ['admitted', 'non-allowed', 'logging-off', 'guest', 'shutdown', 'status', 'passive', 'muted', 'harness'] as const) {
  test(`recovery records only admitted channel prompts: ${scenario}`, async () => {
    const wd = setupChannelWorkdir(scenario === 'logging-off' ? { log_chats: false } : scenario === 'passive' ? { passive_chats: ['12345'] } : {});
    if (scenario === 'guest') markGuest(hermit(wd.dir, 'state'), 'guest-session');
    if (scenario === 'shutdown') writeRuntime(wd, PENDING_SHUTDOWN);
    if (scenario === 'muted') {
      fs.writeFileSync(hermit(wd.dir, 'config.json'), JSON.stringify(upgraded({ channels: { telegram: { allowed_users: ['u1'], attributes: { thread_id: 'topic' } } } })));
      mutateTask(hermit(wd.dir), 'open', undefined, { owner: 'resident', requester: 'telegram:u1', conversation: 'telegram:12345~one', title: 'Work', done: 'Complete', muted: 'true' }, '');
    }
    const stub = startHttpStub();
    try {
      const prompt = scenario === 'muted' ? '<channel source="telegram" chat_id="12345" user="u1" topic="one">hello</channel>'
        : envelope(scenario === 'status' ? '!status' : 'hello', scenario === 'non-allowed' ? 'stranger' : 'u1');
      const result = scenario === 'harness'
        ? await runScript('harness-mod.ts', { cwd: wd.dir, args: ['intake', 'session', prompt] })
        : await runScript('user-prompt-pipeline.ts', { cwd: wd.dir, stdin: JSON.stringify({ prompt, session_id: scenario === 'guest' ? 'guest-session' : undefined }), env: { HERMIT_TELEGRAM_API_URL: stub.url } });
      expect(result.exitCode).toBe(0);
      expect(fs.existsSync(hermit(wd.dir, 'state', 'channel-unfinished.json'))).toBe(scenario === 'admitted');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'recovery-pending'))).toBe(scenario === 'admitted');
    } finally { stub.stop(); }
  });
}


for (const timestamp of [undefined, '2026-11-14T00:00:00.000Z']) test(`admission keeps the unanswered message in recovery history: ts=${timestamp}`, async () => {
  const wd = setupChannelWorkdir();
  const prompt = `<channel source="telegram" chat_id="12345" user="u1"${timestamp ? ` ts="${timestamp}"` : ''}>Please answer this</channel>`;
  const result = await pipe({ cwd: wd.dir, stdin: JSON.stringify({ prompt }) });
  expect(result.exitCode).toBe(0);
  const { historyFor } = await import('../scripts/lib/channel-recovery');
  expect(historyFor(hermit(wd.dir), 'telegram:12345')?.rows.map(row => row.text)).toContain('Please answer this');
});

const FIRST_CHAT_RESIDENT = 'resident-first';

function firstChatFixture(wd: Workdir, missingPrompt = false) {
  const root = path.join(wd.dir, 'plugin-fixture');
  fs.mkdirSync(path.join(root, 'prompts'), { recursive: true });
  if (!missingPrompt) fs.writeFileSync(path.join(root, 'prompts/first-chat.md'), 'FIRST_CHAT_FIXTURE');
  const marker = hermit(wd.dir, 'state/first-chat-pending.json');
  fs.writeFileSync(marker, JSON.stringify({ private_chats: [{ channel: 'telegram', chat_id: '12345', sender_id: 'u1' }] }));
  writeRuntime(wd, { cc_session_id: FIRST_CHAT_RESIDENT });
  return { root, marker };
}

for (const scenario of ['terminal', 'private', 'guest', 'guest-question', 'notification', 'routine', 'heartbeat',
  'unrecorded', 'group-home', 'non-allowed', 'slash', 'bang', 'shutdown', 'block', 'empty', 'missing-file', 'setup-session',
  'qualified-source'] as const) {
  test(`first-chat pipeline admission: ${scenario}`, async () => {
    const wd = setupChannelWorkdir();
    const { root, marker } = firstChatFixture(wd, scenario === 'missing-file');
    if (scenario === 'guest') markGuest(hermit(wd.dir, 'state'), 'guest-first');
    if (scenario === 'shutdown') writeRuntime(wd, { ...PENDING_SHUTDOWN, cc_session_id: FIRST_CHAT_RESIDENT });
    let prompt = 'Hello';
    if (scenario === 'private') prompt = envelope('Hello');
    if (scenario === 'qualified-source') prompt = envelope('Hello').replace('source="telegram"', 'source="plugin:telegram:telegram"');
    if (scenario === 'guest-question') prompt = 'What happened last time?';
    if (scenario === 'notification') prompt = '<task-notification>done</task-notification>';
    if (scenario === 'routine') prompt = '[hermit-routine:test] run';
    if (scenario === 'heartbeat') prompt = 'HEARTBEAT_EVALUATE';
    if (scenario === 'unrecorded') prompt = envelope('Hello', 'u1', '987');
    if (scenario === 'group-home') {
      const file = hermit(wd.dir, 'config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.channels.telegram.default_chat_id = '-987';
      fs.writeFileSync(file, JSON.stringify(config));
      prompt = envelope('Hello', 'u1', '-987');
    }
    if (scenario === 'non-allowed') prompt = envelope('Hello', 'stranger');
    if (scenario === 'slash') prompt = envelope('/status');
    if (scenario === 'bang') prompt = envelope('!pause');
    if (scenario === 'block') prompt = envelope('!status');
    if (scenario === 'empty') prompt = '';
    const stub = startHttpStub();
    try {
      const invoke = () => runScript('user-prompt-pipeline.ts', {
        cwd: wd.dir, stdin: JSON.stringify({ prompt, session_id: scenario === 'guest' ? 'guest-first' : scenario === 'setup-session' ? 'hatch-session' : FIRST_CHAT_RESIDENT }),
        env: { CLAUDE_PLUGIN_ROOT: root, HERMIT_TELEGRAM_API_URL: stub.url },
      });
      const result = await invoke();
      expect(result.exitCode).toBe(0);
      const eligible = scenario === 'terminal' || scenario === 'guest-question' || scenario === 'private' || scenario === 'qualified-source';
      expect(result.stdout.includes('FIRST_CHAT_FIXTURE')).toBe(eligible);
      expect(fs.existsSync(marker)).toBe(!eligible);
      if (eligible) expect((await invoke()).stdout).not.toContain('FIRST_CHAT_FIXTURE');
    } finally { stub.stop(); }
  });
}

test('two subprocess first-chat claims inject only once', async () => {
  const wd = trackedWorkdir();
  const { root, marker } = firstChatFixture(wd);
  const invoke = () => runScript('user-prompt-pipeline.ts', {
    cwd: wd.dir, stdin: JSON.stringify({ prompt: 'Hello', session_id: FIRST_CHAT_RESIDENT }), env: { CLAUDE_PLUGIN_ROOT: root },
  });
  const results = await Promise.all([invoke(), invoke()]);
  expect(results.map(r => r.exitCode)).toEqual([0, 0]);
  expect(results.filter(r => r.stdout.includes('FIRST_CHAT_FIXTURE'))).toHaveLength(1);
  expect(fs.existsSync(marker)).toBe(false);
});

test('chat commands respect helper thread routing and appear in help', async () => {
  for (const owner of ['resident', 'worker:a1b2c3d4e5f6a7b8c', 'helper:review']) {
    const wd = setupThreadWorkdir();
    const file = hermit(wd.dir, 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.chat_commands = { $access: 1, issues: {}, helpercmd: { session: 'helper' }, hidden: { enabled: false }, model: { enabled: false } };
    fs.writeFileSync(file, JSON.stringify(config));
    expect((await openThreadTask(wd, 'discord:thread', owner, false)).exitCode).toBe(0);
    const resident = await runThread(wd, '!issues', '');
    expect(resident.stdout.includes('does not reach the resident')).toBe(owner.startsWith('helper:'));
    const helper = await runThread(wd, '!helpercmd', '');
    expect(helper.stdout).not.toContain('does not reach the resident');
    const help = (await runThread(wd, '!help', '')).stdout;
    expect(help).toContain('[chat commands: issues, helpercmd]');
    expect(help).toContain('[chat commands off: hidden, model]');
  }
});

for (const off of [true, false]) {
  const reason = off ? 'it is off' : 'only the owner can do it, on the host';
  for (const [command, body] of [
    ['pause', '!pause'], ['status', '!status'], ['help', '!help'],
    ['clear', '!clear'], ['permission-mode', '!permission-mode auto'], ['report', '!report'],
    ['doctor', '!doctor'], ['doctor', '!checkup'],
  ]) {
    test(`${body} carries one refusal when ${reason}`, async () => {
      const wd = setupThreadWorkdir();
      const file = hermit(wd.dir, 'config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.chat_commands = { $access: 1, ...((off || command === 'report') && { [command]: off ? { enabled: false } : {} }) };
      if (!off) config.grants = { [commandAction(command)]: [] };
      fs.writeFileSync(file, JSON.stringify(config));
      writeRuntime(wd, { runtime_mode: 'headless', tmux_session: 'hermit-test' });
      if (command === 'clear') expect((await openThreadTask(wd, 'discord:thread', 'helper:review', false)).exitCode).toBe(0);
      const result = await runThread(wd, body, '');
      expect(result.exitCode).toBe(0);
      expect(result.stdout.match(/\[control\]/g)).toHaveLength(1);
      expect(result.stdout).toContain(`${body.split(' ')[0]} refused: ${reason}. Tell the sender in one line, in their language.`);
      expect(result.stdout).not.toContain('[conversation command:');
      expect(result.stdout).not.toContain('Deterministic delivery');
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pause.json'))).toBe(false);
      expect(fs.existsSync(hermit(wd.dir, 'state', 'pending-harness-command.json'))).toBe(false);
    });
  }
}

test('where the lab closed new work or steering, the agent is told to refuse it and who may', async () => {
  const wd = trackedWorkdir();
  const dir = hermit(wd.dir);
  fs.writeFileSync(hermit(wd.dir, 'state', 'channel-chats.json'), JSON.stringify({ discord: { chats: { dm: { type: 1 } } } }));
  mutateTask(dir, 'open', undefined, { requester: 'discord:u1', title: 'Report', done: 'Sent', conversation: 'discord:dm' }, '');
  const context = async (user: string, chat_grants: object) => {
    const prompt = `<channel source="discord" chat_id="dm" user="${user}" user_id="${user}">do this instead</channel>`;
    return (await stageOn({ dir, prompt, envelope: parseChannelEnvelope(prompt), transcriptPath: null, runtime: () => ({}), config: () => ({
      channels: { discord: { operators: ['u1'] } }, groups: { leads: ['discord:u1'] }, chat_grants, chat_commands: { $access: 1 } }) }))?.context ?? '';
  };
  expect(await context('u2', {})).not.toContain('refused');
  const closed = { 'discord:dm': { 'work:ask': ['leads'], 'work:steer': ['leads'] } };
  for (const rules of [closed, { 'discord:dm': { 'work:*': ['leads'] } }]) {
    const told = await context('u2', rules);
    expect(told).toMatch(/New work refused: .*leads/);
    expect(told).toMatch(/Steering this task refused: .*leads/);
    expect(await context('u1', rules)).not.toContain('refused');
  }
});
