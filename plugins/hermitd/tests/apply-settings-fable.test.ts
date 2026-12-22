import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript } from './helpers/run';
import { withDir } from './helpers/workdir';
import { scriptDisposition } from '../scripts/evolve-steps';
import { parseSteps, changelogEntries } from '../scripts/lib/upgrade-steps';
import { mint, readReceipt } from '../scripts/lib/upgrade-attempt';
import { readLedger, type PendingStep } from '../scripts/lib/upgrade-ledger';
import { readModelChoices } from '../scripts/lib/settings/fable-access';

const LIST = ['opus', 'sonnet', 'haiku'];
const TARGET = '.claude/settings.local.json';
const PLUGIN_ROOT = path.resolve(import.meta.dir, '..');

/** A signed-in `claude` that reports `status`, and counts how often it was asked. */
function setup(cwd: string, status: object | null = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }) {
  const bin = path.join(cwd, 'bin');
  const configDir = path.join(cwd, 'profile');
  fs.mkdirSync(bin);
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(bin, 'claude'),
    `#!/bin/sh\necho "$*" >> "${cwd}/calls"\n${status ? `echo '${JSON.stringify(status)}'` : 'echo nope; exit 1'}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, '.hermit/config.json'), JSON.stringify({ model: 'sonnet', auth_mode: 'login' }));
  const env = {
    PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_MODEL: '', HERMIT_RESIDENT: '',
  };
  const opIn = async (shell: Record<string, string>, ...args: string[]) => {
    const r = await runScript('apply-settings.ts', { cwd, env: { ...env, ...shell }, args: [TARGET, ...args] });
    return { exitCode: r.exitCode, ...JSON.parse(r.stdout) };
  };
  const op = (...args: string[]) => opIn({}, ...args);
  const local = () => fs.existsSync(path.join(cwd, TARGET)) ? JSON.parse(fs.readFileSync(path.join(cwd, TARGET), 'utf8')) : null;
  const asked = () => fs.existsSync(path.join(cwd, 'calls'));
  return { env, configDir, op, opIn, local, asked };
}
const write = (file: string, value: string | object) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};

describe('fable-off', () => {
  test('a Pro agent gets the list, keeps its other settings, and is told', withDir(async cwd => {
    const { op, local } = setup(cwd);
    write(path.join(cwd, TARGET), { env: { A: '1' }, permissions: { allow: ['Bash(ls)'] } });
    const out = await op('fable-off');
    expect(out).toMatchObject({ exitCode: 0, status: 'applied' });
    expect(out.operator_note).toContain('paid usage credits');
    expect(local()).toEqual({ env: { A: '1' }, permissions: { allow: ['Bash(ls)'] }, availableModels: LIST });
    expect(fs.readFileSync(path.join(cwd, 'calls'), 'utf8')).toBe('auth status --json\n');
    // The upgrade's verify runs the same command, and the receipt takes the note from it.
    expect(await op('fable-off')).toEqual({ exitCode: 0, status: 'skipped', reason: 'already_off', operator_note: out.operator_note });
    expect(await op('fable-off', 'asked')).toEqual({ exitCode: 0, status: 'skipped', reason: 'already_off' });
  }));

  test('the same list written by hand is not reported as the agent\'s work', withDir(async cwd => {
    const { op } = setup(cwd);
    write(path.join(cwd, TARGET), { availableModels: LIST });
    expect(await op('fable-off')).toEqual({ exitCode: 0, status: 'skipped', reason: 'list_exists', files: [TARGET] });
  }));

  test('a Pro agent on the default profile, updated from a normal shell, gets the list', withDir(async cwd => {
    const { opIn, local } = setup(cwd);
    write(path.join(cwd, '.hermit/state/runtime.json'), { runtime_mode: 'tmux', env_auth: false });
    expect((await opIn({ CLAUDE_CONFIG_DIR: '', HOME: path.join(cwd, 'home') }, 'fable-off')).status).toBe('applied');
    expect(local()).toEqual({ availableModels: LIST });
  }));

  // `here` stands for the profile of the shell that runs the check, where a Pro login is stored.
  const token = { CLAUDE_CODE_OAUTH_TOKEN: 'placeholder' };
  const key = { ANTHROPIC_API_KEY: 'placeholder' };
  const resident = { HERMIT_RESIDENT: '1' };
  test.each<[string, object | string | null, object, Record<string, string>, boolean]>([
    ['launched on this profile', { runtime_mode: 'tmux', config_dir: 'here', env_auth: false }, {}, {}, true],
    ['an interactive agent checked from its own session', { runtime_mode: 'interactive' }, {}, resident, true],
    ['launched on another profile', { runtime_mode: 'tmux', config_dir: '/other', env_auth: false }, {}, {}, false],
    ['launched on the default profile', { runtime_mode: 'tmux', env_auth: false }, {}, {}, false],
    ['an old default-profile launch, now --no-tmux on this one', { runtime_mode: 'interactive', env_auth: false }, {}, resident, false],
    ['an interactive agent checked from another shell', { runtime_mode: 'interactive', config_dir: 'here', env_auth: false }, {}, {}, false],
    ['a launch that recorded no account', { runtime_mode: 'tmux' }, {}, {}, false],
    ['an unreadable launch record', '{', {}, {}, false],
    ['an API key only the agent was launched with', { runtime_mode: 'tmux', config_dir: 'here', env_auth: true }, {}, {}, false],
    ['an API key only in this shell', { runtime_mode: 'tmux', config_dir: 'here', env_auth: false }, {}, key, false],
    ['another profile in config.json before the first launch', null, { env: { CLAUDE_CONFIG_DIR: '/other' } }, {}, false],
    ['a setup token in config.json beside auth_mode login', null, { auth_mode: 'login', env: token }, {}, false],
    ['a setup token in this shell', null, {}, token, false],
  ])('the account signs: %s', (_case, runtime, config, shell, applies) => withDir(async cwd => {
    const { configDir, opIn, local } = setup(cwd);
    if (runtime) write(path.join(cwd, '.hermit/state/runtime.json'), JSON.parse(JSON.stringify(runtime).replace('"here"', JSON.stringify(configDir))));
    write(path.join(cwd, '.hermit/config.json'), config);
    const out = await opIn(shell, 'fable-off');
    expect(out).toMatchObject(applies ? { status: 'applied' } : { exitCode: 0, status: 'skipped', reason: 'plan_unreadable' });
    if (!applies) expect(out.operator_note).toMatch(/could not check .*If it is Pro/);
    expect(local()).toEqual(applies ? { availableModels: LIST } : null);
  })());

  test('a setup token in a settings file, and one stored in the profile, are not guessed around', withDir(async cwd => {
    const { op, configDir } = setup(cwd);
    write(path.join(configDir, 'settings.json'), { env: token });
    expect((await op('fable-off')).reason).toBe('plan_unreadable');
    write(path.join(configDir, 'settings.json'), {});
    write(path.join(configDir, '.hermit-setup-token'), 'placeholder');
    expect((await op('fable-off')).reason).toBe('plan_unreadable');
  }));

  test('another account\'s model list does not hide that the plan was not checked', withDir(async cwd => {
    const { op, configDir } = setup(cwd);
    write(path.join(configDir, 'settings.json'), { availableModels: ['sonnet'] });
    write(path.join(cwd, '.hermit/state/runtime.json'), { runtime_mode: 'tmux', config_dir: '/other', env_auth: false });
    expect((await op('fable-off')).reason).toBe('plan_unreadable');
  }));

  test('a model list in a helper account\'s folder does not count as the agent\'s', withDir(async cwd => {
    const { op, local } = setup(cwd);
    const helper = path.join(cwd, 'helper');
    write(path.join(helper, 'settings.json'), { availableModels: ['sonnet'] });
    write(path.join(cwd, '.hermit/config.json'), { auth_mode: 'login', accounts: { work: { config_dir: helper } } });
    expect((await op('fable-off')).status).toBe('applied');
    expect(local()).toEqual({ availableModels: LIST });
    expect(await op('fable-on')).toEqual({ exitCode: 0, status: 'applied' });
  }));

  test.skipIf(process.getuid?.() === 0)('a folder it cannot open is a skip, not a failed step', withDir(async cwd => {
    const { op } = setup(cwd);
    const folder = path.join(cwd, 'profile/agents/private');
    fs.mkdirSync(folder, { recursive: true });
    fs.chmodSync(folder, 0);
    try {
      expect(await op('fable-off')).toMatchObject({ exitCode: 0, status: 'skipped', reason: 'settings_unreadable', files: ['profile'] });
    } finally { fs.chmodSync(folder, 0o700); }
  }));

  test.each([
    ['local', TARGET], ['project', '.claude/settings.json'], ['launch overlay', '.hermit/claude-settings.json'], ['user', 'profile/settings.json'],
  ])('a list in %s settings stays as it is, even an empty one', (_scope, file) => withDir(async cwd => {
    const { op, asked } = setup(cwd);
    for (const availableModels of [[], ['fable']]) {
      write(path.join(cwd, file), { availableModels });
      for (const args of [['fable-off'], ['fable-off', 'asked']]) {
        const out = await op(...args);
        expect(out).toMatchObject({ exitCode: 0, status: 'skipped', reason: 'list_exists', files: [file] });
        expect(out.operator_note).toBeUndefined();
      }
      expect(JSON.parse(fs.readFileSync(path.join(cwd, file), 'utf8'))).toEqual({ availableModels });
    }
    expect(asked()).toBe(false);
  })());

  test('managed settings count, in the main file and in a drop-in', withDir(cwd => {
    const managed = path.join(cwd, 'managed');
    write(path.join(managed, 'managed-settings.json'), { availableModels: [] });
    write(path.join(managed, 'managed-settings.d/10-models.json'), { availableModels: ['sonnet'] });
    expect(readModelChoices(cwd, managed).lists).toEqual([
      path.join(managed, 'managed-settings.json'), path.join(managed, 'managed-settings.d/10-models.json'),
    ]);
  }));

  test.each<[string, string, string | object]>([
    ['the session model', '.hermit/config.json', { model: 'claude-fable-5-2' }],
    ['delegation', '.hermit/config.json', { delegation: { model: 'fable' } }],
    ['a routine', '.hermit/config.json', { routines: [{ id: 'a', model: 'haiku' }, { id: 'b', model: 'fable' }] }],
    ['the script review', '.hermit/config.json', { script_review: { model: 'fable' } }],
    ['the agent environment', '.hermit/config.json', { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'fable' } }],
    ['user settings', 'profile/settings.json', { model: 'Fable[1m]' }],
    ['the advisor', 'profile/settings.json', { advisorModel: 'fable' }],
    ['project settings env', '.claude/settings.json', { env: { ANTHROPIC_MODEL: 'claude-fable-5-2' } }],
    ['a project agent', '.claude/agents/team/deep.md', '---\nname: deep\nmodel: fable\n---\nThink.\n'],
    ['a user skill', 'profile/skills/plan/SKILL.md', '---\nname: plan\nmodel: "claude-fable-5-2"\n---\nPlan.\n'],
  ])('Fable configured for %s is left alone', (_where, file, value) => withDir(async cwd => {
    const { op, local, asked } = setup(cwd);
    write(path.join(cwd, file), value);
    expect(await op('fable-off')).toMatchObject({ exitCode: 0, status: 'skipped', reason: 'fable_configured', files: [file] });
    expect(await op('fable-off', 'asked')).toMatchObject({ reason: 'fable_configured' });
    expect(local()).toBeNull();
    expect(asked()).toBe(false);
  })());

  test('a helper account that uses Fable counts, and an unrelated mention of Fable does not', withDir(async cwd => {
    const { op, local } = setup(cwd);
    const helper = path.join(cwd, 'helper');
    write(path.join(helper, 'settings.json'), { model: 'fable' });
    write(path.join(cwd, '.hermit/config.json'), { auth_mode: 'login', accounts: { work: { config_dir: helper } } });
    expect(await op('fable-off')).toMatchObject({ reason: 'fable_configured', files: ['helper/settings.json'] });
    write(path.join(cwd, '.hermit/config.json'), { auth_mode: 'login', agent_name: 'Fable' });
    write(path.join(cwd, '.claude/agents/a.md'), '---\nname: a\nmodel: sonnet\n---\nNot for fable work.\nmodel: fable\n');
    write(path.join(cwd, 'profile/settings.json'), { deniedModels: ['fable'], env: { ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2' } });
    expect((await op('fable-off')).status).toBe('applied');
    expect(local().availableModels).toEqual(LIST);
  }));

  test.each(['max', 'team', 'enterprise'])('the %s plan changes nothing and says nothing', plan => withDir(async cwd => {
    const { op, local } = setup(cwd, { loggedIn: true, authMethod: 'claude.ai', subscriptionType: plan });
    const out = await op('fable-off');
    expect(out).toEqual({ exitCode: 0, status: 'skipped', reason: 'not_pro', plan });
    expect(local()).toBeNull();
  })());

  test.each<[string, object | null, object]>([
    ['a login without a plan', { loggedIn: true, authMethod: 'oauth_token' }, {}],
    ['a failing command', null, {}],
    ['a setup token beside a Pro login', { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }, { auth_mode: 'token' }],
  ])('%s is reported as unchecked', (_case, status, config) => withDir(async cwd => {
    const { op, local } = setup(cwd, status);
    write(path.join(cwd, '.hermit/config.json'), { auth_mode: 'login', ...config });
    const out = await op('fable-off');
    expect(out).toMatchObject({ exitCode: 0, status: 'skipped', reason: 'plan_unreadable' });
    expect(out.operator_note).toMatch(/could not check .*If it is Pro/);
    expect(local()).toBeNull();
    // The person knows the plan: their request does not depend on reading it.
    const byRequest = await op('fable-off', 'asked');
    expect(byRequest).toEqual({ exitCode: 0, status: 'applied' });
    expect(local().availableModels).toEqual(LIST);
  })());

  test('an API key has no plan to protect', withDir(async cwd => {
    const { op, asked } = setup(cwd);
    write(path.join(cwd, '.hermit/config.json'), { env: { ANTHROPIC_API_KEY: 'placeholder' } });
    expect(await op('fable-off')).toEqual({ exitCode: 0, status: 'skipped', reason: 'not_pro', plan: 'none' });
    expect(asked()).toBe(false);
  }));

  test.each([TARGET, 'profile/settings.json'])('a malformed %s is not overwritten and does not fail the step', file => withDir(async cwd => {
    const { op } = setup(cwd);
    write(path.join(cwd, file), '{ "availableModels": [');
    const out = await op('fable-off');
    expect(out).toMatchObject({ exitCode: 0, status: 'skipped', reason: 'settings_unreadable', files: [file] });
    expect(out.operator_note).toContain(file);
    expect(fs.readFileSync(path.join(cwd, file), 'utf8')).toBe('{ "availableModels": [');
  })());

  test('refuses any file but settings.local.json', withDir(async cwd => {
    const { env } = setup(cwd);
    for (const op of ['fable-off', 'fable-on']) {
      const r = await runScript('apply-settings.ts', { cwd, env, args: ['.claude/settings.json', op] });
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout)).toEqual({ error: 'not_settings_local' });
    }
  }));
});

describe('fable-on', () => {
  test('gives Fable back, and a later run does not take it away again unless asked', withDir(async cwd => {
    const { op, local } = setup(cwd);
    write(path.join(cwd, TARGET), { env: { A: '1' } });
    await op('fable-off');
    expect(await op('fable-on')).toEqual({ exitCode: 0, status: 'applied' });
    expect(local()).toEqual({ env: { A: '1' } });
    expect(await op('fable-off')).toEqual({ exitCode: 0, status: 'skipped', reason: 'decided_before' });
    expect(local()).toEqual({ env: { A: '1' } });
    expect((await op('fable-off', 'asked')).status).toBe('applied');
  }));

  test('a list removed by hand is also a choice that stands', withDir(async cwd => {
    const { op, local } = setup(cwd);
    await op('fable-off');
    write(path.join(cwd, TARGET), {});
    expect(await op('fable-off')).toMatchObject({ reason: 'decided_before' });
    expect(local()).toEqual({});
  }));

  test('leaves the operator\'s own list and names the other files that limit models', withDir(async cwd => {
    const { op, local } = setup(cwd);
    write(path.join(cwd, 'profile/settings.json'), { availableModels: ['sonnet'] });
    expect(await op('fable-on')).toEqual({ exitCode: 0, status: 'skipped', reason: 'not_set', still_limited_by: ['profile/settings.json'] });
    write(path.join(cwd, TARGET), { availableModels: ['sonnet', 'haiku'] });
    expect(await op('fable-on')).toMatchObject({ exitCode: 0, status: 'refused', reason: 'operator_list' });
    expect(local()).toEqual({ availableModels: ['sonnet', 'haiku'] });
  }));
});

describe('the upgrade step', () => {
  const step = (cwd: string, version = '9.9.9'): PendingStep => {
    const run = `apply-settings ${TARGET} fable-off`;
    const [parsed] = parseSteps('hermitd', version,
      `### Upgrade Instructions\n\n1. [script] Keep a Pro agent off Fable.\n   run: ${run}\n   verify: ${run}\n`);
    return { ...parsed, plugin_root: PLUGIN_ROOT };
  };

  test('the changelog ships it as a script step', () => {
    const shipped = changelogEntries(fs.readFileSync(path.join(PLUGIN_ROOT, 'CHANGELOG.md'), 'utf8'))
      .flatMap(entry => parseSteps('hermitd', entry.version, entry.text)).filter(entry => entry.run?.startsWith('apply-settings '));
    expect(shipped).toHaveLength(1);
    expect(shipped[0]).toMatchObject({ kind: 'script', run: `apply-settings ${TARGET} fable-off`, verify: `apply-settings ${TARGET} fable-off` });
  });

  test('only this settings operation runs without the operator', withDir(cwd => {
    const ok = step(cwd);
    expect(scriptDisposition(cwd, ok)).toBe('script');
    for (const run of [`apply-settings ${TARGET} fable-on`, `apply-settings ${TARGET} fable-off asked`,
      'apply-settings .claude/settings.json permissions-sync', `apply-settings ${TARGET} artifact-allow`]) {
      expect(scriptDisposition(cwd, { ...ok, run })).toBe('prose');
    }
  }));

  // The step inherits the environment, which concurrent tests share, so it runs in its own process.
  const upgrade = async (cwd: string, id: string, env: Record<string, string>, pending: object) => {
    const code = `import { runScriptStep } from ${JSON.stringify(path.join(PLUGIN_ROOT, 'scripts/evolve-steps.ts'))};
      console.log(JSON.stringify(await runScriptStep(${[path.join(cwd, '.hermit'), id, pending, PLUGIN_ROOT].map(arg => JSON.stringify(arg)).join()})));`;
    const proc = Bun.spawn([process.execPath, '-e', code], { cwd, env: { ...process.env, ...env }, stdout: 'pipe' });
    return JSON.parse(await new Response(proc.stdout).text());
  };

  test('an upgrade interrupted right after the write still tells the operator', withDir(async cwd => {
    const { env, op } = setup(cwd);
    const dir = path.join(cwd, '.hermit');
    const { attempt_id: id } = mint(dir, { source: 'evolve' });
    await op('fable-off');
    expect(await upgrade(cwd, id, env, { ...step(cwd), interrupted: true })).toEqual({ status: 'done' });
    expect(readReceipt(dir, id).filter(event => event.event === 'note')).toMatchObject([{ text: expect.stringContaining('kept off it') }]);
  }));

  test('the note follows the final state when the plan is readable only the second time', withDir(async cwd => {
    const { env, local } = setup(cwd);
    const dir = path.join(cwd, '.hermit');
    const { attempt_id: id } = mint(dir, { source: 'evolve' });
    fs.writeFileSync(path.join(cwd, 'bin/claude'), `#!/bin/sh\n[ -f "${cwd}/calls" ] || { touch "${cwd}/calls"; exit 1; }\necho '{"subscriptionType":"pro"}'\n`);
    expect(await upgrade(cwd, id, env, step(cwd))).toEqual({ status: 'done' });
    expect(local()).toEqual({ availableModels: LIST });
    const notes = readReceipt(dir, id).filter(event => event.event === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain('kept off it');
  }));

  test('writes once, leaves a note for the operator, and never repeats after Fable is given back', withDir(async cwd => {
    const { env, op, local } = setup(cwd);
    const dir = path.join(cwd, '.hermit');
    const { attempt_id: id } = mint(dir, { source: 'evolve' });
    const notes = () => readReceipt(dir, id).filter(event => event.event === 'note');
    expect(await upgrade(cwd, id, env, step(cwd))).toEqual({ status: 'done' });
    expect(local()).toEqual({ availableModels: LIST });
    expect(notes()).toMatchObject([
      { source: 'hermitd@9.9.9', operator_action: false, host_command: false, text: expect.stringContaining('kept off it') },
    ]);
    expect((await op('fable-on')).status).toBe('applied');
    expect(await upgrade(cwd, id, env, step(cwd))).toEqual({ status: 'done' });
    // Even a release that shipped the step again would find the choice already made.
    expect(await upgrade(cwd, id, env, step(cwd, '9.9.10'))).toEqual({ status: 'done' });
    expect(local()).toEqual({});
    expect(readLedger(dir)).toHaveLength(2);
    expect(notes()).toHaveLength(1);
  }));
});
