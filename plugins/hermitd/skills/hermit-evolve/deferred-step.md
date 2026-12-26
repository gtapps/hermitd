# Deferred upgrade step

## Resume

Upgrade resolution closes the linked tasks with their outcomes. This procedure replaces the general question-only close step. Do not run `task close` after resume or record.

Read the saved decision through `.hermit/bin/hermitd-run evolve-steps resume <step-id> --attempt <attempt-id>`. If the command returns `done`, `reverted` or `skipped`, report the saved outcome without applying or recording the step again. For `decision_close_failed:<step-id> <attempt-id>`, rerun resume with those identifiers to retry task closure only. If the task remains open, review the decision history.

Proceed when the output includes the recorded answer for this step's decision generation. Apply that branch, keeping existing settings and file approval rules, then record its outcome using `evolve-steps record`. An older instruction that names `.hermit/OPERATOR.md` means `.hermit/INSTRUCTIONS.md` once the old file is gone. If the task still waits for an answer, leave the instruction pending.

If `evolve-steps record` returns `failed` after Retry, run `.hermit/bin/hermitd-run upgrade-run --attempt <attempt-id> --context full` to finalize the failed attempt and renew the question. Read `.hermit/bin/hermitd-run upgrade-attempt summary <attempt-id> --json`. Use [Step 10, Deferrals](SKILL.md#10-report) to deliver only the new decision for this step with its recorded task id, generation and options. If no new decision appears, report the block and leave the task open.

For a scope decision, the command records the outcome after keeping or restoring the audited files. If it returns `operator_edit_required`, use Edit to restore the `file` it names from the `source` copy under the usual approval rule, then rerun the same resume command.
