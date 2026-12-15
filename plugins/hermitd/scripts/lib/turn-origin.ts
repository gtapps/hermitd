import { readConfigOrNull } from './config-read';
import { senderRole, atLeast } from './channel-auth';
import { conversationKey, isKey } from './conversation-key';
import { parseChannelEnvelope } from './channel-envelope';
import {
  readTurn, readWideTurn, transcriptPath, dispatchIndex, dispatchTool, turnPromptText,
} from './cc-compat';
import { notificationKind, wakeOwners } from './trigger-source';
import { clip, safeForLLM } from './sanitize';

type Json = any;

export type RoutineOrigin = { kind: 'terminal'; proven: boolean } | { kind: 'unknown' }
  | { kind: 'channel'; key: string; primary: boolean; controller: boolean; proven: boolean; requester?: string; user: string | null;
    /** Read from a wake (a fire, a watch event, a hand-back), not from a message a sender wrote in this turn. */
    wake?: true };

export type TurnOriginSummary = {
  kind: 'terminal' | 'channel' | 'unknown';
  primary: boolean;
  proven: boolean;
  wake: boolean;
  operator: boolean;
};

type TurnPrompt = ReturnType<typeof readTurn>['prompt'];
const UNLINKED: RoutineOrigin = { kind: 'terminal', proven: false };
/** Completion notifications followed back to the turn that started the work, at most. */
const DISPATCH_HOPS = 3;

/**
 * A wake runs as the chat its routines or watches are bound to: a turn from that chat by
 * a member, with no sender present. Unbound work keeps the unlinked reading, and a wake
 * whose ids name more than one chat, or bound and unbound work together, is unknown.
 */
function wakeOrigin(owners: { routines: string[]; watches: string[] }, config: Json, joined: boolean): RoutineOrigin {
  const find = (list: unknown, id: string) => (Array.isArray(list) ? list : []).find((item: Json) => item?.id === id);
  // A fired id no longer in config (the run removed its own routine or watch) proves no chat:
  // reading it as unbound would let the rest of the run change any routine silently.
  const chatOf = (list: unknown, id: string) => { const item = find(list, id); return item ? item.chat ?? null : undefined; };
  const chats = new Set<unknown>([
    ...owners.routines.map(id => chatOf(config?.routines, id)),
    ...owners.watches.map(id => chatOf(config?.monitors, id)),
  ]);
  if (chats.has(undefined)) return { kind: 'unknown' };
  if (chats.size !== 1) return { kind: 'unknown' };
  const [key] = chats;
  if (key === null) return UNLINKED;
  return isKey(key) ? { kind: 'channel', key, primary: false, controller: false, user: null, proven: !joined, wake: true } : { kind: 'unknown' };
}

/**
 * The origin of the turn `prompt` opened. A channel envelope is its sender; a typed prompt
 * is the terminal; a wake is its routine's or watch's chat; a completion notification is
 * the turn that dispatched the agent, followed back up to `hops` times, so work a chat
 * started keeps that chat's authority. Anything else is an unlinked wake: terminal, unproven.
 * Null when a dispatch is not in `lines`, so the caller can look again in a wider read.
 */
function originAt(lines: string[], prompt: TurnPrompt, config: Json, hops: number): RoutineOrigin | null {
  if (!prompt.boundaryFound) return { kind: 'unknown' };
  const env = parseChannelEnvelope(prompt.text, config);
  if (env) {
    const role = senderRole(config, env.source, env.userId, env.chatId);
    if (role === 'none') return { kind: 'unknown' };
    return { kind: 'channel', key: conversationKey(env.sourceKey, env.chatId, env.thread),
      primary: role === 'operator',
      controller: atLeast(role, 'controller'),
      user: env.userId,
      // A display name is sender-chosen, so the ID that sent it rides along.
      requester: env.userName ? clip(safeForLLM(env.userName).trim(), 100) : undefined,
      proven: !prompt.joined };
  }
  if (prompt.typed) return { kind: 'terminal', proven: !prompt.joined };
  let opener: Json;
  try { opener = JSON.parse(lines[prompt.index]); } catch {}
  const owners = wakeOwners(prompt.text, opener);
  if (owners) return wakeOrigin(owners, config, prompt.joined);
  // Only a completion hands work back. A Monitor event (a heartbeat) carries the task id of
  // the monitor too, but the turn that armed the monitor did not ask for this wake.
  if (hops === 0 || notificationKind(prompt.text) !== 'completion') return UNLINKED;
  // A Monitor that ends reports with a status as well; the turn that armed it did not ask for this one either.
  if (dispatchTool(lines, prompt) === 'Monitor') return UNLINKED;
  const at = dispatchIndex(lines, prompt);
  const earlier = at === null ? null : turnPromptText(lines, at);
  if (!earlier?.boundaryFound) return null;
  const origin = originAt(lines, earlier, config, hops - 1);
  if (!origin) return null;
  // A hand-back is not the typed turn itself, and a prompt that joined it unproves a chat.
  if (origin.kind === 'terminal') return UNLINKED;
  return origin.kind === 'channel' ? { ...origin, proven: origin.proven && !prompt.joined, wake: true } : origin;
}

/**
 * A terminal requires a readable turn boundary without a channel envelope; all unproven origins ask.
 * `proven` says the reading holds for the whole turn: a person typed a terminal turn, or a chat
 * (directly, through a bound routine or watch, or through work it dispatched) opened it, and no
 * wake or other sender joined.
 */
export function resolveTurnOrigin(
  payload: Json,
  dir: string,
  readCachedTurn: (tPath: string) => ReturnType<typeof readTurn> = readTurn,
): RoutineOrigin {
  try {
    const tPath = transcriptPath(payload);
    if (!tPath) return { kind: 'unknown' };
    const { lines, prompt } = readCachedTurn(tPath);
    if (!prompt.boundaryFound) return { kind: 'unknown' };
    const config = readConfigOrNull(dir);
    // A dispatch older than the tail is looked for once more at the cap, as readTurn does for a boundary.
    const origin = originAt(lines, prompt, config, DISPATCH_HOPS);
    if (origin) return origin;
    const wide = readWideTurn(tPath);
    return originAt(wide.lines, wide.prompt, config, DISPATCH_HOPS) ?? UNLINKED;
  } catch {
    return { kind: 'unknown' };
  }
}

export function isOperatorTurn(origin: RoutineOrigin): boolean {
  return (origin.kind === 'terminal' && origin.proven)
    || (origin.kind === 'channel' && origin.primary && origin.proven && !origin.wake);
}

export function summarizeTurnOrigin(origin: RoutineOrigin): TurnOriginSummary {
  return {
    kind: origin.kind,
    primary: origin.kind === 'channel' ? origin.primary : false,
    proven: origin.kind === 'unknown' ? false : origin.proven,
    wake: origin.kind === 'channel' ? Boolean(origin.wake) : false,
    operator: isOperatorTurn(origin),
  };
}
