// Who may have the agent run a host command: every kind of turn against the defaults, a lab's own rules, and work that runs on its own.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, accessProblems } from '../scripts/lib/access';
import { decideSettingsGate } from '../scripts/settings-gate';
import { freshDirFactory } from './helpers/workdir';
import { upgraded } from './helpers/access';

const { freshDir, cleanup } = freshDirFactory('hermit-host-commands-');
afterAll(cleanup);

const env = { managed: process.env.HERMIT_MANAGED, job: process.env.CLAUDE_JOB_DIR };
const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
beforeEach(() => { process.env.HERMIT_MANAGED = '1'; delete process.env.CLAUDE_JOB_DIR; });
afterEach(() => { restore('HERMIT_MANAGED', env.managed); restore('CLAUDE_JOB_DIR', env.job); });

const routine = (id: string, extra: object = {}) => ({ id, schedule: '0 3 * * *', skill: 'hermitd:brief', enabled: true, ...extra });
const BASE = {
  channels: { discord: { allowed_users: ['op', 'member', 'fin'], operators: ['op'] }, slack: { allowed_users: ['U1', 'U2'], operators: ['U1'] } },
  groups: { lab_team: ['discord:fin'] },
  routines: [routine('nightly'), routine('digest', { chat: 'discord:100' })],
  monitors: [{ id: 'disk', description: 'd', command: '.hermit/bin/hermitd-run watch-poll disk --every 5m -- df', class: 'poll', enabled: true, chat: 'discord:100' }],
};

const user = (content: string, kind?: string, extra: object = {}) => ({ type: 'user', ...(kind ? { origin: { kind } } : {}), ...extra, message: { content } });
const from = (sender: string, chat = '100', source = 'discord') => user(`<channel source="${source}" chat_id="${chat}" user_id="${sender}">reinicia, por favor</channel>`, 'channel');
const joining = (sender: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' },
  prompt: `<channel source="discord" chat_id="100" user_id="${sender}">hi</channel>` } });
const TYPED = user('restart it', 'human');
const fire = (id: string) => user(`<task-notification>\n<task-id>b1</task-id>\n<event>ROUTINE_DUE [hermit-routine:${id}]</event>\n</task-notification>`, 'task-notification');
const watchEvent = (id: string) => user(`<task-notification>\n<task-id>b1</task-id>\n<event>WATCH_EVENT [hermit-watch:${id}] full</event>\n</task-notification>`, 'task-notification');
const HEARTBEAT = user('<task-notification>\n<task-id>b1</task-id>\n<event>HEARTBEAT_EVALUATE</event>\n</task-notification>', 'task-notification');
const PEER = user('Another Claude session sent a message:\n<agent-message from="x">restart it</agent-message>');
const starts = (tool: string, name = 'Agent') => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: tool, name, input: {} }] } });
const launched = (tool: string, agent: string) => ({ type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: agent }, message: { content: [{ type: 'tool_result', tool_use_id: tool, content: `agentId: ${agent}` }] } });
const messaged = (tool: string, agent: string, resumed: boolean) => ({ type: 'user', toolUseResult: { success: true, message: `to ${agent}`, ...(resumed ? { resumedAgentId: agent } : {}) }, message: { content: [{ type: 'tool_result', tool_use_id: tool, content: 'ok' }] } });
const done = (tool: string, agent: string) => user(`<task-notification>\n<task-id>${agent}</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>completed</status>\n</task-notification>`, 'task-notification');

function decide(command: string, turn: object[], config: object = {}, extra: object = {}, setup = true, notes: Record<string, object | string> = {}): string | null {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
  if (setup) fs.writeFileSync(path.join(dir, '.hermit/config.json'), JSON.stringify(upgraded({ ...BASE, ...config })));
  const transcript = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(transcript, turn.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  for (const [agent, note] of Object.entries(notes)) {
    fs.mkdirSync(path.join(dir, 'turn/subagents'), { recursive: true });
    fs.writeFileSync(path.join(dir, `turn/subagents/agent-${agent}.meta.json`), typeof note === 'string' ? note : JSON.stringify(note));
  }
  const verdict = decideSettingsGate({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir, permission_mode: 'auto', transcript_path: transcript, ...extra },
    { dir: path.join(dir, '.hermit') });
  if (verdict) expect(verdict.decision).toBe('deny');
  return verdict?.reason ?? null;
}

/** The same for another call, in the agent's own folder. */
const change = (turn: object[], extra: object, config: object = { backup: { folder: 'agent' } }): string | null => decide('', turn, config, extra);

const OPERATORS = ['docker restart web', 'kubectl rollout restart deployment/web', "ssh deploy@app 'sudo systemctl restart nginx'", 'git push origin main', 'git commit --no-verify -m wip',
  'claude mcp add --transport http crm https://mcp.example.com/mcp', 'claude plugin install notes@lab --scope local'];
const CLOSED = ['git push --force-with-lease origin fix', 'git push -f', 'git reset --hard HEAD~1', 'npm publish'];
const setup = (proposal: object) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup apply <<'P'\n${JSON.stringify(proposal)}\nP`;
const edit = (rest: string) => `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}`;

describe('the defaults', () => {
  test.each(OPERATORS)('%s: an operator gets it at once, a member hears who can ask', (command) => {
    expect(decide(command, [from('op')])).toBeNull();
    expect(decide(command, [from('U1', '7', 'slack')])).toBeNull();
    const refused = decide(command, [from('member')]);
    expect(refused).toContain('it is open only to operators');
    expect(refused).toContain('Bash(');
    expect(refused).toContain('says nothing about them');
    expect(refused).not.toContain('discord:');
    // The same id on another channel is somebody else.
    expect(decide(command, [from('op', '7', 'slack')])).not.toBeNull();
  });
  test.each(CLOSED)('%s: nobody in chat', (command) => {
    for (const sender of ['op', 'member']) expect(decide(command, [from(sender)])).toContain('only the owner can do it, on the host');
    expect(decide(command, [TYPED])).toBeNull();
  });
  test('ordinary commands are nobody\'s to refuse', () => {
    for (const turn of [[from('member')], [HEARTBEAT], [PEER]]) for (const command of ['git push origin my-branch', 'ls', 'git commit -m "docker notes"', 'npm test', 'claude mcp list', 'claude mcp get crm', 'claude plugin list']) {
      expect(decide(command, turn)).toBeNull();
    }
  });
});

describe('what the lab grants', () => {
  test('a listed command replaces its default: a group, a person, or one chat', () => {
    const grants = { 'Bash(ssh *)': ['lab_team'], 'Bash(git push --force*)': ['operators'], 'Bash(docker *)': ['discord:member'] };
    expect(decide('ssh app uptime', [from('fin')], { grants })).toBeNull();
    expect(decide('ssh app uptime', [from('op')], { grants })).toContain('open only to lab_team');
    expect(decide('git push -f', [from('op')], { grants })).toBeNull();
    expect(decide('docker ps', [from('member')], { grants })).toBeNull();
    expect(decide('docker ps', [from('op')], { grants })).toContain('only to people the lab named');
    const chat_grants = { 'discord:100': { 'Bash(docker *)': ['members'] } };
    expect(decide('docker ps', [from('member')], { chat_grants })).toBeNull();
    expect(decide('docker ps', [from('member', '7')], { chat_grants })).toContain('operators');
  });
  test('a command of its own, and one named for a single chat stays with operators elsewhere', () => {
    expect(decide('cd infra && terraform apply', [from('member')], { grants: { 'Bash(terraform *)': ['lab_team'] } })).toContain('open only to lab_team');
    expect(decide('cd infra && terraform apply', [from('fin')], { grants: { 'Bash(terraform *)': ['lab_team'] } })).toBeNull();
    const chat_grants = { 'discord:7': { 'Bash(terraform *)': ['members'] } };
    expect([decide('terraform plan', [from('member', '7')], { chat_grants }), decide('terraform plan', [from('op')], { chat_grants })]).toEqual([null, null]);
    expect(decide('terraform plan', [from('member')], { chat_grants })).toContain('operators');
  });
  test('adding tools opened to members of one chat, and named for a routine', () => {
    const add = ['claude mcp add crm https://mcp.example.com/mcp', 'claude mcp remove crm', 'claude plugin install notes@lab'];
    const chat_grants = { 'discord:100': { 'Bash(claude mcp add*)': ['members'], 'Bash(claude plugin install*)': ['members'] } };
    for (const command of add) {
      expect(decide(command, [from('member')], { chat_grants })).toBeNull();
      expect(decide(command, [from('member', '7')], { chat_grants })).toContain('open only to operators');
      expect(decide(command, [fire('nightly')])).toContain('No person started this turn');
    }
    expect(decide(add[0], [fire('nightly')], { grants: { 'Bash(claude mcp add*)': ['operators', 'routine:nightly'] } })).toBeNull();
  });
  test('two matching rules: the sender needs both', () => {
    const grants = { 'Bash(git push *)': ['members'] };
    expect(decide('git push origin x', [from('member')], { grants })).toBeNull();
    expect(decide('git push --force origin x', [from('member')], { grants })).toContain('Bash(git push --force*)');
    expect(decide('docker ps && git reset --hard', [from('op')])).toContain('Bash(git reset --hard*)');
  });
  test('an operator cannot open a closed command, and opens the others', () => {
    expect(decide(setup({ grants: { 'Bash(npm publish*)': ['operators'] } }), [from('op')])).toContain('to someone who does not hold it');
    expect(decide(setup({ grants: { 'Bash(terraform *)': ['lab_team'], 'Bash(docker *)': ['members'] } }), [from('op')])).toBeNull();
    expect(decide(setup({ grants: { 'Bash(terraform *)': ['members'] } }), [from('member')])).toContain('(grants:manage)');
  });
  test('a rule is a valid action and may name a routine or watch', () => {
    const config = (list: string[]) => upgraded({ ...BASE, grants: { 'Bash(docker *)': list } });
    expect(accessProblems(config(['operators', 'routine:nightly', 'watch:disk']))).toEqual({ errors: [], warnings: [] });
    expect(accessProblems(config(['routine:gone'])).warnings).toEqual(['grants.Bash(docker *): no routine named "gone"']);
    expect(accessProblems(upgraded({ ...BASE, grants: { 'Bash()': [] } })).errors).toHaveLength(1);
    expect(accessPolicy(config(['routine:nightly'])).grants['Bash(docker *)']).toEqual(['routine:nightly']);
  });
});

describe('who is shown to have asked', () => {
  test('another person writing into the turn, or a message the channel did not deliver', () => {
    expect(decide('docker ps', [from('op'), joining('member')])).toContain('another message joined this turn');
    expect(decide('docker ps', [from('op'), joining('op')])).toBeNull();
    const second = decide('docker ps', [from('member'), joining('op')]);
    expect(second).toContain('another message joined this turn');
    expect(second).not.toContain('open only to');
    const wake = { type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'task-notification' }, prompt: 'wake' } };
    for (const late of [joining('member'), wake]) expect(decide('docker ps', [from('member'), late])).toBe(decide('docker ps', [from('member')]));
    expect(decide('docker ps', [user(from('op').message.content)])).toContain('did not come through the channel');
    expect(decide('docker ps', [from('member'), joining('fin')], { grants: { 'Bash(docker *)': ['members'] } })).toBeNull();
  });
  test('the owner is asked nothing: typed, handed back, or in a session opened by hand', () => {
    const back = [TYPED, starts('t1'), launched('t1', 'a1'), done('t1', 'a1')];
    expect(decide('git reset --hard', back)).toBeNull();
    expect(decide('docker ps', [PEER])).not.toBeNull();
    delete process.env.HERMIT_MANAGED;
    expect(decide('docker ps', [PEER])).toBeNull();
    expect(decide('docker ps', [from('member')])).toContain('operators');
  });
  test('a folder that is not set up as an agent has no one to tell apart', () => {
    expect(decide('docker ps', [PEER], {}, {}, false)).toBeNull();
  });
  test('a skill\'s own command is not run while it loads, unless it is open to everyone', () => {
    const load = { hook_event_name: 'PreSkillShellCommand' };
    expect(decide('docker ps', [from('op')], {}, load)).toContain('while it loads');
    expect(decide('docker ps', [from('op')], { grants: { 'Bash(docker *)': ['members'] } }, load)).toBeNull();
  });
});

describe('a subagent works for whoever started it', () => {
  const agent = { agent_id: 'a1' };
  const start = [starts('t1'), launched('t1', 'a1')];
  test('not for the person whose turn it is by then', () => {
    expect(decide('docker ps', [from('member'), ...start, from('op')], {}, agent)).toContain('open only to operators');
    expect(decide('docker ps', [from('op'), ...start, from('member')], {}, agent)).toBeNull();
    expect(decide('docker ps', [from('op'), ...start, joining('member')], {}, agent)).toBeNull();
    expect(decide(edit('set agent_name Rex'), [from('member'), ...start, from('op')], {}, agent)).toContain('(settings:change)');
  });
  test('a restart hands it over, a message to one still at work does not', () => {
    const again = (resumed: boolean) => [from('member'), ...start, from('op'), starts('t2', 'SendMessage'), messaged('t2', 'a1', resumed)];
    expect(decide('docker ps', again(true), {}, agent)).toBeNull();
    expect(decide('docker ps', again(false), {}, agent)).toContain('open only to operators');
  });
  test('one the turn waits for is the turn\'s, and one nothing shows is nobody\'s', () => {
    expect(decide('docker ps', [from('op'), starts('t1')], {}, agent, true, { a1: { toolUseId: 't1', requestShape: 'foreground' } })).toBeNull();
    const lost = decide('docker ps', [from('op'), starts('t9'), launched('t9', 'other')], {}, agent);
    expect(lost).toContain('No person started this turn');
    expect(lost).toContain('You are a subagent');
  });
  test('a launch far back in the transcript is found before the newest turn is taken for it', () => {
    const filler = { type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(600_000) }] } };
    const later = (sender: string) => [from(sender), starts('t2')];
    expect(decide('docker ps', [from('member'), ...start, filler, ...later('op')], {}, agent)).toContain('open only to operators');
    expect(decide('docker ps', [from('op'), ...start, filler, ...later('member')], {}, agent)).toBeNull();
  });
  test('its report back keeps the right of the person who asked', () => {
    expect(decide('docker ps', [from('op'), ...start, done('t1', 'a1')])).toBeNull();
    expect(decide('docker ps', [from('member'), ...start, done('t1', 'a1')])).toContain('open only to operators');
  });
});

// Shapes seen live on Claude Code 2.1.358: only the main session's transcript reaches the hook, and a subagent started
// by another one is recorded there nowhere. Its note is the one place that names who started it.
describe('a subagent the main session did not start, while another person\'s turn waits', () => {
  const start = [starts('t1'), launched('t1', 'a1')];
  const forked = [starts('t1', 'Skill'), { type: 'user', toolUseResult: { success: true, commandName: 'report', status: 'forked', background: true, agentId: 'a1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'launched' }] } }];
  const workflow = [starts('t1', 'Workflow'), { type: 'user', toolUseResult: { status: 'async_launched', taskType: 'local_workflow', runId: 'wf_1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'launched' }] } }];
  const main = { toolUseId: 't1', spawnDepth: 1, requestShape: 'background' };
  const nested = { parentAgentId: 'a1', spawnDepth: 2 };
  const NOTES = {
    a1: main,
    agent: { ...nested, toolUseId: 'n1', requestShape: 'background' },
    fetch: { ...nested, toolUseId: 'n2', requestShape: 'foreground' },
    fork: { ...nested, requestShape: 'foreground' },
    deeper: { parentAgentId: 'agent', spawnDepth: 3, toolUseId: 'n3', requestShape: 'background' },
  };
  const answer = (who: string) => `.hermit/bin/hermitd-run task answer .hermit T-1 --chat discord:100 --user ${who} --reply yes`;
  const run = (command: string, turn: object[], id: string, notes: Record<string, object | string> = NOTES) => decide(command, turn, {}, { agent_id: id }, true, notes);
  // The two calls a turn waits for: an agent, and a skill that forks in the foreground, whose note names no call.
  const WAITS = { agent: starts('t2'), skill: starts('t2', 'Skill') };

  for (const [wait, waits] of Object.entries(WAITS)) {
    for (const id of ['agent', 'fetch', 'fork', 'deeper']) {
      test(`${id}, while the turn waits for its own ${wait}`, () => {
        for (const command of ['docker ps', edit('set agent_name Rex')]) {
          expect(run(command, [from('member'), ...start, from('op'), waits], id)).toContain('open');
          expect(run(command, [from('op'), ...start, from('member'), waits], id)).toBeNull();
          expect(run(command, [from('op'), ...start, from('op'), waits], id)).toBeNull();
        }
      });
    }
    test(`a skill that forked into the background, while the turn waits for its own ${wait}`, () => {
      const note = { a1: { spawnDepth: 1, requestShape: 'background' } };
      expect(run('docker ps', [from('member'), ...forked, from('op'), waits], 'a1', note)).toContain('open only to operators');
      expect(run('docker ps', [from('op'), ...forked, from('member'), waits], 'a1', note)).toBeNull();
    });
    test(`a workflow's agent is nobody's, while the turn waits for its own ${wait}`, () => {
      for (const [first, second] of [['member', 'op'], ['op', 'member'], ['op', 'op']]) {
        expect(run('docker ps', [from(first), ...workflow, from(second), waits], 'w1', {})).toContain('No person started this turn');
        expect(run('docker ps', [from(first), ...workflow, from(second), waits], 'deep', { deep: { parentAgentId: 'w1', requestShape: 'foreground' } })).toContain('No person started this turn');
      }
    });
    test(`a missing, unreadable or empty note shows nobody, while the turn waits for its own ${wait}`, () => {
      const turn = [from('op'), ...start, from('op'), waits];
      for (const notes of [{}, { agent: '{"parentAg' }, { agent: '' }, { agent: 'null' }, { agent: {} }, { deeper: NOTES.deeper }] as Array<Record<string, object | string>>) {
        for (const id of ['agent', 'deeper']) expect(run('docker ps', turn, id, notes)).toContain('No person started this turn');
      }
    });
  }

  test('one person\'s own keep that right with no call waiting, and when the waiting one started them', () => {
    for (const id of ['agent', 'fetch', 'fork', 'deeper']) {
      expect(run('docker ps', [from('op'), ...start], id)).toBeNull();
      expect(run('docker ps', [from('op'), starts('t1')], id)).toBeNull();
      expect(run('docker ps', [from('member'), starts('t1')], id)).toContain('open only to operators');
    }
    expect(run('docker ps', [from('op'), starts('t2', 'Skill')], 'a1', { a1: { spawnDepth: 1, requestShape: 'foreground' } })).toBeNull();
  });
  test('one whose starter was restarted since may be either person\'s', () => {
    const again = (first: string, second: string) => [from(first), ...start, from(second), starts('t2', 'SendMessage'), messaged('t2', 'a1', true), starts('t3', 'Skill')];
    for (const [first, second] of [['member', 'op'], ['op', 'member']]) expect(run('docker ps', again(first, second), 'agent')).toContain('No person started this turn');
  });
  test('a long chain is followed to its start, and notes that name each other end', () => {
    const chain = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, { parentAgentId: i ? `c${i - 1}` : 'a1' }]));
    expect(run('docker ps', [from('op'), ...start, from('member'), starts('t2')], 'c11', chain)).toBeNull();
    expect(run('docker ps', [from('member'), ...start, from('op'), starts('t2')], 'c11', chain)).toContain('open only to operators');
    expect(run('docker ps', [from('op'), starts('t2')], 'x', { x: { parentAgentId: 'y' }, y: { parentAgentId: 'x' } })).toContain('No person started this turn');
  });
  test('a launch further back than is read shows nobody', () => {
    const filler = Array(9).fill({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] } });
    for (const [first, second] of [['member', 'op'], ['op', 'member']]) {
      const turn = [from(first), ...start, ...filler, from(second), starts('t2')];
      for (const id of ['a1', 'agent']) expect(run('docker ps', turn, id)).toContain('No person started this turn');
    }
  });
  test('it answers only for the person it works for', () => {
    for (const late of [[], [starts('t2')]]) {
      const turn = [from('member'), ...start, from('op'), ...late];
      for (const id of ['a1', 'agent', 'deeper']) {
        expect(run(answer('op'), turn, id)).toContain('did not write in this turn');
        expect(run(answer('member'), turn, id)).toBeNull();
      }
      expect(run(answer('member'), [from('op'), ...start, from('member'), ...late], 'a1')).toContain('did not write in this turn');
      expect(run(answer('op'), turn, 'w1', {})).toContain('did not write in this turn');
    }
    expect(run(answer('op'), [from('member'), ...start, from('op'), joining('op')], 'a1')).toContain('did not write in this turn');
    expect(run(answer('op'), [from('member'), joining('op'), ...start], 'a1')).toBeNull();
    expect(decide(answer('op'), [from('member'), ...start, from('op')])).toBeNull();
  });
});

describe('work that runs on its own', () => {
  const named = (item: string) => ({ grants: { 'Bash(docker *)': ['operators', item] } });
  test('a routine or watch the rule names runs it; another one asks once', () => {
    expect(decide('docker system prune -f', [fire('nightly')], named('routine:nightly'))).toBeNull();
    expect(decide('docker system prune -f', [fire('digest')], named('routine:digest'))).toBeNull();
    expect(decide('docker restart web', [watchEvent('disk')], named('watch:disk'))).toBeNull();
    for (const turn of [fire('digest'), watchEvent('disk'), HEARTBEAT, PEER]) {
      const asked = decide('docker ps', [turn], named('routine:nightly'));
      expect(asked).toContain('No person started this turn');
      expect(asked).toContain('"rights":["Bash(docker *)"]');
    }
    expect(decide('docker ps', [fire('digest')])).toContain('also names "routine:digest"');
    expect(decide('docker ps', [HEARTBEAT])).not.toContain('from now on');
  });
  test('a yes from now on covers every rule the command matches', () => {
    const asked = decide('docker ps && ssh test uptime', [fire('nightly')])!;
    expect(asked).toContain('`grants."Bash(docker *)"` and `grants."Bash(ssh *)"` each keep');
    const grants = { 'Bash(docker *)': ['operators', 'routine:nightly'], 'Bash(ssh *)': ['operators', 'routine:nightly'] };
    expect(decide('docker ps && ssh test uptime', [fire('nightly')], { grants })).toBeNull();
  });
  test('two routines in one turn both have to be named, and a person writing into it uses neither', () => {
    const both = user('<task-notification>\n<task-id>b1</task-id>\n<event>ROUTINE_DUE [hermit-routine:nightly] [hermit-routine:other]</event>\n</task-notification>', 'task-notification');
    const config = { ...named('routine:nightly'), routines: [routine('nightly'), routine('other')] };
    expect(decide('docker ps', [both], config)).not.toBeNull();
    expect(decide('docker ps', [fire('nightly'), joining('member')], named('routine:nightly'))).not.toBeNull();
  });
  test('its worker, and that worker\'s report, keep the routine\'s right', () => {
    const work = [fire('nightly'), starts('t1'), launched('t1', 'a1')];
    expect(decide('docker ps', [...work, from('member')], named('routine:nightly'), { agent_id: 'a1' })).toBeNull();
    expect(decide('docker ps', [...work, done('t1', 'a1')], named('routine:nightly'))).toBeNull();
  });
  test('the question it is told to save can be saved, whatever the rule', () => {
    for (const command of ['git commit --no-verify -m wip', 'docker ps', 'git push --force']) {
      const open = /`(\.hermit\/bin\/hermitd-run task open [^`]*)`/.exec(decide(command, [HEARTBEAT])!)![1];
      expect(decide(open, [HEARTBEAT])).toBeNull();
    }
  });
  test('open to members is open to it too', () => {
    for (const turn of [fire('nightly'), HEARTBEAT, PEER]) expect(decide('docker ps', [turn], { grants: { 'Bash(docker *)': ['members'] } })).toBeNull();
  });
  test('a helper puts the command in its report', () => {
    delete process.env.HERMIT_MANAGED;
    process.env.CLAUDE_JOB_DIR = '/tmp/job';
    const refused = decide('docker ps', [PEER]);
    expect(refused).toContain('in your report');
    expect(refused).not.toContain('task open');
  });
  test('a rule that holds a quote stays one argument of the question', () => {
    expect(decide("say it's", [HEARTBEAT], { grants: { "Bash(say it's*)": ['operators'] } })).toContain(`"rights":["Bash(say it'\\''s*)"]`);
  });
});

describe('changing a routine or watch a rule names takes that right', () => {
  const config = { grants: { 'Bash(docker *)': ['operators', 'routine:digest', 'watch:disk'] } };
  const json = (value: unknown) => `'${JSON.stringify(value)}'`;
  const digest = BASE.routines[1];
  test('a member still changes, stops and starts the chat\'s other work', () => {
    expect(decide(edit(`set routines.1.schedule '"0 4 * * *"'`), [from('member')])).toBeNull();
    for (const rest of ['set routines.1.enabled false', 'unset routines.1']) expect(decide(edit(rest), [from('member')], config)).toBeNull();
    expect(decide(edit(`append routines ${json(routine('new', { chat: 'discord:100', creator: 'discord:member' }))}`), [from('member')], config)).toBeNull();
  });
  test('but not what that one does, nor a new one under its name', () => {
    const changed = { ...digest, skill: 'hermitd:other' };
    const upsert = `.hermit/bin/hermitd-run proposal routine .hermit --routine-stdin <<'R'\n${JSON.stringify(changed)}\nR`;
    for (const command of [edit(`set routines.1.skill '"hermitd:other"'`), edit(`set routines.1 ${json(changed)}`), upsert]) {
      expect(decide(command, [from('member')], config)).toContain('Bash(docker *)');
      expect(decide(command, [from('op')], config)).toBeNull();
    }
    expect(decide(edit(`append routines ${json({ ...digest, creator: 'discord:member' })}`), [from('member')], { ...config, routines: [routine('nightly')] })).toContain('Bash(docker *)');
  });
  test('a watch that runs a host command takes its right to save, and none to leave as it is', () => {
    const watch = (command: string, enabled = false) => edit(`append monitors ${json({ id: 'w', description: 'd', command: `.hermit/bin/hermitd-run watch-poll w --every 5m -- ${command}`, class: 'poll', enabled, chat: 'discord:100', creator: 'discord:member' })}`);
    expect(decide(watch('docker ps'), [from('member')])).toContain('Bash(docker *)');
    expect(decide(watch('df'), [from('member')])).toBeNull();
    expect(decide(watch('docker ps', true), [from('member')])).toContain('Bash(docker *)');
    expect(decide(watch('"docker ps"', true), [from('member')])).toContain('Bash(docker *)');
    expect(decide(watch('df', true), [from('member')])).toBeNull();
    const start = [starts('t1', 'Monitor')];
    expect(decide('docker logs -f web', [from('op'), ...start])).toBeNull();
    expect(decide('docker logs -f web', [from('member'), ...start])).toContain('operators');
  });
});

describe('text that only names a protected command', () => {
  const NOTES = 'The lab no longer allows `git commit --no-verify`.';
  const ADVICE = 'run that script again with the text on stdin in one quoted heredoc';
  const send = 'upgrade-attempt event U-1 reported --stdin';
  const heredoc = (verb: string, text: string) => `.hermit/bin/hermitd-run ${verb} <<'NOTES'\n${JSON.stringify({ maintainer: text, text })}\nNOTES`;

  test('is refused outside a heredoc, and the refusal says how to send it', () => {
    const piped = `jq -n --arg m '${NOTES}' '{maintainer:$m}' | .hermit/bin/hermitd-run ${send}`;
    const refused = decide(piped, [HEARTBEAT])!;
    expect(refused).toStartWith('Refused, nothing in this command ran');
    expect(refused.indexOf(ADVICE)).toBeGreaterThan(0);
    expect(refused.indexOf(ADVICE)).toBeLessThan(refused.indexOf('Save one question'));
    expect(decide(piped, [HEARTBEAT], {}, { agent_id: 'a1' })).toContain(ADVICE);
    expect(decide(piped, [from('member')])).toContain(ADVICE);
    expect(decide(piped, [from('op')])).toBeNull();
  });

  test.each(['upgrade-attempt note U-1 --stdin', send])('passes to `%s` in a quoted heredoc, whatever it names', (verb) => {
    for (const text of [NOTES, `Run \`${edit("set channels.discord.operators '[\"1\"]'")}\`.`, 'Run `hermitd run request-restart`.']) {
      expect(decide(heredoc(verb, text), [HEARTBEAT])).toBeNull();
      expect(decide(heredoc(verb, text), [HEARTBEAT], {}, { agent_id: 'a1' })).toBeNull();
    }
  });

  test.each([
    'git commit --no-verify -m wip',
    `git commit --no-verify -m wip | .hermit/bin/hermitd-run ${send}`,
    `jq -n "$(git commit --no-verify -m wip)" | .hermit/bin/hermitd-run ${send}`,
    `${heredoc(send, 'done')}\ngit commit --no-verify -m wip`,
  ])('a real one stays refused: %s', (command) => {
    for (const turn of [HEARTBEAT, from('member')]) expect(decide(command, [turn])).toContain('--no-verify');
  });
});

describe('a direct change of the agent\'s own .mcp.json', () => {
  const write = (file: string) => ({ tool_name: 'Write', tool_input: { file_path: file, content: '{}' } });
  const bash = (command: string) => ({ tool_input: { command } });
  const ways = [write('.mcp.json'), write('sub/../.mcp.json'), { tool_name: 'Edit', tool_input: { file_path: '.mcp.json', old_string: 'a', new_string: 'b' } }];

  test.each(ways)('%j takes the right to add a server', (way) => {
    expect(change([from('op')], way)).toBeNull();
    expect(change([TYPED], way)).toBeNull();
    const told = change([from('member')], way);
    expect(told).toContain('a change of `.mcp.json` takes `Bash(claude mcp add*)`: it is open only to operators');
    expect(told).toContain('Nothing was changed.');
    expect(change([fire('nightly')], way)).not.toBeNull();
    expect(change([from('member')], way, { backup: { folder: 'agent' }, chat_grants: { 'discord:100': { 'Bash(claude mcp add*)': ['members'] } } })).toBeNull();
    expect(change([from('member')], way, {})).toBeNull();
    expect(change([from('member')], way, { backup: { folder: 'shared' } })).toBeNull();
  });

  test('a helper hands it to the main agent', () => {
    process.env.CLAUDE_JOB_DIR = '/tmp/job';
    expect(change([user('add it')], write('.mcp.json'))).toContain('Put the exact change');
  });

  // Auto mode reviews a shell command, and knows this file.
  test.each([write('projects/web/.mcp.json'), bash('cat .mcp.json'), bash('git restore --staged .mcp.json')])('%j does not', (way) => {
    expect(change([from('member')], way)).toBeNull();
  });
});
