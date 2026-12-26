// Contract tests for the settled config read path (scripts/lib/config-read.ts):
// degenerate-input settling, the customizability invariants (pass-through at
// every nesting level, shape-not-vocabulary settling, containers settle to
// empty), and template parity so a new template key can't ship without a
// defaults-table row.

import { describe, test, expect, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { settleConfig, readSettledConfig, configExists, SETTLED_KEYS, TABLE, WRITTEN_PATHS, isWrittenPath, specAt, dropDefaults, type Spec } from '../scripts/lib/config-read';
import { validate } from '../scripts/validate-config';
import { freshDirFactory } from './helpers/workdir';

const templatePath = path.resolve(import.meta.dir, '../state-templates/config.json.template');
const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));

function getPath(obj: any, dotted: string): any {
  return dotted.split('.').reduce((o, k) => o?.[k], obj);
}

describe('settleConfig degenerate inputs', () => {
  // [case, raw input, dotted path, settled value]
  const CASES: Array<[string, unknown, string, unknown]> = [
    ...[undefined, '', null, 42, false].map(value => [String(value), { approvals: value }, 'approvals', 'personal'] as [string, unknown, string, unknown]),
    ['team approvals', { approvals: 'team' }, 'approvals', 'team'],
    ['custom approvals', { approvals: 'custom' }, 'approvals', 'custom'],
    ['approval chats default to any', {}, 'approval_chats', 'any'],
    ['approval chats console survives', { approval_chats: 'console' }, 'approval_chats', 'console'],
    ['chat enrollment default to admin', {}, 'enroll_chats', 'admin'],
    ['chat enrollment prompt survives', { enroll_chats: 'prompt' }, 'enroll_chats', 'prompt'],
    ['approval chats keeps other strings, which narrow nothing', { approval_chats: 'all' }, 'approval_chats', 'all'],
    ['unattended prompts default to ask', {}, 'unattended_prompts', 'ask'],
    ['unattended prompts deny survives', { unattended_prompts: 'deny' }, 'unattended_prompts', 'deny'],
    ['prompt waiting notice defaults on', {}, 'notices.prompt_waiting', true],
    ['prompt waiting notice accepts false', { notices: { prompt_waiting: false } }, 'notices.prompt_waiting', false],
    ['git identity mount defaults on', {}, 'docker.git_identity_mount', true],
    ['git identity mount accepts false', { docker: { git_identity_mount: false } }, 'docker.git_identity_mount', false],
    ['git identity mount rejects strings', { docker: { git_identity_mount: 'false' } }, 'docker.git_identity_mount', true],
    ['missing config -> nullable scalar null', undefined, 'timezone', null],
    ['missing config -> scalar default', undefined, 'escalation', 'balanced'],
    ['missing lateness limit -> default', {}, 'routine_max_lateness_minutes', 60],
    ['custom lateness limit survives', { routine_max_lateness_minutes: 15 }, 'routine_max_lateness_minutes', 15],
    ['malformed lateness limit -> default', { routine_max_lateness_minutes: '15' }, 'routine_max_lateness_minutes', 60],
    ['missing config -> container empty', undefined, 'routines', []],
    ['missing config -> nested default', undefined, 'heartbeat.every', '30m'],
    ['missing transcription -> enabled with echo', {}, 'transcription', { enabled: true, echo: true }],
    ['transcription disabled stays disabled', { transcription: { enabled: false } }, 'transcription.enabled', false],
    ['transcription echo off stays off', { transcription: { echo: false } }, 'transcription.echo', false],
    ['non-object (null)', null, 'escalation', 'balanced'],
    ['non-object (number)', 42, 'push_notifications', true],
    ['non-object (string)', 'x', 'model', 'sonnet'],
    ['non-object (array)', [], 'permission_mode', 'auto'],
    ['empty-string nullable scalar -> null', { timezone: '' }, 'timezone', null],
    ['wrong-typed nullable scalar -> null', { timezone: 42 }, 'timezone', null],
    ['valid custom string kept', { timezone: 'Europe/Lisbon' }, 'timezone', 'Europe/Lisbon'],
    ['empty-string non-nullable scalar -> default', { escalation: '' }, 'escalation', 'balanced'],
    ['wrong-typed boolean -> default', { remote: 'yes' }, 'remote', true],
    ['NaN number -> default', { knowledge: { raw_retention_days: NaN } }, 'knowledge.raw_retention_days', 14],
    ['string where number expected -> default', { context_hygiene: { compact: { min_context_tokens: '100' } } }, 'context_hygiene.compact.min_context_tokens', 100000],
    ['missing keep-alive block -> defaults', { context_hygiene: {} }, 'context_hygiene.keep_alive', { enabled: true, idle_budget: '8h' }],
    ['custom keep-alive settings survive', { context_hygiene: { keep_alive: { enabled: false, idle_budget: '2h' } } }, 'context_hygiene.keep_alive', { enabled: false, idle_budget: '2h' }],
    ['numeric keep-alive budget -> default', { context_hygiene: { keep_alive: { idle_budget: 8 } } }, 'context_hygiene.keep_alive.idle_budget', '8h'],
    ['nullable number malformed -> null', { budget: { daily_usd: '5' } }, 'budget.daily_usd', null],
    ['wrong-typed nested block -> default block', { heartbeat: 'yes' }, 'heartbeat.every', '30m'],
    ['wrong-typed nested block -> nested shape default', { heartbeat: 'yes' }, 'heartbeat.active_hours.start', '08:00'],
    ['nested wrong-typed sub-key settles', { heartbeat: { every: 5 } }, 'heartbeat.every', '30m'],
    ['nested sibling default fills in', { heartbeat: { every: '4h' } }, 'heartbeat.enabled', true],
    ['nested wrong-typed boolean settles', { watchdog: { enabled: 1 } }, 'watchdog.enabled', false],
    ['watchdog.scheduler_enabled absent → true', { watchdog: { enabled: false } }, 'watchdog.scheduler_enabled', true],
    ['watchdog.scheduler_enabled explicit false survives', { watchdog: { scheduler_enabled: false } }, 'watchdog.scheduler_enabled', false],
    ['watchdog.scheduler_enabled malformed → true', { watchdog: { scheduler_enabled: 1 } }, 'watchdog.scheduler_enabled', true],
    ['explicit null on a scalar is preserved (disable semantics)', { heartbeat: { clean_recheck_cooldown: null } }, 'heartbeat.clean_recheck_cooldown', null],
    ['explicit null on a non-nullable scalar is preserved', { escalation: null }, 'escalation', null],
    ['malformed routines -> empty, never template seeds', { routines: 'x' }, 'routines', []],
    ['malformed channels -> empty object', { channels: 7 }, 'channels', {}],
    ['malformed env -> empty object', { env: 'PATH' }, 'env', {}],
  ];

  test.each(CASES)('%s', (_name, raw, dotted, want) => {
    expect(getPath(settleConfig(raw), dotted)).toEqual(want);
  });

  test('every template key is present after settling anything', () => {
    const settled = settleConfig(undefined);
    for (const key of SETTLED_KEYS) expect(settled).toContainKey(key);
  });
});

describe('customizability invariants', () => {
  test('unknown top-level keys pass through verbatim', () => {
    const settled = settleConfig({ my_custom_block: { a: 1 }, my_flag: false });
    expect(settled.my_custom_block).toEqual({ a: 1 });
    expect(settled.my_flag).toBe(false);
  });

  test('unknown keys inside a known nested block pass through', () => {
    const settled = settleConfig({ heartbeat: { every: '4h', my_extra: 'x' } });
    expect(settled.heartbeat.my_extra).toBe('x');
    expect(settled.heartbeat.every).toBe('4h');
  });

  test('custom enum-ish strings are never settled by vocabulary', () => {
    const settled = settleConfig({ escalation: 'my-custom-mode' });
    expect(settled.escalation).toBe('my-custom-mode');
  });

  test('routine/channel item contents are not normalized', () => {
    const routines = [{ id: 'r1', custom_field: true, schedule: 42 }];
    const channels = { discord: { bot_token_env: 'X', my_key: 1 } };
    const settled = settleConfig({ routines, channels });
    expect(settled.routines).toEqual(routines);
    expect(settled.channels).toEqual(channels);
  });

  test('template _note keys survive via spread', () => {
    const settled = settleConfig({ telemetry_export: { _note: 'doc', enabled: true } });
    expect(settled.telemetry_export._note).toBe('doc');
    expect(settled.telemetry_export.enabled).toBe(true);
  });
});

describe('readSettledConfig fs behavior', () => {
  const { freshDir, cleanup } = freshDirFactory('hermit-config-read-');
  afterAll(cleanup);

  test('missing file -> full defaults, configExists false', () => {
    const dir = freshDir();
    expect(configExists(dir)).toBe(false);
    const settled = readSettledConfig(dir);
    expect(settled.escalation).toBe('balanced');
    expect(settled.routines).toEqual([]);
  });

  test('malformed JSON -> full defaults, configExists true', () => {
    const dir = freshDir();
    fs.writeFileSync(path.join(dir, 'config.json'), '{nope');
    expect(configExists(dir)).toBe(true);
    const settled = readSettledConfig(dir);
    expect(settled.model).toBe('sonnet');
  });

  test('well-formed file passes through with settling', () => {
    const dir = freshDir();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ timezone: '', agent_name: 'Hermie', custom: 1 }));
    const settled = readSettledConfig(dir);
    expect(settled.timezone).toBe(null);
    expect(settled.agent_name).toBe('Hermie');
    expect(settled.custom).toBe(1);
  });
});

describe('read-path gate', () => {
  // Migration completeness: any script touching config.json must go through
  // lib/config-read (settled or raw) or sit on the explicit allowlist below.
  const ALLOW = new Set([
    'lib/config-read.ts', // the reader itself
    'validate-config.ts', // advisory schema validator — raw by design
    'hatch-config.ts', // writer: strict read before write
    'lib/config-write.ts', // shared config.json persister for settings-edit, hatch-config and channel-access
    'evolve-finalize.ts', // writer: upgrade path
    'evolve-plan.ts', // upgrade tooling: differentiated error taxonomy (no_config vs invalid vs unreadable)
    'channel-hook.ts', // writer: default_chat_id persist path keeps its strict read
    'resolve-outbound-channel.ts', // CLI: config_read_failed error output carries the parse message
    'lib/cc-compat.ts', // hermitDir(): existence walk, never parses
    'docker-preflight.ts', // existence check, never parses
    'lib/config-audit.ts', // audit ledger: the literal is a row's target label, never a path it reads
    'settings-gate.ts', // PreToolUse gate: the literal is a path suffix it matches tool calls against, never a file it reads
    'lib/settings/protected-files.ts', // protected path list, never reads config
    'evolve-steps.ts', // checks the settings-edit target path, never reads config
    'browser-agent.ts', // agent-browser's own empty config, never the hermit's
    'browser-install.ts', // agent-browser's own empty config, never the hermit's
    'lib/heartbeat-items.ts', // hands the path to settings-edit record-file, never reads it
    'render-docker-templates.ts', // hands the path to lib/derive-render-inputs, which validates the raw docker and browser blocks itself
  ]);

  test('no config.json literal outside config-read importers and the allowlist', () => {
    const scriptsDir = path.resolve(import.meta.dir, '../scripts');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.ts')) continue;
        const rel = path.relative(scriptsDir, full);
        if (ALLOW.has(rel)) continue;
        const content = fs.readFileSync(full, 'utf8');
        if (content.includes("'config.json'") && !content.includes("/config-read'")) {
          offenders.push(rel);
        }
      }
    };
    walk(scriptsDir);
    expect(offenders).toEqual([]);
  });
});

describe('template parity', () => {
  test('the template holds only written paths, each a table path', () => {
    const paths = (obj: any, prefix = ''): string[] => Object.entries(obj).flatMap(([k, v]) => {
      const dotted = prefix + k;
      return isWrittenPath(dotted) || v === null || typeof v !== 'object' || Array.isArray(v) ? [dotted] : paths(v, dotted + '.');
    });
    for (const dotted of paths(template)) expect(isWrittenPath(dotted)).toBe(true);
    for (const written of WRITTEN_PATHS) expect(specAt(written)).toBeDefined();
  });

  // Containers settle to empty (template values are hatch-time seeds, not
  // defaults); everything else's settled default must track the template.
  const CONTAINERS = new Set(['_hermit_versions', 'channels', 'routines', 'monitors', 'env', 'scheduled_checks']);
  // browser.options is a seed too: the template turns flow capture on, the settled default stays {}.

  test('scalar defaults track template values', () => {
    const defaults = settleConfig(undefined);
    const compare = (tmpl: any, settled: any, at: string) => {
      for (const [k, v] of Object.entries(tmpl)) {
        if (k === '_note') continue;
        if ((at === '' && CONTAINERS.has(k)) || `${at}${k}` === 'browser.options') {
          expect(settled[k]).toEqual(Array.isArray(v) ? [] : {});
        } else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
          compare(v, settled[k], `${at}${k}.`);
        } else {
          expect(settled[k]).toEqual(v);
        }
      }
    };
    compare(template, defaults, '');
  });
});

// The last dense template, frozen: what every agent hatched before sparse tunables holds.
const dense = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'config-dense-template.json'), 'utf8'));
// A customized dense config, frozen JSON rather than built from TABLE.
const customized = {
  ...structuredClone(dense),
  agent_name: 'Ada', language: 'pt', timezone: 'Europe/Lisbon', tmux_session_name: 'hermit-x',
  model: 'opus', budget: { daily_usd: 5, weekly_usd: null, monthly_usd: null, action: 'alert', custom_key: 1 },
  heartbeat: { enabled: true, every: '1h', active_hours: { start: '08:00', end: '23:00' }, stale_threshold: '2h', waiting_timeout: null, clean_recheck_cooldown: null, model: 'haiku', effort: 'high' },
  watchdog: 'malformed',
  browser: { ...dense.browser, admins: [{ login: 'a@example.com' }], port: 6080 },
  plugin_extension: { anything: true },
  env: {},
  routines: [{ id: 'x', schedule: '0 1 * * *', skill: 'x', enabled: false }],
};

describe('drop-defaults strip', () => {
  const written = (config: any) => Object.fromEntries(WRITTEN_PATHS.map(p => [p, p.split('.').reduce((o, k) => o?.[k], config)]));

  for (const [name, fixture] of [['dense template', dense], ['customized config', customized]] as const) {
    test(`${name}: effective config and written paths are unchanged, rerun is a no-op`, () => {
      const stripped = structuredClone(fixture);
      dropDefaults(stripped);
      const without = (c: any) => { const out = structuredClone(c); for (const b of ['telemetry_export', 'backup']) delete out[b]?._note; return out; };
      expect(settleConfig(stripped)).toEqual(settleConfig(without(fixture)));
      expect(written(stripped)).toEqual(written(fixture));
      const again = structuredClone(stripped);
      expect(dropDefaults(again)).toEqual([]);
      expect(again).toEqual(stripped);
    });
  }

  test('the dense template strips to the written skeleton plus retired keys', () => {
    const stripped = structuredClone(dense);
    dropDefaults(stripped);
    // The retired health block, operator_profile, weekly_review and publish_authorized keys are now unknown, so cleanup
    // preserves them; a written `dashboard: true` or `queue_nudge_minutes: 60` is no longer the default and stays.
    expect(stripped).toEqual({ ...template, health: dense.health, operator_profile: dense.operator_profile, artifacts: { dashboard: true, weekly_review: false, publish_authorized: null }, tasks: { queue_nudge_minutes: 60 } });
  });

  test('custom, malformed, unknown and null-disable values stay', () => {
    const stripped = structuredClone(customized);
    dropDefaults(stripped);
    expect(stripped.model).toBe('opus');
    expect(stripped.budget).toEqual({ daily_usd: 5, custom_key: 1 });
    expect(stripped.heartbeat).toEqual({ every: '1h', clean_recheck_cooldown: null });
    expect(stripped.watchdog).toBe('malformed');
    expect(stripped.browser).toEqual({ enabled: true, default: 'agent-browser', admins: [{ login: 'a@example.com' }], port: 6080, options: { capture: ['flow'] } });
    expect(stripped.plugin_extension).toEqual({ anything: true });
    expect(stripped.env).toEqual({});
  });

  test('a stripped config follows a changed default; a custom value does not', () => {
    const stripped = structuredClone(customized);
    dropDefaults(stripped);
    const spec = (TABLE.knowledge as any).sub.raw_retention_days;
    const original = spec.def;
    spec.def = 30;
    try {
      expect(settleConfig(stripped).knowledge.raw_retention_days).toBe(30);
      expect(settleConfig(stripped).heartbeat.every).toBe('1h');
    } finally { spec.def = original; }
  });
});

describe('config reference coverage', () => {
  test('every table leaf is documented backticked in docs/config-reference.md', () => {
    const doc = fs.readFileSync(path.join(import.meta.dir, '..', 'docs', 'config-reference.md'), 'utf8');
    const spans = doc.match(/`[^`\n]+`/g) ?? [];
    const missing: string[] = [];
    const walk = (rows: Record<string, Spec>, prefix = ''): void => {
      for (const [key, spec] of Object.entries(rows)) {
        if (key === '_hermit_versions') continue;
        const dotted = prefix ? `${prefix}.${key}` : key;
        const leaf = new RegExp(`(^|[^A-Za-z0-9_])${key}($|[^A-Za-z0-9_])`);
        if (!spans.some(span => leaf.test(span))) missing.push(dotted);
        if (spec.kind === 'shape') walk(spec.sub, dotted);
      }
    };
    walk(TABLE);
    expect(missing).toEqual([]);
  });
});



test('browser config settles defaults and validates admin entries and nullable integer ports', () => {
  const admins = [{ login: 'person@example.com', mentions: { custom: '@person' } }];
  expect(settleConfig({}).browser).toEqual({ enabled: true, default: 'agent-browser', use_when_fetch_fails: true, admins: [], port: null, host: null, temporary_links: false, link_url: null, link_port: null, inactivity_timeout: 900, viewport: null, saved_logins: true, software_webgl: true, chrome_args: [], executable_path: null, chrome: 'chrome', engine: 'chrome', engine_path: null, default_args: true, unsafe: [], options: {} });
  expect(settleConfig({ browser: { saved_logins: false } }).browser.saved_logins).toBe(false);
  expect(validate({ ...template, browser: { saved_logins: 'false' } }).errors.join(' ')).toContain('browser.saved_logins');
  expect(settleConfig({ browser: { admins, port: 6081 } }).browser).toMatchObject({ admins, port: 6081 });
  expect(settleConfig({ browser: { admins: 'bad' } }).browser.admins).toEqual([]);
  for (const port of ['6080', 1.5, 0, 65536]) expect(validate({ ...template, browser: { port } }).errors.join(' ')).toContain('browser.port');
  for (const link_port of ['6180', 1.5, 0, 65536, 6080]) expect(validate({ ...template, browser: { port: 6080, link_port } }).errors.join(' ')).toContain('browser.link_port');
  for (const link_url of ['http://agent.example.test', 'https://agent.example.test/browser', 'https://a:b@agent.example.test', 'agent.example.test']) expect(validate({ ...template, browser: { link_url } }).errors.join(' ')).toContain('browser.link_url');
  expect(validate({ ...template, browser: { port: 6080, link_port: 6180, link_url: 'https://agent.example.test:8443', temporary_links: true } }).errors).toEqual([]);
  for (const admins of [null, {}, [null], [{ login: '', mentions: {} }], [{ login: 'a' }], [{ login: 'a', mentions: { custom: 1 } }]]) expect(validate({ ...template, browser: { admins } }).errors.join(' ')).toContain('browser.admins');
  expect(validate({ ...template, browser: { admins, port: null } }).errors).toEqual([]);
  expect(validate({ ...template, browser: { default: 'chrome' } }).errors.join(' ')).toContain('chrome: true');
  expect(validate({ ...template, chrome: true, browser: { default: 'chrome' } }).errors).toEqual([]);
  expect(validate({ ...template, browser: { inactivity_timeout: -1 } }).errors.join(' ')).toContain('browser.inactivity_timeout');
  for (const inactivity_timeout of [0, 1800]) expect(validate({ ...template, browser: { inactivity_timeout } }).errors).toEqual([]);
  expect(settleConfig({ browser: { inactivity_timeout: 60 } }).browser.inactivity_timeout).toBe(60);
  expect(validate({ ...template, browser: { viewport: '1280x900' } }).errors).toEqual([]);
  for (const viewport of ['1280', '1280X900', '0x900', 1280]) expect(validate({ ...template, browser: { viewport } }).errors.join(' ')).toContain('browser.viewport');
});


test('missing channel recovery settings read as enabled with a six-hour age limit', () => {
  expect(settleConfig({}).channel_recovery).toEqual({ enabled: true, max_age: '6h' });
  expect(settleConfig({ channel_recovery: { enabled: false } }).channel_recovery).toEqual({ enabled: false, max_age: '6h' });
});
