// What the settings gate and the task store let one person do once the lab has its own rules (A8-A13, A15).
//
// Usage: bun run test hermitd -- access-gate.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { decideSettingsGate } from '../scripts/settings-gate';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-access-gate-');
afterAll(cleanup);

const routine = (id: string, extra: object = {}) => ({ id, schedule: '0 9 * * 1', skill: 'hermitd:brief', enabled: true, ...extra });
const base = {
  channels: { slack: { allowed_users: ['BOSS', 'FIN', 'MEM'], operators: ['BOSS'], default_chat_id: 'HOME', maintainer_channel_id: 'LAB' } },
  groups: { finance: ['slack:FIN'] },
  routines: [routine('mine', { chat: 'slack:C1', creator: 'slack:MEM' })],
};

type Turn = { user?: string; name?: string; chat?: string; also?: string; content?: string; files?: Record<string, string>; kind?: string };

/** The gate's verdict on one call in a turn: `null` when it stays silent. */
function gate(config: any, turn: Turn, tool: string, input: object, mode = 'default', record: unknown = 1) {
  const dir = freshDir();
  const hermit = path.join(dir, '.hermit');
  fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify({ ...base, ...config,
    chat_commands: { ...config.chat_commands, ...(record === null ? {} : { $access: record }) } }));
  for (const [name, text] of Object.entries(turn.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const message = (user: string | undefined) =>
    `<channel source="plugin:slack:slack" chat_id="${turn.chat ?? 'C1'}"${user ? ` user_id="${user}"` : ''}${turn.name ? ` user="${turn.name}"` : ''}>please do it</channel>`;
  const text = turn.content ?? message(turn.user);
  const kind = turn.kind ?? (text.startsWith('<channel') ? 'channel' : text.startsWith('[hermit-routine') ? 'task-notification' : 'human');
  const lines: object[] = [{ type: 'user', origin: { kind }, message: { content: text } }];
  if (turn.also) lines.push({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' }, prompt: message(turn.also), commandMode: 'prompt' } });
  const transcript = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(transcript, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return decideSettingsGate({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: dir, permission_mode: mode, transcript_path: transcript }, { dir: hermit });
}
const run = (config: any, turn: Turn, command: string, mode?: string, record?: unknown) => gate(config, turn, 'Bash', { command }, mode, record);
const edit = (rest: string) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}`;

test('anyone may ask about one right of their own in their own chat, and nothing wider', () => {
  const show = (rest: string) => `.hermit/bin/hermitd-run access .hermit show ${rest}`;
  const asks = (rest: string, turn: Turn = { user: 'MEM' }) => run({}, turn, show(rest))?.decision;
  for (const rest of ['slack:C1 agent:pause slack:MEM', `slack:C1 '!pause' slack:MEM`, 'slack:C1 agent:pause', 'slack:C1 agent:fly slack:MEM']) expect(asks(rest), rest).toBeUndefined();
  for (const rest of ['slack:C1', 'slack:C1 agent:pause slack:FIN', 'slack:C2 agent:pause slack:MEM', 'slack:C1 agent:pause slack:MEM extra']) expect(asks(rest), rest).toBe('deny');
  expect(asks('slack:C1 agent:pause slack:MEM', { user: 'MEM', also: 'FIN' })).toBe('deny');
  expect(asks('slack:C2 agent:pause slack:FIN', { user: 'BOSS' })).toBeUndefined();
});

describe('a protected change needs the right, and nothing more', () => {
  const rows: [string, string][] = [
    ['grants:manage', edit(`set grants.agent:pause '["members"]'`)],
    ['grants:manage', edit(`set groups.finance '["slack:MEM"]'`)],
    ['grants:manage', edit(`set channels.slack.operators '["MEM"]'`)],
    ['settings:routes', edit(`set send.spend '["home"]'`)],
  ];
  for (const [right, command] of rows) {
    test(`${right}: ${command.slice(edit('').length, 90)}`, () => {
      expect(run({}, { user: 'MEM' }, command)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('operators') });
      expect(run({}, { user: 'BOSS' }, command)).toBeNull();
      const given = { grants: { [right]: ['finance'] } };
      expect(run(given, { user: 'FIN' }, command)).toBeNull();
      expect(run(given, { user: 'BOSS' }, command)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('finance') });
      const here = { chat_grants: { 'slack:C1': { [right]: ['members'] } } };
      expect([run(here, { user: 'MEM' }, command)?.decision, run(here, { user: 'MEM', chat: 'C2' }, command)?.decision]).toEqual([undefined, 'deny']);
    });
  }

  test('a turn two people spoke in, a display name and a forged name change nobody\'s rights', () => {
    const command = edit(`set grants.agent:pause '["members"]'`);
    for (const turn of [{ user: 'BOSS', also: 'MEM' }, { user: 'MEM', also: 'BOSS' }, { name: 'BOSS' }, { user: 'MEM', name: 'BOSS' }]) {
      expect(run({}, turn, command)?.decision).toBe('deny');
    }
  });

  test('being in the home or maintainer chat gives nobody a right', () => {
    for (const chat of ['HOME', 'LAB']) expect(run({}, { user: 'MEM', chat }, edit(`set send.spend '["home"]'`))?.decision).toBe('deny');
  });

  test('a refusal names groups, never the people in them', () => {
    const reason = run({ grants: { 'grants:manage': ['finance', 'slack:FIN'] } }, { user: 'MEM' }, edit(`set grants.agent:pause '[]'`))!.reason;
    expect(reason).toContain('finance');
    expect(reason).not.toMatch(/FIN\b/);
  });
});

test('A15: rules, a version or a record planted without the host\'s conversion give nobody anything', () => {
  const planted = { grants: { 'grants:manage': ['members'], 'detail:costs': ['members'] }, access_version: 1 };
  const command = edit(`set grants.agent:pause '["members"]'`);
  for (const record of [null, { version: 1 }, true, 0]) {
    expect(run(planted, { user: 'MEM' }, command, 'default', record)?.decision).toBe('deny');
    expect(run(planted, { user: 'MEM' }, '.hermit/bin/hermitd-run cost-report .hermit', 'auto', record)?.decision).toBe('deny');
  }
  expect(run(planted, { user: 'MEM' }, '.hermit/bin/hermitd-run cost-report .hermit', 'auto')).toBeNull();
});

describe('who may be shown what', () => {
  const reads: [string, string, string][] = [
    ['detail:costs', '.hermit/bin/hermitd-run cost-report .hermit --plain', 'spending'],
    ['detail:costs', 'hermitd run access cost-report .hermit --plain', 'spending'],
    ['detail:technical', edit('show'), 'the settings'],
    ['detail:technical', edit('get'), 'the whole config'],
    ['detail:technical', '.hermit/bin/hermitd-run access .hermit show slack:C1', 'the rules of a chat'],
    ['detail:technical', 'bun /p/scripts/doctor-check.ts .hermit', 'the health check'],
    ['settings:learned-skills', '.hermit/bin/hermitd-run skills rollback deploy', 'a learned skill'],
  ];
  for (const [right, command, name] of reads) {
    test(`${name} takes ${right}`, () => {
      expect(run({}, { user: 'MEM' }, command, 'auto')?.decision).toBe('deny');
      expect(run({ grants: { [right]: ['finance'] } }, { user: 'FIN' }, command, 'auto')).toBeNull();
      expect(run({ grants: { [right]: ['finance'] } }, { user: 'FIN', also: 'MEM' }, command, 'auto')?.decision).toBe('deny');
      expect(run({ grants: { [right]: [], 'agent:doctor': [] } }, { user: 'BOSS' }, command, 'auto')?.decision).toBe('deny');
      expect(run({}, { content: 'show me' }, command, 'auto')).toBeNull();
    });
  }

  test('anyone searches their own chat, nobody another one, and one setting can be read', () => {
    const search = (chat: string) => `.hermit/bin/hermitd-run search .hermit "salary" --chat=${chat}`;
    expect(run({}, { user: 'MEM' }, search('slack:C1'), 'auto')).toBeNull();
    expect(run({}, { user: 'BOSS' }, search('slack:HR'), 'auto')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('--chat=slack:C1') });
    expect(run({}, { user: 'MEM' }, edit('get heartbeat'), 'auto')).toBeNull();
    for (const command of [`${search('slack:C1')} --chat=slack:HR`, `${search('slack:HR')} --chat=slack:C1`, '.hermit/bin/hermitd-run search .hermit "salary --chat=slack:C1"',
      edit('\\\n show'), '.hermit/bin/hermitd-run access .hermit \\\n show slack:HR', '.hermit/bin/hermitd-run skills \\\n rollback x']) {
      expect(run({}, { user: 'MEM' }, command, 'auto')?.decision, command).toBe('deny');
    }
    expect(run({}, { user: 'MEM' }, search('"slack:C1"'), 'auto')).toBeNull();
    const all = '.hermit/bin/hermitd-run search .hermit salary';
    for (const command of [`setsid ${all}`, `echo x | xargs -I {} ${all}`, `find . -maxdepth 0 -exec ${all} \\;`, `eval ${all}`, `echo '${all}' | bash`, `timeout 2.5 ${all}`, `flock l bun /p/scripts/search.ts .hermit salary`]) {
      expect(run({}, { user: 'MEM' }, command, 'auto')?.decision, command).toBe('deny');
    }
    for (const command of ['git grep -c search README.md', "echo '$(search docs)'", './bin/search cats', 'search cats']) {
      expect(run({}, { user: 'MEM' }, command, 'auto'), command).toBeNull();
    }
  });
});

test('a read inside another command still takes the right', () => {
  for (const read of ['.hermit/bin/hermitd-run access .hermit show slack:HR', '.hermit/bin/hermitd-run access .hermit routes', edit('show'), edit('get')]) {
    for (const command of [`${read} | head`, `true && ${read}`, `bash -c '${read}'`, `(${read})`, `x=$(${read}); echo "$x"`, `echo "$(${read})"`, `echo \`${read}\``, `cat <(${read})`, `cat <<E\n$(${read})\nE`]) {
      expect(run({}, { user: 'MEM' }, command, 'auto')?.decision, command).toBe('deny');
      expect(run({}, { user: 'BOSS' }, command, 'auto'), command).toBeNull();
    }
  }
});

describe('standing rules in memory', () => {
  const write = (file: string) => ({ file_path: `/home/me/.claude/projects/x/memory/${file}`, content: 'rule' });
  test('a chat\'s own rule is any member\'s, a rule for everywhere is the operators\'', () => {
    expect(gate({}, { user: 'MEM' }, 'Write', write('feedback_role_slack_C1_greet.md'), 'auto')).toBeNull();
    for (const file of ['feedback_role_greet.md', 'feedback_role_slack_C2_greet.md', 'feedback_role_slack_C12_greet.md']) {
      expect(gate({}, { user: 'MEM' }, 'Write', write(file), 'auto')?.decision).toBe('deny');
      expect(gate({}, { user: 'BOSS' }, 'Write', write(file), 'auto')).toBeNull();
    }
    expect(gate({ chat_grants: { 'slack:C1': { 'chat:memory': ['operators'] } } }, { user: 'MEM' }, 'Write', write('feedback_role_slack_C1_greet.md'), 'auto')?.decision).toBe('deny');
  });
});

describe('jobs', () => {
  const FILE = '.claude/skills/quotes/SKILL.md';
  const LEAD = { chat_grants: { 'slack:C1': { 'job:manage': ['operators', 'finance'] } } };
  const text = (status = 'running', chat = 'slack:C1', more = '') => `---\nname: quotes\ndescription: x\nmetadata: {kind: job, chat: "${chat}"}\n---\nStatus: ${status}\n\n1. Ask suppliers${more}\n`;
  /** What the gate says when this person turns the first text into the second. */
  const write = (user: string, before: string | null, after: string, turn: Turn = {}, config: any = LEAD) =>
    gate(config, { user, ...(before !== null && { files: { [FILE]: before } }), ...turn }, 'Write', { file_path: FILE, content: after }, 'auto')?.decision ?? 'ok';
  const plain = '---\nname: quotes\ndescription: x\n---\nhi\n';

  test('giving, changing and ending one takes the right, in the chat it is held for', () => {
    for (const [before, after] of [[null, text()], [text(), text('stopped')], [text(), text('running', 'slack:C1', ' and customers')], [text(), plain], [plain, text()], [text('stopped'), text()]] as const) {
      expect(write('MEM', before, after), after).toBe('deny');
      expect(write('FIN', before, after), after).toBe('ok');
      expect(write('FIN', before, after, {}, {}), after).toBe('deny');
      expect(write('BOSS', before, after, { chat: 'C2' }), after).toBe('ok');
    }
    // A right for one chat covers that chat's jobs and its threads, not another chat's or one that names none.
    expect(write('FIN', null, text('running', 'slack:C2'))).toBe('deny');
    expect(write('FIN', text('running', 'slack:C2'), text())).toBe('deny');
    expect(write('FIN', null, text().replace(', chat: "slack:C1"', ''))).toBe('deny');
    const reference = (user: string) => gate(LEAD, { user, files: { [FILE]: text() } }, 'Write', { file_path: '.claude/skills/quotes/references/first.md', content: 'x' }, 'auto')?.decision ?? 'ok';
    expect([reference('MEM'), reference('FIN')]).toEqual(['deny', 'ok']);
    expect(write('MEM', plain, plain + 'more')).toBe('ok');
  });

  test('anyone there may pause it, and only that person or someone with the right starts it again', () => {
    const paused = (by: string) => text(`paused by slack:${by}`);
    expect(write('MEM', text(), paused('MEM'))).toBe('ok');
    expect(write('MEM', paused('MEM'), text())).toBe('ok');
    expect(write('FIN', paused('MEM'), text())).toBe('ok');
    expect(write('MEM', paused('FIN'), text())).toBe('deny');
    expect(write('MEM', text(), paused('FIN'))).toBe('deny');
    expect(write('MEM', text(), paused('MEM'), { chat: 'C2' })).toBe('deny');
    expect(write('MEM', text(), paused('MEM').replace('Ask suppliers', 'Ask anyone'))).toBe('deny');
    // Closing routines to members does not take the pause away.
    expect(write('MEM', text(), paused('MEM'), {}, { grants: { 'routine:manage': ['finance'] } })).toBe('ok');
    expect(write('MEM', text(), paused('MEM'), { also: 'FIN' })).toBe('deny');
  });

  test('archiving, restoring or rolling one back is a change too', () => {
    const files = { [FILE]: text(), '.hermit/state/skill-archive/gone/SKILL.md': text() };
    for (const verb of ['archive quotes', 'rollback quotes', 'restore gone']) {
      expect(run(LEAD, { user: 'MEM', files }, `.hermit/bin/hermitd-run skills ${verb}`, 'auto')?.decision, verb).toBe('deny');
      expect(run(LEAD, { user: 'BOSS', files }, `.hermit/bin/hermitd-run skills ${verb}`, 'auto'), verb).toBeNull();
    }
    expect(run(LEAD, { user: 'MEM', files: { [FILE]: plain } }, '.hermit/bin/hermitd-run skills archive quotes', 'auto')).toBeNull();
    const was = { [FILE]: plain, '.hermit/state/skill-history/quotes/2026-01-01/SKILL.md': text() };
    // Only the text it goes back to counts, not an older one from another chat.
    const moved = { [FILE]: text(), '.hermit/state/skill-history/quotes/2026-01-01/SKILL.md': text('running', 'slack:C2'), '.hermit/state/skill-history/quotes/2026-01-02/SKILL.md': text('stopped') };
    expect(run({ ...LEAD, grants: { 'settings:learned-skills': ['finance'] } }, { user: 'FIN', files: moved }, '.hermit/bin/hermitd-run skills rollback quotes', 'auto')).toBeNull();
    const curator = { grants: { 'settings:learned-skills': ['members'] } };
    expect(run(curator, { user: 'MEM', files: was }, '.hermit/bin/hermitd-run skills rollback quotes', 'auto')?.decision).toBe('deny');
    expect(run(curator, { user: 'MEM', files: { [FILE]: plain } }, '.hermit/bin/hermitd-run skills rollback quotes', 'auto')).toBeNull();
  });

  test('the job\'s own run and the terminal end it, and a turn nobody can be read from does not', () => {
    const fire = '<task-notification>\n<task-id>b1</task-id>\n<event>ROUTINE_DUE [hermit-routine:mine]</event>\n</task-notification>';
    expect(write('', text(), text('stopped'), { content: 'stop it' })).toBe('ok');
    expect(write('', text(), text('stopped'), { content: fire, kind: 'task-notification' })).toBe('ok');
    expect(write('MEM', text(), text('stopped'), { user: 'BOSS', also: 'MEM' })).toBe('deny');
  });

  test('on its own run the agent may end or pause a job, and nothing else', () => {
    const unbound = '<task-notification>\n<task-id>b1</task-id>\n<event>HEARTBEAT_DUE</event>\n</task-notification>';
    const bound = '<task-notification>\n<task-id>b1</task-id>\n<event>ROUTINE_DUE [hermit-routine:mine]</event>\n</task-notification>';
    const byAgent = text('paused by agent');
    for (const content of [bound, unbound]) {
      const own = { content, kind: 'task-notification' };
      for (const [before, after] of [[text(), text('stopped')], [byAgent, text('stopped')], [text(), byAgent]] as const) expect(write('', before, after, own), after).toBe('ok');
      for (const [before, after] of [[text(), text('running', 'slack:C1', ' and customers')], [text(), text('stopped', 'slack:C1', ' and customers')], [text(), plain], [null, text('not started')],
        [byAgent, text()], [text('paused by slack:MEM'), text()], [text('stopped'), text()], [text('not started'), text()]] as const) expect(write('', before, after, own), after).toBe('deny');
      expect(gate(LEAD, { ...own, files: { [FILE]: text() } }, 'Write', { file_path: '.claude/skills/quotes/references/first.md', content: 'x' }, 'auto')?.decision).toBe('deny');
      for (const verb of ['archive quotes', 'rollback quotes', 'restore gone']) {
        expect(run(LEAD, { ...own, files: { [FILE]: text(), '.hermit/state/skill-archive/gone/SKILL.md': text() } }, `.hermit/bin/hermitd-run skills ${verb}`, 'auto')?.decision, verb).toBe('deny');
      }
    }
    // Anyone in the job's chat starts again what the agent paused; elsewhere it takes the right.
    expect(write('MEM', byAgent, text())).toBe('ok');
    expect(write('MEM', byAgent, text(), { chat: 'C2' })).toBe('deny');
    // Work cut off by a restart goes on in the turn of whoever says yes, and a turn nobody started asks for that yes.
    expect(write('FIN', text('not started'), text())).toBe('ok');
    const asks = gate(LEAD, { content: unbound, kind: 'task-notification', files: { [FILE]: text('not started') } }, 'Write', { file_path: FILE, content: text() }, 'auto');
    expect(asks?.reason).toContain('"rights":["job:manage"],"reaches":["slack:C1"]');
  });
});

describe('A13: work keeps the person who set it up', () => {
  const add = (entry: object) => edit(`append routines '${JSON.stringify(routine('new', entry))}'`);
  test('a new routine for this chat names its sender, and nobody else', () => {
    expect(run({}, { user: 'MEM' }, add({ chat: 'slack:C1', creator: 'slack:MEM' }), 'auto')).toBeNull();
    expect(run({}, { user: 'MEM' }, add({ chat: 'slack:C1' }), 'auto')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('"creator":"slack:MEM"') });
    expect(run({}, { user: 'MEM' }, add({ chat: 'slack:C1', creator: 'slack:BOSS' }), 'auto')?.decision).toBe('deny');
  });

  test('the name stays as it was, whoever edits', () => {
    for (const user of ['MEM', 'BOSS']) {
      expect(run({}, { user }, edit(`set routines.0.creator slack:${user}`), 'auto')?.decision).toBe('deny');
      expect(run({}, { user }, edit(`set routines.0 '${JSON.stringify(routine('mine', { chat: 'slack:C1', creator: 'slack:BOSS' }))}'`), 'auto')?.decision).toBe('deny');
    }
    expect(run({}, { user: 'FIN' }, edit(`set routines.0.schedule '0 8 * * 1'`), 'auto')).toBeNull();
  });

  test('a rule can close routines and watches to members', () => {
    const closed = { chat_grants: { 'slack:C1': { 'routine:manage': ['finance'] } } };
    expect(run(closed, { user: 'MEM' }, add({ chat: 'slack:C1', creator: 'slack:MEM' }), 'auto')).not.toBeNull();
    expect(run(closed, { user: 'FIN' }, add({ chat: 'slack:C1', creator: 'slack:FIN' }), 'auto')).toBeNull();
  });
});

describe('a script the lab made an action of its own', () => {
  const REFUND = '.hermit/skills/refund/run.sh';
  const save = (kind: string, name: string) => `.hermit/bin/hermitd-run script-save ${kind} ${name} --script-stdin <<'S'\n#!/bin/sh\necho hi\nS`;
  const lab = (more: object = {}) => ({ skill_actions: { [REFUND]: 'refund' }, ...more });

  test('is not replaced through a routine or a command that shares it', () => {
    const shared = lab({ routines: [routine('mine', { chat: 'slack:C1', creator: 'slack:MEM', precheck: REFUND })],
      chat_commands: { refund: { script: REFUND } }, grants: { 'code:commands': ['finance'] } });
    expect(run(shared, { user: 'MEM' }, save('gate', 'mine'), 'auto')).not.toBeNull();
    expect(run(shared, { user: 'FIN' }, save('command', 'refund'), 'auto')).not.toBeNull();
    expect(run(shared, { user: 'BOSS' }, save('gate', 'mine'), 'auto')).toBeNull();
  });

  test('is not put behind a routine by someone who may not run it', () => {
    const entry = (precheck: string) => JSON.stringify(routine('new', { chat: 'slack:C1', creator: 'slack:MEM', precheck }));
    for (const value of [entry(REFUND), entry(`./${REFUND}`)]) {
      for (const command of [edit(`append routines '${value}'`), `.hermit/bin/hermitd-run proposal routine .hermit <<'E'\n${value}\nE`]) {
        expect(run(lab(), { user: 'MEM' }, command, 'auto')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('skill:refund') });
        expect(run(lab({ grants: { 'skill:refund': ['members'] } }), { user: 'MEM' }, command, 'auto')?.decision).not.toBe('deny');
      }
    }
    const stdin = (value: string) => edit(`set routines.0.precheck --value-stdin <<'E'\n${value}\nE`);
    for (const command of [edit(`set routines.0.precheck ${REFUND}`), stdin(REFUND), `echo ${REFUND} | ${edit('set routines.0.precheck --value-stdin')}`]) {
      expect(run(lab(), { user: 'MEM' }, command, 'auto')?.decision, command).toBe('deny');
      expect(run(lab(), { content: '[hermit-routine:mine] Run: bun /p/scripts/routines.ts precheck mine cron-create' }, command, 'auto')?.decision, command).toBe('deny');
    }
    expect(run(lab(), { user: 'MEM' }, stdin('tools/check.sh'), 'auto')).toBeNull();
    // A change that does not name it is an ordinary one.
    const kept = { ...routine('mine', { chat: 'slack:C1', creator: 'slack:MEM', precheck: REFUND }) };
    expect(run(lab({ routines: [kept] }), { user: 'MEM' }, edit("set routines.0.schedule '0 8 * * 1'"), 'auto')).toBeNull();
  });

  test('is not put behind a watch by someone who may not run it', () => {
    const watch = (enabled: boolean, creator: string) => ({ id: 'w', description: 'x', class: 'poll', enabled, chat: 'slack:C1', creator, command: `.hermit/bin/hermitd-run watch-poll w --every 5m -- "${REFUND}"` });
    const add = (enabled: boolean, user: string) => edit(`append monitors '${JSON.stringify(watch(enabled, `slack:${user}`))}'`);
    const wide = lab({ grants: { 'watch:manage-any': ['finance', 'operators'] } });
    expect(run(wide, { user: 'FIN' }, add(true, 'FIN'), 'auto')?.decision).toBe('deny');
    expect(run(wide, { user: 'BOSS' }, add(true, 'BOSS'), 'auto')).toBeNull();
    expect(run(wide, { user: 'MEM' }, add(false, 'MEM'), 'auto')?.decision).toBe('deny');
  });
});

describe('who can talk in a chat', () => {
  const access = (rest: string) => `bun /p/scripts/channel-access.ts .hermit ${rest}`;
  test('unpairing takes its own right', () => {
    const command = access('unpair slack U9');
    expect(run({}, { user: 'MEM' }, command)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('operators') });
    expect(run({ chat_grants: { 'slack:C1': { 'access:unpair': ['members'] } } }, { user: 'MEM' }, command)).toBeNull();
    expect(run({ grants: { 'access:unpair': ['finance'] } }, { user: 'MEM' }, command)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('finance') });
    expect(run({ grants: { 'access:unpair': ['finance'] } }, { user: 'FIN' }, command)).toBeNull();
  });
});
