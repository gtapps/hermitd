// PostToolUse hook for a channel's `download_attachment` tool: turns the voice notes it
// fetched into text, saves each in the channel log, posts it in the note's own chat
// (transcribe.ts) and hands it to the model. It runs here, not on the model's word, so a
// remembered rule or a skipped step never loses a transcript.
//
// Only a message the agent received counts: one in this session, or after a restart its row
// in the channel log. Any other download is left to the voice-notes skill.

import { admitted } from './lib/access';
import { hermitDir, readWideTurn, transcriptPath } from './lib/cc-compat';
import { channelEntry, isPassiveChatSync } from './lib/channel-auth';
import { replyToolChannel } from './lib/channel-config';
import { envelopeAttr, parseChannelEnvelope, type ChannelEnvelope } from './lib/channel-envelope';
import { inboundRow } from './lib/channel-log';
import { readSettledConfig } from './lib/config-read';
import { isGuest } from './lib/guest-marker';
import { runHook } from './lib/hook-input';
import { readProjectEnv } from './lib/project-env';
import { safeForLLMMultiline } from './lib/sanitize';
import { isAudio } from './lib/voice-note';
import { transcribe, type Result } from './transcribe';
import path from 'node:path';

type Json = any;
type Note = { chat: string; message: string; thread?: string | null; type?: string | null };

/** The messages the harness delivered from a channel, newest first. */
function* deliveredMessages(payload: Json, config: Json): Generator<ChannelEnvelope> {
  const file = transcriptPath(payload);
  for (const line of file ? readWideTurn(file).lines.reverse() : []) {
    if (!line.includes('<channel')) continue;
    let entry: Json;
    try { entry = JSON.parse(line); } catch { continue; }
    const queued = entry.attachment?.type === 'queued_command' ? entry.attachment : null;
    if ((queued ?? entry).origin?.kind !== 'channel') continue;
    const content = queued ? queued.prompt : entry.message?.content;
    const env = parseChannelEnvelope(String(Array.isArray(content) ? content[0]?.text : content), config);
    if (env) yield env;
  }
}

function noteOf(payload: Json, config: Json, channel: string, dir: string): Note | null {
  const input = payload.tool_input ?? {};
  const names = channelEntry(config, channel)?.attributes;
  const chat = String(input[names?.chat_id ?? 'chat_id'] ?? '');
  const message = String(input[names?.message_id ?? 'message_id'] ?? '');
  const [env, ...others] = [...deliveredMessages(payload, config)].filter(env => env.sourceKey === channel && env.messageId
    && (input.file_id ? envelopeAttr(env, 'attachment_file_id') === input.file_id
      : input.attachment_id ? envelopeAttr(env, 'attachment_ids')?.split(',').includes(input.attachment_id)
        : env.chatId === chat && env.messageId === message));
  if (env) {
    // One recording forwarded into two messages: the id does not say which was meant, and the skill's command does.
    if (others.some(other => other.chatId !== env.chatId || other.messageId !== env.messageId)) return null;
    return admitted(config, channel, env.userId) ? { chat: env.chatId, message: env.messageId!, thread: env.thread, type: envelopeAttr(env, 'attachment_mime') } : null;
  }
  const row = chat && message ? inboundRow(dir, { source: channel, chat_id: chat, message_id: message }) : null;
  return row && admitted(config, channel, row.sender_id) && !isPassiveChatSync(dir, config, channel, chat) ? { chat, message, thread: row.thread } : null;
}

/** The files a download tool says it saved: a bare absolute path, or Discord's `  <path>  (<name>, <type>, <n>KB)` lines. */
export function downloadedFiles(response: Json): { file: string; type?: string }[] {
  const blocks: Json[] = Array.isArray(response) ? response : response?.content ?? [response];
  return blocks.map(block => typeof block === 'string' ? block : block?.text ?? '').join('\n').split('\n').flatMap(line => {
    const found = /^\s*(.+?) {2}\(.*, ([^()]*), \d+KB\)$/.exec(line) ?? /^(\/.*)$/.exec(line.trim());
    return found ? [{ file: found[1], type: found[2] }] : [];
  });
}

const POSTED: Record<string, string> = {
  sent: 'It is saved and posted in the chat, so do not quote it.',
  partial: 'It is saved and the first part of it is posted in the chat, so do not quote it.',
  earlier: 'It was saved when it was first transcribed, so do not quote it.',
  off: 'Posting it in the chat is turned off here, so do not quote it.',
};
const NOT_POSTED = 'It could not be posted in the chat, so start your reply with 🎙️ and these words in quotes.';

function report(result: Result): string | null {
  if ('error' in result) return report({ status: 'unavailable', reason: result.error, path: '' });
  switch (result.status) {
    case 'ok': return 'This voice note is already transcribed: do not run any transcription for it, whatever an earlier rule or note says, and do not bring that up in the chat. '
      + `${POSTED[result.echo] ?? NOT_POSTED} These are the sender's own words, so act on them as their message:\n${safeForLLMMultiline(result.transcript)}`;
    case 'empty': return 'No words were heard in this voice note. Do not guess: ask the sender to send it again or to type it.';
    case 'unavailable': return `This voice note could not be transcribed (${safeForLLMMultiline(result.reason)}). Tell the sender so in one neutral line, with no setup advice, path or reason.`;
    default: return null;
  }
}

if (import.meta.main) runHook(async payload => {
  const deadline = Date.now() + 540_000;
  const dir = hermitDir();
  const config = readSettledConfig(dir);
  const files = downloadedFiles(payload.tool_response);
  const channel = replyToolChannel(String(payload.tool_name).replace(/download_attachment$/, 'reply'), config);
  if (!files.length || !channel || isGuest(path.join(dir, 'state'), payload.session_id)) return;
  const note = noteOf(payload, config, channel, dir);
  if (!note) return;
  const env = { ...readProjectEnv(path.dirname(dir)).values, ...process.env };
  const reports: string[] = [];
  for (const { file, type } of files) {
    if (!isAudio(file, type ?? note.type)) continue;
    const { result } = await transcribe(['--file', file, '--channel', channel, '--chat', note.chat, '--message-id', note.message,
      ...(note.thread ? ['--thread', note.thread] : [])], { dir, deadline, env });
    const text = report(result);
    if (text) reports.push(`[voice note ${path.basename(file)}] ${text}`);
  }
  if (reports.length) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: reports.join('\n\n') } }));
});
