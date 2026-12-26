import { ACCESS_RECORD, accessProblems, isPerson } from './lib/access';
import { isChatCommandAllow } from './lib/chat-commands';
import fs from 'node:fs';
import { CHANNEL_FORMATS } from './lib/channel-format';
import { linkHost } from './lib/browser-link';
import { TABLE, specAt, acceptsNull, isPlainObject, REQUIRED_KEYS, type Spec } from './lib/config-read';
import { parseDuration, isUsableTimeZone } from './lib/time';
import path from 'node:path';
import { safeForLLM } from './lib/sanitize';
import * as ENUM from './lib/settings/enums';
import { validateExpectArtifact } from './lib/routines/run-record';
import { validatePrecheckValue, validatePrecheckTimeout, BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM, HOLD_NOTE_MAX } from './lib/routines/gate';
import { ENV_VAR_RE, SHELL_NAME_RE, DIRECT_SEND_CHANNELS, isDict, pluginScriptPath } from './lib/channel-config';
import { isKey } from './lib/conversation-key';
import { toPushUrl } from './lib/backup';
import { CUSTOM_CHECK_ID, MAX_CUSTOM_CHECKS, MAX_CUSTOM_CHECK_TIMEOUT_S, validCheckTimeout } from './lib/doctor-custom-checks';
import { ENV_ID, ENV_NAME } from './lib/cloud-bindings';
import { accountErrors } from './lib/accounts';
import { RESERVED_BANG_NAMES } from './lib/harness-command';

type Json = any;

/**
 * PostToolUse hook — validates config.json after any Edit/Write to it.
 * Checks required keys, types, routine time formats, and channel structure.
 * Exit 2 = validation failed, surface errors to agent.
 */

const MAX_STDIN = 64 * 1024;
const MAX_CHAT_INSTRUCTION_LENGTH = 2000;
const bearerSpec = specAt('telemetry_export.destination.bearer_env');
const DEFAULT_BEARER_ENV = bearerSpec?.kind === 'string' ? bearerSpec.def : null;

// Enum value sets live in lib/settings/enums.ts so this hook and the
// `/hermit-settings` registry cannot drift apart on what a valid value is.
const VALID_ROUTINE_MODEL = ENUM.ROUTINE_MODEL;
const VALID_EFFORT: readonly string[] = ENUM.EFFORT;
const VALID_BACKUP_INCLUDE: readonly string[] = ENUM.BACKUP_INCLUDE;
const TIME_RE = /^\d{2}:\d{2}$/;
// Routine ids travel in bracket markers, --ids CSVs, and JSONL output — shared with lib/routines/due.ts.
const ROUTINE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** True for loopback hosts (localhost/127.0.0.1/::1) where a plaintext bearer token stays on-box. */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

// --- Cron validation (5-field: minute hour dom month dow) ---
function parseCronField(token: string, lo: number, hi: number): Set<number> {
  const values = new Set<number>();
  for (const part of token.split(',')) {
    if (!part) throw new Error('empty segment in list');
    if (part.includes('/')) {
      const [base, stepStr] = part.split('/', 2);
      const step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) throw new Error(`zero or invalid step: ${part}`);
      let start: number, end: number;
      if (base === '*') { start = lo; end = hi; }
      else if (base.includes('-')) { [start, end] = base.split('-', 2).map(Number); }
      else { start = Number(base); end = hi; }
      if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error(`non-numeric: ${part}`);
      if (start < lo || end > hi || start > end) throw new Error(`out of range or reverse: ${part}`);
      for (let i = start; i <= end; i += step) values.add(i);
    } else if (part.includes('-')) {
      const [a, b] = part.split('-', 2).map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw new Error(`non-numeric range: ${part}`);
      if (a < lo || b > hi || a > b) throw new Error(`out of range or reverse range: ${part}`);
      for (let i = a; i <= b; i++) values.add(i);
    } else if (part === '*') {
      for (let i = lo; i <= hi; i++) values.add(i);
    } else {
      const v = Number(part);
      if (!Number.isInteger(v) || v < lo || v > hi) throw new Error(`value ${part} out of range [${lo},${hi}]`);
      values.add(v);
    }
  }
  return values;
}

function validateCronSchedule(schedule: string): string | null {
  if (typeof schedule !== 'string') return 'must be a string';
  if (schedule.startsWith('@')) return 'macros not supported';
  const fields = schedule.split(/\s+/);
  if (fields.length !== 5) return `expected 5 fields, got ${fields.length}`;
  for (const f of fields) {
    if (/[a-zA-Z]/.test(f)) return `named values not supported: ${f}`;
  }
  try {
    parseCronField(fields[0], 0, 59);
    parseCronField(fields[1], 0, 23);
    parseCronField(fields[2], 1, 31);
    parseCronField(fields[3], 1, 12);
    parseCronField(fields[4], 0, 7);
  } catch (e: any) {
    return e.message;
  }
  const domRestricted = fields[2] !== '*';
  const dowRestricted = fields[4] !== '*';
  if (domRestricted && dowRestricted) return 'both DOM and DOW restricted — not supported in v1';
  // lib/cron.ts evaluates with Bun.cron.parse, which rejects some forms the field parser
  // tolerates (`1-2-3`, `5.0`, `-5`); such a schedule would pass validation and never fire.
  try {
    Bun.cron.parse(schedule);
  } catch (e: any) {
    return e.message;
  }
  return null;
}

// A valid schedule with no matching date (e.g. Feb 31) parses to null.
function neverFires(schedule: string): boolean {
  try {
    return Bun.cron.parse(schedule) === null;
  } catch {
    return false;
  }
}

// Names the value: a write is refused only for an error text the saved file does not already have.
function durationError(dotted: string, value: Json): string {
  return `${dotted}: ${JSON.stringify(value)} must be a number with s, m, h or d, such as "30m", "1.5h" or "7d"`;
}

function retiredKeyWarning(key: string): string {
  return `${key} is retired and no longer read; type /hermitd:hermit-evolve in a terminal or the Claude app to remove it`;
}

function gotType(value: Json): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

/** Unset, null or an empty string. A wrong type is not blank: its row already reports it. */
const isBlank = (value: Json): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** The one problem a value has under its row, or null. */
function rowProblem(dotted: string, spec: Spec, value: Json): string | null {
  if (value === null && acceptsNull(spec)) return null;
  // A required key cannot be unset, so its null reads as a wrong type below.
  if (value === null && !REQUIRED_KEYS.includes(dotted)) {
    const fallback = 'def' in spec && spec.def !== undefined ? ` (${JSON.stringify(spec.def)})` : '';
    return `${dotted}: null is not a value here; unset it to use the default${fallback}`;
  }
  switch (spec.kind) {
    case 'shape':
    case 'map':
      return isPlainObject(value) ? null : `${dotted}: expected object, got ${gotType(value)}`;
    case 'array':
      if (!Array.isArray(value)) return `${dotted}: expected array, got ${gotType(value)}`;
      return spec.def && value.some((entry: Json) => typeof entry !== 'string') ? `${dotted}: entries must be strings` : null;
    case 'string':
      if (spec.pattern === 'duration') return Number.isNaN(parseDuration(value, NaN)) ? durationError(dotted, value) : null;
      if (typeof value !== 'string') return `${dotted}: expected string, got ${gotType(value)}`;
      if (spec.enum && !spec.enum.includes(value)) return `${dotted}: "${value}" not in [${spec.enum.join(', ')}]`;
      if (spec.pattern === 'timezone' && !isUsableTimeZone(value)) return `${dotted}: "${value}" is not a time zone the scheduler can use`;
      if (spec.pattern === 'time' && !TIME_RE.test(value)) return `${dotted}: invalid time "${value}"`;
      if (spec.pattern === 'viewport' && !/^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(value)) return `${dotted}: must be WIDTHxHEIGHT, such as "1280x900"`;
      if (spec.pattern === 'https_origin' && !linkHost(value)) return `${dotted}: must be https://<name>, with no path, such as "https://agent.example.com"`;
      return null;
    case 'boolean':
      return typeof value === 'boolean' ? null : `${dotted}: expected boolean, got ${gotType(value)}`;
    case 'number': {
      if (typeof value !== 'number') return `${dotted}: expected number, got ${gotType(value)}`;
      const [min, max] = spec.range ?? [-Infinity, Infinity];
      if (Number.isFinite(value) && value >= min && value <= max && value > (spec.above ?? -Infinity) && (!spec.integer || Number.isInteger(value))) return null;
      const limits = spec.above !== undefined ? ` above ${spec.above}`
        : max !== Infinity ? ` from ${min} to ${max}` : min !== -Infinity ? ` of at least ${min}` : '';
      return `${dotted}: ${value} must be a ${spec.integer ? 'whole ' : ''}number${limits}`;
    }
  }
}

function validateTable(config: Json, rows: Record<string, Spec>, errors: string[], warnings: string[], prefix = ''): void {
  if (!isPlainObject(config)) return;
  for (const [key, spec] of Object.entries(rows)) {
    if (!Object.hasOwn(config, key)) continue;
    const dotted = prefix + key;
    const problem = rowProblem(dotted, spec, config[key]);
    if (problem) ('warn' in spec && spec.warn && config[key] !== null ? warnings : errors).push(problem);
    else if (spec.kind === 'shape') validateTable(config[key], spec.sub, errors, warnings, `${dotted}.`);
  }
}

function validate(config: Json): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  if (config?.browser?.link_port != null && config.browser.link_port === config.browser.port) errors.push('browser.link_port: must differ from browser.port');
  if (config?.browser?.default === 'chrome' && config.chrome !== true) errors.push('browser.default: chrome requires chrome: true; enable chrome or set browser.default to agent-browser');
  const admins = config?.browser?.admins;
  if (Array.isArray(admins) && admins.some((admin: Json) => !isDict(admin)
    || typeof admin.login !== 'string' || !admin.login.trim() || !isDict(admin.mentions)
    || Object.entries(admin.mentions).some(([channel, mention]) => !channel.trim() || typeof mention !== 'string' || !mention.trim()))) {
    errors.push('browser.admins must contain login and a channel-to-mention map');
  }
  const warnings: string[] = [];
  function validateCreator(creator: Json, location: string): void {
    if (creator !== undefined && creator !== null && !isPerson(creator)) errors.push(`${location}: creator must be "<channel>:<user id>"`);
  }

  function validateChat(chat: Json, location: string, owner: 'routine' | 'watch'): void {
    if (chat === undefined || chat === null) return;
    if (!isKey(chat)) {
      errors.push(`${location}: chat must be "<channel>:<chat_id>"`);
    } else {
      const channel = chat.slice(0, chat.indexOf(':'));
      if (!isDict(config.channels?.[channel])) {
        warnings.push(`${location}: chat names channel "${channel}", which is not configured; its notices will go undelivered`);
      } else if (!DIRECT_SEND_CHANNELS.includes(channel) && !config.channels[channel].send_script) {
        if (owner === 'routine') {
          warnings.push(`${location}: script notices to "${channel}" cannot be delivered without send_script; reply-tool skills can reach this chat`);
        } else {
          warnings.push(`${location}: chat on "${channel}" cannot be reached; only ${DIRECT_SEND_CHANNELS.join(' and ')} chats, or a channel with send_script, can own a ${owner}`);
        }
      }
    }
  }

  validateTable(config, TABLE, errors, warnings);
  for (const key of REQUIRED_KEYS) if (!(key in config)) errors.push(`Missing required key: ${key}`);

  if (config.settings_permissions !== undefined) {
    warnings.push(retiredKeyWarning('settings_permissions'));
  }

  // `voice.style` decides what apply-settings' voice-render op writes; `custom`
  // additionally names voice.prose as the body it renders. A `custom` with no prose
  // is refused here rather than at render time: the render runs unattended at every
  // boot, where an exit 1 is a warning line nobody reads.
  if (isPlainObject(config.voice)) {
    const { style, prose } = config.voice;
    if (style === 'custom' && isBlank(prose)) {
      errors.push('voice.style: "custom" needs voice.prose: set the prose first, then the style');
    }
  }

  if (Array.isArray(config.routines)) {
    const ids = new Set();
    // Two enabled routines writing the same declared artifact is a same-day
    // clobber: whichever finishes last wins, and the other's `finish` may read
    // the wrong file as proof of its own success. Only covers routines that
    // opted in — it cannot establish ownership over undeclared writers.
    const artifacts = new Map<string, number>();
    config.routines.forEach((r: Json, i: number) => {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        errors.push(`routines[${i}]: must be an object, got ${gotType(r)}`);
        return;
      }
      if (!r.id) errors.push(`routines[${i}]: missing id`);
      else if (!ROUTINE_ID_RE.test(r.id)) {
        errors.push(`routines[${i}]: id "${r.id}" must match ^[A-Za-z0-9._:-]{1,64}$ — routine ids travel in bracket markers, --ids CSVs, and JSONL output`);
      }
      if (!r.skill) errors.push(`routines[${i}]: missing skill`);
      if (r.time !== undefined) {
        errors.push(`routines[${i}]: legacy "time" field found — migrate to "schedule" (5-field cron)`);
      }
      if (r.days !== undefined) {
        errors.push(`routines[${i}]: legacy "days" field found — migrate to "schedule" (5-field cron)`);
      }
      if (!r.schedule) {
        errors.push(`routines[${i}]: missing schedule`);
      } else {
        const cronErr = validateCronSchedule(r.schedule);
        if (cronErr) {
          errors.push(`routines[${i}]: invalid schedule "${r.schedule}" — ${cronErr}`);
        } else if (neverFires(r.schedule)) {
          warnings.push(`routines[${i}]: schedule "${r.schedule}" never fires — no date matches it`);
        }
      }
      if (typeof r.enabled !== 'boolean') {
        warnings.push(`routines[${i}]: "enabled" should be boolean`);
      }
      if (r.id && ids.has(r.id)) {
        warnings.push(`routines[${i}]: duplicate id "${r.id}"`);
      }
      if (r.id) ids.add(r.id);
      if (r.model !== undefined && r.model !== null) {
        if (typeof r.model !== 'string' || !VALID_ROUTINE_MODEL.includes(r.model)) {
          errors.push(`routines[${i}]: model "${r.model}" not in [${VALID_ROUTINE_MODEL.join(', ')}] (omit to use session model)`);
        }
      }
      if (r.effort !== undefined && r.effort !== null) {
        if (typeof r.effort !== 'string' || !VALID_EFFORT.includes(r.effort)) {
          errors.push(`routines[${i}]: effort "${r.effort}" not in [${VALID_EFFORT.join(', ')}] (omit to keep the subagent's default)`);
        } else if (r.model === undefined || r.model === null) {
          warnings.push(`routines[${i}]: effort has no effect without "model"; it applies only to the model-override subagent`);
        }
      }
      validateChat(r.chat, `routines[${i}]`, 'routine');
      validateCreator(r.creator, `routines[${i}]`);
      if (r.thread != null && r.thread !== 'per-run') {
        errors.push(`routines[${i}]: thread must be "per-run" (omit to post flat in the routine's chat)`);
      }
      if (r.audience != null && r.audience !== 'shared') {
        errors.push(`routines[${i}]: audience must be "shared" (omit to keep what the nightly dream learns from it with the operator)`);
      } else if (r.audience != null && r.chat != null) {
        warnings.push(`routines[${i}]: audience has no effect with "chat"; what the nightly dream learns stays with that chat`);
      }
      if (r.precheck !== undefined && r.precheck !== null) {
        const preErr = validatePrecheckValue(r.precheck);
        if (preErr) {
          errors.push(`routines[${i}]: precheck ${preErr}`);
        }
      }
      if (r.precheck_timeout_s !== undefined && r.precheck_timeout_s !== null) {
        const toErr = validatePrecheckTimeout(r.precheck_timeout_s);
        if (toErr) {
          errors.push(`routines[${i}]: precheck_timeout_s ${toErr}`);
        } else if (r.precheck === undefined || r.precheck === null) {
          warnings.push(`routines[${i}]: precheck_timeout_s has no effect without "precheck"`);
        }
      }
      if (r.hold_notes !== undefined && r.hold_notes !== null) {
        const notes = r.hold_notes;
        if (typeof notes !== 'object' || Array.isArray(notes)) {
          errors.push(`routines[${i}]: hold_notes must be an object mapping a HOLD code to the note sent when the routine is held`);
        } else {
          for (const [code, note] of Object.entries(notes)) {
            if (!/^[a-z][a-z0-9_]{0,39}$/.test(code)) {
              errors.push(`routines[${i}]: hold_notes key "${code}" must be snake_case, 40 characters or fewer`);
            } else if (typeof note !== 'string' || !note.trim() || note.length > HOLD_NOTE_MAX) {
              errors.push(`routines[${i}]: hold_notes.${code} must be a non-empty string of ${HOLD_NOTE_MAX} characters or fewer`);
            }
          }
          const pre = typeof r.precheck === 'string' ? r.precheck.trim() : '';
          if (!pre || [BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM].includes(pre)) {
            warnings.push(`routines[${i}]: hold_notes has no effect without a script "precheck"`);
          }
        }
      }
      if (r.retry_after_crash !== undefined && typeof r.retry_after_crash !== 'boolean') {
        errors.push(`routines[${i}]: retry_after_crash must be boolean`);
      }
      if (r.max_consecutive_failures !== undefined
        && !(Number.isInteger(r.max_consecutive_failures) && r.max_consecutive_failures >= 0)) {
        errors.push(`routines[${i}]: max_consecutive_failures must be a non-negative integer`);
      }
      if (r.expect_artifact !== undefined && r.expect_artifact !== null) {
        const artErr = validateExpectArtifact(r.expect_artifact);
        if (artErr) {
          errors.push(`routines[${i}]: expect_artifact ${artErr}`);
        } else if (r.enabled !== false) {
          const key = String(r.expect_artifact).trim();
          const prior = artifacts.get(key);
          if (prior !== undefined) {
            errors.push(`routines[${i}]: expect_artifact "${key}" is already declared by routines[${prior}] — two enabled routines cannot own the same artifact`);
          } else {
            artifacts.set(key, i);
          }
        }
      }
    });
  }

  // Session checks share routine id grammar for markers and JSONL.
  if (Array.isArray(config.scheduled_checks)) {
    const checkIds = new Set();
    config.scheduled_checks.forEach((c: Json, i: number) => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        errors.push(`scheduled_checks[${i}]: must be an object`);
        return;
      }
      if (!c.id) errors.push(`scheduled_checks[${i}]: missing id`);
      else if (typeof c.id !== 'string' || !ROUTINE_ID_RE.test(c.id)) {
        errors.push(`scheduled_checks[${i}]: id "${c.id}" must match ^[A-Za-z0-9._:-]{1,64}$`);
      }
      if (!c.skill) errors.push(`scheduled_checks[${i}]: missing skill`);
      else if (typeof c.skill !== 'string') {
        errors.push(`scheduled_checks[${i}]: skill must be a string, got ${typeof c.skill}`);
      }
      if (c.trigger === 'interval') {
        errors.push(`scheduled_checks[${i}]: legacy "interval" trigger found, migrate to routines with a cron schedule`);
      }
      if (c.interval_days !== undefined) {
        errors.push(`scheduled_checks[${i}]: legacy "interval_days" field found, migrate to routines with a cron schedule`);
      }
      // Only `trigger: "session"` entries are invoked (session skill step 4b) or
      // listed by `/hermit-settings scheduled-checks`, so anything else sits in the
      // config doing nothing and shows nowhere. Warn rather than error: an error
      // here would block the very edits that fix the entry.
      else if (c.trigger !== 'session' && c.trigger !== 'interval') {
        warnings.push(`scheduled_checks[${i}]: trigger is ${c.trigger === undefined ? 'missing' : `"${c.trigger}"`}, not "session" — the entry is never invoked and is not listed by /hermit-settings`);
      }
      if (c.plugin !== undefined && typeof c.plugin !== 'string') {
        errors.push(`scheduled_checks[${i}]: plugin must be a string, got ${typeof c.plugin}`);
      }
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') {
        warnings.push(`scheduled_checks[${i}]: "enabled" should be boolean`);
      }
      if (c.id && checkIds.has(c.id)) {
        warnings.push(`scheduled_checks[${i}]: duplicate id "${c.id}"`);
      }
      if (c.id) checkIds.add(c.id);
    });
  }

  // _hermit_versions is the applied-migration record hermit-evolve reads to
  // compute the upgrade gap. A non-string value there makes that comparison
  // meaningless, and the failure would only surface at upgrade time.
  if (isPlainObject(config._hermit_versions)) {
    for (const [plugin, v] of Object.entries(config._hermit_versions)) {
      if (typeof v !== 'string') {
        errors.push(`_hermit_versions.${plugin}: expected string version, got ${gotType(v)}`);
      }
    }
  }

  if (isPlainObject(config.channels)) {
    for (const [name, ch] of Object.entries<Json>(config.channels)) {
      // channels.primary is a magic string key (preferred-channel pointer), not a
      // channel-config object. Skip object-shape validation here; the primary-specific
      // checks below handle it.
      if (name === 'primary') continue;
      if (!isPlainObject(ch)) {
        errors.push(`channels.${name}: must be an object`);
        continue;
      }
      if (ch.plugin !== undefined && (typeof ch.plugin !== 'string' || !/^[\w-]+$/.test(ch.plugin))) {
        errors.push(`channels.${name}.plugin: must be a plugin name matching ^[\\w-]+$`);
      }
      if (ch.format !== undefined && !CHANNEL_FORMATS.includes(ch.format)) {
        errors.push(`channels.${name}.format: must be one of ${CHANNEL_FORMATS.join(', ')}`);
      }
      const pluginFile = pluginScriptPath(ch.send_script);
      if (pluginFile !== null) {
        if (!pluginFile || path.isAbsolute(pluginFile) || pluginFile.split(path.sep).includes('..')) {
          errors.push(`channels.${name}.send_script: plugin: must name a file inside the plugin, relative and with no ".." segments`);
        } else if (typeof ch.marketplace !== 'string' || !ch.marketplace) errors.push(`channels.${name}.send_script: a plugin: script needs the channel's marketplace`);
      } else if (ch.send_script !== undefined) {
        const error = validatePrecheckValue(ch.send_script);
        if (error || [BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM].includes(String(ch.send_script).trim())) {
          errors.push(`channels.${name}.send_script: ${error || 'must be a project-relative script, not a builtin'}`);
        }
      }
      if (ch.attributes !== undefined) {
        if (!isDict(ch.attributes)) {
          errors.push(`channels.${name}.attributes: must be an object`);
        } else {
          const keys = ['chat_id', 'message_id', 'user_id', 'user', 'thread_id', 'mentioned'];
          for (const [key, value] of Object.entries(ch.attributes)) {
            const pattern = key === 'mentioned' ? /^[A-Za-z0-9_]+(=[A-Za-z0-9_-]+)?$/ : /^[A-Za-z0-9_]+$/;
            if (!keys.includes(key) || typeof value !== 'string' || !pattern.test(value)) {
              errors.push(`channels.${name}.attributes.${key}: invalid attribute mapping`);
            }
          }
          if ((ch.attributes.user_id ?? 'user_id') === (ch.attributes.user ?? 'user')) {
            errors.push(`channels.${name}.attributes.user_id: must differ from attributes.user`);
          }
        }
      }
      if (ch.allowed_users !== undefined) {
        if (!Array.isArray(ch.allowed_users)) {
          errors.push(`channels.${name}.allowed_users: must be an array`);
        } else if (!ch.allowed_users.every((u: unknown) => typeof u === 'string')) {
          errors.push(
            `channels.${name}.allowed_users: every entry must be a string (a numeric ID breaks the string-based sender allow-list check)`,
          );
        }
      }
      if (ch.passive_chats !== undefined) {
        if (!Array.isArray(ch.passive_chats)) {
          errors.push(`channels.${name}.passive_chats: must be an array`);
        } else if (!ch.passive_chats.every((id: unknown) => typeof id === 'string')) {
          errors.push(`channels.${name}.passive_chats: every entry must be a string`);
        }
      }
      for (const key of ['isolate_chats', 'log_chats', 'members_only']) {
        if (ch[key] !== undefined && typeof ch[key] !== 'boolean') {
          errors.push(`channels.${name}.${key}: must be a boolean`);
        }
      }
      for (const key of ['shared_chats', 'operators', 'proposal_deciders']) {
        if (ch[key] !== undefined) {
          if (!Array.isArray(ch[key])) errors.push(`channels.${name}.${key}: must be an array`);
          else if (!ch[key].every((id: unknown) => typeof id === 'string')) {
            errors.push(`channels.${name}.${key}: every entry must be a string`);
          }
        }
      }
      if (ch.instructions !== undefined) {
        if (!Array.isArray(ch.instructions)) {
          errors.push(`channels.${name}.instructions: must be an array`);
        } else {
          const seen = new Set<string>();
          for (const [index, entry] of ch.instructions.entries()) {
            const prefix = `channels.${name}.instructions.${index}`;
            if (!isDict(entry)) {
              errors.push(`${prefix}: must be an object`);
              continue;
            }
            if (typeof entry.chat_id !== 'string' || !entry.chat_id.trim()) {
              errors.push(`${prefix}.chat_id: must be a nonempty string`);
            } else {
              if (seen.has(entry.chat_id)) errors.push(`${prefix}.chat_id: must be unique`);
              seen.add(entry.chat_id);
            }
            if (typeof entry.text !== 'string' || !entry.text.trim() || entry.text.length > MAX_CHAT_INSTRUCTION_LENGTH) {
              errors.push(`${prefix}.text: must be a nonempty string of at most ${MAX_CHAT_INSTRUCTION_LENGTH} characters`);
            }
          }
        }
      }
      if (Array.isArray(ch.shared_chats) && ch.shared_chats.includes(ch.maintainer_channel_id)) {
        warnings.push(`channels.${name}.shared_chats: includes the maintainer_channel_id`);
      }
      for (const key of ['operators', 'proposal_deciders']) {
        if (Array.isArray(ch[key]) && Array.isArray(ch.allowed_users) && ch[key].some((id: string) => !ch.allowed_users.includes(id))) {
          warnings.push(`channels.${name}.${key}: includes an id absent from allowed_users`);
        }
      }
      if (Array.isArray(ch.proposal_deciders)) {
        const key = `channels.${name}.proposal_deciders`;
        const admins = ch.operators ?? ch.allowed_users;
        if (!ch.proposal_deciders.length && (ch.members_only === true || !admins?.length)) {
          warnings.push(`${key}: nobody can accept offers in the home chat`);
        }
        if (ch.default_chat_id && ch.default_chat_id === ch.maintainer_channel_id) {
          warnings.push(`${key}: ignored in the maintainer chat because operators decides who can accept offers`);
        }
      }
      if (ch.maintainer_channel_id !== undefined && ch.maintainer_channel_id !== null && typeof ch.maintainer_channel_id !== 'string') {
        errors.push(`channels.${name}.maintainer_channel_id: must be string or null`);
      }
      if (ch.default_chat_id !== undefined && ch.default_chat_id !== null && typeof ch.default_chat_id !== 'string') {
        errors.push(`channels.${name}.default_chat_id: must be string or null`);
      }
      if (ch.settings_policy !== undefined) {
        warnings.push(retiredKeyWarning(`channels.${name}.settings_policy`));
      }
      // The pinned proactive home must not be the maintainer chat: a collision sends
      // every briefing to the maintainer chat until the operator rebinds from
      // the terminal. It also collapses control authority (senderRole)
      // onto the outbound-routing chat. Warn so
      // doctor reports it.
      if (ch.default_chat_id != null && ch.maintainer_channel_id != null &&
          String(ch.default_chat_id) === String(ch.maintainer_channel_id)) {
        warnings.push(
          `channels.${name}.default_chat_id equals maintainer_channel_id — proactive sends are pinned to the maintainer chat and it now carries control authority too; re-point it with /hermitd:hermit-settings at the terminal`,
        );
      }

    }
    if (config.channels.primary !== undefined) {
      const primary = config.channels.primary;
      if (typeof primary !== 'string') {
        errors.push('channels.primary: must be a string channel name');
      } else {
        const referenced = config.channels[primary];
        if (referenced === undefined) {
          errors.push(`channels.primary: references unknown channel "${primary}"`);
        } else if (typeof referenced !== 'object' || referenced === null || Array.isArray(referenced)) {
          errors.push(`channels.primary: "${primary}" must reference a channel-config object`);
        }
      }
    }
  }

  // A non-technical profile with no maintainer channel silently diverts every
  // technical alert to state/watchdog-events.jsonl — the failure mode a client install
  // would hit unnoticed. Surface it as a warning (doctor's config check reads these).
  if (config.operator_profile === 'non-technical') {
    const channels = config.channels && typeof config.channels === 'object' ? config.channels : {};
    const hasMaintainer = Object.entries(channels).some(([name, ch]: [string, any]) =>
      name !== 'primary' && ch && typeof ch === 'object' && ch.enabled !== false &&
      typeof ch.maintainer_channel_id === 'string' && ch.maintainer_channel_id.length > 0);
    if (!hasMaintainer) {
      warnings.push(
        'operator_profile is "non-technical" but no enabled channel sets maintainer_channel_id — technical alerts will be diverted to state/watchdog-events.jsonl',
      );
    }
  }

  if (isPlainObject(config.doctor)) {
    const checks = config.doctor.checks;
    if (Array.isArray(checks)) {
      const ids = new Set<string>();
      checks.forEach((c: any, i: number) => {
        const at = `doctor.checks[${i}]`;
        if (!c || typeof c !== 'object' || Array.isArray(c)) {
          errors.push(`${at}: must be an object {id, script, timeout_s?, tier?}`);
          return;
        }
        if (typeof c.id !== 'string' || !CUSTOM_CHECK_ID.test(c.id)) {
          errors.push(`${at}: id must be 1 to 64 lowercase letters, digits or hyphens, starting with a letter or digit`);
        } else if (ids.has(c.id)) {
          errors.push(`${at}: id "${c.id}" is used by another check`);
        } else {
          ids.add(c.id);
        }
        const builtins = [BUILTIN_REFLECT, BUILTIN_DOCTOR, BUILTIN_LATER, BUILTIN_DREAM];
        const scriptErr = typeof c.script !== 'string' || builtins.includes(c.script.trim())
          ? 'must be a project-relative script path'
          : validatePrecheckValue(c.script);
        if (scriptErr) errors.push(`${at}: script ${scriptErr}`);
        if (c.timeout_s !== undefined && !validCheckTimeout(c.timeout_s)) {
          errors.push(`${at}: timeout_s must be an integer between 1 and ${MAX_CUSTOM_CHECK_TIMEOUT_S}`);
        }
        if (c.tier !== undefined && c.tier !== 'maintainer') {
          errors.push(`${at}: tier must be "maintainer" (omit for the operator's notice)`);
        }
      });
      if (checks.length > MAX_CUSTOM_CHECKS) {
        warnings.push(`doctor.checks: only the first ${MAX_CUSTOM_CHECKS} checks run; ${checks.length - MAX_CUSTOM_CHECKS} more are skipped`);
      }
    }
  }

  const telemetry = config.telemetry_export;
  if (isPlainObject(telemetry)) {
    const dest: Json = isPlainObject(telemetry.destination) ? telemetry.destination : {};
    if (typeof dest.url === 'string' && dest.url.trim() && !dest.url.startsWith('https://')) {
      // A plaintext http:// endpoint would leak the bearer token in the clear. Hard-fail
      // that combination for non-loopback hosts; http:// stays a warning for local receivers.
      // An absent bearer_env reads as its default, which names a token.
      const bearer = dest.bearer_env === undefined ? DEFAULT_BEARER_ENV : dest.bearer_env;
      const hasBearer = typeof bearer === 'string' && bearer.length > 0;
      if (hasBearer && !isLoopbackUrl(dest.url)) {
        errors.push('telemetry_export.destination.url: must be https:// when destination.bearer_env is set; a plaintext http:// endpoint would leak the token (http:// is allowed only for loopback receivers)');
      } else {
        warnings.push('telemetry_export.destination.url: should be an https:// URL');
      }
    }
    if (typeof dest.bearer_env === 'string' && !ENV_VAR_RE.test(dest.bearer_env)) {
      warnings.push('telemetry_export.destination.bearer_env: should look like an env var name (e.g. "HERMIT_TELEMETRY_TOKEN")');
    }
    // A null destination has no address either. Saying so here keeps this error in the saved file's own
    // list, so `migrate explicit-nulls` can remove that null without its write being refused.
    if (telemetry.enabled === true && (telemetry.destination == null || isPlainObject(telemetry.destination)) && isBlank(dest.url)) {
      errors.push('telemetry_export.destination.url: required (non-empty string) when telemetry_export.enabled is true');
    }
  }

  const backup = config.backup;
  if (isPlainObject(backup)) {
    if (typeof backup.schedule === 'string') {
      const err = validateCronSchedule(backup.schedule);
      if (err) errors.push(`backup.schedule: invalid "${backup.schedule}": ${err}`);
      else if (neverFires(backup.schedule)) warnings.push(`backup.schedule: "${backup.schedule}" never fires: no date matches it`);
    }
    if (typeof backup.remote === 'string' && backup.remote.trim() && !toPushUrl(backup.remote)) {
      errors.push(`backup.remote: "${backup.remote}" is not a pushable remote; use https://, git@host:path, ssh://, file:// or an absolute path`);
    }
    for (const v of Array.isArray(backup.include) ? backup.include : []) {
      if (!VALID_BACKUP_INCLUDE.includes(v)) errors.push(`backup.include: "${v}" not in [${VALID_BACKUP_INCLUDE.join(', ')}]`);
    }
  }

  const environments = config.remote_environments;
  if (environments && typeof environments === 'object' && !Array.isArray(environments)) {
    for (const [name, id] of Object.entries(environments)) {
      if (!ENV_NAME.test(name)) {
        errors.push(`remote_environments: invalid name ${JSON.stringify(name)}`);
      }
      if (typeof id !== 'string' || !ENV_ID.test(id)) {
        errors.push(`remote_environments.${name}: must be an env_ ID`);
      }
    }
  }

  if (isPlainObject(config.accounts)) errors.push(...accountErrors(config.accounts));

  if (isPlainObject(config.env)) {
    for (const [k, v] of Object.entries(config.env)) {
      // A name the launch shell cannot read stops the start or runs as shell code.
      if (!SHELL_NAME_RE.test(k)) errors.push(`env: invalid variable name ${JSON.stringify(k)}`);
      if (typeof v !== 'string') {
        warnings.push(`env.${k}: value should be a string, got ${typeof v}`);
      }
    }
  }

  const access = accessProblems(config);
  errors.push(...access.errors);
  warnings.push(...access.warnings);

  if (isPlainObject(config.chat_commands)) {
    const commands = config.chat_commands;
    for (const [name, entry] of Object.entries(commands)) {
      if (name === ACCESS_RECORD) continue;
      const key = `chat_commands.${name}`;
      if (!/^[a-z0-9_-]{1,64}$/.test(name)) errors.push(`${key}: invalid name`);
      if (name === 'checkup') errors.push(`${key}: use chat_commands.doctor instead`);
      if (!isPlainObject(entry)) {
        errors.push(`${key}: must be an object`);
        continue;
      }
      if (Object.keys(entry).some(field => !['enabled', 'allow', 'session', 'script', 'description'].includes(field))) {
        errors.push(`${key}: only enabled, allow, session, script and description are supported`);
      }
      if (entry.description !== undefined && (typeof entry.description !== 'string'
          || /[\r\n\u2028\u2029]/.test(entry.description) || [...entry.description].length > 100)) {
        errors.push(`${key}.description: expected one line of at most 100 characters`);
      }
      if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') errors.push(`${key}.enabled: must be a boolean`);
      if (entry.allow !== undefined && (!Array.isArray(entry.allow) || !entry.allow.every(isChatCommandAllow))) {
        errors.push(`${key}.allow: expected an array of operators, members, chat:<conversation key> or user:<channel>:<id>`);
      }
      if (RESERVED_BANG_NAMES.has(name) && (entry.script !== undefined || entry.session !== undefined)) {
        errors.push(`${key}: built-in commands cannot set script or session`);
      }
      if (entry.script !== undefined && (typeof entry.script !== 'string' || !entry.script.trim())) {
        errors.push(`${key}.script: must be a project-relative path`);
      }
      if (entry.script !== undefined && entry.session === 'helper') errors.push(`${key}: a script command runs in the resident, not a helper`);
      if (entry.session !== undefined && !['resident', 'helper'].includes(entry.session)) errors.push(`${key}.session: invalid session`);
    }
    const reachable = (name: string) => {
      const entry = commands[name];
      return entry?.enabled !== false && (entry?.allow === undefined || Array.isArray(entry.allow) && entry.allow.some(isChatCommandAllow));
    };
    if ((reachable('pause') || reachable('stop')) && !reachable('resume')) {
      warnings.push('chat_commands.resume: pause or stop is reachable from chat while resume is unavailable');
    }
    const permissionAllow = commands['permission-mode']?.allow;
    if (Array.isArray(permissionAllow) && permissionAllow.includes('members')) {
      warnings.push('chat_commands.permission-mode: members can be granted permission-mode access');
    }
  }

  if (Array.isArray(config.monitors)) {
    const ids = new Set();
    config.monitors.forEach((m: Json, i: number) => {
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        errors.push(`monitors[${i}]: must be an object, got ${gotType(m)}`);
        return;
      }
      validateChat(m.chat, `monitors[${i}]`, 'watch');
      validateCreator(m.creator, `monitors[${i}]`);
      if (!m.id || typeof m.id !== 'string') {
        errors.push(`monitors[${i}]: missing or invalid id`);
      } else {
        if (ids.has(m.id)) warnings.push(`monitors[${i}]: duplicate id "${m.id}"`);
        ids.add(m.id);
      }
      if (!m.description || typeof m.description !== 'string') errors.push(`monitors[${i}]: missing description`);
      if (!m.command || typeof m.command !== 'string') errors.push(`monitors[${i}]: missing command`);
      if (m.enabled !== undefined && typeof m.enabled !== 'boolean') warnings.push(`monitors[${i}]: "enabled" should be boolean`);
      if (m.class !== undefined && !['stream', 'poll'].includes(m.class)) errors.push(`monitors[${i}]: class must be "stream" or "poll"`);
    });
  }

  if (config.settings_from_chat !== undefined) {
    warnings.push(retiredKeyWarning('settings_from_chat'));
  }

  // Backstop, not the primary guard: settings-edit.ts refuses an empty value at
  // write time, but it writes through fs and so never trips the validate-config
  // PostToolUse hook; a hand-edited config.json would otherwise reach the publish
  // path with an empty string as the backend name.
  const backend = config.artifacts?.backend;
  if (typeof backend === 'string' && backend.trim() === '') {
    errors.push('artifacts.backend: must not be empty or whitespace-only');
  }

  return { errors, warnings };
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    raw += chunk;
    if (raw.length > MAX_STDIN) process.exit(0);
  });
  process.stdin.on('end', () => {
    try {
      // Fast reject: skip if stdin doesn't mention config.json at all
      if (!raw.includes('config.json')) process.exit(0);

      const event = JSON.parse(raw);
      const filePath = (event.tool_input || {}).file_path || (event.tool_input || {}).path || '';

      if (path.basename(filePath) !== 'config.json' || !filePath.includes('.hermit')) {
        process.exit(0);
      }

      let config: Json;
      try {
        config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (e: any) {
        process.stderr.write(`[config-validate] FAIL: config.json is not valid JSON — ${safeForLLM(e.message)}\n`);
        process.exit(2);
      }

      const { errors, warnings } = validate(config);

      if (warnings.length > 0) {
        process.stderr.write(`[config-validate] Warnings:\n`);
        warnings.forEach(w => process.stderr.write(`  WARN  ${safeForLLM(w)}\n`));
      }

      if (errors.length > 0) {
        process.stderr.write(`[config-validate] Errors:\n`);
        errors.forEach(e => process.stderr.write(`  FAIL  ${safeForLLM(e)}\n`));
        process.stderr.write(`[config-validate] Config validation failed — fix before proceeding\n`);
        process.exit(2);
      }

      else {
        process.stderr.write(`[config-validate] OK\n`);
      }
    } catch (e) {
      // Don't block the agent on parse errors
    }
  });
}

// Allow tests to import individual functions
export { parseCronField, validateCronSchedule, validate, isLoopbackUrl, ROUTINE_ID_RE, ENV_VAR_RE };

if (import.meta.main) {
  main();
}
