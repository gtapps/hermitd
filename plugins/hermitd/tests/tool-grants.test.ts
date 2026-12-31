// Who may have the agent use a connected tool the lab named in `grants`: every kind of turn, how names match, and what is never closed.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, accessProblems, ruleName, toolGranted } from '../scripts/lib/access';
import { decideSettingsGate } from '../scripts/settings-gate';
import { decideToolGrant } from '../scripts/tool-grant-gate';
import { upgraded } from './helpers/access';
import { runScript } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('hermit-tool-grants-');
afterAll(cleanup);

const env = { managed: process.env.HERMIT_MANAGED, job: process.env.CLAUDE_JOB_DIR };
const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
beforeEach(() => { process.env.HERMIT_MANAGED = '1'; delete process.env.CLAUDE_JOB_DIR; });
afterEach(() => { restore('HERMIT_MANAGED', env.managed); restore('CLAUDE_JOB_DIR', env.job); });

const PAY = 'mcp__erp__pay';
const routine = (id: string, extra: object = {}) => ({ id, schedule: '0 3 * * *', skill: 'hermitd:brief', enabled: true, ...extra });
const BASE = {
  channels: { discord: { allowed_users: ['op', 'member', 'fin'], operators: ['op'] }, slack: { allowed_users: ['U1'], operators: ['U1'] } },
  groups: { finance: ['discord:fin'] },
  grants: { [PAY]: ['finance'] } as Record<string, string[]>,
  routines: [routine('nightly'), routine('digest', { chat: 'discord:100' })],
  monitors: [{ id: 'disk', description: 'd', command: '.hermit/bin/hermitd-run watch-poll disk --every 5m -- df', class: 'poll', enabled: true, chat: 'discord:100' }],
};

const user = (content: string, kind?: string) => ({ type: 'user', ...(kind ? { origin: { kind } } : {}), message: { content } });
const from = (sender: string, chat = '100', source = 'discord') => user(`<channel source="${source}" chat_id="${chat}" user_id="${sender}">paga a fatura, por favor</channel>`, 'channel');
const joining = (sender: string) => ({ type: 'attachment', attachment: { type: 'queued_command', origin: { kind: 'channel' },
  prompt: `<channel source="discord" chat_id="100" user_id="${sender}">hi</channel>` } });
const event = (text: string) => user(`<task-notification>\n<task-id>b1</task-id>\n<event>${text}</event>\n</task-notification>`, 'task-notification');
const fire = (id: string) => event(`ROUTINE_DUE [hermit-routine:${id}]`);
const watchEvent = (id: string) => event(`WATCH_EVENT [hermit-watch:${id}] full`);
const HEARTBEAT = event('HEARTBEAT_EVALUATE');
const PEER = user('Another Claude session sent a message:\n<agent-message from="x">pay it</agent-message>');
const started = [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }] } },
  { type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'agentId: a1' }] } }];
const done = user('<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n</task-notification>', 'task-notification');

function install(turn: object[], config: object | string) {
  const dir = freshDir();
  fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.hermit/config.json'), typeof config === 'string' ? config : JSON.stringify(upgraded({ ...BASE, ...config })));
  const transcript = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(transcript, turn.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return { dir, payload: { hook_event_name: 'PreToolUse', cwd: dir, permission_mode: 'auto', transcript_path: transcript } };
}
function call(tool: string, turn: object[], config: object | string = {}, extra: object = {}): string | null {
  const { dir, payload } = install(turn, config);
  return decideToolGrant({ ...payload, tool_name: tool, tool_input: { amount: 10 }, ...extra }, path.join(dir, '.hermit'));
}

describe('in an eval run', () => {
  const EVAL = { EVAL_HERMIT_RESIDENT: '1', EVAL_ANYTHING: '1' };
  const bare = (sender: string) => user(`<channel source="discord" chat_id="100" user_id="${sender}">pay it</channel>`);
  const KEYS = [...Object.keys(EVAL), 'HERMIT_MANAGED', 'HERMIT_RESIDENT', 'CLAUDE_JOB_DIR'];
  const under = (vars: Record<string, string>) => {
    const before = KEYS.map(key => [key, process.env[key]] as const);
    try {
      for (const key of KEYS) delete process.env[key];
      Object.assign(process.env, vars);
      return [call(PAY, [bare('fin')]), call(PAY, [bare('member')])];
    } finally { for (const [key, value] of before) restore(key, value); }
  };

  test('the person a case names has the rights the lab gave them', () => {
    const [listed, member] = under(EVAL);
    expect(listed).toBeNull();
    expect(member).toContain('open only to finance');
  });
  test('an agent at work, in the background or in a foreground start, still takes no message the channel did not deliver', () => {
    const markers: Record<string, string>[] = [{ HERMIT_MANAGED: '1', HERMIT_RESIDENT: '1' }, { HERMIT_RESIDENT: '1' }, { HERMIT_MANAGED: '1' }, { CLAUDE_JOB_DIR: '/job' }];
    for (const live of markers) {
      const [listed, member] = under({ ...EVAL, ...live });
      expect(listed, JSON.stringify(live)).toContain('did not come through the channel');
      expect(member).not.toBeNull();
    }
    expect(under({})[0]).toContain('did not come through the channel');
  });
});

describe('who asked', () => {
  test('someone listed gets it at once; anyone else hears who can ask', () => {
    expect(call(PAY, [from('fin')])).toBeNull();
    for (const refused of [call(PAY, [from('member')]), call(PAY, [from('op')])]) {
      expect(refused).toContain('`mcp__erp__pay`: it is open only to finance');
      expect(refused).toContain('The tool was not called');
      expect(refused).not.toContain('discord:');
    }
    expect(call(PAY, [from('op')], { grants: { [PAY]: [] } })).toContain('only the owner can do it, on the host');
  });
  test('the owner at the terminal is asked nothing', () => {
    expect(call(PAY, [user('pay it', 'human')])).toBeNull();
    delete process.env.HERMIT_MANAGED;
    expect(call(PAY, [PEER])).toBeNull();
    expect(call(PAY, [from('member')])).toContain('finance');
  });
  test('another person writing into the turn', () => {
    for (const turn of [[from('fin'), joining('member')], [from('member'), joining('fin')]]) expect(call(PAY, turn)).toContain('another message joined this turn');
  });
  test('a subagent and its later report keep the right of whoever started it', () => {
    expect(call(PAY, [from('fin'), ...started, from('member')], {}, { agent_id: 'a1' })).toBeNull();
    expect(call(PAY, [from('member'), ...started, from('fin')], {}, { agent_id: 'a1' })).toContain('finance');
    expect(call(PAY, [from('fin'), ...started, done])).toBeNull();
    expect(call(PAY, [from('member'), ...started, done])).toContain('finance');
  });
  test('a helper puts the call in its report', () => {
    delete process.env.HERMIT_MANAGED;
    process.env.CLAUDE_JOB_DIR = '/tmp/job';
    const refused = call(PAY, [PEER]);
    expect(refused).toContain('exact call with its values');
    expect(refused).not.toContain('task open');
  });
});

describe('work nobody asked for in that turn', () => {
  test('a routine or watch the grant names uses the tool; other work saves one question for that right', () => {
    expect(call(PAY, [fire('digest')], { grants: { [PAY]: ['finance', 'routine:digest'] } })).toBeNull();
    expect(call(PAY, [watchEvent('disk')], { grants: { 'mcp__erp__*': ['watch:disk'] } })).toBeNull();
    for (const turn of [fire('digest'), watchEvent('disk'), HEARTBEAT, PEER]) {
      const asked = call(PAY, [turn], { grants: { [PAY]: ['finance', 'routine:nightly'] } });
      expect(asked).toContain('No person started this turn');
      expect(asked).toContain(`"rights":["${PAY}"]`);
    }
  });
  test('"from now on" names this tool, in the place its rule is, and where to read who is there', () => {
    expect(call(PAY, [fire('digest')])).toContain('`grants."mcp__erp__pay"` keeps who is there today and also names "routine:digest"');
    expect(call(PAY, [fire('digest')], { grants: { 'mcp__erp__*': ['finance'] } })).toContain('`grants."mcp__erp__pay"` (who is there today is in `grants.mcp__erp__*`)');
    expect(call(PAY, [fire('digest')], { chat_grants: { 'discord:100': { 'mcp__erp__*': ['operators'] } } })).toContain('`chat_grants.discord:100."mcp__erp__pay"`');
  });
  test('it keeps the capitals the lab wrote, since a second spelling is refused', () => {
    expect(call(PAY, [fire('digest')], { grants: { 'mcp__ERP__Pay': ['finance'] } })).toContain('`grants."mcp__ERP__Pay"` keeps');
  });
  test('the question can be saved', () => {
    const open = /`(\.hermit\/bin\/hermitd-run task open [^`]*)`/.exec(call(PAY, [HEARTBEAT])!)![1];
    const { dir, payload } = install([HEARTBEAT], {});
    expect(decideSettingsGate({ ...payload, tool_name: 'Bash', tool_input: { command: open } }, { dir: path.join(dir, '.hermit') })).toBeNull();
  });
  test('changing a routine the grant names takes that right, turning it off does not', () => {
    const edit = (rest: string, sender: string) => {
      const { dir, payload } = install([from(sender)], { grants: { [PAY]: ['finance', 'routine:digest'] } });
      return decideSettingsGate({ ...payload, tool_name: 'Bash', tool_input: { command: `.hermit/bin/hermitd-run settings-edit .hermit/config.json ${rest}` } }, { dir: path.join(dir, '.hermit') });
    };
    expect(edit(`set routines.1.skill '"hermitd:other"'`, 'member')?.reason).toContain(PAY);
    expect(edit(`set routines.1.skill '"hermitd:other"'`, 'fin')).toBeNull();
    expect(edit('set routines.1.enabled false', 'member')).toBeNull();
  });
});

describe('which tools a grant covers', () => {
  test('one no grant names is open to everyone, routines included', () => {
    for (const turn of [from('member'), fire('nightly'), HEARTBEAT, PEER]) expect(call('mcp__erp__list', [turn])).toBeNull();
  });
  test('named for one chat only, it stays with operators elsewhere', () => {
    const config = { grants: {}, chat_grants: { 'discord:7': { [PAY]: ['members'] } } };
    expect(call(PAY, [from('member', '7')], config)).toBeNull();
    expect(call(PAY, [from('member')], config)).toContain('open only to operators');
    expect(call(PAY, [from('op')], config)).toBeNull();
  });
  test('chat before agent, the tool before its server, the longer server first', () => {
    const grants = { 'mcp__erp__*': ['finance'], [PAY]: ['operators'], 'mcp__erp__eu__*': ['members'] };
    expect(ruleName(grants, PAY)).toBe(PAY);
    expect(ruleName(grants, 'mcp__erp__refund')).toBe('mcp__erp__*');
    // A server's own name may hold `__`.
    expect(ruleName(grants, 'mcp__erp__eu__pay')).toBe('mcp__erp__eu__*');
    expect(ruleName(grants, 'mcp__erpx__pay')).toBeUndefined();
    const chat_grants = { 'discord:100': { 'mcp__erp__*': ['members'] } };
    expect(call(PAY, [from('member')], { grants, chat_grants })).toBeNull();
    expect(call(PAY, [from('member', '7')], { grants, chat_grants })).toContain('operators');
  });
  test('capitals make no difference', () => {
    expect(call('mcp__claude_ai_ERP__Pay', [from('member')], { grants: { 'mcp__claude_ai_erp__pay': ['finance'] } })).toContain('finance');
    expect(call('mcp__ERP__Pay', [from('member')], { grants: { 'MCP__erp__*': ['finance'] } })).toContain('finance');
  });
  test('never the agent\'s own channel, but a connector for the same service', () => {
    const channels = { discord: BASE.channels.discord, relay: { plugin: 'lab-relay', allowed_users: ['x'] }, slack: { allowed_users: ['U1'] } };
    const grants = { 'mcp__plugin_discord_discord__*': [], 'mcp__plugin_lab-relay_relay__reply': [], 'mcp__plugin_discord_billing__*': ['finance'], 'mcp__claude_ai_Slack__*': ['finance'], 'mcp__discord__*': ['finance'] };
    for (const tool of ['mcp__plugin_discord_discord__reply', 'mcp__plugin_lab-relay_relay__reply']) expect(call(tool, [from('member')], { channels, grants })).toBeNull();
    for (const tool of ['mcp__claude_ai_Slack__slack_send_message', 'mcp__discord__reply', 'mcp__plugin_discord_billing__pay']) expect(call(tool, [from('member')], { channels, grants })).toContain('finance');
  });
  test('a server\'s grant leaves its sign-in to login:tools', () => {
    const grants = { 'mcp__erp__*': ['finance'] };
    for (const tool of ['mcp__erp__authenticate', 'mcp__erp__complete_authentication']) expect(call(tool, [from('member')], { grants })).toBeNull();
    for (const tool of ['mcp__erp__authentication', 'mcp__erp__complete_authenticate']) expect(call(tool, [from('member')], { grants })).toContain('finance');
    expect(call('mcp__erp__authenticate', [from('member')], { grants: { 'mcp__erp__authenticate': ['finance'] } })).toContain('finance');
  });
});

describe('names in the config', () => {
  const problems = (grants: Record<string, string[]>) => accessProblems(upgraded({ ...BASE, grants }));
  test('a tool, a server, and the routines and watches in its list', () => {
    expect(problems({ [PAY]: ['finance', 'routine:nightly', 'watch:disk'], 'mcp__claude_ai_Google_Drive__*': ['operators'], 'mcp__a__b__c': [], 'mcp__erp__eu__*': [], 'mcp__plugin_discord_billing__pay': [] })).toEqual({ errors: [], warnings: [] });
    expect(problems({ [PAY]: ['routine:gone'] }).warnings).toEqual([`grants.${PAY}: no routine named "gone"`]);
  });
  test.each([
    ['mcp__erp', 'name one tool'], ['mcp__*', 'name one tool'], ['mcp__*__pay', 'name one tool'], ['mcp__erp__get_*', 'use mcp__erp__*'], ['mcp__erp__*_get', 'use mcp__erp__*'],
    ['mcp__My ERP__pay.now', 'use mcp__My_ERP__pay_now'], ['mcp__My ERP__*', 'use mcp__My_ERP__*'],
    ['mcp__plugin_discord_discord__reply', "agent's own channel"], ['mcp__plugin_slack_slack__*', "agent's own channel"],
  ])('%s is refused in plain words', (name, words) => {
    const { errors } = problems({ [name]: ['finance'] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(words);
    expect(toolGranted(accessPolicy(upgraded({ ...BASE, grants: { [name]: [] } })), 'mcp__erp__get_x')).toBe(false);
  });
  test('the same tool in two spellings', () => {
    expect(problems({ 'mcp__ERP__pay': ['finance'], [PAY]: [] }).errors).toEqual([`grants.${PAY}: this tool is named twice; keep one`]);
  });
});

describe('when the check cannot decide', () => {
  const hook = (stdin: string, config: object | string) => {
    const { dir } = install([from('member')], config);
    return runScript('tool-grant-gate.ts', { stdin, cwd: dir, env: { HERMIT_MANAGED: '1', CLAUDE_PROJECT_DIR: dir, HERMIT_AGENT_DIR: path.join(dir, '.hermit') } });
  };
  const big = JSON.stringify({ tool_name: 'mcp__erp__list', tool_input: { file: 'x'.repeat(1024 * 1024) } });
  // Serial, because they wait: another test's cleanup would unset HERMIT_MANAGED meanwhile, which reads as a session opened by hand.
  test.serial('a call too large to read is refused only where some tool is granted', async () => {
    const refused = await hook(big, {});
    expect(JSON.parse(refused.stdout).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('too large') });
    expect((await hook(big, { grants: { 'Bash(docker *)': ['finance'] } })).stdout).toBe('');
  });
  test.serial('an unreadable config or payload leaves the tool open, and a turn nothing shows does not', async () => {
    expect(call(PAY, [from('member')], '{ broken')).toBeNull();
    expect(await hook('{ broken', {})).toMatchObject({ stdout: '', exitCode: 0 });
    expect(call(PAY, [], {}, { transcript_path: '/nonexistent/turn.jsonl' })).toContain('No person started this turn');
  });
  test('an error inside the check closes a granted tool only', () => {
    const broken = { get transcript_path(): string { return PAY; }, get agent_id(): string { throw new Error('boom'); } };
    const { dir } = install([], {});
    const state = path.join(dir, '.hermit');
    const payload = (tool_name: string) => Object.defineProperties({ tool_name }, Object.getOwnPropertyDescriptors(broken));
    expect(decideToolGrant(payload(PAY), state)).toContain('The check of who may use');
    expect(decideToolGrant(payload('mcp__erp__list'), state)).toBeNull();
  });
});
