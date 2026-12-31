# Architecture

hermitd runs inside [Claude Code](https://code.claude.com/docs/en/plugins). Follow a request from the [channel surface](#layer-1-channel-surface) to its [task record](task-records.md#record-and-cli) and [report delivery](#task-report-delivery).

For a missed wake, check [scheduling ownership](#scheduling-ownership-boundaries). For missing context, check [hooks](#hooks) and [knowledge directories](#knowledge-directories). To distinguish what ships from what setup writes, compare the [plugin file map](#plugin-file-map) with [per-project state](#per-project-state-after-init).

---

## Overview

```
 +-----------------------------------------------------------------+
 |                    LAYER 1: CHANNEL SURFACE                      |
 |   Terminal    Remote Control    Channels (Telegram/Discord)      |
 |   Headless (claude -p "...")                                     |
 +-------------------------------|----------------------------------+
                                 |
 +-------------------------------v----------------------------------+
 |                    LAYER 2: TASK RECORDS                         |
 |   tasks/T-*.md           <-- durable commitments                  |
 |   Lifecycle:  open --> work --> check/confirm/cancel              |
 +-------------------------------|----------------------------------+
                                 |
 +-------------------------------v----------------------------------+
 |                    LAYER 3: AGENT LAYER                          |
 |   proposal-triage, evolve-runner                                 |
 |   (Hermits add specialized agents here)                          |
 +-------------------------------|----------------------------------+
                                 |
 +-------------------------------v----------------------------------+
 |                    LAYER 4: SKILLS + HOOKS                       |
 |   skills       9 hook events    3 profiles (minimal/standard/strict)   |
 +-------------------------------|----------------------------------+
                                 |
 +-------------------------------v----------------------------------+
 |                    LAYER 5: REPO ARTIFACTS                       |
 |   CLAUDE.md - INSTRUCTIONS.md - TASKS.md - tasks/    |
 +-----------------------------------------------------------------+
```

---

## Layer 1: Channel Surface

Input-agnostic. Same session discipline regardless of how your hermit is invoked.

| Channel                                                          | Use                                  |
| ---------------------------------------------------------------- | ------------------------------------ |
| Terminal                                                         | Interactive sessions                 |
| [Remote Control](https://code.claude.com/docs/en/remote-control) | Browser/phone access                 |
| [Channels](https://code.claude.com/docs/en/channels)             | Telegram, Discord, iMessage          |
| Headless                                                         | `claude -p "..."` for scripted tasks |
| [External control surface](external-control-surface.md)          | Orchestrator MCP (stdio)             |

All channels converge on the resident. A chat assignment opens a task record keyed `<sourceKey>:<chat_id>` (its own Discord thread on a guild text or announcement channel) and runs in a `task-worker` subagent; the record's `owner` holds that worker's agent id. Authorized replies in an open thread reach the resident without another mention when the channel plugin delivers them (a passive chat, or one with no mention requirement), and the resident sends them on to the recorded worker, starting a fresh one only when that send fails. The worker edits the thread's progress card itself and returns one line naming its report file. [Claude Tag](https://claude.com/docs/claude-tag/concepts/how-it-works) provides thread-owned sessions natively in Slack; [Remote Control](https://code.claude.com/docs/en/remote-control) connects one person to their session; Hermit's thread ownership serves self-hosted Discord and Telegram.

---

## Layer 2: Task Records

A task record is one commitment with an owner, requester, definition of done, progress, lessons and a named closure actor. Records live in `tasks/T-*.md`; only `task.ts` writes them. Several commitments can remain open while the resident handles channels and scheduled duties.

```text
assignment -> open record -> work -> result awaiting confirmation
                              |              |
                              +---- check or confirmation -> done
                              +---- explicit cancellation -> cancelled
```

**Start:** `/hermitd:resident-start` classifies the boot, inspects execution observations and open records after a crash, and reports readiness. It does not select work or accept a `--task` argument. `TASKS.md` supplies the operator's record policy at SessionStart.

**Work:** `task.ts note`, `block`, and `lesson` update the record. Guild assignments may have resident-owned threads and progress cards. Presentation on a channel never replaces the record. Execution observations in `state/execution.json` and the Claude Code registry describe whether the process is safe to interrupt, independently of whether commitments remain open.

**Close:** A record closes only by a successful check, confirmation, or explicit cancellation. The requester can clearly accept a posted result in any wording or language, or explicitly confirm completed work without a posted result. When the record names an approver, only that person can confirm, in their own words. A submitted result alone is unconfirmed. Time, midnight, process shutdown and context resets do not close commitments. Close/cancel returns the next runnable resident record so work can continue in the same turn.

**Read:** Brief, reflection, weekly review, health and reporting use `task-report.ts` to distinguish done, cancelled, unconfirmed and open records. Task spend is split equally across a turn's task IDs and indexed by date. Duty summaries show requested configuration beside observed execution.

**Frozen archives:** Existing `sessions/`, including `SHELL.md` and `S-NNN-REPORT.md`, stays on disk after upgrade. Recall still indexes that history; task readers never open it and no history is converted into task records.

---

## Layer 3: Agent Layer

| Agent                    | Model  | Max Turns | Role                                                                              |
| ------------------------ | ------ | --------- | --------------------------------------------------------------------------------- |
| `evolve-runner`          | Sonnet | 50        | Runs the hermit-evolve upgrade in isolation                                       |
| `proposal-triage`        | Haiku  | —         | Pre-creation gate: deduplicates proposals, checks cited task records, applies the three-condition rule |

Tools: Read, Write, Edit, Bash, Glob, Grep. No web access. Uses `memory: project` for accumulated knowledge across sessions.

Hermits extend this layer with specialized agents when they ship them; the active set varies per hermit and lives in each plugin's `agents/` folder.

---

## Layer 4: Skills and Hooks

### Skills

Skills are namespaced `/hermitd:*`; the full set is the plugin's `skills/` folder.

### Task report delivery

Workers submit operator-facing text through `task report`, inline for auto-mode review in the author’s session. Helpers send it by message: one SendMessage to the resident starting with `TASK_REPORT <task-id> <kind>`. The resident's prompt hook keeps the body out of the model and stores it with the same writer, after checking that the sender's socket belongs to a live session registered under the task's helper owner (cloud helpers: the binding written at launch). Any session running as the same host user can post to the socket, so this binding check is the boundary, as it is for `task report`. A refused report goes back to the helper as `REPORT_REFUSED <task-id> <reason>`, and the helper may correct it and send it once more. The task writer lock covers owner validation, immutable storage, the receipt and the result or wait transition. Delivery uses the task conversation and thread after the lock is released. A stored helper report wakes the resident once with `REPORT_STORED <task-id>` to read the task receipt, and the helper ends on a line saying it sent the report. When that report was already claimed and the watch has nothing left to do, the prompt hook clears the watch and absorbs the notice, so it costs no model turn. Workers return their compact completion line. The resident updates cards and runs checks from the receipt, or gives a short report-back in reply-only channels and terminal sessions. The script stages declared files before taking the lock and moves them into the report’s storage while recording the receipt. The resident delivers the listed copies through native file attachments where available. On “full report”, it reads the stored body and returns the text and attachments to the task conversation or terminal. Core sends apply the channel converter and fence-safe splitter.

### Hooks

[`hooks/hooks.json`](../hooks/hooks.json) registers the shared hooks; the table lists the main ones. The five resident-only hooks (`pause-gate`, `ask-gate`, `worktree-gate`, `permission-denied-notify`, and `prompt-waiting-notify`) ride the resident's launch overlay with absolute script paths. Claude Code reads this overlay at launch only, so a rewritten overlay needs a resident restart. Guest and helper sessions launched without it never load the five hooks. `hermitd-start` seeds workspace trust before launch and refuses to boot without a written overlay; `hermit-doctor` checks the overlay and trust configuration with `overlay-hooks`.

| Hook | Event and matcher | What it does |
| ---- | ----------------- | ------------ |
| Cache edit guard | PreToolUse `Edit\|Write` | Warns (or blocks) when Edit/Write targets a marketplace cache copy |
| Settings gate | PreToolUse `Bash\|Edit\|Write` and PreSkillShellCommand `Bash` | Lets a protected setting, a chat enrollment or an access change through when the person who asked holds its right, and refuses it otherwise; opens no permission prompt |
| Connected tool grants | PreToolUse `^mcp__` | Refuses a connected tool that a grant covers to anyone the grant does not name |
| Artifact guard | PreToolUse `Artifact`, `ArtifactData`, `ArtifactComments` | Denies calls that create or change a claude.ai page when `artifacts.backend` is not claude, or when requested pages are sent as files and the dashboard is off; reads pass |
| Channel responder invoked | PostToolUse `Skill` | Resident-only evidence that the channel responder was invoked |
| Channel hook | PostToolUse `(reply\|__send_message)$` | Captures outbound reply text and saves the home chat, when there is none yet, only for replies to a matching inbound message (channel setup or pairing usually sets it first) |
| Voice note hook | PostToolUse `download_attachment$` | Transcribes downloaded voice notes, saves and posts the transcript, and hands it to the model |
| Config validator | PostToolUse `Edit\|Write` | Validates `config.json`'s required keys, types, routine time formats, and channel structure |
| Summary generator | PostToolUse `Edit\|Write` | Regenerates `state-summary.md` when a `state/` file is edited |
| Usage tracker | PostToolUse `Read` | Appends a usage event to `state/usage-metrics.jsonl` when a `compiled/` artifact is read |
| Prompt pipeline | UserPromptSubmit | Runs resident, conversation and channel gates before audit; shutdown takes precedence over pause and command handling. Its harness mode returns native mod command decisions through the same stages |
| Core mod | `session.start`, `session.receive`, `session.append` (command door), `prompt.submit`, `turn.start`, `turn.step`, `turn.complete`, `tool.check` | Drains the harness command queue on a 2-second timer and after each main turn. Dispatches queued commands one at a time, records observed outcomes and replies to chat. A pause request aborts the running turn. In the always-on session it refuses a step that needs a permission prompt when nobody can answer one. |
| Model switch gate | PreModelSwitch | `model-switch-gate.ts` allows the resident's current queued model switch. |
| Permission gate | PermissionRequest | `permission-gate.ts` refuses a prompt in the always-on session when nobody can answer it and gives one from a chat 60 seconds. A typed turn keeps its prompt. |
| Context loader | SessionStart | Classifies residency, seeds resident activity when absent, and loads session context; on a managed session (`HERMIT_MANAGED=1`) also stamps the launch env into `runtime.json` |
| Host questions | SessionStart | Shows questions waiting on the host in the terminal, outside the model's context |
| Stop pipeline | Stop | Runs cost tracking, permission-mode and doctor delivery, and the heartbeat stamp; a channel checkpoint (intake or reply) may block the stop |
| StopFailure stamp | StopFailure | Records the turn's typed upstream failure to `state/stop-failure.json`; the watchdog classifies from it and notifies |
| Subagent cost | SubagentStop | Captures async-dispatched subagent token cost from the subagent transcript |
| Dream fence | PreToolUse `Edit\|Write`, SubagentStart `^hermitd:dream-` | Keeps nightly dream workers to memory and topic pages and refuses a write that undoes a topic page line changed since the last dream; workers start with the list of those lines on shared pages |
| PreCompact stamp | PreCompact | Marks the resident execution unknown and stamps its context reset |
| Pause gate | PreToolUse `*` (launch overlay) | Binding pause/stop/resume gate: while `state/pause.json` says paused, denies every tool call except channel `reply` and PushNotification |
| Ask gate | PreToolUse `AskUserQuestion` (launch overlay) | Denies AskUserQuestion on unattended sessions with a redirect to the channel reply tool and a task record holding an `input` decision for whoever must answer, answered with `task answer` |
| Worktree gate | PreToolUse `EnterWorktree` (launch overlay) | Denies EnterWorktree on the managed resident, including its subagents, and points the model at a `--worktree` helper or Agent worktree isolation, so the resident's working folder never leaves its launch folder. Helpers launch without the overlay and keep worktrees. Off with `worktree_gate: false` |
| Prompt waiting notify | Notification `permission_prompt` (launch overlay) | When a permission prompt has waited unanswered, when no enabled channel's `access.json` lists a paired user, one notice per minute naming the waiting step (tool and description, never the command) and saying to answer in the chat that shows the request, else at the terminal or in the Claude app; goes where `send.technical` says, else `state/watchdog-events.jsonl`. Off with `notices.prompt_waiting: false` |
| PermissionDenied notify | PermissionDenied `*` (launch overlay) | Appends every denial to `state/permission-denied-events.jsonl`. With `notices.auto_mode: true` (off by default), also sends a technical diagnostic (tool + reason), one 30-min window per tool with a suppressed count; goes where `send.technical` says, else `state/watchdog-events.jsonl`; no plain message |

Hermits may add hooks at `strict` (e.g., git-push-guard). Profile-gated hooks check `AGENT_HOOK_PROFILE` internally and return early when the active profile doesn't match.

---

## Layer 5: Repo Artifacts

All state lives in git-tracked files. No database, no external service.

### Plugin file map

```
hermitd/
├── agents/proposal-triage.md, evolve-runner.md, skill-eval-runner.md
├── hooks/hooks.json
├── scripts/               # Hook implementations + boot scripts
├── skills/                 # skill definitions
├── state-templates/        # Copied into projects by init
└── .claude-plugin/plugin.json
```

### Per-project state (after init)

```
your-project/
├── .hermit/
│   ├── tasks/T-*.md
│   ├── tasks/T-YYYYMMDD-HHMMSS.md  (work and proposals)
│   ├── compiled/review-weekly-YYYY-Www.md  # Weekly review reports (weekly-review.ts; type: review)
│   ├── state/                        # Runtime observations (agent-owned, not operator-configured)
│   │   ├── runtime.json              # Process stamp (config_dir, env_auth, inbox_socket, session_pid, launched_at, peer_name); execution is state/execution.json
│   │   ├── alert-state.json          # Alert dedup state + self-eval evidence (heartbeat-owned)
│   │   ├── reflection-state.json     # Last reflection timestamp (reflect-owned)
│   │   ├── channel-activity.json     # Last channel interaction timestamp (channel-hook-owned)
│   │   ├── channel-replies.jsonl     # Append-only channel reply log (channel-hook-owned)
│   │   ├── channel-log.sqlite        # Episodic DM log + FTS5 index (PROP-010); created lazily, absent until first message
│   │   ├── proposal-metrics.jsonl    # Append-only event log (task-backed creation and decision answers)
│   │   ├── usage-metrics.jsonl       # Append-only compiled-read usage log (usage-track.ts)
│   │   ├── state-summary.md          # Auto-generated health snapshot (generate-summary.ts)
│   │   ├── monitors.runtime.json     # Ad-hoc/session watch registry, emptied by hermitd-start at each launch
│   │   ├── watch-monitor.runtime.json # Config watch processes and each watch's chat (watch poller-owned; hermitd-start empties the processes at launch)
│   │   ├── watch-events/*.log        # Events of each config watch (watch poller-owned; deleted with the watch)
│   │   ├── watch-duties.json         # Config watch duty records (duties.ts; emptied by hermitd-start at launch)
│   │   ├── operator-pause.json       # Operator/watchdog pause (pause stage/watchdog-owned)
│   │   ├── cancelled.json            # One-shot do-not-resume note after `!cancel` (harness-mod-owned)
│   │   ├── prompt-waiting.json       # Last waiting-prompt notice time (prompt-waiting-notify-owned)
│   │   ├── auto-pause.json           # Budget-breach auto-pause (cost-tracker-owned)
│   │   ├── budget-alerts.json        # Budget alert dedup (cost-tracker-owned)
│   │   ├── telemetry-alert.json      # Telemetry export-failure alert dedup (telemetry-export-owned)
│   │   ├── channel-health.json       # Advisory channel send-liveness (channel-send-owned)
│   │   ├── operator-turn-open.json   # Transient "an operator turn is in flight" marker (opened on operator prompts, cleared at Stop)
│   │   ├── background-subagents.json # Subagent ids Claude Code listed as running at the resident's last Stop (turn-state-owned)
│   │   ├── .heartbeat                # Activity marker (heartbeat-touch-owned)
│   │   └── .lifecycle.lock           # Always-on lifecycle lock (hermitd-start-owned)
│   ├── bin/hermitd-start, hermitd-stop
│   ├── config.json
│   ├── INSTRUCTIONS.md       # Human-curated context; the agent edits it only when someone who may change it asks
│   └── HEARTBEAT.md
└── CLAUDE.md (operator-authored project guidance)
```

No `package.json`, no `node_modules`, no build step.

#### state/ ownership model

Task mutations and imports share `state/tasks.lock`. Every writer of `state/decision-deliveries.json` (decision sends, attempt stamps, imports, `task open` and `task block`) holds `state/decision-deliveries.lock`; imports and task commands take it inside the task lock. Other state files retain their documented owners.

**The single-session guarantee does not extend to hooks.** Claude Code does not serialise hook invocations: one assistant turn issuing parallel tool calls spawns several hook processes that run concurrently (probed 2026-08-28 — four denials, four pids, every `START` before the first `END`). A hook that owns a state file therefore cannot rely on the rule above, and must either append rather than read-modify-write (`lib/denial-log.ts`) or take the advisory lock (`lib/lockfile.ts`, as `permission-denied-notify.ts` does).

`startup-context.ts`'s session stamp is the one read-modify-write on `runtime.json` from a hook, and it is exempt by timing rather than by locking: a session's first `SessionStart` fires seconds after `hermitd-start` has finished its own write (which lands within milliseconds of `tmux new-session`, before Claude Code has booted). It is also idempotent: every later `SessionStart` in the same session recomputes the same five fields and skips the write when nothing moved, which keeps `updated_at` from drifting forward on a mere compaction and hiding a wedged session from doctor's liveness check.

| File                           | Owner (sole writer)                                 | Readers                                                       |
| ------------------------------ | --------------------------------------------------- | ------------------------------------------------------------- |
| `state/runtime.json`           | hermitd-start + cost-tracker + startup-context.ts (process stamp) | heartbeat, resident-start, /hermit-routines, hermitd-watchdog (config/env, registry, inbox), hermit-doctor (peer inbox) |
| `state/alert-state.json`       | heartbeat only                                      | heartbeat     |
| `state/reflection-state.json`  | reflect                                             | reflect precheck, observations, doctor, audit, health snapshot, state summary |
| `state/channel-responder-invoked.json` | channel-responder-invoked.ts only (resident Skill PostToolUse; session id and invocation time) | channel-reply-reminder stage (compares session and context-reset stamp) |
| `state/channel-activity.json`  | channel-hook.ts only                                | channel-responder, heartbeat                                  |
| `state/channel-replies.jsonl`  | channel-hook.ts (append only)                       | none — reflect's engagement join was removed (the ledger records outbound sends only, so it could not measure operator engagement) |
| `state/routine-unfinished.json` | Resident due/precheck/finish, boot and Stop hooks, update after stop, mod interrupt and reconciliation, through `lib/routines/unfinished.ts` under its file lock | Open runs and pending interruption notices |
| `state/routine-metrics.jsonl` | `lib/routines/event.ts` (append only): one row per routine event; `started` rows also carry the [versions that ran](routine-authoring.md#which-version-ran) | `routines.ts health`, `due`, `precheck` and `finish`, doctor, weekly review |
| `state/routine-paused.json` | `routines.ts finish` (sets on the failure that reaches `max_consecutive_failures`, clears on `fired`), `routines.ts resume` (clears), and `routines.ts due` and `precheck` (set, lift and mark the notice of a precheck `HOLD`), through `lib/routines/failure-pause.ts` | `routines.ts due` and `precheck` (pause gate), `routines.ts health` (`paused`, `held`), `duties.ts summary` |
| `state/script-pins.json`, `state/script-pins/`, `state/script-review-tickets/`, `state/watch-pins-adopted.json` | `script-save` only (`lib/script-pins.ts`, under the pins file lock); `channel-send` pins a never-pinned send script on first use, and the review runner (`lib/script-review.ts`) writes the tickets | routine gate (`lib/routines/gate.ts`), `channel-send`, the send-script review in `routines.ts due`, the watch monitor and `watch-poll`, doctor `script-pins` |
| `state/recovery-pending` | Channel and routine recovery producers through `lib/recovery-marker.ts` under its marker lock; removed only when both stores are empty | Mod idle reconciliation |
| `state/routine-recovery-since` | `hermitd-start` at boot, retaining the preceding `.boot-id` timestamp | `routines.ts recover --report`, bounded recent recovery facts |
| `state/channel-log.sqlite`     | channel-reply-reminder stage + channel-hook.ts (append, via `lib/channel-log.ts`); watchdog launches weekly age pruning | search.ts (recall, fourth source) |
| `state/observations.jsonl`     | reflect-precheck (`cost-spike`, `startup-drift`) + transcript-digest `--record-observation` (`behavior-digest`) + reflect (`quick-deferral`, `reflect-noticed`); append only | reflect (step 3b graduation), `proposal.ts gate --gate ledger` (graduation check) |
| `state/proposal-metrics.jsonl` | task-backed creation and decision answers (append only)        | generate-summary.ts, proposal.ts metrics, reflect-precheck.ts (`proposal_metrics`) (read-only) |
| `state/usage-metrics.jsonl`    | usage-track.ts (Read PostToolUse, append only; compacted >180d by weekly-review) | weekly-review (untouched-knowledge suggestions) |
| `state/state-summary.md`       | generate-summary.ts only                            | humans                                                        |
| `state/monitors.runtime.json`  | watch skill; hermitd-start empties it at each launch | resident-start and watch lifecycle      |
| `state/watch-monitor.runtime.json` | watch poller (`watch-monitor.ts`); `hermitd-start` empties the process list at launch and keeps `chats`, which tells the poller whose event files it holds | watch status and start |
| `state/watch-events/<id>.log`, `<id>.log.1` | watch poller (`lib/watch-events.ts`), 0600, one older file kept after 1 MB; a long id is shortened in the name; deleted when the watch leaves `config.json` or moves to another chat | the agent, for events that did not fit in a wake |
| `state/watch-duties.json` | `duties.ts`; `hermitd-start` empties it at launch | duty listings |
| `state/heartbeat-monitor.runtime.json` | `lib/heartbeat/start.ts` only — reached by `heartbeat start` and by `hermit-routines load` (`arm commit --heartbeat`) | heartbeat health and status, routine arming, watchdog recovery |
| `state/heartbeat-liveness.json` | heartbeat-monitor.sh (every poll iteration)         | doctor-check.ts (heartbeat liveness check), heartbeat status, hermitd-watchdog.ts (`last_wake_at` in the wedge tier)  |
| `state/cc-stop-snapshot.json`  | stop-pipeline.ts only                               | doctor-check.ts (scheduler/background-task health check)      |
| `state/operator-turn-open.json` | user-prompt-pipeline.ts (opens at hook exit for a kept, non-blocked prompt) + record-operator-action.ts `--force`; stop-pipeline.ts (clears at Stop) and harness-mod.ts `turn-end` (clears when an interrupt ends the turn). Every write goes through lib/turn-state.ts, which also owns `state/execution.json` and `state/last-operator-action.json` | routines.ts due via the operator-turn guard (defer gate, 60-min TTL backstop against a marker orphaned by a failed Stop); lib/intake-checkpoint.ts (scopes the Stop intake check to the open turn) |
| `state/background-subagents.json` | lib/turn-state.ts, from the Stop and StopFailure payloads' `background_tasks` (kept across clear and compaction, removed at a new process) | lib/tasks.ts execution boundary (`worker-running` only for an open record whose worker is listed) |
| `state/stop-failure.json`      | stop-failure-stamp.ts (writer), stop-pipeline.ts (deleter — cleared on the next healthy, non-guest Stop) | hermitd-watchdog.ts (upstream API failure tier, preferred over the transcript scan while the stamp is the newer of the two) |
| `state/ask-offered.json` | apply-settings.ts (folder-shared install history, after settings writes or migration stamp) | deny standard/ask-only (only previously unoffered ask entries are added) |
| `state/host-commands-upgrade.json` | settings-edit.ts `migrate host-commands`, then `migrate ask-rules`, once each; `migrate lab-access` retires it when an agent upgrades again after going back | the same steps when they run again (they open and remove nothing more), and the upgrade note |
| `state/session-start.json`     | startup-context.ts only (resident SessionStart; source and time) | core mod (confirms a queued `/clear` or `/compact`) |
| `state/harness-inflight/` | Harness queue bridge | The bridge tracks leg progress and recovery. The model switch gate reads the current leg and the operator activity hook checks for agent-issued commands. |
| `state/harness-mod-loaded.json` | Resident bridge `loaded` verb | Queue and command hooks check the session ID and queue protocol. |
| `state/.heartbeat`             | heartbeat-touch.ts only                             | heartbeat (detect activity gaps)                              |
| `state/.lifecycle.lock`        | hermitd-start.ts only                                | hermitd-stop.ts (cleanup)                                      |
| `state/bypass-unaccepted-notified` | hermitd-start.ts only (set after the notice is sent, removed once bypass mode is accepted or off) | hermitd-start.ts (one notice per episode) |
| `state/cost-index.json`        | cost-tracker.ts + subagent-cost.ts (each folds its own append; tmp+rename, offset-based) | cost-tracker.ts (getCumulativeCost fallback), doctor-check.ts |
| `state/subagent-cost-seen.json` | subagent-cost.ts only, under `state/subagent-cost.lock` (per-agent token totals already logged; entries expire after 7 days) | subagent-cost.ts (logs only the increment on a repeat SubagentStop) |
| `state/watchdog-state.json`    | hermitd-watchdog.ts only                             | doctor-check.ts (`last_run` liveness + `consecutive_stale` + `last_hygiene_eval` + `hygiene_eval_counts`) |
| `state/context-surface.json`   | cost-tracker.ts only (derived at each compaction boundary) | hermitd-watchdog.ts (compact-tier conversation gate), doctor-check.ts (`context-age`) |
| `state/watchdog-events.jsonl`  | hermitd-watchdog.ts + channel-send.ts (append; maintainer fallback and undelivered client notices)                    | doctor-check.ts (event counts), resident-start (restart reason)|
| `state/template-manifest.json` | `lib/pristine-baseline.ts`, called by hatch-scaffold.ts (bin baseline), `manifest-seed.ts` (docker-setup entrypoint baseline) and evolve-plan.ts (hermit-evolve update-after-copy) | evolve-plan.ts (classify), doctor-check.ts (shape check) |

Project-root Docker ownership is separate: the renderer owns header-marked `Dockerfile.hermit` and `docker-compose.hermit.yml`, deriving both from config before every host `up`, `restart` and `update`. Evolve classifies only the entrypoint and seeds only its Docker baseline. The operator owns `docker.packages`, `docker-build.hermit-local.sh`, `docker-entrypoint.hermit-local.sh`, and `docker-compose.override.yml`. Compose applies base, security overlay, then operator override. Conversion is a complete, retryable migration described by docker-customize.

Per-file update policies for managed files under `.hermit/`:

- **bot-owned-overwrite**: `state/` runtime files, `config.json` keys added by upgrade — written by the hermit, overwritten on upgrade with no review.
- **operator-owned-never**: `INSTRUCTIONS.md`, `HEARTBEAT.md`, `sessions/`, archived proposals, hermit never overwrites.
- **boot-critical-replace** (`bin/`): conflicts replace with the upstream version (`chmod +x`); operator's copy preserved as `.bak`; stale wrappers can dead-end the hermit so keeping them is never safe.

---

## Memory Model

Per-conversation recovery reads the chat log to answer unfinished channel turns; `channel_recovery` controls its enablement and maximum age. Routine recovery shares the idle reconcile and `state/recovery-pending` marker, keeps occurrences in `state/routine-unfinished.json`, and queues a notice for each interrupted run without replaying it.

```
+----------------------------------------------+
|  INSTRUCTIONS.md                             |
|  Owner: Human. Lifetime: permanent.          |
|  Project context, priorities, constraints.   |
+----------------------------------------------+
|  Auto-memory (Claude Code built-in)          |
|  Owner: Agent. Lifetime: persistent.         |
|  Engineering lessons, codebase patterns,     |
|  operational experience. Primary input       |
|  for reflection.                             |
+----------------------------------------------+
|  compiled/                                   |
|  Owner: Agent. Lifetime: managed.            |
|  Durable domain outputs — briefings,         |
|  decisions, postmortems, assessments.        |
|  Injected on startup.                        |
+----------------------------------------------+
|  tasks/T-*.md                               |
|  Owner: task.ts. Lifetime: permanent.         |
|  Task, plan, progress, blockers, findings.   |
+----------------------------------------------+
|  TASKS.md                                   |
|  Owner: Agent. Lifetime: permanent.          |
|  Operator policy for recording assignments. |
+----------------------------------------------+
|  state/channel-log.sqlite (PROP-010)         |
|  Owner: Agent (hooks). Lifetime: substrate.  |
|  Forward-only DM log — the conversational    |
|  layer above didn't capture. Rows expire    |
|  by age. Nightly dream uses transcripts to  |
|  maintain memory and topic pages.           |
+----------------------------------------------+
```

INSTRUCTIONS.md is human-curated: your hermit changes it only when someone with the `settings:instructions` right asks. Auto-memory is Claude Code's built-in [persistent memory](https://code.claude.com/docs/en/sub-agents) and the primary input to learning. `compiled/` is for durable domain outputs the operator wants surfaced across sessions — distinct from auto-memory, which handles operational lessons. Task records hold progress and lessons. Readers consume normalized outcomes; operator policy lives in TASKS.md. `channel-log.sqlite` is the episodic substrate below all of the above: it captures the operator's actual DM text (deterministically, at hook level) so a concluded channel thread survives context compaction even before anything from it gets promoted. It's feature-detected everywhere it's read — a hermit with no channel traffic never creates the file, and recall simply sees nothing from this source.

A reflect candidate passes one agent gate before anyone is asked for consent. Scripts check what a script can decide (`proposal.ts gate --gate ledger` for a ledger pattern, `--gate citation` for a quoted memory line or a cited state file), then `proposal-triage` decides once, reading the cited task records. The agent has read-only tools and no private memory. Every gate verdict is a row in `state/proposal-metrics.jsonl`: doctor's reflect line counts the suppressions and the reflect Component Health check bounds over-suppression. To add a gate of your own, run your skill as a routine through `reflect --check-id <id> --check <skill>` or point the `reflect` routine at your own skill; consent from whoever decides the proposal stays the last step either way.

### Knowledge directories

```
.hermit/
  raw/          # Domain inputs (fetched data, snapshots, logs) — ephemeral
    .archive/   # Expired raw artifacts, moved by archive-raw.ts
  compiled/     # Domain outputs (briefings, decisions, assessments) — durable
  knowledge-schema.md  # Per-hermit behavioral schema: what to produce and when
```

**Ownership boundary:** Claude Code memory owns instructions, preferences, and recurring operating context; hermit knowledge owns domain artifacts; skills own procedures.

A legacy `procedure-brief` (`type: procedure-brief`) is the boundary case: it lives in `compiled/` as a *record* of what recurring procedure was observed and which sessions showed it. Reflect no longer discovers procedures; task-close learning writes live procedures under `.claude/skills/`, with resident-owned ledger, history and archive state under `.hermit/state/`. The brief is not injected at startup (it is a transient record, not a durable domain output); the installed skill is what the operator cares about day-to-day.

**Scope boundary:**

| Concern | Owner |
|---------|-------|
| Operational learning (lessons, patterns, preferences) | Auto-memory |
| Durable domain outputs the operator wants surfaced across sessions | `compiled/` |
| Domain operational inputs | `raw/` |
| Session state | `state/` |

`compiled/` artifacts use the [frontmatter conventions](frontmatter-contract.md) with a required `type` field. Startup injection reads `compiled/` frontmatter and injects the newest artifact of each type within the configured char budget (`knowledge.compiled_budget_chars`, default 2500, range 500–6000). Artifacts tagged `foundational` are always injected first. For deep retrieval of specific history, use `/recall`.

---

## Learning Loop

```text
Evidence -> script citation check -> triage -> proposal task waiting on its decider's consent
Question outliving its turn -> task input decision with authority and resume procedure
Reply -> task answer --chat --user -> check that this person may answer -> recorded answer
Consent yes -> normal task intake -> shared apply procedure -> executable check or result decision
Consent no -> cancelled task with a dedupe latch
```

Task records own proposals and durable questions. Reflect never applies a change on an evidence label alone. Pending decisions receive at most two confirmed deliveries per generation; a send that reaches no chat counts as one, because the agent asks in its conversation instead, and other failed sends consume none. A question sent with the reply tool counts when its record is saved with `--asked`. After that they remain in scoped briefs, status and the dashboard without expiring. Admin decisions go where `send.operator_question` says. With nothing set, a question from someone's request goes to their chat when someone there may answer it, and others wait on the host. Other inputs reach their owning chat. Delivery does not grant authority.

Hermit provides the **timing infrastructure** (when to reflect), the **proposal pipeline** (structured proposals that wait for a yes from someone who may give it), and the **tier classification** (which proposals need what level of approval). Claude handles the intelligence — noticing patterns, assessing confidence, formulating proposals.

### Daily Rhythm

Morning routine (configurable time, default: active hours start + 30m): brief, pending decisions and priorities within the brief scope.
Evening routine (configurable time, default: active hours end - 30m): task outcomes, reflection, preparation for tomorrow.

Both are managed by `/hermitd:hermit-routines`. One native plugin monitor evaluates enabled schedules outside the session. Skipped fires cost zero model tokens, and routines due in one poll share a wake. The monitor defers while an operator turn is open, as indicated by `state/operator-turn-open.json`, which Stop clears with a 60-minute TTL backstop. If the routine monitor misses its first tick, `load` registers per-routine CronCreates, which wait until the session is idle. An internal daily 04:00 anchor renews those registrations in place.

### Scheduling ownership boundaries

Four mechanisms handle background work — each owns a distinct axis:

- **hermit-routines** owns time-based semantic work such as reflection, plugin checks and weekly review. Its native monitor checks eligibility ahead of each wake. The watchdog restarts dead monitor supervisors or queues a re-arm for stale liveness. CronCreate fallback renews its own registrations.
- **heartbeat**; health/checklist/idle-wake gate only, on its own fixed cadence (default 30m), separate semantics from routine scheduling. Polls via `--peek` in a bash subprocess (zero model cost when quiet); wakes the model only on `EVALUATE` verdicts. Must not be merged into routines; routines and heartbeat now both reach a zero-token quiet path independently, but they gate on different questions (a routine's own cron vs. the checklist's staleness) and merging would conflate the two.
- **watch**: a requested watch is saved until stopped and runs under a background monitor across restarts. A watch that is a step toward another outcome uses the Monitor tool and ends with the session. Neither is a scheduler.
- **watchdog** — out-of-session process recovery (restart, wedge-nudge, re-arm). `context_hygiene.clear` and `context_hygiene.compact` run on every scheduler tick **independent of `watchdog.enabled`**; they are scheduler-owned context-hygiene co-located in the watchdog script, not watchdog features. Setting `enabled: false` disables restart/nudge only.

Weekly chat retention runs beside state backup and telemetry export. It maintains local state without a session or model, so a detached process can prune even when chat is idle without delaying recovery. The watchdog accepts no user jobs or routine schedules.

New periodic semantic work belongs in hermit-routines. A plugin check uses `reflect --check-id <id> --check <namespaced skill>` as its routine skill. Heartbeat, watchdog, and watch must not become general schedulers.

### Context Hygiene

`context_hygiene.clear` queues `/clear` for the core mod without a model wake after an hour of operator quiet, after a context reaches 24 hours, or after policy changes. Defaults are `enabled: true`, `quiet: "1h"`, `max_age: "24h"`, and `min_tokens: 20000`.

Every trigger waits for the safe execution boundary: matching runtime identity, idle observed for at least 60 seconds, no running task worker, an idle or shell registry entry when present, and enough compactible tokens; the core mod checks it again when it claims the request. Lifecycle guards and the lifecycle lock also apply. `state/context-clear.json` records the trigger, and the resident's SessionStart fills in the reset time and policy hash once the clear has happened, so the same reason does not fire twice for the current reset. Machine-learned chat destinations and version stamps do not count as policy edits. Native monitors survive a clear and are not re-armed for it.

The standalone clear and the routine `context_hygiene.compact` tier are separate. Compaction summarizes the conversation; a clear discards it. Task records survive either action. See [configuration](config-reference.md#context_hygiene).

---

## What You Give Up / What You Gain

**Give up:** No web dashboard, no metrics visualization, no multi-tenant isolation, no custom tool definitions (use Claude Code's native tools or [MCP servers](https://code.claude.com/docs/en/mcp)).

**Gain:** Understand it in 30 minutes. No version conflicts, no build failures. Works with any codebase in any language. Task records are human-readable markdown — grep them, review in GitHub, feed to another agent.

---

## Configuration Reference

For saved and effective values see the [configuration reference](config-reference.md). The launch paths below show where those values go.

### Environment Variable Flow

```
config.env + channel state dirs -> hermitd-start -> launch overlay env -> Claude Code -> hooks, Bash
                                            -> shell env (tmux env file) -> MCP servers
config.voice -> hermitd-start -> launch overlay outputStyle
```

Truthy ambient values win over configured environment values in every carrier.

**Shell environment:** `CLAUDE_CONFIG_DIR` and authentication values reach the launcher through the shell and are forwarded to its child. In Docker, authentication values come from `.env`; a key exported only in the host shell is not forwarded. OAuth credentials remain in `.credentials.json`.

**Operator user or managed settings:** Claude Code may resolve its own config directory from these scopes inside the session. The startup hook records the effective config directory so the watchdog can use the resident's value.

**Launch overlay and process environment:** `config.env` and every channel's derived `*_STATE_DIR` reach only the launched resident through the overlay and shell environment. Relative state dirs resolve against the project root; an omitted channel state dir defaults to `.claude.local/channels/<name>`. The overlay also carries `outputStyle`, a native setting and not an environment variable.

**Process-scoped profile:** `AGENT_HOOK_PROFILE` remains outside the overlay. The launcher resolves it per boot and forwards it in process environment, including the tmux env file. It is removed from shared local settings.

### config.json env defaults

| Field                             | Value      | Purpose                                            |
| --------------------------------- | ---------- | -------------------------------------------------- |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | `1` | Skips subagent spinner-label requests |
| `AGENT_HOOK_PROFILE`              | _(unset)_  | Active hook profile. Not seeded — absence means "no preference", which resolves to `strict` on a managed launch and `standard` on an interactive one |
| `DISCORD_STATE_DIR`               | (derived)  | Explicit channel path or bare-host project default |
| `TELEGRAM_STATE_DIR`              | (derived)  | Explicit channel path or bare-host project default |

**Compaction ownership.** Context compaction has three paths. The watchdog's `maybeContextCompact` (`context_hygiene.compact`) does most of the work; its guards are in [context hygiene](config-reference.md#context_hygiene). Native autocompact fires at the window Claude Code tunes for the model; change it with `/autocompact`. Claude Code's native [idle compaction](https://code.claude.com/docs/en/settings-reference#idlecompaction) compacts a large conversation left idle and catches what the watchdog tier misses while it is blocked or inside its `min_interval`. Idle compaction's conditions, and the settings that turn it off or move its threshold, are on that page. The standalone clear (`context_hygiene.clear`) discards the context on quiet, age or policy triggers rather than on size. No hook injects model-visible compaction suggestions.

### Denied operations

Deny patterns block dangerous operations regardless of permission mode. See [Security](security.md) for the full deny list and defense-in-depth model.

---

## Known Limitations

1. ~~**O(n) cost-log scan**~~ — Fixed: `cost-tracker.ts` now maintains `cost-index.json`, an incremental byte-offset index updated on every Stop hook. The `getCumulativeCost` fallback renders from the index; the O(n) scan only runs on first use or after log truncation.

2. **Boot script timing** — `hermitd-start.ts` waits 3 seconds before sending commands to tmux. May not be enough on slow hardware. Fix: poll `tmux capture-pane` for readiness.

3. ~~**Silent cost-log corruption**~~ — Fixed: `cost-index.json` carries a `skipped_corrupt_lines` counter incremented on every `JSON.parse` failure; `doctor-check.ts` surfaces a `warn` when the counter is non-zero.
