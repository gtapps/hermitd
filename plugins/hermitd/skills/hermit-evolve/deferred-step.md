# Deferred upgrade step

## Resume

Read the saved decision through `.hermit/bin/hermitd-run evolve-steps resume <step-id> --attempt <attempt-id>`. If the command returns `done`, `reverted` or `skipped`, report the saved outcome without applying or recording the step again. For `decision_close_failed:<step-id> <attempt-id>`, rerun resume with those identifiers to retry task closure only. If the task remains open, review the decision history.

Proceed when the output includes the recorded answer for this step's decision generation. Apply that branch, keeping existing settings and file approval rules, then record its outcome using `evolve-steps record`. If the task still waits for an answer, leave the instruction pending.

For a scope decision, the command records the outcome after keeping or restoring the audited files. If it returns `operator_edit_required`, use Edit to restore `.hermit/OPERATOR.md` from the saved copy under the usual approval rule, then rerun the same resume command.
