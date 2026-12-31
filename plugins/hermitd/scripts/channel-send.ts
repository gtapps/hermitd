#!/usr/bin/env bun
import { TASK_ID } from './lib/tasks';
// CLI wrapper around lib/channel-send.ts's sendToChannel/sendOperatorNotice — the
// seam synchronous callers (hermitd-watchdog.ts, single-shot, no async conversion)
// reach the deterministic channel send through via spawnSync, instead of
// importing the lib directly the way async callers (cost-tracker.ts,
// lib/prompt-stages/channel-status-responder.ts) do.
//
// Usage (first form of USAGE below, printed by --help):
//   --tier     client (default) sends a briefing; maintainer sends technical detail.
//              `send` in config.json says which routes each uses.
//   --route    tests the chat of that one route in config.json and no other.
//   <text|- >  literal text, or "-" to read the message from stdin (avoids
//              argv length/newline edges — the form spawnSync callers use).
//   Prints `OK` when delivered, else {"error":"<token>"} at exit 1. Findings counts as
//   delivered when that kind stays on the host, not when it stands in for a chat
//   that could not be reached.
//
// Usage (second form of USAGE below):
//   Reads a JSON payload on stdin: { client?, maintainer?, sensitive?, fallback?, kind?, right? }.
//   `kind` names a key of `send`: briefing or maintenance place the client text; technical,
//   spend, operator_question or one of the lab's own place the maintainer text, or a client
//   text sent alone. One the lab never routed stays on the host.
//   `right`, with operator_question, keeps it to chats where someone holds that right.
//   This is the model-facing proactive-notify entry — it is the sole reachable
//   path to sendOperatorNotice()'s two-audience routing (same-chat merge, Findings
//   fallback, tier disclosure). The model never resolves a channel itself; this
//   script does. `--routine <id>` names the routine whose fire is sending: when
//   that routine has a `chat`, the client leg goes there instead of the home
//   chat. `--watch <id>` does the same with the config watch’s `chat`, or an
//   ad-hoc watch’s runtime registry entry `chat`. `--task <id>` names the task the
//   notice is about: the client leg goes to that task's own chat, or the home chat
//   when the task has none.
//   Prints {"status","reason"?,"relay"?,"result"} at exit 0 whether or not it landed:
//     delivered    every requested leg landed where it was meant to; `reason: host_only`
//                  when that was the host for all of them, so no chat saw it
//     degraded     every leg was accepted, but maintainer detail fell back to Findings
//     undelivered  a leg failed to land
//     relay        the client leg's channel has no send path and every other leg landed;
//                  the caller sends the client text through that channel's reply tool to
//                  `relay.chat_id`, and to each chat in `relay.also`. `relay` also prints
//                  beside degraded or undelivered.
//   `reason: no_reachable_channel` beside degraded or undelivered: every leg that missed
//   reached no chat (none reachable, its channel disabled, or maintainer detail only in Findings).
//   A rejected payload prints {"error":"invalid_payload:<detail>"} at exit 1: nothing
//   was sent, and it is not evidence the channel is broken.

import { pinStateDirOrExit } from './lib/cc-compat';
import { noReachableChannel, sendToChannel, sendOperatorNotice, type SendResult } from './lib/channel-send';
import { readConfigOrNull, readSettledConfig } from './lib/config-read';
import { accessPolicy, isActionName, routeTarget } from './lib/access';
import { parseKey } from './lib/conversation-key';
import { emit, emitJson, exitError, failJson, isHelp, printUsage } from './lib/cli';

const USAGE = [
  "channel-send <hermit-dir> [--tier client|maintainer | --route <name>] '<text>' | -   send text, or stdin with -",
  'channel-send <hermit-dir> --notice [--routine <id> | --watch <id> | --task <id>]   JSON payload on stdin: {client?, maintainer?, sensitive?, fallback?, kind?, decision?}',
];

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

// Pull `--tier <value>` / `--notice` out from anywhere in argv (position-independent),
// leaving the hermit-dir (and text, for --tier mode) positionals in order.
function parseArgs(
  argv: string[],
): { mode: 'tier'; tier: 'client' | 'maintainer'; route?: string; positionals: string[] }
  | { mode: 'notice'; routine?: string; watch?: string; task?: string; positionals: string[] }
  | { error: string } {
  const positionals: string[] = [];
  let tier: 'client' | 'maintainer' | null = null;
  let notice = false;
  let route: string | undefined;
  let routine: string | undefined;
  let watch: string | undefined;
  let task: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tier') {
      const v = argv[i + 1];
      if (v !== 'client' && v !== 'maintainer') return { error: `invalid --tier value: ${v ?? '(missing)'}` };
      tier = v;
      i++;
    } else if (argv[i] === '--route') {
      route = argv[++i];
      if (!route || route.startsWith('--')) return { error: 'missing --route value' };
    } else if (argv[i] === '--notice') {
      notice = true;
    } else if (argv[i] === '--routine') {
      routine = argv[i + 1];
      if (!routine || routine.startsWith('--')) return { error: 'missing --routine value' };
      i++;
    } else if (argv[i] === '--watch') {
      watch = argv[i + 1];
      if (!watch || watch.startsWith('--')) return { error: 'missing --watch value' };
      i++;
    } else if (argv[i] === '--task') {
      task = argv[i + 1];
      if (!task || !TASK_ID.test(task)) return { error: 'invalid --task value' };
      i++;
    } else {
      positionals.push(argv[i]);
    }
  }
  if (route !== undefined && (notice || tier !== null)) return { error: '--route goes without --notice or --tier' };
  if (notice && tier !== null) return { error: '--notice and --tier are mutually exclusive' };
  if ([routine, watch, task].filter(owner => owner !== undefined).length > 1) return { error: '--routine, --watch and --task are mutually exclusive' };
  if (watch !== undefined && !notice) return { error: '--watch requires --notice' };
  if (routine !== undefined && !notice) return { error: '--routine requires --notice' };
  if (task !== undefined && !notice) return { error: '--task requires --notice' };
  if (notice) return { mode: 'notice', routine, watch, task, positionals };
  return { mode: 'tier', tier: tier ?? 'client', route, positionals };
}

interface NoticePayload {
  client?: string;
  maintainer?: string;
  sensitive?: boolean;
  fallback?: 'client' | 'primary' | 'findings';
  kind?: string;
  right?: string;
  decision?: { task: string; generation: number };
}

const NOTICE_KEYS = new Set(['client', 'maintainer', 'sensitive', 'fallback', 'kind', 'right', 'decision']);

// Strict validation: the model is a fuzzy boundary, and rejecting an unknown key
// (e.g. a typo'd "maintainter") is what stops a silently-dropped audience leg.
function parseNotice(raw: string): NoticePayload | { error: string } {
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch (e: any) {
    return { error: `invalid JSON: ${e.message}` };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { error: 'payload must be a JSON object' };
  }
  for (const k of Object.keys(obj)) {
    if (!NOTICE_KEYS.has(k)) return { error: `unknown field: ${k}` };
  }
  const { client, maintainer, sensitive, fallback, kind, right, decision } = obj;
  if (decision !== undefined && (!decision || typeof decision !== 'object' || !TASK_ID.test(decision.task) || !Number.isInteger(decision.generation) || decision.generation < 1 || Object.keys(decision).some(key => !['task', 'generation'].includes(key)))) return { error: 'invalid decision' };
  for (const [name, v] of [['client', client], ['maintainer', maintainer]] as const) {
    if (v !== undefined && (typeof v !== 'string' || v.trim() === '')) {
      return { error: `${name} must be a non-empty string` };
    }
  }
  if (client === undefined && maintainer === undefined) {
    return { error: 'at least one of client/maintainer is required' };
  }
  if (sensitive !== undefined && typeof sensitive !== 'boolean') {
    return { error: 'sensitive must be a boolean' };
  }
  if (fallback !== undefined && fallback !== 'client' && fallback !== 'primary' && fallback !== 'findings') {
    return { error: `invalid fallback: ${fallback}` };
  }
  if (kind !== undefined && (typeof kind !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(kind))) return { error: 'invalid kind' };
  if (kind !== undefined && (fallback !== undefined || decision !== undefined)) return { error: 'kind goes without fallback or decision' };
  if (right !== undefined && (kind !== 'operator_question' || typeof right !== 'string' || !isActionName(right))) return { error: 'right names one right, with kind operator_question' };
  // Both modifiers apply to the maintainer leg only. Accepting them without one
  // would silently drop the caller's intent (notably `sensitive`, whose whole
  // job is keeping text out of the searchable channel log).
  if (maintainer === undefined && (sensitive !== undefined || fallback !== undefined)) {
    return { error: 'sensitive/fallback apply to the maintainer leg and require maintainer' };
  }
  return { client, maintainer, sensitive, fallback, kind, right, decision };
}

// A leg counts delivered when the send succeeded and didn't degrade to Findings.
// The client leg never carries `delivered` (lib/channel-send.ts's sendToChannel
// returns only {ok, status}), so `r.delivered !== false` is vacuously true there
// and `ok` alone decides — this one helper is correct for both legs.
function legDelivered(r: SendResult): boolean {
  return r.ok === true && r.delivered !== false;
}

async function runNotice(hermitDir: string, routine?: string, watch?: string, task?: string): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) exitError('invalid_payload:empty');
  const p = parseNotice(raw);
  if ('error' in p) exitError(`invalid_payload:${p.error}`);
  // A decision ask already goes to its own task's chat and counts its own delivery.
  if (task !== undefined && p.decision) exitError('invalid_payload:decision_with_task');

  const out = await sendOperatorNotice(hermitDir, {
    client: p.client,
    maintainer: p.maintainer
      ? { text: p.maintainer, fallback: p.fallback, sensitive: p.sensitive }
      : undefined,
    kind: p.kind,
    right: p.right,
    routine,
    watch,
    task,
    decision: p.decision,
    relay: true,
  });
  if (out.client?.error === 'unknown_task') exitError('invalid_payload:unknown_task');

  // A relayed client leg is the caller's to send, so it is neither a leg nor a printed failure.
  const { relay, ...result } = out;
  if (relay && result.client?.error === 'no_send_path') delete result.client;
  const legs = [result.client, result.maintainer].filter((r): r is SendResult => !!r);
  // Every leg, including both legs of a merged send, must have landed. `some` would report success
  // for a half-delivered notice, such as a typo'd route chat degrading
  // the maintainer leg to Findings while the client leg goes out — and the
  // caller's documented "delivered ⇒ done" branch would drop that content silently.
  // Accepted-but-not-delivered can only be the maintainer leg's Findings fallback.
  const delivered = legs.every(legDelivered) ? 'delivered' : legs.every((r) => r.ok) ? 'degraded' : 'undelivered';
  const status = relay && delivered === 'delivered' ? 'relay' : delivered;
  const reason = noReachableChannel(out) ? 'no_reachable_channel'
    : status === 'delivered' && legs.every(r => r.route === 'findings') ? 'host_only' : undefined;
  emitJson({ status, ...(reason && { reason }), ...(relay && { relay }), result });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Before parsing, so a help request is never sent as the message text.
  if (argv.some(isHelp)) {
    printUsage(USAGE);
    return;
  }
  const parsed = parseArgs(argv);
  if ('error' in parsed) emitJson({ error: `usage:${parsed.error}`, usage: USAGE });

  if (parsed.mode === 'notice') {
    const [hermitDir] = parsed.positionals;
    // Reject a stray positional rather than ignoring it: the likely mistake is
    // passing the payload as an argument, which would otherwise leave the script
    // waiting on an stdin that never arrives.
    if (!hermitDir || parsed.positionals.length > 1) emitJson({ error: 'usage', usage: USAGE });
    // Pinned after the arity check so a missing positional still prints the
    // usage error rather than the pin error.
    await runNotice(pinStateDirOrExit(hermitDir), parsed.routine, parsed.watch, parsed.task);
    return;
  }

  const [hermitDir, textArg] = parsed.positionals;
  if (!hermitDir || !textArg) emitJson({ error: 'usage', usage: USAGE });
  const stateDir = pinStateDirOrExit(hermitDir);

  const text = textArg === '-' ? (await readStdin()).trim() : textArg;
  if (!text) exitError('empty_text');

  if (parsed.route !== undefined) {
    const config = readSettledConfig(stateDir);
    const route = routeTarget(config, accessPolicy(config), parsed.route);
    if (!route) exitError('no_such_route');
    const { source, chat, thread } = parseKey(route.to);
    const result = await sendToChannel(stateDir, text, { config, target: { id: source, chat_id: chat, thread }, recordHealth: false });
    if (result.ok) emit('OK');
    failJson(result.error, 'send_failed');
    return;
  }

  if (parsed.tier === 'maintainer') {
    const res = await sendOperatorNotice(stateDir, { maintainer: { text } });
    const m = res.maintainer;
    if (m?.delivered) emit('OK');
    // A send error can be free text (a fetch message); failJson keeps only a token.
    failJson(m?.error ?? 'no_delivery', 'send_failed');
    return;
  }

  if (!readConfigOrNull(stateDir)) exitError('config_read_failed');
  const result = (await sendOperatorNotice(stateDir, { client: text })).client!;
  if (result.ok) emit('OK');
  failJson(result.error, 'send_failed');
}

if (import.meta.main) {
  main().catch((e) => failJson(e, 'send_failed'));
}
