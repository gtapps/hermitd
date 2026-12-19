# Watch events

Return to [SKILL.md](SKILL.md) for notice routing, the verdict record and § Met. This file covers one stream or poll watch event: what its notice carries and when it opens a task record.

## Notice

Judge the event against the request in the watch's `description` and say whether it matters and why. When it needs a person and the next step is clear from the request or the event, prepare at most one step, such as a draft reply or a suggested action, and put it in the notice itself for the operator to approve. An event that asks someone for a reply or a decision makes a draft of that reply the step. An offer to prepare it later is not a prepared step. The ceiling is in [Routines that prepare the next step](../../docs/routine-authoring.md#routines-that-prepare-the-next-step). When the description asks for a plain alert or the goal is unclear, send the plain alert. An event that needs nobody gets no offer. The watch's chat reads the `client` text, so keep passwords, card numbers and anything else that chat should not see out of it.

## Task record

Read `TASKS.md`. If a finding requires a human, open its record unless `config.tasks.duties_open_records` is false (unset means on): run `task-open` (Commands) with `--requester duty:watch --title ... --done ... --due <ISO> --dedupe-key duty:watch:<watch-id>:<event-key>`, then `task-block` (Commands) with `<id> --waiting-on admin --status-line ... --next '<the prepared step, or what a person must decide>'` and no `--option` or `--decision`: the prepared step travels in the notice, and a reply to it is an ordinary chat turn. Post the stall notice only on `created:true`, as the event's one notice with `--watch <id>` and never `--task`, so it reaches the watch's chat; repeated open digests refer to the same record. With the setting false, post plain messages. A verified resolution closes only its matching record: run `task-close` (Commands) with `<id> --by check --actor duty:watch`. Ambiguous reads never close records.
