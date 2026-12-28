# Resume with new instructions

Inputs: helper name, instructions, watch note and flags, and optional
blocked-reply input from watch's helper poll handler. Return the outcome to
the caller so it can handle a resume that could not start.
For a helper with an `account`, run every `claude` command here as
`account-run <account>` (Commands) followed by the same arguments, and pass
`--account <account>` to the watch in step 4
([SKILL.md § Accounts](SKILL.md#accounts)).

1. Read the helper's row in `claude agents --json`. Ready means `status` is
   `idle` and `state` is neither `working`, `blocked` nor `scheduled`. With
   the blocked-reply input, also accept `status` `waiting` with `state`
   `blocked`: a helper stuck on a prompt or question, which a message cannot
   reach. Take its `id` as the bg id and its `sessionId` as the resume handle. Not ready or no
   row: end without resuming; never stop a busy helper.
2. Run `claude stop <bg-id>`, then in one bounded Bash call poll
   `claude agents --json` every 2s for up to 30s until no row has that `id`.
   Still listed at the deadline: end without resuming and report that outcome.
   Then call `TaskStop` on the old watch entry's `poll_task_id` when present;
   an error means it already exited.
3. Read each affected record’s current `report_id` with `task-list` (Commands) plus `--all --id <T-id> --json` as its baseline. Include the task id, `helper:<n>` and the requester's language in the instructions. From the project root, run
   `claude --bg --resume <sessionId> '<instructions>'` with no other flag.
   Apply the [SKILL.md](SKILL.md) launch limits' `'\''` quoting rule to every apostrophe in the
   instructions. The saved options include the helper system prompt; extra
   flags start a copy instead. Launch failure or any output other than a normal
   resume (for example "started a copy"): do not try again; tell the operator
   what it printed and end with that outcome.
4. Remove the helper's old watch entry if still live and write the registry,
   then invoke `/hermitd:watch session <name> "<note>" --id <bg-id>` plus the
   given flags and `--prior-report <id|null>` for the record. Restore the other watched records with their own baselines. Use the resumed session's bg id (the first 8 characters of its
   session id). Do not store these prompt instructions as `followup`: they
   were delivered by resume, not by message. If the watch declines, return
   that the resumed helper runs unwatched; a launched resume counts as
   reached even so.
