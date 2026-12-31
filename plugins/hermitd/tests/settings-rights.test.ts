// Who may change what: every kind of protected change against every kind of turn, in every permission mode. The gate
// has two answers, silent and refused, and never a native prompt.
import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { decideSettingsGate } from '../scripts/settings-gate';
import { CLOSED_ACTIONS } from '../scripts/lib/access';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('hermit-settings-rights-');
afterAll(cleanup);

const MODES = ['auto', 'default', 'bypassPermissions'];
const LAUNCH = 'Begin the session: check the task list.';
const BASE = {
  channels: {
    discord: { allowed_users: ['op', 'member', 'fin'], operators: ['op'] },
    slack: { allowed_users: ['U1', 'U2'], operators: ['U1'] },
  },
  groups: { finance: ['discord:fin'] },
  monitors: [{ id: 'w1', description: 'd', command: 'bash tools/watch.sh', class: 'event', enabled: true }],
  skill_actions: { 'scripts/refund.sh': 'refund' },
};

const user = (content: string, kind?: string, extra: object = {}) => ({ type: 'user', ...(kind ? { origin: { kind } } : {}), ...extra, message: { content } });
const from = (sender: string, chat = '100', source = 'discord') => user(`<channel source="${source}" chat_id="${chat}" user_id="${sender}">please change it</channel>`, 'channel');
const joining = (sender: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' },
  prompt: `<channel source="discord" chat_id="100" user_id="${sender}">hi</channel>` } });
const WAKE = user('<task-notification>\n<task-id>b1</task-id>\n<event>HEARTBEAT_EVALUATE</event>\n</task-notification>', 'task-notification');
const START = user(LAUNCH, 'human', { timestamp: '2026-12-01T10:00:05.000Z' });
const TYPED = user('change it', 'human', { timestamp: '2026-12-01T11:00:00.000Z' });

type Call = string | { tool: 'Edit' | 'Write'; file: string; input?: object } | { command: string; background: true };
const edit = (rest: string) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}`;
const json = (value: unknown) => `'${JSON.stringify(value)}'`;

/** The reason a call is refused, or null when the gate stays silent. */
function decide(call: Call, turn: object[], opts: { config?: object; mode?: string; dir?: string } = {}): string | null {
  const dir = opts.dir ?? project(opts.config);
  const transcript = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(transcript, turn.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const bash = typeof call === 'string' || 'command' in call;
  const verdict = decideSettingsGate({
    hook_event_name: 'PreToolUse', transcript_path: transcript, cwd: dir, permission_mode: opts.mode ?? 'auto',
    tool_name: bash ? 'Bash' : call.tool,
    tool_input: typeof call === 'string' ? { command: call } : 'command' in call ? { command: call.command, run_in_background: true }
      : { file_path: path.join(dir, call.file), content: 'x', ...call.input },
  }, { dir: path.join(dir, '.hermit') });
  if (verdict) expect(verdict.decision).toBe('deny');
  return verdict?.reason ?? null;
}

function project(config: object = {}): string {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tools'));
  fs.writeFileSync(path.join(dir, 'tools/watch.sh'), '');
  fs.writeFileSync(path.join(dir, '.hermit/config.json'), JSON.stringify(upgraded({ ...BASE, ...config })));
  fs.writeFileSync(path.join(dir, '.hermit/state/runtime.json'), JSON.stringify({ launch_prompt: LAUNCH, launched_at: '2026-12-01T10:00:00.000Z' }));
  return dir;
}

/** What an operator may do unless the lab says otherwise, by the right it takes. */
const OPEN: [string, Call][] = [
  ['grants:manage', edit(`set groups.support ${json(['discord:member'])}`)],
  ['grants:manage', edit(`set grants.detail:costs ${json(['finance'])}`)],
  ['grants:manage', edit(`set chat_grants.discord:7.agent:pause ${json(['members'])}`)],
  ['grants:manage', edit(`set skill_actions ${json({ 'scripts/pay.sh': 'pay' })}`)],
  ['grants:manage', edit(`set channels.discord.operators ${json(['op', 'member'])}`)],
  ['grants:manage', edit('unset channels.slack')],
  ['settings:routes', edit(`set routes.lab ${json({ to: 'discord:9' })}`)],
  ['settings:routes', edit(`set send.operator_question ${json(['home'])}`)],
  ['settings:routes', edit('set dashboard_detail full')],
  ['settings:routes', edit('set channels.primary slack')],
  ['code:commands', edit(`set chat_commands.deploy ${json({ script: 'tools/deploy.sh' })}`)],
  ['code:send-script', edit('set channels.discord.send_script tools/send.sh')],
  ['code:scripts', edit(`set doctor.checks ${json([{ id: 'disk', script: 'tools/disk.sh' }])}`)],
  ['code:scripts', { tool: 'Edit', file: 'scripts/refund.sh' }],
  ['watch:manage-any', edit(`append monitors ${json({ id: 'w2', command: 'bash tools/other.sh' })}`)],
  ['watch:manage-any', edit('unset monitors')],
  ['watch:manage-any', { tool: 'Write', file: 'tools/watch.sh' }],
  ['watch:manage-any', 'echo x > tools/watch.sh'],
  ['access:allowed-users', edit(`set channels.discord.allowed_users ${json(['op'])}`)],
  ['access:allowed-users', '.hermit/bin/hermitd-run channel-access .hermit group-remove discord 7'],
  ['access:add-chat', '.hermit/bin/hermitd-run channel-access .hermit group-add discord 7 --mention yes --shared no'],
  ['access:share-history', edit(`set channels.discord.shared_chats ${json(['7'])}`)],
  ['access:share-history', edit('set channels.discord.isolate_chats false')],
  ['chat:instructions-any', edit(`set channels.discord.instructions ${json([{ chat_id: '7', text: 'Be brief' }])}`)],
  ['chat:listen-any', edit(`set channels.discord.passive_chats ${json(['7'])}`)],
  ['access:unpair', '.hermit/bin/hermitd-run channel-access .hermit unpair discord 3'],
  ['settings:change', edit('set knowledge.channel_log_retention_days 30')],
  ['settings:change', edit('set routine_interrupt_notice_days 5')],
  ['settings:change', edit('set agent_name Rex')],
  ['settings:instructions', edit(`set voice.prose ${json('be brief')}`)],
  ['settings:change', edit('set boot_skill /a:b')],
  ['settings:change', edit('set chrome true')],
  ['settings:change', edit(`set docker.packages ${json(['jq'])}`)],
  ['settings:change', edit('set telemetry_export.destination.url https://example.org')],
  ['settings:change', edit('set backup.enabled false')],
  ['settings:change', edit(`set channels.telegram ${json({ plugin: 'telegram' })}`)],
  ['settings:instructions', { tool: 'Edit', file: '.hermit/INSTRUCTIONS.md' }],
  ['settings:instructions', { tool: 'Write', file: '.hermit/resident-prompt.md' }],
  ['settings:instructions', 'echo x > .hermit/helper-prompt.md'],
  ['settings:change', '.hermit/bin/hermitd-run messages set .hermit x y'],
  ['settings:change', '.hermit/bin/hermitd-run upgrade-attempt restore .hermit a1'],
  ['settings:change', '.hermit/bin/hermitd-run trust-workspace apply /repo'],
  ['routine:manage-any', { tool: 'Edit', file: '.hermit/TASKS.md' }],
];

/** What nobody in chat may do unless the lab names someone. */
const CLOSED: [string, Call][] = [
  ['security:permission-mode', edit('set permission_mode bypassPermissions')],
  ['security:permission-rules', { tool: 'Edit', file: '.hermit/claude-settings.json' }],
  ['security:permission-rules', { tool: 'Write', file: '.claude/settings.json' }],
  ['security:permission-rules', '.hermit/bin/hermitd-run channel-access .hermit pair discord ABC123'],
  ['security:credentials', edit('set env.TOKEN abc')],
  ['security:credentials', edit('set auth_mode subscription')],
  ['security:credentials', edit('set remote true')],
  ['security:credentials', edit('set channels.discord.state_dir other')],
  ['security:credentials', { tool: 'Write', file: '.env' }],
  ['security:credentials', 'echo x > .claude.local/channels/discord/access.json'],
  ['security:credentials', `.hermit/bin/hermitd-run browser-agent save-login shop --url 'https://a.example/login' --username u <<< 'x'`],
  ['security:credentials', `printf '%s' x | agent-browser save-login shop --url 'https://a.example/login' --username u`],
  ['security:credentials', 'bun /p/scripts/browser-agent.ts delete-login shop'],
  ['security:credentials', `hermitd run browser-agent save-login shop --url 'https://a.example/login' --username u`],
  ['security:credentials', 'hermitd run rex browser-agent delete-login shop'],
  ['security:isolation', edit('set docker.fleet_mesh true')],
  ['security:isolation', edit(`set docker.security.network ${json({ mode: 'off' })}`)],
];
const label = (call: Call) => typeof call === 'string' ? call : 'command' in call ? call.command : `${call.tool} ${call.file}`;

test('a refused saved login names the host command for it, and nothing else does', () => {
  const said = (call: Call) => decide(call, [from('op')], {});
  const save = said(`printf '%s' secret-1 | .hermit/bin/hermitd-run browser-agent save-login shop --url 'https://a.example/login' --username u`);
  expect(save).toContain("`hermitd run browser-agent save-login <name> --url '<login-url>' --username '<user>'`");
  expect(save).not.toContain('secret-1');
  expect(said('hermitd run browser-agent delete-login shop')).toContain('`hermitd run browser-agent delete-login <name>`');
  expect(said(edit('set auth_mode subscription'))).not.toContain('hermitd run');
});

describe('each kind of change against each kind of turn', () => {
  test.each([...OPEN, ...CLOSED].map(([right, call]) => [right, label(call), call] as const))('%s: %s', (right, _, call) => {
    const closed = CLOSED_ACTIONS.includes(right);
    // Whoever holds the right the lab gave out, and nobody else.
    const granted = { config: { grants: { [right]: ['finance'] } } };
    const also = right === 'settings:change' && label(call).includes('channels.telegram') ? { config: { grants: { 'settings:change': ['finance'], 'access:allowed-users': ['finance'] } } } : granted;
    for (const mode of MODES) {
      expect(decide(call, [TYPED], { mode })).toBeNull();
      if (closed) expect(decide(call, [from('op')], { mode })).toContain(`(${right})`);
      else expect(decide(call, [from('op')], { mode })).toBeNull();
      expect(decide(call, [from('member')], { mode })).toContain('This sender may not do this');
      expect(decide(call, [from('fin')], { ...also, mode })).toBeNull();
      expect(decide(call, [from('op')], { ...also, mode })).toContain('This sender may not do this');
      for (const turn of [[from('fin'), joining('member')], [from('member'), joining('fin')]]) {
        const refused = decide(call, turn, { ...also, mode });
        expect(refused).toContain('Another message joined this turn');
        expect(refused).not.toContain('may not do this');
      }
      for (const turn of [[WAKE], [START]]) expect(decide(call, turn, { ...also, mode })).toContain('No person started this turn');
    }
  });

  test('with nobody named, everything is for the host', () => {
    const config = { channels: { discord: { allowed_users: ['op', 'member'], operators: [] } } };
    for (const [, call] of OPEN) {
      if (label(call).includes('channels.slack')) continue;
      expect(decide(call, [from('op')], { config }), label(call)).toContain('host');
      expect(decide(call, [TYPED], { config }), label(call)).toBeNull();
    }
  });

  test('an operator of one channel holds nothing on another', () => {
    const config = { channels: { ...BASE.channels, slack: { allowed_users: ['op'], operators: ['U1'] } } };
    expect(decide(edit('set agent_name Rex'), [from('op', 'C1', 'slack')], { config })).toContain('(settings:change)');
    expect(decide(edit('set agent_name Rex'), [from('op')], { config })).toBeNull();
  });
});

describe('a right held in one chat', () => {
  const own = (right: string) => ({ config: { chat_grants: { 'discord:100': { [right]: ['members'] } } } });

  test('changes only that chat, or is refused when the call does not show which chat it reaches', () => {
    const write = (chat: string) => edit(`set channels.discord.instructions ${json([{ chat_id: chat, text: 'x' }])}`);
    expect(decide(write('7'), [from('member')], own('chat:instructions-any'))).toContain('in this chat only');
    const access = (chat: string) => `.hermit/bin/hermitd-run channel-access .hermit group-allow discord ${chat} --add zoe`;
    expect(decide(access('100'), [from('member')], own('access:allowed-users'))).toBeNull();
    expect(decide(access('7'), [from('member')], own('access:allowed-users'))).toContain('in this chat only');
  });

  test('works for a setting of the whole agent only from there', () => {
    expect(decide(edit('set agent_name Rex'), [from('member')], own('settings:change'))).toBeNull();
    expect(decide(edit('set agent_name Rex'), [from('member', '7')], own('settings:change'))).toContain('(settings:change)');
  });
});

describe('a chat\'s own instructions and listening', () => {
  const entry = (chat_id: string, text = 'Be brief') => ({ chat_id, text });
  const saved = (instructions: unknown, passive_chats?: unknown, extra: object = {}) =>
    ({ config: { channels: { ...BASE.channels, discord: { ...BASE.channels.discord, instructions, passive_chats } }, ...extra } });
  const settings = 'channels.discord.instructions';
  const OWN = '(chat:instructions)';
  const ANY = '(chat:instructions-any)';
  // 100 is the chat they write in, 7 another one.
  const cases: [string, unknown, string, string | null][] = [
    ['the first instructions anywhere', undefined, `set ${settings} ${json([entry('100')])}`, null],
    ['added next to another chat\'s', [entry('7')], `set ${settings}.1 ${json(entry('100'))}`, null],
    ['appended', [entry('7')], `append ${settings} ${json(entry('100'))}`, null],
    ['changed in place', [entry('7'), entry('100')], `set ${settings}.1 ${json(entry('100', 'Be long'))}`, null],
    ['changed by writing the list again', [entry('7'), entry('100')], `set ${settings} ${json([entry('100', 'Be long'), entry('7')])}`, null],
    ['removed', [entry('7'), entry('100')], `unset ${settings}.1`, null],
    ['the only entry cleared with the list', [entry('100')], `unset ${settings}`, null],
    ['another chat\'s', undefined, `set ${settings} ${json([entry('7')])}`, ANY],
    ['another chat\'s changed', [entry('7')], `set ${settings}.0 ${json(entry('7', 'x'))}`, ANY],
    ['another chat\'s place taken', [entry('7')], `set ${settings}.0 ${json(entry('100'))}`, ANY],
    ['another chat\'s removed', [entry('7'), entry('100')], `unset ${settings}.0`, ANY],
    ['the list cleared with another chat\'s in it', [entry('7'), entry('100')], `unset ${settings}`, ANY],
    ['both chats at once', undefined, `set ${settings} ${json([entry('100'), entry('7')])}`, ANY],
    ['a second entry for another chat', [entry('7')], `append ${settings} ${json(entry('7', 'x'))}`, ANY],
    ['an entry with no chat', undefined, `set ${settings} ${json([{ text: 'x' }])}`, ANY],
    ['a list that is none', undefined, `set ${settings} ${json({ chat_id: '100', text: 'x' })}`, ANY],
    ['the same chat id on another channel', undefined, `set channels.slack ${json({ allowed_users: ['op'], operators: ['op'], instructions: [entry('100')] })}`, 'may not do this'],
  ];

  test.each(cases)('a member: %s', (_name, before, args, refusal) => {
    const reason = decide(edit(args), [from('member')], saved(before));
    if (refusal === null) expect(reason).toBeNull(); else expect(reason).toContain(refusal);
    if (refusal === ANY) expect(decide(edit(args), [from('op')], saved(before))).toBeNull();
  });

  test('following a chat works the same way, by setting or by command', () => {
    const listen = (chat: string) => `.hermit/bin/hermitd-run channel-access .hermit group-listen discord ${chat} on`;
    for (const call of [listen('100'), edit(`set channels.discord.passive_chats ${json(['7', '100'])}`)]) expect(decide(call, [from('member')], saved([], ['7']))).toBeNull();
    for (const call of [listen('7'), edit(`set channels.discord.passive_chats ${json(['100'])}`)]) expect(decide(call, [from('member')], saved([], ['7']))).toContain('(chat:listen-any)');
    expect(decide(`${listen('100')} && ${listen('7')}`, [from('member')])).toContain('(chat:listen-any)');
    expect(decide(listen('$CHAT'), [from('member')])).toContain('could not be read from the command');
    expect(decide(listen('100'), [from('member')], { config: { grants: { 'chat:listen': ['operators'] } } })).toContain('(chat:listen)');
  });

  test('hand edits, chained calls and turns nobody asked alone stay refused', () => {
    const set = edit(`set ${settings} ${json([entry('100')])}`);
    for (const call of [`${set} && ${edit(`set ${settings}.1 ${json(entry('7'))}`)}`, { tool: 'Edit', file: '.hermit/config.json' }] as Call[]) expect(decide(call, [from('member')])).toBeString();
    expect(decide(set, [from('member'), joining('op')])).toContain('Another message joined this turn');
    expect(decide(set, [WAKE])).toBeString();
  });

  test('a Discord thread reaches its channel, not a sibling, and the channel does not reach a thread\'s own entry', () => {
    const cached = (types: Record<string, number>) => {
      const dir = project({});
      fs.writeFileSync(path.join(dir, '.hermit/state/channel-chats.json'), JSON.stringify({ discord: { chats: Object.fromEntries(Object.entries(types)
        .map(([id, type]) => [id, { parent_id: '100', guild_id: 'g', type, fetched_at: new Date().toISOString() }])) } }));
      return dir;
    };
    const set = (chat: string) => edit(`set ${settings} ${json([entry(chat)])}`);
    const dir = cached({ T1: 11, T2: 12, C2: 0 });
    for (const thread of ['T1', 'T2']) for (const chat of [thread, '100']) expect([thread, chat, decide(set(chat), [from('member', thread)], { dir })]).toEqual([thread, chat, null]);
    expect(decide(set('T2'), [from('member', 'T1')], { dir })).toContain(ANY);
    expect(decide(set('T1'), [from('member')], { dir })).toContain(ANY);
    expect(decide(set('100'), [from('member', 'C2')], { dir })).toContain(ANY);
    // A thread whose channel is not known yet reaches only itself.
    expect(decide(set('100'), [from('member', 'T9')], { dir })).toContain(ANY);
    expect(decide(set('T9'), [from('member', 'T9')], { dir })).toBeNull();
  });

  test('a lab that closes it again names who can, and leaves members the remembered rule', () => {
    const set = edit(`set ${settings} ${json([entry('100')])}`);
    const note = 'save it as this chat\'s remembered rule';
    for (const config of [{ grants: { 'chat:instructions': ['operators'] } }, { chat_grants: { 'discord:100': { 'chat:instructions': ['operators'] } } }]) {
      expect(decide(set, [from('member')], { config })).toContain(OWN);
      expect(decide(set, [from('member')], { config })).toContain(note);
      expect(decide(set, [from('op')], { config })).toBeNull();
    }
    expect(decide(set, [from('member')], { config: { grants: { 'chat:instructions': ['operators'], 'chat:memory': ['operators'] } } })).not.toContain(note);
    expect(decide(edit(`set ${settings} ${json([entry('7')])}`), [from('member')])).not.toContain(note);
  });

  test('only the right for the chat it reaches changed from before: every other verdict is the same', () => {
    // Before, any change of either setting took the one right for any chat. Closing the new rights gives that rule back.
    const closed = { grants: { 'chat:instructions': ['operators'], 'chat:listen': ['operators'] } };
    const silent = (sender: string, args: string, config: object) => decide(edit(args), [from(sender)], config) === null;
    for (const [name, before, args] of cases) {
      expect([name, silent('member', args, saved(before, undefined, closed))]).toEqual([name, false]);
      expect([name, silent('op', args, saved(before, undefined, closed))]).toEqual([name, silent('op', args, saved(before))]);
    }
  });
});

describe('a right closed to everyone is handed on only by someone who holds it', () => {
  const apply = (proposal: object) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup apply <<'P'\n${JSON.stringify(proposal)}\nP`;
  const held = 'to someone who does not hold it';

  test.each([...CLOSED_ACTIONS])('%s: an operator gives it to nobody, in any form', (right) => {
    const discord = BASE.channels.discord;
    // A host command's rule holds shell syntax: the shell needs it quoted.
    const at = (base: string) => right.startsWith('Bash(') ? `'${base}.${right}'` : `${base}.${right}`;
    const cases: [string, string, object?][] = [
      ['a grant to themselves', edit(`set ${at('grants')} ${json(['operators'])}`)],
      ['appended', edit(`append ${at('grants')} discord:op`), { grants: { [right]: ['finance'] } }],
      ['from stdin', `${edit(`set ${at('grants')} --value-stdin`)} <<'V'\n["members"]\nV`],
      ['in one chat', edit(`set ${at('chat_grants.discord:100')} ${json(['operators'])}`)],
      ['the whole map', edit(`set grants ${json({ [right]: ['discord:op'] })}`)],
      ['a person in a group that holds it', edit(`set groups.finance ${json(['discord:fin', 'discord:op'])}`), { grants: { [right]: ['finance'] } }],
      ['a group created under a name a grant uses', edit(`set groups.keys ${json(['discord:op'])}`), { grants: { [right]: ['keys'] } }],
      ['a group replaced by other people', edit(`set groups ${json({ finance: ['discord:member'] })}`), { grants: { [right]: ['finance'] } }],
      ['a person among operators that hold it', edit(`set channels.discord.operators ${json(['op', 'member'])}`), { grants: { [right]: ['operators'] }, channels: { discord: { ...discord, operators: ['fin'] } } }],
      ['a whole channel entry', edit(`set channels.discord ${json({ ...discord, operators: ['op', 'member'] })}`), { grants: { [right]: ['operators'] }, channels: { discord: { ...discord, operators: ['fin'] } } }],
      ['a chat\'s narrower rule removed', edit('unset chat_grants.discord:100'), { grants: { [right]: ['finance', 'discord:member'] }, chat_grants: { 'discord:100': { [right]: ['finance'] } } }],
      ['access setup', apply({ grants: { [right]: ['operators'] } })],
    ];
    for (const [name, call, config] of cases) {
      const lab = { ...config, grants: { 'grants:manage': ['discord:op'], 'settings:change': ['discord:op'], 'access:allowed-users': ['discord:op'], ...(config as any)?.grants } };
      const refusal = decide(call, [from('op')], { config: lab });
      if (right === 'browser:save-logins' && (name === 'in one chat' || name.includes('narrower rule'))) {
        expect(refusal, name).toBeNull(); // Chat overrides give and remove no browser rights.
        continue;
      }
      expect(refusal, name).toContain(held);
      expect(refusal, name).toContain(right);
      expect(decide(call, [TYPED], { config: lab }), name).toBeNull();
      // Someone who holds it, and may change rights, gives it.
      const both = { ...lab, grants: { ...lab.grants, 'grants:manage': ['finance'], 'settings:change': ['finance'], 'access:allowed-users': ['finance'], [right]: [...((lab.grants as any)[right] ?? []), 'discord:fin'] } };
      // A grant that names a group nobody created names nobody at all, so it has no holder yet.
      if (!['a group created under a name a grant uses', 'the whole map', 'a grant to themselves', 'from stdin', 'access setup'].includes(name)) expect(decide(call, [from('fin')], { config: both }), name).toBeNull();
    }
  });

  test('a quoted path spliced from parts is not read', () => {
    for (const target of [`'grants.Bash(git push --force*)'''`, `'grants.Bash(git'" push --force*)"`, `'agent_na'"me"`]) {
      expect(decide(edit(`set ${target} ${json(['operators'])}`), [from('op')])).toContain('could not be read from the command');
    }
  });

  test('its holder still needs the right to change rights', () => {
    const grants = { 'security:permission-rules': ['finance'] };
    const give = edit(`set grants.security:permission-rules ${json(['finance', 'discord:member'])}`);
    expect(decide(give, [from('fin')], { config: { grants } })).toContain('(grants:manage)');
    expect(decide(give, [from('fin')], { config: { grants: { ...grants, 'grants:manage': ['finance'] } } })).toBeNull();
  });

  test('in two steps: an empty group may get it, and then nobody can be added; both in one command are refused', () => {
    const grant = `set grants.security:permission-rules ${json(['keys'])}`;
    const add = `set groups.keys ${json(['discord:op'])}`;
    expect(decide(edit(grant), [from('op')], { config: { groups: { keys: [] } } })).toBeNull();
    expect(decide(edit(add), [from('op')], { config: { groups: { keys: [] }, grants: { 'security:permission-rules': ['keys'] } } })).toContain(held);
    expect(decide(`${edit(grant)} && ${edit(add)}`, [from('op')], { config: { groups: { keys: [] } } })).toContain('could not be read from the command');
  });

  test('a write still running when the next is checked is not judged by the file', () => {
    const command = edit(`set groups.keys ${json(['discord:op'])}`);
    expect(decide(command, [from('op')])).toBeNull();
    expect(decide({ command, background: true }, [from('op')])).toContain('could not be read from the command');
    expect(decide({ command, background: true }, [TYPED])).toBeNull();
  });

  test('taking it away needs only the right to change rights, and putting it back needs a holder', () => {
    const grants = { 'security:permission-rules': ['finance'], 'security:isolation': ['operators'] };
    for (const [take, give, after] of [
      [edit('unset grants.security:permission-rules'), edit(`set grants.security:permission-rules ${json(['finance'])}`), { grants: { 'security:isolation': ['finance'] } }],
      [edit(`set groups.finance ${json([])}`), edit(`set groups.finance ${json(['discord:fin'])}`), { grants, groups: { finance: [] } }],
      [edit(`set channels.slack.operators ${json([])}`), edit(`set channels.slack.operators ${json(['U1'])}`), { grants: { 'security:isolation': ['discord:fin', 'operators'], 'grants:manage': ['discord:op'] }, channels: { ...BASE.channels, discord: { ...BASE.channels.discord, operators: [] }, slack: { ...BASE.channels.slack, operators: [] } } }],
    ] as const) {
      expect(decide(take, [from('op')], { config: { grants } }), take).toBeNull();
      expect(decide(give, [from('op')], { config: after }), give).toContain(held);
    }
  });

  test('changes of who may do what that touch none of them are done as before', () => {
    const config = { grants: { 'security:permission-rules': ['finance'], 'grants:manage': ['operators'] } };
    for (const rest of [`set groups.support ${json(['discord:member'])}`, `set grants.agent:pause ${json(['members'])}`, `set channels.slack.operators ${json(['U1', 'U2'])}`,
      `set grants.settings:change ${json([])}`]) expect(decide(edit(rest), [from('op')], { config }), rest).toBeNull();
    // A right that is open by default and that the lab closed itself may be opened again by whoever may change rights.
    expect(decide(edit(`set grants.settings:change ${json(['operators'])}`), [from('op')], { config: { grants: { 'settings:change': [] } } })).toBeNull();
  });
});

test('a value or path the shell still expands is refused for whoever asks, and done from the terminal', () => {
  for (const call of [edit('set env.TOKEN "$TOKEN"'), edit('set $KEY x'), edit('set agent_name "$(cat name)"'), edit(`set grants.agent:pause "$LIST"`), edit('set permission_mode *')]) {
    expect(decide(call, [from('op')]), call).toContain('could not be read from the command');
    expect(decide(call, [WAKE]), call).toContain('could not be read from the command');
    expect(decide(call, [TYPED]), call).toBeNull();
  }
  expect(decide(edit('set model "$MODEL"'), [from('op')]) ?? '').not.toContain('could not be read');
});

test('setup, the config by hand and the agent\'s own state are never written from chat', () => {
  const calls: Call[] = ['.hermit/bin/hermitd-run hatch-config .hermit --reinit', 'cat answers.json | bun /p/scripts/hatch-config.ts .hermit',
    { tool: 'Write', file: '.hermit/config.json' }, 'jq . a > .hermit/config.json', { tool: 'Edit', file: '.hermit/state/script-pins.json' }, 'rm .hermit/state/script-pins.json'];
  for (const call of calls) {
    for (const sender of ['op', 'member']) expect(decide(call, [from(sender)], { config: { grants: Object.fromEntries([...CLOSED_ACTIONS].map(action => [action, ['operators']])) } }), label(call)).toMatch(/on the host|never written by hand/);
    expect(decide(call, [WAKE]), label(call)).toBeTruthy();
    expect(decide(call, [TYPED]), label(call)).toBeNull();
  }
});

describe('someone without the right opens the turn and another person asks in it', () => {
  const RESEND = 'Another message joined this turn';
  const queued = (kind: string, prompt: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind }, prompt } });
  const NAMELESS = '<channel source="discord" chat_id="100" user="member">mais uma coisa</channel>';
  const CALLS: [string, string][] = [
    ['a setting', edit('set agent_name Rex')],
    ['a change a chat may make for itself', edit(`set channels.discord.passive_chats ${json(['7'])}`)],
    ['a call that could not be read', edit('set agent_name "$NAME"')],
    ['costs', '.hermit/bin/hermitd-run cost-report .hermit'],
    ['a mod', '.hermit/bin/hermitd-run mod-remove weather'],
  ];
  const ACTIONS: [string, string][] = [
    ['the model', edit('set model opus')],
    ['a queued command', ".hermit/bin/hermitd-run harness-request /compact"],
    ['a skill action', '.hermit/bin/hermitd-run access .hermit run refund'],
  ];
  test.each(CALLS)('%s: they are asked to send it again', (_, call) => {
    const config = { grants: { 'code:mods': ['operators'] } };
    const alone = decide(call, [from('member')], { config });
    expect(alone).toBeString();
    expect(alone).not.toContain(RESEND);
    for (const turn of [[from('member'), joining('op')], [from('member'), queued('task-notification', 'wake'), joining('op')]]) {
      expect(decide(call, turn, { config })).toContain(RESEND);
    }
    // Nobody else wrote: sending it again would not help.
    for (const late of [joining('member'), queued('task-notification', 'wake'), queued('peer', from('op').message.content)]) {
      expect(decide(call, [from('member'), late], { config })).toBe(alone);
    }
    const nameless = decide(call, [user(NAMELESS, 'channel')], { config });
    expect(decide(call, [user(NAMELESS, 'channel'), queued('channel', NAMELESS)], { config })).toBe(nameless);
  });
  test.each(ACTIONS)('%s: the same', (_, call) => {
    const config = { grants: { 'skill:refund': ['operators'] } };
    expect(decide(call, [from('op')], { config })).toBeNull();
    expect(decide(call, [from('member')], { config })).toContain('This sender may not do this');
    for (const turn of [[from('member'), joining('op')], [from('op'), joining('member')]]) expect(decide(call, turn, { config })).toContain(RESEND);
    expect(decide(call, [from('op'), queued('task-notification', 'wake')], { config })).toContain('does not show one person asking');
  });
});

describe('messages that waited during a reply open one turn together', () => {
  const RESEND = 'Another message joined this turn';
  const SET = edit('set agent_name Rex');
  const VPN = { grants: { 'Bash(vpn *)': ['operators'] } };
  const REPLIED = { type: 'assistant', message: { model: 'claude', content: [{ type: 'text', text: 'ok' }] } };
  const NO_REPLY = { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } };
  const local = (kind?: string) => [user('<local-command-caveat>Caveat</local-command-caveat>', kind, { isMeta: true }), user('<command-name>/clear</command-name>', kind)];
  /** Entries that are neither a reply nor a message, over `bytes` of them. */
  const filler = (bytes: number) => Array.from({ length: Math.ceil(bytes / 65536) }, () => ({ type: 'progress', data: 'x'.repeat(65536) }));
  const setIn = (turn: object[]) => decide(SET, turn);

  test('two people: whoever wrote last, nothing changes and it is asked for again', () => {
    for (const mode of MODES) for (const turn of [[from('member'), from('op')], [from('op'), from('member')], [from('op'), from('member'), from('op')], [from('op', '7'), from('op')]]) {
      expect(decide(SET, turn, { mode })).toContain(RESEND);
    }
    expect(setIn([from('member'), REPLIED, from('op')])).toBeNull();
    expect(setIn([from('op'), REPLIED, from('member')])).toContain('This sender may not do this');
  });

  test('a person and someone at the terminal', () => {
    expect(setIn([from('member'), TYPED])).toContain(RESEND);
    // The terminal lends nobody its rights.
    expect(setIn([TYPED, from('member')])).toContain('This sender may not do this');
    expect(setIn([TYPED, from('op')])).toBeNull();
    const run = '.hermit/bin/hermitd-run';
    const save = (what: string) => `${run} script-save ${what} --script-stdin <<'X'\necho\nX`;
    const calls: Call[] = [`${run} cost-report .hermit`, edit('show'), `${run} search .hermit x --chat=discord:7`, edit('set routines.0.enabled false'), edit('unset routines'),
      save('send tools/send.sh'), save('check tools/check.sh'), save('command deploy'), { tool: 'Write', file: 'memory/feedback_role_greet.md' }];
    const config = { routines: [{ id: 'free', schedule: '0 9 * * *', skill: 'x', enabled: true }] };
    for (const call of calls) {
      expect(decide(call, [REPLIED, TYPED], { config }), JSON.stringify(call)).toBeNull();
      for (const turn of [[from('member'), TYPED], [TYPED, REPLIED, joining('member')]]) expect(decide(call, turn, { config }), JSON.stringify(call)).toBeTruthy();
    }
  });

  test('a turn that goes on after a Stop hook spoke keeps its sender', () => {
    const stop = user('Stop hook feedback:\nReply first.', undefined, { isMeta: true });
    for (const call of [SET, edit('set model opus'), '.hermit/bin/hermitd-run cost-report .hermit']) {
      expect(decide(call, [from('op'), REPLIED, stop, REPLIED])).toBeNull();
      expect(decide(call, [from('member'), REPLIED, stop, REPLIED])).toContain('This sender may not do this');
      expect(decide(call, [from('op'), REPLIED, stop, REPLIED, joining('member')])).toContain(RESEND);
    }
  });

  test('results of work two people started, back together, run on nobody\'s rights', () => {
    const start = (id: string) => [{ type: 'assistant', message: { model: 'claude', content: [{ type: 'tool_use', id: `t${id}`, name: 'Agent', input: {} }] } },
      { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: `a${id}` }, message: { content: [{ type: 'tool_result', tool_use_id: `t${id}`, content: 'ok' }] } }];
    const done = (id: string) => user(`<task-notification>\n<task-id>a${id}</task-id>\n<tool-use-id>t${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');
    const work = [from('member'), ...start('1'), REPLIED, from('op'), ...start('2'), REPLIED];
    expect(decide('vpn up', [...work, done('2')], { config: VPN })).toBeNull();
    for (const back of [['1', '2'], ['2', '1']]) expect(decide('vpn up', [...work, ...back.map(done)], { config: VPN })).toBeTruthy();
  });

  test('one person alone, whatever else is written before their message', () => {
    for (const before of [[from('op')], local(), local('plugin'), [user('[Request interrupted by user]')], [REPLIED, ...local('plugin'), NO_REPLY]]) {
      expect(setIn([...before, from('op')])).toBeNull();
    }
    expect(setIn([WAKE, from('op')])).toContain(RESEND);
  });

  test('a message nobody answered before an error or a restart still counts', () => {
    expect(setIn([from('member'), NO_REPLY, from('op')])).toContain(RESEND);
    expect(setIn([from('member'), NO_REPLY, user('Continue from where you left off.', undefined, { isMeta: true }), NO_REPLY, from('op')])).toContain(RESEND);
    // It was picked up between two tool calls, and the agent stopped before it wrote anything.
    const result = user('', 'x');
    (result.message as any).content = [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }];
    expect(setIn([from('op'), REPLIED, result, joining('member'), from('op')])).toContain(RESEND);
  });

  test('wakes that arrive together stay as they are, and a message before one unproves it', () => {
    const bound = user('<task-notification>\n<event>ROUTINE_DUE [hermit-routine:own]</event>\n</task-notification>', 'task-notification');
    const config = { routines: [{ id: 'own', schedule: '0 9 * * *', skill: 'x', enabled: true, chat: 'discord:100', creator: 'discord:member' }] };
    const pause = edit('set routines.0.enabled false');
    expect(decide(pause, [bound], { config })).toBeNull();
    expect(decide(pause, [WAKE, bound], { config })).toBeNull();
    expect(decide(pause, [from('member', '7'), bound], { config })).toBeTruthy();
  });

  test('a group longer than one read is read further back, and past the limit nobody is taken for the only one', () => {
    for (const bytes of [600 * 1024, 9 * 1024 * 1024]) {
      expect(setIn([from('member'), ...filler(bytes), from('op')])).toContain(RESEND);
    }
    expect(setIn([REPLIED, ...filler(600 * 1024), from('op')])).toBeNull();
    // A turn of its own that is longer than the first read keeps its sender.
    expect(setIn([from('member'), REPLIED, from('op'), ...filler(600 * 1024)])).toBeNull();
  });
});

test('enabling Chrome password saving requires credential access', () => {
  expect(decide(edit('set browser.chrome_save_passwords true'), [from('op')])).toContain('security:credentials');
});

test('only takeover links need a verified browser recipient', () => {
  for (const cmd of ['agent-browser open https://x.test --user-agent "Mozilla"',
    'chromium-browser --headless --user-data-dir=/tmp/x https://x.test', 'agent-browser --session a open "$URL"; ls | xargs wc -l']) {
    expect(decide(cmd, [from('op')])).toBeNull();
  }
  const link = 'bun scripts/browser.ts link T-1 --here --chat discord:100 --user ';
  expect(decide(link + 'op', [from('op')])).toBeNull();
  expect(decide(link + 'member', [from('op')])).not.toBeNull();
});
