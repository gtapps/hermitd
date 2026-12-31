/**
 * settings-edit.ts — read-modify-write helper for .hermit/config.json scalar/enum edits.
 *
 * Usage: settings-edit <config-file> <op> [args...]. The operations and their syntax are
 * USAGE below, printed by `--help` and with every usage refusal.
 *
 * Output: a write prints `OK`, or `{"warnings":[...]}` when validation warned, or
 * `{"status":"saved","note":...}` when it wrote the `allowed_users` of a channel whose
 * plugin keeps access rules hermitd cannot read;
 * `get`, `show`, `describe`, `apply-known`, `history` and `record-file` print one JSON
 * object; a failure prints `{"error":"<token>[:detail]"}` with exit 1. With no config file,
 * `get`, `show`, `describe` and every write verb print `{"status":"none","reason":"no_config"}`.
 *
 * Value parsing for `set` and `append`: 'none'/'clear' → null; otherwise JSON.parse first
 * (so true, 42, "x", {...} work), falling back to the raw string on parse failure.
 * A value of `--value-stdin` reads the value from stdin instead (one trailing newline
 * dropped), so a value holding quotes needs no shell quoting; an empty stdin is a usage error.
 *
 * Rules:
 * - Changes only the target leaf; all sibling keys are preserved (read-modify-write).
 * - Refuses to overwrite an existing-but-malformed config.json (never falls through to {}).
 * - Safe under AGENT_HOOK_PROFILE=strict: writes via fs, not the Edit/Write tools.
 * - Every successful mutation is recorded in state/settings-audit.jsonl.
 * - Zero runtime deps.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './lib/md-write';
import { pinStateDirOrExit } from './lib/cc-compat';
import { SETTINGS, READ_ONLY, byArg, type Setting } from './lib/settings/registry';
import { auditConfigChange, readHistory } from './lib/config-audit';
import { sha256 } from './lib/hash';
import { persistConfig } from './lib/config-write';
import { ASKED_COMMANDS, convertAccess, HOST_COMMANDS_RECORD, prepareAccessUpgrade } from './lib/access-migrate';
import { renameRights } from './lib/renamed-rights';
import { convertAgentType, prepareOneBehavior } from './lib/one-behavior-migrate';
import { accessSetup } from './lib/access-setup';
import { directPerson } from './lib/channel-chats';
import { validate, ROUTINE_ID_RE } from './validate-config';
import { foreignArtifactBackend, specAt, settleConfig, isWrittenPath, dropDefaults, isPlainObject, acceptsNull, TABLE, REQUIRED_KEYS, type Spec } from './lib/config-read';
import { isDeepStrictEqual } from 'node:util';
import { accessPolicy, isConverted, may, type Sender } from './lib/access';
import { flagValue, flagEq, emit, emitJson, exitError, failJson, readJson, isHelp, printUsage } from './lib/cli';
import { safeForLLM } from './lib/sanitize';
import { resolveGate, projectRootOf } from './lib/routines/gate';
import { renameCursors } from './lib/routines/schedule';
import { chromeAuthNote } from './lib/credential-probe';
import { isUsableTimeZone } from './lib/time';
import { SHARED_FOLDER_NOTICE } from './lib/backup';
import { browserDeployment, dockerfileHasOwnBrowser } from './lib/browser-runtime';

type Json = any;

// Versioned migrations preserve unrelated operator settings. The normal persist
// path validates the complete result and records only the changed leaves.
// A migration declares whether it takes arguments and any effect after persist.
// `run` only reads files: the settings gate runs it on a copy, so writes belong in `afterPersist`.
type Report = Record<string, unknown>;
type Migration = {
  run: (config: Json, ctx: { args: string[]; hermitDir: string }) => Report | void;
  takesArgs?: boolean;
  afterPersist?: (hermitDir: string, report: Report) => void;
};
const noArgs = (run: (config: Json) => Report | void): Migration => ({ run });
const PLUGIN_ID = '[a-z0-9][a-z0-9-]*';
const PLUGIN_ID_RE = new RegExp(`^${PLUGIN_ID}$`);
const SIBLING_SKILL_RE = new RegExp(`^/${PLUGIN_ID}:[^\\s:]+$`);
type Rename = { from: string; to: string };

const SHIPPED_ENV_DEFAULTS: [key: string, value: string, note: string][] = [
  ['MAX_THINKING_TOKENS', '10000', 'The shipped thinking-token cap was removed from the agent\'s settings. Current models choose their own thinking depth and `effort` controls reasoning cost. '
    + 'An agent on an older model, such as Haiku 4.5 or Sonnet 4.5 through a cloud provider, can set MAX_THINKING_TOKENS again with /hermitd:hermit-settings env.'],
  ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', '65', 'The shipped auto-compact percentage was removed from the agent\'s settings, so the agent compacts at the window Claude Code tunes for its model. '
    + 'To change that window, run /autocompact, or set CLAUDE_CODE_AUTO_COMPACT_WINDOW with /hermitd:hermit-settings env.'],
];
// Saved nulls that read as something other than the default, with the value that reads the same.
const NULL_MEANS_OFF = ['backup.push', 'context_hygiene.compact.enabled', 'context_hygiene.keep_alive.enabled', 'push_notifications'];
// No accepted value reads the same as null here, so the operator picks one. The last two are read by
// skills: null opens a record for a watch but not for a heartbeat finding, and matches no notify level.
const NULL_HAS_NO_EQUAL = ['backup.schedule', 'tasks.queue_nudge_minutes', 'browser.engine', 'knowledge.compiled_budget_chars', 'tasks.duties_open_records', 'skills.notify'];


const migrations: Record<string, Migration> = {
  'upkeep-notices': noArgs(config => {
    if (!Array.isArray(config.routines)) return;
    const template = path.join(import.meta.dir, '../state-templates/config.json.template');
    const defaults = JSON.parse(fs.readFileSync(template, 'utf8')).routines;
    for (const r of config.routines) {
      if (r && r.on_interrupt === undefined && defaults.some((d: Json) =>
        d.on_interrupt === 'technical' && d.id === r.id && d.skill === r.skill)) r.on_interrupt = 'technical';
    }
  }),
  'doctor-modes': noArgs(config => {
    if (!Array.isArray(config.routines)) return;
    const rewritten: Array<{ id: string; from: string; to: string }> = [];
    const doctorFixRoutines: string[] = [];
    for (const routine of config.routines) {
      if (!routine || typeof routine.skill !== 'string') continue;
      const tokens = routine.skill.trim().split(/\s+/);
      const head = tokens[0]?.replace(/^\//, '');
      const rest = tokens.slice(1).join(' ');
      if (head === 'hermitd:hermit-health') {
        const next = rest ? `hermitd:hermit-doctor health ${rest}` : 'hermitd:hermit-doctor health';
        rewritten.push({ id: String(routine.id ?? ''), from: routine.skill, to: next });
        routine.skill = next;
      } else if (head === 'hermitd:hermit-evolution') {
        const next = rest ? `hermitd:hermit-doctor trends ${rest}` : 'hermitd:hermit-doctor trends';
        rewritten.push({ id: String(routine.id ?? ''), from: routine.skill, to: next });
        routine.skill = next;
      } else if (head === 'hermitd:doctor-fix') {
        doctorFixRoutines.push(String(routine.id ?? routine.skill));
      }
    }
    const receipt: Json = {};
    if (rewritten.length) receipt.rewritten = rewritten;
    if (doctorFixRoutines.length) {
      receipt.doctor_fix_routines = doctorFixRoutines;
      receipt.note = 'Routines invoking hermitd:doctor-fix were left unchanged because a scheduled routine can never pass the typed --fix gate; remove or replace them manually.';
    }
    return Object.keys(receipt).length ? receipt : undefined;
  }),
  'doctor-maintainer-flag': noArgs(config => {
    if (!Array.isArray(config.routines)) return;
    const rewritten: string[] = [];
    for (const routine of config.routines) {
      const bare = typeof routine?.skill === 'string'
        ? routine.skill.match(/^\s*(\/?hermitd:hermit-doctor)\s+--maintainer\s*$/)?.[1] : undefined;
      if (!bare) continue;
      routine.skill = bare;
      rewritten.push(String(routine.id ?? ''));
    }
    return rewritten.length ? { rewritten } : undefined;
  }),
  'chat-commands-map': noArgs(config => {
    if (!Array.isArray(config.chat_commands)) return;
    config.chat_commands = Object.fromEntries(config.chat_commands.map((entry: Json) => {
      if (typeof entry === 'string') return [entry, {}];
      const { name, session, script, chat } = entry;
      return [name, {
        ...(session !== undefined ? { session } : {}),
        ...(script !== undefined ? { script } : {}),
        // A chat binding let that chat's members run a script command; controllers kept it everywhere.
        ...(typeof chat === 'string' && typeof script === 'string' ? { allow: ['operators', `chat:${chat}`] } : {}),
      }];
    }));
  }),
  'timezone-check': noArgs(config => {
    const timezone = config.timezone;
    if (timezone == null) return { timezone_check: 'unset' };
    if (typeof timezone === 'string' && isUsableTimeZone(timezone)) return { timezone_check: 'usable' };
    return { timezone_check: 'unusable', timezone,
      note: 'Scheduled routines may not have run at the expected times. Ask the operator for their city and set a scheduler-usable timezone.' };
  }),
  'task-decisions': {
    run: config => {
      if (config.artifacts && typeof config.artifacts === 'object') delete config.artifacts.proposals;
      return {};
    },
    afterPersist: (hermitDir, report) => {
      const file = path.join(hermitDir, 'state', 'artifacts.json');
      const artifacts = readJson(file);
      if (!artifacts || typeof artifacts !== 'object' || !Object.hasOwn(artifacts, 'proposals')) return;
      delete artifacts.proposals;
      writeFileAtomic(file, JSON.stringify(artifacts, null, 2) + '\n');
      report.note = 'The proposals page is no longer updated; delete it from claude.ai (or your artifact backend) if you no longer want it.';
    },
  },
  'page-delivery': noArgs(config => {
    const artifacts = config.artifacts && typeof config.artifacts === 'object' ? config.artifacts : (config.artifacts = {});
    const authorized = artifacts.publish_authorized;
    delete artifacts.publish_authorized;
    if (artifacts.delivery !== undefined) return;
    artifacts.delivery = authorized === true ? 'link' : 'file';
    // Turning the dashboard on now grants the publish permission this operator declined.
    if (authorized === false && artifacts.dashboard === true && !foreignArtifactBackend(config)) artifacts.dashboard = false;
    return { delivery: artifacts.delivery };
  }),
  'browser-access': {
    run: config => {
      if (!isConverted(config)) throw new Error('access_not_converted');
      const admins = config.browser?.admins ?? [];
      const controllers = new Map<string, string>(), unmatched: string[] = [];
      for (const { login, mentions } of admins) {
        const before = controllers.size;
        if (config.browser.port && /^[^\s<>]+@[^\s<>]+$/.test(login)) controllers.set('tailscale:' + login, login);
        for (const [source, handle] of Object.entries(mentions ?? {})) {
          const value = String(handle).trim();
          const id = source === 'discord' ? /^(?:<@!?(\d+)>|(\d+))$/.exec(value)?.slice(1).find(Boolean)
            : source === 'telegram' ? /^(?:tg:\/\/user\?id=)?([1-9]\d*)$/.exec(value)?.[1] : value;
          const channel = config.channels?.[source];
          if (id && channel && channel.enabled !== false && (!channel.allowed_users || channel.allowed_users.includes(id))
            && (['discord', 'telegram'].includes(source) || channel.operators?.includes(id) || channel.allowed_users?.includes(id))) controllers.set(source + ':' + id, login);
          else unmatched.push(login + ' (' + source + ')');
        }
        if (controllers.size === before) unmatched.push(login);
      }
      config.grants ??= {};
      config.grants['browser:control'] ??= admins.length ? [...controllers.keys()] : ['operators'];
      config.grants['browser:save-logins'] ??= [];
      // A grant that was already there wins, so say which old admins it leaves out.
      const policy = accessPolicy(config);
      for (const [person, login] of controllers) {
        const source = person.slice(0, person.indexOf(':')), id = person.slice(source.length + 1);
        const sender: Sender = { source, conversation: person, chatId: id, parent: { status: 'none' }, user: id, verified: id, alone: true };
        if (!may(config, policy, sender, 'browser:control').allowed) unmatched.push(`${login} (${source})`);
      }
      if (config.browser) delete config.browser.admins;
      if (unmatched.length) return { unmatched };
    },
  },
  'browser-default-on': {
    run: (config, ctx) => {
      if (Object.hasOwn(config, 'browser')) return;
      const ownBrowser = dockerfileHasOwnBrowser(path.join(path.dirname(ctx.hermitDir), 'Dockerfile.hermit'));
      const useChrome = config.chrome === true && chromeAuthNote(config) === null;
      config.browser = { enabled: !ownBrowser, default: useChrome ? 'chrome' : 'agent-browser', port: null, host: null };
      return { browser: config.browser, note: ownBrowser
        ? 'Managed browser left off because Dockerfile.hermit installs agent-browser. Enable browser.enabled through /hermitd:hermit-settings, on Docker the toggle takes effect at the next hermitd update.'
        : `Managed browser enabled; default browser: ${config.browser.default}. On Docker the toggle takes effect at the next hermitd update.` };
    },
  },
  'plugin-routine-ids': {
    takesArgs: true,
    run: (config, ctx) => {
      const plugin = flagValue(ctx.args, '--plugin');
      const ids = flagValue(ctx.args, '--ids')?.split(',');
      if (ctx.args.length !== 4 || ctx.args[0] !== '--plugin' || ctx.args[2] !== '--ids'
        || !plugin || !PLUGIN_ID_RE.test(plugin) || !ids
        || ids.some(id => !ROUTINE_ID_RE.test(id) || id.includes(':'))) {
        throw new Error('expected --plugin <id> --ids <csv>');
      }
      const seeded = new Set(ids);
      const renamed: Rename[] = [];
      const scriptGated: string[] = [];
      for (const routine of Array.isArray(config.routines) ? config.routines : []) {
        if (!seeded.has(routine?.id) || typeof routine?.skill !== 'string') continue;
        const tokens = routine.skill.trim().split(/\s+/);
        let invoked = tokens[0].replace(/^\//, '');
        if (invoked === 'hermitd:reflect') invoked = flagValue(tokens.slice(1), '--check')?.replace(/^\//, '') ?? invoked;
        if (!invoked.startsWith(`${plugin}:`)) continue;
        const target = `${plugin}:${routine.id}`;
        if (!ROUTINE_ID_RE.test(target)) throw new Error(`invalid_target_id:${target}`);
        renamed.push({ from: routine.id, to: target });
        routine.id = target;
        // A script gate sees the routine's last fire by id, and that history stays under the old id.
        if (routine.precheck !== undefined
          && resolveGate(routine.precheck, projectRootOf(ctx.hermitDir)).kind === 'script') scriptGated.push(target);
      }
      if (!renamed.length) return;
      if (!scriptGated.length) return { renamed };
      return {
        renamed,
        note: `${scriptGated.join(', ')} may run once early because run history stays under the old id. `
          + 'References to the old ids in operator files still move to the new ones.',
      };
    },
    afterPersist: (hermitDir, report) => {
      if (report.renamed) renameCursors(hermitDir, report.renamed as Rename[]);
    },
  },
  'clear-sibling-boot-skill': {
    takesArgs: true,
    run: (config, ctx) => {
      const skill = flagValue(ctx.args, '--skill');
      if (ctx.args.length !== 2 || ctx.args[0] !== '--skill' || !skill
        || !SIBLING_SKILL_RE.test(skill)) {
        throw new Error('expected --skill /<plugin>:<name>');
      }
      if (config.boot_skill === skill) {
        config.boot_skill = null;
        return { cleared: skill };
      }
    },
  },
  'channel-home': noArgs((config) => {
    for (const [name, channel] of Object.entries(config.channels ?? {}) as [string, Json][]) {
      if (name === 'primary' || !channel || typeof channel !== 'object') continue;
      if ((channel.default_chat_id == null || channel.default_chat_id === '')
        && typeof channel.dm_channel_id === 'string' && channel.dm_channel_id !== ''
        && channel.dm_channel_id !== channel.maintainer_channel_id) {
        channel.default_chat_id = channel.dm_channel_id;
      }
      delete channel.dm_channel_id;
    }
  }),
  '1.4.0': noArgs((config) => {
    unsetPath(config, 'post_close_clear');
    if (getPath(config, 'context_hygiene.clear') === undefined) {
      setPath(config, 'context_hygiene.clear', {
        enabled: true, quiet: '1h', max_age: '24h', min_tokens: 20000,
      });
    }
    if (Array.isArray(config.routines)) {
      config.routines = config.routines.filter((routine: Json) => routine?.id !== 'daily-auto-close');
      for (const routine of config.routines) {
        if (routine && typeof routine === 'object') delete routine.run_during_waiting;
      }
    }
    if (['/hermitd:session', '/hermitd:session-start'].includes(config.boot_skill)) { // resident-start migration aliases
      config.boot_skill = '/hermitd:resident-start';
    }
  }),
  'drop-rearm-anchor': noArgs(config => {
    if (Array.isArray(config.routines)) {
      config.routines = config.routines.filter((routine: Json) => routine?.id !== 'hermitd:heartbeat-restart');
    }
  }),
  // Moves the old access settings to the lab's own; `prepareAccessUpgrade` asks the channel and keeps the old config first.
  // An agent that already has them gets the names rights have now.
  'lab-access': {
    run: (config, ctx) => {
      if (!isConverted(config)) { convertAccess(config, (source, chat) => directPerson(ctx.hermitDir, source, chat)); return; }
      const { dropped, unknown } = renameRights(config);
      const note = [
        ...(dropped.length ? [`These rights had a list under their old and their new name, and the one under the new name stays: ${dropped.join(', ')}.`] : []),
        ...(unknown.length ? [`These names in the access settings are not rights and do nothing: ${unknown.join(', ')}.`] : []),
      ].join(' ');
      if (note) return { note };
    },
  },
  // Replaces the agent types with who may answer a prompt; `prepareOneBehavior` writes the files it needs first.
  'one-behavior': { run: (config, ctx) => { convertAgentType(config, ctx.hermitDir); } },
  // Who asks decides host commands now, not a prompt. One the lab had left without a rule stays open to everyone, once:
  // a second run would find the rules the upgrade itself took back, and open those too.
  'host-commands': {
    run: (config, ctx) => {
      if (!isConverted(config)) throw new Error('access_not_converted');
      const record = path.join(ctx.hermitDir, HOST_COMMANDS_RECORD);
      // A record nobody can read may be a cap, so nothing opens.
      const done = readJson(record) ?? (fs.existsSync(record) ? { earlier_opened: [] } : null);
      if (done && !done.earlier_opened) return { opened: Array.isArray(done.opened) ? done.opened : [] };
      const project = projectRootOf(ctx.hermitDir);
      const ruled = new Set<string>();
      const unread: string[] = [];
      for (const file of ['.claude/settings.json', '.claude/settings.local.json', '.hermit/claude-settings.json']) {
        const full = path.join(project, file);
        if (!fs.existsSync(full)) continue;
        const settings = readJson(full);
        if (!isPlainObject(settings)) unread.push(file);
        const { ask, deny } = settings?.permissions ?? {};
        for (const list of [ask, deny]) if (Array.isArray(list)) for (const rule of list) ruled.add(rule);
      }
      // A file nobody can read may hold the rules, so nothing opens. A run cut off before its record finds its own grants.
      const opened = unread.length ? [] : ASKED_COMMANDS
        .filter(rule => !ruled.has(rule) && (done?.earlier_opened?.includes(rule) ?? true) && isDeepStrictEqual(config.grants?.[rule] ?? ['members'], ['members']));
      if (opened.length) config.grants = { ...config.grants, ...Object.fromEntries(opened.map(rule => [rule, ['members']])) };
      return { opened, ...(unread.length ? { unread } : {}) };
    },
    afterPersist: (hermitDir, report) => {
      const file = path.join(hermitDir, HOST_COMMANDS_RECORD);
      if (!Array.isArray(readJson(file)?.opened)) writeFileAtomic(file, JSON.stringify(report, null, 2) + '\n');
    },
  },
  // Settings that chose a permission prompt; `prepareAskRules` changes the settings file and keeps what they said first.
  'ask-rules': noArgs(config => {
    delete config.enroll_chats;
    delete config.approval_chats;
  }),
  // Drop only the shipped defaults, in one write so the update asks once; an operator-set value stays.
  'drop-default-env': noArgs(config => {
    const hit = SHIPPED_ENV_DEFAULTS.filter(([key, value]) => config.env?.[key] === value);
    for (const [key] of hit) delete config.env[key];
    if (hit.length) return { removed: hit.map(([key]) => `env.${key}`), note: [...hit.map(([, , note]) => note), 'Applies at the next restart.'].join(' ') };
  }),
  // Raise only the shipped $5 dream budget; an operator-set value stays.
  'dream-budget-default': noArgs(config => {
    if (config.knowledge?.dream_max_budget_usd !== 5) return;
    config.knowledge.dream_max_budget_usd = 10;
    return { changed: 'knowledge.dream_max_budget_usd', note: 'Nightly memory upkeep may now use about twice as much each night. To change that, ask the agent to set its nightly dream budget (`knowledge.dream_max_budget_usd`).' };
  }),
  // Drop the earlier shipped 60 so the 30-minute default applies; any other value stays.
  'queue-nudge-default': noArgs(config => {
    if (config.tasks?.queue_nudge_minutes !== 60) return;
    delete config.tasks.queue_nudge_minutes;
    if (Object.keys(config.tasks).length === 0) delete config.tasks;
    return { removed: ['tasks.queue_nudge_minutes'], note: 'Heartbeat now picks up a runnable task nobody is working on after 30 minutes instead of 60. To keep 60, ask the agent to set `tasks.queue_nudge_minutes` to 60.' };
  }),
  // Nothing reads the autonomy level any more; only `conservative` changed what the agent did.
  'drop-escalation': noArgs(config => {
    if (!Object.hasOwn(config, 'escalation')) return;
    const was = config.escalation;
    delete config.escalation;
    return { removed: ['escalation'], ...(was === 'conservative' ? { note: 'The `escalation` setting is gone. This agent had it at `conservative`, so it sent a message before it picked up a waiting task. It now continues that task without a message first. To bring the caution back, add a line to `.hermit/INSTRUCTIONS.md` that says what the agent asks about before it starts.' } : {}) };
  }),
  // Changes nothing: it only tells an agent in a shared folder that the value is deprecated.
  'shared-folder-notice': noArgs(config => {
    if (config.backup?.folder === 'shared') return { note: SHARED_FOLDER_NOTICE };
  }),
  // Nothing read these three. A saved session check that is no routine yet is named, because someone expected it to run.
  'drop-unused-settings': {
    run: config => {
      const checks: Json[] = (Array.isArray(config.scheduled_checks) ? config.scheduled_checks : []).filter(isPlainObject);
      const routines: string[][] = (Array.isArray(config.routines) ? config.routines : [])
        .filter((routine: Json) => typeof routine?.skill === 'string').map((routine: Json) => routine.skill.trim().split(/\s+/));
      const skillName = (skill: unknown) => String(skill ?? '').trim().split(/\s+/)[0].replace(/^\//, '');
      const isRoutine = (check: Json) => routines.some(tokens => {
        const reflects = skillName(tokens[0]) === 'hermitd:reflect';
        return (reflects && flagValue(tokens, '--check-id') === check.id)
          || [tokens[0], reflects ? flagValue(tokens, '--check') : undefined].some(skill => skill && skillName(skill) === skillName(check.skill));
      });
      const names = new Set(checks.filter(check => !isRoutine(check))
        .map(check => check.id && check.skill ? `\`${check.id}\` (\`${check.skill}\`)` : `\`${check.id ?? check.skill ?? 'no name'}\``));
      const removed = ['scheduled_checks', 'heartbeat.stale_threshold', 'heartbeat.waiting_timeout'].filter(key => getPath(config, key) !== undefined);
      for (const key of removed) unsetPath(config, key);
      if (removed.some(key => key.startsWith('heartbeat.')) && Object.keys(config.heartbeat).length === 0) delete config.heartbeat;
      return { ...(removed.length ? { removed } : {}), ...(names.size
        ? { note: `Nothing runs these saved session checks, so the upgrade removed them: ${[...names].join(', ')}. To use one, ask the agent to run it as a routine.` } : {}) };
    },
    afterPersist: hermitDir => {
      const file = path.join(hermitDir, 'state', 'reflection-state.json');
      const state = readJson(file);
      if (!isPlainObject(state) || !Object.hasOwn(state, 'scheduled_checks')) return;
      delete state.scheduled_checks;
      // The config no longer has the checks, so a failure here must not lose the note that names them.
      try { writeFileAtomic(file, JSON.stringify(state, null, 2) + '\n'); } catch { /* the leftover is unread, and the next run retries */ }
    },
  },
  // Agents that skipped the release adding flow capture never got the template's
  // browser.options; add it missing-only, so a `capture` the operator set stays.
  'flow-capture': noArgs(config => {
    config.browser ??= {};
    if (!isPlainObject(config.browser)) return;
    const options = config.browser.options ?? {};
    if (!isPlainObject(options) || Object.hasOwn(options, 'capture')) return;
    config.browser.options = { ...options, capture: ['flow'] };
    return { changed: 'browser.options.capture', note: 'Routines that read the same page now save and reuse a browser flow. To turn that off, set `"capture": []` in `browser.options`.' };
  }),
  // The validator refuses null where a row is not `nullable`. Give each saved one the value it
  // already reads as, so no agent changes behavior: explicit where that is not the default.
  'explicit-nulls': {
    run: (config, ctx) => {
      const changed: Record<string, Json> = {};
      const removed: string[] = [];
      const left: string[] = [];
      const walk = (block: Json, rows: Record<string, Spec>, prefix: string) => {
        for (const [key, spec] of Object.entries(rows)) {
          const dotted = prefix + key;
          if (spec.kind === 'shape' && isPlainObject(block[key])) walk(block[key], spec.sub, `${dotted}.`);
          if (block[key] !== null || acceptsNull(spec)) continue;
          if (NULL_MEANS_OFF.includes(dotted)) changed[dotted] = block[key] = false;
          else if (dotted === 'browser.chrome') {
            changed[dotted] = block[key] = browserDeployment(ctx.hermitDir) === 'host' ? 'chrome-for-testing' : 'chrome';
          } else if (NULL_HAS_NO_EQUAL.includes(dotted) || REQUIRED_KEYS.includes(dotted)) left.push(dotted);
          else {
            // Without a threshold the agent never compacts.
            if (dotted === 'context_hygiene.compact.min_context_tokens' && block.enabled !== false) {
              changed['context_hygiene.compact.enabled'] = block.enabled = false;
            }
            delete block[key];
            removed.push(dotted);
          }
        }
      };
      walk(config, TABLE, '');
      const report = {
        ...(Object.keys(changed).length ? { changed } : {}), ...(removed.length ? { removed } : {}), ...(left.length ? { left } : {}),
      };
      if (!Object.keys(report).length) return;
      return { ...report, note: 'Nothing works differently.'
        + (left.length ? ' The settings in `left` still hold null because no other value means the same. The health check names them until each gets a value.' : '') };
    },
  },
  'chat-retention': noArgs(config => {
    if (config.knowledge !== undefined && !isPlainObject(config.knowledge)) return;
    if (config.knowledge?.channel_log_retention_days !== undefined) return;
    if (Array.isArray(config.routines) && config.routines.some((r: Json) =>
      r?.enabled === true && typeof r.skill === 'string' && /^\s*\/?hermitd:weekly-review(?:\s|$)/.test(r.skill))) return;
    config.knowledge ??= {};
    config.knowledge.channel_log_retention_days = null;
    return { changed: 'knowledge.channel_log_retention_days' };
  }),
  'drop-defaults': noArgs(config => {
    const removed = dropDefaults(config);
    if (removed.length) return { removed };
  }),
};

const NO_CONFIG = { status: 'none', reason: 'no_config' };

// Strict read for the read verbs: a missing file is reported, and an existing-but-malformed
// one aborts instead of reading as {}.
function readTargetJson(filePath: string): Json {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err.code === 'ENOENT') return emitJson(NO_CONFIG);
    throw err;
  }
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return exitError('invalid_json');
  }
}

function parseValue(raw: string): Json {
  if (raw === 'none' || raw === 'clear') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// --- Pure path helpers (exported for unit tests) ---

function pathKeys(dotted: string): string[] {
  const prefix = 'remote_environments.';
  // Environment names may contain dots and are literal keys in this map.
  if (dotted.startsWith(prefix)) return ['remote_environments', dotted.slice(prefix.length)];
  // A host command's rule is one key, whatever it holds: `grants.Bash(./deploy.sh *)`.
  const [, before, rule, after] = /^([^(]+)\.(Bash\(.*\))(?:\.(.+))?$/.exec(dotted) ?? [];
  return rule ? [...before.split('.'), rule, ...after?.split('.') ?? []] : dotted.split('.');
}

export function getPath(obj: Json, dotted?: string): Json {
  if (!dotted) return obj;
  let cur = obj;
  const keys = pathKeys(dotted);
  if (keys[0] === 'remote_environments' && keys.length === 2) {
    const entries = obj?.remote_environments;
    return entries && Object.hasOwn(entries, keys[1]) ? entries[keys[1]] : undefined;
  }
  for (const key of keys) {
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * A dotted segment read as an array index: whole, non-negative, canonically spelled.
 * Leading zeros are rejected rather than normalized — `routines.01` is a typo, and
 * silently splicing index 1 for it is worse than refusing.
 */
function arrayIndex(key: string): number | null {
  return /^(0|[1-9]\d*)$/.test(key) ? Number(key) : null;
}

/** The range error both the leaf and the traversal raise, so they read the same. */
function indexRangeError(dotted: string, key: string, len: number, appendable: boolean): Error {
  const max = appendable ? len : len - 1;
  if (max < 0) return new Error(`index_out_of_range:${dotted}: "${key}" indexes an empty array`);
  return new Error(
    `index_out_of_range:${dotted}: index out of range — valid indices are 0..${max}` +
      (appendable ? `, where ${len} appends a new entry` : ''),
  );
}

/**
 * Write one value at a dotted path.
 *
 * An index past the end of an array is refused rather than written: JS would grow the
 * array with holes, and a `null` entry fails validation from then on. `=== length` is
 * the append every add goes through, so it is allowed at the LEAF only — an interior
 * segment (`routines.<n>.enabled`) is editing an entry that has to already exist, so
 * there `length` is out of range like anything past it.
 */
export function setPath(obj: Json, dotted: string, value: Json): Json {
  const keys = pathKeys(dotted);
  const leaf = keys.pop()!;
  if (keys.length === 1 && keys[0] === 'remote_environments') {
    obj.remote_environments = { ...obj.remote_environments, [leaf]: value };
    return obj;
  }
  let cur = obj;
  for (const key of keys) {
    if (Array.isArray(cur)) {
      const i = arrayIndex(key);
      if (i === null || i >= cur.length) throw indexRangeError(dotted, key, cur.length, false);
    }
    if (typeof cur[key] !== 'object' || cur[key] === null) cur[key] = {};
    cur = cur[key];
  }
  if (Array.isArray(cur)) {
    const i = arrayIndex(leaf);
    if (i === null || i > cur.length) throw indexRangeError(dotted, leaf, cur.length, true);
  }
  cur[leaf] = value;
  return obj;
}

/**
 * Delete a leaf. Parent objects stay — an empty `channels` is still a valid config.
 *
 * An array index splices instead: `delete arr[1]` leaves a hole that serializes as
 * `null`, and every later write then fails validation on an entry with no `id`. The
 * whole point of `unset routines.<n>` is removing one routine without rewriting the
 * array, so it has to leave the array dense.
 */
export function unsetPath(obj: Json, dotted: string): boolean {
  const keys = pathKeys(dotted);
  const leaf = keys.pop()!;
  let cur = obj;
  for (const key of keys) {
    if (typeof cur[key] !== 'object' || cur[key] === null) return false;
    cur = cur[key];
  }
  if (Array.isArray(cur)) {
    const i = arrayIndex(leaf);
    if (i === null || i >= cur.length) return false;
    cur.splice(i, 1);
    return true;
  }
  if (keys.length === 1 && keys[0] === 'remote_environments' ? !Object.hasOwn(cur, leaf) : !(leaf in cur)) return false;
  delete cur[leaf];
  return true;
}

export function togglePath(obj: Json, dotted: string): Json {
  // An absent tunable reads as its default, so flip that rather than assume false.
  const current = getPath(obj, dotted) ?? getPath(settleConfig(obj), dotted);
  if (current !== undefined && typeof current !== 'boolean') {
    throw new Error(`not_boolean:${dotted}`);
  }
  return setPath(obj, dotted, current === undefined ? true : !current);
}

// --- show: the settings summary data from live values ---
//
// This replaces a hand-written *example* dump in hermit-settings/SKILL.md, a
// ~45-line block of invented values whose field list drifted every release and
// which showed the operator someone else's configuration. Reading the real file
// is both accurate and strictly more useful.

/** Rows for the stateful sections `show` summarizes but the registry doesn't own. */
function statefulRows(config: Json): Json[] {
  const channels = config.channels ?? {};
  const channelNames = Object.keys(channels).filter(k => k !== 'primary');
  const enabled = channelNames.filter(n => channels[n]?.enabled);
  const routines = Array.isArray(config.routines) ? config.routines : [];
  const envKeys = Object.keys(config.env ?? {});
  const packages = config.docker?.packages ?? [];
  const hb = config.heartbeat ?? {};
  const wd = config.watchdog ?? {};
  // The brief is the `hermitd:morning` routine, so it has no registry row, but
  // `/hermit-settings brief` is a real argument and its state belongs here.
  // Hand-written configs (and older doc examples) give it another id.
  const brief = routines.find((r: Json) => r?.id === 'hermitd:morning')
    ?? routines.find((r: Json) => r?.skill === 'hermitd:brief --morning');
  const count = (rows: Json[]) => ({ enabled: rows.filter((r: Json) => r?.enabled).length, total: rows.length });

  return [
    { arg: 'channels', label: 'Channels', configured: channelNames, enabled },
    { arg: 'brief', label: 'Morning brief', enabled: brief?.enabled === true, schedule: brief?.schedule ?? null },
    { arg: 'heartbeat', label: 'Heartbeat', enabled: !!hb.enabled, every: hb.every ?? null },
    { arg: 'watchdog', label: 'Watchdog', scheduler: wd.scheduler_enabled !== false, recovery: !!wd.enabled },
    { arg: 'routines', label: 'Routines', ...count(routines) },
    { arg: 'env', label: 'Environment', keys: envKeys },
    { arg: 'remote-environments', label: 'Remote helper environments', entries: config.remote_environments ?? {} },
    { arg: 'accounts', label: 'Helper accounts', names: Object.keys(config.accounts ?? {}) },
    { arg: 'docker', label: 'Docker packages', packages: Array.isArray(packages) ? packages : [], applies: 'hermitd restart --build' },
  ];
}

/** `source` for a tunable: `custom` when the file holds it, else `default`. Written keys carry none. */
function sourceOf(raw: Json, dotted: string | undefined): Json {
  if (!dotted || !specAt(dotted) || isWrittenPath(dotted)) return {};
  return { source: getPath(raw, dotted) === undefined ? 'default' : 'custom' };
}

/**
 * Effective values grouped by area, each with the argument that changes it, when the
 * change applies, and for tunables whether the value is the default or the operator's.
 * A `null` value on a `nullable` row means not set.
 */
export function showData(raw: Json, configPath: string): Json {
  const config = settleConfig(raw);
  const out: Json = { config_path: configPath };
  for (const group of ['Identity', 'Operational', 'Artifacts'] as const) {
    const rows: Json[] = SETTINGS.filter(s => s.group === group).map(s => ({
      arg: s.arg, label: s.label, value: getPath(config, s.path), ...sourceOf(raw, s.path),
      ...(s.nullable ? { nullable: true } : {}), ...(s.applies ? { applies: s.applies } : {}),
    }));
    for (const r of READ_ONLY.filter(r => r.group === group)) {
      rows.push({ arg: null, label: r.label, value: getPath(config, r.path), ...sourceOf(raw, r.path) });
    }
    if (rows.length) out[group.toLowerCase()] = rows;
  }
  // Each stateful section has its own wizard under its argument.
  out.stateful = statefulRows(config);
  return out;
}

// --- apply-known: write one registry-backed setting, validated ---
//
// `set` takes any dotted path and any JSON value, which is right for the
// stateful branches that compose their own writes. For the registry-backed
// arguments it is too loose: this script writes through `fs`, so the
// `validate-config.ts` PostToolUse hook never sees the write, and a typo'd enum
// or a mistyped path would land silently. `apply-known` takes the *argument
// name* the operator typed, so neither the path nor the value can be invented.

export interface ApplyResult {
  ok: boolean;
  /** Refusal token, and the human-readable detail behind it. */
  reason?: 'unknown_setting' | 'invalid_value';
  detail?: string;
  path?: string;
  value?: Json;
  /** The stored value the write replaced; absent when the key was unset. */
  previous?: Json;
  applies?: string;
}

export function coerce(setting: Setting, raw: string): { ok: true; value: Json } | { ok: false; message: string } {
  if ((raw === 'none' || raw === 'clear')) {
    if (!setting.nullable) return { ok: false, message: `${setting.arg} cannot be cleared` };
    return { ok: true, value: null };
  }
  // On a nullable row, "default" means "inherit Claude Code's default", not a
  // value: storing the literal string would send `--model default` on the next
  // `hermitd-start`. Only nullable rows — `permission_mode` has a real `default`.
  // An enum that lists `default` among its own values is the other exception:
  // `voice` persists the lowercase literal Claude Code's picker writes, so
  // swallowing it here would leave the style unset and the last rendered
  // `outputStyle` in place forever.
  const enumHasDefault = setting.kind === 'enum' && (setting.values ?? []).includes('default');
  if (setting.nullable && raw === 'default' && !enumHasDefault) return { ok: true, value: null };
  switch (setting.kind) {
    case 'boolean': {
      const truthy = ['true', 'yes', 'on', 'enable', 'enabled'];
      const falsy = ['false', 'no', 'off', 'disable', 'disabled'];
      const v = raw.toLowerCase();
      if (truthy.includes(v)) return { ok: true, value: true };
      if (falsy.includes(v)) return { ok: true, value: false };
      return { ok: false, message: `${setting.arg} expects on/off (got "${raw}")` };
    }
    case 'enum': {
      const values = setting.values ?? [];
      if (!values.includes(raw)) {
        return { ok: false, message: `${setting.arg}: "${raw}" not in [${values.join(', ')}]` };
      }
      return { ok: true, value: raw };
    }
    case 'int': {
      // A schema range starting at 0 makes 0 a value (an "off" switch); otherwise integers start at 1.
      const spec = specAt(setting.path);
      const min = (spec?.kind === 'number' ? spec.range?.[0] : undefined) ?? 1;
      const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
      if (!(n >= min)) return { ok: false, message: `${setting.arg} expects an integer of at least ${min} (got "${raw}")` };
      return { ok: true, value: n };
    }
    default:
      // Free-text rows store the operator's value verbatim, so refuse an empty one
      // here — this is the point of the write. Clearing goes through none/clear above
      // (nullable rows only); an empty string is not a value any string row wants.
      if (raw.trim() === '') return { ok: false, message: `${setting.arg} expects a non-empty value` };
      return { ok: true, value: raw };
  }
}

const unknownSetting = (arg: string): string => `unknown setting "${arg}": see the scalar arguments in /hermit-settings`;

/** What `describe <arg>` prints: the row to compose a question from, and what is stored now. */
export function describeKnown(raw: Json, arg: string): Json {
  const setting = byArg(arg);
  if (!setting) return { status: 'none', reason: 'unknown_setting', detail: unknownSetting(arg) };
  return {
    label: setting.label, hint: setting.hint, kind: setting.kind,
    ...(setting.values ? { values: setting.values } : {}), ...(setting.nullable ? { nullable: true } : {}),
    value: getPath(settleConfig(raw), setting.path), ...sourceOf(raw, setting.path), applies: setting.applies ?? 'immediately',
  };
}

export function applyKnown(config: Json, arg: string, raw: string): ApplyResult {
  const setting = byArg(arg);
  if (!setting) return { ok: false, reason: 'unknown_setting', detail: unknownSetting(arg) };
  const coerced = coerce(setting, raw);
  if (!coerced.ok) return { ok: false, reason: 'invalid_value', detail: coerced.message };
  const previous = getPath(config, setting.path);
  const enabling = coerced.value === true && previous !== true;
  setPath(config, setting.path, coerced.value);
  const result: ApplyResult = { ok: true, path: setting.path, value: coerced.value, previous, applies: setting.applies ?? 'immediately' };
  if (enabling && setting.path === 'chrome') {
    result.applies += ". Warning: Claude in Chrome uses the operator's signed-in browser.";
  }
  return result;
}

// --- Write verbs: one step shared by the CLI and the settings gate ---

/** The verbs that write the config file. */
export const WRITE_VERBS: ReadonlySet<string> = new Set(['set', 'append', 'unset', 'toggle', 'apply-known', 'migrate', 'channel-register', 'access-setup']);

/** Write verbs that take a value after their target. */
export const TAKES_VALUE: ReadonlySet<string> = new Set(['set', 'append', 'apply-known', 'channel-register']);

/**
 * What a write verb decided. `stop` ends the command with that reply and writes
 * nothing. Otherwise `write` says whether the config changed enough to persist,
 * `reply` is printed when it has keys, and `afterPersist` runs after the write.
 */
export type EditOutcome =
  | { stop: Json }
  | { write: boolean; reply?: Json; afterPersist?: () => void; actor?: string };

/**
 * Apply one write verb to `config` in place. A refusal throws an Error whose
 * message is the CLI's error token. No file is touched: the settings gate runs
 * this on a copy to see what a command would change.
 */
export function applyEdit(config: Json, op: string, args: string[], hermitDir: string): EditOutcome {
  switch (op) {
    case 'migrate': {
      const migration = Object.hasOwn(migrations, args[0]) ? migrations[args[0]] : undefined;
      if (!migration || (!migration.takesArgs && args.length !== 1)) throw new Error('unsupported_migration');
      const prior = JSON.stringify(config);
      let report: Report | void;
      try {
        report = migration.run(config, { args: args.slice(1), hermitDir });
      } catch (err) {
        throw new Error(`migration_conflict:${(err as Error).message}`);
      }
      return {
        write: prior !== JSON.stringify(config),
        reply: report || undefined,
        afterPersist: report && migration.afterPersist ? () => migration.afterPersist!(hermitDir, report) : undefined,
        actor: `settings-migrate:${args[0]}`,
      };
    }

    case 'apply-known': {
      const [arg, value] = args;
      if (!arg || value === undefined) throw new Error('usage');
      const result = applyKnown(config, arg, value);
      if (!result.ok) return { stop: { status: 'refused', reason: result.reason, detail: result.detail } };
      return { write: true, reply: { path: result.path, value: result.value, previous: result.previous, applies: result.applies } };
    }

    case 'channel-register': {
      const [key, raw] = args;
      if (args.length !== 2 || !key || !/^[A-Za-z0-9_-]+$/.test(key)
        || ['primary', '__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('invalid_channel_key');
      const prior = JSON.stringify(config);
      const payload = parseValue(raw);
      const allowed = ['plugin', 'marketplace', 'attributes', 'send_script', 'format', 'state_dir', 'members_only', 'docker_source'];
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid_registration');
      if (Object.keys(payload).some(field => !allowed.includes(field))) throw new Error('unknown_registration_field');
      // The connector's older setup guide still sends `members_only`; it decides nothing.
      const { docker_source: dockerSource, members_only: _, ...fields } = payload;
      if (Object.hasOwn(payload, 'docker_source')
        && (typeof dockerSource !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(dockerSource))) throw new Error('invalid_docker_source');
      const existing = getPath(config, `channels.${key}`);
      if (existing !== undefined && (!existing || typeof existing !== 'object' || Array.isArray(existing))) throw new Error('invalid_channel_entry');
      const merged = { ...existing, ...fields };
      for (const [field, value] of Object.entries({ enabled: true, state_dir: `.claude.local/channels/${key}` })) {
        if (!Object.hasOwn(merged, field)) merged[field] = value;
      }
      setPath(config, `channels.${key}`, merged);
      if (dockerSource !== undefined) {
        const plugin = merged.plugin ?? key;
        const entries = getPath(config, 'docker.recommended_plugins');
        if (entries !== undefined && !Array.isArray(entries)) throw new Error('invalid_boot_entries');
        if (!entries?.some((entry: Json) => entry?.plugin === plugin && entry?.marketplace === dockerSource)) {
          setPath(config, 'docker.recommended_plugins', [...(entries ?? []), { plugin, marketplace: dockerSource, scope: 'local', enabled: true }]);
        }
      }
      if (prior === JSON.stringify(config)) return { stop: { status: 'unchanged' } };
      return { write: true };
    }

    case 'access-setup': {
      const [verb, ...rest] = args;
      const proposal = rest.pop();
      const reuse = flagValue(rest, '--reuse')?.split(',') ?? [];
      const digest = verb === 'apply' ? rest[0] : undefined;
      if (proposal === undefined || (verb === 'preview' ? rest.length > 0
        : verb !== 'apply' || !digest || digest.startsWith('-') || rest.length !== (reuse.length ? 3 : 1))) throw new Error('usage');
      const result = accessSetup(hermitDir, config, { verb, digest, reuse, proposal });
      return 'stop' in result ? result : { write: true, reply: result.reply };
    }

    case 'set': {
      const dotted = args[0];
      if (!dotted || args.length < 2) throw new Error('usage');
      setPath(config, dotted, parseValue(args[1]));
      return { write: true };
    }

    case 'append': {
      const dotted = args[0];
      if (!dotted || args.length < 2) throw new Error('usage');
      // An unwritten list starts from its TABLE default, so appending keeps the shipped entries.
      const spec = specAt(dotted);
      const current = getPath(config, dotted) ?? (spec?.kind === 'array' && spec.def ? [...spec.def] : undefined);
      if (current !== undefined && !Array.isArray(current)) throw new Error(`not_an_array:${dotted}`);
      const value = parseValue(args[1]);
      if (typeof value?.id === 'string' && current?.some((entry: Json) => entry?.id === value.id)) {
        throw new Error(`duplicate_id:${value.id}`);
      }
      setPath(config, dotted, [...(current ?? []), value]);
      return { write: true };
    }

    case 'unset': {
      const dotted = args[0];
      if (!dotted) throw new Error('usage');
      if (!unsetPath(config, dotted)) return { stop: { status: 'none', reason: 'not_set' } };
      return { write: true };
    }

    case 'toggle': {
      const dotted = args[0];
      if (!dotted) throw new Error('usage');
      togglePath(config, dotted);
      return { write: true };
    }

    default:
      throw new Error(`unknown_op:${op}`);
  }
}

// --- CLI dispatch ---

const USAGE: Record<string, string> = {
  get: 'settings-edit <config-file> get [dotted.path]   value at path, whole config if omitted',
  set: "settings-edit <config-file> set <dotted.path> '<value>' | --value-stdin   set a leaf, creating parents",
  append: "settings-edit <config-file> append <dotted.path> '<value>' | --value-stdin   append to an array, creating it",
  unset: 'settings-edit <config-file> unset <dotted.path>   delete a leaf, parents stay',
  toggle: 'settings-edit <config-file> toggle <dotted.path>   flip a boolean, absent flips its default (true when it has none)',
  'channel-register': "settings-edit <config-file> channel-register <key> '<json>'   merge channel fields and optional Docker boot entry",
  'access-setup': "settings-edit <config-file> access-setup preview | apply <digest> [--reuse <name,name>]   groups, grants, routes and send changed together, as JSON on stdin",
  show: 'settings-edit <config-file> show   settings summary from live values',
  describe: 'settings-edit <config-file> describe <arg>   one registry-backed setting and its stored value',
  'apply-known': "settings-edit <config-file> apply-known <arg> '<value>'   write one registry-backed setting, validated",
  migrate: 'settings-edit <config-file> migrate <migration> [args]   run a versioned config migration',
  history: 'settings-edit <config-file> history [dotted.path] [--limit N]   recent audited changes, newest last',
  'record-file': 'settings-edit <config-file> record-file HEARTBEAT.md   record the checklist fingerprint',
};

if (import.meta.main) {
  const [, , fileArg, op, ...rest] = process.argv;
  // A known op refuses with its own line; anything else gets the op names and a pointer to --help.
  const usageFor = (name?: string) => (name && Object.hasOwn(USAGE, name) ? [USAGE[name]]
    : [`settings-edit <config-file> ${Object.keys(USAGE).join('|')} [args...]`, 'settings-edit --help   every operation\'s syntax']);

  // Help reads nothing, so it works without a config file. A dotted path never starts with `-`,
  // and a value is never checked, so `set <path> -h` still writes `-h`.
  if (isHelp(fileArg) || isHelp(op)) { printUsage(Object.values(USAGE)); process.exit(0); }
  if (isHelp(rest[0])) { printUsage(Object.hasOwn(USAGE, op) ? [USAGE[op]] : Object.values(USAGE)); process.exit(0); }
  if (!fileArg || !op) emitJson({ error: 'usage', usage: usageFor() });

  // The state dir is the config's own directory (.hermit/), where the
  // audit ledger lives under state/. Pinned to this project: the script runs under a
  // whole-script grant (docs/security.md § Script Argument Trust).
  const stateDir = pinStateDirOrExit(path.dirname(path.resolve(fileArg)));
  const targetFile = path.join(stateDir, path.basename(fileArg));

  // `history` reads the ledger, never the config — and it runs BEFORE the strict
  // read below on purpose. A config someone corrupted is exactly when the operator
  // needs to ask who last touched it, and readTargetJson would exit(1) first.
  if (op === 'history') {
    const limitArg = flagValue(rest, '--limit') ?? flagEq(rest, 'limit');
    const limit = limitArg !== undefined ? Number(limitArg) || 20 : 20;
    // Positional arg excludes every `--flag` and, for the two-token `--limit N`
    // form, the value token right after it — otherwise the limit's number reads
    // as the dotted path.
    const dotted = rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--limit');
    // An absent `old` is a key that was unset before; an absent `new`, one removed.
    // Id-keyed array edits carry `diff` (ids and field names) instead of values.
    const rows = readHistory(stateDir, dotted, limit)
      .map(({ ts, path: p, actor, old, new: next, diff }) => (diff ? { ts, path: p, actor, diff } : { ts, path: p, actor, old, new: next }));
    emitJson({ rows });
  }

  // Same reason as history: a malformed config.json must not block this.
  if (op === 'record-file') {
    const name = rest[0];
    if (name !== 'HEARTBEAT.md') exitError('unsupported_file');
    const filePath = path.join(stateDir, name);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      exitError('not_found');
    }
    const trimmed = content.endsWith('\n') ? content.slice(0, -1) : content;
    const lineCount = trimmed.split('\n').length;
    const current = `${sha256(content).slice(0, 12)} (${lineCount} lines)`;
    const previous = readHistory(stateDir, 'HEARTBEAT.md', 1).at(-1)?.new;
    auditConfigChange(
      stateDir,
      { 'HEARTBEAT.md': previous },
      { 'HEARTBEAT.md': current },
      'heartbeat-edit',
      'HEARTBEAT.md',
    );
    emitJson({ status: previous === current ? 'unchanged' : 'recorded', fingerprint: current });
  }

  /** A write's receipt: `OK`, or its validation warnings. */
  const done = (warnings: string[]): never => (warnings.length ? emitJson({ warnings }) : emit('OK'));

  switch (op) {
    case 'get': {
      // No path prints the file as written; a path prints its effective value.
      const raw = readTargetJson(targetFile);
      const value = rest[0] ? getPath(settleConfig(raw), rest[0]) : raw;
      emitJson(value === undefined ? { status: 'none', reason: 'not_set' } : { value, ...sourceOf(raw, rest[0]) });
      break;
    }

    case 'show': {
      emitJson(showData(readTargetJson(targetFile), targetFile));
      break;
    }

    case 'describe': {
      if (rest.length !== 1) emitJson({ error: 'usage', usage: usageFor(op) });
      emitJson(describeKnown(readTargetJson(targetFile), rest[0]));
      break;
    }

    default: {
      // A setting change never creates the config: hatch does.
      if (WRITE_VERBS.has(op) && !fs.existsSync(targetFile)) emitJson(NO_CONFIG);
      if ((op === 'set' || op === 'append') && rest[1] === '--value-stdin') {
        // A TTY would block until Ctrl-D, and an empty stdin means the value was never piped.
        rest[1] = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
        if (rest[1] === '') emitJson({ error: 'usage', usage: usageFor(op) });
      }
      if (op === 'access-setup') {
        const proposal = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8').trim();
        if (proposal === '') emitJson({ error: 'usage', usage: usageFor(op) });
        rest.push(proposal);
      }
      let outcome!: EditOutcome;
      let warnings: string[];
      let after: Json;
      const listsBefore: Record<string, string | undefined> = {};
      let watchesBefore: Json[] = [];
      try {
        const toLabAccess = op === 'migrate' && rest[0] === 'lab-access';
        if (toLabAccess) await prepareAccessUpgrade(stateDir);
        if (op === 'migrate' && rest[0] === 'one-behavior') prepareOneBehavior(stateDir);
        if (op === 'migrate' && rest[0] === 'ask-rules') {
          // Loaded here only: the settings gate imports this module on every tool call.
          const { prepareAskRules } = await import('./lib/ask-rules-migrate');
          prepareAskRules(stateDir, path.join(stateDir, HOST_COMMANDS_RECORD));
        }
        const { newErrors, newWarnings } = persistConfig({
          hermitDir: stateDir,
          actor: 'settings-edit',
          allowEmpty: true,
          writesAccessMark: toLabAccess,
          mutate(before, exists) {
            const config = exists ? before : {};
            // A new file forgives the missing keys already reported against {}.
            const priorErrors = validate(config).errors;
            // applyEdit changes the config in place, so keep the sender lists from before it.
            for (const [name, entry] of Object.entries<Json>(config.channels ?? {})) listsBefore[name] = JSON.stringify(entry?.allowed_users);
            watchesBefore = structuredClone(Array.isArray(config.monitors) ? config.monitors : []);
            outcome = applyEdit(config, op, rest, stateDir);
            if ('stop' in outcome || !outcome.write) return null;
            if (op === 'migrate' && rest[0] === 'browser-access' && outcome.reply?.unmatched) {
              // Keep the owner notice across a crash between config replacement and verification.
              const report = path.join(stateDir, 'state', 'browser-access-upgrade.json');
              fs.mkdirSync(path.dirname(report), { recursive: true });
              fs.writeFileSync(report, JSON.stringify(outcome.reply.unmatched), { mode: 0o600 });
            }
            after = config;
            // Removing a list entry moves the later ones up, so an error they already had names a new position.
            const list = op === 'unset' ? rest[0].match(/^(.+)\.\d+$/)?.[1] : undefined;
            if (list && Array.isArray(getPath(config, list))) {
              priorErrors.push(...validate(config).errors.filter(e => e.startsWith(`${list}[`) || e.startsWith(`${list}.`)));
            }
            return {
              after: config,
              actor: outcome.actor,
              priorErrors,
            };
          },
        });
        if (newErrors.length > 0) emitJson({ error: 'invalid_config', errors: newErrors });
        warnings = newWarnings.map(w => safeForLLM(w));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith('config_json_invalid:')) exitError('invalid_json');
        if (message === 'usage' || message.startsWith('unknown_op:')) emitJson({ error: message, usage: usageFor(op) });
        failJson(error);
        process.exit();
      }
      if ('stop' in outcome) emitJson(outcome.stop);
      outcome.afterPersist?.();
      if (outcome.reply && Object.keys(outcome.reply).length) emitJson({ ...outcome.reply, ...(warnings.length ? { warnings } : {}) });
      // An empty list shuts everyone out whatever the plugin allows.
      const relisted = Object.entries<Json>(after?.channels ?? {}).filter(([name, entry]) => isPlainObject(entry)
        && entry.allowed_users?.length !== 0 && (JSON.stringify(entry.allowed_users) !== listsBefore[name] || rest[0]?.startsWith(`channels.${name}.allowed_users`)));
      if (relisted.length) {
        // Loaded here only: the settings gate imports this module on every tool call.
        const { pluginAccessNote } = await import('./channel-access');
        for (const [name, entry] of relisted) {
          const unmanaged = pluginAccessNote(stateDir, name, entry);
          if (unmanaged) emitJson({ status: 'saved', ...unmanaged, ...(warnings.length ? { warnings } : {}) });
        }
      }
      if (/^monitors(?:\.|$)/.test(rest[0] ?? '')) {
        // Loaded here only, as above.
        const { reviewSavedWatches } = await import('./lib/watch-save');
        const held = await reviewSavedWatches(stateDir, after, watchesBefore);
        if (held.length) emitJson({ status: 'watch_held', held, ...(warnings.length ? { warnings } : {}) });
      }
      done(warnings);
    }
  }
}
