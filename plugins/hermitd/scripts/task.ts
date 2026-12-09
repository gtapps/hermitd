import { noticeStoredReport, submitHelperReport } from './lib/helper-reports';
import { parseDecideArgs } from './lib/task-decide-args';
import { pinStateDirOrExit } from './lib/cc-compat';
import { classifyChat, needsThread, threadParent } from './lib/channel-chats';
import { isKey, parseKey } from './lib/conversation-key';
import { readSettledConfig } from './lib/config-read';
import { exitError } from './lib/cli';
import { claimReportReceipt, eligibleHelper, listTasks, migrateWaitingOn, mutateTask, reportTaskError, taskStandup, TASK_ID, type TaskFlags } from './lib/tasks';

import { armAnswer } from './lib/elicitation-store';
import type { ElicitationContent } from './lib/elicitation-form';

// Verbs whose text has no source but stdin: the reason or note is mandatory, so there is nothing
// for a flag to select.
const STDIN_VERBS = new Set(['note', 'lesson', 'close', 'cancel', 'dismiss']);

function armElicitation(dir: string, result: unknown): void {
  const match = result as { status?: string; resume?: string | null; answer?: string; content?: ElicitationContent };
  if (match.status !== 'match' || !match.resume?.startsWith('elicit:')) return;
  const answer = match.answer === 'decline' ? 'decline' : match.content;
  if (answer === undefined) return;
  armAnswer(dir, match.resume.slice('elicit:'.length), answer);
  Object.assign(match, { next: 'Retry the same MCP tool with the same arguments.' });
}

async function main(): Promise<void> {
  const [verb, dirArg, ...args] = process.argv.slice(2);
  if (!dirArg) exitError();
  const dir = pinStateDirOrExit(dirArg);
  if (verb === 'decide') {
    const parsed = parseDecideArgs(args);
    const result = parsed ? mutateTask(dir, 'decide', parsed.id, { token: parsed.token }, '')
      : { status: 'refused', reason: 'usage', usage: '[<id>] yes|no|<n>|close|cancel' };
    armElicitation(dir, result);
    console.log(JSON.stringify(result));
    return;
  }
  const allowed: Record<string, string[]> = {
    report: ['as', 'kind', 'file'],
    open: ['source', 'category', 'tags', 'waiting-on', 'waiting-label', 'decision', 'body-stdin', 'kind', 'note-stdin', 'title', 'requester', 'done', 'requester-name', 'origin-message-id', 'due', 'conversation', 'card', 'owner', 'muted', 'approver', 'dedupe-key', 'claim', 'check'],
    answer: ['local', 'chat', 'user', 'reply', 'content', 'generation', 'result-rev'],
    note: ['chat', 'user', 'actor', 'due', 'card', 'decision', 'approval', 'done', 'clear-waiting', 'if-waiting-since', 'check', 'owner', 'account', 'muted'],
    lesson: ['actor'], 'check-snapshot': [],
    block: ['decision', 'option', 'waiting-on', 'waiting-label', 'result-stdin', 'status-line', 'next'],
    close: ['local', 'chat', 'user', 'by', 'actor', 'result-rev', 'reason-stdin', 'claim'], cancel: ['chat', 'user', 'actor', 'reason-stdin'], dismiss: ['reason-stdin'],
    'helper-eligible': ['conversation', 'folder'], receipt: ['report'], 'migrate-waiting': [],
    list: ['open', 'all', 'conversation', 'requester', 'handle', 'id', 'dedupe-key', 'dedupe-prefix', 'json', 'owner', 'with-check', 'with-decisions', 'limit'], standup: ['json', 'days'],
  };
  if (!allowed[verb]) throw new Error('invalid_verb');
  const requiresId = ['note', 'block', 'close', 'cancel', 'dismiss', 'lesson', 'check-snapshot', 'receipt'].includes(verb);
  const id = requiresId || (['answer', 'report'].includes(verb) && args[0] !== undefined && !args[0].startsWith('--')) ? args.shift() : undefined;
  if (id !== undefined && !TASK_ID.test(id)) throw new Error('invalid_id');
  if (requiresId && (!id || !TASK_ID.test(id))) throw new Error('invalid_id');
  const booleans = new Set(['local', 'note-stdin', 'body-stdin', 'clear-waiting', 'result-stdin', 'reason-stdin', 'open', 'all', 'json', 'with-check', 'with-decisions']);
  const flags: TaskFlags = {};
  while (args.length) {
    const token = args.shift()!;
    const name = token.slice(2);
    if (!token.startsWith('--') || !allowed[verb].includes(name)) throw new Error(`invalid_flag:${token} (accepts ${allowed[verb].map(flag => `--${flag}`).join(' ') || 'no flags'})`);
    if (booleans.has(name) || (verb === 'note' && name === 'decision')) { flags[name] = true; continue; }
    const value = args.shift();
    if (value === undefined || value.startsWith('--')) throw new Error(`missing_${name.replaceAll('-', '_')}`);
    if (name === 'claim' || name === 'file' || name === 'option') {
      flags[name] ??= [];
      (flags[name] as string[]).push(value);
    }
    else if (name in flags) throw new Error('duplicate_flag');
    else flags[name] = value;
  }
  if (flags.id && !TASK_ID.test(String(flags.id))) throw new Error('invalid_id');
  let result: unknown;
  if (verb === 'report') {
    result = await submitHelperReport(dir, id, flags, await Bun.stdin.text());
    if ((result as { recorded?: boolean }).recorded) await noticeStoredReport(dir, id!, flags);
  } else if (verb === 'helper-eligible') {
    if (typeof flags.folder !== 'string' || !flags.folder) throw new Error('missing_folder');
    result = eligibleHelper(dir, typeof flags.conversation === 'string' ? flags.conversation : null, flags.folder);
  } else if (verb === 'receipt') result = claimReportReceipt(dir, id!, typeof flags.report === 'string' ? flags.report : undefined);
  else if (verb === 'migrate-waiting') result = migrateWaitingOn(dir);
  else if (verb === 'list') result = listTasks(dir, flags);
  else if (verb === 'standup') {
    const days = flags.days === undefined ? 7 : Number(flags.days);
    if (!Number.isFinite(days) || days <= 0) throw new Error('invalid_days');
    result = taskStandup(dir, days);
  } else {
    // A check closure takes its reason from its evidence, so an unattended caller needs no pipe.
    const reads = (STDIN_VERBS.has(verb) && !(verb === 'close' && flags.by === 'check')) || flags['note-stdin'] || flags['body-stdin'] || flags['result-stdin'];
    // A TTY emits no end of input without Ctrl-D, so an interactive call fails on the empty value
    // instead of waiting for one.
    const input = reads && !process.stdin.isTTY ? await Bun.stdin.text() : '';
    let threadConversation = false;
    const routedChat = verb === 'open' ? flags.conversation : verb === 'answer' && !id && !flags.local ? flags.chat : undefined;
    if (isKey(routedChat)) {
      const config = readSettledConfig(dir);
      const { source, chat: chatId, thread } = parseKey(routedChat);
      threadConversation = await classifyChat(dir, config, source, chatId, thread) === 'thread';
      if (verb === 'open' && flags.requester !== 'agent' && thread === undefined && await needsThread(dir, config, source, chatId)) throw new Error('thread_required');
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
main().catch(reportTaskError);
