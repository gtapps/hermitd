---
name: hermit-evolve
description: Upgrades agent configuration and templates after a plugin update. Queued automatically at boot; type it only after updating a domain plugin by hand or to recover a pending upgrade.
disable-model-invocation: true
---

# Evolve the agent

Upgrade the project's hermit configuration after a plugin update.

## Commands

- `leftover-check`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-plan.ts .hermit leftover-check`

## Execution routing

For `report <attempt-id>`, deliver only outstanding notes, then stop. Read `.hermit/bin/hermitd-run upgrade-attempt summary <attempt-id> --pending-notes 0`, repeating with each non-null `next` offset. If empty, stop silently. Join numbered parts of a long note in order from part 0, including across pages. Compose the notes in the configured language per Step 10, preserving operator action markers. Send them in one message as the notes in **Deliver the result**, with `runner_end: finalized` and `last_event: report_started`. Skip all other steps, including migration, checks and restarts.

1. **Determine execution and delivery.** `unattended [<attempt-id>]` authorizes automated delivery through the maintainer leg. A typed invocation otherwise delivers in the session.
2. **Check the runner reference.** Run `test -f "${CLAUDE_PLUGIN_ROOT}/skills/hermit-evolve/reference.md"`. On failure, stop and log that the plugin root is unresolved.
3. **Join or mint an attempt.** Use `.hermit/bin/hermitd-run upgrade-attempt show <attempt-id>` when the invocation supplies an id. Otherwise run `.hermit/bin/hermitd-run upgrade-attempt mint --source evolve --actor agent:self`. Record the current UTC time with `date -u +%FT%TZ`. Run `.hermit/bin/hermitd-run upgrade-run --attempt <id> --context full`. If it returns finalized or blocked, run Step 10 now. If it returns `needs_model: true`, append `upgrade-attempt event <id> stage '{"stage":"evolve_started","state":"migrating"}'` and dispatch the `hermitd:evolve-runner` subagent with the Agent tool, passing the attempt id. Record its launch id in `runner_agent_id` on the same stage when available.
4. On completion, run Step 10 for the attempt id. Use the same step if the Agent tool returns immediately.

### 10. Report

Read `.hermit/bin/hermitd-run upgrade-attempt summary <id> --json`. Use the receipt as the source for outcomes. Ignore the runner's returned text and completion status. Read the configured language through `settings-edit .hermit/config.json get language` and compose the result in that language, retaining command names and paths.

- `finalized`: give the confirmed core version, any confirmed sibling versions and settings added. Use `finalized.audit_scope` to explain if settings history only covers the version stamp.
- `blocked`: say the upgrade stopped and explain the summary's `reason` in the operator's language. Include the last event and give the maintainer `hermitd doctor` for diagnosis.
- `no_work`: say the agent is up to date.
- `partial`: name `last_event`. Get the core target version from `upgrade-attempt show <id>`. Run `.hermit/bin/hermitd-run harness-request /hermitd:hermit-evolve "unattended <id>" --source update --purpose upgrade --expect-version <target-version> --resume-attempt <id>`. It records `resume_queued` once and issues a fresh `request-restart --when-quiet --expect hermitd=<target-version>` for a managed agent. If the resume is queued, tell the operator the agent is finishing the upgrade by itself. The resume runs in the current boot, and the restart waits for finalize.
- `none` or a missing receipt: say the upgrade left no record because its scripts did not start. Give the maintainer `hermitd doctor`.

After a finalized upgrade, arm `/hermitd:later add 1d "doctor has no new failures after upgrading to <version>" | .hermit/bin/hermitd-run upgrade-attempt verdict <id> --since <now>` (agent origin, `--timeout-s 120`). Use the UTC timestamp from Step 3 so the check covers failures first seen during the upgrade.

**Notes and findings.** Read the notes with `.hermit/bin/hermitd-run upgrade-attempt summary <id> --pending-notes 0`, paged and joined as for `report`; `--json` cuts long ones. Compose each note in the configured language, but keep text a note marks as verbatim exactly as it is, untranslated and complete. Preserve the operator action marker when `operator_action` is set. Send notes marked `host_command: true` or `maintainer_only: true` only through the maintainer leg. Summarize findings with the proposed replacement, hit count and representative file locations. When `deploy_pending` is set, give the maintainer the command `hermitd update`. Give the same instruction after a separately typed evolve that changed the Docker entrypoint.

**Deferrals.** First check each instruction's condition again on the current files, because a later step can have made the same change. Ask nothing when it no longer holds, and leave out a leftover that another open question of this upgrade already covers. Always ask about a failed step, because it blocks the upgrade. For an interactive run, ask about each deferred instruction and its options. For an unattended run, follow [channel-responder/questions.md](../channel-responder/questions.md). If the receipt already has a task id, use that task. Otherwise open the task with `--requester agent`, `--waiting-on admin`, the receipt’s explicit options in `--decision`, and `--dedupe-key 'upgrade:<attempt-id>:<step-id>'`. The decision uses `purpose: input`, `authority: admin`, and `resume: hermit-evolve/deferred-step.md#resume` for [the deferred step’s Resume procedure](deferred-step.md#resume). After opening it, record it with `.hermit/bin/hermitd-run upgrade-attempt event <attempt-id> deferred '{"step_id":"<step-id>","task_id":"<T-id>","generation":1}'`. Leave `step_id` out for an entry that has none. Send the question with `--notice --task <T-id>`, as [outbound.md](../channel-responder/outbound.md) describes. A leftover-check decision uses the [Fix procedure](leftover-check.md#fix-procedure). Resume only after `task answer` records a matching decision. If a branch is declined or cannot be applied, name the instruction and version that remain pending.

**Reconcile routines after a successful always-on upgrade.** If the receipt has `runner_end: finalized` and the refreshed `config.json` has `always_on: true`,
ask what actually needs re-arming before loading anything:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/routines.ts arm check .hermit ${CLAUDE_PLUGIN_ROOT}
```

`arm check` reports routine and heartbeat health in one read-only Bash call. Route on its JSON `status`:

- `healthy`: both legs are registered and current. Log it; invoke nothing.
- `arm` with `routines` in `legs`: invoke `/hermitd:hermit-routines load`, which
  makes exact-match routine migrations active immediately in CronCreate fallback mode (a migration
  that changed routines shows up in `reasons` as `fallback_drift`) and re-arms the heartbeat leg with it.
- `arm` with only `heartbeat`: invoke `/hermitd:heartbeat start`.
- `skip`, reason `paused`: the agent is paused and fires nothing until resumed. Log it; invoke nothing.
- `restart_required`: arm nothing, then continue to delivery. Append this as its own line, delivered through the maintainer leg: the monitors still run the previous version. An always-on agent with its watchdog running restarts itself at its next idle moment; without it, the operator types `/hermitd:hermit-restart` in a terminal or the Claude app.
- An `error` (`check_error:<reason>`): state was unreadable, so nothing is safe to re-arm. Append
  it and the manual `hermit-routines load` next action to the operator summary.

If reconciliation fails, append that failure and the manual `hermit-routines load` next action to
the report.

If Upgrade Instructions reported `restart_required` in receipt notes, use that route even when reconciliation reports healthy; do not re-arm against the previous resident prompt.

**Deliver the result.** In this order, each as its own message. When an answer has a `relay` field, whatever its `status`, send that message to every chat the field names, as [outbound.md](../channel-responder/outbound.md) describes.

1. **Summary.** Return it in the invoking conversation for a typed run, keeping host commands and `maintainer_only` notes for the maintainer. For an unattended run, send the plain summary through `channel-send.ts --notice` as `{"kind":"maintenance","client":"<summary>"}`. If it neither landed nor had a `relay`, add its notes to the next message.
2. **Notes for the maintainer.** Pass host commands and `maintainer_only` notes as `{"maintainer":"<message>","runner_end":"<runner_end>","last_event":"<last_event>"}` to `.hermit/bin/hermitd-run upgrade-attempt event <id> reported --stdin`, in one quoted heredoc (`<<'NOTES'`): notes name commands, and in any other form those can be refused as if you ran them. `maintainer` holds the notes themselves. Never send word that they were held back in their place, because that marks them as delivered. It sends the message where the lab sends technical detail and to no other chat, and records the report once it landed. With nothing for the maintainer, leave `maintainer` out. On `missing_field:maintainer`, notes are still unsent: send them. With no receipt, use `channel-send.ts --notice` and `{"maintainer":"<message>"}` instead.
   - When no chat took it (`route: "findings"`, or `reason` is `host_only` or `no_reachable_channel`), also write it in this conversation, which only the terminal and the Claude app show.
   - After `status: "relay"`, once all those replies went out, run the command again without `maintainer`.
   - After any other answer with `reported: false`, do not record the report: the notes are sent again at the next start. Go on to the saved questions either way.
3. **Saved questions.** Send each as in **Deferrals**, with no notes in it.

For `partial`, send no receipt notes and record no `reported`: the resumed run reports them once the work is done.
