// Suppress EPIPE errors (e.g. when stdout pipe closes early in tests)
process.stdout.on('error', () => {});

// PreToolUse hook (matcher "AskUserQuestion") — binds the last unbound
// synchronous-ask path on unattended sessions, denying the call with a redirect
// to the channel reply tool and the durable task-question bridge. PROP-017 covers hermit-owned
// skills cooperatively (Step-0 marker + static contract test); this gate
// binds everything else — built-ins, other plugins' skills, spontaneous
// model-initiated questions — the caller surface that grows with every
// plugin the operator installs.
//
// Deny mechanics mirror pause-gate.ts: probe-verified
// (compiled/spike-channel-stop-probe-2026-07-03.md) that a PreToolUse exit-2
// deny is binding within one tool call with zero model cooperation. The
// deny-steering behavior specific to this gate — does the model retry the
// tool or follow the reason into an alternate action — is probe-verified in
// compiled/spike-ask-gate-probe-2026-07-05.md: it does not retry.
//
// Only denies when there's actually somewhere for the question to go AND this
// is genuinely the unattended surface: always_on config, an eligible outbound
// channel, the operator hasn't opted out (ask_gate:false / HERMIT_ASK_GATE=off),
// and the process carries the HERMIT_MANAGED marker. That marker is stamped into
// the managed session's tmux env-file by hermitd-start (never settings.local.json
// or the docker-compose env block), so it identifies THIS process as the
// background session rather than relying on the project-wide always_on flag —
// which every `claude` in the dir reads alike. A hand-launched maintenance
// `claude` (or a `docker exec` shell) lacks the marker and is left untouched, so
// its interactive AskUserQuestion flows (/hermit-evolve, /hermit-settings,
// /docker-setup, ...) are not denied out from under a present operator.
//
// Fail direction: lean allow. A false "attended" (allowed but nobody watching)
// is backstopped by the watchdog's stall-question detector, which fail-loudly
// notifies the operator. A false "unattended" (denied with a human present) has
// no backstop — it just breaks the flow. So every ambiguity resolves to allow.
//
// Fail-open: any error here (bad stdin, missing/corrupt config) resolves to
// exit 0 (allow) — a hook must never block Claude Code.

import { hermitDir } from './lib/cc-compat';
import { readSettledConfig } from './lib/config-read';
import { channelLikelyDown } from './lib/channel-health';
import { homeRoute } from './lib/access';
import { parseKey } from './lib/conversation-key';
import { runHook } from './lib/hook-input';

const taskPath = "'" + `${import.meta.dir}/task.ts`.replaceAll("'", "'\\''") + "'";
const REDIRECT_REASON =
  'No interactive operator on this surface (always-on channel session). Do not retry AskUserQuestion. ' +
  'A question for the person who asked for the work: send it through the channel reply tool, then persist it with `bun ' + taskPath +
  ' open .hermit --title "<question>" --done "Answer recorded" --requester "<channel>:<user>" --conversation "<chat>" ' +
  '--waiting-on requester --decision \'{"purpose":"input","authority":"requester","generation":1,"resume":"<owning procedure>"}\' --asked`. ' +
  '--asked records that the question was sent to that chat; leave it out when the reply failed. ' +
  'A question for whoever runs the agent: open it the same way with --requester as the person who asked for the work, or agent when nobody did, --waiting-on admin and "authority":"admin", without --asked, ' +
  'then run `.hermit/bin/hermitd-run channel-send .hermit --notice --task <id>` once with {"maintainer":"<question>","fallback":"primary"} on stdin; do not put it in that chat yourself. ' +
  'For an existing task use task block --waiting-on --decision with its status and next step, and add --asked only when the reply went to that task\'s own chat. ' +
  'Answers go through task answer --chat --user; continue other work while waiting. ' +
  'An attending terminal operator may relaunch with HERMIT_ASK_GATE=off for that session.';

function main(payload: any): void {
  const toolName = payload && typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (toolName !== 'AskUserQuestion') return; // allow (defensive; matcher already scopes)

  // Pure-env gates first — they exclude every attended session (where an
  // interactive AskUserQuestion actually fires) without touching the disk.
  if (process.env.HERMIT_ASK_GATE === 'off') return; // explicit per-session escape hatch
  // Identity gate: only the managed unattended session carries HERMIT_MANAGED
  // (stamped into its tmux env-file by hermitd-start). Its absence means an
  // attended `claude` — leave interactive AskUserQuestion flows alone.
  if (process.env.HERMIT_MANAGED !== '1') return;

  const dir = hermitDir();
  const config = readSettledConfig(dir); // settled: absent/malformed -> defaults (always_on false -> allow)

  if (config.always_on !== true) return; // interactive/terminal session — untouched
  if (config.ask_gate === false) return; // explicit config escape hatch

  const target = homeRoute(config);
  if (!target) return; // no redirect target — denying would strand the question

  // "Configured" is not "reachable": if the channel's recent sends have been
  // failing (e.g. a revoked bot token), don't deny toward a dead channel — allow
  // the question to render in the pane, where the watchdog stall backstop catches
  // it. Denying here would strand it (deny + undeliverable redirect = silence).
  if (channelLikelyDown(dir, parseKey(target.to).source)) return;

  process.stderr.write(`${REDIRECT_REASON}\n`);
  process.exit(2);
}

runHook(main);
