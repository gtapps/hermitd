// Operator-facing message catalog for script-owned channel sends.
//
// Every deterministic (non-model) sender composes its operator prose here. `EN`
// is the only shipped language: flat keys, `{placeholder}` tokens for anything
// code fills in. Other languages are written once by the model into
// `state/messages.json` (hatch, `hermit-settings language`, `hermit-evolve`) via
// the `messages.ts` CLI, and read here with plain file IO, so a send never needs
// the model (the watchdog speaks while the model may be wedged).
//
// File shape: { language, locale, strings: { key: { text, en_hash } }, overrides: { key: text } }.
//   strings   model-owned translations; an entry counts only while its en_hash
//             matches the shipped English and `language` matches config.language.
//   overrides operator-owned wording; never regenerated, used in any language.
// Per key: a valid override, else a valid translation, else English. "Valid" means
// the exact English placeholder set, so a bad entry can't drop a value or a
// locked token (`{keyword}` is the literal the mint ack matcher looks for).

import path from 'node:path';
import { sha256 } from './hash';
import { readJson } from './cli';

export const EN = {
  command_desc_pause: 'Pause the agent',
  command_desc_stop: 'Pause the agent',
  command_desc_resume: 'Resume the agent',
  command_desc_release: 'Return browser control to the agent',
  command_desc_snooze: 'Snooze the agent',
  command_desc_cancel: 'Cancel the active main turn across chats',
  command_desc_status: 'Show the agent status',
  command_desc_scheduled: 'List scheduled work',
  command_desc_help: 'List available commands',
  command_desc_mute: 'Mute this conversation',
  command_desc_unmute: 'Unmute this conversation',
  command_desc_restart: 'Restart this conversation',
  command_desc_clear: 'Clear the current context',
  command_desc_compact: 'Compact the current context',
  command_desc_model: 'Change the model',
  command_desc_effort: 'Set reasoning effort',
  command_desc_advisor: 'Configure the advisor',
  'command_desc_permission-mode': 'Change the permission mode',
  command_desc_doctor: 'Check the agent setup',
  command_desc_checkup: 'Check the agent setup',
  'command_desc_reload-plugins': 'Reload plugins',
  command_desc_mcp: 'Sign in to, reconnect, enable or disable an MCP server',
  command_desc_context: 'Show context usage',
  mcp_usage: 'Usage: !mcp reconnect <server>, !mcp enable <server>, !mcp disable <server> or !mcp login <server>.',
  mcp_login_link: 'Sign in to {server} with the account the agent should use. Everyone who may use the agent then works through it.\n{url}\n\nAt the end the page may fail to load. That is expected: copy its whole address and paste it here within {minutes} minutes. Only you can, and the agent does not see it.',
  mcp_login_busy: 'Another sign-in is waiting. Try again when it is done, in a few minutes.',
  mcp_login_no_sender: 'No sign-in was started: the link can only be sent straight to a chat, and this one has no way to do that. Sign in at the agent\'s terminal with /mcp.',
  mcp_login_not_needed: 'No sign-in was started for {server}: {status}',
  mcp_login_ended: 'The sign-in to {server} was not finished. Ask for it again to start over.',
  mcp_login_done: 'You are signed in to {server}. The agent can use it after its next restart.',
  mcp_login_no_match: 'This address fits no sign-in that is waiting for you here, so it was not used. Ask for a new sign-in if you still need one.',
  mcp_channel_gate: '"{server}" carries a chat channel this agent uses, so it stays on. Turning it off from chat could cut the chat that turns it back on. To allow it, set `channel_mcp_gate: false`.',
  command_result_truncated: 'The rest of this result was cut.',
  task_report_truncated: 'The rest of this report is on the task.',
  question_waiting: 'This is waiting for an answer from the people who run this agent.',
  question_elsewhere: 'An answer here does not count. This is answered on the agent\'s host, or in the chat chosen for these questions if there is one.',
  host_questions_header: 'Questions waiting for you here. No chat was asked:',
  host_questions_row: '{id} ({age}): {question} [{choices}]',
  host_questions_more: 'and {n} more: run {command} in a terminal.',
  host_questions_answer: 'Answer in the agent\'s session with {command}, then the id and the word or number shown.',
  transcript_echo: '🎙️ "{text}"',
  dream_flagged: 'Last night\'s memory tidy failed a safety check. The changes are still in place; say "undo the dream" to revert them.',
  dream_behind: 'The nightly memory tidy is more than a week behind. To let it catch up, ask the agent to raise its nightly dream budget (`knowledge.dream_max_budget_usd`).',
  // Pause reason, fills {label} in the paused lines below.
  pause_reason_budget: 'a budget cap',
  pause_reason_watchdog: 'the watchdog',
  pause_reason_request: 'your request',

  // Status reply (lib/prompt-stages/channel-status-responder.ts)
  status_paused_until_resume: 'Paused ({label}) until you resume it.',
  status_paused_until_date: 'Paused ({label}) until {boundary}.',
  status_working_on: 'Working on {task} (opened {age}).',
  status_working: 'Working.',
  status_idle: 'Idle.',
  status_decisions_count: '{n} waiting on {decider}.',
  status_next_routine: 'Next routine: {hh}:{mm} ({id}).',
  status_all_quiet: 'All quiet — nothing in progress, nothing waiting.',
  status_waiting_header: 'Waiting on you:',
  status_waiting_confirm: '{task}: ready for review ({age})',
  status_waiting_answer: '{task}: answer the question ({age})',
  status_waiting_more: '+{n} more',

  // Scheduled work reply (lib/prompt-stages/channel-status-responder.ts)
  scheduled_empty: 'Nothing scheduled in this chat.',
  scheduled_count: 'Scheduled in this chat: {n}.',
  scheduled_routine: '• {id}: {schedule} ({timezone}); {state}',
  scheduled_watch: '• {id}: {description}; every {every}; {state}; check: {check}',
  scheduled_stream: '• {id}: {description}; {state}; command: {check}',
  scheduled_on: 'on',
  scheduled_off: 'off',
  scheduled_pending: "waiting for an admin's yes",

  // Spend cap line in the status reply (lib/spend-status.ts)
  spend_label_daily: 'Today',
  spend_label_weekly: 'This week',
  spend_label_monthly: 'This month',
  spend_cap_status: '{label}: {spend} of {cap} cap.',

  // Budget push (cost-tracker.ts), joined in code
  budget_period_daily: "today's",
  budget_period_weekly: "this week's",
  budget_period_monthly: "this month's",
  budget_clause: '{period} spend is ${spend} of your ${cap} cap ({pct}%)',
  budget_cap_reached_prefix: 'Budget cap reached — ',
  budget_also_approaching: '. Also approaching: ',
  budget_paused_until_suffix: ". I've paused until {boundary}",
  budget_heads_up_prefix: 'Heads up — ',
  budget_client_paused: "I've paused work until {boundary} to stay within the plan you set. I'll pick it back up then.",

  // Auto-mode denial (permission-denied-notify.ts), joined in code
  deny_base: 'Auto-mode denied: {tool}',
  deny_suppressed: ' (+{count} more in the previous 30 min)',
  deny_tail: '. Session continues; the agent will try another way. If it was intended, tell the agent in your usual chat.',

  // Token mint (setup-token-mint.ts)
  mint_ack_prompt:
    "My Claude login has expired, so I can't work until someone who may sign me in renews it. " +
    "Reply '{keyword}' here when you're at a browser and I'll send a one-time sign-in link.",
  mint_renew_prompt: "It's time to renew my Claude login. If you may sign me in, reply '{keyword}' here when you're at a browser and I'll send a one-time sign-in link.",
  mint_account_changed: 'I restart as a fresh conversation on the new account.',
  mint_helpers_stall: 'These helpers stop at their next message until someone answers their account prompt: {helpers}.',
  agent_offline: "I'm offline for now, until the people who run me sign me in again.",
  mint_open_link: 'Open this link to sign in, then send me the code it gives you:\n{url}',
  mint_failed: "That sign-in didn't complete. Nothing changed — we can try again whenever you're ready.",
  mint_signed_in: "You're signed back in. Nothing else to do — the next renewal is due {date}, and I'll ask you then.",
  mint_signed_in_undated: "You're signed back in. Nothing else to do — I'll ask you again when the next renewal is due.",
  mint_date_unknown: 'in about a year',

  // Start notice (hermitd-start.ts)
  start_bypass_unaccepted: 'Your agent is running in auto mode, not bypass mode: nobody has accepted bypass mode for it on this machine yet. To use bypass mode, run {command} in a terminal there and accept it.',

  // Watchdog lifecycle pushes (hermitd-watchdog.ts)
  watchdog_restart_resumed: 'Attempting to restart your agent at {time}: {cause}. Its conversation is restored where possible, but work in flight since the last save may not have carried over, so it will re-check its work before continuing.',
  watchdog_restart_fresh: 'Attempting to restart your agent at {time}: {cause}. It starts a fresh conversation, so work in flight since the last save is lost and it picks up from its saved work.',
  watchdog_start_failed: 'Your agent could not be started again ({time}). It keeps trying, but you will not get another message about this until it starts. To see why, run {command} in a terminal on the computer where it runs.',
  watchdog_cause_not_running: "it wasn't running",
  watchdog_cause_frozen: 'it had frozen',
  watchdog_cause_upgrade: 'it needs to finish an upgrade',
  watchdog_cause_rules: 'its approval rules changed',
  watchdog_cause_requested: 'a restart was requested',
  watchdog_wedge: "Your agent hasn't responded in a while — checking on it now ({time}). If it has to be restarted, work in flight may be lost.",
  watchdog_wedge_recovered: 'Your agent is responding again, nothing to do ({time}).',
  watchdog_paused_until_resume: 'Your agent is paused ({label}) until you resume it.',
  watchdog_paused_until_date: 'Your agent is paused ({label}) until {boundary}.',
  watchdog_stall_question: "Your agent is waiting on a question it can't ask over chat — open the terminal or Claude app to answer ({time}).",
  watchdog_stall_dialog: "Your agent has stopped at a question on the computer it runs on ({time}), and chat messages wait until someone answers it. Run {command} in a terminal there and answer what's on screen.",
  watchdog_startup_stalled: "Your agent has started but isn't ready yet ({time}). Claude Code may be waiting for an answer: run {command} in a terminal and answer what's on screen.",
  watchdog_stall_permission: 'The agent asked for permission to continue and is waiting for an answer ({time}). It will pick up where it left off once someone approves.',
  prompt_waiting_terminal: "The agent is waiting for permission to continue. If a chat shows the request, answer it there. If not, answer at the agent's terminal or in the Claude app, where the stop button also ends it.",
  cancel_done: 'Cancelled. The agent stopped what it was doing and will not resume it unless you ask.',
  cancel_idle: 'Nothing was running, so there was nothing to cancel.',
  cancel_failed: 'The cancel did not go through. Try again, or use the stop button in the Claude app.',
  watchdog_restart_dropped: 'Your agent was not restarted ({time}): it stayed busy, or its upgrade did not finish, for too long. Type {command} once it is idle to restart it.',
  watchdog_upgrade_restart_ineffective: 'Your agent restarted to finish an update, but it still starts on the older version ({time}). It will not restart for this again and keeps working as it is. To finish the update, run {command} on the computer where the agent runs.',
  watchdog_session_wedged: 'Your agent has stopped picking up its scheduled work — something on screen is holding it. Open the terminal or Claude app and clear whatever is waiting there ({time}).',
  watchdog_orphan: "Your agent's session ended but a process may still be running ({time}). If it keeps replying, stop it from the terminal: run {command} and kill that PID.",
  watchdog_lapsed_login: "Your Claude login has expired, so your agent can't do any work until you sign in again ({time}). {fix}",
  watchdog_lapsed_login_fix_docker: 'This one needs the machine it runs on: {login}, then {restart}.',
  watchdog_lapsed_login_fix_host: 'This one needs the machine it runs on: run {claude} in its project folder, type {login}, then restart it with {stop} and {start}.',
  watchdog_env_auth_failure: "Your agent's API credential is being rejected, so it can't do any work until that key is valid again ({time}). This isn't a sign-in you can renew from chat — check the key where you set it: it may have been revoked or rotated, or the account may be out of credit. I've left the session alone rather than restarting it, because a restart would lose the key entirely.",
  watchdog_usage_limit: "Your agent has reached Claude's usage limit for now ({time}). It will resume on its own at {reset}.",
  watchdog_usage_limit_no_reset: "Your agent has reached Claude's usage limit for now ({time}). It will resume on its own once the limit resets.",
  watchdog_api_unavailable: 'Your agent is affected by a temporary Claude service outage ({time}). It will resume on its own. {url}',

  // Host Docker lifecycle stopped for a terminal approval (approval-notice.ts)
  docker_approval_pending: 'A change to how your agent runs in Docker is waiting for your approval, so it was not applied. Run {approve} in a terminal on the machine the agent runs on.',

  // Deterministic shutdown gate (lib/prompt-stages/shutdown-gate.ts)
  shutdown_in_progress: "Shutting down — I'll be back once the restart completes.",

  // MCP elicitation relay (elicitation-gate.ts)
  elicitation_background_input: 'MCP server {server} requested input for a background job: "{message}". Restart the job to continue.',
  elicitation_sign_in: 'MCP server {server} requests sign-in at {host}: "{message}"\n{url}\nReply here once you have signed in.',
  elicitation_link_omitted: '[sign-in link omitted]',

  // Owned-chat parent fallback (lib/channel-send.ts)
  owned_chat_thread_unreachable: '(the original thread is no longer reachable)',
  owned_chat_unreachable: "{owner} can't post to its chat, so its messages are coming here.",
  owned_chat_unreachable_task: "A task can't post to its chat, so its messages are coming here.",

  // Reminder whose retries ended (later.ts)
  reminder_undelivered: 'A reminder due {due} could not be delivered to {chat} ({reason}). The agent has stopped trying. If it is still needed, ask for it again in a chat the agent can write to.',

  // Held routine (lib/routines/hold-notice.ts)
  routine_held: "{routine} is on hold: {why} It starts again by itself once that's fixed.",
  routine_held_generic: 'its check found something it needs fixed first.',
  routine_held_script_blocked: 'its check script {path} changed and the review did not approve the new version. Ask the agent to restore the last approved version, or to approve this one, which asks the operator.',
  routine_held_script_unreviewed: 'its check script {path} changed and has not been reviewed. A review is tried again within the hour while reviews are on. Ask the agent to restore the last approved version, or to approve this one, which asks the operator.',

  // Script review (lib/script-review.ts)
  script_reviewed: 'The script {path} changed. A review found it safe, so the agent runs the new version from now on. To undo, ask the agent to restore it.',
  send_script_blocked: 'The script {path} changed and the review did not approve it, so the agent keeps sending messages with the last approved version. Ask the agent to restore the file, or to approve the new version, which asks the operator.',
  chat_command_checking: '!{name} changed since it was last checked, so it is being checked before it runs. The answer follows here.',
  chat_command_blocked: '!{name} changed and the check did not approve it, so it does not run. Ask the agent to restore the last approved version.',
  chat_command_unreviewed: '!{name} changed and could not be checked, so it does not run now. Try again later, or ask the agent to restore the last approved version.',
  mod_reviewed: 'The mod {name} changed. A review found it safe, so the agent loads the new version from now on. To undo, ask the agent to restore it.',
  mod_blocked: 'The mod {name} changed and the review did not approve it, so it stays off. Ask the agent to restore the last approved version, or to install the new version again, which has it checked as it is saved.',
  mod_unreviewed: 'The mod {name} changed and could not be reviewed, so it stays off. A review is tried again at a later plugin reload while reviews are on. Ask the agent to restore the last approved version, or to install the new version again, which has it checked as it is saved.',
  send_script_unreviewed: 'The script {path} changed and could not be reviewed, so the agent keeps sending messages with the last approved version. A review is tried again within the hour while reviews are on. Ask the agent to restore the file, or to approve the new version, which asks the operator.',
} as const;

export type MessageKey = keyof typeof EN;
export type Vars = Record<string, string | number>;

/** Translator context for keys that are fragments of a longer message. Printed by
 *  `messages.ts scaffold`; never sent. */
export const NOTES: Partial<Record<MessageKey, string>> = {
  pause_reason_budget: 'Fills {label} in "Paused ({label}) until you resume it."',
  pause_reason_watchdog: 'Fills {label} in "Paused ({label}) until you resume it."',
  pause_reason_request: 'Fills {label} in "Paused ({label}) until you resume it."',
  status_working_on: '{age} is a locale-formatted relative time since the task was opened.',
  status_decisions_count: '{decider} is the authority for the pending decision: admin, requester, or chat.',
  status_waiting_confirm: 'Follows status_waiting_header; {age} is a locale-formatted relative time.',
  status_waiting_answer: 'Follows status_waiting_header; {age} is a locale-formatted relative time.',
  scheduled_count: 'Count only, for admitted senders without access to details; {n} includes routines and saved watches.',
  scheduled_routine: '{schedule} is the configured cron time, or cron expression when not a fixed time, in the agent timezone. {state} is scheduled_on or scheduled_off.',
  scheduled_watch: '{every} is a duration such as 5m. {state} is scheduled_on, scheduled_off or scheduled_pending. {check} is shell text; do not translate it.',
  scheduled_stream: 'A watch whose command streams events instead of polling on an interval. {state} is scheduled_on, scheduled_off or scheduled_pending. {check} is shell text; do not translate it.',
  scheduled_pending: 'A member requested this watch; an admin must say yes before it runs.',
  spend_label_daily: 'Fills {label} in spend_cap_status.',
  spend_label_weekly: 'Fills {label} in spend_cap_status.',
  spend_label_monthly: 'Fills {label} in spend_cap_status.',
  budget_period_daily: 'Fills {period} at the start of budget_clause.',
  budget_period_weekly: 'Fills {period} at the start of budget_clause.',
  budget_period_monthly: 'Fills {period} at the start of budget_clause.',
  budget_clause: 'Joined as: <cap_reached_prefix or heads_up_prefix><clause>[; <clause>][<also_approaching><clause>][<paused_until_suffix>].',
  budget_cap_reached_prefix: 'Starts a budget alert; budget_clause follows directly. Keep the trailing space.',
  budget_also_approaching: 'Between clauses of a budget alert. Keep the leading period and trailing space.',
  budget_paused_until_suffix: 'Ends a budget alert; a final period is added after it.',
  budget_heads_up_prefix: 'Starts a budget warning; budget_clause follows directly. Keep the trailing space.',
  deny_base: 'Joined as: <deny_base>[ — <reason>][<deny_suppressed>]<deny_tail>.',
  deny_suppressed: 'Follows deny_base. Keep the leading space.',
  deny_tail: 'Ends the denial notice. Keep the leading period.',
  mint_ack_prompt: '{keyword} is the literal word the operator must type back.',
  mint_renew_prompt: '{keyword} is the literal word the operator must type back.',
  mint_helpers_stall: '{helpers} is a list of names.',
  mint_date_unknown: 'Fills {date} in mint_signed_in when the exact date is unknown.',
  watchdog_cause_not_running: 'Fills {cause} in watchdog_restart_resumed and watchdog_restart_fresh.',
  watchdog_cause_frozen: 'Fills {cause} in watchdog_restart_resumed and watchdog_restart_fresh.',
  watchdog_cause_upgrade: 'Fills {cause} in watchdog_restart_resumed and watchdog_restart_fresh.',
  watchdog_cause_rules: 'Fills {cause} in watchdog_restart_resumed and watchdog_restart_fresh.',
  watchdog_cause_requested: 'Fills {cause} in watchdog_restart_resumed and watchdog_restart_fresh.',
  watchdog_lapsed_login_fix_docker: 'Fills {fix} at the end of watchdog_lapsed_login. The placeholders are commands.',
  watchdog_lapsed_login_fix_host: 'Fills {fix} at the end of watchdog_lapsed_login. The placeholders are commands.',
  watchdog_orphan: '{command} is a shell command.',
  watchdog_restart_dropped: '{command} is a slash command the operator types; do not translate it.',
  watchdog_upgrade_restart_ineffective: '{command} is a shell command; do not translate it.',
  docker_approval_pending: '{approve} is a shell command.',
  elicitation_background_input: '{server} is an MCP server name; do not translate it. {message} is the server\'s own text.',
  elicitation_link_omitted: 'Replaces a sign-in link inside the server\'s text in elicitation_background_input.',
  owned_chat_unreachable: '{owner} is the id of a routine or watch; do not translate it.',
  reminder_undelivered: '{due} is a formatted date, {chat} is a chat id or a config key and {reason} is an error code; do not translate them.',
  routine_held: '{routine} is the routine id; do not translate it. {why} is the operator\'s own note, or routine_held_generic.',
  routine_held_generic: 'Fills {why} in routine_held when the operator wrote no note for this reason.',
  routine_held_script_blocked: 'Fills {why} in routine_held. {path} is a file path; do not translate it.',
  routine_held_script_unreviewed: 'Fills {why} in routine_held. {path} is a file path; do not translate it.',
  script_reviewed: '{path} is a file path; do not translate it.',
  send_script_blocked: '{path} is a file path; do not translate it.',
  send_script_unreviewed: '{path} is a file path; do not translate it.',
  chat_command_checking: '!{name} is a chat command; do not translate it.',
  chat_command_blocked: '!{name} is a chat command; do not translate it.',
  chat_command_unreviewed: '!{name} is a chat command; do not translate it.',
  mod_reviewed: '{name} is a mod name; do not translate it.',
  mod_blocked: '{name} is a mod name; do not translate it.',
  mod_unreviewed: '{name} is a mod name; do not translate it.',
  mcp_usage: 'The !mcp commands, reconnect, enable, disable and login are typed as shown; do not translate them.',
  mcp_channel_gate: '{server} is an MCP server name; do not translate it. The setting is a config key.',
  mcp_login_link: '{server} is an MCP server name and {url} is a sign-in link; do not translate either. {minutes} is a number.',
  mcp_login_not_needed: '{server} is an MCP server name; do not translate it. {status} is what Claude Code printed about it, in English.',
  elicitation_sign_in: '{server} is an MCP server name and {url} is a sign-in link; do not translate either. {host} is the link\'s host name. {message} is the server\'s own text.',
};

/** Values for placeholders that are never translated: commands, URLs, keywords. */
export const LOCKED = {
  keyword: 'reauth',
  orphan_command: '`pgrep -af "claude --channels"`',
  docker_login: '`hermitd docker login`',
  docker_restart: '`hermitd restart`',
  restart_command: '`/hermitd:hermit-restart`',
  update_command: '`hermitd update`',
  host_claude: '`claude`',
  host_login: '`/login`',
  host_stop: '`hermitd stop`',
  host_start: '`hermitd start`',
  host_restart: '`hermitd restart`',
  host_status: '`hermitd status`',
  host_attach: '`hermitd attach`',
  host_approve: '`hermitd approve`',
  status_url: 'https://status.claude.com',
} as const;

const MESSAGES_FILE = 'messages.json';
const DEFAULT_LOCALE = 'en-GB';
const PLACEHOLDER = /\{([a-z_]+)\}/g;

export function messagesPath(hermitDir: string): string {
  return path.join(hermitDir, 'state', MESSAGES_FILE);
}

function placeholderSig(text: string): string {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))].sort().join(',');
}

// EN is constant, so its hashes and placeholder sets are computed once.
const EN_HASH = new Map((Object.keys(EN) as MessageKey[]).map((k) => [k, sha256(EN[k]).slice(0, 12)]));
const EN_SIG = new Map((Object.keys(EN) as MessageKey[]).map((k) => [k, placeholderSig(EN[k])]));

export function enHash(key: MessageKey): string {
  return EN_HASH.get(key)!;
}

export function isMessageKey(k: string): k is MessageKey {
  return Object.prototype.hasOwnProperty.call(EN, k);
}

export function expectedPlaceholders(key: MessageKey): string[] {
  const sig = EN_SIG.get(key)!;
  return sig ? sig.split(',') : [];
}

/** A candidate wording for `key` is usable when it is non-empty text carrying
 *  exactly the English placeholder set. */
export function validText(key: MessageKey, text: unknown): text is string {
  return typeof text === 'string' && text.trim() !== '' && placeholderSig(text) === EN_SIG.get(key);
}

/** Keep the English edge whitespace: fragments are joined in code, and a
 *  translator trimming a trailing space would glue two words together. */
function edges(key: MessageKey, text: string): string {
  const en = EN[key];
  return en.match(/^\s*/)![0] + text.trim() + en.match(/\s*$/)![0];
}

function normLanguage(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = v.trim().toLowerCase().replace(/_/g, '-');
  return n === '' || n === 'en' || n.startsWith('en-') || n === 'english' ? null : n;
}

/** English (or unset) needs no messages file translations. */
export function isEnglish(v: unknown): boolean {
  return normLanguage(v) === null;
}

export function sameLanguage(a: unknown, b: unknown): boolean {
  const na = normLanguage(a);
  return na !== null && na === normLanguage(b);
}

/** A BCP 47 tag Intl can format dates in, trimmed; null otherwise. */
export function validLocale(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([v.trim()]).length > 0 ? v.trim() : null;
  } catch {
    return null;
  }
}

export function readMessagesFile(hermitDir: string): any | null {
  const data = readJson(messagesPath(hermitDir));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

/** The parts of a messages file that apply under `language`: translations only
 *  when the file's language matches, overrides always. */
function sections(file: any, language: unknown) {
  const live = !!file && sameLanguage(file.language, language);
  const strings = live && file.strings && typeof file.strings === 'object' ? file.strings : {};
  const overrides = file?.overrides && typeof file.overrides === 'object' ? file.overrides : {};
  return { live, strings, overrides };
}

type EntryState = 'translated' | 'stale' | 'invalid' | 'missing';

function entryState(key: MessageKey, e: any): EntryState {
  if (!e) return 'missing';
  if (!validText(key, e.text)) return 'invalid';
  return e.en_hash === enHash(key) ? 'translated' : 'stale';
}

/** Per-key state of a messages file against the shipped English and `language`. */
export function auditMessages(file: any, language: unknown) {
  const { live, strings, overrides } = sections(file, language);
  const by: Record<EntryState, MessageKey[]> = { translated: [], stale: [], invalid: [], missing: [] };
  for (const key of Object.keys(EN) as MessageKey[]) by[entryState(key, strings[key])].push(key);
  const overridden: MessageKey[] = [], invalidOverrides: string[] = [];
  for (const k of Object.keys(overrides)) {
    if (isMessageKey(k) && validText(k, overrides[k])) overridden.push(k);
    else invalidOverrides.push(k);
  }
  return { live, ...by, overridden, invalidOverrides };
}

export interface Messages {
  /** Operator wording for `key` with `vars` filled in. */
  t(key: MessageKey, vars?: Vars): string;
  /** BCP 47 tag for Intl date formatting. */
  locale: string;
}

/** Pure resolver over an already-read messages file (null = English only). */
export function buildMessages(file: any, language: unknown): Messages {
  const { live, strings, overrides } = sections(file, language);
  const pick = (key: MessageKey): string => {
    if (validText(key, overrides[key])) return edges(key, overrides[key]);
    if (entryState(key, strings[key]) === 'translated') return edges(key, strings[key].text);
    return EN[key];
  };
  return {
    t: (key, vars = {}) => pick(key).replace(PLACEHOLDER, (m, name) => (name in vars ? String(vars[name]) : m)),
    locale: (live && validLocale(file.locale)) || DEFAULT_LOCALE,
  };
}

/** Reads `state/messages.json` under `hermitDir` and resolves against `language`
 *  (config.language). Never throws: any read problem means English. */
export function loadMessages(hermitDir: string | null | undefined, language: unknown): Messages {
  return buildMessages(hermitDir ? readMessagesFile(hermitDir) : null, language);
}

export const EN_MESSAGES: Messages = buildMessages(null, null);

/** Long friendly date for the mint success line, in the messages' locale. Invalid
 *  input → the "about a year" fallback. */
export function friendlyDate(m: Messages, iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return m.t('mint_date_unknown');
  return d.toLocaleDateString(m.locale, { day: 'numeric', month: 'long', year: 'numeric' });
}
