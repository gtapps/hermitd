// Settled config read path — the one tolerant reader for `.hermit/config.json`.
//
// Every read-only consumer goes through readSettledConfig() so a malformed field
// has ONE answer everywhere (previously: timezone "" was "" to the watchdog,
// 'UTC' to the cost ledger, and null to routines). Settling is by declared
// SHAPE only, never vocabulary:
//
//   - missing file / unreadable / malformed JSON / non-object  -> all defaults
//   - nullable scalar (template value null): malformed or ""    -> null
//   - non-nullable scalar: malformed                            -> template default
//   - enum-ish strings (voice.style, ...): any non-empty string
//     passes through — membership stays advisory in validate-config.ts, so
//     custom operator modes are never erased
//   - nested blocks: wrong-typed block -> default block; well-typed block is
//     spread first, then known sub-keys settled — operator-added keys survive
//     at every nesting level (never allowlist-project)
//   - containers (routines, channels, monitors, env, ...): malformed -> EMPTY,
//     never the template's seed values (settling a broken `routines` to the
//     template's seeded routines would resurrect routines the operator deleted);
//     item contents are not normalized here
//
// The file is sparse, like Claude Code's settings.json: it holds the operator's
// identity, hatch answers and authored lists (WRITTEN_PATHS) plus any tunable
// they changed. Every other tunable takes its default from TABLE on read, so a
// changed default reaches every agent without a custom value.
//
// This module never writes, never throws, and never rejects unknown keys.
// Writer paths (settings-edit, hatch-config, evolve-finalize, the lifecycle
// read-modify-write sites) read the raw file with readConfigRaw and write back
// only what they own; persisting a settled object would bake every default into
// the file. Schema *validation* stays in validate-config.ts (advisory
// PostToolUse hook); defaults live here.

import fs from 'node:fs';
import path from 'node:path';
import { AUTH_MODE, QUALITY_GATE_TIER, BACKUP_FOLDER, BUDGET_ACTION, VOICE_STYLE, EFFORT, ROUTINE_MODEL, TELEMETRY_DEST } from './settings/enums';
import { CHROME_BUILDS } from './browser-pins';

type Json = any;

// Deliberately Json, not a 40-key interface: consumers use untyped dotted
// access throughout the codebase; the reader's contract is behavioral.
export type SettledConfig = Json;

// A row states the rules its value follows and validate-config.ts enforces them, adding only
// parsed formats (cron, push remotes), list and map entries, and checks across keys. `nullable`: null is a value of its own, not another way to write the
// default. `above`: an exclusive minimum. `warn`: a wrong value warns instead of refusing the write.
export type Spec =
  | { kind: 'string'; def: string | null; enum?: readonly string[]; pattern?: 'duration' | 'time' | 'timezone' | 'viewport' | 'https_origin'; nullable?: boolean }
  | { kind: 'boolean'; def: boolean | null; nullable?: boolean; warn?: boolean }
  | { kind: 'number'; def: number | null; range?: [number, number]; above?: number; integer?: boolean; nullable?: boolean; warn?: boolean }
  | { kind: 'array'; def?: readonly string[] }
  | { kind: 'map' }
  | { kind: 'shape'; sub: Record<string, Spec> };

const str = (def: string | null, facts: Omit<Extract<Spec, { kind: 'string' }>, 'kind' | 'def'> = {}): Spec => ({ kind: 'string', def, nullable: def === null, ...facts });
const bool = (def: boolean | null, facts: Omit<Extract<Spec, { kind: 'boolean' }>, 'kind' | 'def'> = {}): Spec => ({ kind: 'boolean', def, nullable: def === null, ...facts });
const num = (def: number | null, facts: Omit<Extract<Spec, { kind: 'number' }>, 'kind' | 'def'> = {}): Spec => ({ kind: 'number', def, nullable: def === null, ...facts });
const count = (def: number | null, min = 1, max = Infinity): Spec => num(def, { range: [min, max], integer: true });
const arr: Spec = { kind: 'array' };
const map: Spec = { kind: 'map' };
const shape = (sub: Record<string, Spec>): Spec => ({ kind: 'shape', sub });

// One row per top-level config key: the only source of tunable defaults.
export const TABLE: Record<string, Spec> = {
  _hermit_versions: map,
  agent_name: str(null),
  language: str(null),
  timezone: str(null, { pattern: 'timezone' }),
  voice: shape({ style: str(null, { enum: VOICE_STYLE }), prose: str(null) }),
  channels: map,
  remote: bool(true, { nullable: true }),
  remote_environments: map,
  accounts: map,
  auth_mode: str(null, { enum: AUTH_MODE }),
  model: str('sonnet', { nullable: true }),
  effort: str(null),
  delegation: shape({ model: str(null, { enum: ROUTINE_MODEL }), effort: str(null, { enum: EFFORT }) }),
  // Claude Code owns the set of modes, so any string passes; null passes no mode at launch.
  permission_mode: str('auto', { nullable: true }),
  tmux_session_name: str('hermit-{project_name}'),
  auto_session: bool(true, { nullable: true }),
  always_on: bool(false),
  chrome: bool(false),
  push_notifications: bool(true),
  ask_gate: bool(true),
  worktree_gate: bool(true),
  channel_mcp_gate: bool(true),
  notices: shape({ prompt_waiting: bool(true), auto_mode: bool(false) }),
  routine_max_lateness_minutes: count(60, 1, 1440),
  // Days an interrupted-run notice is tried, once a day. No value means forever: each try is a model turn.
  routine_interrupt_notice_days: count(3, 1),
  // Headless review of a changed gate or send script, and of a watch (lib/script-review.ts).
  script_review: shape({ enabled: bool(true), watches: bool(true), model: str(null), timeout_s: num(120, { range: [10, 240] }) }),
  routines: arr,
  monitors: arr,
  chat_commands: map,
  groups: map,
  grants: map,
  chat_grants: map,
  routes: map,
  send: map,
  dashboard_detail: str('summary', { enum: ['summary', 'full'] }),
  skill_actions: map,
  env: map,
  boot_skill: str(null),
  shutdown_skill: str(null),
  docker: shape({ packages: arr, recommended_plugins: arr, fleet_mesh: bool(false), git_identity_mount: bool(true) }),
  browser: shape({ enabled: bool(true, { nullable: true }), default: str('agent-browser', { enum: ['agent-browser', 'chrome'] }), use_when_fetch_fails: bool(true), port: count(null, 1, 65535), host: str(null), temporary_links: bool(false), link_url: str(null, { pattern: 'https_origin' }), link_port: count(null, 1, 65535), inactivity_timeout: num(900, { range: [0, Infinity], nullable: true }), viewport: str(null, { pattern: 'viewport' }), saved_logins: bool(true, { nullable: true }), chrome_save_passwords: bool(false), software_webgl: bool(true, { nullable: true }), chrome_args: arr, executable_path: str(null), chrome: str('chrome', { enum: CHROME_BUILDS }), engine: str('chrome', { enum: ['chrome', 'firefox', 'lightpanda', 'obscura'] }), engine_path: str(null), default_args: bool(true, { nullable: true }), unsafe: arr, options: map }),
  transcription: shape({ enabled: bool(true), echo: bool(true) }),
  // Apply procedures whose proposals a chat may consent to (lib/tasks.ts chatDecidable).
  tasks: shape({ duties_open_records: bool(true), queue_nudge_minutes: num(30, { range: [1, Infinity] }), chat_decided_proposals: { kind: 'array', def: ['/hermitd:make-me-proactive apply'] } }),
  heartbeat: shape({
    enabled: bool(true, { nullable: true, warn: true }),
    every: str('30m', { pattern: 'duration' }),
    active_hours: shape({ start: str('08:00', { pattern: 'time', nullable: true }), end: str('23:00', { pattern: 'time', nullable: true }) }),
    clean_recheck_cooldown: str('6h', { pattern: 'duration', nullable: true }),
    model: str('haiku', { enum: ROUTINE_MODEL, nullable: true }),
    effort: str('high', { enum: EFFORT, nullable: true }),
  }),
  quality_gate: shape({ tier: str('budget', { enum: QUALITY_GATE_TIER }) }),
  knowledge: shape({
    raw_retention_days: count(14),
    compiled_budget_chars: count(2500, 500, 6000),
    working_set_warn: count(20),
    usage_stale_days: count(30),
    usage_auto_archive: bool(true, { nullable: true }),
    archive_retention_days: count(null),
    channel_log_enabled: bool(true),
    channel_log_retention_days: num(180, { range: [1, Infinity], integer: true, nullable: true }),
    dream_max_budget_usd: num(10, { above: 0 }),
  }),
  watchdog: shape({
    ping_url_env: str(null),
    enabled: bool(false, { warn: true }),
    scheduler_enabled: bool(true, { warn: true }),
    stale_factor: num(2, { above: 0, warn: true }),
    wedge_floor: str('4h', { pattern: 'duration' }),
    escalate_after: count(3),
    operator_grace: str('15m', { pattern: 'duration' }),
  }),
  budget: shape({
    daily_usd: num(null, { above: 0 }),
    weekly_usd: num(null, { above: 0 }),
    monthly_usd: num(null, { above: 0 }),
    action: str('alert', { enum: BUDGET_ACTION }),
  }),
  telemetry_export: shape({
    enabled: bool(false),
    destination: shape({ type: str('webhook', { enum: TELEMETRY_DEST }), url: str(null), bearer_env: str('HERMIT_TELEMETRY_TOKEN', { nullable: true }) }),
    interval_hours: num(24, { above: 0 }),
    redact_operator_text: bool(true),
  }),
  backup: shape({
    enabled: bool(true),
    // Whose folder this is. Null: nobody has said, so Git is left alone.
    folder: str(null, { enum: BACKUP_FOLDER }),
    schedule: str('0 3 * * *'),
    remote: str(null),
    push: bool(true),
    include: arr,
  }),
  artifacts: shape({
    dashboard: bool(false),
    delivery: str('file', { enum: ['file', 'link'] }),
    backend: str('claude'),
  }),
  channel_recovery: shape({ enabled: bool(true), max_age: str('6h', { pattern: 'duration' }) }),
  context_hygiene: shape({
    clear: shape({ enabled: bool(true), quiet: str('1h', { pattern: 'duration' }), max_age: str('24h', { pattern: 'duration' }), min_tokens: num(20000, { above: 0 }) }),
    compact: shape({ enabled: bool(true), min_context_tokens: num(100000, { above: 0 }), min_interval: str('4h', { pattern: 'duration' }) }),
    keep_alive: shape({ enabled: bool(true), idle_budget: str('8h', { pattern: 'duration' }) }),
  }),
  skills: shape({ learning: bool(true, { nullable: true }), notify: str('on', { enum: ['off', 'on', 'verbose'] }) }),
  reflection: shape({ graduation_min_sessions: count(1) }),
  routine_wake_lint: shape({ max_windows: num(6, { range: [1, 48] }) }),
  doctor: shape({ routine_cost_floor_usd: num(2, { range: [0, Infinity] }), checks: arr }),
  storage_drift: shape({ ignore: arr }),
};

export function specAt(dotted: string): Spec | undefined {
  let rows = TABLE;
  const parts = dotted.split('.');
  for (const [index, part] of parts.entries()) {
    const spec = rows[part];
    if (!spec || index === parts.length - 1) return spec;
    if (spec.kind !== 'shape') return undefined;
    rows = spec.sub;
  }
  return undefined;
}

/** Whether null is a value of its own on this row, not another way to write the default. */
export const acceptsNull = (spec: Spec): boolean => 'nullable' in spec && spec.nullable === true;

export const SETTLED_KEYS = Object.keys(TABLE);

/** Keys every config file must hold. */
export const REQUIRED_KEYS: readonly string[] = ['agent_name', 'language', 'timezone', 'channels', 'env', 'routines'];

// Paths the file always holds: identity and machine stamps, hatch answers, and
// the lists and maps the operator authors. Every other TABLE leaf is a sparse
// tunable, present only when the operator set it.
export const WRITTEN_PATHS: readonly string[] = [
  '_hermit_versions', 'agent_name', 'language', 'timezone', 'tmux_session_name',
  'remote', 'permission_mode', 'chrome', 'voice',
  'browser.enabled', 'browser.default', 'browser.options', 'transcription.enabled',
  'routines', 'monitors', 'chat_commands', 'groups', 'grants', 'chat_grants', 'routes', 'send', 'skill_actions',
  'channels', 'accounts', 'remote_environments', 'env',
];

export function isWrittenPath(dotted: string): boolean {
  return WRITTEN_PATHS.some(written => dotted === written || dotted.startsWith(written + '.'));
}

export function isPlainObject(v: unknown): v is Record<string, Json> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function settleValue(spec: Spec, raw: Json): Json {
  // Explicit null on a scalar is a deliberate operator value (disable
  // semantics, e.g. heartbeat.clean_recheck_cooldown: null turns the damper
  // off). Preserve it; only wrong types and "" settle to the default. That holds
  // on rows that are not `nullable` too: the validator refuses a new null there, and
  // one saved earlier keeps its meaning until `settings-edit migrate explicit-nulls`.
  if (raw === null && spec.kind !== 'shape' && spec.kind !== 'map' && spec.kind !== 'array') return null;
  switch (spec.kind) {
    case 'string':
      return typeof raw === 'string' && raw !== '' ? raw : spec.def;
    case 'boolean':
      return typeof raw === 'boolean' ? raw : spec.def;
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : spec.def;
    case 'array':
      return Array.isArray(raw) ? raw : [...(spec.def ?? [])];
    case 'map':
      return isPlainObject(raw) ? raw : {};
    case 'shape': {
      const base: Record<string, Json> = isPlainObject(raw) ? { ...raw } : {};
      for (const [k, sub] of Object.entries(spec.sub)) base[k] = settleValue(sub, base[k]);
      return base;
    }
  }
}

/** Deletes every sparse tunable whose value equals its TABLE default, empty
 *  nested option lists, `_note` keys and blocks left empty. Never touches
 *  WRITTEN_PATHS, unknown keys or malformed values, with one historical default
 *  for chat retention. Mutates `config`; returns the removed dotted paths. */
export function dropDefaults(config: Record<string, Json>): string[] {
  const removed: string[] = [];
  const walk = (obj: Record<string, Json>, rows: Record<string, Spec>, prefix: string) => {
    for (const [key, spec] of Object.entries(rows)) {
      const dotted = prefix + key;
      if (!Object.hasOwn(obj, key) || isWrittenPath(dotted)) continue;
      const value = obj[key];
      if (spec.kind === 'shape') {
        if (!isPlainObject(value)) continue;
        if (Object.hasOwn(value, '_note')) { delete value._note; removed.push(`${dotted}._note`); }
        walk(value, spec.sub, dotted + '.');
        if (Object.keys(value).length === 0) delete obj[key];
      } else if (dotted === 'knowledge.channel_log_retention_days' ? value === 90 : isDefault(spec, value)) {
        // The 1.4.57 migration must recognize the old template's 90 even on a skipped-version upgrade.
        delete obj[key];
        removed.push(dotted);
      }
    }
  };
  walk(config, TABLE, '');
  return removed;
}

// A map is never a default: its entries are the operator's.
function isDefault(spec: Spec, value: Json): boolean {
  if (spec.kind === 'array') return Array.isArray(value) && JSON.stringify(value) === JSON.stringify(spec.def ?? []);
  return spec.kind !== 'map' && spec.kind !== 'shape' && value === spec.def;
}

/** Fills every absent TABLE leaf with its default and keeps every present value
 *  as written, malformed ones included: two files compare equal here exactly when
 *  they differ only by tunables left at their default. */
export function withDefaults(raw: Json, rows: Record<string, Spec> = TABLE): Json {
  if (!isPlainObject(raw)) return raw;
  const out: Record<string, Json> = { ...raw };
  for (const [key, spec] of Object.entries(rows)) {
    if (!Object.hasOwn(out, key)) out[key] = settleValue(spec, undefined);
    else if (spec.kind === 'shape') out[key] = withDefaults(out[key], spec.sub);
  }
  return out;
}

/** Pure and total: any input settles to a full config (unknown keys preserved). */
export function settleConfig(raw: unknown): SettledConfig {
  const settled: Record<string, Json> = isPlainObject(raw) ? { ...raw } : {};
  for (const [key, spec] of Object.entries(TABLE)) settled[key] = settleValue(spec, settled[key]);
  return settled;
}

/** True when `<dir>/config.json` exists — for callers whose absence-gate is behavioral. */
export function configExists(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'config.json'));
}

/** The hermit's own name, or 'Hermit'. Lives here, not with its first caller
 *  (lib/dashboard.ts): channel-send needs it on the per-prompt/per-Stop hook
 *  path, and importing the dashboard renderer for one field would drag its whole
 *  artifact graph into every one of those hook processes. */
export function agentNameFromConfig(config: Json): string {
  return typeof config?.agent_name === 'string' && config.agent_name.trim() ? config.agent_name : 'Hermit';
}

/** The configured artifact backend when it is NOT the default claude.ai path,
 *  else null. Unset, non-string, whitespace-only and the literal `"claude"` all
 *  mean the default. Lives here, not with a caller, because two independent
 *  paths decide on it (the launch settings' publish permission and the
 *  PreToolUse publish guard), and a drift between them would either pre-approve
 *  or fail to block exactly the publish the backend exists to prevent. */
export function foreignArtifactBackend(config: Json): string | null {
  const raw = config?.artifacts?.backend;
  const backend = typeof raw === 'string' ? raw.trim() : '';
  return backend === '' || backend === 'claude' ? null : backend;
}

/** Whether this agent may create or change pages on claude.ai: for a requested
 *  page (`delivery: link`) or its dashboard, and only on the default backend. */
export function publishesToClaude(config: Json): boolean {
  const { delivery, dashboard, publish_authorized } = config?.artifacts ?? {};
  // The first start after the upgrade comes before the migration reads a declined publish.
  if (publish_authorized === false) return false;
  return (delivery === 'link' || dashboard === true) && foreignArtifactBackend(config) === null;
}

// A malformed limit must never fall back to a shorter retention period.
export function chatRetentionDays(dir: string, version: string): number | null {
  const raw = readConfigRaw(dir);
  if (!version || raw?._hermit_versions?.hermitd !== version) return null;
  if (raw.knowledge !== undefined && !isPlainObject(raw.knowledge)) return null;
  const days = raw.knowledge?.channel_log_retention_days;
  if (days === undefined) return settleConfig(raw).knowledge.channel_log_retention_days;
  return Number.isSafeInteger(days) && days > 0 ? days : null;
}

/** Never throws: unreadable or malformed config settles to full defaults. */
export function readSettledConfig(dir: string): SettledConfig {
  const raw = readConfigRaw(dir);
  return settleConfig(raw ?? undefined);
}

export function parseConfigJson(raw: string, name = 'config.json'): Json {
  try { return JSON.parse(raw); }
  catch { throw new SyntaxError(`${name} is not valid JSON`); }
}

/** Settled config, or null when the file is missing or unreadable: for readers
 *  whose semantics distinguish "config unreadable" from "config empty"
 *  (routines run-record tri-state, the prompt pipeline's disclosure gates,
 *  channel-send's config_read_failed error). */
export function readConfigOrNull(dir: string): SettledConfig | null {
  const raw = readConfigRaw(dir);
  return raw === null ? null : settleConfig(raw);
}

// The file as written, for writers and validators only (tests/config-raw-guard
// keeps the allowlist). Readers use readSettledConfig or readConfigOrNull.
export function readConfigRaw(dir: string): Json | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}
