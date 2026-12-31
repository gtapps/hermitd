// trigger-source.ts — classify a turn's trigger source from its scanned text.
//
// Pure, side-effect-free (no module-level state): both cost-tracker.ts and
// transcript-digest.ts import it, and it must be safe to load in-process from any
// cwd without freezing paths the way cost-tracker's own module init does.
// channel-envelope.ts (the sole import) is likewise pure — a regex normalizer
// with no module-level state — so the load-anywhere guarantee holds.

import { normalizeChannelSource } from './channel-envelope';

type Json = any;

// Reduce a prompt to the sentinel line a wake actually delivered. Three frames carry
// one, and nothing else does:
//   Monitor event      <task-notification>…<event>SENTINEL</event>…</task-notification>
//                      (heartbeat-monitor.sh, lib/routines/due.ts)
//   Peer socket post   "Another Claude session sent a message:\n<cross-session-message …>
//                      SENTINEL</cross-session-message>…" ("Message from @<name>" for a
//                      named peer; the watchdog's wedge wake arrives this way,
//                      hermitd-watchdog.ts WEDGE_WAKE_TOKEN)
//   CronCreate prompt  the bare prompt itself, "[hermit-routine:<id>] Run: …"
//                      (lib/routines/arm.ts renderAnchorPrompt)
// Everything else — an operator prompt, a compaction-continuation summary, a subagent
// completion quoting its own output — reduces to its own trimmed text, where an
// anchored match then fails. A subagent completion has no <event> body at all, so it
// reduces to '' and can never be claimed by a sentinel rule; the channel and peer rules
// below are frame-anchored for the same reason (a completion whose <result> quotes a
// peer frame, or a compaction summary quoting a <channel> envelope, is not a delivery).
function sentinelLine(text: string): string {
  const t = text.trim();
  if (t.startsWith('<task-notification')) {
    const event = t.match(/<event>([\s\S]*?)<\/event>/);
    return event ? event[1].trim() : '';
  }
  if (isPeerFrame(t)) {
    const nl = t.indexOf('\n');
    const body = nl === -1 ? '' : t.slice(nl + 1).trim();
    // The harness wraps a socket post in <cross-session-message from=… from-name=…
    // from-mode=…> and appends a trailer after the close tag (verified against live
    // transcripts). The sentinel is that element's body, so unwrap it — otherwise the
    // watchdog's wedge wake reads as the wrapper text and never matches.
    const inner = body.match(/^<cross-session-message\b[^>]*>([\s\S]*?)<\/cross-session-message>/);
    return inner ? inner[1].trim() : body;
  }
  return t;
}

// Wake grammar shared by classifySource and wakeOwners. Routine ids share the config
// charset, plugin namespace separators included; watch ids have no colon.
const ROUTINE_DUE = /^ROUTINE_DUE((?:\s+\[hermit-routine:[A-Za-z0-9._:-]+\])+)/;
const ROUTINE_ID = /\[hermit-routine:([A-Za-z0-9._:-]+)\]/g;
const CRON_ROUTINE = /^\[hermit-routine:([A-Za-z0-9._:-]+)\]/;
const WATCH_EVENT = /^WATCH_EVENT \[hermit-watch:([A-Za-z0-9._-]+)\]/;
const WATCH_ERROR = /^WATCH_MONITOR_ERROR: ([A-Za-z0-9._-]+)(?:\s|$)/;

/**
 * A task notification is a Monitor event (`<event>`) or a background task's completion
 * (`<status>`, then `<result>`). Decided by whichever tag comes first: a completion's result
 * or an event's line can quote the other tag, but only after its own.
 */
function notificationKind(text: string): 'event' | 'completion' | null {
  const t = text.trim();
  if (!t.startsWith('<task-notification')) return null;
  const event = t.indexOf('<event>');
  const status = t.indexOf('<status>');
  if (event >= 0 && (status < 0 || event < status)) return 'event';
  return status >= 0 ? 'completion' : null;
}

const isPeerFrame = (t: string): boolean =>
  t.startsWith('Another Claude session sent a message') || t.startsWith('Message from @');

// Only the plugin-stamped opener counts, so a typed copy does not.
function recoveryRoutineId(t: string, opener?: Json): string | null {
  if (opener?.type !== 'user' || opener.origin?.kind !== 'plugin' || opener.origin?.name !== 'hermitd'
      || !/<command-name>\/?hermitd:hermit-routines<\/command-name>/.test(t)) return null;
  const args = t.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? '';
  return args.match(/^lost ([A-Za-z0-9._:-]+)@/)?.[1] ?? null;
}

// Classify a turn's trigger source from the text of its triggering entry. Only the
// marker-driven sources below are claimed; everything else is 'other' (the
// non-scheduled bucket, typically the largest in practice).
//
// Anchored on the delivered sentinel line, never containment: an operator prompt that
// merely discusses the heartbeat, or a compaction summary that quotes a routine id,
// was billed as a wake under the old containment rules, and the prose fallback minted
// buckets like `routine:has` from ordinary sentences. record-operator-action.ts matches
// the same sentinels anchored at the live input boundary; this is that grammar applied
// to retrospective cost attribution.
//
// Routine ids share the config charset, including plugin namespace separators.
// The strict charset here ([A-Za-z0-9._:-]+) rejects skill-template
// noise ([hermit-routine:*], <id> placeholders).
function classifySource(triggerText: string, opener?: Json): string {
  if (!triggerText) return 'other';
  const t = triggerText.trim();
  // A hermit-evolve turn, typed or queued by the core mod; a running update waits for it to end.
  // Anchored at the turn opener: a channel message or summary that quotes the tag is not an evolve.
  if (/^\/(?:hermitd:)?hermit-evolve(?:\s|$)/.test(t)
      || /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/?(?:hermitd:)?hermit-evolve<\/command-name>/.test(t)) return 'upgrade';
  const recovery = recoveryRoutineId(t, opener);
  if (recovery) return `routine:${recovery.slice(0, 64)}`;
  const line = sentinelLine(t);
  if (line === 'HEARTBEAT_EVALUATE') return 'heartbeat';
  const watchMatch = line.match(WATCH_EVENT) ?? line.match(WATCH_ERROR);
  if (watchMatch) return `watch:${watchMatch[1].slice(0, 64)}`;
  // Monitor co-fire: a ROUTINE_DUE line naming ≥2 distinct routine ids means one wake turn
  // ran multiple routines. Attribute the shared turn to a synthetic `routine:multi` bucket
  // rather than mis-charging the whole turn to the first id (which would inflate that
  // routine's per-run cost and mask the others in the doctor's routine-cost check).
  const routineDue = line.match(ROUTINE_DUE);
  if (routineDue) {
    const ids = new Set([...routineDue[1].matchAll(ROUTINE_ID)].map((m) => m[1]));
    if (ids.size >= 2) return 'routine:multi';
    if (ids.size === 1) return `routine:${[...ids][0].slice(0, 64)}`;
  }
  // CronCreate-delivered routine: the id opens the prompt. Strict charset — must match a
  // real routine id, never a placeholder or glob.
  const routineMatch = line.match(CRON_ROUTINE);
  // Length-cap to 64 chars so ids can't overflow markdown table cells
  if (routineMatch) return `routine:${routineMatch[1].slice(0, 64)}`;
  // Inbound-channel envelope (see lib/channel-envelope.ts): source is plugin-qualified
  // on the wire (e.g. `plugin:discord:discord`, `plugin:voice:voice`). Bucket by the
  // bare server name via normalizeChannelSource — the same normalizer the auth/config
  // path uses, so cost attribution and config lookup can't drift apart on the wire
  // shape. Strict charset — like the routine regex above, the value must match the
  // allowed charset to be captured at all (not captured loosely then sanitized), so
  // `<id>`/`*` placeholder noise fails the match entirely rather than surviving as a
  // truncated false positive. Frame-anchored like the sentinels above: a delivered
  // channel turn OPENS with the envelope (record-operator-action.ts gates on the same
  // `startsWith('<channel')`), so a compaction-continuation summary that quotes one
  // mid-text is prose, not a delivery.
  const channelMatch = t.startsWith('<channel')
    ? t.match(/<channel\b[^>]*\bsource="([A-Za-z0-9._:-]+)"/)
    : null;
  const channelKind = channelMatch ? normalizeChannelSource(channelMatch[1]) : '';
  // Only a source that normalizes to a clean bare server name is a real channel;
  // anything still containing ':' (a malformed or unrecognized 3+-segment shape)
  // is bucketed as `other` rather than leaking a `channel:plugin:…` garbage bucket
  // — same fail-closed stance normalizeChannelSource takes for config lookup.
  if (channelKind && !channelKind.includes(':')) return `channel:${channelKind.slice(0, 64)}`;
  // Another local Claude Code session posted into this one's inbox socket. The
  // frame is the harness's own wording: a raw post renders as "Another Claude
  // session sent a message:", a named peer as "Message from @<name>".
  //
  // LAST on purpose. The watchdog's own wedge wake arrives inside that same
  // frame carrying HEARTBEAT_EVALUATE, and it is a heartbeat, not a peer — the
  // matchers above already claimed it, so ordering alone keeps the wake out of
  // this bucket without a second copy of their grammar here.
  //
  // Anchored, matching sentinelLine's own guard: a subagent completion whose <result>
  // quotes this frame is not a peer post, and billing it 'peer' would also suppress
  // cost-tracker's dispatch hop (which only runs on 'other') and lose the turn's cost
  // for the routine that dispatched it.
  if (isPeerFrame(t)) {
    return 'peer';
  }
  return 'other';
}

/**
 * The routine and watch ids a wake turn runs, or null when the turn is no wake. The
 * settings gate reads these to judge a fire as a turn from the chat its routine or watch
 * is bound to. Same grammar as classifySource, ids unclipped. A peer post is never a wake
 * here: any session on the host can send one, so its sentinel proves no fire. Nor is an
 * agent's completion, whose <result> can quote any text the agent read.
 */
function wakeOwners(triggerText: string, opener?: Json): { routines: string[]; watches: string[] } | null {
  const t = triggerText.trim();
  if (!t || isPeerFrame(t) || notificationKind(t) === 'completion') return null;
  const recovery = recoveryRoutineId(t, opener);
  if (recovery) return { routines: [recovery], watches: [] };
  const line = sentinelLine(t);
  // Claude Code delivers lines a monitor prints within 200 ms as one event, so each line names its own watch.
  const watches = line.split('\n').map((l) => (l.match(WATCH_EVENT) ?? l.match(WATCH_ERROR))?.[1]);
  if (watches[0]) return { routines: [], watches: [...new Set(watches.filter((id) => id !== undefined))] };
  const due = line.match(ROUTINE_DUE);
  if (due) return { routines: [...new Set([...due[1].matchAll(ROUTINE_ID)].map((m) => m[1]))], watches: [] };
  const cron = line.match(CRON_ROUTINE);
  return cron ? { routines: [cron[1]], watches: [] } : null;
}

/** Text in a frame that only Claude Code, a channel, another session or a routine writes, never a person at the terminal. */
const isFramed = (text: string, opener?: Json): boolean =>
  /^\s*<(?:task-notification|channel)[\s>]/.test(text) || isPeerFrame(text.trim()) || wakeOwners(text, opener) !== null;

export { classifySource, wakeOwners, notificationKind, isPeerFrame, isFramed };
