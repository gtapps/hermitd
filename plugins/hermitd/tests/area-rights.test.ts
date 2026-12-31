// Rights named `area:action`: what `area:*` gives, the names older installs saved, and the one-question `access show`.
//
// Usage: bun run test hermitd -- area-rights.test.ts   (from the repo root)

import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { accessPolicy, accessProblems, ACTIONS, areaRights, CLOSED_ACTIONS, heldOn, isActionName, may, mayChange, newlyHeld, type Sender } from '../scripts/lib/access';
import { isBashRule } from '../scripts/lib/bash-rules';
import { currentRight, RENAMED_RIGHTS, renameRights } from '../scripts/lib/renamed-rights';
import { decodeTask, mutateTask } from '../scripts/lib/tasks';
import { runPinnedScript, runScript } from './helpers/run';
import { taskFixture } from './helpers/tasks';
import { freshDirFactory } from './helpers/workdir';

const { freshDir, cleanup } = freshDirFactory('area-rights-');
afterAll(cleanup);

const PEOPLE = { member: 'MEM', operator: 'OP', group: 'LEAD' };
const base = (extra: object = {}): any => ({ channels: { slack: { allowed_users: Object.values(PEOPLE), operators: ['OP'] } },
  groups: { leads: ['slack:LEAD'] }, chat_commands: { $access: 1 }, ...extra });
const at = (user: string, chat = 'C1'): Sender =>
  ({ source: 'slack', user, verified: user, chatId: chat, conversation: `slack:${chat}`, parent: { status: 'none' }, alone: true });
const can = (config: any, user: string, right: string, chat?: string) => may(config, accessPolicy(config), at(user, chat), right).allowed;
const rights = [...ACTIONS.keys()].filter(right => !isBashRule(right));

test('every built-in right is one area and one action', () => {
  for (const right of rights) expect(right).toMatch(/^[a-z]+:[a-z]+(?:-[a-z]+)*$/);
});

describe('area:*', () => {
  test('gives a group every right in that area and nothing outside it', () => {
    const config = base({ grants: { 'settings:*': ['leads'] } });
    const held = rights.filter(right => can(config, 'LEAD', right) && !can(base(), 'LEAD', right));
    expect(held.sort()).toEqual(['settings:change', 'settings:instructions', 'settings:learned-skills', 'settings:routes']);
    expect(can(config, 'OP', 'settings:change')).toBe(false);
    expect(accessProblems(config)).toEqual({ errors: [], warnings: [] });
  });

  test('replaces the members\' defaults like any grant', () => {
    const config = base({ grants: { 'work:*': ['leads'] } });
    expect(['LEAD', 'MEM', 'OP'].map(user => can(config, user, 'work:ask'))).toEqual([true, false, false]);
  });

  test('a right\'s own rule beats its area in one place, and one chat beats the whole agent', () => {
    const config = base({ grants: { 'agent:*': ['leads'], 'agent:pause': ['operators'] }, chat_grants: { 'slack:C7': { 'agent:*': ['members'] }, 'slack:C8': { 'agent:stop': [] } } });
    expect([can(config, 'LEAD', 'agent:stop'), can(config, 'LEAD', 'agent:pause'), can(config, 'OP', 'agent:pause')]).toEqual([true, false, true]);
    expect([can(config, 'MEM', 'agent:pause', 'C7'), can(config, 'LEAD', 'agent:stop', 'C8'), can(config, 'LEAD', 'agent:resume', 'C8')]).toEqual([true, false, true]);
  });

  test('never gives a closed right, everything the agent knows, or a name the lab chose', () => {
    for (const area of ['security:*', 'search:*', 'command:*', 'skill:*', 'Bash:*', 'nothing:*', '*']) {
      expect(areaRights(area)).toEqual([]);
      const config = base({ grants: { [area]: ['members'] }, chat_commands: { $access: 1, deploy: { script: 'd.ts' } } });
      expect([...ACTIONS.keys(), 'command:deploy'].filter(right => can(config, 'MEM', right) && !can(base({ chat_commands: config.chat_commands }), 'MEM', right))).toEqual([]);
      expect(newlyHeld(base(), config)).toEqual([]);
      expect(accessProblems(config).errors).toHaveLength(1);
    }
    for (const right of [...CLOSED_ACTIONS, 'search:everything']) expect([...ACTIONS.keys()].flatMap(name => areaRights(`${name.split(':')[0]}:*`))).not.toContain(right);
  });
});

test('a question about one chat takes the right for any chat when it is answered in another', () => {
  const yes = (user: string, chat: string, right: string) => mayChange(base(), accessPolicy(base()), at(user, chat), right, ['slack:C1']).allowed;
  for (const right of ['chat:instructions', 'chat:listen']) expect([yes('MEM', 'C1', right), yes('MEM', 'C2', right), yes('OP', 'C2', right)]).toEqual([true, false, true]);
});

test('closing a chat\'s own right leaves those who hold it for any chat able to answer there', () => {
  for (const [own, any] of [['chat:instructions', 'chat:instructions-any'], ['chat:listen', 'chat:listen-any']] as const) {
    for (const closed of [[], ['leads']]) {
      const config = base({ grants: { [own]: closed } });
      const place = { source: 'slack', chatId: 'C1', conversation: 'slack:C1', parent: { status: 'none' as const } };
      expect(['OP', 'MEM'].map(user => mayChange(config, accessPolicy(config), at(user), own, ['slack:C1']).allowed)).toEqual([true, false]);
      expect(heldOn(config, accessPolicy(config), place, [own], ['slack:C1'])).toBe(true);
      const nobody = base({ grants: { [own]: [], [any]: [] } });
      expect(heldOn(nobody, accessPolicy(nobody), place, [own], ['slack:C1'])).toBe(false);
    }
  }
});

/** Who had each right by default under its old name. */
const OLD_DEFAULTS: Record<string, string> = {
  members: 'help mute unmute restart status scheduled work steer task_own task_chat routine watch offer_chat chat_memory tool_confirm',
  operators: 'pause stop resume snooze release cancel clear compact model effort advisor doctor mcp context reload-plugins status_detail scheduled_detail see_costs technical_detail '
    + 'routine_global watch_global decide offer_agent learned_skill_manage admit channel_access unpair enroll_chat share_chat chat_instructions chat_behavior '
    + 'settings_manage grants_manage routes_manage command_manage script_manage send_script_manage mods_manage agent_login mcp_login',
  nobody: 'recall_all agent_rules permission-mode credentials_manage isolation_manage',
};

describe('names from before', () => {
  // These also became a right over one's own chat, which members hold by default. A lab's saved list still applies to it.
  const OWN = new Map([['chat_instructions', 'chat:instructions'], ['chat_behavior', 'chat:listen']]);

  test('each has a new one with the same default, and together they cover every pre-browser right', () => {
    const old = Object.entries(OLD_DEFAULTS).flatMap(([who, names]) => names.split(' ').map(name => [name, who]));
    expect(old.map(([name]) => name).sort()).toEqual([...RENAMED_RIGHTS.keys()].sort());
    for (const [name, who] of old) for (const right of RENAMED_RIGHTS.get(name)!) expect([right, ACTIONS.get(right)]).toEqual([right, (OWN.get(name) === right ? 'members' : who) as any]);
    expect([...RENAMED_RIGHTS.values()].flat().sort()).toEqual([...rights].filter(right => !['browser:control', 'browser:save-logins', 'job:manage'].includes(right)).sort());
  });

  test('a list saved under any of them gives the same people the same thing, and nobody anything more', () => {
    for (const [name, now] of RENAMED_RIGHTS) {
      for (const list of [['members'], ['operators'], ['leads'], ['slack:MEM'], []]) {
        const named = (user: string) => list.includes('members') || (user === 'OP' && list.includes('operators')) || (user === 'LEAD' && list.includes('leads')) || list.includes(`slack:${user}`);
        const agent = base({ grants: { [name]: list } }), chat = base({ chat_grants: { 'slack:C1': { [name]: list } } });
        for (const config of [agent, chat]) expect(renameRights(config)).toEqual({ dropped: [], unknown: [] });
        for (const user of Object.values(PEOPLE)) for (const right of rights) {
          const expected = now.includes(right) ? named(user) : can(base(), user, right);
          expect([name, list, user, right, can(agent, user, right), can(chat, user, right), can(chat, user, right, 'C2')]).toEqual([name, list, user, right, expected, expected, can(base(), user, right)]);
        }
      }
    }
  });

  test('a new name already there keeps its list, and a name no right has stays and is reported', () => {
    const config = base({ grants: { pause: ['members'], 'agent:pause': ['operators'], settings_manage: ['leads'], 'settings:change': ['operators'], fly: ['members'], 'command:deploy': ['leads'], 'chat:*': ['members'], 'fun:*': ['members'], 'Bash(docker *)': ['leads'] },
      chat_grants: { 'slack:C1': { stop: ['leads'], swim: [] } }, skill_actions: { 'a.ts': 'pause' } });
    expect(renameRights(config)).toEqual({ dropped: ['grants.pause', 'grants.settings_manage'], unknown: ['grants.fly', 'grants.fun:*', 'chat_grants.slack:C1.swim'] });
    expect(config.grants).toEqual({ 'agent:pause': ['operators'], 'settings:instructions': ['leads'], 'settings:change': ['operators'], fly: ['members'], 'command:deploy': ['leads'], 'chat:*': ['members'], 'fun:*': ['members'], 'Bash(docker *)': ['leads'] });
    expect(config.chat_grants).toEqual({ 'slack:C1': { 'agent:stop': ['leads'], swim: [] } });
    expect(config.skill_actions).toEqual({ 'a.ts': 'pause' });
  });

  test('the upgrade step renames them once, says what it left, and changes nothing the second time', async () => {
    const hermit = path.join(freshDir(), '.hermit');
    fs.mkdirSync(path.join(hermit, 'state'), { recursive: true });
    const file = path.join(hermit, 'config.json');
    fs.writeFileSync(file, JSON.stringify(base({ grants: { decide: ['leads'], fly: ['members'] }, send: { agent_login: ['host'] } })));
    const step = () => runPinnedScript('settings-edit.ts', hermit, [file, 'migrate', 'lab-access']);
    const first = await step();
    expect(JSON.parse(first.stdout).note).toContain('grants.fly');
    const after = fs.readFileSync(file, 'utf8');
    expect(JSON.parse(after)).toMatchObject({ grants: { 'answer:questions': ['leads'], fly: ['members'] }, send: { agent_login: ['host'] } });
    expect((await step()).exitCode).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(after);
  });

  test('an open question saved with one is read before the upgrade, and rewritten once by it', async () => {
    const f = taskFixture(); try {
      f.put('config.json', { channels: { discord: { operators: ['op'] } }, grants: { 'settings:routes': ['discord:lead'] }, chat_commands: { $access: 1 } });
      const { id } = mutateTask(f.dir, 'open', undefined, { requester: 'agent', title: 'Send reports to #ops?', done: 'Answer recorded', conversation: 'discord:room', 'waiting-on': 'chat', asked: true,
        decision: JSON.stringify({ purpose: 'input', authority: 'chat', rights: ['routes_manage'], generation: 1 }) }, '') as { id: string };
      const file = path.join(f.dir, 'tasks', `${id}.md`);
      expect(fs.readFileSync(file, 'utf8')).toContain('routes_manage');
      expect(await f.ok('migrate-approvers', [])).toEqual({ status: 'ok', migrated: 1 });
      const once = fs.readFileSync(file, 'utf8');
      expect(JSON.parse(decodeTask(once).decision!).rights).toEqual(['settings:routes']);
      expect(once).not.toContain('routes_manage');
      expect(await f.ok('migrate-approvers', [])).toEqual({ status: 'ok', migrated: 0 });
      expect(fs.readFileSync(file, 'utf8')).toBe(once);
      const answer = (user: string) => mutateTask(f.dir, 'answer', id, { chat: 'discord:room', user, reply: 'yes' }, '') as any;
      expect(answer('op')).toMatchObject({ status: 'refused' });
      expect(answer('lead')).toMatchObject({ status: 'match', answer: 'yes' });
    } finally { f.cleanup(); }
    for (const name of RENAMED_RIGHTS.keys()) expect(isActionName(currentRight(name))).toBe(true);
  });
});

describe('access show, one question', () => {
  const config = base({ grants: { 'agent:stop': ['leads'], 'settings:*': ['leads'], 'detail:costs': ['slack:LEAD'] }, chat_grants: { 'slack:C7': { 'agent:pause': ['members'] } } });
  const show = (...args: string[]) => ask(config, ...args);
  const ask = async (config: object, ...args: string[]) => {
    const hermit = path.join(freshDir(), '.hermit');
    fs.mkdirSync(hermit);
    fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config));
    return JSON.parse((await runScript('access.ts', { args: [hermit, 'show', ...args], cwd: path.dirname(hermit) })).stdout);
  };

  test('gives the verdict, the rule behind it and the groups that have the right', async () => {
    const rows: [string, string, string, object][] = [
      ['slack:C1', '!pause', 'MEM', { right: 'agent:pause', allowed: false, reason: 'not_granted', from: 'default', rule: 'default', open_to: [['operators']] }],
      ['slack:C1', 'agent:stop', 'LEAD', { allowed: true, from: 'agent', rule: 'grants.agent:stop', open_to: [['leads']] }],
      ['slack:C7', 'agent:pause', 'MEM', { allowed: true, from: 'chat', rule: 'chat_grants.slack:C7.agent:pause', open_to: [['members']] }],
      ['slack:C1', 'settings:routes', 'OP', { allowed: false, from: 'agent', rule: 'grants.settings:*', open_to: [['leads']] }],
      ['slack:C1', 'security:credentials', 'OP', { allowed: false, from: 'default', rule: 'default', open_to: [['host']] }],
      ['slack:C1', 'detail:costs', 'OP', { allowed: false, rule: 'grants.detail:costs', open_to: [['named_people']] }],
      ['slack:C1', 'chat:status', 'GONE', { allowed: false, reason: 'not_admitted', open_to: [['members']] }],
    ];
    for (const [chat, right, user, expected] of rows) {
      const answer = await show(chat, right, `slack:${user}`);
      expect(answer).toMatchObject({ conversation: chat, person: `slack:${user}`, ...expected });
      for (const other of Object.values(PEOPLE)) if (other !== user) expect(JSON.stringify(answer)).not.toContain(`slack:${other}`);
    }
    const anyone = await show('slack:C1', 'agent:stop');
    expect(anyone).toEqual({ conversation: 'slack:C1', right: 'agent:stop', from: 'agent', rule: 'grants.agent:stop', open_to: [['leads']], someone_may: true });
  });

  test('in a thread whose chat is unknown, another chat\'s rule that closes the right is not named', async () => {
    const answer = await ask({ channels: { discord: { operators: ['OP'] } }, chat_commands: { $access: 1 }, chat_grants: { 'discord:900': { 'agent:pause': [] } } }, 'discord:200', 'agent:pause', 'discord:OP');
    expect(answer).toMatchObject({ allowed: false, rule: 'chat_grants', open_to: [['operators'], ['host']] });
    expect(JSON.stringify(answer)).not.toContain('900');
  });

  test('a command that is off says so, its other name included, and the right behind it stays', async () => {
    const config = base({ chat_commands: { $access: 1, doctor: { enabled: false } } });
    for (const command of ['!doctor', '!checkup', '!Checkup']) expect(await ask(config, 'slack:C1', command, 'slack:OP')).toMatchObject({ allowed: false, command_off: true });
    expect(await ask(config, 'slack:C1', 'agent:doctor', 'slack:OP')).toMatchObject({ allowed: true });
  });

  test('a command in capitals is the same command', async () => {
    expect(await ask(base(), 'slack:C1', '!Checkup', 'slack:OP')).toMatchObject({ right: 'agent:doctor', allowed: true });
  });

  test('a command members have in a task thread of its own names both answers', async () => {
    expect(await ask(base(), 'slack:C1', '!clear', 'slack:MEM')).toMatchObject({ allowed: false, open_to: [['operators']], in_task_thread_open_to: [['members']] });
    expect(await ask(base({ grants: { 'session:*': ['operators'] } }), 'slack:C1', '!clear', 'slack:MEM')).not.toHaveProperty('in_task_thread_open_to');
    expect(await ask(base(), 'slack:C1', '!pause', 'slack:MEM')).not.toHaveProperty('in_task_thread_open_to');
  });

  test('an unknown right lists the ones there are, and a person of another channel is an error', async () => {
    const unknown = await show('slack:C1', 'agent:fly', 'slack:NOBODY');
    expect(unknown).toMatchObject({ status: 'none', reason: 'unknown_right' });
    expect(unknown.rights).toContain('agent:pause');
    expect(await show('slack:C1', 'agent:stop', 'discord:1')).toEqual({ error: 'invalid_person' });
  });
});
