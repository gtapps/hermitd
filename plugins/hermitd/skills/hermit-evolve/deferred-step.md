# Deferred upgrade step

## Resume

Upgrade resolution closes the linked tasks with their outcomes. This procedure replaces the general question-only close step. Do not run `task close` after resume or record.

Read the saved decision through `.hermit/bin/hermitd-run evolve-steps resume <step-id> --attempt <attempt-id>`. If the command returns `done`, `reverted` or `skipped`, report the saved outcome without applying or recording the step again, and say what its `note` says when it has one. For `decision_close_failed:<step-id> <attempt-id>`, rerun resume with those identifiers to retry task closure only. If the task remains open, review the decision history.

Proceed when the output includes the recorded answer for this step's decision generation. Apply that branch, keeping existing settings and file approval rules, then record its outcome using `evolve-steps record`. For `kind: script`, Retry means `.hermit/bin/hermitd-run evolve-steps run <step-id> --attempt <attempt-id>`, which runs the step and records it. Only when its outcome is `prose`, take the step with `.hermit/bin/hermitd-run evolve-steps next --attempt <attempt-id>`, carry it out yourself and record it. An older instruction that names `.hermit/OPERATOR.md` means `.hermit/INSTRUCTIONS.md` once the old file is gone. If the task still waits for an answer, leave the instruction pending.

Before you apply an accepted answer, check the instruction's condition again on the current files, because a later step can have made the same change. If it no longer holds, change nothing, record the step `skipped` and say that nothing was needed. Otherwise apply it. When the instruction names a command, run that command instead of editing the file by hand. If the change is refused, say in your reply which change was not applied and give the command the owner can run in the agent's folder on the host, as `hermitd run <verb> <arguments>`. Then record the step `skipped`.

If `evolve-steps record` or `run` returns `failed` after Retry, run `.hermit/bin/hermitd-run upgrade-run --attempt <attempt-id> --context full` to finalize the failed attempt and renew the question. Read `.hermit/bin/hermitd-run upgrade-attempt summary <attempt-id> --json`. Use [Step 10, Deferrals](SKILL.md#10-report) to deliver only the new decision for this step with its recorded task id, generation and options. If no new decision appears, report the block and leave the task open.

If `evolve-steps record <step-id> <outcome> --attempt <attempt-id>` returns `unlisted_files`, name each `file` in your reply, say it changed while this step was open and the step did not list it, and offer to put it back. `copy` is the file as the step found it, and `null` means the file is new. Put a file back only when asked, because someone else may have made the change.

When the step is recorded and the upgrade is still blocked, continue it with `.hermit/bin/hermitd-run upgrade-run --attempt <attempt-id> --context full`. Handle its result as in [Execution routing](SKILL.md#execution-routing) step 3: more prose work goes to the runner, and a finished or blocked upgrade goes to Step 10. The summary also lists questions that are already settled, so ask only those whose task is still open.
