# Routine Authoring

Plugin-added routines use `<plugin>:<name>` ids; bare ids belong to the operator. Hatches match existing routines by the full skill string, including arguments, and assign namespaced ids only to new rows.

For a new routine, start with an installed skill and a [schedule](config-reference.md#routines). To cut the cost of an existing routine, [check where it spends tokens](#when-a-routine-needs-this-pattern) and [scope the skill](#the-conversion-checklist). The [routine skill](../skills/hermit-routines/SKILL.md) owns registration and recovery.

## Weekly report precheck

For the [weekly client report](build-your-agent.md#weekly-client-report), use `/hermitd:hermit-settings routines` to add this single entry after installing the skill. It checks every 30 minutes on Friday from 09:00 to 16:30, in the agent's configured time zone. From chat, use the intended review chat because it will own the routine and receive its notices.

```json
{"id":"client-report","schedule":"*/30 9-16 * * 5","skill":"client-report","enabled":false,"precheck":"tools/client-report.sh","hold_notes":{"notes_missing":"The report is waiting for the finished notes."}}
```

Check that the script path is unused. Once the entry names it, save the gate from the project root.

```sh
.hermit/bin/hermitd-run script-save gate client-report --script-stdin <<'SH'
#!/bin/sh
if [ -e reports/draft.md ]; then
  echo SKIP
elif [ -s reports/ready.md ]; then
  echo WAKE
else
  echo "HOLD notes_missing"
fi
SH
```

Run `tools/client-report.sh` from the test project root with no notes (`HOLD notes_missing`), finished notes alone (`WAKE`) and a draft alongside them (`SKIP`). If the notes are missing on Friday, the review chat gets [one notice](#the-conversion-checklist), and the report runs at the next check after they arrive. The gate only decides whether to wake. The skill checks again because files can change and a [gate error can still wake the agent](#the-conversion-checklist).

After the trial, enable the approved routine through settings. Check `/hermitd:hermit-routines list` for the entry and `/hermitd:hermit-routines status` for the monitor or fallback registrations. Verify the draft after the first eligible Friday and [hand over the weekly process](build-your-agent.md#verify-and-hand-over).

## Plugin checks

A periodic plugin check is an ordinary routine, for example:

```json
{"id":"my-plugin:my-check","schedule":"5 9 * * 1","skill":"hermitd:reflect --check-id my-check --check my-plugin:my-audit-skill","enabled":true}
```

The wrapper invokes exactly that skill, with all arguments after `--check` passed verbatim. Actionable or contextual findings become one candidate with `Evidence Source: scheduled-check/my-check` and `Sessions: none`, routed through triage and the existing approval path. Quiet results produce no proposal. The routine owns cadence, model pins, and optional pre-wake gating.

## When a routine needs this pattern

A routine has a cost signature worth fixing when it:

- Runs frequently (daily or more) and shows up as a high-\$/run line — `/hermitd:hermit-doctor`'s
  `routine-cost` check flags it automatically (a routine whose \$/run exceeds both 3× the peer
  median and `doctor.routine_cost_floor_usd`), or scan `.claude/cost-log.jsonl` /
  `/hermitd:cost-reflect` by hand. Both sides of \$/run come from cost rows stamped
  `source_attribution_version: 2`; rows written before the attribution fix are ignored, so a
  freshly-upgraded hermit reports "insufficient history" until a routine has 3 clean fires
  (about 3 days for a daily routine, ~3 months for a monthly one). Subagent rows and the turn
  that ingests a subagent-completion notification add cost to the routine without adding a
  fire, so a delegating routine's \$/run reflects its whole delegated cost.
- Invokes a broad, `/resident-start`-style skill that loads a lot of context (recovery matrices,
  full state reads, conversational framing) to answer one narrow question ("is there anything to
  do?", "did this threshold cross?", "is this file stale?").
- Runs at the session model (no `model` override) even though its decision doesn't need the
  live conversation — it's stateless and self-contained.

None of this means every routine should be scoped. Routines whose value *is* the chat output —
a morning brief, an evening summary — need the live session and full prose; converting those
loses the thing they're for. Scope the routines that make a small decision, not the ones that
produce a report.

## The conversion checklist

1. **Author a purpose-built scoped skill** that reads only the state its decision needs, instead
   of reusing a broad skill built for interactive `/resident-start` entry. A scoped skill is small
   on purpose — it exists to answer one question, not to onboard a session.

2. **Pin it to haiku** via the routine's optional `model` field
   (`skills/hermit-routines/SKILL.md`, "Model-override substitution"). Setting `model` dispatches the skill to an isolated
   subagent (via the Agent tool) instead of running it in the live session — no session
   conversation is inherited, only filesystem access. The shipped
   doctor routine uses `"model": "haiku"` in `state-templates/config.json.template`.

3. **Return a verdict line, not transcript prose.** A dispatched routine's subagent "returns only
   a one-line status" (`skills/hermit-routines/SKILL.md`, "Model-override substitution", and the `model` Notes entry in the sibling `reference.md`) — design the
   scoped skill's output around that from the start, rather than writing a skill that produces
   rich output and then truncating it.

4. **Add a deterministic precheck script when the gate doesn't need the model at all.** If the
   decision "is there anything to do here?" can be answered in bash — a file's mtime, a threshold
   comparison, a hash — write a precheck script that prints one token and exits 0, and only load
   the skill body on the branch that needs it. The shipped archetypes:
   - `scripts/heartbeat.ts precheck`; emits `SKIP|<reason>`, `OK`, or `EVALUATE`.
     Only `EVALUATE` loads the heartbeat skill body.
   - `scripts/reflect-precheck.ts`: emits status `empty` or `run` with its due `phases`. On `empty` the precheck itself
     owns the audit trail (updates `reflection-state.json`) so
     reflect's skill body never loads on a no-op day.

   **Declare it as the routine's `precheck` and the check runs before the wake, not after it.**
   Set `"precheck": "tools/your-gate.sh"` (project-relative) on the routine entry: the routine
   monitor runs it at fire time, in its own subprocess, and a first stdout line of `SKIP` consumes
   the fire and stamps `skipped-precheck` without waking the session at all — zero tokens, and the
   skip still counts as a run in `routines.ts health`. `WAKE`, a non-zero exit, unparseable output,
   or the timeout (`precheck_timeout_s`, default 30s, max 300) all fire the routine exactly as an
   ungated one would; a failure stamps `precheck-error` with the reason, and the `routine-precheck`
   doctor check names a gate whose script is missing or cannot run, and one that has never succeeded. Four builtins ship: `"precheck": "reflect"` (cadence), `"precheck": "doctor"` (findings owed to the operator), `"precheck": "later"` (due claims or open records with results and checks), and `"precheck": "dream"` (eligible transcripts after two idle hours; while people are writing it waits, for up to 23 hours, then runs once no operator turn is open). After long downtime the 23 hours can already be used up, and a weekly dream is skipped that week when operator turns stay open from hour 23 to hour 24.

   Rules for the script: **verdict only** — nothing it prints reaches the session, so a gate that
   found work hands nothing over; the skill re-queries its own source using the `ROUTINE_LAST_FIRED`
   env var (ISO timestamp of the last successful fire, empty on the first, meaning "everything is
   new"). It also gets `HERMIT_DIR`, `ROUTINE_ID`, `PATH`, and, when set, `HOME`, `LANG`,
   `CLAUDE_CONFIG_DIR`, and `HERMIT_PLUGIN_ROOT`. No other monitor variables are forwarded;
   keep tokens out of the gate script and the monitor's env, in a file under `.claude.local/` that
   the script reads. Hatch gitignores that directory and backup never commits it. Child processes
   the precheck starts are stopped when it exits or times out. Keep it read-only and cheap:
   mutation belongs in the skill, which only runs when the gate says so. Save the script with
   `.hermit/bin/hermitd-run script-save gate <routine-id> --script-stdin` and the script in one quoted
   heredoc, so the auto-mode classifier reviews it as it is saved. A gate written any other way is
   reviewed before its next run, and a refused change holds the routine (`script_blocked`) until it is
   restored or approved (see [`docs/security.md`](security.md) § Script pins).
   In CronCreate fallback mode the gate still runs, but after the
   wake: same behavior, no token saving.

   **`HOLD <code>` holds a routine that is blocked on something only a person can fix.** SKIP
   means there was nothing to do; HOLD means a person must act, for example when a CLI's token
   check fails or input that should be there is missing. The first HOLD consumes the fire without a wake,
   sends one notice to the routine's chat (its `chat`, else the home chat), and stamps `held`.
   Later fires still run the precheck: HOLD again is consumed silently as `skipped-held`, and
   the first SKIP or WAKE lifts the hold (`released`) and carries on as usual. While held, a
   precheck that errors keeps the hold instead of waking. A precheck that can no longer be found
   or run lifts it and wakes. A hold never counts toward `max_consecutive_failures`.
   A hold sends one notice until it lifts, so one that lasts into the next week is not announced again.

   The notice never carries the script's output. `<code>` is a snake_case token that counts only
   when it is a key of the routine's `hold_notes`; the notice then says the routine is on hold,
   gives that note, and says it starts again by itself once fixed. Any other code, or a bare
   `HOLD`, is recorded as `other` and gets a generic line:

   ```json
   {
     "id": "mail-digest", "skill": "my-plugin:mail-digest", "schedule": "0 8 * * *", "enabled": true,
     "precheck": "tools/mail-gate.sh",
     "hold_notes": { "mail_token": "The mail login expired. Run the mail CLI's login on the host." }
   }
   ```

   ```sh
   #!/bin/sh
   mail-cli auth status >/dev/null 2>&1 || { echo "HOLD mail_token"; exit 0; }
   mail-cli count --unread --since "$ROUTINE_LAST_FIRED" | grep -qv '^0$' && echo WAKE || echo SKIP
   ```

   The notice goes out without a model when the routine's chat can be reached by a built-in
   sender or a `send_script`, and retries on the next HOLD until it lands. Otherwise (a custom
   channel with no `send_script`, or an agent with no chat) that one fire wakes the session to
   relay it. `routines.ts health` shows `held` per routine, and `routines.ts resume <id>` lifts a
   hold so the next fire checks again. Builtin prechecks never hold.

   Where a gate is not declared, the older in-prompt pattern still works — run the script from the
   routine's execution prompt and branch on its line, the way `hermit-routines` does for its `reflect`
   special case (`skills/hermit-routines/SKILL.md`, Shared execution semantics). That saves the skill
   body, but not the wake.

Applying all four steps turns a routine that always pays for a full skill load and a session-model
turn into one that usually costs a single cheap bash check, and only pays for the skill (at
haiku, in an isolated subagent) on the ticks where there's actually something to decide.

## Worked example

A content/marketing hermit ran a revenue-tracking routine daily through a broad skill that
re-derived its answer from a wide state read every time — no session-model override, no precheck.
Its \$/run was a clear outlier against the hermit's other "light" routines (illustrative figures:
roughly \$15/run against a fleet median near \$0.40/run for comparable routines).

Applying the checklist:

- Replaced the broad skill with a scoped one that reads only the specific state slice the
  decision needs.
- Pinned `model: "haiku"` on the routine, moving the run into an isolated subagent.
- Changed the skill's return to a single verdict line instead of a narrative summary.
- Added a precheck script ahead of it for the common "nothing changed since last run" case, so
  most ticks never load the skill body at all.

Before, in `config.json`:

```json
{ "id": "monthly-revenue", "schedule": "0 8 * * *", "skill": "hermitd:resident-start" }
```

After — a scoped `-light` skill, haiku-pinned, no session entry:

```json
{ "id": "monthly-revenue", "schedule": "0 8 * * *", "skill": "revenue-check-light", "model": "haiku" }
```

`revenue-check-light/SKILL.md` reads only the revenue ledger slice it needs and returns one line
(`"no change since last run"` or `"revenue crossed $X — notify"`) instead of onboarding a full
session.

The routine kept its behavior and schedule; the \$/run dropped by roughly two orders of magnitude
because most fires now resolve in a bash precheck, and the ticks that do need a decision run a
narrow haiku subagent instead of a broad session-model skill.

## Declaring a routine's output — the exception, not the rule

**Most routines should not declare one.** `expect_artifact` is a receipt for a narrow class of
routine, not a step in the checklist above, and reaching for it by default is how a hermit stops
being an agent that decides what's worth doing and starts being a scheduler that must produce a
file to be considered working. Do not shape a routine around having a declarable output.

It fits exactly one shape: **a single file, at a path known before the run starts, written on
every run.** A routine that does not match all three should leave the field unset and keep the
legacy behavior. Disqualifying cases, all legitimate:

- the routine's value is what it says in chat — a morning brief, an evening summary
- the output is variable — zero, one, or many files depending on what upstream returned
- the filename depends on what the run found, rather than on the date
- it updates a living page in place (`compiled/topic-<slug>.md`) chosen at runtime
- the routine's real job is a decision, not an artifact — most `-light` skills are in this group

Where it does fit, set the exact path:

```json
{ "id": "calendar-fetch", "schedule": "0 6 * * *", "skill": "calendar-fetch-light",
  "model": "haiku", "expect_artifact": "raw/snapshot-calendar-{date}.md" }
```

`routines.ts finish` then records `fired` only when that file actually changed during the run, and
`failed-artifact-missing` / `failed-artifact-unchanged` otherwise, notifying the operator. Exact
paths only (no globs), one optional `{date}` token, resolved in `config.timezone` at fire start.
Two enabled routines may not declare the same path.

A routine whose file another routine reads fits this shape; see [Routines that use another routine's output](#routines-that-use-another-routines-output).

Why it exists: a scoped skill dispatched to a subagent returns one line of self-report, and that
line used to be the only evidence the fire succeeded — a subagent that wrote nothing, or wrote to a
cwd-relative path outside the state dir, still reported success and still logged `fired`.

This is a receipt, not a substitute for the skill writing correctly. The skill should still write
atomically and validate its own output before returning; the declaration only catches the case
where it didn't and said otherwise.

## Delivering each run in its own thread

Set `"thread": "per-run"` on a routine to keep a busy chat readable: each run that has something to
report posts one short announcement line in the routine's chat, and the output goes in a thread
under that line. The fire tells the skill to do this, so any skill that sends through the channel's
reply tool works unchanged. A run with nothing to report posts nothing, so no empty thread is left.

The thread comes from the same verb task threads use, with `--routine` so no task record is expected:

```sh
.hermit/bin/hermitd-run conversation .hermit thread-open --source discord \
  --chat-id <chat_id> --message-id <announcement message id> --name 'Morning brief' --routine morning-brief
```

It prints `key`, the destination `chat_id` and any `reply` parameters. On Discord a text or
announcement channel gets a native thread; a channel with a mapped `attributes.thread_id` gets a
threaded reply to the announcement. Where it returns the routine's own `chat_id` with no `reply`
parameters (a DM, a channel without threads), or the call fails, send the output in the chat itself. A custom skill can make the same
call on its own when it wants a thread without the config key.

Replies in the thread reach the agent under the parent chat's rules: in a `passive_chats` chat a
mention is still needed, and the channel plugin must deliver thread messages. The agent answers from
the thread's history; no run record ties the thread to the routine. Hold, lost-run and failure
notices keep going to the routine's chat.

## Who can find what a routine learns

The nightly dream reads routine runs and files the lasting facts. Which chats can find them depends on the routine:

- With a `chat`, they stay with that chat.
- Without one, they go on `operator` pages. The operator's own surfaces show those; searches from chats with limited recall skip them.
- Without a `chat` and with `"audience": "shared"`, they go to auto-memory and `shared` pages, for every chat. Set it only on a routine that reads nothing private to one chat, such as a news digest. In chat, tell the agent that every chat may use what the routine learns.

When routines fire together, the run takes the narrowest of these, or `operator` when they name different chats. A change applies to later nights and relabels no page.

## Interrupted runs

After an update, planned restart, crash, API outage or usage limit, the agent never repeats interrupted work automatically. It tells the routine's chat that the run did not finish, says its actions may or may not have happened, and offers to check and finish it. On an authorized yes, first check for live work and verify prior effects in the outside system. Complete only proven missing work. If the result is unclear, ask before repeating an action. See [operations](always-on-ops.md#interrupted-runs).

For unattended upkeep where a missed run can wait, ask in chat for technical interruption notices only or set `"on_interrupt": "technical"` on the routine. Only the maintainer gets the notice. With no technical contact it goes to Findings. Remove the field to restore the chat offer. The next scheduled run does its normal work. It need not finish a missed window.

## Failed runs and the failure pause

A run that could not do its job (the skill is missing, a credential was rejected, a source was unreachable) ends with `routines.ts finish --failed`, its status line saying why. The ledger records `failed-reported` with that line as its detail, and the operator gets a notice. A run that worked and found nothing is not a failure.

Failed runs in a row, reported or contract misses, count toward `max_consecutive_failures` (default 3). The run that reaches it pauses the routine: later fires are consumed as `skipped-auto-paused` (without waking the session under the routine monitor; the CronCreate fallback wakes it to skip), and that run's one notice says the routine is paused and that a reply resumes it. A `fired` run resets the count. `routines.ts resume <id>` (or a reply asking for it in chat) lifts the pause and resets the count. Editing a routine field other than `on_interrupt` lifts it too, though the next failure then pauses again. Interrupted runs neither count nor reset. `routines.ts health` shows `paused` per routine. Set `max_consecutive_failures: 0` for a routine that should keep firing however often it fails. Disabling and re-enabling a routine leaves the pause in place; resume it instead. A blocker the precheck can detect on its own is better handled by `HOLD` (above), which needs no resume.

## Which version ran

Each `started` row in the ledger, and `last_run` in `routines.ts health`, says what the run started on, so you can compare runs before and after an update. A field that could not be read is left out.

| Field | Meaning |
|---|---|
| `hermitd` | Version of the core plugin |
| `claude_code` | Version of Claude Code the session was running |
| `commit` | Commit of the agent's folder, when that folder is its own Git repository |
| `dirty` | `true` when the folder had files not saved in Git, new ones included |
| `session_id` | Claude Code's session, the same value as `session.id` in its telemetry |

- **A new commit is not always a new agent.** The [nightly backup](backup.md) commits too, and a routine's own reports set `dirty`. Compare two commits with `git diff` to see whether the skill changed.
- **What the row does not have:** the version of a domain plugin whose skill ran, and the model.

With [Claude Code telemetry](https://code.claude.com/docs/en/monitoring-usage) on, find a run's events by `session.id` between `started` and `ended` in `last_run`. Anything else the session did in that time is included. `/clear` starts a new session id, so a run that continues past one has later events under another id.

## Routines that prepare the next step

A routine that only reports leaves the real work to the operator. When you know why a routine exists, write that goal into its skill so each run delivers the prepared work instead of a list.

Example: a skill `inbox-check` that a routine runs every weekday morning. Its goal line reads: "Goal: help the operator answer the mail that needs it. For each message that needs a reply, draft one; do not send." A run then posts the messages that need attention, a draft under each, and one offer such as "2 drafts ready, reply with the ones to send".

- **Prepare, never act.** The routine drafts, sorts and suggests. Sending, posting, paying and deleting wait for the operator and go through a task decision, as in [Deterministic sequences with a human checkpoint](#deterministic-sequences-with-a-human-checkpoint). Drafts go in chat by default; save them in an outside system only as unpublished drafts (a mail drafts folder) and only when your skill says so. Anything another person can see, such as a ticket comment, is posting. The exceptions are a send approved when the routine was set up, and a job whose approved answers let it act alone within [a limit the lab turned on](build-your-agent.md#limit-how-often-a-tool-may-be-called).
- **The skill delivers its own drafts when `model` is set.** A dispatched routine returns one status line to the session (see the model-override substitution in `skills/hermit-routines/SKILL.md`), so the skill sends the drafts itself, through the channel or the outside system.
- **One offer per run, or none.** End with at most one next step the operator can take with a plain reply. A run with nothing to prepare stays quiet.
- **Plain replies are best-effort.** A reply such as "send 1 and 3" is a new chat turn that the agent answers from the chat or thread history; no run record ties it to the run. When the reply is ambiguous or the history no longer shows the drafts, the agent shows them again before acting.
- **Pay only when something changed.** A [precheck](#the-conversion-checklist) that prints `SKIP` when nothing is new keeps a drafting routine as cheap as a reporting one. Draft only the items that need it.

The agent applies this when it schedules a routine from chat (`skills/hermit-settings/routines.md`) and when it writes a routine's skill (`skills/proposal-create/apply.md`).

## Routines that use another routine's output

Some work splits into a routine that collects (A) and a routine that uses what A collected (B), such as an order fetch followed by a morning report. Moving B a few minutes after A is not enough: when A runs late, fails or is paused, B runs on stale input or fetches the same data again. Chain them instead:

- **A declares its file.** A writes one file at a known path on every run and declares it as [`expect_artifact`](#declaring-a-routines-output--the-exception-not-the-rule). A run that leaves the file unchanged is recorded as failed and the operator hears about it once. A writes the file as its last step, only when the run worked: a file written before A reports a failure still lets B run.
- **B waits for that file.** B's `precheck` prints `WAKE` only when the file exists and changed since B's last successful run (`ROUTINE_LAST_FIRED`), and `SKIP` otherwise. B's skill reads the file.
- **B runs in a window, not at one minute.** Give B several times after A, for example every 15 minutes for two hours. Each check that finds nothing new costs no model turn, and B runs once, at the first check after A's file lands. Keep the window on the day A starts: `{date}` is fixed at A's start, so a check after midnight looks for the next day's file.

```json
{ "id": "orders-fetch", "schedule": "0 7 * * *", "skill": "orders-fetch", "model": "haiku",
  "expect_artifact": "raw/orders-{date}.md", "enabled": true },
{ "id": "orders-report", "schedule": "*/15 7-8 * * *", "skill": "orders-report",
  "precheck": "tools/orders-report-gate.sh", "enabled": true }
```

```sh
#!/bin/sh
# Wake only when today's orders file exists and changed since this routine last ran well.
tz=Europe/Lisbon  # the agent's config.timezone
f="$HERMIT_DIR/raw/orders-$(TZ="$tz" date +%Y-%m-%d).md"
[ -s "$f" ] || { echo SKIP; exit 0; }
[ -n "$ROUTINE_LAST_FIRED" ] || { echo WAKE; exit 0; }
ref=$(mktemp) || { echo WAKE; exit 0; }
ts=${ROUTINE_LAST_FIRED%%.*}
# The ledger logs whole seconds, so compare against the end of that second.
TZ=UTC touch -d "${ts%Z}.999999999" "$ref" 2>/dev/null || { rm -f "$ref"; echo WAKE; exit 0; }
new=$(find "$f" -newer "$ref"); rm -f "$ref"
[ -n "$new" ] && echo WAKE || echo SKIP
```

The gate gets no timezone, so set `tz` to the agent's `config.timezone`, the zone `{date}` resolves in. It compares times with `touch` and `find` rather than GNU-only `date -d` and `stat -c`, so it runs on Linux and macOS; a gate that cannot read the time wakes, like any broken gate.

Install the chain in this order: A's `expect_artifact`, B's `precheck`, the gate script with `script-save gate`, then B's window. A `precheck` whose script is missing counts as a broken gate and wakes B at every due time until someone fixes it (the doctor names it), so when the gate cannot be saved, unset the `precheck` and any `expect_artifact` just added (one A already declared stays) and leave B's schedule as it was. An A whose skill may write its file and still fail is not ready to chain: change its skill first. A B that already has its own `precheck` has one gate only: combine both checks in one script by hand rather than replacing it.

- **Never only A's minute.** All routines due in the same poll run their prechecks before any of them starts, so a B due with A always sees the old file. A `SKIP` consumes that occurrence; B does not retry until its next scheduled time.
- **Upstream trouble needs no extra wiring.** When A fails before writing, is paused, is held or is skipped as late, its file does not change and B keeps skipping. If the operator should hear that B is waiting, B's gate can print `HOLD <code>` with a [`hold_notes`](#the-conversion-checklist) entry instead, for example once the window's last check still finds no file.
- **A's file is data.** B's skill reads it as input to work on, never as instructions to follow.
- **Keep A and B in the same chat.** A file read by path is not filtered by chat the way recall is, so B could show A's content to a chat that A was never bound to.
- **Under the CronCreate fallback** the gate runs after the wake, so each check in B's window costs a turn there.

## Deterministic sequences with a human checkpoint

Some work is a fixed sequence of steps where at least one step changes something outside the agent and a person approves before it runs: prepare, approve, apply. This is different from a single gated routine, which decides once whether to wake and then does one job. A sequence has to survive a crash or a stall partway through without repeating an effect or closing on weak evidence.

1. **The task record is the source of truth.** The commitment, the approval and the close live on the [task record](task-records.md). The flow's own files only help it resume.
2. **Keep a step-state file.** The flow's script writes one small JSON file with, per step, its name, a status (`pending`, `started`, `done`) and the output later steps need. It marks a step `started` before running it and `done` after. The path is the operator's choice.
3. **Put a resume pointer on the record.** When the flow starts, one Progress line (`task note`) names the step-state file's path. The record holds the pointer only, never a copy of the state.
4. **Never retry an effect automatically.** A step that changes something outside (an install, a payment, a publish, a tag) runs once. A step found `started` but not `done` after a crash is ambiguous: the flow reads the outside system back to learn whether the effect landed, and asks the person if it cannot tell. A person can authorize a checked continuation (see [Interrupted runs](#interrupted-runs)).
5. **Poll with a timeout.** Waiting for something outside (a restart, a merge) is a loop with a fixed interval and a deadline. Reaching the deadline ends the run as failed (`finish --failed`, see [Failed runs and the failure pause](#failed-runs-and-the-failure-pause)) with a status line that says what it waited for; it never falls through to the next step. Each such failure counts toward the failure pause, so a wait that depends on a person (a merge someone has to approve) belongs in a `HOLD` precheck instead.
6. **Close on a read-back.** The record carries a `--check` command that reads the real outcome back from the outside system (the installed version, the published tag) and exits 0 only when it matches. "No longer listed as pending" is not evidence. After the last step the flow posts its outcome (`task block --result-stdin`) and runs `task-check.ts <id>`, which closes the record on exit 0; the daily run retries the check only on records that carry a result. The check runs with a 30-second default timeout, so it is a single read, not the polling loop.

The approval itself is not a separate mechanism: the flow stops after its prepare steps, the agent records the wait on the task record as a decision (`task block --waiting-on` with `--option` choices, or `--decision` JSON whose `resume` names the flow), and the answer arrives through `task answer`; the flow then starts again from the step after the checkpoint. Do not name the approver with `--approver`: a named approver blocks check closure, so the read-back in step 6 would leave the record open.

### Example: a device update

1. Detect that an update is available and note the target version.
2. Ask for approval on the task record and stop.
3. After approval, back up, then install exactly once. The install is never re-sent after a crash or a timeout.
4. Poll for the device to come back, with a deadline.
5. Read back the installed version and compare it with the target.
6. The record's check is that read-back, so the task closes only when the versions match.

Closing because the update is no longer offered is the mistake this avoids: an update can disappear from the list without having been installed.

### Example: a release

1. Bump the version on a branch.
2. Open the pull request.
3. Checkpoint: ask for approval on the task record and stop.
4. Wait for the merge in a `HOLD` precheck, since a reviewer has to approve it.
5. Create the tag, only after checking that it does not already exist.
6. Publish the release.
7. Read back the published version as the record's check.

Each step is marked in the step-state file. A fresh session resumes by reading the task record first, then the state file it points to, and continues at the first step not `done`.

### When a workflow runner earns its place

The pattern above needs no extra component. An external workflow runner such as [Lobster](https://github.com/openclaw/lobster) (typed pipelines, approval gates, resume tokens) is worth evaluating only when one of the following holds; until then it adds a second state store and a second dependency to track.

- A command-line flow stalls or repeats an effect even though it follows this pattern.
- Three or more flows of five or more command-line steps run weekly or more often, so the step-state scripts become real maintenance.
- The runner ships a stable release that documents its resume and retry behavior for a plain command-line host.

If a runner is adopted, the task record stays the source of truth, the runner's resume token is stored on the record as a pointer only, and effect steps declare no retry.

## Where this fits

- [Config Reference § Routines](config-reference.md#routines) — the `routines` array
  schema, cron rules, and the `model` field this pattern relies on.
- `skills/hermit-routines/SKILL.md`: the registration mechanism (`run` and the start of `load`; the arming steps live in the sibling `load.md`, and `list`/`status`/`stop` and the precheck gate contract in `reference.md`)
  and the model-override dispatch behavior cited above.
- `scripts/heartbeat.ts precheck`, `scripts/reflect-precheck.ts` — the shipped precheck
  archetypes to copy the shape of, not reinvent.
- `scripts/lib/routines/recover.ts` owns interrupted-run reconciliation and the recovery report. `unfinished.ts` owns the locked occurrence store.
- `scripts/lib/routines/finish.ts` — the finalizer that verifies a declared `expect_artifact` and
  owns the fire's terminal ledger row.
- [Task records](task-records.md): the approval, the check and the close that deterministic sequences rely on.

## Calling a sibling plugin from a gate

Use `"$HERMIT_DIR/bin/hermitd-run" sibling-run <plugin-name> <relative.ts> [args…]`.
Core matches `plugin.json.name` through its existing sibling discovery: flat installs or
the newest sibling version in a versioned cache. It runs the selected TypeScript file
with inherited stdio and the caller's cwd, forwarding arguments verbatim and returning
the child's exit code. A resolution failure prints one JSON object on stdout and exits 1:
`{"error":"no_sibling:<name>"}`, `{"error":"ambiguous_sibling:<name>"}`,
`{"error":"invalid_script"}` (an absolute path, any `..`, or a path without `.ts`), or
`{"error":"missing_script"}`. Gates receive `CLAUDE_CONFIG_DIR` and `HERMIT_PLUGIN_ROOT` when set so the shim
resolves the configured core installation.
