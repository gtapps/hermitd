#!/usr/bin/env bun
/**
 * Deterministic config.json assembly and fresh first-chat marker for /hatch Step 5.
 *
 * Step 5 is otherwise a ~40-line hand-assembly algorithm the LLM follows to merge
 * state-templates/config.json.template with wizard answers — the last hand-transcription
 * surface on hatch. This collapses it into one deterministic call: the wizard still owns
 * every AskUserQuestion, but the template->config transform is code, not prose the model
 * re-derives every run.
 *
 * Usage: bun hatch-config.ts <PROJECT_ROOT> [--reinit]   (answers JSON on stdin)
 *
 * Fresh (no --reinit): base = state-templates/config.json.template. Substitutes
 * {project_name}, then overlays answers.
 *
 * Re-init (--reinit): base = the EXISTING .hermit/config.json (strict read —
 * malformed JSON refuses without touching the file). This is what makes re-init
 * non-destructive: any key the overlay steps below don't touch (custom operator keys,
 * push_notifications, docker settings, monitors, ...) survives untouched because it was
 * never cleared to begin with.
 *
 * _hermit_versions: the core version is read from THIS script's own plugin.json, never
 * from the answers payload — an operator-supplied version could otherwise advance
 * `_hermit_versions["hermitd"]` on re-init and erase the upgrade gap
 * hermit-evolve's evolve-plan.ts reads to discover pending migrations. The core
 * entry is stamped add-if-absent, never bumped — mirrors evolve-finalize.ts's
 * sibling-version contract. Domain plugins stamp themselves from their own hatch.
 *
 * Answers: any setting in lib/config-read.ts TABLE is accepted, except those setup must
 * not write (see refusal below); browser, transcription, routines and channels take only the
 * fields handled here. An answer this script would not save is refused by name
 * and nothing is written, so `OK` means every answer was saved. activated_hermit and a
 * re-init's project_name are the exceptions: they are not settings.
 *
 * Validation: this script does not re-implement answer validation. It overlays by
 * presence (Object.hasOwn, never truthiness, so `remote:false`/`null` apply) and lets
 * the imported validate(config) reject the assembled output — the same guard the
 * PostToolUse hook runs on every config.json write.
 *
 * Prints `OK` on success, or `{"kept_errors":[...]}` when a re-init leaves errors the
 * config already carried. Failure prints `{"error":"<token>[:detail]"}` (validation:
 * `{"error":"invalid_config","errors":[...]}`) and exits 1 with nothing written.
 */

import fs from 'node:fs';
import path from 'node:path';
import { rowProblem, validate } from './validate-config';
import { parseConfigJson, TABLE, isPlainObject, type Spec } from './lib/config-read';
import { rightForPath } from './lib/settings/protected-paths';
import { persistConfig } from './lib/config-write';
import { emit, emitJson, exitError } from './lib/cli';
import { machineTimeZone } from './lib/time';
import { ACCESS_MARK, setHome } from './lib/access';

type Json = any;

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(import.meta.dir, '..');
const TEMPLATE_PATH = path.join(PLUGIN_ROOT, 'state-templates', 'config.json.template');

// --- CLI args ---
const projectRoot = process.argv[2];
if (!projectRoot) exitError();
const reinit = process.argv.slice(3).some((a) => a === '--reinit' || a === '--reinit=true');

// --- stdin: answers payload ---
function readStdinSync(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

let answers: Json;
try {
  answers = parseConfigJson(readStdinSync() || '{}', 'Setup input');
} catch (e: any) {
  exitError(`invalid_answers:${e.message}`);
}
if (!isPlainObject(answers)) exitError('invalid_answers:not_an_object');

// --- read own plugin version (never from the answers payload — see header) ---
let coreVersion: string;
try {
  const ownPluginJson = parseConfigJson(
    fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'), 'plugin.json',
  );
  coreVersion = ownPluginJson.version;
} catch (e: any) {
  exitError(`plugin_json_unreadable:${e.message}`);
}

// --- which answers may be saved ---
// Answers with their own handling below, and the fields each takes.
const OWN_HANDLING = ['project_name', 'activated_hermit', 'browser', 'transcription', 'routines', 'channels'];
const BROWSER_FIELDS = ['enabled', 'default'];
const ROUTINE_FIELDS = ['enabled', 'morning_time', 'evening_time'];
const CHANNEL_LISTS = ['isolate_chats', 'shared_chats', 'unsearchable_chats', 'operators', 'log_chats'];
const CHANNEL_FIELDS = ['enabled', 'state_dir', 'allowed_users', 'passive_chats', 'home', ...CHANNEL_LISTS];
// Setup asks for these two, although a change from chat takes a closed right.
const ASKED_BY_SETUP = ['remote', 'permission_mode'];
// No protected path covers these: two are kept by other scripts, one decides approvals, and one
// installs plugins at container start, which docker-setup checks and confirms first.
const NEVER_FROM_SETUP = ['_hermit_versions', 'always_on', 'tasks.chat_decided_proposals', 'docker.recommended_plugins'];
const ORDINARY_RIGHTS = [null, 'settings:change', 'settings:instructions'];

/** Why setup may not save this setting, or null. Rights, routes, credentials and code have their own writers. */
function refusal(dotted: string, rows: Record<string, Spec>, key: string): string | null {
  if (!ASKED_BY_SETUP.includes(dotted) && (NEVER_FROM_SETUP.includes(dotted) || !ORDINARY_RIGHTS.includes(rightForPath(dotted)))) return `not_from_setup:${dotted}`;
  return Object.hasOwn(rows, key) ? null : `unknown_key:${dotted}`;
}

function onlyFields(value: Json, fields: string[], at: string): void {
  if (!isPlainObject(value)) throw new Error(`invalid_answers:${at}`);
  const extra = Object.keys(value).find((key) => !fields.includes(key));
  if (extra !== undefined) throw new Error(`invalid_answers:not_from_setup:${at}.${extra}`);
}

/** Overlays plain settings; a settings group is merged field by field, so its other fields stay. */
function overlay(target: Json, given: Json, rows: Record<string, Spec>, prefix = ''): void {
  for (const [key, value] of Object.entries<Json>(given)) {
    if (!prefix && OWN_HANDLING.includes(key)) continue;
    const dotted = prefix + key;
    const problem = refusal(dotted, rows, key);
    if (problem) throw new Error(`invalid_answers:${problem}`);
    const spec = rows[key]!;
    if (spec.kind === 'shape' && isPlainObject(value)) {
      target[key] = isPlainObject(target[key]) ? { ...target[key] } : {};
      overlay(target[key], value, spec.sub, `${dotted}.`);
      continue;
    }
    // validate() only warns about these, and a warning would leave an unusable answer saved.
    const unusable = 'warn' in spec && spec.warn ? rowProblem(dotted, spec, value) : null;
    if (unusable) throw new Error(`invalid_answers:${unusable}`);
    target[key] = value;
  }
}

// --- load base: template (fresh) or existing config, strictly (re-init) ---
const hermitDir = path.join(projectRoot, '.hermit');
const configPath = path.join(hermitDir, 'config.json');
function assembleConfig(existing: Json, exists: boolean): { after: Json; priorErrors: string[] } {
  if (reinit && !exists) throw new Error(`no_config:${configPath}`);
  if (!reinit && exists) throw new Error(`config_exists:${configPath}`);

  let config = existing;
  let priorErrors: string[] = reinit ? validate(existing).errors : [];
  if (!reinit) {
    try {
      config = parseConfigJson(fs.readFileSync(TEMPLATE_PATH, 'utf8'), 'config.json.template');
    } catch (error) {
      throw new Error(`template_unreadable:${(error as Error).message}`);
    }
    if (!answers.project_name) throw new Error('invalid_answers:project_name');
    config.tmux_session_name = String(config.tmux_session_name).replace('{project_name}', answers.project_name);
  }

  if (!reinit && !Object.hasOwn(answers, 'timezone')) config.timezone = machineTimeZone();

  // --- plain settings (present-by-hasOwn, both modes) ---
  overlay(config, answers, TABLE);

  // Overlay browser choices without replacing takeover routing.
  if (Object.hasOwn(answers, 'browser')) {
    const choice = answers.browser;
    onlyFields(choice, BROWSER_FIELDS, 'browser');
    config.browser = { ...(config.browser ?? {}) };
    for (const key of BROWSER_FIELDS) if (Object.hasOwn(choice, key)) config.browser[key] = choice[key];
    if (choice.default === 'chrome') {
      if (Object.hasOwn(answers, 'chrome') && answers.chrome !== true) throw new Error('invalid_answers:chrome');
      config.chrome = true;
    }
  }

  if (Object.hasOwn(answers, 'transcription')) {
    if (typeof answers.transcription !== 'boolean') throw new Error('invalid_answers:transcription');
    config.transcription = { ...(config.transcription ?? {}), enabled: answers.transcription };
  }

  // --- routines: upsert/remove morning + evening by id, never touch other routines ---
  function timeToCron(hhmm: string): string {
    const [h, m] = hhmm.split(':').map(Number);
    return `${m} ${h} * * *`;
  }

  if (Object.hasOwn(answers, 'routines')) {
    const routinesAnswer = answers.routines;
    onlyFields(routinesAnswer, ROUTINE_FIELDS, 'routines');
    // Only an explicit `enabled: false` may remove both briefs, so `enabled: true` needs a time.
    const { enabled, morning_time, evening_time } = routinesAnswer;
    if (typeof enabled !== 'boolean' || (enabled && !morning_time && !evening_time)) throw new Error('invalid_answers:routines');
    config.routines = Array.isArray(config.routines) ? config.routines : [];
    for (const slot of ['morning', 'evening']) {
      const id = `hermitd:${slot}`;
      const time = routinesAnswer[`${slot}_time`];
      if (!routinesAnswer.enabled || !time) {
        config.routines = config.routines.filter((r: Json) => r?.id !== id);
        continue;
      }
      const existing = config.routines.find((r: Json) => r?.id === id);
      if (existing) {
        existing.schedule = timeToCron(time);
        existing.enabled = true;
      } else {
        config.routines.push({ id, schedule: timeToCron(time), skill: `hermitd:brief --${slot}`, enabled: true });
      }
    }
  }

  // --- _hermit_versions: add-if-absent only, never bump (Finding 1) ---
  config._hermit_versions =
    config._hermit_versions && typeof config._hermit_versions === 'object' ? config._hermit_versions : {};

  if (!Object.hasOwn(config._hermit_versions, 'hermitd')) {
    config._hermit_versions['hermitd'] = coreVersion;
  }
  if (Object.hasOwn(answers, 'activated_hermit') && answers.activated_hermit) {
    // slug is hand-built by the model from detected_hermits — refuse a malformed
    // slug rather than store an undefined extension.
    // A stray `version` key (older skill text) is ignored; domain plugins stamp
    // `_hermit_versions` from their own hatch.
    const { slug } = answers.activated_hermit;
    if (typeof slug !== 'string' || !slug) throw new Error('invalid_answers:activated_hermit.slug');
  }

  // A new agent runs on the lab's own access keys from here on, so its home chat is saved the way they say.
  if (!reinit) config.grants = { 'browser:control': ['operators'], ...config.grants };
  if (!reinit) config.chat_commands = { ...(config.chat_commands ?? {}), [ACCESS_MARK]: 1 };

  // --- channels: field-level merge, preserve learned/unknown state on re-init ---
  if (Object.hasOwn(answers, 'channels')) {
    const answerChannels = answers.channels;
    if (!isPlainObject(answerChannels)) throw new Error('invalid_answers:channels');
    config.channels = config.channels && typeof config.channels === 'object' ? config.channels : {};
    for (const [name, ansRaw] of Object.entries<Json>(answerChannels)) {
      const ans = ansRaw ?? {};
      onlyFields(ans, CHANNEL_FIELDS, `channels.${name}`);
      const isNewEntry = !(config.channels[name] && typeof config.channels[name] === 'object');
      const existing = isNewEntry ? {} : config.channels[name];
      const merged: Json = { ...existing };
      if (Object.hasOwn(ans, 'enabled')) merged.enabled = ans.enabled;
      else if (!Object.hasOwn(merged, 'enabled')) merged.enabled = true;
      if (Object.hasOwn(ans, 'state_dir')) merged.state_dir = ans.state_dir;
      else if (!Object.hasOwn(merged, 'state_dir')) merged.state_dir = `.claude.local/channels/${name}`;
      if (Object.hasOwn(ans, 'allowed_users')) merged.allowed_users = ans.allowed_users;
      if (Object.hasOwn(ans, 'passive_chats')) {
        merged.passive_chats = ans.passive_chats;
        // An explicit replacement must pass validation even if the old value had the same error.
        priorErrors = priorErrors.filter((e) => !e.startsWith(`channels.${name}.passive_chats:`));
      }
      for (const key of CHANNEL_LISTS) {
        if (Object.hasOwn(ans, key)) {
          merged[key] = ans[key];
          priorErrors = priorErrors.filter((e) => !e.startsWith(`channels.${name}.${key}:`));
        }
      }
      config.channels[name] = merged;
    }
    // The home chat channel setup asked for. Without an answer, pairing or the first reply saves one.
    let homeSet = false;
    for (const [name, ans] of Object.entries<Json>(answerChannels)) {
      if (ans?.home === undefined || ans.home === null) continue;
      if (homeSet) throw new Error(`invalid_answers:channels.${name}.home:one_home_only`);
      homeSet = true;
      if (typeof ans.home !== 'string' || !ans.home) throw new Error(`invalid_answers:channels.${name}.home`);
      const block = setHome(config, name, ans.home, { moved: true });
      if (block) throw new Error(`invalid_answers:channels.${name}.home:${block}`);
    }
    // push_notifications is deliberately not tied to channels here: unless answered, it stays
    // at whatever the base (template default `true`, or the existing re-init value) carries.
  }

  return { after: config, priorErrors };
}

// Only errors introduced by this run block persistence.
let result;
try {
  result = persistConfig({ hermitDir, actor: 'hatch-config', mutate: assembleConfig, writesAccessMark: !reinit });
} catch (error) {
  const message = (error as Error).message;
  if (/^(?:config_empty|config_json_invalid|config_exists|no_config|invalid_answers|template_unreadable):/.test(message)) {
    exitError(message);
  }
  exitError(`write_failed:${message}`);
}
const { newErrors, keptErrors } = result;
if (newErrors.length > 0) emitJson({ error: 'invalid_config', errors: newErrors });
if (keptErrors.length > 0) emitJson({ kept_errors: keptErrors });
if (!reinit) {
  fs.mkdirSync(path.join(hermitDir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(hermitDir, 'state', 'first-chat-pending.json'), JSON.stringify({ private_chats: [] }) + '\n');
}
emit('OK');
