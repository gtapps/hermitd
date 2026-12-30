import { checkConfig, resolvePaths } from '../scripts/doctor-check';
import { chatRetentionDays } from '../scripts/lib/config-read';
import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runScript, PLUGIN_ROOT } from './helpers/run';
import { freshDirFactory } from './helpers/workdir';

const TEMPLATE_PATH = path.join(PLUGIN_ROOT, 'state-templates', 'config.json.template');
const OWN_PLUGIN_JSON = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'),
);
const CORE_VERSION: string = OWN_PLUGIN_JSON.version;

const { freshDir, cleanup } = freshDirFactory('hermit-hatch-config-');
afterAll(cleanup);

function configPathFor(projectRoot: string): string {
  return path.join(projectRoot, '.hermit', 'config.json');
}

function seedConfig(projectRoot: string, config: any): void {
  const hermit = path.join(projectRoot, '.hermit');
  fs.mkdirSync(hermit, { recursive: true });
  fs.writeFileSync(path.join(hermit, 'config.json'), JSON.stringify(config, null, 2) + '\n');
}

async function runHatchConfig(projectRoot: string, answers: any, reinit = false) {
  const args = reinit ? [projectRoot, '--reinit'] : [projectRoot];
  // Pin CLAUDE_PLUGIN_ROOT to the plugin-under-test so hatch-config resolves its
  // template + plugin.json from this worktree, not an ambient installed plugin — a
  // live hermit session sets CLAUDE_PLUGIN_ROOT to the marketplace copy, whose
  // template can lag this branch and drift the assembled config.
  return runScript('hatch-config.ts', { args, stdin: JSON.stringify(answers), env: { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT } });
}

for (const caller of ['hook', 'doctor', 'hatch', 'reinit']) {
  test(`${caller} hides malformed JSON input`, async () => {
    const dir = freshDir();
    const bad = '{"env":{"KEY":CANARY}}';
    seedConfig(dir, {});
    fs.writeFileSync(configPathFor(dir), bad);
    const output = caller === 'doctor' ? checkConfig(resolvePaths(path.join(dir, '.hermit'), PLUGIN_ROOT)).detail
      : caller === 'hook' ? (await runScript('validate-config.ts', { stdin: JSON.stringify({ tool_input: { file_path: configPathFor(dir) } }) })).stderr
      : caller === 'reinit' ? (await runHatchConfig(dir, {}, true)).stdout
      : (await runScript('hatch-config.ts', { args: [freshDir()], stdin: bad })).stdout;
    expect(output).not.toContain('CANARY');
    expect(output).toContain('not valid JSON');
  });
}

describe('hatch-config.ts', () => {
  test('reinit overlays state_dir, preserves omitted values, and is byte-idempotent', async () => {
    const dir = freshDir();
    expect((await runHatchConfig(dir, { project_name: 'x', channels: { discord: {} } })).exitCode).toBe(0);
    const read = () => fs.readFileSync(configPathFor(dir), 'utf8');
    expect(JSON.parse(read()).channels.discord.state_dir).toBe('.claude.local/channels/discord');
    const answers = { channels: { discord: { state_dir: '/abs/custom' } } };
    expect((await runHatchConfig(dir, answers, true)).exitCode).toBe(0);
    expect(JSON.parse(read()).channels.discord.state_dir).toBe('/abs/custom');
    const before = read();
    expect((await runHatchConfig(dir, answers, true)).exitCode).toBe(0);
    expect(read()).toBe(before);
    expect((await runHatchConfig(dir, { channels: { discord: {} } }, true)).exitCode).toBe(0);
    expect(read()).toBe(before);
    const config = JSON.parse(read());
    delete config.channels.discord.state_dir;
    seedConfig(dir, config);
    expect((await runHatchConfig(dir, { channels: { discord: {} } }, true)).exitCode).toBe(0);
    expect(JSON.parse(read()).channels.discord.state_dir).toBe('.claude.local/channels/discord');
  });

  test('fresh hatch: full answers produce the exact expected config.json', async () => {
    const dir = freshDir();
    const answers = {
      project_name: 'my-project',
      activated_hermit: {
        slug: 'hermitd-dev',
        boot_skill: '/hermitd-dev:dev-boot',
      },
      agent_name: 'Aria', language: 'en', timezone: 'Europe/London',
      remote: true, permission_mode: 'auto',
      routines: { enabled: true, morning_time: '08:30', evening_time: '22:30' },
      channels: { discord: { enabled: true, allowed_users: ['12345'] } },
    };
    const r = await runHatchConfig(dir, answers);
    expect(r.exitCode).toBe(0);
    expect(chatRetentionDays(path.join(dir, '.hermit'), CORE_VERSION)).toBe(180);

    const template = JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));
    const expected = {
      grants: { 'browser:control': ['operators'] },
      ...template,
      tmux_session_name: 'hermit-my-project',
      agent_name: 'Aria', language: 'en', timezone: 'Europe/London',
      remote: true, permission_mode: 'auto',
      _hermit_versions: { 'hermitd': CORE_VERSION },
      chat_commands: { $access: 1 },
      routines: [
        ...template.routines,
        { id: 'hermitd:morning', schedule: '30 8 * * *', skill: 'hermitd:brief --morning', enabled: true },
        { id: 'hermitd:evening', schedule: '30 22 * * *', skill: 'hermitd:brief --evening', enabled: true },
      ],
      channels: {
        discord: { enabled: true, state_dir: '.claude.local/channels/discord', allowed_users: ['12345'] },
      },
    };

    const onDisk = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(onDisk).toEqual(expected);
    expect(onDisk).not.toHaveProperty('sign_off');
    expect(onDisk).not.toHaveProperty('idle_behavior');
    expect(r.stdout.trim()).toBe('OK');
  });

  test('only a fresh hatch writes the access record, with its first chats', async () => {
    const dir = freshDir();
    const record = () => JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')).chat_commands?.$access;
    expect((await runHatchConfig(dir, { project_name: 'x', channels: { slack: { home: 'C7' } } })).exitCode).toBe(0);
    expect(record()).toEqual(1);
    expect((await runHatchConfig(dir, { channels: { slack: { home: 'C8' } } }, true)).exitCode).toBe(0);
    expect(record()).toEqual(1);
    expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toMatchObject({ routes: { home: { to: 'slack:C8' } }, channels: { slack: { enabled: true } } });
    const old = freshDir();
    seedConfig(old, { ...JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')), chat_commands: {} });
    expect((await runHatchConfig(old, { agent_name: 'Aria' }, true)).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(configPathFor(old), 'utf8')).chat_commands).toEqual({});
  });

  test('fresh hatch: refuses if config.json already exists (no --reinit)', async () => {
    const dir = freshDir();
    seedConfig(dir, { existing: true });
    const r = await runHatchConfig(dir, { project_name: 'x' });
    expect(r.exitCode).not.toBe(0);
    // untouched
    expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual({ existing: true });
  });

  test('--reinit refuses if no existing config.json is found', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, {}, true);
    expect(r.exitCode).not.toBe(0);
    expect(fs.existsSync(configPathFor(dir))).toBe(false);
  });

  test('re-init: preserves custom keys, learned channel state, unrelated routines/checks; does not advance _hermit_versions', async () => {
    const dir = freshDir();
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      foo_custom: true,
      push_notifications: false,
      _hermit_versions: { 'hermitd': '1.0.0' },
      routines: [
        { id: 'hermitd:heartbeat-restart', schedule: '0 4 * * *', skill: 'hermitd:heartbeat start', enabled: true },
        { id: 'reflect', schedule: '0 9 * * *', skill: 'hermitd:reflect', enabled: true },
        { id: 'custom-routine', schedule: '0 5 * * *', skill: 'foo', enabled: true },
      ],
      channels: {
        primary: 'discord',
        discord: { enabled: true, default_chat_id: 'D999', state_dir: '.claude.local/channels/discord' },
        mycustom: { enabled: true, marketplace: 'someorg', default_chat_id: 'X1', state_dir: '.claude.local/channels/mycustom' },
      },
    };
    seedConfig(dir, seed);

    const answers = {
      agent_name: 'Aria2',
      routines: { enabled: true, morning_time: '09:00', evening_time: '21:00' },
      channels: { discord: { allowed_users: ['999'] } },
      activated_hermit: { slug: 'hermitd-dev', boot_skill: '/hermitd-dev:dev-boot' },
    };
    const r = await runHatchConfig(dir, answers, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));

    // custom / untouched state preserved
    expect(out.foo_custom).toBe(true);
    expect(out.push_notifications).toBe(false);

    // _hermit_versions: not advanced; activated sibling is not stamped by core
    expect(out._hermit_versions['hermitd']).toBe('1.0.0');
    expect(out._hermit_versions['hermitd-dev']).toBeUndefined();

    // channels: discord field-merged (default_chat_id preserved, allowed_users updated),
    // mycustom + primary fully preserved
    expect(out.channels.discord.default_chat_id).toBe('D999');
    expect(out.channels.discord.state_dir).toBe('.claude.local/channels/discord');
    expect(out.channels.discord.allowed_users).toEqual(['999']);
    expect(out.channels.mycustom).toEqual(seed.channels.mycustom);
    expect(out.channels.primary).toBe('discord');

    // routines: custom routine + hermitd:heartbeat-restart + reflect preserved, morning/evening upserted once
    const routineIds = out.routines.map((r: any) => r.id);
    expect(routineIds).toEqual(['hermitd:heartbeat-restart', 'reflect', 'custom-routine', 'hermitd:morning', 'hermitd:evening']);
    const morning = out.routines.find((r: any) => r.id === 'hermitd:morning');
    const evening = out.routines.find((r: any) => r.id === 'hermitd:evening');
    expect(morning.schedule).toBe('0 9 * * *');
    expect(evening.schedule).toBe('0 21 * * *');

    expect(out).not.toHaveProperty('boot_skill');
    expect(out.agent_name).toBe('Aria2');
  });

  test('re-init: routines.enabled=false removes morning/evening, leaves other routines intact', async () => {
    const dir = freshDir();
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      routines: [
        { id: 'hermitd:heartbeat-restart', schedule: '0 4 * * *', skill: 'hermitd:heartbeat start', enabled: true },
        { id: 'hermitd:morning', schedule: '30 8 * * *', skill: 'hermitd:brief --morning', enabled: true },
        { id: 'hermitd:evening', schedule: '30 22 * * *', skill: 'hermitd:brief --evening', enabled: true },
      ],
    };
    seedConfig(dir, seed);

    const r = await runHatchConfig(dir, { routines: { enabled: false } }, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.routines.map((x: any) => x.id)).toEqual(['hermitd:heartbeat-restart']);
  });

  test('remote:false overlay applies (hasOwn, not truthiness)', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, { project_name: 'x', remote: false });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.remote).toBe(false);
  });

  test('re-init: explicit null overlay clears an existing scalar value', async () => {
    const dir = freshDir();
    const seed = { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), agent_name: 'previous name' };
    seedConfig(dir, seed);
    const r = await runHatchConfig(dir, { agent_name: null }, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.agent_name).toBeNull();
  });

  test('invalid remote values are rejected by validate(config); no file written', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, { project_name: 'x', remote: 'yes' });
    expect(r.exitCode).not.toBe(0);
    expect(fs.existsSync(configPathFor(dir))).toBe(false);
  });

  test('permission_mode is NOT enum-checked — an unrecognized value still passes (documented boundary)', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, { project_name: 'x', permission_mode: 'bogus' });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.permission_mode).toBe('bogus');
  });

  test('malformed existing config.json under --reinit is refused, bytes left unchanged', async () => {
    const dir = freshDir();
    const hermit = path.join(dir, '.hermit');
    fs.mkdirSync(hermit, { recursive: true });
    const malformed = '{ not valid json !!';
    fs.writeFileSync(path.join(hermit, 'config.json'), malformed);

    const r = await runHatchConfig(dir, { agent_name: 'x' }, true);
    expect(r.exitCode).not.toBe(0);
    expect(fs.readFileSync(path.join(hermit, 'config.json'), 'utf8')).toBe(malformed);
  });

  test('malformed activated_hermit (missing or empty slug) is refused, no file written', async () => {
    for (const activated_hermit of [
      { version: '1.2.3' },                       // missing slug
      { slug: '', version: '1.2.3' },             // empty slug
    ]) {
      const dir = freshDir();
      const r = await runHatchConfig(dir, { project_name: 'x', activated_hermit });
      expect(r.exitCode).not.toBe(0);
      expect(fs.existsSync(configPathFor(dir))).toBe(false);
    }
  });

  test('activated_hermit with a stray version key is tolerated and not stamped', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, {
      project_name: 'x',
      activated_hermit: {
        slug: 'hermitd-dev', version: '9.9.9',
        boot_skill: '/hermitd-dev:dev-boot',
      },
    });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out._hermit_versions).toEqual({ 'hermitd': CORE_VERSION });
    expect(out).not.toHaveProperty('boot_skill');
  });

  test('null channels payload is refused cleanly, not crashed', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, { project_name: 'x', channels: null });
    expect(r.exitCode).not.toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ error: 'invalid_answers:channels' });
    expect(fs.existsSync(configPathFor(dir))).toBe(false);
  });

  // One case per way an answer used to vanish behind an OK, or must not be written from setup.
  for (const [answers, refused] of [
    [{ quality_plugins: ['claude-md-management'] }, 'unknown_key:quality_plugins'],
    [{ morning_brief: '07:45' }, 'unknown_key:morning_brief'],
    [{ constructor: 'x' }, 'unknown_key:constructor'],
    [{ heartbeat: { evry: '1h' } }, 'unknown_key:heartbeat.evry'],
    [{ channels: { teams: { enabled: true, marketplace: 'acme' } } }, 'not_from_setup:channels.teams.marketplace'],
    [{ channels: { primary: 'discord' } }, 'channels.primary'],
    [{ browser: { admins: [] } }, 'not_from_setup:browser.admins'],
    [{ routines: { enabled: true, morning_time: '07:45', lunch_time: '12:00' } }, 'not_from_setup:routines.lunch_time'],
    [{ routines: [{ id: 'weekly', schedule: '0 9 * * 1', skill: 'x' }] }, 'routines'],
    [{ routines: { morning_time: '07:45' } }, 'routines'],
    [{ routines: { enabled: true } }, 'routines'],
    [{ routines: '' }, 'routines'],
    [{ routines: {} }, 'routines'],
    [{ chrome: false, browser: { default: 'chrome' } }, 'chrome'],
    [{ chrome: null, browser: { default: 'chrome' } }, 'chrome'],
    [{ transcription: { echo: false } }, 'transcription'],
    [{ browser: { use_when_fetch_fails: false } }, 'not_from_setup:browser.use_when_fetch_fails'],
    [{ channels: { discord: { home: '1' }, slack: { home: 'C2' } } }, 'channels.slack.home:one_home_only'],
    [{ docker: { recommended_plugins: [{ plugin: 'x', marketplace: 'acme/x', enabled: true }] } }, 'not_from_setup:docker.recommended_plugins'],
    [{ groups: { leads: ['discord:1'] } }, 'not_from_setup:groups'],
    [{ grants: { 'agent:pause': ['members'] } }, 'not_from_setup:grants'],
    [{ chat_grants: {} }, 'not_from_setup:chat_grants'],
    [{ skill_actions: {} }, 'not_from_setup:skill_actions'],
    [{ routes: { home: { to: 'discord:1' } } }, 'not_from_setup:routes'],
    [{ send: { technical: ['home'] } }, 'not_from_setup:send'],
    [{ tasks: { chat_decided_proposals: ['/x apply'] } }, 'not_from_setup:tasks.chat_decided_proposals'],
    [{ chat_commands: { $access: 1 } }, 'not_from_setup:chat_commands'],
    [{ _hermit_versions: { hermitd: '9.9.9' } }, 'not_from_setup:_hermit_versions'],
    [{ always_on: true }, 'not_from_setup:always_on'],
    [{ env: { API_KEY: 'x' } }, 'not_from_setup:env'],
    [{ auth_mode: 'token' }, 'not_from_setup:auth_mode'],
    [{ script_review: { enabled: false } }, 'not_from_setup:script_review'],
    [{ docker: { packages: ['ffmpeg'], fleet_mesh: true } }, 'not_from_setup:docker.fleet_mesh'],
    [{ monitors: [] }, 'not_from_setup:monitors'],
    [{ doctor: { checks: [] } }, 'not_from_setup:doctor.checks'],
  ] as [any, string][]) {
    test(`${JSON.stringify(answers)} is refused by name and nothing is saved`, async () => {
      const fresh = freshDir();
      const r = await runHatchConfig(fresh, { project_name: 'x', agent_name: 'Aria', ...answers });
      expect(JSON.parse(r.stdout)).toEqual({ error: `invalid_answers:${refused}` });
      expect(r.exitCode).toBe(1);
      expect(fs.existsSync(configPathFor(fresh))).toBe(false);

      const existing = freshDir();
      seedConfig(existing, JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')));
      const before = fs.readFileSync(configPathFor(existing), 'utf8');
      expect((await runHatchConfig(existing, { agent_name: 'Aria', ...answers }, true)).exitCode).toBe(1);
      expect(fs.readFileSync(configPathFor(existing), 'utf8')).toBe(before);
    });
  }

  test('any other setting the config has is saved', async () => {
    const dir = freshDir();
    const answers = {
      model: 'opus', push_notifications: false, voice: { style: 'Concise' }, budget: { daily_usd: 5 },
      heartbeat: { every: '1h', active_hours: { start: '09:00' } }, docker: { packages: ['ffmpeg'] },
      knowledge: { channel_log_retention_days: null },
    };
    const r = await runHatchConfig(dir, { project_name: 'x', ...answers });
    expect(r.stdout.trim()).toBe('OK');
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out).toMatchObject(answers);
    expect(out.voice.prose).toBeNull();
  });

  test('a setting with a value it cannot take is refused, also where the validator only warns', async () => {
    for (const [answers, named] of [
      [{ budget: { daily_usd: 'five' } }, 'budget.daily_usd'],
      [{ heartbeat: 'hourly' }, 'heartbeat'],
      [{ heartbeat: { enabled: 'yes' } }, 'heartbeat.enabled'],
    ] as [any, string][]) {
      const dir = freshDir();
      const r = await runHatchConfig(dir, { project_name: 'x', ...answers });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain(named);
      expect(fs.existsSync(configPathFor(dir))).toBe(false);
    }
  });

  test('re-init: one field of a settings group leaves the rest of the config alone', async () => {
    const dir = freshDir();
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      _hermit_versions: { hermitd: '1.0.0' }, chat_commands: { $access: 1 }, foo_custom: true,
      groups: { leads: ['discord:1'] }, grants: { 'agent:pause': ['operators', 'leads'] },
      env: { KEEP: '1' }, docker: { packages: ['jq'], fleet_mesh: true },
      heartbeat: { every: '30m', model: 'sonnet', custom: 'kept' },
    };
    seedConfig(dir, seed);
    const r = await runHatchConfig(dir, { heartbeat: { every: '2h' } }, true);
    expect(r.stdout.trim()).toBe('OK');
    expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual({ ...seed, heartbeat: { ...seed.heartbeat, every: '2h' } });
  });

  test('a null per-channel entry is tolerated (treated as empty)', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, { project_name: 'x', channels: { discord: null } });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.channels.discord.enabled).toBe(true);
    expect(out.channels.discord.state_dir).toBe('.claude.local/channels/discord');
  });

  for (const key of ['isolate_chats', 'shared_chats', 'unsearchable_chats', 'operators', 'log_chats']) {
    test(`re-init: ${key} can be added, replaced, cleared, and omitted`, async () => {
      const dir = freshDir();
      const channel = { enabled: true, default_chat_id: 'D1', state_dir: '.claude.local/channels/discord', custom_key: 'keep' };
      const seed = { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), _hermit_versions: { 'hermitd': CORE_VERSION }, channels: { discord: channel } };
      seedConfig(dir, seed);
      const values = key === 'operators' || key === 'shared_chats' || key === 'unsearchable_chats' ? [['1'], ['2'], []] : [true, false];
      for (const value of values) {
        const r = await runHatchConfig(dir, { channels: { discord: { [key]: value } } }, true);
        expect(r.exitCode).toBe(0);
        const expected = { ...seed, channels: { discord: { ...channel, [key]: value } } };
        expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual(expected);
        expect((await runHatchConfig(dir, { channels: { discord: {} } }, true)).exitCode).toBe(0);
        expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual(expected);
      }
      seedConfig(dir, { ...seed, channels: { discord: { ...channel, [key]: 'invalid' } } });
      const invalid = await runHatchConfig(dir, { channels: { discord: { [key]: 'invalid' } } }, true);
      expect(invalid.exitCode).not.toBe(0);
      expect((await runHatchConfig(dir, { channels: { discord: { [key]: values[0] } } }, true)).exitCode).toBe(0);
    });
  }

  test('re-init: passive_chats can be added, replaced, cleared, and omitted without losing channel state', async () => {
    const dir = freshDir();
    const channel = {
      enabled: true, default_chat_id: 'D1',
      state_dir: '.claude.local/channels/discord', allowed_users: ['999'], custom_key: 'keep',
    };
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      _hermit_versions: { 'hermitd': CORE_VERSION },
      foo_custom: true,
      channels: { discord: channel, telegram: { enabled: false } },
    };
    seedConfig(dir, seed);

    for (const passive_chats of [['123'], ['456', '789'], ['456', '789'], []]) {
      const r = await runHatchConfig(dir, { channels: { discord: { passive_chats } } }, true);
      expect(r.exitCode).toBe(0);
      const expected = { ...seed, channels: { ...seed.channels, discord: { ...channel, passive_chats } } };
      expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual(expected);
      expect(r.stdout.trim()).toBe('OK');

      const omitted = await runHatchConfig(dir, { channels: { discord: {} } }, true);
      expect(omitted.exitCode).toBe(0);
      expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'))).toEqual(expected);
    }
  });

  for (const reinit of [false, true]) {
    test(`passive_chats is written on channel creation (reinit=${reinit})`, async () => {
      const dir = freshDir();
      if (reinit) {
        seedConfig(dir, { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), channels: {} });
      }
      const r = await runHatchConfig(dir, {
        project_name: 'my-project', channels: { discord: { passive_chats: ['123'] } },
      }, reinit);
      expect(r.exitCode).toBe(0);
      const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
      expect(out.channels.discord).toEqual({
        enabled: true,
        state_dir: '.claude.local/channels/discord', passive_chats: ['123'],
      });
      expect(r.stdout.trim()).toBe('OK');
    });
  }

  for (const { existing, passive_chats } of [
    { existing: ['keep'], passive_chats: null },
    { existing: ['keep'], passive_chats: '123' },
    { existing: ['keep'], passive_chats: [123] },
    { existing: null, passive_chats: '123' },
    { existing: '123', passive_chats: null },
    { existing: [123], passive_chats: [456] },
  ]) {
    test(`re-init: invalid passive_chats ${JSON.stringify(existing)} -> ${JSON.stringify(passive_chats)} is refused without writing`, async () => {
      const dir = freshDir();
      seedConfig(dir, {
        ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
        channels: { discord: { enabled: true, passive_chats: existing } },
      });
      const before = fs.readFileSync(configPathFor(dir), 'utf8');
      const r = await runHatchConfig(dir, { channels: { discord: { passive_chats } } }, true);
      expect(r.exitCode).not.toBe(0);
      expect(JSON.parse(r.stdout).error).toBe('invalid_config');
      expect(r.stdout).toContain('channels.discord.passive_chats');
      expect(fs.readFileSync(configPathFor(dir), 'utf8')).toBe(before);
    });
  }

  test('re-init: an existing passive_chats error tolerates omission and allows repair', async () => {
    const dir = freshDir();
    seedConfig(dir, {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      channels: { discord: { enabled: true, passive_chats: [123] } },
    });
    const omitted = await runHatchConfig(dir, { channels: { discord: { enabled: false } } }, true);
    expect(omitted.exitCode).toBe(0);
    expect(JSON.parse(omitted.stdout).kept_errors[0]).toContain('channels.discord.passive_chats');
    expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')).channels.discord.passive_chats).toEqual([123]);
    const repaired = await runHatchConfig(dir, { channels: { discord: { passive_chats: ['456'] } } }, true);
    expect(repaired.exitCode).toBe(0);
    expect(repaired.stdout.trim()).toBe('OK');
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.channels.discord.passive_chats).toEqual(['456']);
    expect(out.channels.discord.enabled).toBe(false);
  });

  // /channel-setup writes a channels-only payload through --reinit to add a channel
  // to a hermit hatched with `channels: {}`. Creation (as opposed to merging onto an
  // existing entry) is the path that skill depends on.
  test('re-init: a channels-only payload creates an absent channel with full defaults', async () => {
    const dir = freshDir();
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      agent_name: 'Keeper',
      foo_custom: true,
      channels: {},
    };
    seedConfig(dir, seed);

    const r = await runHatchConfig(dir, { channels: { telegram: { enabled: true } } }, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));

    expect(out.channels.telegram).toEqual({
      enabled: true,
      state_dir: '.claude.local/channels/telegram',
    });
    // nothing else moved
    expect(out.agent_name).toBe('Keeper');
    expect(out.foo_custom).toBe(true);
    expect(Object.keys(out.channels)).toEqual(['telegram']);
  });

  // Re-enabling a disabled channel must not clear state learned at pairing time.
  test('re-init: enabling a disabled channel preserves its learned state', async () => {
    const dir = freshDir();
    const seed = {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      channels: {
        telegram: {
          enabled: false,
          default_chat_id: 'T42',
          state_dir: '.claude.local/channels/telegram',
          allowed_users: ['777'],
          settings_policy: 'ask',
        },
      },
    };
    seedConfig(dir, seed);

    const r = await runHatchConfig(dir, { channels: { telegram: { enabled: true } } }, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));

    expect(out.channels.telegram.enabled).toBe(true);
    expect(out.channels.telegram.default_chat_id).toBe('T42');
    expect(out.channels.telegram.allowed_users).toEqual(['777']);
    expect(out.channels.telegram.state_dir).toBe('.claude.local/channels/telegram');
    // A leftover key rides the existing spread until hermit-evolve unsets it.
    expect(out.channels.telegram.settings_policy).toBe('ask');
  });

  test('re-init does not stamp the retired settings_policy key', async () => {
    const dir = freshDir();
    seedConfig(dir, {
      ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
      channels: {
        telegram: { enabled: false, default_chat_id: 'T42', state_dir: '.claude.local/channels/telegram' },
      },
    });

    const r = await runHatchConfig(dir, { channels: { telegram: { enabled: true } } }, true);
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));

    expect(out.channels.telegram.enabled).toBe(true);
    expect(out.channels.telegram.settings_policy).toBeUndefined();
  });

  test('a new entry is not stamped with settings_policy', async () => {
    const dir = freshDir();
    const r = await runHatchConfig(dir, {
      project_name: 'my-project',
      channels: {
        discord: { enabled: true },
      },
    });
    expect(r.exitCode).toBe(0);
    const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
    expect(out.channels.discord.settings_policy).toBeUndefined();
  });

});


test('re-hatch preserves brief fields, operator ids and the chosen boot skill', async () => {
  const dir = freshDir();
  const brief = { id: 'hermitd:morning', schedule: '0 8 * * *', skill: 'hermitd:brief --morning', enabled: true,
    model: 'haiku', precheck: 'tools/check.sh', chat: 'discord:123', custom: { keep: true } };
  const operator = { id: 'morning', schedule: '0 7 * * *', skill: 'my-brief', enabled: true };
  seedConfig(dir, { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')),
    boot_skill: '/custom:start', channels: { discord: {} }, routines: [operator, brief] });
  expect((await runHatchConfig(dir, { activated_hermit: { slug: 'hermitd-example', boot_skill: '/ignored:start' },
    routines: { enabled: true, morning_time: '09:30' } }, true)).exitCode).toBe(0);
  let out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
  expect(out.boot_skill).toBe('/custom:start');
  expect(out.routines).toEqual([operator, { ...brief, schedule: '30 9 * * *' }]);
  expect((await runHatchConfig(dir, { routines: { enabled: false } }, true)).exitCode).toBe(0);
  out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
  expect(out.routines).toEqual([operator]);
  expect(out.boot_skill).toBe('/custom:start');
});

test('re-hatch with briefs on re-enables a disabled core brief', async () => {
  const dir = freshDir();
  const brief = { id: 'hermitd:morning', schedule: '0 8 * * *', skill: 'hermitd:brief --morning', enabled: false };
  seedConfig(dir, { ...JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8')), routines: [brief] });
  expect((await runHatchConfig(dir, { routines: { enabled: true, morning_time: '09:30' } }, true)).exitCode).toBe(0);
  const out = JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
  expect(out.routines).toEqual([{ ...brief, schedule: '30 9 * * *', enabled: true }]);
});

test('fresh browser defaults on and Advanced Chrome selection enables Chrome', async () => {
  const root = freshDir();
  expect((await runHatchConfig(root, { project_name: 'test' })).exitCode).toBe(0);
  let config = JSON.parse(fs.readFileSync(configPathFor(root), 'utf8'));
  expect(config.browser).toMatchObject({ enabled: true, default: 'agent-browser' });
  config.browser.admins = [{ login: 'admin', mentions: {} }];
  seedConfig(root, config);
  expect((await runHatchConfig(root, { browser: { enabled: false, default: 'chrome' } }, true)).exitCode).toBe(0);
  config = JSON.parse(fs.readFileSync(configPathFor(root), 'utf8'));
  expect(config.chrome).toBe(true);
  expect(config.browser).toMatchObject({ enabled: false, default: 'chrome', admins: [{ login: 'admin', mentions: {} }] });
});

test('transcription defaults on and Advanced opt-out preserves echo and custom fields', async () => {
  const root = freshDir();
  expect((await runHatchConfig(root, { project_name: 'test' })).exitCode).toBe(0);
  const config = JSON.parse(fs.readFileSync(configPathFor(root), 'utf8'));
  expect(config.transcription).toEqual({ enabled: true });
  config.transcription = { enabled: true, echo: false, custom: 'kept' };
  seedConfig(root, config);
  expect((await runHatchConfig(root, { transcription: false }, true)).exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(configPathFor(root), 'utf8')).transcription).toEqual({ enabled: false, echo: false, custom: 'kept' });
});

test('fresh hatch refuses a timezone the scheduler cannot use without writing config', async () => {
  const dir = freshDir();
  const result = await runHatchConfig(dir, { project_name: 'timezone-test', timezone: 'WEST' });
  expect(result.stdout).toContain('invalid_config');
  expect(fs.existsSync(configPathFor(dir))).toBe(false);
});

test('machine timezone defaults only on a fresh hatch with no timezone key', async () => {
  const dir = freshDir();
  const result = await runScript('hatch-config.ts', {
    args: [dir], stdin: JSON.stringify({ project_name: 'zone' }),
    env: { CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TZ: 'America/New_York' },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')).timezone).toBe('America/New_York');
  expect((await runHatchConfig(dir, {}, true)).exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')).timezone).toBe('America/New_York');
  const explicit = freshDir();
  expect((await runHatchConfig(explicit, { project_name: 'zone', timezone: null })).exitCode).toBe(0);
  expect(JSON.parse(fs.readFileSync(configPathFor(explicit), 'utf8')).timezone).toBeNull();
});

test('a home channel answer replaces the home chat pairing saved, and omitting it keeps it', async () => {
  const dir = freshDir();
  seedConfig(dir, { channels: { discord: { enabled: true, state_dir: 'x' } }, routes: { home: { to: 'discord:DM1' } }, chat_commands: { $access: 1 } });
  for (const answer of [{ home: 'C1' }, {}]) {
    expect((await runHatchConfig(dir, { channels: { discord: answer } }, true)).exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8')).routes.home).toEqual({ to: 'discord:C1' });
  }
});

test('a new agent keeps its home chat and the lab\'s routes when setup runs again, until a new one is named', async () => {
  const dir = freshDir();
  const read = () => JSON.parse(fs.readFileSync(configPathFor(dir), 'utf8'));
  expect((await runHatchConfig(dir, { project_name: 'x', channels: { discord: { home: 'A' }, slack: {} } })).exitCode).toBe(0);
  expect(read().routes).toEqual({ home: { to: 'discord:A' } });
  fs.writeFileSync(configPathFor(dir), JSON.stringify({ ...read(), routes: { ...read().routes, lab: { to: 'slack:L' } } }));
  const edited = read();
  expect((await runHatchConfig(dir, { channels: { discord: {}, slack: {} } }, true)).exitCode).toBe(0);
  expect(read()).toEqual(edited);
  expect((await runHatchConfig(dir, { channels: { slack: { home: 'B2' } } }, true)).exitCode).toBe(0);
  expect(read().routes).toEqual({ ...edited.routes, home: { to: 'slack:B2' } });
});

test('only a fresh hatch creates first-chat evidence', async () => {
  const dir = freshDir();
  expect((await runHatchConfig(dir, { project_name: 'first-chat' })).exitCode).toBe(0);
  const marker = path.join(dir, '.hermit/state/first-chat-pending.json');
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({ private_chats: [] });
  fs.unlinkSync(marker);
  expect((await runHatchConfig(dir, {}, true)).exitCode).toBe(0);
  expect(fs.existsSync(marker)).toBe(false);
});
