// Who may approve tool use: the DM-paired approvers of the channel that hosts the
// admin console. One definition for the approval gate and for the records, so a
// request's answer and the native permission prompt never disagree about who an
// approver is. Nothing here names a channel plugin: the console is the lab's
// `approval_chat`, and its pairing list is that channel's own access file.

import fs from 'node:fs';
import path from 'node:path';
import { channelStateDir } from './channel-token';
import { parseKey } from './conversation-key';
import { accessPolicy, membersOnly } from './access';

type Json = any;

export type ApprovalConsole = { key: string; channel: string; chat: string; approvers: string[] };

/** The admin console exists only when the channel has DM-paired approvers. */
export function approvalConsole(dir: string, config: Json): ApprovalConsole | null {
  const key = accessPolicy(config).approval_chat;
  if (key === null) return null;
  const { source, chat } = parseKey(key);
  const entry = config.channels?.[source];
  if (!entry || entry.enabled === false || membersOnly(config, source)) return null;
  try {
    const access = JSON.parse(fs.readFileSync(path.join(channelStateDir(dir, source, entry), 'access.json'), 'utf8'));
    const approvers = Array.isArray(access.allowFrom) ? access.allowFrom.filter((id: unknown) => typeof id === 'string' && id.length > 0) : [];
    return approvers.length ? { key, channel: source, chat, approvers } : null;
  } catch { return null; }
}

/**
 * Is this sender a DM-paired approver? Their channel has to be the console's own,
 * because that is the list the permission relay delivers Allow / Deny to; a
 * pairing on another channel approves nothing. Without a console nobody is an
 * approver, and approval happens at the terminal or in the Claude app.
 */
export function isApprover(console: ApprovalConsole | null, source: string, userId: string | null | undefined): boolean {
  return !!console && !!userId && source === console.channel && console.approvers.includes(userId);
}
