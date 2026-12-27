import { CONVERSATION_COMMANDS, THREAD_HARNESS_COMMANDS } from './command-names';
export { CONVERSATION_COMMANDS, THREAD_HARNESS_COMMANDS } from './command-names';
import { conversationKey, coversChat, isKey } from '../conversation-key';
import { conversationRecords, agentQuestion, decodeDecision, latestWaitIsStall, readTasks, threadRecords, taskListing, waitingText, type Task } from '../tasks';
import { chatCommandAccess, chatCommandRefusal, chatCommands, enabledAddedCommands } from '../chat-commands';
import { resolveChatCommand } from '../harness-command';
import { resolveSlashCommand } from '../channel-slash-address';
import { channelBotIdentity, isAllowedSender, isSelfMentioned } from '../channel-auth';
import { accessPolicy, may, openToWords, ruleName } from '../access';
import { classifyChat } from '../channel-chats';
import { askedIn, taskView } from '../decisions';
import { safeForLLM } from '../sanitize';
import { capture } from './channel-reply-reminder';
import { EFFORT, HELPER_MODEL } from '../settings/enums';
import type { StageContext, StageResult } from './types';

export function openTasksLine(key: string, work: Task[]): string {
  return `[task thread ${safeForLLM(key)}: open tasks ${work.map(task => task.handle).join(' ')}; ask which one]`;
}

export function taskThreadLine(key: string, record: Task): string {
  const owner = record.owner === 'resident' ? 'resident' : record.owner.startsWith('helper:') ? 'helper' : 'worker';
  return `[task thread ${safeForLLM(key)}: owner=${owner}, muted=${record.muted}, waiting=${record.waiting_on !== null}]`;
}

/** A sender the agent can copy into a shell command as it is, in any script. Any other keeps the `<user>` placeholder. */
const PLAIN_USER = /^(?!-)[\p{L}\p{M}\p{N}._+@:=-]+$/u;

/** What waits in this chat and since when, so a bare yes can be told from an answer to a newer question. */
function askedHere(waiting: Task[]): string {
  const rows = waiting.filter(task => task.waiting_since !== null).sort((a, b) => b.waiting_since!.localeCompare(a.waiting_since!)).slice(0, 3)
    .map(task => `${JSON.stringify(safeForLLM(task.title).slice(0, 80))} at ${task.waiting_since}`);
  return rows.length ? ` (asked in this chat: ${rows.join(', ')})` : '';
}

export async function run(ctx: StageContext): Promise<StageResult | void> {
  const env = ctx.envelope;
  if (!env || !isAllowedSender(ctx.config(), env.source, env.userId)) return;
  const key = conversationKey(env.sourceKey, env.chatId, env.thread);
  const addressed = resolveSlashCommand(env.body, channelBotIdentity(ctx.config(), env.source));
  const name = addressed?.command.slice(1);
  const chatCommand = resolveChatCommand(env.body, ctx.config(), channelBotIdentity(ctx.config(), env.source));
  let chatHelp = '';
  if (name === 'help') {
    const chatNames = enabledAddedCommands(ctx.config()).map(([command]) => command).join(', ');
    const offNames = Object.entries(chatCommands(ctx.config())).filter(([, entry]) => entry?.enabled === false).map(([command]) => command).join(', ');
    chatHelp = (chatNames ? `\n[chat commands: ${chatNames}]` : '') + (offNames ? `\n[chat commands off: ${offNames}]` : '');
  }
  const args = addressed?.rest.trim() ?? '';
  const conversationCommand = !!name && CONVERSATION_COMMANDS.includes(name) && !args;
  // Harness commands sent into a worker-owned thread belong to the thread, not the
  // session: `!clear` restarts the worker and the rest are refused here, before the
  // harness-command stage could record them for the resident. A resident-owned thread
  // takes them as ordinary session commands, like any other chat.
  const harnessCommand = !!name && THREAD_HARNESS_COMMANDS.includes(name);
  const chatType = await classifyChat(ctx.dir, ctx.config(), env.sourceKey, env.chatId, env.thread);
  const inThread = chatType === 'thread';
  const sharedRestart = chatType === 'shared' && name === 'restart';
  const verdictFor = async (action: string) => may(ctx.config(), accessPolicy(ctx.config()), (await ctx.sender())!, action);
  /** What the model reads when the lab closed this to the sender: a question may still be answered, the work is not done. */
  const refusal = async (action: 'work:ask' | 'work:steer'): Promise<string | null> => {
    // Open to every member until a rule says otherwise, so an ordinary message costs no channel lookup.
    const { grants, chat_grants } = accessPolicy(ctx.config());
    if (![grants, ...Object.values(chat_grants)].some(rules => ruleName(rules, action))) return null;
    const { allowed, reason, who } = await verdictFor(action);
    return allowed || reason === 'not_admitted' ? null : action === 'work:ask'
      ? `[control] New work refused: ${openToWords(who)}. Answer a question they ask, but open no task and start nothing for them; tell them in one line, in their language.`
      : `[control] Steering this task refused: ${openToWords(who)}. Change nothing in it for them, except that an answer to a question waiting on them still counts; tell them in one line, in their language.`;
  };
  if (name && (conversationCommand || sharedRestart)) {
    const verdict = chatCommandAccess(ctx.config(), name, (await ctx.sender())!);
    if (verdict.access === 'not_admitted') return;
    if (verdict.access !== 'run') return { context: chatCommandRefusal(name, verdict) };
  }
  // A command outside a task thread only adds the open-tasks line, so an unreadable
  // task file cannot cost it its annotation.
  let records: Task[] = [];
  try { records = threadRecords(ctx.dir); } catch (error) { if (inThread || (!conversationCommand && !sharedRestart)) throw error; }
  const inThreadRecords = inThread ? records.filter(task => task.conversation === key) : [];
  const work = inThreadRecords.filter(task => !agentQuestion(task));
  const questions = inThreadRecords.filter(agentQuestion);
  if (work.length > 1) {
    // Admit the thread so the reply reminder does not drop the message before the model can ask.
    ctx.openTasksInChat = true;
    return { context: openTasksLine(key, work) };
  }
  const record = work[0] ?? questions[0];
  if (!record) {
    // Only a task's own thread stays addressed after it closes; a DM or group chat
    // that carried a record returns to its ordinary rules.
    const closed = inThread
      ? conversationRecords(ctx.dir).filter(task => task.status === 'closed' && task.conversation === key)
        .sort((a, b) => a.closed_at!.localeCompare(b.closed_at!) || a.id.localeCompare(b.id)).at(-1)
      : undefined;
    if (closed) {
      ctx.closedThread = true;
      if (conversationCommand && (name === 'mute' || name === 'unmute')) {
        return { context: `[closed task thread ${safeForLLM(key)}: task=${closed.id}, muted=${closed.muted}]\n[conversation command: ${name}]` };
      }
      if (closed.muted && !addressed && !await isSelfMentioned(ctx.dir, ctx.config(), env.sourceKey, env.chatId, env.body, env)) {
        capture(ctx, env, true);
        return { block: 'muted conversation: recorded' };
      }
    }
    // `!help` is answerable anywhere, so it gets its annotation rather than the
    // "needs a thread" refusal — without one the model has nothing to act on.
    const lines: string[] = [];
    if (!inThread) {
      // Records sort oldest first; list the newest five.
      const inChat = records.filter(task => task.conversation === key).reverse();
      if (sharedRestart && inChat.length) {
        const target = args ? inChat.find(task => task.handle === args.toLowerCase()) : inChat.length === 1 ? inChat[0] : undefined;
        return { context: target
          ? `[conversation command: restart task=${target.id}]`
          : `[conversation command: restart needs a handle: ${inChat.map(task => task.handle).join(' ')}]` };
      }
      const view = inChat.length ? taskView(ctx.dir, [key]) : null;
      const shown = inChat.flatMap(row => view!(row) ?? []);
      const people = shown.filter(row => row.kind !== 'proposal');
      const proposals = shown.filter(row => row.kind === 'proposal');
      // A valid key holds no quote but can hold `;` (iMessage), so it goes in single quotes.
      const sender = `--chat ${isKey(key) ? `'${key}'` : '<chat>'} --user ${env.userId !== null && PLAIN_USER.test(env.userId) ? env.userId : '<user>'}`;
      const answerHint = `answer with .hermit/bin/hermitd-run task answer .hermit ${sender} --reply <token>`;
      // Someone who decides for the agent is told of the admin questions asked in this chat, counted as `!status` counts them.
      let admin: Task[] = [];
      try {
        const asked = askedIn(ctx.dir);
        const here = conversationKey(env.sourceKey, env.chatId);
        admin = readTasks(ctx.dir).filter(task => task.status === 'open' && task.waiting_on !== null && task.decision !== null
          && decodeDecision(task.decision).authority === 'admin' && asked(task, decodeDecision(task.decision)).some(to => coversChat(to, here)));
      } catch { /* an unreadable record costs only this count */ }
      if (admin.length + proposals.length && (await verdictFor('answer:questions')).allowed) {
        if (admin.length) lines.push(`[admin decisions waiting on you: ${admin.length}${askedHere(admin.filter(task => task.conversation === key))}; ${answerHint}]`);
        // A proposal this chat decides is not an admin decision, so the count above misses it.
        const chatDecided = inChat.filter(row => row.kind === 'proposal' && row.waiting_on === 'chat');
        if (chatDecided.length) lines.push(`[agent proposal waits in this chat: ${chatDecided.length}${askedHere(chatDecided)}; ${answerHint}]`);
      } else if (proposals.length) lines.push(`[agent proposal waits in this chat: ${proposals.length}${askedHere(proposals)}; ${answerHint}]`);
      const rows = people.slice(0, 5);
      if (people.length) {
        ctx.openTasksInChat = true;
        lines.push(`[open tasks in this chat: total=${people.length} omitted=${people.length - rows.length}; ${rows.map(row => `${row.handle} ${row.id} ${JSON.stringify(safeForLLM(row.title).slice(0, 80))} owner=${row.owner.split(':')[0]} state=${safeForLLM(taskListing(row, records).join(', '))}`).join('; ')}] a message continuing one of these steers it; new work opens its own task; if unsure which, ask once naming them.`);
        const waiting = rows.filter(row => row.waiting_on !== null);
        if (waiting.length) {
          const actor = env.userId === null ? null : safeForLLM(`${env.sourceKey}:${env.userId}`).slice(0, 160);
          // Only a posted result is confirmed by close; a result-less wait is a question to answer.
          const confirmed = actor && waiting.some(row => row.result)
            ? `; operator confirmed a row with result_rev: .hermit/bin/hermitd-run task close .hermit <id> --by confirmed --actor <actor> ${sender} --result-rev <result_rev> --reason '<quote of the confirming message>' (one plain command, no pipe)` : '';
          lines.push(`[waiting task ${waiting.map(row => `${row.id}${row.result ? ` result_rev=${row.result_rev}` : ''}${row.last_worker ? ` last_worker=${row.last_worker}` : ''}${actor ? ` actor=${actor}` : ''}`).join('; ')}; commands (use the row's id, revision and actor): .hermit/bin/hermitd-run task block .hermit <id> --result-stdin; wait answered: .hermit/bin/hermitd-run task answer .hermit <id> ${sender} --reply <token>; legacy wait: .hermit/bin/hermitd-run task note .hermit <id> --clear-waiting ${sender}${confirmed}; nothing is owed when this message does not change the task]`);
        }
      }
    }
    if (conversationCommand || sharedRestart) {
      lines.push(name === 'help' ? `[conversation command: help]${chatHelp}` : '[conversation command outside a task thread]');
      return { context: lines.join('\n') };
    }
    // A message outside any task thread may continue work the sender's spawned
    // session already holds, so name those tasks for the responder to route to.
    if (!addressed) lines.push(...[await refusal('work:ask'), !inThread && records.some(task => task.conversation === key) ? await refusal('work:steer') : null].filter(line => line !== null));
    if (env.userId === null) return lines.length ? { context: lines.join('\n') } : undefined;
    const requester = `${env.sourceKey}:${env.userId}`;
    // Records sort oldest first; keep the newest, the likeliest to be continued.
    const bound = records.filter(task => task.owner.startsWith('helper:') && task.requester === requester).slice(-5);
    if (bound.length) lines.push(`[bound tasks: ${bound.map(task => `${task.id} ${JSON.stringify(safeForLLM(task.title).slice(0, 80))}`).join('; ')}]`);
    return lines.length ? { context: lines.join('\n') } : undefined;
  }
  ctx.conversation = { key, task_id: record.id, owner: record.owner };
  const owner = record.owner === 'resident' ? 'resident' : record.owner.startsWith('helper:') ? 'helper' : 'worker';
  let context = taskThreadLine(key, record);
  if (questions.length > (work.length ? 0 : 1)) context += `\n[agent questions waiting in this thread: ${questions.length}${askedHere(questions.filter(task => task !== record))}; answer with .hermit/bin/hermitd-run task answer .hermit --chat ${safeForLLM(key)} --user ${safeForLLM(env.userId ?? '<user>')} --reply <token>]`;
  if (record.kind === 'proposal') context += `\n[agent proposal waits: 1${askedHere([record])}; answer with .hermit/bin/hermitd-run task answer .hermit --chat ${safeForLLM(key)} --user ${safeForLLM(env.userId ?? '<user>')} --reply <token>]`;
  if (record.kind !== 'proposal' && owner !== 'worker' && record.waiting_on !== null) {
    // `note --done` clears result/result_at without clearing waiting_on, so a
    // record can be waiting with neither a stall nor a result to quote.
    const latestIsStall = latestWaitIsStall(record);
    const seen = latestIsStall ? taskView(ctx.dir, [key])(record) : null;
    const reason = latestIsStall
      // A question this chat never got is not quoted here.
      ? seen?.stall_status == null ? 'an answer from the people who run this agent'
      : `${safeForLLM(seen.stall_status).slice(0, 160)}; next: ${seen.stall_next === null ? 'the maintainer fixes it' : safeForLLM(seen.stall_next).slice(0, 160)}`
      : record.result
        ? `awaiting confirmation of result_rev=${record.result_rev}: ${safeForLLM(record.result).slice(0, 160)}`
        : safeForLLM(waitingText(record)).slice(0, 160);
    const taskCommand = '.hermit/bin/hermitd-run task';
    const target = `.hermit ${record.id}`;
    // An envelope carrying more than one user_id resolves to a null userId, and an
    // install with no allowed_users still admits it, leaving no identity to close under.
    const actor = env.userId === null ? null : safeForLLM(`${env.sourceKey}:${env.userId}`).slice(0, 160);
    const confirmed = !actor ? '' : record.result
      ? `; operator confirmed: ${taskCommand} close ${target} --by confirmed --actor ${actor} --chat ${safeForLLM(key)} --user ${safeForLLM(env.userId ?? '<user>')} --result-rev ${record.result_rev} --reason '<quote of the confirming message>' (one plain command, no pipe)`
      : `; requester explicitly says the work is done: ${taskCommand} close ${target} --by confirmed --actor ${actor} --chat ${safeForLLM(key)} --user ${safeForLLM(env.userId ?? '<user>')} --reason '<quote of the message>' (one plain command, no pipe)`;
    // A named approver confirms in words, so only an approver-free result can finish by a check.
    const finishing = record.result && !latestIsStall && !record.approver && !record.check
      ? `; approved, outcome pending a command can observe: add --check '<command>' [--due <iso>] to the --clear-waiting note`
      : '';
    context += `\n[waiting task ${record.id}: ${reason}${record.last_worker ? '; last_worker=' + record.last_worker : ''}; finished outcome: ${taskCommand} block ${target} --result-stdin; wait answered: ${taskCommand} answer ${target} --chat ${safeForLLM(key)} --user ${safeForLLM(env.userId ?? '<user>')} --reply <token>; legacy wait: ${taskCommand} note ${target} --clear-waiting --chat <chat> --user <user>${confirmed}${finishing}; nothing is owed when this message does not change the task]`;
  }
  if (name && owner !== 'resident' && (harnessCommand || chatCommand && owner === 'helper' && chatCommand.session !== 'helper')) {
    // In a worker or helper thread a harness command acts on that thread's own session
    // (`!clear` restarts the worker), which any admitted member could do, so it defaults
    // to members there; an explicit rule or `enabled: false` still applies.
    const verdict = chatCommandAccess(ctx.config(), name, (await ctx.sender())!, harnessCommand);
    if (verdict.access !== 'run') {
      ctx.skipHarnessCommand = true;
      if (verdict.access === 'not_admitted') return;
      return { context: `${context}\n${chatCommandRefusal(name, verdict)}` };
    }
  }
  if (chatCommand && owner === 'helper' && chatCommand.session !== 'helper') {
    ctx.skipHarnessCommand = true;
    return { context: `${context}\n[conversation command refused: !${name} does not reach the resident from a task thread]` };
  }
  if (harnessCommand && owner !== 'resident') {
    ctx.skipHarnessCommand = true;
    if (name === 'clear') return { context: `${context}\n[conversation command: restart]` };
    if (owner === 'helper' && (name === 'model' || name === 'effort')) {
      const values = args.split(/\s+/);
      const valid = values.length === 1 && (name === 'model'
        ? HELPER_MODEL.test(values[0])
        : EFFORT.includes(values[0] as typeof EFFORT[number]));
      return { context: `${context}\n${valid
        ? `[conversation command: helper-switch --${name} ${values[0]}]`
        : `[conversation command refused: !${name} needs one valid value]`}` };
    }
    const reason = name === 'model' || name === 'effort' ? 'per-conversation model/effort not supported' : `!${name} does not reach the resident from a task thread`;
    return { context: `${context}\n[conversation command refused: ${reason}]` };
  }
  if (conversationCommand) return { context: `${context}\n[conversation command: ${name}]${name === 'help' ? chatHelp : ''}` };
  // Mute silences ordinary steering, not an addressed command: pause/resume/snooze
  // and status are documented as always reachable from chat, and blocking here
  // settles the disposition before their stages ever run.
  if (record.muted && !addressed && !await isSelfMentioned(ctx.dir, ctx.config(), env.sourceKey, env.chatId, env.body, env)) {
    capture(ctx, env, true);
    return { block: 'muted conversation: recorded' };
  }
  const steer = addressed ? null : await refusal('work:steer');
  return { context: steer ? `${context}\n${steer}` : context };
}
