// Notification hook (matcher "permission_prompt"), registered in the resident's launch
// overlay. Claude Code fires it a few seconds after a permission prompt opens and nobody
// has answered. A prompt holds the whole turn, and a chat message sent meanwhile is not
// seen until the prompt closes, so an operator who only watches chat would otherwise see
// silence. This sends one notice naming what waits and where to answer it. It claims
// nothing about chat, since a channel plugin can relay the prompt without core knowing.
// When the permission relay is known to reach a paired user, that user already has the
// prompt in chat and nothing is sent.
//
// Notify only: it never answers or dismisses the prompt. Fail-open: every path exits 0
// with no stdout. An operator who wants other wording sets `notices.prompt_waiting: false`
// and adds their own Notification hook.

import fs from 'node:fs';
import path from 'node:path';
import { hermitDir, sessionId } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { channelLikelyDown } from './lib/channel-health';
import { appendMaintainerFindings, sendOperatorNotice } from './lib/channel-send';
import { isGuest } from './lib/guest-marker';
import { runHook } from './lib/hook-input';
import { acquireLock, releaseLock } from './lib/lockfile';
import { loadMessages } from './lib/messages';
import { permissionRelayReachesAnyone } from './lib/permission-relay';
import { clip, safe } from './lib/sanitize';
import { resolve as resolveOutboundChannel, resolveMaintainerTarget } from './resolve-outbound-channel';

type Json = any;

// One notice per prompt: Claude Code can fire again for the same open prompt.
export const DEDUP_WINDOW_MS = 60_000;
const TAIL_BYTES = 256 * 1024;
const STEP_MAX_LEN = 160;
const LOCK_STALE_MS = 10_000;

const markerPath = (dir: string) => path.join(dir, 'state', 'prompt-waiting.json');

/** The tool call the prompt holds: the last tool_use in the transcript tail with no result yet.
 *  Only the tool name and the model's own description, never the command or file content. */
export function waitingStep(transcriptPath: unknown): string | null {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  let text: string;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const answered = new Set<string>();
  let pending: Json = null;
  for (const line of text.split('\n')) {
    let entry: Json;
    try { entry = JSON.parse(line); } catch { continue; }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') answered.add(part.tool_use_id);
      if (part?.type === 'tool_use' && entry.type === 'assistant' && typeof part.id === 'string') pending = part;
    }
  }
  if (!pending || answered.has(pending.id)) return null;
  const name = safe(typeof pending.name === 'string' ? pending.name : '');
  if (!name) return null;
  const description = typeof pending.input?.description === 'string' ? safe(pending.input.description) : '';
  return clip(description ? `${name}: ${description}` : name, STEP_MAX_LEN);
}

/** Claims this prompt's notice; false while an earlier notice is inside the window. */
export function claimNotice(dir: string, now: number): boolean {
  const file = markerPath(dir);
  const lock = `${file}.lock`;
  let held = false;
  try { held = acquireLock(lock, LOCK_STALE_MS); } catch { return false; }
  if (!held) return false; // a peer hook is sending this notice
  try {
    try {
      const at = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8'))?.at);
      if (Number.isFinite(at) && now - at < DEDUP_WINDOW_MS && now >= at) return false;
    } catch { /* absent or unreadable: claim it */ }
    fs.writeFileSync(file, JSON.stringify({ at: new Date(now).toISOString() }) + '\n');
    return true;
  } finally {
    releaseLock(lock);
  }
}

/** The notice text, or null when this payload should send nothing. */
export function composeNotice(payload: Json, dir: string, config: Json, env: NodeJS.ProcessEnv, now: number): string | null {
  if (payload?.notification_type !== 'permission_prompt') return null;
  if (env.HERMIT_MANAGED !== '1') return null; // an attended session shows the prompt itself
  if (config.always_on !== true || config.notices?.prompt_waiting === false) return null;
  if (!fs.existsSync(path.join(dir, 'state'))) return null;
  if (isGuest(path.join(dir, 'state'), sessionId(payload))) return null;
  // The relay already put Allow / Deny in front of a paired user; a second message adds nothing.
  if (permissionRelayReachesAnyone(dir, config)) return null;
  if (!claimNotice(dir, now)) return null;
  const m = loadMessages(dir, config.language);
  const text = m.t('prompt_waiting_terminal');
  const step = waitingStep(payload.transcript_path);
  return step ? `${text}\n\n${step}` : text;
}

if (import.meta.main) await runHook(async (payload) => {
  const dir = hermitDir();
  const config = readSettledConfig(dir);
  const text = composeNotice(payload, dir, config, process.env, Date.now());
  if (!text) return;
  // The same route as the watchdog's stall notice: the maintainer chat, else the primary chat.
  const target = resolveMaintainerTarget(config.channels) ?? resolveOutboundChannel(config.channels);
  if (target && !channelLikelyDown(dir, target.id)) {
    const sent = await sendOperatorNotice(dir, { maintainer: { text, fallback: 'client' } });
    // A failed primary-chat send records to Findings below.
    if (sent.maintainer?.route !== 'client' || sent.maintainer.delivered) return;
  }
  appendMaintainerFindings(dir, text, 'prompt-waiting');
});
