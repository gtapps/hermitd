#!/usr/bin/env bun
// Signs the agent in to an MCP server from chat. The link goes straight to the chat of the person who asked, and the core
// mod takes the address they paste before the model sees it (mod/register.ts), so neither reaches the model, a transcript,
// the channel log or a task.
//
// Usage: hermitd-run mcp-login <server> --chat <key> --user <id> [--reply-to <message_id>] [--hold]
//   Prints {"status":"link_sent"} or {"status":"not_started","reason":"<why>"}. The rest is said in the chat.
//   --hold is the background process that waits for the address. `!mcp login` starts it directly.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CALLBACK_ADDRESS } from '../mod/callback-address';
import { accessPolicy, may, openToWords, type Sender } from './lib/access';
import { hermitDir } from './lib/cc-compat';
import { isPassiveChat, isSelfMentioned } from './lib/channel-auth';
import { classifyChat, parentChat } from './lib/channel-chats';
import { parseChannelEnvelope, type ChannelEnvelope } from './lib/channel-envelope';
import { sendToChannel, targetOf, type SendOptions } from './lib/channel-send';
import { envelopeSender } from './lib/chat-commands';
import { exitError, printJson, readJson } from './lib/cli';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { parseKey } from './lib/conversation-key';
import { mcpArg } from './lib/harness-command';
import { enqueue, modLoadedForResident } from './lib/harness-mod';
import { acquireLock, releaseLock } from './lib/lockfile';
import { writeFileAtomic } from './lib/md-write';
import { loadMessages, type MessageKey } from './lib/messages';
import { agentQuestion, conversationRecords, type Task } from './lib/tasks';

/** How long a link can be answered. `claude mcp login` gives up 5 minutes after it starts (probed on 2.1.358) and has no setting for it. */
export const SIGN_IN_MINUTES = 4;
const LINK_WAIT_MS = 30_000;

/** The sign-in that waits for an address. It never holds the link or the address. */
type Waiting = { chat: string; user: string | null; callback: string; until: number };
const waitingFile = (dir: string) => path.join(dir, 'state', 'mcp-login.json');
const leftBy = (dir: string) => [waitingFile(dir), `${waitingFile(dir)}.taken`];
const lockFile = (dir: string) => path.join(dir, 'state', '.mcp-login.lock');

const tell = (dir: string, chat: string, key: MessageKey, values: Record<string, string>, opts: Pick<SendOptions, 'replyTo' | 'final' | 'late' | 'sensitive' | 'config'>) =>
  sendToChannel(dir, loadMessages(dir, readSettledConfig(dir).language).t(key, values), { target: targetOf(chat), ...opts });

/** Starts the background process. `ipc` lets it say here how the start went; without it, it says so in the chat. */
export function holdLogin(dir: string, server: string, chat: string, user: string, message: string | undefined, ipc = false) {
  const held = spawn(process.execPath, [import.meta.path, server, '--chat', chat, '--user', user, ...(message ? ['--reply-to', message] : []), '--hold'],
    { cwd: path.dirname(dir), detached: true, stdio: ['ignore', 'ignore', 'ignore', ipc ? 'ipc' : 'ignore'] });
  held.unref();
  return held;
}

/** Why this server cannot be signed in to now, or null. Starting a sign-in drops one that works, so Claude Code has to say it needs one. */
function notNow(dir: string, server: string): string | null {
  const { stdout, stderr } = spawnSync('claude', ['mcp', 'get', server], { cwd: path.dirname(dir), encoding: 'utf8', timeout: 30_000 });
  const said = Bun.stripANSI(`${stdout ?? ''}\n${stderr ?? ''}`).trim();
  const status = /^\s*Status:\s*(.+)$/m.exec(said)?.[1] ?? said.split('\n')[0]!;
  return /needs authentication/i.test(status) ? null : status || 'no answer from claude mcp get';
}

async function hold(dir: string, server: string, sender: Sender, message: string | undefined): Promise<void> {
  const { source, chatId, conversation: chat, verified: user } = sender;
  // A relay sends what answers no message to its own default place. `!mcp login` has no other answer, the agent writes one too.
  const answer = { replyTo: message, final: !process.send };
  /** To the agent's own call when it waits for the start, else to the chat. */
  const report = async (reason: string, key?: MessageKey, values: Record<string, string> = {}) => {
    if (process.send) process.send(reason);
    else if (key) await tell(dir, chat, key, values, answer);
  };
  // Without the message's id a send script, such as the relay's, may choose the chat itself. The link is sent by this same config.
  const config = readConfigOrNull(dir);
  if (!config || (!message && config.channels?.[source]?.send_script)) {
    await report('add --reply-to with the message_id of the request, so the link goes to this chat only', 'mcp_login_no_sender');
    return;
  }
  if (!acquireLock(lockFile(dir))) { await report('another sign-in is waiting, for a few minutes at most', 'mcp_login_busy'); return; }
  // Other lock users in another process namespace, such as a sandboxed shell, take one over that is not touched for two minutes.
  const alive = setInterval(() => { try { fs.utimesSync(lockFile(dir), new Date(), new Date()); } catch { /* it ends below */ } }, 30_000);
  let login: ReturnType<typeof Bun.spawn> | undefined;
  try {
    for (const file of leftBy(dir)) fs.rmSync(file, { force: true });
    const reason = notNow(dir, server);
    if (reason) { await report(reason, 'mcp_login_not_needed', { server, status: reason }); return; }
    // Claude Code signs in only on a terminal. A wide one keeps the link on one line.
    let screen = '';
    const text = new TextDecoder();
    login = Bun.spawn(['claude', 'mcp', 'login', server, '--no-browser'], {
      cwd: path.dirname(dir), terminal: { cols: 8000, rows: 50, data: (_, bytes) => { screen += text.decode(bytes, { stream: true }); } },
    });
    const link = () => /(https?:\/\/\S+[?&]redirect_uri=\S+)\s/.exec(Bun.stripANSI(screen))?.[1];
    for (const end = Date.now() + LINK_WAIT_MS; !link() && login.exitCode === null && Date.now() < end;) await Bun.sleep(100);
    const url = link();
    const back = url && URL.parse(URL.parse(url)?.searchParams.get('redirect_uri') ?? '');
    if (!url || !back || !/^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(back.hostname)) {
      await report('Claude Code gave no sign-in link', 'mcp_login_ended', { server });
      return;
    }
    // A link that did not arrive ends it: it is never handed to the model instead.
    if (!(await tell(dir, chat, 'mcp_login_link', { server, url, minutes: String(SIGN_IN_MINUTES) }, { ...answer, sensitive: true, config })).ok) {
      await report('the link did not reach the chat. It can be done at the agent\'s terminal with /mcp', 'mcp_login_ended', { server });
      return;
    }
    const until = Date.now() + SIGN_IN_MINUTES * 60_000;
    writeFileAtomic(waitingFile(dir), JSON.stringify({ chat, user, callback: back.origin + back.pathname, until } satisfies Waiting) + '\n');
    await report('');
    const taken = () => readJson(leftBy(dir)[1]!);
    // A signal leaves `exitCode` null, so the end of the process is what counts.
    let over = false;
    const exited = login.exited.then(() => { over = true; });
    while (!over && Date.now() < until && !taken()?.failed) await Promise.race([exited, Bun.sleep(500)]);
    // An address pasted in time may still be finishing. One it did not answer may be ending it on its own.
    const claimed = taken();
    if (claimed) await Promise.race([exited, Bun.sleep(claimed.failed ? 2000 : 20_000)]);
    // The end answers the message with the address. With none, it is a late answer to the request, whose turn is over.
    const pasted: string | undefined = taken()?.pasted ?? undefined;
    const end = pasted ? { replyTo: pasted, final: true } : { replyTo: message, late: true };
    if (login.exitCode !== 0) { await tell(dir, chat, 'mcp_login_ended', { server }, end); return; }
    // Its reply is the one line that says the tool is connected.
    let queued = false;
    try {
      queued = enqueue(dir, { source: 'chat', by: 'mcp-login', purpose: `mcp-login:${server}`, commands: [{ command: '/mcp', arg: `reconnect ${server}` }],
        reply_to: { source, chat_id: chatId, thread: parseKey(chat).thread, message_id: end.replyTo, late: end.late }, sender }).status === 'queued';
    } catch { /* said below */ }
    if (!queued) await tell(dir, chat, 'mcp_login_done', { server }, end);
  } finally {
    clearInterval(alive);
    login?.kill();
    for (const file of leftBy(dir)) fs.rmSync(file, { force: true });
    releaseLock(lockFile(dir));
  }
}

/** Whether the agent would stay out of this message, as the conversation and reply stages decide it for any other: a muted task thread, or a chat set to listen with no work of its own. */
async function overheard(dir: string, config: any, env: ChannelEnvelope, chat: string): Promise<boolean> {
  let here: Task[] = [];
  try { here = conversationRecords(dir).filter(task => task.conversation === chat); } catch { /* an unreadable task file: the chat's own setting decides */ }
  const open = here.filter(task => task.status === 'open');
  let quiet: boolean;
  if (here.length && await classifyChat(dir, config, env.sourceKey, env.chatId, env.thread) === 'thread') {
    // Its work decides before a question does, and it stays the agent's after the task closes.
    const work = open.filter(task => !agentQuestion(task));
    quiet = open.length ? work.length < 2 && (work[0] ?? open[0]!).muted : here.sort((a, b) => a.closed_at!.localeCompare(b.closed_at!)).at(-1)!.muted;
  } else quiet = !open.some(task => task.kind !== 'proposal') && await isPassiveChat(dir, config, env.sourceKey, env.chatId);
  return quiet && !await isSelfMentioned(dir, config, env.sourceKey, env.chatId, env.body, env);
}

/** A pasted address, from the mod. It counts once, in time, and only from the person who asked, in the same chat. */
export async function takeAddress(dir: string, prompt: string): Promise<void> {
  const config = readConfigOrNull(dir);
  const env = parseChannelEnvelope(prompt, config);
  if (!env) return;
  const sender = await envelopeSender(dir, config, env);
  const verdict = may(config, accessPolicy(config), sender, 'login:tools');
  if (verdict.reason === 'not_admitted') return;
  const pasted = CALLBACK_ADDRESS.exec(env.body)?.[0].replaceAll('&amp;', '&').replace(/^(?!https?:)/i, 'http://') ?? '';
  const address = URL.parse(pasted);
  const file = waitingFile(dir);
  const waiting: Waiting | null = readJson(file);
  const back = URL.parse(waiting?.callback ?? '');
  let taken = false;
  if (verdict.allowed && address && back && waiting && waiting.chat === sender.conversation && waiting.user === sender.verified
    && Date.now() < waiting.until && address.port === back.port && address.pathname === back.pathname) {
    try {
      // Only one paste wins the rename.
      fs.renameSync(file, `${file}.taken`);
      writeFileAtomic(`${file}.taken`, JSON.stringify({ ...waiting, pasted: env.messageId }) + '\n');
      taken = true;
      const answer = await fetch(back.href + address.search, { redirect: 'manual', signal: AbortSignal.timeout(15_000) }).catch(() => null);
      // It ended meanwhile, with its own answer to this message, and another may be waiting now.
      if (readJson(`${file}.taken`)?.until !== waiting.until) return;
      if (answer?.status === 400) {
        // Claude Code refuses the address of another sign-in and keeps waiting for its own.
        taken = false;
        fs.renameSync(`${file}.taken`, file);
      } else if (!answer?.ok) {
        // The waiting process ends it, and says so once.
        writeFileAtomic(`${file}.taken`, JSON.stringify({ ...waiting, pasted: env.messageId, failed: true }) + '\n');
      }
    } catch { /* used already, or it ended meanwhile */ }
  }
  const waitsHere = waiting?.chat === sender.conversation && Date.now() < waiting.until;
  if (taken || (!waitsHere && await overheard(dir, config, env, sender.conversation))) return;
  await tell(dir, sender.conversation, 'mcp_login_no_match', {}, { replyTo: env.messageId ?? undefined, final: true });
}

if (import.meta.main) {
  const [server = '', ...rest] = process.argv.slice(2);
  const value = (flag: string) => { const at = rest.indexOf(flag); return at < 0 ? '' : rest[at + 1] ?? ''; };
  const [chat, user, message] = [value('--chat'), value('--user'), value('--reply-to') || undefined];
  if (server.startsWith('-') || !mcpArg(`login ${server}`) || !chat || !user) exitError('usage: mcp-login <server> --chat <key> --user <id>');
  const dir = hermitDir();
  const config = readConfigOrNull(dir);
  const { source, chat: chatId } = parseKey(chat);
  // The settings gate, or the message `!mcp login` came in, showed that this person asked. Whether they may is checked here for both.
  const sender: Sender = { source, conversation: chat, chatId, parent: await parentChat(dir, config, source, chatId), user, verified: user, alone: true };
  const { allowed, who } = may(config, accessPolicy(config), sender, 'login:tools');
  if (rest.includes('--hold')) { if (allowed) await hold(dir, server, sender, message); }
  else {
    const reason = !allowed ? `this person may not sign tools in: ${openToWords(who)}. Tell them in one line, in their language, who can ask`
      : !modLoadedForResident(dir) ? 'the core mod has not loaded, so a pasted address could not be taken' : await new Promise<string>((resolve) => {
        // An empty reason: the chat has the link.
        holdLogin(dir, server, chat, user, message, true).on('message', said => resolve(String(said))).on('error', () => resolve('it did not start'))
          .on('exit', () => resolve('it ended before the link was sent'));
      });
    printJson(reason ? { status: 'not_started', reason } : { status: 'link_sent' });
  }
  // The terminal it opened keeps the process alive.
  process.exit(0);
}
