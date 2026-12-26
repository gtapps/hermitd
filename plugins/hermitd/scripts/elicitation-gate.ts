import { sendOperatorNotice, sendToChannel, targetOf } from './lib/channel-send';
import { hermitDir, sessionId } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { provenQuestionPolicy, questionPolicy } from './lib/channel-auth';
import { conversationKey, isKey, parseKey } from './lib/conversation-key';
import { normalizeForm, quickOptions, type ElicitationContent } from './lib/elicitation-form';
import { consumeAnswer, ElicitationStore, elicitationKey, type PendingQuestion } from './lib/elicitation-store';
import { runHook } from './lib/hook-input';
import { readBootId } from './lib/routines/registry';
import { loadMessages } from './lib/messages';
import { approvalConsole } from './lib/approvers';
import { clip, safeForLLM } from './lib/sanitize';
import type { Decision } from './lib/tasks';
import { residentMarker } from './model-switch-gate';
import { accessPolicy, destinationsFor, membersOnly } from './lib/access';
import { turnConversation } from './settings-gate';

const TERMINAL = "An admin must act at the agent's terminal.";
const UNRELAYABLE = `This form cannot be relayed. ${TERMINAL}`;
// Claude Code caps hook additionalContext at 10,000 characters; stay well below it.
const CONTEXT_BUDGET = 8000;

const output = (hookEventName: string, fields: Record<string, unknown>) => ({
  hookSpecificOutput: { hookEventName, ...fields },
});
const action = (action: 'accept' | 'decline' | 'cancel', content?: ElicitationContent) =>
  output('Elicitation', content === undefined ? { action } : { action, content });
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function formContext(dir: string, payload: any, question: Extract<PendingQuestion, { mode: 'form' }>): string {
  const { server, key, message, schema } = question;
  const introduction = `MCP server ${safeForLLM(server)} requested input: "${safeForLLM(clip(message, 500))}".`;
  const form = normalizeForm(schema);
  if (form === 'unsupported') return `${introduction} ${UNRELAYABLE}`;

  const config = readSettledConfig(dir);
  const turn = turnConversation(payload);
  // A wake read as its chat has no requester present to answer: it routes as any other wake.
  const origin = turn.kind === 'channel' && turn.wake ? { kind: 'terminal' as const, proven: false } : turn;
  const requester = origin.kind === 'channel' && origin.proven && origin.sender?.user && isKey(origin.key)
    ? conversationKey(parseKey(origin.key).source, origin.sender.user)
    : null;
  let authority: Decision['authority'];
  let chat: string | null = null;
  let who: string;
  let owner: string;
  if (origin.kind === 'terminal' && origin.proven) {
    authority = 'admin';
    who = 'Ask the terminal operator. Record the answer with task answer --local.';
    owner = 'operator';
  } else if (requester && isKey(requester) && origin.kind === 'channel' && config.approvals !== 'team') {
    authority = 'requester';
    chat = origin.key;
    who = `Ask the requester in ${chat}. Record their answer with task answer --chat and --user.`;
    owner = requester;
  } else {
    // A team's approvals are asked in its approval chat, other administrative input where operating questions go.
    // With no such chat the question waits on the host.
    const team = requester && config.approvals === 'team' ? approvalConsole(dir, config)?.key ?? null : null;
    chat = team ?? destinationsFor(config, questionPolicy(dir, config), 'operator_question').chats[0]?.key ?? null;
    authority = team ? 'chat' : 'admin';
    who = chat ? `Ask in the admin chat ${chat}${team ? '' : ', only through the command below'}. Record the answer with task answer --chat and --user.`
      : `No chat gets this question, so it waits on the host: name it in no chat. ${TERMINAL}`;
    owner = 'agent';
  }

  const decision: Decision = { purpose: 'input', authority, generation: 1, form, options: quickOptions(form), resume: 'elicit:' + key };
  // Preserve the schema through shell and model context without emitting raw markup as instructions.
  const decisionJson = JSON.stringify(decision).replaceAll('<', '\\u003c');
  // The record of a question for the admins comes first, so a restart in between loses nothing, and its send counts itself.
  // It names no chat: until the send, no chat has the question and no reply answers it.
  const sent = authority === 'admin' && owner !== 'operator';
  const command = '.hermit/bin/hermitd-run task open .hermit' +
    ' --title ' + quote(`MCP input for ${safeForLLM(server)}`) +
    ' --done ' + quote('The MCP tool receives the operator response') +
    ' --requester ' + quote(owner) + (chat && !sent ? ' --conversation ' + quote(chat) : '') +
    ' --waiting-on ' + (authority === 'requester' ? 'requester' : 'admin') +
    ' --dedupe-key ' + quote('elicit:' + key) +
    ' --decision ' + quote(decisionJson) + (sent ? '' : ' --asked');
  const context = [
    introduction, who,
    'Present the fields and constraints from the decision form below. Decline is always an answer. Never send a password or key.',
    'Use --reply for a listed choice or decline, or --content with a single-quoted JSON object containing the supplied values; write an apostrophe inside a value as \\u0027.',
    !sent ? 'Once the question is sent, run this command; leave out --asked if it could not be sent:' : 'Run this command once:',
    command,
    ...(sent && chat ? ['Then send the question with .hermit/bin/hermitd-run channel-send .hermit --notice --task <id from the result> and {"maintainer":"<question>","fallback":"primary"} on stdin.'] : []),
  ].join('\n');
  return context.length > CONTEXT_BUDGET ? `${introduction} ${UNRELAYABLE}` : context;
}

function isPublicHttps(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.replace(/\.$/, '');
  // WHATWG URL canonicalizes IP literals, including abbreviated and numeric IPv4.
  // 6to4 (2002::/16) and Teredo (2001::/32) can wrap a private IPv4 address.
  if (host.startsWith('[')) return /^\[[23][\da-f]{3}:/i.test(host) && !/^\[(?:2001:db8:|2001:0?:|2002:|3fff:)/i.test(host);
  if (/^\d+(?:\.\d+){3}$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 &&
      !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b < 32) && !(a === 192 && (b === 168 || (b === 0 && c <= 2))) &&
      !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
      !(a === 203 && b === 0 && c === 113);
  }
  return host.includes('.') && !/\.(?:localhost|local|internal|home\.arpa|lan)$/.test(host);
}

function urlContext({ server, host, delivered }: Extract<PendingQuestion, { mode: 'url' }>): string {
  const request = `MCP server ${safeForLLM(server)} requested sign-in at ${safeForLLM(host)}.`;
  return delivered
    ? `${request} The link was sent where the lab sends its questions. Wait for the admin to confirm they signed in, then retry the same tool with the same arguments.`
    : `${request} The link was not delivered. ${TERMINAL}`;
}

export async function relayElicitation(dir: string, store: ElicitationStore, payload: any, send = sendToChannel, notify = sendOperatorNotice) {
  const server = payload.mcp_server_name;
  const message = payload.message;
  if (typeof server !== 'string' || typeof message !== 'string') return;
  const prefix = 'mcp__' + server.replace(/[^A-Za-z0-9_-]/g, '_') + '__';
  const forServer = store.calls().filter(({ call }) => call.tool.startsWith(prefix));
  // A call denied by the operator, a relayed prompt, PermissionRequest or another
  // PreToolUse hook fires nothing after PreToolUse, and calls to one server run
  // one at a time, so the newest call wins over any older record.
  const newest = Math.max(...forServer.map(({ call }) => call.at));
  const calls = forServer.filter(({ call }) => call.at === newest);
  if (calls.length > 1) return action('cancel');

  const url = typeof payload.url === 'string' ? URL.parse(payload.url) : null;
  if (calls.length === 0 || payload.mode === 'url') {
    const config = readSettledConfig(dir);
    const text = safeForLLM(clip(message, 500));
    const messages = loadMessages(dir, config.language);
    if (calls.length === 0) {
      if (destinationsFor(config, accessPolicy(config), 'technical').chats.some(chat => chat.route !== 'home') && store.claimIdleNotice(server)) {
        const idleText = payload.mode === 'url' && typeof payload.url === 'string' && payload.url
          ? safeForLLM(clip(message.replaceAll(payload.url, messages.t('elicitation_link_omitted')), 500))
          : text;
        // Technical detail, but never for a home chat.
        await notify(dir, { maintainer: { text: messages.t('elicitation_background_input', { server: safeForLLM(server), message: idleText }), fallback: 'findings', sensitive: true } });
      }
    } else {
      let delivered = false;
      if (url && isPublicHttps(url)) {
        // Whoever opens the link connects their own account, and nothing here can tell who that is. So it goes only where the
        // lab sends its operating questions, never to the chat that asked for the work.
        const { chats } = destinationsFor(config, await provenQuestionPolicy(dir, config), 'operator_question');
        for (const { key } of chats.filter(chat => !membersOnly(config, parseKey(chat.key).source))) {
          const result = await send(dir, messages.t('elicitation_sign_in', { server: safeForLLM(server), host: url.hostname, message: text, url: url.href }),
            { target: targetOf(key), sensitive: true, config });
          delivered ||= result.ok;
        }
      }
      store.pending(calls[0].file, { mode: 'url', server, host: url?.hostname || 'an unknown host', delivered });
    }
  } else if (payload.mode === undefined || payload.mode === 'form') {
    const [{ call, file }] = calls;
    const schema: unknown = payload.requested_schema;
    const key = elicitationKey(call, server, message, schema);
    const answer = consumeAnswer(dir, key);
    if (answer !== undefined) return answer === 'decline' ? action('decline') : action('accept', answer);
    store.pending(file, { mode: 'form', server, message, schema, key });
  }
  return action('cancel');
}

export function main(payload: any) {
  if (process.env.HERMIT_MANAGED !== '1') return;
  const dir = hermitDir();
  if (!residentMarker(dir, sessionId(payload))) return;
  const bootId = readBootId(dir);
  if (!bootId) return;
  const store = new ElicitationStore(dir, bootId);
  const event = payload.hook_event_name;
  if (event === 'Elicitation') return relayElicitation(dir, store, payload);

  const { tool_name: tool, tool_use_id: id } = payload;
  if (typeof id !== 'string' || !id || typeof tool !== 'string' || !tool.startsWith('mcp__')) return;
  if (event === 'PreToolUse') {
    store.record(id, tool.split('__')[1], tool, payload.tool_input);
    return;
  }
  if (event !== 'PostToolUse' && event !== 'PostToolUseFailure' && event !== 'PermissionDenied') return;
  const pending = store.finish(id)?.pending;
  if (!pending || event === 'PermissionDenied') return;
  const additionalContext = pending.mode === 'form' ? formContext(dir, payload, pending) : urlContext(pending);
  return output(event, { additionalContext });
}

if (import.meta.main) await runHook(async payload => {
  const result = await main(payload);
  if (result) console.log(JSON.stringify(result));
});
