import { test, expect, describe } from 'bun:test';
import { validate } from '../scripts/validate-config';
import { REQUIRED_KEYS, TABLE, settleConfig, specAt, type Spec } from '../scripts/lib/config-read';
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from './helpers/run';

test('standalone clear settings are validated and the retired flag is ignored', () => {
  const valid = { context_hygiene: { clear: { enabled: true, quiet: '1h', max_age: '24h', min_tokens: 20000 } }, tasks: { queue_nudge_minutes: 60 } };
  expect(validate(valid).errors.filter(e => /context_hygiene|tasks/.test(e))).toEqual([]);
  expect(validate({ post_close_clear: 'retired' }).errors.some(e => e.includes('post_close_clear'))).toBe(false);
  for (const [key, value] of [['enabled', 'yes'], ['quiet', 1], ['max_age', 'later'], ['min_tokens', -1]]) {
    expect(validate({ context_hygiene: { clear: { [key]: value } } }).errors.some(e => e.includes(`context_hygiene.clear.${key}`))).toBe(true);
  }
  expect(validate({ tasks: { queue_nudge_minutes: -1 } }).errors.some(e => e.includes('queue_nudge_minutes'))).toBe(true);
});

test('doctor.checks entries are validated field by field', () => {
  const run = (checks: unknown) => validate({ doctor: { checks } });
  const errors = (checks: unknown) => run(checks).errors.filter(e => e.startsWith('doctor.checks'));
  const ok = { id: 'order-export', script: 'tools/checks/export.sh' };
  expect(errors([ok, { id: 'b', script: 'b.sh', timeout_s: 20, tier: 'maintainer' }])).toEqual([]);
  expect(errors('tools/x.sh')).toHaveLength(1);
  expect(errors(['x'])).toHaveLength(1);
  for (const id of ['', 'Upper', '-lead', 'a b', 'x'.repeat(65), 3]) expect(errors([{ ...ok, id }])).toHaveLength(1);
  expect(errors([ok, ok])[0]).toContain('used by another check');
  for (const script of ['doctor', '/abs/x.sh', '../x.sh', '', 7]) expect(errors([{ ...ok, script }])).toHaveLength(1);
  for (const timeout_s of [0, 21, 2.5, '5']) expect(errors([{ ...ok, timeout_s }])).toHaveLength(1);
  expect(errors([{ ...ok, tier: 'client' }])).toHaveLength(1);
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `c${i}`, script: 'x.sh' }));
  expect(errors(many)).toEqual([]);
  expect(run(many).warnings.some(w => w.startsWith('doctor.checks: only the first 10'))).toBe(true);
});

test('knowledge.dream_max_budget_usd takes a positive number', () => {
  const errors = (value: unknown) => validate({ knowledge: { dream_max_budget_usd: value } }).errors.filter(e => e.includes('dream_max_budget_usd'));
  expect(errors(20)).toEqual([]); expect(errors(0.5)).toEqual([]);
  for (const value of [0, -1, '20', null]) expect(errors(value)).toHaveLength(1);
});

test('sparse telemetry and backup blocks validate against their defaults', () => {
  const telemetry = (destination: object) => validate({ telemetry_export: { enabled: true, destination } }).errors.filter(e => e.includes('must be https://'));
  expect(telemetry({ url: 'http://example.com/hook' })).toHaveLength(1);
  expect(telemetry({ url: 'http://example.com/hook', bearer_env: null })).toEqual([]);
  expect(validate({ backup: { enabled: true } }).errors.filter(e => e.startsWith('backup'))).toEqual([]);
});

test('a check across keys adds no second message for a value its row refuses', () => {
  const errors = (config: object, key: string) => validate(JSON.parse(JSON.stringify(config))).errors.filter(e => e.startsWith(key));
  const telemetry = (destination: unknown) => errors({ telemetry_export: { enabled: true, destination } }, 'telemetry_export');
  for (const destination of [undefined, {}, { url: null }, { url: ' ' }, { url: 42 }, 'x', []]) expect(telemetry(destination)).toHaveLength(1);
  const voice = (prose: unknown) => errors({ voice: { style: 'custom', prose } }, 'voice');
  for (const prose of [undefined, null, ' ', 42, []]) expect(voice(prose)).toHaveLength(1);
});

test('a channel must be an object, not a list', () => {
  for (const channel of [[], null, 'on']) {
    expect(validate({ channels: { discord: channel } }).errors.filter(e => e.startsWith('channels.discord'))).toEqual(['channels.discord: must be an object']);
  }
});

test('a list entry that is not an object is named by list and position', () => {
  for (const list of ['routines', 'monitors', 'scheduled_checks', 'doctor.checks']) {
    for (const entry of [null, 'x', 3, []]) {
      const config = list === 'doctor.checks' ? { doctor: { checks: [entry] } } : { [list]: [entry] };
      const errors = validate(config).errors.filter(e => e.startsWith(`${list}[`));
      expect(errors).toHaveLength(1);
      expect(errors[0]).toStartWith(`${list}[0]: must be an object`);
    }
  }
  expect(validate({ routines: [null] }).errors).toContain('routines[0]: must be an object, got null');
});

test('a routine schedule that is not text is an error, not a crash', () => {
  for (const schedule of [5, true, ['0 9 * * *']]) {
    const errors = validate({ routines: [{ id: 'a', skill: 's', enabled: true, schedule }] }).errors.filter(e => e.startsWith('routines[0]'));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('must be a string');
  }
});

test('remote environment names and IDs validate', () => {
  const errors = (environments: unknown) =>
    validate({ remote_environments: environments }).errors.filter(error => error.startsWith('remote_environments'));
  expect(errors({ 'Laptop.local_1-2': 'env_Ab12' })).toEqual([]);
  expect(errors({ 'bad name': 'env_Ab12' })).toEqual(['remote_environments: invalid name "bad name"']);
  expect(errors({ laptop: 'session_Ab12' })).toEqual(['remote_environments.laptop: must be an env_ ID']);
});

test('env keys must be valid shell variable names', () => {
  const errors = (env: Record<string, string>) => validate({ env }).errors.filter(error => error.startsWith('env:'));
  expect(errors({ http_proxy: 'x', OK_1: 'x', _A: 'x' })).toEqual([]);
  expect(errors({ 'MY-KEY': 'x', 'A;touch x;B': 'x', '1X': 'x' })).toEqual([
    'env: invalid variable name "MY-KEY"', 'env: invalid variable name "A;touch x;B"', 'env: invalid variable name "1X"',
  ]);
});

function configAt(dotted: string, value: unknown): Record<string, unknown> {
  return dotted.split('.').reverse().reduce<Record<string, unknown> | unknown>(
    (nested, key) => ({ [key]: nested }), value,
  ) as Record<string, unknown>;
}

function allRows(rows: Record<string, Spec>, prefix = ''): Array<[string, Spec]> {
  return Object.entries(rows).flatMap(([key, spec]): Array<[string, Spec]> =>
    [[prefix + key, spec], ...(spec.kind === 'shape' ? allRows(spec.sub, `${prefix}${key}.`) : [])]);
}

const constrainedLeaves = allRows(TABLE).flatMap(([dotted, spec]): Array<[string, unknown]> => {
  if (spec.kind === 'string') {
    if (spec.enum) return [[dotted, 'zz']];
    if (spec.pattern) return [[dotted, spec.pattern === 'duration' ? 123 : '8am']];
  }
  if (spec.kind === 'number' && spec.range) return [[dotted, spec.range[0] - 1]];
  return [];
});

/** Everything the validator says about one value, on a config that is otherwise complete. */
function messagesFor(dotted: string, value: unknown): { errors: string[]; warnings: string[] } {
  const base = { agent_name: null, language: null, timezone: null, escalation: 'balanced', channels: {}, env: {}, routines: [] };
  return validate({ ...base, ...configAt(dotted, value) });
}

// Warning-only settings: a wrong type warns and the write goes through.
const WARN_ONLY = ['heartbeat.enabled', 'watchdog.enabled', 'watchdog.scheduler_enabled', 'watchdog.stale_factor'];
// Settings whose null means something the default does not.
const NULLABLE_WITH_DEFAULT = [
  'remote', 'model', 'auto_session', 'permission_mode', 'browser.enabled', 'browser.inactivity_timeout', 'browser.saved_logins',
  'browser.software_webgl', 'browser.default_args', 'heartbeat.enabled', 'heartbeat.active_hours.start', 'heartbeat.active_hours.end',
  'heartbeat.clean_recheck_cooldown', 'heartbeat.model', 'heartbeat.effort', 'knowledge.usage_auto_archive',
  'telemetry_export.destination.bearer_env', 'skills.learning',
];

test('every setting answers a wrong type with exactly one message that names it', () => {
  for (const [dotted, spec] of allRows(TABLE)) {
    const { errors, warnings } = messagesFor(dotted, spec.kind === 'string' ? 7 : 'zz');
    const warnOnly = WARN_ONLY.includes(dotted);
    expect([dotted, errors.length, warnings.length]).toEqual([dotted, warnOnly ? 0 : 1, warnOnly ? 1 : 0]);
    expect((warnOnly ? warnings : errors)[0]).toStartWith(`${dotted}:`);
  }
});

test('null passes only where it differs from the default, and is refused once elsewhere', () => {
  for (const [dotted, spec] of allRows(TABLE)) {
    const allowed = NULLABLE_WITH_DEFAULT.includes(dotted) || ('def' in spec && spec.def === null);
    const { errors, warnings } = messagesFor(dotted, null);
    expect([dotted, errors.length, warnings.length]).toEqual([dotted, allowed ? 0 : 1, 0]);
    if (!allowed) expect(errors[0]).toContain(REQUIRED_KEYS.includes(dotted) ? 'got null' : 'unset it to use the default');
  }
});

test('every block refuses text and a list, and every default passes', () => {
  for (const [dotted, spec] of allRows(TABLE)) {
    if (spec.kind === 'shape') {
      for (const value of ['off', []]) expect([dotted, messagesFor(dotted, value).errors.length]).toEqual([dotted, 1]);
    } else if ('def' in spec && spec.def !== undefined) {
      expect([dotted, messagesFor(dotted, spec.def)]).toEqual([dotted, { errors: [], warnings: [] }]);
    }
  }
});

test('number limits come from the row', () => {
  const ok = (dotted: string, value: number) => messagesFor(dotted, value).errors.length === 0;
  for (const [dotted, good, bad] of [
    ['routine_max_lateness_minutes', [1, 1440], [0, 1.5, 1441]], ['browser.port', [1, 65535], [0, 80.5, 65536]],
    ['knowledge.compiled_budget_chars', [500, 6000], [499, 500.5, 6001]], ['watchdog.escalate_after', [1], [0, 1.5]],
    ['budget.daily_usd', [0.01], [0, -1, Infinity]], ['doctor.routine_cost_floor_usd', [0], [-1]],
    ['reflection.graduation_min_sessions', [1, 2], [0, 1.5]],
  ] as Array<[string, number[], number[]]>) {
    for (const value of good) expect([dotted, value, ok(dotted, value)]).toEqual([dotted, value, true]);
    for (const value of bad) expect([dotted, value, ok(dotted, value)]).toEqual([dotted, value, false]);
  }
});

test('keys of your own pass and are kept at every level, null included', () => {
  for (const dotted of ['my_lab', 'heartbeat.my_lab', 'context_hygiene.clear.my_lab']) {
    for (const value of [null, { a: null }, [1], 'text']) {
      expect([dotted, messagesFor(dotted, value)]).toEqual([dotted, { errors: [], warnings: [] }]);
      expect(settleConfig(configAt(dotted, value))).toMatchObject(configAt(dotted, value));
    }
  }
});

test('heartbeat.every declares its duration constraint', () => {
  const spec = specAt('heartbeat.every');
  expect(spec?.kind === 'string' && spec.pattern).toBe('duration');
});

for (const [dotted, invalid] of constrainedLeaves) {
  test(`table constraint rejects invalid ${dotted}`, () => {
    expect(validate(configAt(dotted, invalid)).errors.some(error => error.includes(dotted))).toBe(true);
  });
}

test('invalid storage_drift.ignore names the key', () => {
  expect(validate(configAt('storage_drift.ignore', 'notarray')).errors.some(error => error.includes('storage_drift.ignore'))).toBe(true);
});


test('optional channel plugin, send script and attribute mappings validate', () => {
  const errors = (ch: unknown) => validate({ channels: { custom: ch } }).errors.filter(e => e.startsWith('channels.custom'));
  expect(errors({})).toEqual([]);
  expect(errors({ plugin: 'custom-plugin', send_script: 'scripts/send.sh', attributes: {
    chat_id: 'channel_id', message_id: 'ts', user_id: 'user', user: 'user_name', thread_id: 'thread_ts', mentioned: 'event=mention',
  } })).toEqual([]);
  for (const plugin of [null, 1, '', 'a@b', 'a b']) expect(errors({ plugin }).some(e => e.includes('.plugin'))).toBe(true);
  for (const send_script of [null, 1, '', '/tmp/send', '../send', 'reflect', 'doctor', 'later', 'dream']) {
    expect(errors({ send_script }).some(e => e.includes('.send_script'))).toBe(true);
  }
  expect(errors({ marketplace: 'market', send_script: 'plugin:send.ts' })).toEqual([]);
  expect(errors({ marketplace: 'market', send_script: ' plugin: bin/send ' })).toEqual([]);
  for (const send_script of ['plugin:', 'plugin:  ', 'plugin:/abs/send.ts', 'plugin:../send.ts', 'plugin:bin/../../send.ts']) {
    expect(errors({ marketplace: 'market', send_script }).some(e => e.includes('.send_script'))).toBe(true);
  }
  for (const marketplace of [undefined, '', 1]) {
    expect(errors({ marketplace, send_script: 'plugin:send.ts' }).some(e => e.includes('.send_script'))).toBe(true);
  }
  for (const attributes of [null, [], 'chat_id']) expect(errors({ attributes }).some(e => e.includes('.attributes'))).toBe(true);
  for (const key of ['chat_id', 'message_id', 'user_id', 'user', 'thread_id', 'unknown']) {
    expect(errors({ attributes: { [key]: 'bad-name' } }).some(e => e.includes(`.attributes.${key}`))).toBe(true);
    expect(errors({ attributes: { [key]: 1 } }).some(e => e.includes(`.attributes.${key}`))).toBe(true);
  }
  for (const mentioned of ['event=', 'event=a=b', 'event=bad value', 'bad-name']) {
    expect(errors({ attributes: { mentioned } }).some(e => e.includes('.attributes.mentioned'))).toBe(true);
  }
  expect(errors({ attributes: { mentioned: 'mentioned' } })).toEqual([]);
  for (const attributes of [{ user_id: 'user' }, { user: 'user_id' }, { user_id: 'id', user: 'id' }]) {
    expect(errors({ attributes }).some(e => e.includes('.attributes.user_id'))).toBe(true);
  }
});

test('config watches ignore retired persistent and timeout_ms fields', () => {
  const result = validate({ monitors: [{
    id: 'sample', description: 'Sample watch', command: 'tail -f events.log',
    enabled: true, persistent: 'retired', timeout_ms: -1,
  }] });
  expect(result.errors.filter(e => e.includes('monitors'))).toEqual([]);
  expect(result.warnings.filter(e => e.includes('monitors'))).toEqual([]);
});

test('channel format accepts only declared converters or passthrough', () => {
  const errors = (format: unknown) => validate({ channels: { custom: { format } } }).errors.filter(e => e.includes('channels.custom.format'));
  for (const format of ['discord', 'telegram', 'signal', 'matrix', 'mattermost', 'sms', 'bluebubbles', 'line', 'irc', 'email', 'ntfy', 'slack', 'google_chat', 'whatsapp', 'passthrough']) expect(errors(format)).toEqual([]);
  for (const format of [null, 1, '', {}, 'MarkdownV2']) expect(errors(format).length).toBe(1);
});


test('channel recovery max_age requires a duration', () => {
  expect(validate({ channel_recovery: { enabled: true, max_age: '6h' } }).errors.filter(error => error.includes('channel_recovery'))).toEqual([]);
  expect(validate({ channel_recovery: { max_age: 'tomorrow' } }).errors.some(error => error.includes('channel_recovery.max_age'))).toBe(true);
});

test('retry_after_crash is optional boolean and does not change the registered prompt hash', () => {
  const routine = { id: 'r', skill: 'test:run', schedule: '0 9 * * *', enabled: true };
  for (const value of [true, false, undefined]) {
    expect(validate({ routines: [{ ...routine, retry_after_crash: value }] }).errors.filter(e => e.includes('retry_after_crash'))).toEqual([]);
  }
  for (const value of [null, 'false', 0]) {
    expect(validate({ routines: [{ ...routine, retry_after_crash: value }] }).errors.some(e => e.includes('retry_after_crash'))).toBe(true);
  }
  const { promptHash } = require('../scripts/lib/routines/registry');
  expect(promptHash(routine, routine.schedule, '/plugin')).toBe(promptHash({ ...routine, retry_after_crash: false }, routine.schedule, '/plugin'));
});

test('max_consecutive_failures is an optional non-negative integer', () => {
  const routine = { id: 'r', skill: 'test:run', schedule: '0 9 * * *', enabled: true };
  const errs = (value: unknown) => validate({ routines: [{ ...routine, max_consecutive_failures: value }] })
    .errors.filter(e => e.includes('max_consecutive_failures'));
  for (const value of [0, 3, undefined]) expect(errs(value)).toEqual([]);
  for (const value of [-1, 1.5, '3', null]) expect(errs(value)).toHaveLength(1);
});

test('thread accepts only per-run', () => {
  const routine = { id: 'r', skill: 'test:run', schedule: '0 9 * * *', enabled: true };
  const errs = (thread: unknown) => validate({ routines: [{ ...routine, thread }] }).errors.filter(e => e.includes('thread'));
  for (const value of ['per-run', undefined, null]) expect(errs(value)).toEqual([]);
  for (const value of ['always', true, 1]) expect(errs(value)).toHaveLength(1);
});

test('audience accepts only shared and warns beside a chat', () => {
  const routine = { id: 'r', skill: 'test:run', schedule: '0 9 * * *', enabled: true };
  const check = (extra: object) => validate({ channels: { discord: { enabled: true } }, routines: [{ ...routine, ...extra }] });
  const about = (list: string[]) => list.filter(e => e.includes('audience'));
  for (const audience of ['shared', undefined, null]) expect(about(check({ audience }).errors)).toEqual([]);
  for (const audience of ['operator', 'discord:7', true]) expect(about(check({ audience }).errors)).toHaveLength(1);
  expect(about(check({ audience: 'shared' }).warnings)).toEqual([]);
  expect(about(check({ audience: 'shared', chat: 'discord:7' }).warnings)).toHaveLength(1);
});

test('hold_notes maps snake_case codes to short notes and needs a script precheck', () => {
  const routine = { id: 'r', skill: 'test:run', schedule: '0 9 * * *', enabled: true, precheck: 'tools/gate.sh' };
  const check = (extra: any) => validate({ routines: [{ ...routine, ...extra }] });
  const errs = (hold_notes: unknown) => check({ hold_notes }).errors.filter(e => e.includes('hold_notes'));
  expect(errs({ mail_token: 'The mail login expired.' })).toEqual([]);
  expect(errs(undefined)).toEqual([]);
  for (const bad of [[], 'x', { 'Mail-Token': 'x' }, { mail_token: '' }, { mail_token: 3 }, { mail_token: 'a'.repeat(301) }, { ['a'.repeat(41)]: 'x' }]) {
    expect(errs(bad)).toHaveLength(1);
  }
  for (const precheck of [undefined, 'doctor']) {
    expect(check({ precheck, hold_notes: { mail_token: 'x' } }).warnings.some(w => w.includes('hold_notes'))).toBe(true);
  }
  expect(check({ hold_notes: { mail_token: 'x' } }).warnings.some(w => w.includes('hold_notes'))).toBe(false);
});

 test('approvals accepts only the two modes', () => {
  for (const approvals of ['personal', 'team']) expect(validate({ approvals }).errors.filter(e => e.startsWith('approvals:'))).toEqual([]);
  for (const approvals of ['', null, 1, 'custom']) expect(validate({ approvals }).errors.some(e => e.startsWith('approvals:'))).toBe(true);
});

test('timezone validation names unusable values and accepts null', () => {
  for (const timezone of ['WEST', 'CEST', '+01:00', 'Lisbon', '']) {
    expect(validate({ timezone }).errors).toContain(`timezone: "${timezone}" is not a time zone the scheduler can use`);
  }
  for (const timezone of [null, 'UTC', 'Europe/Lisbon', 'WET', 'EST']) {
    expect(validate({ timezone }).errors.filter(e => e.startsWith('timezone:'))).toEqual([]);
  }
});

describe('session-check config validation', () => {
  test('rejects legacy cadence fields and preserves custom session fields', async () => {
    const { validate } = await import('../scripts/validate-config');
    const config = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'state-templates/config.json.template'), 'utf-8'));
    const check = { id: 'custom-check', skill: 'custom:check', trigger: 'session', enabled: true, custom_key: 'preserved' };
    const errorsFor = (entry: object) => validate({ ...config, scheduled_checks: [entry] }).errors.filter((e: string) => e.startsWith('scheduled_checks'));
    expect(errorsFor(check)).toEqual([]);
    for (const entry of [{ ...check, trigger: 'interval' }, { ...check, interval_days: 7 }, { ...check, interval_days: null }]) {
      expect(errorsFor(entry)).toHaveLength(1);
      expect(errorsFor(entry)[0]).toContain('routines');
    }
  });
});

test('routines and watches accept namespaced chat destinations', () => {
  const chat = 'custom:room:42';
  const result = validate({
    channels: { custom: { enabled: true, send_script: 'scripts/send.sh' } },
    routines: [{ id: 'check', schedule: '0 9 * * *', skill: 'hermitd:recall', enabled: true, chat }],
    monitors: [{ id: 'cpu', description: 'CPU watch', command: 'true', chat }],
  });
  expect(result.errors.filter(e => e.includes('chat'))).toEqual([]);
});

test('chat commands validate their map keys and fields', () => {
  const errors = (chat_commands: unknown) => validate({ chat_commands }).errors.filter(e => e.startsWith('chat_commands'));
  expect(errors({ x: { description: '😀'.repeat(100) } })).toEqual([]);
  for (const description of [false, null, 'a\nb', 'a\rb', 'x'.repeat(101)]) {
    expect(errors({ x: { description } })).toHaveLength(1);
  }
  expect(errors({
    issues: {}, other: { session: 'helper' }, pause: { enabled: false },
    'reload-plugins': { enabled: false, allow: ['operators'] }, mcp: { allow: ['chat:example:room'] }, context: {},
    mine: { session: 'resident', script: 'bin/mine.sh', allow: ['operators', 'members', 'chat:example:room', 'chat:example:room:42', 'user:example:id'] },
  })).toEqual([]);
  for (const value of [
    [], null, 'wrong', { UPPER: {} }, { ['x'.repeat(65)]: {} }, { x: null }, { x: [] },
    { x: { extra: true } }, { x: { enabled: 'false' } }, { x: { allow: 'members' } },
    ...[42, 'member', 'chat:bad', 'user:example:', 'user::id'].map(item => ({ x: { allow: [item] } })),
    { checkup: {} }, { 'reload-plugins': { script: 'bin/reload' } }, { 'reload-plugins': { session: 'resident' } }, { pause: { script: 'bin/pause' } }, { pause: { session: 'resident' } },
    { x: { session: 'worker' } }, { x: { script: '' } }, { x: { script: 42 } }, { x: { script: 'a', session: 'helper' } },
  ]) {
    expect(errors(value).length).toBeGreaterThan(0);
  }
});

test('chat command warnings flag an unavailable resume and a member permission-mode grant', () => {
  for (const resume of [{ enabled: false }, { allow: [] }]) {
    const { errors, warnings } = validate({ chat_commands: { resume, 'permission-mode': { allow: ['members'] } } });
    expect(errors.filter(e => e.startsWith('chat_commands'))).toEqual([]);
    expect(warnings.filter(w => w.startsWith('chat_commands'))).toEqual([
      expect.stringContaining('chat_commands.resume'), expect.stringContaining('chat_commands.permission-mode'),
    ]);
  }
  expect(validate({ chat_commands: { pause: { enabled: false }, stop: { allow: [] }, resume: { enabled: false } } })
    .warnings.filter(w => w.startsWith('chat_commands'))).toEqual([]);
});

test('a block holding only some of its tunables validates clean', () => {
  for (const [key, spec] of Object.entries(TABLE)) {
    if (spec.kind !== 'shape') continue;
    const r = validate({ [key]: {} });
    expect([key, r.errors.filter(e => e.startsWith(key)), r.warnings.filter(w => w.startsWith(key))]).toEqual([key, [], []]);
  }
});

test('approval_chats accepts any or console and nothing else', () => {
  for (const value of ['any', 'console']) expect(validate({ approval_chats: value }).errors.filter(e => e.startsWith('approval_chats'))).toEqual([]);
  expect(validate({ approval_chats: 'all' }).errors).toContain('approval_chats: "all" not in [any, console]');
});

test('enroll_chats accepts admin or prompt and nothing else', () => {
  for (const value of ['admin', 'prompt']) expect(validate({ enroll_chats: value }).errors.filter(e => e.startsWith('enroll_chats'))).toEqual([]);
  expect(validate({ enroll_chats: 'all' }).errors).toContain('enroll_chats: "all" not in [admin, prompt]');
});

test('unattended_prompts accepts ask or deny and nothing else', () => {
  for (const value of ['ask', 'deny']) expect(validate({ unattended_prompts: value }).errors.filter(e => e.startsWith('unattended_prompts'))).toEqual([]);
  expect(validate({ unattended_prompts: 'never' }).errors).toContain('unattended_prompts: "never" not in [ask, deny]');
});

test('channel_mcp_gate must be a boolean', () => {
  expect(validate({ channel_mcp_gate: false }).errors.filter(e => e.startsWith('channel_mcp_gate'))).toEqual([]);
  expect(validate({ channel_mcp_gate: 'off' }).errors).toContain('channel_mcp_gate: expected boolean, got string');
});

test('worktree_gate must be a boolean', () => {
  expect(validate({ worktree_gate: false }).errors.filter(e => e.startsWith('worktree_gate'))).toEqual([]);
  expect(validate({ worktree_gate: 'off' }).errors).toContain('worktree_gate: expected boolean, got string');
});

test('notices.prompt_waiting must be a boolean', () => {
  expect(validate({ notices: { prompt_waiting: false } }).errors.filter(e => e.startsWith('notices'))).toEqual([]);
  expect(validate({ notices: { prompt_waiting: 'off' } }).errors).toContain('notices.prompt_waiting: expected boolean, got string');
});
