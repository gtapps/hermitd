import fs from 'node:fs';
import { noticeStoredReport, submitHelperReport } from './lib/helper-reports';
import { parseDecideArgs } from './lib/task-decide-args';
import { pinStateDirOrExit } from './lib/cc-compat';
import { briefVisibility, isAllowedSender } from './lib/channel-auth';
import { reaskUnanswerable, tasksFor } from './lib/decisions';
import { accessPolicy, may } from './lib/access';
import { classifyChat, needsThread, parentChat, threadParent } from './lib/channel-chats';
import { isKey, parseKey } from './lib/conversation-key';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { emitJson, isHelp, printUsage, readStdin } from './lib/cli';
import { claimReportReceipt, eligibleHelper, listTasks, migrateApprovers, migrateWaitingOn, mutateTask, readTasks, reportTaskError, taskStandup, TASK_ID, type Task, type TaskFlags } from './lib/tasks';

import { armAnswer } from './lib/elicitation-store';
import type { ElicitationContent } from './lib/elicitation-form';

// Verbs whose text is mandatory and read from stdin; close and cancel may give it as `--reason` instead.
const STDIN_VERBS = new Set(['note', 'lesson', 'close', 'cancel', 'dismiss']);

const allowed: Record<string, string[]> = {
  report: ['as', 'kind', 'file'],
  open: ['source', 'category', 'tags', 'waiting-on', 'waiting-label', 'decision', 'body-stdin', 'kind', 'note-stdin', 'title', 'requester', 'done', 'requester-name', 'origin-message-id', 'due', 'conversation', 'card', 'owner', 'muted', 'approver', 'dedupe-key', 'claim', 'check', 'asked'],
  answer: ['local', 'chat', 'user', 'reply', 'content', 'generation', 'result-rev'],
  note: ['chat', 'user', 'actor', 'due', 'card', 'decision', 'approval', 'done', 'clear-waiting', 'if-waiting-since', 'check', 'owner', 'account', 'muted'],
  lesson: ['actor'], 'check-snapshot': [],
  block: ['decision', 'option', 'waiting-on', 'waiting-label', 'result-stdin', 'status-line', 'next', 'asked'],
  close: ['local', 'chat', 'user', 'by', 'actor', 'result-rev', 'reason', 'reason-stdin', 'claim'], cancel: ['chat', 'user', 'actor', 'reason', 'reason-stdin'], dismiss: ['reason-stdin'],
  'helper-eligible': ['conversation', 'folder'], receipt: ['report'], 'migrate-waiting': [], 'migrate-approvers': [], reask: [],
  list: ['open', 'recover-reports', 'all', 'conversation', 'requester', 'handle', 'id', 'dedupe-key', 'dedupe-prefix', 'json', 'owner', 'with-check', 'with-decisions', 'limit', 'chat', 'user'], standup: ['json', 'days', 'chat', 'user'],
};
const ID_VERBS = ['note', 'block', 'close', 'cancel', 'dismiss', 'lesson', 'check-snapshot', 'receipt'];
const OPTIONAL_ID_VERBS = ['answer', 'report'];
const BOOLEAN_FLAGS = new Set(['local', 'note-stdin', 'body-stdin', 'clear-waiting', 'result-stdin', 'reason-stdin', 'open', 'recover-reports', 'all', 'json', 'with-check', 'with-decisions', 'asked']);
const takesNoValue = (verb: string, flag: string) => BOOLEAN_FLAGS.has(flag) || (verb === 'note' && flag === 'decision');
// The refusal names its recovery, since a caller that skipped the task skill never read it.
const THREAD_REQUIRED_NEXT = 'Open the task thread with conversation.ts thread-open from the origin message (--source, --chat-id, --message-id, --name), post the card there, then retry open with --conversation set to the returned key. Do not retry without --conversation.';
const DECIDE_USAGE = 'task decide <state-dir> [<id>] yes|no|<n>|close|cancel';

// Usage is read from the parser's own tables, so it cannot drift from what the parser accepts.
function usageLine(verb: string): string {
  const id = ID_VERBS.includes(verb) ? ' <id>' : OPTIONAL_ID_VERBS.includes(verb) ? ' [<id>]' : '';
  const flags = allowed[verb].map(flag => takesNoValue(verb, flag) ? ` [--${flag}]` : ` [--${flag} '<${flag}>']`).join('');
  return `task ${verb} <state-dir>${id}${flags}${STDIN_VERBS.has(verb) ? '   text on stdin' : ''}`;
}
const usage = (verb?: string): string[] => verb === 'decide' ? [DECIDE_USAGE]
  : verb && Object.hasOwn(allowed, verb) ? [usageLine(verb)] : [...Object.keys(allowed).map(usageLine), DECIDE_USAGE];
// An unknown verb gets the verb names, not every verb's flags.
const VERB_LIST = [`task ${[...Object.keys(allowed), 'decide'].join('|')} <state-dir> [args]`, "task <verb> --help   that verb's syntax"];

function armElicitation(dir: string, result: unknown): void {
  const match = result as { status?: string; resume?: string | null; answer?: string; content?: ElicitationContent };
  if (match.status !== 'match' || !match.resume?.startsWith('elicit:')) return;
  const answer = match.answer === 'decline' ? 'decline' : match.content;
  if (answer === undefined) return;
  armAnswer(dir, match.resume.slice('elicit:'.length), answer);
  Object.assign(match, { next: 'Retry the same MCP tool with the same arguments.' });
}

// Claude Code's Bash tool can leave stdin as a socket that never sends or closes (seen when an earlier line of the
// same command holds a heredoc). A shell pipe, heredoc or redirect is never a socket, so only a socket gets a deadline,
// and only until its text starts: a program that spawned this one writes at once. A silent pipe looks like a slow one,
// so it is still waited for.
const SILENT_SOCKET_MS = 3000;
const NO_TEXT_NEXT = "Nothing was saved. Pipe the text in: printf '%s' '<text>' | task <verb> ... For a note that only sets flags, add < /dev/null.";
async function readText(): Promise<string> {
  // A TTY emits no end of input without Ctrl-D, so an interactive call fails on the empty value
  // instead of waiting for one.
  if (process.stdin.isTTY) return '';
  if (!fs.fstatSync(0).isSocket()) return Bun.stdin.text();
  const deadline = setTimeout(() => emitJson({ error: 'no_text_on_stdin', next: NO_TEXT_NEXT }), SILENT_SOCKET_MS);
  process.stdin.once('data', () => clearTimeout(deadline));
  const text = await readStdin();
  clearTimeout(deadline);
  return text;
}

/** The verb's flags from argv, validated against the verb's table. Consumes `args`. */
export function parseTaskFlags(verb: string, args: string[]): TaskFlags {
  const flags: TaskFlags = {};
  while (args.length) {
    const token = args.shift()!;
    const name = token.slice(2);
    if (!token.startsWith('--') || !allowed[verb].includes(name)) throw new Error(`invalid_flag:${token} (accepts ${allowed[verb].map(flag => `--${flag}`).join(' ') || 'no flags'})`);
    if (takesNoValue(verb, name)) { flags[name] = true; continue; }
    const value = args.shift();
    if (value === undefined || value.startsWith('--')) throw new Error(`missing_${name.replaceAll('-', '_')}`);
    if (name === 'claim' || name === 'file' || name === 'option') {
      flags[name] ??= [];
      (flags[name] as string[]).push(value);
    }
    else if (name in flags) throw new Error('duplicate_flag');
    else flags[name] = value;
  }
  return flags;
}

/**
 * The records a listing for `--chat` may show: what a brief to that chat shows, whoever asks, since
 * everyone in the chat can read the answer. A sender the channel does not admit gets none, and one the lab closed this to is told who may. Without
 * `--chat` every record. `candidates` bounds the thread lookups.
 */
async function askingChatRecords(dir: string, flags: TaskFlags, candidates: (record: Task) => boolean): Promise<Task[]> {
  const records = readTasks(dir);
  if (!('chat' in flags) && !('user' in flags)) return records;
  if (!isKey(flags.chat)) throw new Error('invalid_chat');
  // Defaults carry no `allowed_users`, so an unreadable config would admit everyone.
  const config = readConfigOrNull(dir);
  if (!config) throw new Error('config_read_failed');
  if (!isAllowedSender(config, parseKey(flags.chat).source, typeof flags.user === 'string' ? flags.user : null)) return [];
  const { source, chat } = parseKey(flags.chat);
  const user = typeof flags.user === 'string' ? flags.user : null;
  const { reason, who } = may(config, accessPolicy(config), { source, conversation: flags.chat, chatId: chat, user, verified: user, alone: true,
    parent: await parentChat(dir, config, source, chat) }, 'work:chat-task');
  if (reason === 'not_granted') throw Object.assign(new Error('not_allowed'), { open_to: who });
  if (reason) return [];
  return (await briefVisibility(dir, config, flags.chat, tasksFor(dir, [flags.chat], records.filter(candidates)))).visible;
}

async function main(): Promise<void> {
  const [verb, dirArg, ...args] = process.argv.slice(2);
  // A help token anywhere but a value-taking flag's value is a help request, so `--title -h` stays a title. It reads no state.
  const valueAt = (i: number) => i > 0 && args[i - 1].startsWith('--') && Object.hasOwn(allowed, verb) && !takesNoValue(verb, args[i - 1].slice(2));
  if (isHelp(verb) || isHelp(dirArg) || args.some((arg, i) => isHelp(arg) && !valueAt(i))) {
    printUsage(usage(verb));
    return;
  }
  if (!dirArg) emitJson({ error: 'usage', usage: Object.hasOwn(allowed, verb) || verb === 'decide' ? usage(verb) : VERB_LIST });
  const dir = pinStateDirOrExit(dirArg);
  if (verb === 'decide') {
    const parsed = parseDecideArgs(args);
    const result = parsed ? mutateTask(dir, 'decide', parsed.id, { token: parsed.token }, '')
      : { status: 'refused', reason: 'usage', usage: '[<id>] yes|no|<n>|close|cancel' };
    armElicitation(dir, result);
    console.log(JSON.stringify(result));
    return;
  }
  if (!Object.hasOwn(allowed, verb)) emitJson({ error: 'invalid_verb', usage: VERB_LIST });
  const requiresId = ID_VERBS.includes(verb);
  const id = requiresId || (OPTIONAL_ID_VERBS.includes(verb) && args[0] !== undefined && !args[0].startsWith('--')) ? args.shift() : undefined;
  if (id !== undefined && !TASK_ID.test(id)) throw new Error('invalid_id');
  if (requiresId && (!id || !TASK_ID.test(id))) throw new Error('invalid_id');
  const flags = parseTaskFlags(verb, args);
  if (flags.id && !TASK_ID.test(String(flags.id))) throw new Error('invalid_id');
  let result: unknown;
  if (verb === 'report') {
    result = await submitHelperReport(dir, id, flags, await readText());
    if ((result as { recorded?: boolean }).recorded) await noticeStoredReport(dir, id!, flags);
  } else if (verb === 'helper-eligible') {
    if (typeof flags.folder !== 'string' || !flags.folder) throw new Error('missing_folder');
    result = eligibleHelper(dir, typeof flags.conversation === 'string' ? flags.conversation : null, flags.folder);
  } else if (verb === 'receipt') result = claimReportReceipt(dir, id!, typeof flags.report === 'string' ? flags.report : undefined);
  else if (verb === 'migrate-waiting') result = migrateWaitingOn(dir);
  else if (verb === 'migrate-approvers') result = migrateApprovers(dir);
  else if (verb === 'reask') result = reaskUnanswerable(dir);
  else if (verb === 'list') result = listTasks(dir, flags, await askingChatRecords(dir, flags, record => !!flags.all || record.status === 'open'));
  else if (verb === 'standup') {
    const days = flags.days === undefined ? 7 : Number(flags.days);
    if (!Number.isFinite(days) || days <= 0) throw new Error('invalid_days');
    // Two spare days cover the window's first local day.
    const since = Date.now() - (days + 2) * 86400000;
    result = taskStandup(dir, days, await askingChatRecords(dir, flags, record => record.status === 'open' || Date.parse(record.closed_at ?? '') >= since));
  } else {
    // A check closure takes its reason from its evidence, and `--reason` carries it inline, so neither needs a pipe:
    // one plain command matches the seeded allow rule, which a piped one does not.
    if (typeof flags.reason === 'string' && flags['reason-stdin']) throw new Error('conflicting_reason');
    const inline = typeof flags.reason === 'string' ? flags.reason : undefined;
    const reads = inline === undefined && ((STDIN_VERBS.has(verb) && !(verb === 'close' && flags.by === 'check')) || flags['note-stdin'] || flags['body-stdin'] || flags['result-stdin']);
    const input = inline ?? (reads ? await readText() : '');
    let threadConversation = false;
    const routedChat = verb === 'open' ? flags.conversation : verb === 'answer' && !id && !flags.local ? flags.chat : undefined;
    if (isKey(routedChat)) {
      const config = readSettledConfig(dir);
      const { source, chat: chatId, thread } = parseKey(routedChat);
      threadConversation = await classifyChat(dir, config, source, chatId, thread) === 'thread';
      if (verb === 'open' && flags.requester !== 'agent' && thread === undefined && await needsThread(dir, config, source, chatId)) throw Object.assign(new Error('thread_required'), { next: THREAD_REQUIRED_NEXT });
    }
    // A sender chat that is itself a thread speaks for its parent chat; the channel's adapter knows the parent.
    let senderParent: string | null = null;
    if (!flags.local && isKey(flags.chat)) {
      const { source, chat } = parseKey(flags.chat);
      const parent = await threadParent(dir, readSettledConfig(dir), source, chat);
      if (parent.status === 'public') senderParent = parent.parent;
    }
    result = mutateTask(dir, verb, id, flags, input, threadConversation, senderParent);
    if (verb === 'answer') armElicitation(dir, result);
  }
  console.log(JSON.stringify(result));
}
if (import.meta.main) main().catch(reportTaskError);
