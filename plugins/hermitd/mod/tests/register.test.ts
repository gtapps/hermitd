import { expect, mock, test } from 'claude-code/testing';
import { bridge, classifyStdout, isCommandPrompt, judgeAgentMod, answersLimitMenu } from '../register';
import type { ModelForkResult, ProcessRunResult } from 'claude-code';

// Complete event inputs, so each test states only the fields the mod reads.
const ran = (stdout: string): { value: ProcessRunResult } => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } });
const completed = (turnId: string, agentId?: string) => ({ turnId, agentId, reason: 'answer' as const, answer: '', durationMs: 0, isAborted: false });

const channel = (body: string) => ({ text: `<channel source="telegram" chat_id="12345" user="u1">${body}</channel>`, origin: { kind: 'channel' as const, server: 'telegram' }, wait: false });
type Cmd = { command: string; arg: string | null };
const entry = (id: string, commands: Cmd[], extra: object = {}) => ({ id, source: 'chat', commands, reply_to: { source: 'telegram', chat_id: '12345' }, ...extra });

// The bridge and the queue directory as the engine's host would answer them. `queue`
// is what the directory lists; `claim` hands out its head (a pause first) unless overridden.
function rig(on: any, options: { id?: () => string; handlers?: Record<string, (payload: string) => unknown> } = {}) {
  const calls: string[] = [];
  const payloads: Record<string, any[]> = {};
  const queue: any[] = [];
  const commands: string[] = [];
  const inits: { cwd?: string }[] = [];
  const files: Record<string, string> = {};
  on('session.root', () => ({ value: '/work' }));
  on('session.id', () => ({ value: options.id?.() ?? 'resident' }));
  on('session.start', () => ({ cwd: '/work' }));
  on('turn.start', ($: unknown, e: any) => ({ turnId: e.turnId }));
  on('process.run', ($: unknown, e: any) => {
    const verb = e.argv[3];
    calls.push(verb);
    inits.push(e.init);
    (payloads[verb] ??= []).push(e.argv[5] ? (() => { try { return JSON.parse(e.argv[5]); } catch { return e.argv[5]; } })() : undefined);
    const handler = options.handlers?.[verb];
    let out: unknown;
    if (handler) out = handler(e.argv[5]);
    else if (verb === 'loaded') out = { decision: 'ok', state: '/state', session_id: e.argv[4] };
    else if (verb === 'recover') out = { decision: 'pass' };
    else if (verb === 'claim') {
      const pauseOnly = e.argv[5] === 'pause';
      const index = queue.findIndex(q => q.source === 'pause' || q.source === 'cancel');
      const pick = index >= 0 ? index : pauseOnly ? -1 : queue.length ? 0 : -1;
      out = pick >= 0 ? { decision: 'run', ...queue.splice(pick, 1)[0] } : { decision: 'pass' };
    } else out = { decision: 'ok' };
    return ran(JSON.stringify(out));
  });
  on('fs.list', ($: unknown, e: any) => ({ value: e.path === '/state'
    ? Object.keys(files).filter(file => file.startsWith('/state/') && !file.slice(7).includes('/')).map(file => ({ name: file.slice(7), kind: 'file', size: 1, mtimeMs: 0, isLink: false }))
    : queue.map(q => ({ name: `${q.id}.json`, kind: 'file', size: 1, mtimeMs: 0, isLink: false })) }));
  on('fs.read', ($: unknown, e: any) => ({ value: files[e.path] ?? JSON.stringify(queue.find(q => e.path.endsWith(`/${q.id}.json`)) ?? {}) }));
  return { calls, payloads, queue, commands, inits, files };
}
const boot = ($: any) => $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' });
const finalized = (r: { payloads: Record<string, any[]> }) => r.payloads.finalize ?? [];

test('bridge processes use the session root when the shell cwd drifts', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => {
    r.queue.push(entry('c', [{ command: '/clear', arg: null }], { source: 'watchdog' }));
    return { decision: 'queued', id: 'c' };
  } } });
  on('session.cwd', () => ({ value: '/work/nested' }));
  on('command.run', () => ({}));
  expect((await $.prompt.submit(channel('!clear'))).drop).toBeDefined();
  await clock.settle();
  expect(r.calls).toEqual(['intake', 'loaded', 'recover', 'reconcile', 'claim']);
  expect(r.inits).toEqual(r.calls.map(() => ({ cwd: '/work' })));
});

test('only the calls that can run a script review outlive the default process limit', async () => {
  const inits: Record<string, { cwd?: string; timeoutMs?: number }> = {};
  const $ = {
    plugin: { root: '/plugin' }, session: { id: async () => 'resident', root: async () => '/work' },
    process: { run: async (argv: string[], init: object) => { inits[argv[3]!] = init; return { exitCode: 0, stdout: '{}', stderr: '' }; } },
  } as any;
  for (const verb of ['mod-review', 'command-run', 'claim', 'intake', 'finalize']) await bridge($, verb);
  const long = { cwd: '/work', timeoutMs: 300_000 };
  const short = { cwd: '/work' };
  expect(inits).toEqual({ 'mod-review': long, 'command-run': long, claim: short, intake: short, finalize: short });
});

test('composer and ordinary channel prompts never start a process', async ($, on) => {
  on('prompt.submit', ($, e) => ({ text: e.text }));
  let calls = 0;
  on('process.run', () => { calls++; return ran('{}'); });
  expect(await $.prompt.submit({ text: '!clear', origin: { kind: 'composer' }, wait: false })).toEqual({ text: '!clear' });
  await $.prompt.submit(channel('hello'));
  expect(calls).toBe(0);
  for (const text of ['!clear', '<@777> !model sonnet', '!effort@bot high', '@bot !advisor opus']) {
    expect(isCommandPrompt(channel(text).text)).toBe(true);
  }
  expect(isCommandPrompt(channel('please !clear').text)).toBe(false);
});

test('non-channel origins cannot submit a channel envelope', async ($, on) => {
  let reached = 0;
  let calls = 0;
  on('prompt.submit', ($, e) => { reached++; return { text: e.text }; });
  on('process.run', () => { calls++; return ran('{}'); });
  const prompt = channel('hello');
  for (const kind of ['peer', 'unclassified', 'composer'] as const) {
    expect((await $.prompt.submit({ ...prompt, origin: { kind } })).drop).toBeDefined();
    expect(reached).toBe(0);
    expect(calls).toBe(0);
  }
  expect(await $.prompt.submit(prompt)).toEqual({ text: prompt.text });
  expect(reached).toBe(1);
  expect(calls).toBe(0);
});

test('only an eval run takes a channel envelope from another origin', async ($, on) => {
  on('prompt.submit', ($, e) => ({ text: e.text }));
  let env: Record<string, string> | null = {};
  on('env.get', ($: unknown, e: any) => { if (!env) throw new Error('unavailable'); return { value: env[e.name] }; });
  const passes = async (vars: Record<string, string> | null) => {
    env = vars;
    return (await $.prompt.submit({ ...channel('hello'), origin: { kind: 'composer' } })).drop === undefined;
  };
  expect(await passes({ EVAL_HERMIT_RESIDENT: '1' })).toBe(true);
  for (const live of [{ HERMIT_RESIDENT: '1', HERMIT_MANAGED: '1' }, { HERMIT_RESIDENT: '1' }, { HERMIT_MANAGED: '1' }, { CLAUDE_JOB_DIR: '/job' }] as Record<string, string>[]) {
    expect(await passes({ EVAL_HERMIT_RESIDENT: '1', ...live })).toBe(false);
  }
  expect(await passes({})).toBe(false);
  expect(await passes(null)).toBe(false);
});

async function modelRows($: any, door = 'command') {
  for (const [uuid, content] of [
    ['command', '<command-name>/model</command-name><command-args>sonnet</command-args>'],
    ['stdout', '<local-command-stdout>Set model to sonnet</local-command-stdout>'],
  ]) {
    await $.session.append({ door, origin: { kind: 'engine' }, message: { type: 'system', content: [{ type: 'text', text: content }] }, uuid });
  }
}

test('intake queues through the bridge, then runs and waits for model switch evidence', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => { r.queue.push(entry('m1', [{ command: '/model', arg: 'sonnet' }])); return { decision: 'queued', id: 'm1' }; } } });
  let release!: () => void;
  on('command.run', ($, e) => { r.calls.push(e.command); return new Promise(resolve => { release = () => resolve({}); }); });
  expect((await $.prompt.submit(channel('!model sonnet'))).drop).toBeDefined();
  expect(r.calls).toEqual(['intake']);
  await clock.settle();
  expect(r.calls).toEqual(['intake', 'loaded', 'recover', 'reconcile', 'claim', 'model']);
  await modelRows($);
  await clock.settle();
  expect(finalized(r)).toEqual([]);
  release();
  await clock.settle();
  expect(finalized(r)).toEqual([{ id: 'm1', legs: [{ command: '/model', status: 'ok', text: 'Set model to sonnet' }] }]);
});

test('one timer; requests run in order and an uncertain model skips the dependent effort', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('a', [{ command: '/model', arg: 'bad' }, { command: '/effort', arg: 'high' }]), entry('b', [{ command: '/model', arg: 'sonnet' }]));
  await boot($);
  await boot($);
  await clock.advance(2000);
  expect(r.calls.filter(c => c === 'claim')).toHaveLength(1);
  expect(r.commands).toEqual(['model']);
  await clock.advance(120000);
  expect(finalized(r)[0]).toEqual({ id: 'a', legs: [{ command: '/model', status: 'unknown', text: 'deadline reached' }] });
  await clock.advance(2000);
  expect(r.commands).toEqual(['model', 'model']);
  await modelRows($, 'prompt');
  await clock.settle();
  expect(finalized(r)).toHaveLength(1);
  await modelRows($);
  await clock.settle();
  expect(finalized(r).map(f => f.legs[0].status)).toEqual(['unknown', 'ok']);
});

test('the deadline records unknown but keeps the slot until the run settles', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  let release: () => void = () => undefined;
  on('command.run', ($, e) => { r.commands.push(e.command); return new Promise(resolve => { release = () => resolve({}); }); });
  r.queue.push(entry('a', [{ command: '/advisor', arg: 'opus' }]), entry('b', [{ command: '/advisor', arg: 'sonnet' }]));
  await boot($);
  await clock.advance(2000);
  await clock.advance(120000);
  expect(finalized(r).map(f => f.id)).toEqual(['a']);
  await clock.advance(10000);
  expect(r.commands).toEqual(['advisor']);
  expect(r.calls.filter(c => c === 'claim')).toHaveLength(1);
  release();
  await clock.advance(2000);
  expect(r.commands).toEqual(['advisor', 'advisor']);
});

test('a rejected model reports failed from its engine-origin rows, without the deadline', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  const row = (content: string, uuid: string, origin: any = { kind: 'engine' }, type = 'system') =>
    $.session.append({ message: { type, content: [{ type: 'text', text: content }] }, door: 'command', origin, uuid } as any);
  r.queue.push(entry('a', [{ command: '/model', arg: 'low' }]));
  await boot($);
  await clock.advance(2000);
  expect(r.commands).toEqual(['model']);
  // A row naming another command never counts as this run's output.
  await row('<command-name>/reload-plugins</command-name><command-args></command-args>', 'a');
  await row('<local-command-stdout>Reloaded</local-command-stdout>', 'b');
  await row('<command-name>/model</command-name><command-args>low</command-args>', 'c', { kind: 'peer' });
  await row("<local-command-stdout>Model 'low' not found</local-command-stdout>", 'd', { kind: 'peer' });
  await row('<command-name>/model</command-name><command-args>low</command-args>', 'g', { kind: 'engine' }, 'user');
  await row("<local-command-stdout>Model 'low' not found</local-command-stdout>", 'h', { kind: 'engine' }, 'user');
  await clock.settle();
  expect(finalized(r)).toEqual([]);
  await row('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>low</command-args>', 'e');
  await row("<local-command-stdout>Model 'low' not found</local-command-stdout>", 'f');
  await clock.settle();
  expect(finalized(r)[0].legs[0]).toMatchObject({ command: '/model', status: 'failed', text: "Model 'low' not found" });
});

test('a rejected run finalizes failed with the rejection text', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  // A thrown hook is how the kit rejects the run, as the engine does after an operator's Escape.
  on('command.run', () => { throw new Error('the session was stopped and nobody has sent input since'); });
  r.queue.push(entry('w', [{ command: '/compact', arg: 'focus on unfinished work' }], { source: 'watchdog' }));
  await boot($);
  await clock.advance(2000);
  expect(finalized(r)[0].legs[0]).toMatchObject({ command: '/compact', status: 'failed' });
  expect(finalized(r)[0].legs[0].text).not.toBe('');
  expect(r.calls).not.toContain('leg');
});

test('a main turn gates the queue; a subagent turn does not', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('a', [{ command: '/advisor', arg: 'opus' }]));
  await boot($);
  await $.turn.start({ text: '', turnId: 'main' });
  await clock.advance(4000);
  expect(r.calls).not.toContain('claim');
  await $.turn.start({ text: '', turnId: 'sub', agentId: 'worker' });
  await $.turn.complete(completed('sub', 'worker'));
  await clock.advance(2000);
  expect(r.calls).not.toContain('claim');
  await $.turn.complete(completed('main'));
  await clock.advance(2000);
  expect(r.commands).toEqual(['advisor']);
});

test('a request queued mid-turn is claimed on the main turn.complete, not on a subagent one', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  await boot($);
  await $.turn.start({ text: '', turnId: 'main' });
  r.queue.push(entry('a', [{ command: '/advisor', arg: 'opus' }]));
  await $.turn.complete(completed('sub', 'worker'));
  await clock.settle();
  expect(r.calls).not.toContain('claim');
  await $.turn.complete(completed('main'));
  await clock.settle();
  expect(r.commands).toEqual(['advisor']);
});

test('only an interrupted main turn reports its end to the bridge', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  await boot($);
  await $.turn.complete(completed('main'));
  await $.turn.complete({ ...completed('sub', 'worker'), reason: 'aborted', isAborted: true });
  await clock.settle();
  expect(r.calls).not.toContain('turn-end');
  const before = clock.now();
  await $.turn.complete({ ...completed('main'), reason: 'aborted', isAborted: true });
  await clock.settle();
  expect(r.payloads['turn-end']).toEqual([{ at: before, reason: 'aborted' }]);
});

test('a pause aborts the running main turn at once, ahead of queued work', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  const aborted: string[] = [];
  on('turn.abort', ($, e) => { aborted.push(e.turnId); return { value: undefined }; });
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('a', [{ command: '/advisor', arg: 'opus' }]));
  await boot($);
  await $.turn.start({ text: '', turnId: 'main' });
  await clock.advance(2000);
  r.queue.push({ id: 'p', source: 'pause', commands: [] });
  await clock.advance(2000);
  expect(aborted).toEqual(['main']);
  expect(r.payloads.claim).toContain('pause');
  expect(finalized(r)).toEqual([{ id: 'p', legs: [{ command: 'turn.abort', status: 'ok', text: 'turn aborted' }] }]);
  expect(r.commands).toEqual([]);
});

test('a cancel aborts the running main turn mid-turn, ahead of queued work', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  const aborted: string[] = [];
  on('turn.abort', ($, e) => { aborted.push(e.turnId); return { value: undefined }; });
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('a', [{ command: '/advisor', arg: 'opus' }]));
  await boot($);
  await $.turn.start({ text: '', turnId: 'main' });
  await clock.advance(2000);
  r.queue.push({ id: 'c', source: 'cancel', commands: [], reply_to: { source: 'telegram', chat_id: '12345' } });
  await clock.advance(2000);
  expect(aborted).toEqual(['main']);
  expect(finalized(r)).toEqual([{ id: 'c', legs: [{ command: 'turn.abort', status: 'ok', text: 'turn aborted' }] }]);
  expect(r.commands).toEqual([]);
});

test('a pause with no turn in flight finalizes ok', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  r.queue.push({ id: 'p', source: 'pause', commands: [] });
  await boot($);
  await clock.advance(2000);
  expect(finalized(r)).toEqual([{ id: 'p', legs: [{ command: 'turn.abort', status: 'ok', text: 'no turn' }] }]);
});

test('an unchanged reload continues the batch and records leg progress', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('u', [{ command: '/reload-plugins', arg: null }, { command: '/hermitd:hermit-evolve', arg: 'unattended' }], { source: 'update' }));
  await boot($);
  await clock.advance(2000);
  expect(r.commands).toEqual(['reload-plugins']);
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: '<command-name>/reload-plugins</command-name><command-args></command-args>' }] }, door: 'command', origin: { kind: 'engine' }, uuid: 'x' } as any);
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: '<local-command-stdout>Reloaded: 7 plugins</local-command-stdout>' }] }, door: 'command', origin: { kind: 'engine' }, uuid: 'y' } as any);
  await clock.settle();
  expect(r.payloads.leg).toEqual([{ id: 'u', legs: [{ command: '/reload-plugins', status: 'ok', text: 'Reloaded: 7 plugins' }] }]);
  expect(r.commands).toEqual(['reload-plugins', 'hermitd:hermit-evolve']);
  expect(finalized(r)[0].legs.map((l: any) => [l.command, l.status])).toEqual([['/reload-plugins', 'ok'], ['/hermitd:hermit-evolve', 'ok']]);
  expect(finalized(r)[0].legs[1].submitted_at).toBeDefined();
});

test('a reload is confirmed from its own result when no transcript row arrives', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(e.command); return e.command === 'reload-plugins' ? { text: 'Reloaded: 7 plugins' } : {}; });
  r.queue.push(entry('u', [{ command: '/reload-plugins', arg: null }, { command: '/hermitd:hermit-evolve', arg: 'unattended' }], { source: 'update' }));
  await boot($);
  await clock.advance(2000);
  await clock.settle();
  expect(r.payloads.leg).toEqual([{ id: 'u', legs: [{ command: '/reload-plugins', status: 'ok', text: 'Reloaded: 7 plugins' }] }]);
  expect(r.commands).toEqual(['reload-plugins', 'hermitd:hermit-evolve']);
  expect(finalized(r)[0].legs.map((l: any) => l.status)).toEqual(['ok', 'ok']);
});

test('an unrecognized reload result is left to the transcript row', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(e.command); return e.command === 'reload-plugins' ? { text: '' } : {}; });
  r.queue.push(entry('u', [{ command: '/reload-plugins', arg: null }, { command: '/hermitd:hermit-evolve', arg: 'unattended' }], { source: 'update' }));
  await boot($);
  await clock.advance(2000);
  await clock.settle();
  expect(r.payloads.leg).toBeUndefined();
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: '<command-name>/reload-plugins</command-name><command-args></command-args>' }] }, door: 'command', origin: { kind: 'engine' }, uuid: 'x' } as any);
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: '<local-command-stdout>Reloaded: 7 plugins</local-command-stdout>' }] }, door: 'command', origin: { kind: 'engine' }, uuid: 'y' } as any);
  await clock.settle();
  expect(r.commands).toEqual(['reload-plugins', 'hermitd:hermit-evolve']);
  expect(finalized(r)[0].legs.map((l: any) => l.status)).toEqual(['ok', 'ok']);
});

test('a pass before the resident id is stamped is retried without SessionStart', async ($, on) => {
  const clock = mock.clock(on);
  let stamped = false;
  const r = rig(on, { handlers: { loaded: () => stamped ? { decision: 'ok', state: '/state', session_id: 'resident' } : { decision: 'pass' } } });
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  r.queue.push(entry('a', [{ command: '/hermitd:probe', arg: null }]));
  await boot($);
  await clock.advance(1000);
  expect(r.calls.filter(c => c === 'loaded')).toHaveLength(1);
  stamped = true;
  await clock.advance(3000);
  await clock.settle();
  expect(r.calls.filter(c => c === 'loaded')).toHaveLength(2);
  expect(r.commands).toEqual(['hermitd:probe']);
});

test('a fresh copy resumes the batch that recover hands back', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { recover: () => ({ decision: 'run', ...entry('u', [{ command: '/reload-plugins', arg: null }, { command: '/hermitd:hermit-evolve', arg: 'unattended' }], { source: 'update' }), legs: [{ command: '/reload-plugins', status: 'ok', text: 'Reloaded to 2.0.0' }] }) } });
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  await boot($);
  await clock.settle();
  expect(r.commands).toEqual(['hermitd:hermit-evolve']);
  expect(finalized(r)[0].legs.map((l: any) => l.status)).toEqual(['ok', 'ok']);
});

test('a fresh copy loaded while a turn is in flight leaves the wait to the engine', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  let release: () => void = () => undefined;
  on('command.run', ($, e) => { r.commands.push(e.command); return new Promise(resolve => { release = () => resolve({}); }); });
  r.queue.push(entry('a', [{ command: '/clear', arg: null }]));
  await boot($);
  await clock.advance(2000);
  // The copy never saw the turn start, so it claims; $.command.run queues behind the turn.
  expect(r.commands).toEqual(['clear']);
  await $.turn.complete(completed('unseen'));
  release();
  await clock.settle();
  expect(r.calls.filter(c => c === 'claim')).toHaveLength(1);
});

test('loaded follows changed session ids and retries a fork after the resident stamp', async ($, on) => {
  const clock = mock.clock(on);
  let id = 'old';
  let runtime = 'old';
  const stamped: string[] = [];
  const r = rig(on, { id: () => id, handlers: { loaded: () => {
    if (id !== runtime) return { decision: 'pass' };
    stamped.push(id);
    return { decision: 'ok', state: '/state', session_id: id };
  } } });
  on('session.end', () => ({ sessionId: 'old' }));
  await boot($);
  await clock.advance(10000);
  expect(r.calls.filter(c => c === 'loaded')).toHaveLength(1);
  expect(r.calls.filter(c => c === 'recover')).toHaveLength(1);
  await $.session.end({ reason: 'clear', sessionId: 'old', resume: { id: 'old' } });
  runtime = 'new';
  id = 'new';
  await clock.advance(10000);
  expect(stamped).toEqual(['old', 'new']);
  // A forked resume can start before the resident record names it; the load retry catches up.
  id = 'fork';
  await boot($);
  expect(stamped).toEqual(['old', 'new']);
  runtime = 'fork';
  await clock.advance(2000);
  expect(stamped).toEqual(['old', 'new', 'fork']);
  expect(r.calls.filter(c => c === 'recover')).toHaveLength(1);
});

test('same-id ticks leave the mod unloaded after its retries are exhausted', async ($, on) => {
  const clock = mock.clock(on);
  let ready = false;
  const r = rig(on, { handlers: { loaded: () => ready ? { decision: 'ok', state: '/state' } : { decision: 'pass' } } });
  await boot($);
  await clock.advance(70000);
  expect(r.calls.filter(c => c === 'loaded')).toHaveLength(6);
  ready = true;
  await clock.advance(120000);
  expect(r.calls.filter(c => c === 'loaded')).toHaveLength(6);
  expect(r.calls).not.toContain('recover');
});

test('stdout classification recognizes observed success and failures', () => {
  for (const [command, text, expected] of [
    ['/model', 'Set model to Sonnet', 'ok'],
    ['/model', 'Model switch blocked by a PreModelSwitch hook', 'failed'],
    ['/advisor', 'Advisor set to Opus', 'ok'],
    ['/advisor', 'Advisor disabled', 'ok'],
    ['/advisor', "Invalid advisor model: Model 'bogusmodel' not found", 'failed'],
    ['/reload-plugins', 'Reloaded: 7 plugins', 'ok'],
    ['/reload-plugins', 'Failed to reload', 'failed'],
    ['/clear', '', 'ok'],
    ['/clear', 'Could not clear', 'failed'],
    ['/mcp', "Couldn't reconnect to bad", 'failed'],
    ['/mcp', 'Couldn’t reconnect to bad', 'failed'],
    ['/mcp', 'Failed to reconnect to bad', 'failed'],
    ['/mcp', 'MCP server "computer-use" not found', 'failed'],
    ['/mcp', 'Turned on MCP server "good"', 'ok'],
    ['/mcp', 'Turned off MCP server "good"', 'ok'],
    ['/mcp', 'crm needs sign-in. Use /mcp to sign in.', 'failed'],
    ['/mcp', '', 'failed'],
  ] as const) expect(classifyStdout(command, text)).toBe(expected);
});

test('a pasted sign-in address is dropped, also when the bridge fails, and other text is not', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { 'sign-in-address': () => { throw new Error('down'); } } });
  const passed: string[] = [];
  on('prompt.submit', ($, e) => { passed.push(e.text); return { text: e.text }; });
  for (const address of ['http://localhost:3118/callback?code=abc&state=x', 'localhost:3118/callback?state=x&amp;code=abc', 'feito: <http://127.0.0.1:3118/cb?code=abc>', '[::1]:3118/callback?code=abc']) {
    expect((await $.prompt.submit(channel(address))).drop).toBeDefined();
  }
  await clock.settle();
  expect(r.calls).toEqual(Array(4).fill('sign-in-address'));
  for (const text of ['http://localhost:3000/orders?page=2', 'see https://example.com/callback?code=abc', 'the code is 1234']) expect((await $.prompt.submit(channel(text))).drop).toBeUndefined();
  expect(passed).toHaveLength(3);
});

test('an /mcp run reports from its plugin-origin stdout row', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('command.run', ($, e) => { r.commands.push(`${e.command} ${e.args}`); return {}; });
  // Claude Code records a mod's own command rows with its plugin origin (probe, 2.1.353).
  const origin = { kind: 'plugin', name: 'hermitd-mod-tests' };
  const row = (content: string, uuid: string) =>
    $.session.append({ message: { type: 'user', content: [{ type: 'text', text: content }] }, door: 'command', origin, uuid } as any);
  r.queue.push(entry('a', [{ command: '/mcp', arg: 'reconnect bad' }]));
  await boot($);
  await clock.advance(2000);
  expect(r.commands).toEqual(['mcp reconnect bad']);
  await row('<command-name>/mcp</command-name>\n            <command-message>mcp</command-message>\n            <command-args>reconnect bad</command-args>', 'c');
  await row("<local-command-stdout>Couldn't reconnect to bad</local-command-stdout>", 's');
  await clock.settle();
  expect(finalized(r)).toEqual([{ id: 'a', legs: [{ command: '/mcp', status: 'failed', text: "Couldn't reconnect to bad" }] }]);
});

for (const command of ['/compact', '/clear']) {
  test(`${command} finalizes from the SessionStart stamp`, async ($, on) => {
    const clock = mock.clock(on);
    const r = rig(on);
    on('command.run', () => ({}));
    r.queue.push(entry('c', [{ command, arg: null }], { source: 'watchdog' }));
    await boot($);
    const kind = command.slice(1);
    // A stamp from before the dispatch is an earlier reset, not this one.
    r.files['/state/session-start.json'] = JSON.stringify({ source: kind, at: '2020-01-01T00:00:00Z' });
    await clock.advance(4000);
    expect(finalized(r)).toEqual([]);
    r.files['/state/session-start.json'] = JSON.stringify({ source: kind, at: new Date(Date.now() + 1000).toISOString() });
    await clock.advance(2000);
    await clock.settle();
    expect(finalized(r)[0].legs[0].status).toBe('ok');
  });
}

test('pass keeps the prompt; refusal drops and a failed send requests one relay', async ($, on) => {
  const clock = mock.clock(on);
  let intakes = 0;
  const relays: string[] = [];
  on('session.root', () => ({ value: '/work' }));
  on('session.id', () => ({ value: 'resident' }));
  on('prompt.submit', ($, e) => { relays.push(e.text); return { text: e.text }; });
  on('process.run', ($, e) => ran(JSON.stringify(e.argv[3] === 'intake'
    ? ++intakes === 1 ? { decision: 'pass' } : { decision: 'refuse', reason: 'Shutting down', reply_to: { source: 'telegram', chat_id: '12345' } }
    : { decision: 'send_failed', text: 'Shutting down', reply_to: { source: 'telegram', chat_id: '12345' } })));
  expect((await $.prompt.submit(channel('!clear'))).text).toBe(channel('!clear').text);
  expect((await $.prompt.submit(channel('!clear'))).drop).toBeDefined();
  await clock.settle();
  expect(relays.length).toBe(2);
  expect(relays[1]).toContain('Shutting down');
});

test('claim and recover relay the replies the bridge could not send', async ($, on) => {
  const clock = mock.clock(on);
  const relays: string[] = [];
  on('prompt.submit', ($, e) => { relays.push(e.text); return { text: e.text }; });
  const reply_to = { source: 'custom', chat_id: 'C1', message_id: 'old' };
  const failed = (text: string) => ({ decision: 'pass', relays: [{ text, reply_to }] });
  const r = rig(on, { handlers: { recover: () => failed('/effort low: outcome unknown (worker_lost)'), claim: () => failed('/effort low: skipped (expired)') } });
  r.queue.push(entry('e', [{ command: '/effort', arg: 'low' }]));
  await boot($);
  await clock.advance(2000);
  expect(relays.length).toBe(2);
  expect(relays[0]).toContain('worker_lost');
  expect(relays[1]).toContain('expired');
  expect(relays[1]).toContain(JSON.stringify(reply_to));
  expect(r.calls).not.toContain('intake');
});

test('doctor writes the relay before running and reports a started or failed run', async ($, on) => {
  const clock = mock.clock(on);
  let fail = false;
  let relayed = 'ok';
  const r = rig(on, { handlers: { relay: () => ({ decision: relayed }) } });
  on('command.run', ($, e) => {
    r.calls.push(e.command);
    if (fail) throw new Error('no command named /doctor');
    return {};
  });
  expect(isCommandPrompt(channel('!checkup').text)).toBe(true);
  r.queue.push(entry('d1', [{ command: '/doctor', arg: null }]));
  await boot($);
  await clock.advance(2000);
  expect(r.calls.slice(-3)).toEqual(['relay', 'doctor', 'finalize']);
  expect(finalized(r)[0].legs[0]).toMatchObject({ command: '/doctor', status: 'ok' });
  fail = true;
  r.queue.push(entry('d2', [{ command: '/doctor', arg: null }]));
  await clock.advance(2000);
  expect(finalized(r)[1].legs[0]).toMatchObject({ command: '/doctor', status: 'failed' });
  fail = false;
  relayed = 'pass';
  r.queue.push(entry('d3', [{ command: '/doctor', arg: null }]));
  await clock.advance(2000);
  expect(r.calls.slice(-3)).toEqual(['claim', 'relay', 'finalize']);
  expect(finalized(r)[2].legs[0]).toMatchObject({ command: '/doctor', status: 'failed' });
});

test('keep-alive runs one fork per request and settles each result without creating a turn', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  r.files['/state/effort-override.json'] = JSON.stringify({ level: 'high' });
  const usage = { input_tokens: 41, cache_read_input_tokens: 130700, cache_creation_input_tokens: 4, output_tokens: 4 };
  const results: ModelForkResult[] = [
    { isAnswered: true, text: 'OK', usage, effort: 'medium' },
    { isAnswered: false, reason: 'empty-reply', usage },
    { isAnswered: false, reason: 'nothing-to-fork' },
    { isAnswered: false, reason: 'api-error', status: 500, error: 'unknown', usage },
    { isAnswered: false, reason: 'aborted', usage },
  ];
  const forks: unknown[] = [];
  let commands = 0;
  let prompts = 0;
  on('command.run', () => { commands++; return {}; });
  on('prompt.submit', ($, e) => { prompts++; return { text: e.text }; });
  on('model.fork', ($, request) => {
    forks.push(request);
    const result = results.shift();
    if (!result) throw new Error('fork threw');
    return { value: result };
  });
  const command = '/keepalive';
  for (let i = 0; i < 6; i++) r.queue.push({ id: String(i), source: 'watchdog', commands: [{ command, arg: null }] });
  await boot($);
  for (let i = 0; i < 7; i++) await clock.advance(2000);

  expect(forks).toEqual(Array(6).fill({ prompt: 'Reply with the single word OK. Do not deliberate.' }));
  expect(commands).toBe(0);
  expect(prompts).toBe(0);
  expect(finalized(r).map(f => f.legs[0])).toEqual([
    { command, status: 'ok', text: JSON.stringify({ answered: true, reason: null, usage }) },
    { command, status: 'ok', text: JSON.stringify({ answered: false, reason: 'empty-reply', usage }) },
    { command, status: 'failed', text: 'nothing-to-fork' },
    ...['api-error', 'aborted'].map(reason => ({ command, status: 'failed', text: JSON.stringify({ answered: false, reason, usage }) })),
    { command, status: 'failed', text: 'no implementation for model.fork' },
  ]);
});

test('/effort sets a per-request override for main-thread steps without running the command', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  const written: Record<string, string> = {};
  on('fs.write', ($, e: any) => { written[e.path] = e.text; return { value: undefined }; });
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  const sent: (string | undefined)[] = [];
  on('turn.step', async function* ($, e: any) { sent.push(e.effort); return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }; });
  r.queue.push(entry('a', [{ command: '/effort', arg: 'high' }]), entry('b', [{ command: '/effort', arg: 'turbo' }]));
  await boot($);
  await clock.advance(2000);
  await clock.advance(2000);
  expect(r.commands).toEqual([]);
  expect(JSON.parse(written['/state/effort-override.json']!).level).toBe('high');
  expect(finalized(r).map(f => f.legs[0].status)).toEqual(['ok', 'failed']);
  for (const step of [{ effort: 'medium' }, { effort: 'medium', agentId: 'worker' }, {}]) {
    for await (const _ of ($ as any).turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, ...step })) { /* drain */ }
  }
  expect(sent).toEqual(['high', 'medium', undefined]);
});

test('a fresh copy re-reads the effort override from state', async ($, on) => {
  const clock = mock.clock(on);
  rig(on).files['/state/effort-override.json'] = JSON.stringify({ level: 'low' });
  const sent: (string | undefined)[] = [];
  on('turn.step', async function* ($, e: any) { sent.push(e.effort); return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }; });
  await boot($);
  await clock.settle();
  for await (const _ of ($ as any).turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, effort: 'max' })) { /* drain */ }
  expect(sent).toEqual(['low']);
});

test('/effort auto clears the override', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  const written: Record<string, string> = {};
  on('fs.write', ($, e: any) => { written[e.path] = e.text; return { value: undefined }; });
  const sent: (string | undefined)[] = [];
  on('turn.step', async function* ($, e: any) { sent.push(e.effort); return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }; });
  r.queue.push(entry('a', [{ command: '/effort', arg: 'high' }]), entry('b', [{ command: '/effort', arg: 'auto' }]));
  await boot($);
  await clock.advance(2000);
  await clock.advance(2000);
  expect(JSON.parse(written['/state/effort-override.json']!).level).toBeNull();
  expect(finalized(r).map(f => f.legs[0].status)).toEqual(['ok', 'ok']);
  for await (const _ of ($ as any).turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, effort: 'medium' })) { /* drain */ }
  expect(sent).toEqual(['medium']);
});


test('reconcile scans once after load and only after quiet while marked', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  await boot($);
  await clock.advance(2000);
  expect(r.payloads.reconcile).toHaveLength(1);
  await $.turn.start({ turnId: 'main', text: '' });
  r.files['/state/recovery-pending'] = '';
  await clock.advance(120000);
  expect(r.payloads.reconcile).toHaveLength(1);
  await $.turn.complete(completed('main'));
  await clock.advance(59000);
  expect(r.payloads.reconcile).toHaveLength(1);
  await clock.advance(3000);
  expect(r.payloads.reconcile).toHaveLength(2);
  await clock.advance(296000);
  expect(r.payloads.reconcile).toHaveLength(2);
  await clock.advance(4000);
  expect(r.payloads.reconcile).toHaveLength(3);
  delete r.files['/state/recovery-pending'];
  await clock.advance(600000);
  expect(r.payloads.reconcile).toHaveLength(3);
});

test('a failed reconcile still lets the queue drain', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { reconcile: () => { throw new Error('bridge down'); } } });
  on('session.cwd', () => ({ value: '/work' }));
  on('command.run', () => ({}));
  r.queue.push(entry('a', [{ command: '/effort', arg: 'high' }]));
  await boot($);
  await clock.advance(2000);
  expect(r.calls).toContain('reconcile');
  expect(r.calls).toContain('claim');
});

test('load during a main turn defers its first reconcile until idle', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on);
  on('turn.complete', () => ({ text: '' }));
  await $.turn.start({ turnId: 'main', text: '' });
  await boot($);
  await clock.advance(120000);
  expect(r.payloads.reconcile).toBeUndefined();
  await $.turn.complete(completed('main'));
  await clock.settle();
  expect(r.payloads.reconcile).toHaveLength(1);
});


const checkInput = { tool: 'Bash', input: { command: 'docker ps' }, tool_use_id: 'call' };
function approvalRig(on: any, { state = true, env = { HERMIT_MANAGED: '1' } }: { state?: boolean; env?: Record<string, string> } = {}) {
  on('env.get', ($: unknown, e: any) => ({ value: env[e.name] }));
  return rig(on, { handlers: {
    loaded: () => state ? { decision: 'ok', state: '/state' } : { decision: 'pass' },
    park: () => ({ decision: 'deny', reason: 'nobody is here' }),
  } });
}

for (const source of ['rule', 'hook', 'plugin', 'setting']) {
  test(`the always-on session parks ${source} asks, a subagent's too`, async ($, on) => {
    const r = approvalRig(on);
    on('tool.check', () => ({ decision: 'ask', [source]: 'source' }));
    await boot($);
    expect(await $.tool.check(checkInput)).toEqual({ decision: 'deny', reason: 'nobody is here' });
    expect(await $.tool.check({ ...checkInput, agentId: 'worker' })).toEqual({ decision: 'deny', reason: 'nobody is here' });
    expect(r.payloads.park).toEqual(Array(2).fill({ event: 'check', tool: 'Bash' }));
  });
}

for (const [name, options] of [
  ['a session a person opened', { env: {} }],
  ['a background helper', { env: { HERMIT_MANAGED: '1', CLAUDE_JOB_DIR: '/jobs/job' } }],
  ['a session that is not the recorded one', { state: false }],
] as const) {
  test(`${name} keeps Claude Code's own prompt`, async ($, on) => {
    const r = approvalRig(on, options);
    on('tool.check', () => ({ decision: 'ask', rule: 'Bash(docker *)' }));
    await boot($);
    expect((await $.tool.check(checkInput)).decision).toBe('ask');
    expect(r.calls.filter(c => c === 'park')).toEqual([]);
  });
}

// As Claude Code raises it: the menu it opens by itself carries the same origin as a typed command.
const typed = (command: string) => ({ command, args: '', origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 80 } });
const limitMenu = typed('rate-limit-options');

test('the always-on session never opens the usage-limit menu, and other commands run', async ($, on) => {
  approvalRig(on);
  const ran: string[] = [];
  on('command.run', ($: unknown, e: any) => { ran.push(e.command); return {}; });
  await boot($);
  const answer = await $.command.run(limitMenu);
  expect(answer.text).toContain('Usage-limit menu skipped');
  expect(answer.isTextDisplayOnly).toBe(true);
  await $.command.run(typed('usage'));
  expect(ran).toEqual(['usage']);
});

test('a limit on the first turn, before the resident is known, opens no menu either', async ($, on) => {
  let stamped = false;
  on('env.get', ($: unknown, e: any) => ({ value: e.name === 'HERMIT_MANAGED' ? '1' : undefined }));
  rig(on, { handlers: { loaded: () => stamped ? { decision: 'ok', state: '/state' } : { decision: 'pass' } } });
  on('command.run', () => ({ text: 'menu' }));
  await boot($);
  stamped = true;
  expect((await $.command.run(limitMenu)).text).toContain('Usage-limit menu skipped');
});

for (const [name, options] of [
  ['a session a person opened', { env: {} }],
  ['a background helper', { env: { HERMIT_MANAGED: '1', CLAUDE_JOB_DIR: '/jobs/job' } }],
  ['a session that is not the recorded one', { state: false }],
] as const) {
  test(`${name} keeps the usage-limit menu`, async ($, on) => {
    approvalRig(on, options);
    on('command.run', () => ({ text: 'menu' }));
    await boot($);
    expect((await $.command.run(limitMenu)).text).toBe('menu');
  });
}

test("a lab's own mod that names the usage-limit menu is recognized", async () => {
  const roots: string[] = [];
  const answers = (events: string[], exitCode: number) => answersLimitMenu({ process: { run: async (argv: string[]) => { roots.push(argv.at(-1)!); return { exitCode }; } } } as any,
    { root: '/lab', uses: { events } });
  expect(await answers(['tool.call'], 0)).toBe(false);
  expect(roots).toEqual([]);
  for (const event of ['command.run', '*', 'command.*']) expect(await answers([event], 0)).toBe(true);
  expect(await answers(['command.run'], 1)).toBe(false);
  expect(roots).toEqual(Array(4).fill('/lab'));
});

test('non-ask checks preserve the classifier verdict', async ($, on) => {
  const r = approvalRig(on);
  on('tool.check', () => ({ decision: 'deny', reason: 'classifier' }));
  await boot($);
  expect(await $.tool.check(checkInput)).toEqual({ decision: 'deny', reason: 'classifier' });
  expect(r.calls.filter(c => c === 'park')).toEqual([]);
});


test('a failed check refuses', async ($, on) => {
  on('env.get', ($: unknown, e: any) => ({ value: e.name === 'HERMIT_MANAGED' ? '1' : undefined }));
  rig(on, { handlers: { park: () => { throw new Error('bridge unreachable'); } } });
  on('tool.check', () => ({ decision: 'ask', rule: 'Bash(docker *)' }));
  await boot($);
  const result = await $.tool.check(checkInput);
  expect(result.decision).toBe('deny');
  expect(result.decision === 'deny' && result.reason).toContain('approval check failed');
});

test('an allowed call loads nothing', async ($, on) => {
  const r = rig(on, { handlers: { loaded: () => { throw new Error('bridge unreachable'); } } });
  on('tool.check', () => ({ decision: 'allow' }));
  expect((await $.tool.check(checkInput)).decision).toBe('allow');
  expect(r.calls).toEqual([]);
});

test('chat runs output, missing, empty and error cases', async ($, on) => {
  const clock = mock.clock(on);
  let outcome = 'output';
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  on('command.list', () => ({ value: outcome === 'missing' ? [] : [{ name: 'issues', description: 'Issues', source: 'user' }] }));
  on('command.run', () => { if (outcome === 'error') throw new Error('broken'); return { text: outcome === 'empty' ? '' : 'the output' }; });
  for (const [value, expected] of [['output', 'the output'], ['missing', '!issues is not available.'], ['empty', '!issues returned no output.'], ['error', '!issues failed: no implementation for command.run']] as const) {
    outcome = value;
    expect((await $.prompt.submit(channel('!issues'))).drop).toBeDefined();
    await clock.settle();
    expect(finalized(r).at(-1).reason).toBe(expected);
  }
});

test('a chat command with no text replies with its context notes', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/context', args: null, reply_to: { source: 'telegram', chat_id: '12345' }, builtin: true }) } });
  on('command.list', () => ({ value: [{ name: 'context', description: 'Show what fills the context', source: 'builtin' }] }));
  on('command.run', () => ({ context: ['## Context Usage\n\n| Category | Tokens |'] }));
  expect((await $.prompt.submit(channel('!context'))).drop).toBeDefined();
  await clock.settle();
  expect(finalized(r).at(-1).reason).toBe('## Context Usage\n\n| Category | Tokens |');
});

test('an added entry naming a Claude Code built-in is refused without running and the queue moves on', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/usage', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  on('command.list', () => ({ value: [{ name: 'usage', description: 'Show usage', source: 'builtin' }] }));
  on('command.run', ($, e) => { r.commands.push(e.command); return {}; });
  await boot($);
  expect((await $.prompt.submit(channel('!usage'))).drop).toBeDefined();
  await clock.settle();
  expect(finalized(r).at(-1).reason).toBe('!usage is a Claude Code built-in, which chat cannot run. Use a script or mod command instead.');
  r.queue.push(entry('queued', [{ command: '/model', arg: 'opus' }]));
  await clock.advance(2000);
  expect(r.commands).toEqual(['model']);
});

test('an added command keeps its notes for the model out of chat', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'plugin' }] }));
  on('command.run', () => ({ context: ['private notes'] }));
  expect((await $.prompt.submit(channel('!issues'))).drop).toBeDefined();
  await clock.settle();
  expect(finalized(r).at(-1).reason).toBe('!issues returned no output.');
});

test('forwarded results require a matching id and helper', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'forward', command: '/issues', args: 'x', helper: 'review', to: 'review', reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  let sent = '';
  on('session.send', ($, e) => { sent = e.text; return { isDelivered: true }; });
  on('session.receive', ($, e) => ({ text: e.text }));
  await $.prompt.submit(channel('!issues x'));
  await clock.settle();
  const id = JSON.parse(/\[hermitd chat-command (.*)\]/.exec(sent)![1]!).id;
  const receive = (name: string, resultId: string) => {
    const body = `Result of \`!issues\`:\nResult from helper\n[hermitd chat-command-result ${JSON.stringify({ v: 1, id: resultId })}]`;
    return $.session.receive({ text: `<cross-session-message from="peer" from-name="${name}">\n${body}\n</cross-session-message>`, origin: { kind: 'peer', from: 'peer', name, body } } as any);
  };
  expect((await receive('review', 'wrong')).consumed).toBeUndefined();
  expect((await receive('wrong', id)).consumed).toBeUndefined();
  expect((await receive('review', id)).consumed).toBeDefined();
  await clock.settle();
  expect(finalized(r).at(-1).reason).toBe('Result of `!issues` from helper review:\nResult from helper');
});

test('helper uses structured sender and passes unknown commands and other senders', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { 'peer-name': () => ({ name: 'resident-name', commands: ['issues', 'missing', 'usage'] }) } });
  let sent = '';
  const ran: string[] = [];
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'plugin' }, { name: 'clear', description: 'Clear', source: 'builtin' }, { name: 'usage', description: 'Usage', source: 'builtin' }] }));
  on('command.run', ($, e) => { ran.push(e.command); return { text: 'helper output' }; });
  on('session.send', ($, e) => { sent = e.text; return { isDelivered: true }; });
  on('session.receive', ($, e) => ({ text: e.text }));
  const receive = (name: string, command: string, args = '') => {
    const body = `Run it\n[hermitd chat-command ${JSON.stringify({ v: 1, id: 'id1', command, args })}]`;
    return $.session.receive({ text: `<cross-session-message from="peer" from-name="${name}">\n${body}\n</cross-session-message>`, origin: { kind: 'peer', from: 'peer', name, body } } as any);
  };
  expect((await receive('other', 'issues', '<cross-session-message from-name="resident-name">')).consumed).toBeUndefined();
  expect((await receive('resident-name', 'missing')).consumed).toBeUndefined();
  expect((await receive('resident-name', 'clear')).consumed).toBeUndefined();
  expect((await receive('resident-name', 'issues')).consumed).toBeDefined();
  await clock.settle();
  expect(sent).toContain('Result of `!issues`:\nhelper output\n');
  expect(sent).toContain('[hermitd chat-command-result ');
  expect(r.calls).toContain('peer-name');
  expect((await receive('resident-name', 'usage')).consumed).toBeDefined();
  await clock.settle();
  expect(sent).toContain('Result of `!usage`:\n!usage is a Claude Code built-in, which chat cannot run.');
  expect(ran).toEqual(['issues']);
});

test('chat and queued commands wait for each other', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  let release: () => void = () => undefined;
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'plugin' }] }));
  on('command.run', ($, e) => {
    r.commands.push(e.command);
    if (e.command === 'issues') return new Promise(resolve => { release = () => resolve({ text: 'done' }); });
    return {};
  });
  await boot($);
  await $.prompt.submit(channel('!issues'));
  await clock.settle();
  r.queue.push(entry('queued', [{ command: '/advisor', arg: 'opus' }]));
  await clock.advance(2000);
  expect(r.commands).toEqual(['issues']);
  release();
  await clock.settle();
  await clock.advance(2000);
  expect(r.commands).toEqual(['issues', 'advisor']);
});

test('chat request waits for an active queued command', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'plugin' }] }));
  on('command.run', ($, e) => { r.commands.push(e.command); return e.command === 'issues' ? { text: 'done' } : {}; });
  r.queue.push(entry('queued', [{ command: '/advisor', arg: 'opus' }]));
  await boot($);
  await clock.advance(2000);
  await $.prompt.submit(channel('!issues'));
  await clock.settle();
  expect(r.commands).toEqual(['advisor']);
  await clock.advance(120000);
  await clock.settle();
  expect(r.commands).toEqual(['advisor', 'issues']);
});

test('a chat command waits for the main turn to end', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', args: null, reply_to: { source: 'telegram', chat_id: '12345' } }) } });
  on('turn.complete', () => ({ text: '' }));
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'plugin' }] }));
  on('command.run', ($, e) => { r.commands.push(e.command); return { text: 'done' }; });
  await boot($);
  await $.turn.start({ text: '', turnId: 'main' });
  await $.prompt.submit(channel('!issues'));
  await clock.settle();
  expect(r.commands).toEqual([]);
  await $.turn.complete(completed('main'));
  await clock.settle();
  expect(r.commands).toEqual(['issues']);
});

// plugin.register: the agent's own mods load only as their reviewed text (scripts/mod-install.ts).
// The test engine has no process noun, so the judge gets a `$` whose process.run records each call.
function judging(answer: () => unknown) {
  const runs: { argv: string[]; cwd?: string }[] = [];
  let reviews = 0;
  const $ = { process: { run: async (argv: string[], init: { cwd?: string }) => {
    runs.push({ argv, cwd: init.cwd });
    const out = answer();
    return { exitCode: 0, stdout: out === undefined ? '' : JSON.stringify(out), stderr: '', isStdoutTruncated: false, isStderrTruncated: false };
  } } } as any;
  const judge = (root: string, name = 'weather') =>
    judgeAgentMod($, { name, root }, async () => ({ allow: true as const }), '/plugin', () => { reviews++; }) as Promise<any>;
  return { runs, judge, reviews: () => reviews };
}

test('a plugin outside the agent mods folder loads with no bridge call', async () => {
  const j = judging(() => ({ decision: 'refuse', state: 'changed' }));
  expect(await j.judge('/home/u/.claude/plugins/cache/x/1.0.0', 'x')).toEqual({ allow: true });
  expect(await j.judge('/agent/.claude/mods/weather/sub')).toEqual({ allow: true });
  expect(j.runs).toHaveLength(0);
});

test('a pinned agent mod loads, judged from its own agent folder', async () => {
  const j = judging(() => ({ decision: 'pass' }));
  expect(await j.judge('/agent/.claude/mods/weather')).toEqual({ allow: true });
  expect(j.runs).toEqual([{ argv: ['bash', '/plugin/scripts/hermitd-exec.sh', 'harness-mod', 'mod-check', '', '/agent/.claude/mods/weather'], cwd: '/agent' }]);
  expect(j.reviews()).toBe(0);
});

test('a changed agent mod is refused and starts one review', async () => {
  const j = judging(() => ({ decision: 'refuse', state: 'changed', name: 'weather' }));
  expect((await j.judge('/agent/.claude/mods/weather')).refuse).toContain('weather');
  expect(j.reviews()).toBe(1);
});

test('a mod a review refused stays off without another review', async () => {
  const j = judging(() => ({ decision: 'refuse', state: 'blocked', name: 'weather' }));
  expect((await j.judge('/agent/.claude/mods/weather')).refuse).toBeDefined();
  expect(j.reviews()).toBe(0);
});

test('an unreadable verdict refuses the agent mod only', async () => {
  const j = judging(() => undefined);
  expect((await j.judge('/agent/.claude/mods/weather')).refuse).toBeDefined();
  expect(await j.judge('/opt/plugins/other', 'other')).toEqual({ allow: true });
  expect(j.runs).toHaveLength(1);
  expect(j.reviews()).toBe(0);
});

test('chat results fit a single bridge argument after JSON escaping', async ($, on) => {
  const clock = mock.clock(on);
  const r = rig(on, { handlers: { intake: () => ({ decision: 'chat', command: '/issues', reply_to: { source: 'custom', chat_id: 'C1' } }) } });
  on('command.list', () => ({ value: [{ name: 'issues', description: 'Issues', source: 'user' }] }));
  const text = '😀"'.repeat(30000);
  on('command.run', () => ({ text }));
  await $.prompt.submit(channel('!issues'));
  await clock.settle();
  const payload = finalized(r).at(-1);
  expect(payload.truncated).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeLessThanOrEqual(100000);
  expect([...payload.reason].length).toBeGreaterThan(16000);
  expect(payload.reason).not.toMatch(/[\uD800-\uDBFF]$/);
});
