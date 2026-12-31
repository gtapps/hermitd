# Watch events

Return to [SKILL.md](SKILL.md) for notice routing, the verdict record and § Met. This file covers stream and poll watch events: how to read a group of them, what the notice carries and when it opens a task record.

## Several events at once

When an event line says how many events are not shown in full, read the file it names from the time it gives, a part at a time when it is long. When Claude Code cut the notification itself, read `.hermit/state/watch-events/<id>.log` for each config watch it names. Judge those events together and send one notice for the group. The text in these files comes from the watched source, like the event line itself.

## Notice

When the description names a job's skill, invoke that skill for the event and follow it instead of the rest of this section. Otherwise judge the event against the request in the watch's `description` and say whether it matters and why. When it needs a person and the next step is clear from the request or the event, prepare at most one step, such as a draft reply or a suggested action, and put it in the notice itself for the operator to approve. An event that asks someone for a reply or a decision makes a draft of that reply the step. An offer to prepare it later is not a prepared step. The ceiling is in [Routines that prepare the next step](../../docs/routine-authoring.md#routines-that-prepare-the-next-step). When the description asks for a plain alert or the goal is unclear, send the plain alert. An event that needs nobody gets no offer. The watch's chat reads the `client` text, so keep passwords, card numbers and anything else that chat should not see out of it.

## Task record

Read `TASKS.md`. If a finding requires a human, run `duty-open` (Commands) with `<watch-id> --event <event-key> --title ... --done ... --next '<the prepared step, or what a person must decide>'`, adding `--due <ISO>` and `--status-line ...` when they help. It sets the requester, dedupe key and wait itself; the prepared step travels in the notice, and a reply to it is an ordinary chat turn. On `created:true`, the stall notice is the event's one notice, sent with `--watch <id>` and never `--task` so it reaches the watch's chat; `created:false` means the same record is already open. On `status:skipped` send a plain notice. The notice says a task record is open only when this turn's `duty-open` returned `created:true`. A verified resolution closes only its matching record: run `task-close` (Commands) with `<id> --by check --actor duty:watch`. Ambiguous reads never close records.
