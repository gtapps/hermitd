---
name: hermit-doctor
description: "Inspect the hermit in four modes: (1) default health checks (runtime, config, hooks, state integrity, cost, scheduling, channels, credentials, permissions, docker, backup) and safe repairs (`--fix`); (2) state-of-the-hermit health snapshot (`health`: alerts, pending decisions, routines, knowledge lint, channels, fragile zones, recent learnings); (3) cost and evolution trends (`trends`: cost trend, proposal velocity, routines and watches, top outputs, growth since hatch). Activates on messages like 'health check', 'diagnose the hermit', 'what's wrong', 'run diagnostic', 'how's the hermit', 'is anything broken', 'hermitd status', 'are routines running', 'what's stuck', 'any fragile zones', 'recent learnings', 'check knowledge', 'lint knowledge', 'how am I trending', 'cost trend', 'evolution report', 'am I improving', 'proposal velocity'."
---

If this routine is interrupted, send only a technical notice to the maintainer. Leave further work to the next scheduled run.

Record notes only inside an open record's turn, using `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts note .hermit <id>` with the note on stdin. Otherwise skip record notes. Never edit a task file directly.

# Hermit Doctor

## Modes

Pick the mode from the argument or the operator's request:

- **Checks (default, for any argument not listed below):** run the diagnostic check flow below.
- **`--fix` (safe repairs, typed by the operator):** follow [fix.md](fix.md).
- **`health` (state-of-the-hermit snapshot, alerts, pending decisions, routine engagement, knowledge lint, fragile zones, recent learnings):** follow [health.md](health.md). A plain question about how the agent is doing, with nothing named as wrong, is this mode.
- **`trends` (cost trend, proposal velocity, monthly evolution report, top outputs, growth since hatch):** follow [trends.md](trends.md).

Runs health checks against the current hermitd install (`channel-liveness`
is the only one that performs outbound API calls — see Notes) and surfaces the summary. Safe
to run at any time. Its only side effects are writing
`.hermit/state/doctor-report.json` and `.hermit/state/doctor-alerts.json`,
appending a summary block to the open task record, and one mechanical repair: NUL bytes a
crash left ahead of intact ledger rows are stripped, with the original kept as `<name>.bak`.

## Commands
- `task-note`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts note .hermit`
- `cost-report-reflect`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/cost-report.ts reflect .hermit`
- `proposal-metrics`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/proposal.ts metrics .hermit`
- `routines-health`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/routines.ts health .hermit`
- `plugin-root`: `${CLAUDE_PLUGIN_ROOT}`

## Notification route

A finding gets one notification per unresolved episode: the check script records it, you send it
once, and it stays silent until it resolves. A send that never reached the operator is re-offered
on the next run rather than counted as delivered.
Every run sends the same two-leg notice and `channel-send.ts` resolves each leg against this
install's own config: the plain part is `maintenance`, the technical part is `technical`,
and either stays on the host (`state/watchdog-events.jsonl`) when the lab picked no chat for it. A chat that
is unreachable fails closed to that file and never spills into the primary chat.

## Steps

1. Run the check script:
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/scripts/doctor-check.ts .hermit
   ```
   The script writes `.hermit/state/doctor-report.json` and prints the same
   JSON to stdout. It exits 0 unconditionally — on any internal failure the failing
   check reports `status: "fail"` in its own entry rather than crashing the report.

   When the `tool-grants` row has `unchecked`, look up each name there: ToolSearch with `select:<name>`,
   or for a name ending in `__*` a search for that server, unless your own tool list already shows it. Capitals make no difference. Then pass
   back the names you did not find, or none, and use only the report this prints from here on:
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/scripts/doctor-check.ts .hermit --tools-missing [<name>…]
   ```

2. Parse the JSON. `checks` holds one row per check. A row with `status: warn` or `fail` is a problem.

3. Inside an open record's turn, record the per-check summary with `task.ts note .hermit <id>`. Otherwise skip the note.

4. Return the answer [What to return](#what-to-return) describes, and nothing else.

5. **Escalation.** The script already computed this — do not recompute it, and do not write alert
   state yourself. Read the `escalation` object from the step-1 JSON:

   - `escalation.persisted: false`: the ledger could not be written. `prior_state_known: false`:
     the ledger was unreadable and had to be rebuilt, so what was already announced is unknown.
     **On either, send no notice and mark nothing**, whatever `new` holds: a notification you cannot dedup would repeat
     every run. The answer you return still carries the findings.
   - `escalation.new` — findings owed to the operator, each `{id, status, detail}` plus an
     optional `tier`. Empty means everything currently failing has already been announced; send
     no notice.
   - `escalation.resolved` — check ids whose finding cleared. Recorded, never announced: there is
     no "recovered" ping.

   **When `escalation.new` is non-empty.** Compose one complete, concise summary covering every
   listed check, its detail, and a named next action, in the operator's configured language.
   When the finding is `classifier-denials`, name what was blocked by kind: a `bun` block is
   usually a hermit script, a call-shape/upstream matter the hermit reports; interpreter heredocs
   (`python3`, `node`) are something the hermit stops doing itself; an operator's own host needs an
   `autoMode.environment` entry naming it, managed through `/hermitd:hermit-settings rules`.

   **Rows carrying `tier: "maintainer"` go on the maintainer leg only.** Their content is what the
   `PermissionDenied` hook already keeps off a client chat, so the payload splits by audience and
   `channel-send.ts` decides where each leg lands (§ Notification route).

   **Before sending, check the completed payload.** Use the configured language already in
   context (including the worker's language instruction); if unavailable, read only
   `config.language`. When unset, match the operator's conversation language. Check both
   `client` and `maintainer` prose and correct any language mismatch before sending. Only literal
   diagnostic excerpts may stay quoted in their original language; explanations and next actions
   must use the target language. Preserve identifiers, commands and paths. Keep a concrete next
   action for each finding; a `warn` status alone does not establish that it is minor or causes no blockage.
   Do this in the current turn, without another agent or model call.

   Deliver it once through the canonical notice path:
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-send.ts .hermit --notice
   ```
   One payload, whatever the invocation:
   `{"kind": "maintenance", "client": "<plain headline for the rows without a tier, plus the one next step>", "maintainer": "<technical rows only>"}`.
   The client leg is the only part of this notice that can land in a client chat, so write it to the
   channel voice rule — no check ids, file paths, USD or token figures; what is wrong in plain words
   and what the operator should do about it. The maintainer leg carries only technical rows
   (IDs, paths, spend, diagnostics and errors). When both audiences share a chat the script sends
   both parts together, so neither repeats the other. Omit `client` when every new row is tiered. Send no `fallback`
   key: its default is what routes the technical part.

   When doctor was invoked from a channel, do not quote a tiered row back into your reply; say a
   maintainer diagnostic was recorded and leave it at that.

   **Then confirm delivery**, so those findings stop being re-offered — only when the send actually
   landed (exit 0; on `relay`, only after the reply-tool send succeeds):
   ```bash
   bun ${CLAUDE_PLUGIN_ROOT}/scripts/doctor-check.ts .hermit --mark-notified <id> [<id>…]
   ```
   Pass every `escalation.new[].id` you just announced, tiered rows included. If the send failed
   or degraded, skip this step: an id left unconfirmed keeps `escalation.new` non-empty, so the
   next run retries it instead of dropping it, and the doctor routine keeps waking on it.
   For exit-code handling and the event-log fallback, follow
   `skills/channel-responder/outbound.md`.

## What to return

Write in the language of the person who asked, or in the configured language when nobody did. The answer holds only
what the case below asks for: notes, notices, escalation and reruns stay out of it. Use the first case that fits:

1. **The person asked for every check:** one line per row, `✓ <id>: <detail>` for `ok`, `⚠` for `warn` and `✗` for `fail`.
2. **Any problem:** the problems first, `fail` before `warn`, each with its next step. Then one line saying only that
   the other N checks are fine, where N is the number of `ok` rows. The `ok` checks are never named or listed.
3. **Every check is `ok`:** the whole answer is one line saying that every check passed and offering the full list. No
   check is named or listed.

When the report has a `backup-folder` row, add its detail with its link in each case. In a reply to a channel message,
a problem with `tier: "maintainer"` gets only the line step 5 gives it, because a client may read that chat.

Notices follow `escalation.new` (step 5), not this answer: a run where every check is `ok` sends none, and a finding
already delivered is not sent again. Clearing stale `doctor:*` entries is the script's job and happens on every run.

## What each check looks at

Per-check semantics and status rules: `${CLAUDE_SKILL_DIR}/reference.md`, read only when a row
needs interpreting.

This skill reports findings. Safe repairs run when the operator types `/hermitd:hermit-doctor --fix` in a terminal or the Claude app. The command queues a pending upgrade once and reinstalls an already-authorized watchdog scheduler. For a Docker agent, use `hermitd doctor --fix` in a terminal on its host. If the container is down and its image is missing its runtime, the command rebuilds the image and starts the container. In chat, name the applicable typed command as the next step. Remaining findings list the manual actions.

## Notes

- The check logic lives in `scripts/doctor-check.ts` so it can be unit-tested without
  invoking the model.
- Re-runs are cheap. No locking needed.
- `channel-liveness` is the only check that leaves the machine: one token-authed liveness
  call per already-configured, enabled channel, 5s timeout, fail-soft. Disabling a channel
  disables its probe. Every other check is a local filesystem read.
