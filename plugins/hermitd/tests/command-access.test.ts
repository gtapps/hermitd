// The right to a chat command holds for every other way to the same change: the settings write, the lab's own
// script behind a skill, a request that waited in the queue and a permission switch that waited for the turn to end.
//
// Usage: bun run test hermitd -- command-access.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { type Sender } from '../scripts/lib/access';
import { withoutStaleCommandRules } from '../scripts/lib/chat-commands';
import { writePendingCommand } from '../scripts/lib/harness-command';
import { drainHarnessCommand } from '../scripts/lib/harness-drain';
import { claim, enqueue, QUEUE_PROTOCOL, readOutcome } from '../scripts/lib/harness-mod';
import { configuredScripts, hashText } from '../scripts/lib/script-pins';
import { decideSettingsGate } from '../scripts/settings-gate';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('hermit-command-access-');
afterAll(cleanup);

const REFUND = '.hermit/skills/refund/run.sh';
const lab = (keys: any = {}, commands: any = {}) => ({
  timezone: 'UTC',
  channels: { slack: { allowed_users: ['OWNER', 'HELPER', 'GUEST'], operators: ['OWNER'] } },
  groups: { support: ['slack:HELPER'] }, skill_actions: { [REFUND]: 'refund' },
  ...keys, chat_commands: { ...commands, $access: 1 },
});

function project(config: any) {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  const write = (next: any) => fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(upgraded(next)));
  write(config);
  return { dir, hermit, write };
}

const says = (user: string, extra = `user_id="${user}"`) => `<channel source="slack" chat_id="C1" ${extra}>go ahead</channel>`;
const from = (user: string, extra?: string) => ({ type: 'user', origin: { kind: 'channel' }, message: { content: says(user, extra) } });
const queued = (user: string) => ({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'channel', server: 'slack' }, prompt: says(user) } });
const terminal = { type: 'user', message: { content: 'go ahead' } };
const wake = { type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>\n<summary>Monitor event</summary>\n</task-notification>' } };

function gate(command: string, entries: unknown[], config: any = lab()): string {
  const { dir, hermit } = project(config);
  const transcript = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const verdict = decideSettingsGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir, permission_mode: 'auto', transcript_path: transcript }, { dir: hermit });
  return verdict ? `${verdict.decision}: ${verdict.reason}` : 'silent';
}
const edit = (rest: string) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}`;

describe('the saved model and effort follow !model and !effort', () => {
  for (const write of ['set model haiku', 'set effort low', "set 'model' haiku", 'unset effort']) {
    test(write, () => {
      expect(gate(edit(write), [from('GUEST')])).toStartWith('deny: This sender may not do this');
      expect(gate(edit(write), [from('OWNER')])).not.toStartWith('deny');
      expect(gate(edit(write), [terminal])).not.toStartWith('deny');
      expect(gate(edit(write), [from('GUEST')], lab({ grants: { 'session:model': ['members'], 'session:effort': ['members'] } }))).not.toStartWith('deny');
    });
  }

  test('a display name, or a turn two people spoke in, shows no one who may', () => {
    expect(gate(edit('set model haiku'), [from('OWNER', 'user="OWNER"')])).toStartWith('deny');
    expect(gate(edit('set model haiku'), [from('OWNER'), queued('GUEST')])).toStartWith('deny');
  });

  test('reading either, or writing another setting, is not that change', () => {
    for (const rest of ['get model', 'show', 'set timezone UTC']) expect(gate(edit(rest), [from('GUEST')])).not.toContain('(session:model)');
  });
});

test('a queued harness command takes the right of the chat command it does', () => {
  const queue = (rest: string) => `.hermit/bin/hermitd-run harness-request ${rest}`;
  for (const [rest, action] of [['/model haiku', 'session:model'], ['"/effort" low', 'session:effort'], ['/clear --then /model haiku', 'session:clear'], ['/permission-mode auto', 'security:permission-mode']]) {
    expect(gate(queue(rest), [from('GUEST')]), rest).toContain(`(${action})`);
    expect(gate(queue(rest), [terminal]), rest).toBe('silent');
  }
  expect(gate(queue('/model haiku'), [from('OWNER')])).toBe('silent');
  expect(gate(queue('/permission-mode auto'), [from('OWNER')])).toContain('Only the owner can, on the host.');
  expect(gate(queue('/hermitd:hermit-evolve'), [from('GUEST')])).toBe('silent');
});

describe('a lab script runs only for whoever its action is open to', () => {
  const run = '.hermit/bin/hermitd-run access .hermit run refund 12';
  const open = lab({ grants: { 'skill:refund': ['support'] } });

  test('operators by default, and exactly the granted people once the lab says who', () => {
    expect(gate(run, [from('OWNER')])).toBe('silent');
    expect(gate(run, [from('HELPER')])).toBe('deny: This sender may not do this (skill:refund). Open to: operators. Tell them in one line, in their language.');
    expect(gate(run, [from('HELPER')], open)).toBe('silent');
    for (const user of ['OWNER', 'GUEST', 'STRANGER']) expect(gate(run, [from(user)], open)).toStartWith('deny');
  });

  test('its own path is the same action, quoted or not', () => {
    for (const command of [`${REFUND} 12`, `bash ${REFUND} 12`, 'cd .hermit/skills/refund && ./run.sh 12']) {
      expect(gate(command, [from('GUEST')], open)).toContain('(skill:refund)');
      expect(gate(command, [from('HELPER')], open)).not.toStartWith('deny');
    }
  });

  test('the other launchers and a continued line run the same action', () => {
    for (const command of ['.hermit/bin/hermitd-run access .hermit \\\n  run refund 12', 'bun /p/scripts/access.ts .hermit run refund', 'bun /p/scripts/access .hermit run refund',
      '/p/scripts/hermitd-exec.sh access .hermit run refund', 'cd app; bash ../.hermit/skills/refund/run.sh', `timeout 30 ./${REFUND}`,
      'bun "/my dir/scripts/access.ts" .hermit run refund', `REASON="late delivery" ${REFUND} 12`, `timeout -s KILL 30 ${REFUND}`, `sudo -u x ${REFUND}`, `sudo -n ${REFUND}`, `env -u A -u B ${REFUND}`, `timeout -k 5 -s KILL 30 ${REFUND}`, `until ${REFUND}; do sleep 1; done`,
      `.hermit/bin/hermitd-run watch-poll x --every 5m -- "${REFUND} 12"`, `bash -c "echo hi && ${REFUND}"`, `echo "$(${REFUND})"`, "# it's\n" + REFUND + " # it's"]) {
      expect(gate(command, [from('GUEST')], open), command).toContain('(skill:refund)');
      expect(gate(command, [from('HELPER')], open), command).not.toStartWith('deny');
    }
  });

  test('turning on a saved watch or routine that runs the script takes the right to that action, and turning one off does not', () => {
    const watch = (enabled: boolean) => lab({ groups: { support: ['slack:HELPER'], ops: ['slack:HELPER', 'slack:GUEST'] }, grants: { 'skill:refund': ['support'], 'watch:manage-any': ['ops'] },
      monitors: [{ id: 'late', description: 'Late refunds', command: `.hermit/bin/hermitd-run watch-poll late --every 5m -- ${REFUND} 12`, enabled }] });
    for (const on of ['set monitors.0.enabled true', 'unset monitors.0.enabled', 'toggle monitors.0.enabled']) expect(gate(edit(on), [from('GUEST')], watch(false)), on).toContain('(skill:refund)');
    expect(gate(edit('set monitors.0.enabled true'), [from('HELPER')], watch(false))).toBe('silent');
    expect(gate(edit('set monitors.0.enabled false'), [from('GUEST')], watch(true))).toBe('silent');
    const routine = (enabled: boolean, more: object = {}) => lab({ grants: { 'skill:refund': ['support'] },
      routines: [{ id: 'late', schedule: '0 9 * * *', skill: 'a:b', precheck: REFUND, chat: 'slack:C1', creator: 'slack:HELPER', enabled, ...more }] });
    for (const on of ['set routines.0.enabled true', 'toggle routines.0.enabled']) expect(gate(edit(on), [from('GUEST')], routine(false)), on).toContain('(skill:refund)');
    // Only the precheck runs, whatever other field the entry holds.
    expect(gate(edit('set routines.0.enabled true'), [from('GUEST')], routine(false, { command: 'echo' }))).toContain('(skill:refund)');
    expect(gate(edit('set routines.0.enabled true'), [from('HELPER')], routine(false))).toBe('silent');
    expect(gate(edit('set routines.0.enabled false'), [from('GUEST')], routine(true))).toBe('silent');
  });

  test('naming the script without running it is no action', () => {
    for (const command of [`cat ${REFUND}`, 'git add src/run.sh', './src/run.sh', 'grep run.sh docs', 'git diff access.ts run', `git log -- ${REFUND}`, 'bash src/run.sh', 'git commit -m "fix (run.sh) x"', 'echo harness-request /model haiku', 'bash -n src/run.sh', 'grep -c "run.sh" docs', `git grep -c "${REFUND}" file`]) {
      expect(gate(command, [from('GUEST')], open), command).toBe('silent');
    }
  });

  test('a forged name, a joined turn and a wake show no one person asking', () => {
    expect(gate(run, [from('HELPER', 'user="HELPER"')], open)).toStartWith('deny');
    expect(gate(run, [from('HELPER'), queued('GUEST')], open)).toStartWith('deny: This turn does not show one person');
    expect(gate(run, [wake], open)).toStartWith('deny: This turn does not show one person');
  });

  test('a script nobody declared is no action of its own, and an unknown action is the host\'s', () => {
    expect(gate('.hermit/skills/other/go.sh', [from('GUEST')], open)).toBe('silent');
    expect(gate('.hermit/bin/hermitd-run access .hermit run other', [from('GUEST')], open)).toStartWith('deny');
    expect(gate('.hermit/bin/hermitd-run access .hermit show slack:C1', [from('OWNER')], open)).toBe('silent');
  });
});

describe('access run', () => {
  async function run(config: any, action: string, review = true) {
    const { dir, hermit } = project(config);
    fs.mkdirSync(path.join(dir, path.dirname(REFUND)), { recursive: true });
    const text = '#!/bin/sh\necho "refunded $1 of $#"\nexit 3\n';
    fs.writeFileSync(path.join(dir, REFUND), text, { mode: 0o755 });
    fs.writeFileSync(path.join(hermit, 'state/script-pins.json'), JSON.stringify(review ? { [REFUND]: { hash: hashText(text) } } : {}));
    return runScript('access.ts', { args: [hermit, 'run', action, 'a b'], cwd: dir, env: { AGENT_DIR: hermit } });
  }

  test('runs the reviewed script with its arguments and exit code', async () => {
    expect(await run(lab(), 'refund')).toMatchObject({ exitCode: 3, stdout: 'refunded a b of 1\n' });
  });

  test('runs nothing that is unreviewed, unknown or registered twice', async () => {
    const error = async (...args: Parameters<typeof run>) => JSON.parse((await run(...args)).stdout).error;
    expect(await error(lab(), 'refund', false)).toBe('script_not_reviewed');
    expect(await error(lab(), 'other')).toBe('unknown_action');
    expect(await error(lab({ skill_actions: { [REFUND]: 'refund', '.hermit/skills/b.sh': 'refund' } }), 'refund')).toBe('ambiguous_action');
  });
});

describe('a request that waited is checked again', () => {
  const sender = (user: string): Sender => ({ source: 'slack', conversation: 'slack:C1', chatId: 'C1', parent: { status: 'none' }, user, verified: user, alone: true });
  const granted = lab({ grants: { 'session:effort': ['support'], 'agent:cancel': ['support'], 'security:permission-mode': ['support'] } });
  const runtime = (hermit: string, extra: object) => fs.writeFileSync(path.join(hermit, 'state/runtime.json'), JSON.stringify({ version: 1, cc_session_id: 'resident', ...extra }));

  for (const [source, commands] of [['chat', [{ command: '/effort', arg: 'low' }]], ['cancel', []]] as const) {
    test(`${source}: runs while the right holds and settles without running once it ends`, () => {
      const { hermit, write } = project(granted);
      runtime(hermit, { runtime_mode: 'interactive' });
      fs.writeFileSync(path.join(hermit, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident', queue: QUEUE_PROTOCOL }));
      const request = () => enqueue(hermit, { source, by: 'x', commands: [...commands], sender: sender('HELPER'), session_id: 'resident' }) as { id: string };
      const first = request();
      expect(claim(hermit, 'resident', 'v')?.id).toBe(first.id);
      const second = request();
      write(lab());
      expect(claim(hermit, 'resident', 'v')).toBeNull();
      expect(readOutcome(hermit, second.id)?.legs).toEqual(commands.map(({ command }) => ({ command, status: 'skipped', text: 'not_allowed' })));
    });
  }

  test('a chat request that names no sender never runs; the host\'s own does', () => {
    const { hermit } = project(granted);
    runtime(hermit, { runtime_mode: 'interactive' });
    fs.writeFileSync(path.join(hermit, 'state/harness-mod-loaded.json'), JSON.stringify({ session_id: 'resident', queue: QUEUE_PROTOCOL }));
    const request = (source: 'chat' | 'terminal') => enqueue(hermit, { source, by: 'x', commands: [{ command: '/effort', arg: 'low' }], session_id: 'resident' }) as { id: string };
    const unnamed = request('chat');
    expect(claim(hermit, 'resident', 'v')).toBeNull();
    expect(readOutcome(hermit, unnamed.id)?.legs[0]).toMatchObject({ status: 'skipped', text: 'not_allowed' });
    const own = request('terminal');
    expect(claim(hermit, 'resident', 'v')?.id).toBe(own.id);
  });

  test('a permission switch is dropped once its sender lost the right', () => {
    const { hermit, write } = project(granted);
    const marker = path.join(hermit, 'state/pending-harness-command.json');
    runtime(hermit, { runtime_mode: 'headless', tmux_session: 'hermit-test-none', shutdown_requested_at: null, shutdown_completed_at: null });
    writePendingCommand(hermit, { command: '/permission-mode', arg: 'auto', by: 'x', sender: sender('HELPER'), requested_at: new Date().toISOString() });
    // A live session whose pane shows no mode, so an allowed switch waits instead of typing.
    fs.writeFileSync(path.join(hermit, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${hermit}:${PATH}`;
    try {
      drainHarnessCommand(hermit);
      expect(fs.existsSync(marker)).toBe(true);
      write(lab());
      drainHarnessCommand(hermit);
      expect(fs.existsSync(marker)).toBe(false);
    } finally { process.env.PATH = PATH; }
  });
});

describe('a chat\'s own command on a converted config', () => {
  test('script-save opens it to that chat\'s members, keeps a later rule and takes none an earlier command left', async () => {
    const { dir, hermit, write } = project(lab({ chat_grants: { 'slack:C1': { 'command:weather': ['support'] }, 'slack:C2': { 'command:weather': ['support'] } } }));
    fs.writeFileSync(path.join(hermit, 'state/script-pins.json'), '{}');
    const saved = () => JSON.parse(fs.readFileSync(path.join(hermit, 'config.json'), 'utf8'));
    const save = async () => {
      const r = await runScript('script-save.ts', { cwd: dir, args: ['command', 'weather', '--chat', 'slack:C1', '--script-stdin'], stdin: 'echo hi\n', env: { AGENT_DIR: hermit } });
      expect(JSON.parse(r.stdout)).toMatchObject({ status: 'saved' });
      return saved();
    };
    const first = await save();
    expect(first.chat_commands.weather.allow).toBeUndefined();
    expect(first.chat_grants).toEqual({ 'slack:C1': { 'command:weather': ['members'] }, 'slack:C2': {} });
    write({ ...first, chat_grants: { 'slack:C1': { 'command:weather': ['support'] } } });
    expect((await save()).chat_grants).toEqual({ 'slack:C1': { 'command:weather': ['support'] } });
    // The rule an earlier command left reads the same as the one this command is given.
    write(lab({ chat_grants: { 'slack:C1': { 'command:weather': ['members'] }, 'slack:C2': { 'command:weather': ['members'] } } }));
    expect((await save()).chat_grants).toEqual({ 'slack:C1': { 'command:weather': ['members'] }, 'slack:C2': {} });
  });
});

test('a lab script waits for the host like the rest of the lab\'s own keys', () => {
  const kinds = (config: any) => [...configuredScripts(config, project(config).hermit).values()];
  expect(kinds(lab())).toEqual(['skill']);
  expect(kinds({ ...lab(), chat_commands: {} })).toEqual([]);
});
