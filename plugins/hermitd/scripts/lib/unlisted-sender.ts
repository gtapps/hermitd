// Someone the operator paired on the connector is missing from `channels.connector.allowed_users`.
// Their message is dropped before the model sees it, so this is what the operator and the person
// hear about it: one admin question, and one fixed line to the person, both only when the question
// is opened. `once` keeps the closed record as the memory of a No.
//
// Only the pairing id and the cleaned pairing label leave this file, never the message.

import { mutateTask } from './tasks';
import { sendQuestion } from './send-question';
import { loadMessages } from './messages';
import { allowedUserIds, channelEntry, senderRole } from './channel-auth';
import { envelopeAttr, type ChannelEnvelope } from './channel-envelope';
import { clip } from './sanitize';

const PAIRING_ID = /^[\w-]{1,64}$/;
const MAX_LABEL = 40;
// The prompt hook that calls this is stopped at 15 seconds.
const REPLY_TIMEOUT_MS = 2000;
const SEND_TIMEOUT_MS = 8000;

/** The label reaches a chat and a task title: no markup, mention, link or invisible character survives. */
export function cleanLabel(label: string | null): string {
  const text = (label ?? '').replace(/&(?:amp|lt|gt|quot|apos|#\d+);/g, ' ').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/[^\p{L}\p{M}\p{N}'’-]+/gu, ' ').trim();
  return clip(text, MAX_LABEL).trim();
}

async function replyOnConnector(envelope: ChannelEnvelope, text: string): Promise<void> {
  const socket = process.env.HERMIT_CONNECTOR_SOCKET;
  if (!socket) return;
  try {
    const res = await fetch('http://connector/replies', {
      unix: socket, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: envelope.chatId, text, reply_to: envelope.messageId }),
      signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
    });
    await res.body?.cancel();
  } catch { /* the question to the operator is what matters */ }
}

export async function askAboutUnlistedSender(dir: string, config: any, envelope: ChannelEnvelope): Promise<void> {
  const channel = envelope.sourceKey;
  const id = envelopeAttr(envelope, 'user_id');
  const allowed = allowedUserIds(config, channel);
  if (!allowed?.length || !id || !PAIRING_ID.test(id)) return;
  // A yes must only ever admit a member; validate-config already warns about an operator missing from the list.
  const admitted = { ...config, channels: { ...config.channels, [channel]: { ...channelEntry(config, channel), allowed_users: [...allowed, id] } } };
  if (senderRole(admitted, channel, id, envelope.chatId) === 'operator') return;

  const messages = loadMessages(dir, config.language);
  const label = cleanLabel(envelope.userName);
  const question = messages.t('unlisted_sender_question', { person: label ? `${label} (${id})` : id });
  const opened = mutateTask(dir, 'open', undefined, {
    requester: 'agent', title: question, done: 'Answer recorded', 'waiting-on': 'admin',
    'dedupe-key': `unlisted-sender:${channel}:${id}`, once: true,
    decision: JSON.stringify({ purpose: 'input', authority: 'admin', generation: 1, closes_on: ['no'], resume: `/hermitd:channel-access admit ${channel} ${id}` }),
  }, '') as { id?: string; created?: boolean };
  if (!opened.id || !opened.created) return;
  await replyOnConnector(envelope, messages.t('unlisted_sender_reply'));
  sendQuestion(dir, opened.id, question, SEND_TIMEOUT_MS);
}
