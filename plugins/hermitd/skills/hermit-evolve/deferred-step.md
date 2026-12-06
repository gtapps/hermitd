# Deferred upgrade step

## Resume

Read the saved decision through `.hermit/bin/hermitd-run evolve-steps resume <step-id> --attempt <attempt-id>`. Proceed when the output includes the recorded answer for this step's decision generation. Apply that branch, keeping existing settings and file approval rules, then record its outcome using `evolve-steps record`. Close a task opened solely for this choice with the outcome. If the task still waits for an answer, leave the instruction pending.

For a scope decision, the command records the outcome after keeping or restoring the audited files. If it returns `operator_edit_required`, use Edit to restore `.hermit/OPERATOR.md` from the saved copy under the usual approval rule, then rerun the same resume command.
