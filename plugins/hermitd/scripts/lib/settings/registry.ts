// The scalar/enum settings registry — one row per `/hermit-settings <argument>`
// that resolves to a single config.json leaf.
//
// It replaces two drifting copies: a ~45-line *example* settings dump in
// hermit-settings/SKILL.md whose field list went stale every release, and the
// per-argument prose that spelled out each dotted path by hand. `show` renders
// live values from these rows, and `describe <arg>` prints the
// row the skill composes its question from, so a new setting is one entry here
// plus its name in the skill's list of scalar arguments.
//
// Deliberately NOT in here: the arguments whose work is not "write one leaf" —
// `channels`, `routines`, `env`, `compact`, `docker`, `scheduled-checks` (session checks),
// `brief`, `heartbeat`, `watchdog`, `browser-chrome-args` (arrays, key deletes, multi-field wizards),
// and `quality-gate` (a bounded ask with a channel
// re-entry path). Those keep their prose in the skill. `language` has a row
// because `show` must render it, but the skill keeps its prose too — changing it
// retranslates `state/artifact-strings.json` and `state/messages.json`, which no
// table can express.

import { PERMISSION_MODE } from './enums';
import { specAt } from '../config-read';

export type Kind = 'string' | 'boolean' | 'enum' | 'int';

export interface Setting {
  /** The `/hermit-settings <arg>` token. */
  arg: string;
  /** Dotted path into config.json. */
  path: string;
  kind: Kind;
  /** Allowed values for `kind: 'enum'`. */
  values?: readonly string[];
  /** Whether 'none'/'clear' is meaningful (maps to null): the default is unset, or the row says so.
   *  Narrower than the table's `nullable`, where null can also mean off. */
  nullable?: boolean;
  group: 'Identity' | 'Operational' | 'Artifacts';
  label: string;
  /** One line telling the operator what they're choosing. */
  hint: string;
  /** When the change takes effect, if not immediately. */
  applies?: string;
  /** Rendered by `show` but not a plain scalar argument in the skill (side effects, or read-only). */
  tableExempt?: boolean;
}

type SettingRow = Omit<Setting, 'kind' | 'values' | 'nullable'> & { values?: readonly string[]; nullable?: boolean };

const ROWS: readonly SettingRow[] = [
  { arg: 'name', path: 'agent_name', group: 'Identity',
    label: 'Agent name', hint: "any string, or 'none' to clear" },
  { arg: 'language', path: 'language', group: 'Identity',
    label: 'Language', hint: 'locale code (en, pt, es, fr)', tableExempt: true,
    applies: 'also regenerates the artifact chrome translation table' },
  { arg: 'timezone', path: 'timezone', group: 'Identity',
    label: 'Timezone', hint: 'scheduler-usable zone (UTC, Europe/Lisbon, America/New_York)',
    applies: 'immediately; run `/hermitd:hermit-routines load` after success' },
  { arg: 'escalation', path: 'escalation', group: 'Identity',
    label: 'Escalation', hint: 'how much it acts without asking' },
  // `custom` needs voice.prose written first and renders a file, so the skill keeps
  // its own branch — but the row is real: `show` renders it, and `apply-known voice
  // <style>` is how the branch writes a built-in.
  { arg: 'voice', path: 'voice.style',
    group: 'Identity', label: 'Voice', hint: 'how it talks to you', tableExempt: true,
    applies: 'next session (a terminal run renders it now; boot renders it otherwise)' },

  { arg: 'remote', path: 'remote', group: 'Operational',
    label: 'Remote control', hint: 'connect from claude.ai/code or phone',
    applies: 'next hermitd-start' },
  { arg: 'chrome', path: 'chrome', group: 'Operational',
    label: 'Claude in Chrome', hint: "use the operator's signed-in browser",
    applies: 'next hermitd-start' },
  { arg: 'browser', path: 'browser.enabled', group: 'Operational',
    label: 'Managed browser', hint: 'enable the hermit’s own browser',
    applies: 'next hermitd restart (Docker: next hermitd update)' },
  { arg: 'browser-default', path: 'browser.default', group: 'Operational',
    label: 'Default browser', hint: 'agent-browser or chrome (requires chrome enabled)' },
  { arg: 'browser-use-when-fetch-fails', path: 'browser.use_when_fetch_fails', group: 'Operational',
    label: 'Browser when a fetch fails', hint: 'open a page the agent could not fetch in its browser; off reports the block and offers the browser instead' },
  { arg: 'browser-inactivity-timeout', path: 'browser.inactivity_timeout', group: 'Operational',
    label: 'Browser inactivity timeout', hint: 'seconds before an unused signed-in browser closes; 0 turns it off',
    applies: 'within a minute' },
  { arg: 'browser-viewport', path: 'browser.viewport', group: 'Operational',
    label: 'Browser page size', hint: "page size for the agent's signed-in browser as WIDTHxHEIGHT, such as 1280x900, or 'none' for phone width; Take over still shows phone width",
    applies: "next command in the agent's browser" },
  { arg: 'browser-temporary-links', path: 'browser.temporary_links', group: 'Operational',
    label: 'Temporary Take over links', hint: 'send browser admins a private link through Cloudflare that opens the signed-in browser with nothing to install (research preview); off closes any open link',
    applies: 'next sign-in request; on Docker with the network guard, after the next hermitd restart' },
  { arg: 'browser-link-url', path: 'browser.link_url', group: 'Operational',
    label: 'Take over link address', hint: "your own public https address for Take over links, such as https://agent.example.com, or 'none' (research preview)",
    applies: 'after hermitd run browser-host on the host' },
  { arg: 'browser-saved-logins', path: 'browser.saved_logins', group: 'Operational',
    label: 'Browser saved logins', hint: 'off stops the agent from saving or using saved logins; existing saved logins stay on disk until deleted',
    applies: "next start of the agent's browser" },
  { arg: 'browser-software-webgl', path: 'browser.software_webgl', group: 'Operational',
    label: 'Browser software WebGL', hint: 'render WebGL in software when no GPU is usable; off leaves WebGL sites broken on GPU-less machines',
    applies: "next start of the agent's browser" },
  { arg: 'browser-executable-path', path: 'browser.executable_path', group: 'Operational',
    label: 'Browser binary', hint: "absolute path or command name of a Chromium-based browser for the agent's browser, or 'none' for the one browser.chrome chooses",
    applies: "next start of the agent's browser" },
  { arg: 'browser-chrome', path: 'browser.chrome', group: 'Operational',
    label: 'Browser Chrome build', hint: 'chrome (stable Google Chrome, research preview) or chrome-for-testing (the pinned build)',
    applies: "next start of the agent's browser; on Docker, the next hermitd update" },
  { arg: 'browser-engine', path: 'browser.engine', group: 'Operational',
    label: 'Browser engine', hint: "engine for anonymous --session browsers; anything but chrome launches without the agent's Chrome flags and loses the metadata-address block",
    applies: 'next anonymous browser session' },
  { arg: 'browser-engine-path', path: 'browser.engine_path', group: 'Operational',
    label: 'Browser engine binary', hint: "absolute path or command name of the firefox, lightpanda or obscura binary, or 'none' to let agent-browser look for it",
    applies: 'next anonymous browser session' },
  { arg: 'browser-default-args', path: 'browser.default_args', group: 'Operational',
    label: 'Browser default flags', hint: "off drops the agent's anti-detection, WebGL and matched user-agent flags; the metadata-address block stays",
    applies: "next start of the agent's browser" },
  { arg: 'transcription', path: 'transcription.enabled', group: 'Operational',
    label: 'Voice-note transcription', hint: 'transcribe inbound voice notes',
    applies: 'next voice note (Docker image: next hermitd update)' },
  { arg: 'transcription-echo', path: 'transcription.echo', group: 'Operational',
    label: 'Transcript echo', hint: 'echo transcripts in the same chat',
    applies: 'next voice note' },
  { arg: 'auth-mode', path: 'auth_mode',
    group: 'Operational', label: 'Auth method',
    hint: "login (claude.ai sign-in, renew ~monthly) or token (long-lived, renew yearly)",
    applies: 'run /relogin to sign in with the new method' },
  { arg: 'model', path: 'model', nullable: true, group: 'Operational',
    label: 'Model', hint: "model name passed straight to --model, or 'none' for the Claude Code default",
    applies: 'next hermitd-start' },
  { arg: 'delegation-model', path: 'delegation.model', group: 'Operational',
    label: 'Delegation model', hint: "model for work handed to background helpers and task workers, or 'none' for the built-in default",
    applies: 'next helper or worker dispatch' },
  { arg: 'delegation-effort', path: 'delegation.effort', group: 'Operational',
    label: 'Delegation effort', hint: "effort for work handed to background helpers and task workers, or 'none' for the built-in default",
    applies: 'next helper or worker dispatch' },
  { arg: 'boot-skill', path: 'boot_skill', group: 'Operational',
    label: 'Boot skill', hint: "operator-selected replacement startup skill; core startup does not run first; 'none' restores /hermitd:resident-start",
    applies: 'next hermitd-start' },
  { arg: 'permissions', path: 'permission_mode', values: PERMISSION_MODE,
    group: 'Operational', label: 'Permission mode', hint: 'how much Claude Code asks before acting',
    applies: 'next hermitd-start (Docker, to or from bypassPermissions: hermitd restart --build). On a host, bypassPermissions also needs a person to run `hermitd restart` once in a terminal there and accept it; until then the agent starts in auto mode' },
  { arg: 'push-notifications', path: 'push_notifications', group: 'Operational',
    label: 'Push notifications', hint: 'doorbell when no channel is reachable' },
  { arg: 'unattended-prompts', path: 'unattended_prompts', group: 'Operational',
    label: 'Unattended prompts', hint: "'deny' refuses what would open a permission prompt; also ends chat approval through the relay",
    applies: 'next hermitd-start' },
  { arg: 'prompt-waiting-notice', path: 'notices.prompt_waiting', group: 'Operational',
    label: 'Prompt waiting notice', hint: 'one chat notice when a permission prompt waits unanswered' },
  { arg: 'quality-gate', path: 'quality_gate.tier',
    group: 'Operational', label: 'Quality gate', hint: 'cleanup pass after an accepted-proposal build',
    tableExempt: true },
  { arg: 'skills-learning', path: 'skills.learning', group: 'Operational',
    label: 'Skill learning', hint: 'review reusable procedures at task close' },
  { arg: 'skills-notify', path: 'skills.notify', group: 'Operational',
    label: 'Skill notifications', hint: 'off, on, or verbose close replies' },
  { arg: 'reflection', path: 'reflection.graduation_min_sessions', group: 'Operational',
    label: 'Graduation threshold', hint: 'distinct sessions before a pattern becomes a proposal candidate',
    applies: 'next reflect run' },

  { arg: 'artifact-dashboard', path: 'artifacts.dashboard', group: 'Artifacts',
    label: 'Dashboard page', hint: 'status, proposal queue, weekly evolution; always a link',
    applies: 'next hermitd-start' },
  { arg: 'page-delivery', path: 'artifacts.delivery', group: 'Artifacts',
    label: 'Requested pages', hint: 'file: attach it in the chat and publish nothing; link: publish it and send the link',
    applies: 'next hermitd-start' },
  { arg: 'artifact-backend', path: 'artifacts.backend', group: 'Artifacts',
    label: 'Artifact backend', hint: "'claude', or the name of a connected MCP artifact server",
    applies: 'next hermitd-start' },
];

export const SETTINGS: readonly Setting[] = ROWS.map(row => {
  const spec = specAt(row.path);
  if (!spec || !['string', 'boolean', 'number'].includes(spec.kind)) {
    throw new Error(`Setting ${row.arg} must name a scalar config table leaf: ${row.path}`);
  }
  const values = row.values ?? (spec.kind === 'string' ? spec.enum : undefined);
  const kind: Kind = values ? 'enum' : spec.kind === 'number' ? 'int' : spec.kind as 'string' | 'boolean';
  return { ...row, kind, values, nullable: row.nullable ?? ('def' in spec && spec.def === null) };
});

/** Read-only rows `show` renders but no argument sets. */
export const READ_ONLY: ReadonlyArray<{ path: string; group: Setting['group']; label: string }> = [
  { path: 'auto_session', group: 'Operational', label: 'Auto session' },
  { path: 'tmux_session_name', group: 'Operational', label: 'tmux name' },
];

export function byArg(arg: string): Setting | undefined {
  return SETTINGS.find(s => s.arg === arg);
}

/** The rows the skill's scalar-argument shape is allowed to drive. */
export function tableSettings(): Setting[] {
  return SETTINGS.filter(s => !s.tableExempt);
}
