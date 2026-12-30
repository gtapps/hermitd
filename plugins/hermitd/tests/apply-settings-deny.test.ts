import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript, PLUGIN_ROOT } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';
import { ACCESS_MARK } from '../scripts/lib/access';
import { ASKED_COMMANDS } from '../scripts/lib/access-migrate';

const { freshDir, cleanup } = freshDirFactory('hermit-deny-');
afterAll(cleanup);

const PATTERNS = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates', 'deny-patterns.json'), 'utf8'),
) as { deny: string[]; ask: string[]; hardened: string[] };
const DENY = PATTERNS.deny;
/** What releases before host commands were checked by who asked seeded as prompts. */
const HOST = ASKED_COMMANDS;
const HARDENED = PATTERNS.hardened;
/** As few of today's rules as any release seeded. */
const OLDEST = DENY.slice(0, 12);
const LEGACY_HARD_BLOCKS = [
  'Bash(npm publish*)',
  'Bash(git push --force*)',
  'Bash(git push origin main*)',
  'Bash(git reset --hard*)',
  'Bash(*--no-verify*)',
];

function seedSettings(dir: string, settings: any): string {
  const claude = path.join(dir, '.claude');
  fs.mkdirSync(claude, { recursive: true });
  const file = path.join(claude, 'settings.local.json');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return file;
}

function readSettings(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

describe('apply-settings.ts deny', () => {
  test('git clean is refused at once, never asked about', () => {
    expect(DENY.filter(rule => rule.includes('clean'))).toEqual(['Bash(git clean *)', 'Bash(git * clean -*)']);
  });

  test('deny standard seeds deny, opens no prompt, and removes nothing: a Hardened install keeps its hard blocks', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, {
      permissions: { deny: [...LEGACY_HARD_BLOCKS, 'Bash(operator-own*)'] },
    });
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'standard'] });
    expect(r.exitCode).toBe(0);
    const settings = readSettings(file);
    const deny = settings.permissions.deny;
    for (const pattern of DENY) expect(deny).toContain(pattern);
    expect(settings.permissions.ask).toBeUndefined();
    for (const pattern of LEGACY_HARD_BLOCKS) expect(deny).toContain(pattern);
    expect(JSON.parse(r.stdout)).toEqual({ added: [] });
    expect(deny).toContain('Bash(operator-own*)');
    expect(JSON.stringify(settings)).not.toContain('Write(');
  });

  test('deny hardened merges host commands and the files of the agent into deny and strips nothing', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, {
      permissions: { deny: ['Bash(operator-own*)'] },
    });
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'hardened'] });
    expect(r.exitCode).toBe(0);
    const settings = readSettings(file);
    const deny = settings.permissions.deny;
    for (const pattern of DENY) expect(deny).toContain(pattern);
    for (const pattern of [...HOST, ...HARDENED]) expect(deny).toContain(pattern);
    expect(settings.permissions.ask).toBeUndefined();
    expect(deny).toContain('Bash(operator-own*)');
    for (const pattern of LEGACY_HARD_BLOCKS) expect(deny).toContain(pattern);
    expect(r.stdout.trim()).toBe('OK');
    expect(JSON.stringify(settings)).not.toContain('Write(');
  });

  test('deny ask-only adds nothing to a previously-seeded file', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, {
      permissions: { deny: [...OLDEST, 'Bash(operator-own*)'] },
    });
    const before = fs.readFileSync(file, 'utf8');
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'ask-only'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ added: [] });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  const UPDATE_SPELLINGS = [
    'Bash(hermitd update*)',
    'Bash(*/hermitd update*)',
    'Bash(*.hermit/bin/hermitd-update*)',
    'Bash(*.hermit/bin/hermitd-run hermitd-update*)',
    'Bash(hermitd run *hermitd-update*)',
    'Bash(*/hermitd run *hermitd-update*)',
  ];

  // The standard and hardened tests above carry every DENY entry; this pins the spellings.
  test('every hermitd update spelling is a seeded deny rule, not an ask', () => {
    for (const pattern of UPDATE_SPELLINGS) {
      expect(DENY).toContain(pattern);
    }
  });

  test('deny deny-only adds the missing deny rules to a seeded Standard install', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, {
      permissions: { deny: [...OLDEST, 'Bash(operator-own*)'], ask: [...UPDATE_SPELLINGS] },
    });
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'deny-only'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ added: DENY.slice(12) });
    const settings = readSettings(file);
    for (const pattern of [...DENY, 'Bash(operator-own*)']) expect(settings.permissions.deny).toContain(pattern);
    expect(settings.permissions.ask).toEqual(UPDATE_SPELLINGS);
  });

  test('deny deny-only adds nothing on Hardened and skips an unseeded file', async () => {
    const dir = freshDir();
    const hardened = seedSettings(dir, { permissions: { deny: ['Bash(operator-own*)'] } });
    await runScript('apply-settings.ts', { args: [hardened, 'deny', 'hardened'] });
    const before = fs.readFileSync(hardened, 'utf8');
    let r = await runScript('apply-settings.ts', { args: [hardened, 'deny', 'deny-only'] });
    expect(JSON.parse(r.stdout)).toEqual({ added: [] });
    expect(fs.readFileSync(hardened, 'utf8')).toBe(before);
    const virgin = seedSettings(freshDir(), { permissions: { deny: ['Bash(operator-own*)'] } });
    const untouched = fs.readFileSync(virgin, 'utf8');
    r = await runScript('apply-settings.ts', { args: [virgin, 'deny', 'deny-only'] });
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skipped', reason: 'not_seeded' });
    expect(fs.readFileSync(virgin, 'utf8')).toBe(untouched);
  });

  test('trust-workspace apply spellings are refused under Hardened, but check is not', () => {
    const patterns = [
      'Bash(bun */scripts/trust-workspace.ts apply *)',
      'Bash(*.hermit/bin/hermitd-run trust-workspace apply*)',
      'Bash(hermitd run trust-workspace apply*)',
      'Bash(*/hermitd run trust-workspace apply*)',
    ];
    expect(HARDENED.filter((pattern) => pattern.includes('trust-workspace'))).toEqual(patterns);
    for (const [index, command] of [
      'bun /plugin/scripts/trust-workspace.ts check /root/.hermit /root/repo',
      '/root/.hermit/bin/hermitd-run trust-workspace check /root/.hermit /root/repo',
      'hermitd run trust-workspace check /root/.hermit /root/repo',
      '/usr/bin/hermitd run trust-workspace check /root/.hermit /root/repo',
    ].entries()) {
      const glob = patterns[index].slice(5, -1).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
      expect(new RegExp(`^${glob}$`).test(command)).toBe(false);
      expect(new RegExp(`^${glob}$`).test(command.replace(' check ', ' apply '))).toBe(true);
    }
  });

  test('ask-retire removes only the rules the plugin seeded, once', async () => {
    const seeded = seedSettings(freshDir(), { permissions: { ask: ['Bash(lab-deploy *)', ...HARDENED, 'Bash(docker compose *)'], deny: DENY } });
    let r = await runScript('apply-settings.ts', { args: [seeded, 'ask-retire'] });
    expect(JSON.parse(r.stdout)).toEqual({ removed: HARDENED });
    expect(readSettings(seeded).permissions).toEqual({ ask: ['Bash(lab-deploy *)', 'Bash(docker compose *)'], deny: DENY });
    const once = fs.readFileSync(seeded, 'utf8');
    r = await runScript('apply-settings.ts', { args: [seeded, 'ask-retire'] });
    expect(JSON.parse(r.stdout)).toEqual({ removed: [] });
    expect(fs.readFileSync(seeded, 'utf8')).toBe(once);
  });

  test('ask-retire leaves a Hardened install as it is', async () => {
    const file = seedSettings(freshDir(), {});
    await runScript('apply-settings.ts', { args: [file, 'deny', 'hardened'] });
    const before = fs.readFileSync(file, 'utf8');
    expect(JSON.parse((await runScript('apply-settings.ts', { args: [file, 'ask-retire'] })).stdout)).toEqual({ removed: [] });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('ask-retire keeps a rule with the same text where setup seeded nothing', async () => {
    const file = seedSettings(freshDir(), { permissions: { ask: [HARDENED[0]], deny: ['Bash(operator-own*)', DENY[0]] } });
    const before = fs.readFileSync(file, 'utf8');
    expect(JSON.parse((await runScript('apply-settings.ts', { args: [file, 'ask-retire'] })).stdout)).toEqual({ status: 'skipped', reason: 'not_seeded' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('ask-add adds the rules named once, beside what is there', async () => {
    const file = seedSettings(freshDir(), { permissions: { ask: ['Bash(lab-deploy *)'] } });
    const add = async () => JSON.parse((await runScript('apply-settings.ts', { args: [file, 'ask-add', 'Edit(*.hermit/config.json)', 'Bash(lab-deploy *)'] })).stdout);
    expect(await add()).toEqual({ added: ['Edit(*.hermit/config.json)'] });
    expect(await add()).toEqual({ added: [] });
    expect(readSettings(file).permissions.ask).toEqual(['Bash(lab-deploy *)', 'Edit(*.hermit/config.json)']);
  });

  test('deny ask-only skips and writes nothing on a virgin file', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, { permissions: { deny: ['Bash(operator-own*)'] } });
    const before = fs.readFileSync(file, 'utf8');
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'ask-only'] });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 'skipped', reason: 'not_seeded' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('re-runs add nothing — additive and idempotent', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, { permissions: { deny: ['Bash(operator-own*)'] } });
    await runScript('apply-settings.ts', { args: [file, 'deny', 'standard'] });
    const once = readSettings(file);
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'standard'] });
    expect(r.exitCode).toBe(0);
    const twice = readSettings(file);
    expect(twice.permissions.deny).toEqual(once.permissions.deny);
    expect(twice.permissions.ask).toBeUndefined();
    expect(twice.permissions.deny.filter((p: string) => p === 'Bash(rm -fr *)').length).toBe(1);
    expect(twice.permissions.deny).toContain('Bash(operator-own*)');
  });

  test('unknown deny arg exits 1', async () => {
    const dir = freshDir();
    const file = seedSettings(dir, {});
    const r = await runScript('apply-settings.ts', { args: [file, 'deny', 'consent'] });
    expect(r.exitCode).toBe(1);
  });
});


test('Hardened refuses every spelling of message rewording, leaving maintenance and reads alone', () => {
  const spellings = [
    'bun /plugin/scripts/messages.ts', '/root/.hermit/bin/hermitd-run messages',
    'hermitd run messages', '/usr/bin/hermitd run messages',
  ];
  const patterns = HARDENED.filter(pattern => pattern.includes('messages'));
  expect(patterns).toHaveLength(8);
  const matches = (command: string) => patterns.some(pattern => {
    const glob = pattern.slice(5, -1).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
    return new RegExp(`^${glob}$`).test(command);
  });
  for (const spelling of spellings) {
    for (const verb of ['set', 'reset']) expect(matches(`${spelling} ${verb} .hermit deny_tail text`)).toBe(true);
    for (const verb of ['scaffold', 'apply', 'clear', 'list', 'status']) expect(matches(`${spelling} ${verb} .hermit`)).toBe(false);
  }
});


// Every rule-adding step of the shipped changelog, oldest first, then the one that takes hermitd's own ask rules back.
describe('an upgrade across every release that added rules', () => {
  const log = fs.readFileSync(path.join(PLUGIN_ROOT, 'CHANGELOG.md'), 'utf8');
  const steps = [...log.matchAll(/apply-settings\.ts <(?:resolved-)?settings[-_]file> (deny (?:deny-only|ask-only|ask-stamp))`/g)].map(([, op]) => op.split(' ')).reverse();
  const upgrade = async (permissions: object) => {
    const dir = freshDir();
    fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
    const file = seedSettings(dir, { permissions });
    const before = fs.readFileSync(file, 'utf8');
    const gitClean = ['deny-add', '--if-seeded', 'Bash(git clean *)', 'Bash(git * clean -*)'];
    const results: any[] = [];
    for (const op of [...steps, gitClean, ['ask-retire']]) {
      const { stdout, exitCode } = await runScript('apply-settings.ts', { args: [file, ...op] });
      expect(exitCode).toBe(0);
      results.push(stdout.trim() === 'OK' ? 'OK' : JSON.parse(stdout));
    }
    return { file, before, results };
  };

  test('no step seeds on the strength of one rule', () => {
    expect(steps.some(op => op[1] === 'deny-only')).toBe(true);
    expect(steps.length).toBeGreaterThan(8);
    expect(log).not.toMatch(/<resolved-settings-file> deny standard`/);
    expect(log).not.toMatch(/contain `"Bash\(rm -rf \*\)"`/);
  });

  test('where setup was skipped, the lab\'s own rules in our words stay and nothing is added', async () => {
    const own = { deny: ['Bash(rm -rf *)', 'Bash(git clean *)', 'Bash(lab-wipe *)'], ask: ['Edit(*.hermit/INSTRUCTIONS.md)', 'Bash(ssh *)'] };
    const { file, before, results } = await upgrade(own);
    for (const result of results) expect(result).toEqual({ status: 'skipped', reason: 'not_seeded' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('a Standard install still gets every rule, and gives back every prompt hermitd added', async () => {
    const { file, results } = await upgrade({ deny: [...OLDEST, 'Bash(lab-wipe *)'], ask: [...HARDENED, 'Bash(lab-deploy *)'] });
    expect(results.at(-1)).toEqual({ removed: HARDENED });
    const { deny, ask } = readSettings(file).permissions;
    expect([...deny].sort()).toEqual([...DENY, 'Bash(lab-wipe *)'].sort());
    expect(ask).toEqual(['Bash(lab-deploy *)']);
  });
});

describe('offered ask history', () => {
  test('nothing is offered any more, and what an install had been offered stays on record', async () => {
    const dir = freshDir();
    const state = path.join(dir, '.hermit/state');
    fs.mkdirSync(state, { recursive: true });
    const file = seedSettings(dir, { permissions: { deny: OLDEST, ask: ['operator'] } });
    const record = path.join(state, 'ask-offered.json');
    fs.writeFileSync(record, JSON.stringify(HOST));
    for (const profile of ['ask-only', 'ask-stamp', 'standard']) {
      expect((await runScript('apply-settings.ts', { args: [file, 'deny', profile] })).exitCode).toBe(0);
      expect(readSettings(file).permissions.ask).toEqual(['operator']);
      expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toEqual(HOST);
    }
  });
  test('ask-stamp skips unseeded settings and missing state', async () => {
    const dir = freshDir();
    fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
    expect(JSON.parse((await runScript('apply-settings.ts', { args: [seedSettings(dir, {}), 'deny', 'ask-stamp'] })).stdout)).toEqual({ status: 'skipped', reason: 'not_seeded' });
    const noState = seedSettings(freshDir(), { permissions: { deny: [DENY[0]] } });
    expect(JSON.parse((await runScript('apply-settings.ts', { args: [noState, 'deny', 'ask-stamp'] })).stdout)).toEqual({ status: 'skipped', reason: 'no_state_dir' });
  });
});

describe('migrate host-commands', () => {
  function agent(settings: Record<string, unknown>, config: object = { chat_commands: { [ACCESS_MARK]: 1 } }) {
    const dir = freshDir();
    for (const [name, body] of Object.entries({ '.hermit/config.json': config, ...settings })) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
    }
    fs.mkdirSync(path.join(dir, '.hermit/state'), { recursive: true });
    const run = async () => JSON.parse((await runScript('settings-edit.ts', { cwd: dir, args: ['.hermit/config.json', 'migrate', 'host-commands'] })).stdout);
    return { dir, run, grants: () => readSettings(path.join(dir, '.hermit/config.json')).grants };
  }
  const local = '.claude/settings.local.json';

  test('a Standard or Hardened install opens nothing, in whichever file its rules are', async () => {
    for (const settings of [{ [local]: { permissions: { ask: HOST } } }, { '.claude/settings.json': { permissions: { deny: HOST } } },
      { [local]: { permissions: { ask: HOST.slice(1) } }, '.hermit/claude-settings.json': { permissions: { ask: HOST.slice(0, 1) } } }]) {
      const { run, grants } = agent(settings);
      expect(await run()).toEqual({ opened: [] });
      expect(grants()).toBeUndefined();
    }
  });

  test('a rule the lab removed stays open to members, and one it already granted stays as it is', async () => {
    const { run, grants } = agent({ [local]: { permissions: { ask: HOST.slice(2) } } }, { chat_commands: { [ACCESS_MARK]: 1 }, grants: { [HOST[1]]: ['operators'], 'detail:costs': [] } });
    expect(await run()).toEqual({ opened: [HOST[0]] });
    expect(grants()).toEqual({ [HOST[1]]: ['operators'], 'detail:costs': [], [HOST[0]]: ['members'] });
  });

  test('a second run after the prompts are gone opens nothing more', async () => {
    const { dir, run, grants } = agent({ [local]: { permissions: { deny: DENY, ask: HOST } } });
    await run();
    await runScript('apply-settings.ts', { args: [path.join(dir, local), 'ask-retire'] });
    expect(readSettings(path.join(dir, local)).permissions.ask).toEqual([]);
    expect(await run()).toEqual({ opened: [] });
    expect(grants()).toBeUndefined();
  });

  test('setup that seeded nothing leaves all of them open, and settings nobody can read open none', async () => {
    expect(await agent({}).run()).toEqual({ opened: HOST });
    const broken = agent({ [local]: '{ not json' });
    expect(await broken.run()).toEqual({ opened: [], unread: [local] });
    expect(broken.grants()).toBeUndefined();
  });

  test('a run cut off before its record still tells what it opened', async () => {
    const { dir, run, grants } = agent({ [local]: { permissions: { ask: HOST.slice(1) } } });
    await run();
    fs.unlinkSync(path.join(dir, '.hermit/state/host-commands-upgrade.json'));
    expect(await run()).toEqual({ opened: [HOST[0]] });
    expect(grants()).toEqual({ [HOST[0]]: ['members'] });
  });

  test('a quoted path keeps a rule with dots whole', async () => {
    const { dir, grants } = agent({});
    const edit = (...args: string[]) => runScript('settings-edit.ts', { cwd: dir, args: ['.hermit/config.json', ...args] });
    await edit('set', 'grants.Bash(./deploy.sh *)', '["operators"]');
    await edit('append', 'grants.Bash(./deploy.sh *)', 'discord:1');
    expect(grants()).toEqual({ 'Bash(./deploy.sh *)': ['operators', 'discord:1'] });
    await edit('unset', 'grants.Bash(./deploy.sh *).1');
    expect(grants()).toEqual({ 'Bash(./deploy.sh *)': ['operators'] });
  });

  test('an agent whose access settings have not moved yet is left for later', async () => {
    const { dir, run } = agent({}, {});
    expect(await run()).toEqual({ error: 'migration_conflict:access_not_converted' });
    expect(fs.existsSync(path.join(dir, '.hermit/state/host-commands-upgrade.json'))).toBe(false);
  });
});

describe('migrate ask-rules', () => {
  const ENROLL = ['Bash(*channel-access*group-add*)', 'Bash(*channel-access*group-allow*)'];
  const seeded = { permissions: { deny: DENY, ask: [...HARDENED, 'Bash(lab-deploy *)'] } };
  function agent(config: object, target: 'local' | 'committed' = 'local', record: object | null = { opened: [] }) {
    const dir = freshDir();
    const write = (name: string, body: unknown) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
    };
    write('.hermit/config.json', { chat_commands: { [ACCESS_MARK]: 1 }, ...config });
    write('.hermit/state/hatch-options.json', { target });
    if (record) write('.hermit/state/host-commands-upgrade.json', record);
    const run = async () => (await runScript('settings-edit.ts', { cwd: dir, args: ['.hermit/config.json', 'migrate', 'ask-rules'] })).stdout.trim();
    const read = (name: string) => readSettings(path.join(dir, name));
    return { dir, write, run, read, record: () => read('.hermit/state/host-commands-upgrade.json') };
  }

  test('changes the settings file setup chose, and only that one', async () => {
    for (const [target, own, other] of [['local', '.claude/settings.local.json', '.claude/settings.json'], ['committed', '.claude/settings.json', '.claude/settings.local.json']] as const) {
      const a = agent({ enroll_chats: 'open', approval_chats: 'console' }, target);
      a.write(own, seeded);
      a.write(other, seeded);
      expect(await a.run()).toBe('OK');
      expect(a.read(own).permissions.ask).toEqual(['Bash(lab-deploy *)']);
      expect(a.read(other)).toEqual(seeded);
      expect(a.record()).toEqual({ opened: [], ask_rules: { settings_file: own, enroll_rules_added: false, approval_chats: 'console' } });
      expect(a.read('.hermit/config.json')).toEqual({ chat_commands: { [ACCESS_MARK]: 1 } });
    }
  });

  test('a lab that chose to be asked before a chat is let in still is, and a rule it adds later stays', async () => {
    const a = agent({ enroll_chats: 'prompt' });
    const file = '.claude/settings.local.json';
    a.write(file, seeded);
    expect(await a.run()).toBe('OK');
    expect(a.read(file).permissions.ask).toEqual(['Bash(lab-deploy *)', ...ENROLL]);
    expect(a.record().ask_rules.enroll_rules_added).toBe(true);
    const later = { permissions: { deny: DENY, ask: [HARDENED[0]] } };
    a.write(file, later);
    expect(await a.run()).toBe('OK');
    expect(a.read(file)).toEqual(later);
  });

  test('changes nothing before the host commands were read, or when the settings cannot be', async () => {
    const early = agent({ enroll_chats: 'prompt' }, 'local', null);
    early.write('.claude/settings.local.json', seeded);
    expect(JSON.parse(await early.run()).error).toBe('host_commands_not_migrated');
    expect(early.read('.claude/settings.local.json')).toEqual(seeded);
    const broken = agent({ enroll_chats: 'prompt' });
    broken.write('.claude/settings.local.json', '{ not json');
    expect(JSON.parse(await broken.run()).error).toStartWith('ask_rules_failed:');
    expect(broken.read('.hermit/config.json').enroll_chats).toBe('prompt');
    expect(broken.record()).toEqual({ opened: [] });
  });
});
