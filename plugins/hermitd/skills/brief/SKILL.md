---
name: brief
description: Returns a 5-line executive summary of recent work. Checks open records first, then recent task outcomes. Activates on messages like "brief", "what happened", "morning update", "overnight summary", "progress", "what are you working on", "how's it going".
---
# Task Brief

Provide a concise executive summary of recent task activity. Designed for morning check-ins, phone/channel consumption, and quick status updates.

## Commands
- `brief-digest`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/brief-digest.ts .hermit`
- `artifact-render`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts render <type> .hermit`

## Always-On Delivery Rule

If `config.always_on` is `true`, deliver all operator-facing output per `prompts/resident.md § Operator Notification`. The terminal is unmonitored in always-on mode. For the push-fallback branch, condense the brief to a single line (per § Operator Notification push format): include whichever of waiting decision count and active heartbeat alerts are present and non-zero; omit zero or unavailable fields. Example: `Brief: 16 decisions waiting, 1 alert — open CC to view`. In interactive mode, output to terminal. This applies to all flags below.

## Scope and data

1. Build `<selector>`: when told `This is routine <id>.`, use `--routine <id>`; otherwise, when asked in a chat, use `--chat <source>:<chat_id>` from that message's conversation key, including its `~<thread>` suffix when the channel maps threads; otherwise, from the terminal or Remote Control, use `--agent`.
2. Resolve the active flag (`--morning`, `--evening`, "brief today"/"daily summary"/"what happened today", or no flag).
3. Read `bun ${CLAUDE_PLUGIN_ROOT}/scripts/brief-digest.ts .hermit <mode> <selector>` once, with `morning`, `evening` or `daily` as the mode (`morning` for a no-flag brief), and compose the brief from it in this session. Its `scope` says which records the brief covers. When its `agent_steps` is `false`, skip agent-wide admin decisions, duties, the upgrade check, `last-brief.json` writes, dashboard refresh and `OPERATOR.md` priorities. Deliver to the answering chat; a routine uses the digest's `destination`. For a morning brief with `agent_steps: true`, also read `.hermit/OPERATOR.md` if present, for operator priorities.

Read the digest fresh each turn and keep the project root as the working directory. It is the only task, duty and decision data a brief reads: never open task files, proposal archives, caches or frozen session archives to supplement it, and never recover left-out items with more reads. It already applies `agent_steps` and chat scope to `decisions_pending`; never age a queue or make a separate decision read.

### Reading the digest

- **`open` rows.** `runnable` rows are queued work in the morning and tomorrow's work in the evening and daily briefs. Rows whose `state` is `finishing`, `unconfirmed` or `waiting` and whose `decision_pending` is `false` form the Waiting line: `finishing` means nothing is needed from the operator, `unconfirmed` means a result awaits confirmation (from `waiting_on` when set), and `waiting` means the work needs the party in `waiting_on`, named by `waiting_label` when set. A `delegated` row is work a helper or worker is running: never queued work, tomorrow's work or an operator wait.
- **`decisions_pending`** are the waiting decisions: give each current question and its options in plain language, without ids.
- **`records`** (evening and daily) are today's tasks, one line each, summarized from the field `summary_from` names. For `check`, use the title plus the check output after `check:exit-0:` in `closed_reason`; for `result_verdict` and `title`, add the outcome and take nothing else from the result. A `result_truncated` result is an excerpt, never complete evidence: never quote or summarize it. Only `done` counts as done; label cancelled and unconfirmed outcomes.
- **Findings** come from the records' `lessons`, whatever their date. Skip a lesson that the record's own `result` contradicts, keep every distinct lesson, and merge only lessons that say the same thing.
- **`decisions`** become `<task title>: <what changed, why>`, without the actor.
- **`latest`** (morning and no flag) is the newest record: its `status`, the date from `closed_at` else `opened_at`, its title as what is being worked on, and its waiting reason or open work as next. It can predate last night. When it is null, say "No task history yet."; never fall back to archived reports.
- **`duties`**: one line each with the name, requested settings and observed liveness. `health: ok` is healthy even beside an old `last_woke`, since a precheck skip leaves it unchanged; `failing` is a discrepancy. When `health` is null, compare requested and observed yourself.
- **`omitted`**: say plainly when any count is non-zero, including clipped text and items left out. When `scope` is `chat`, `omitted.open` counts work that belongs to other chats: never mention it, and never read task records, `TASKS.md`, memory or the channel log to find it. A chat-scoped brief names only the work the digest returned. Every other count is an item dropped for length, so give no other reason.

## Flags

### --morning (routine mode)

**Delivery:** For `agent_steps: false`, skip the `last-brief.json` write and dashboard refresh and deliver per the Always-On Delivery Rule. For `agent_steps: true`, write the full composed brief text (before any push-fallback single-line condensing) to `.hermit/state/last-brief.json` as `{"kind":"morning","text":"<brief text>","generated_at":"<now, ISO>"}`, so the dashboard's "latest brief" section can pick it up. Then refresh the dashboard per `${CLAUDE_PLUGIN_ROOT}/docs/artifacts.md`; if it returns a URL, append a final line `📎 <url>`. Then deliver the brief to the operator (see Always-On Delivery Rule above).

Emphasize forward-looking content. Compose from the morning digest:
- **Waiting decisions:** `decisions_pending`
- **Operator priorities:** `OPERATOR.md`, only with `agent_steps: true`
- **Queued work:** runnable `open` rows
- **Waiting:** the Waiting line from `open`; omit the line when it is empty
- **Duties:** `duties`
- **Task context:** `latest`, with its date; the framing below does not make it overnight activity
- If `config.always_on` is `true`: frame as "what happened overnight (activity since evening routine)"
- If `config.always_on` is `false`: frame as "here's where things stand"
- **Decisions:** `decisions`; omit the line when it is empty
- If `agent_steps` is `true` and `config.always_on` is `true`: run `bash "${CLAUDE_PLUGIN_ROOT}/scripts/check-upgrade.sh" "${CLAUDE_PLUGIN_ROOT}"` from the project root; output nothing for `OK`. For `status: "upgrade_available"`, append `⚠ Plugin update available: v<config_version> → v<plugin_version>, type /hermitd:hermit-evolve in a terminal or the Claude app`. For `"stale_plugin_runtime"`, append `⚠ Stale plugin install` with both versions, and that the admin finishes it with `hermitd update` on the host. Never call it an update or suggest evolve: it cannot help. (Interactive operators see it at resident startup.)

**Waiting decisions.** List `decisions_pending` quietly in this brief. Admin decisions appear only with `agent_steps: true`; requester and chat inputs follow the digest's visibility scope, including `agent_steps: false`. No queue aging, expiry, delivery-count write or extra push occurs here. Replies use the normal `task answer` route.

### --evening (routine mode)

**Delivery:** For `agent_steps: false`, skip the `last-brief.json` write and dashboard refresh and deliver per the Always-On Delivery Rule. For `agent_steps: true`, write the full composed brief text (before any push-fallback single-line condensing) to `.hermit/state/last-brief.json` as `{"kind":"evening","text":"<brief text>","generated_at":"<now, ISO>"}`, so the dashboard's "latest brief" section can pick it up. Then refresh the dashboard per `${CLAUDE_PLUGIN_ROOT}/docs/artifacts.md`; if it returns a URL, append a final line `📎 <url>`. Then deliver the brief to the operator (see Always-On Delivery Rule above).

Emphasize backward-looking content. Compose from the evening digest:
- **Tasks today:** `records`.
- **Key findings:** the findings from the records' lessons.
- **Decisions:** `decisions`; omit the line when it is empty.
- **Tomorrow:** runnable `open` rows.
- **Waiting:** the Waiting line from `open`; omit the line when it is empty.
- **Left out:** `omitted`, as Reading the digest says; omit the line when every count is zero.
- **Duties:** `duties`. Unconfirmed results remain open until checked, confirmed, or cancelled; report them without prompting for a session close.

### No flag (default)

General purpose summary as described below.

## Plan

1. Use only the morning digest read in Scope and data. If `open` rows exist, summarize their titles, states and waiting reasons, reading them as Reading the digest describes.
2. Otherwise summarize `latest`, naming the actual outcome in the summary.
3. Surface only a duty whose `health` is `failing`, or whose `health` is null and whose requested and observed state disagree.
4. When `decisions_pending` is nonempty, append `Waiting: N decisions` using its row count. Make no extra data reads.

## Output Format

One line per field below, plus an optional line for waiting decisions (see Plan step 4):

```
[Brief] YYYY-MM-DD | [tags if present]
Working on: one-line description
Status: completed/partial/blocked/cancelled
Done: step1, step2, step3
Next: description of next action (or "No next action" if all done)
```

## Rules

- One line per field; a reader on a phone should get the whole brief without scrolling. Extra lines only for the alert count, the waiting-decision count, and the decisions and waiting lines in routine briefs
- When delivered over a channel, replace every slash-command pointer in the template with the plain reply the operator can send (e.g. 'reply "start" to begin', 'ask me for a health check'); command names stay in terminal output
- Use the record's date, not today's date
- Include tags in the header only if they exist
- For "Done", list only records with outcome `done`. Label cancelled and unconfirmed outcomes explicitly.
- For "Next", name an open record or its waiting reason; do not infer success from a result awaiting confirmation.
- Open, waiting and queued items come only from the digest read this turn. Earlier briefs (`state/last-brief.json`, `compiled/brief-*`) and earlier conversation are never sources for them; a closed record is never listed as open, waiting or queued.

## Daily Summary Format

When invoked with "brief today", "daily summary", or "what happened today":

Compose from the daily digest with the same inputs as `--evening`. Format as a day-level summary covering: work done, decisions (what changed and why; omit the line when there are none), and proposal tasks opened/completed.
