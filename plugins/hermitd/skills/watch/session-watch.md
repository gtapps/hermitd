# Session watches

Follow the shared rules in [SKILL.md](SKILL.md). Start a new watch with the first
section; after a caller has already armed a subscription, use
[Registering an existing idle subscription](#registering-an-existing-idle-subscription).

### Starting a session watch (`/watch session <name|glob> [note] [--record <T-id> --prior-report <id|null>] [--proposal <task-id>] [--fresh-launch] [--implement] [--retry] [--id <bg-id>] [--account <name>]`)

1. Parse optional `--record <T-id>`, `--prior-report <id|null>`, `--proposal <task-id>`, `--fresh-launch`, `--implement`, `--retry`, `--id <bg-id>` and `--account <name>`
   with the name and note. With `--account`, every `claude` command in this file runs as
   `account-run <name>` (Commands) followed by the same
   arguments ([spawn-session § Accounts](../spawn-session/SKILL.md#accounts)). A record requires its dispatch-time baseline, including explicit `null`. If `<name>` contains `*` or `?`, take the **glob branch** below instead of
   resolving an exact name. The glob branch ignores `--record`, `--implement`, `--retry` and `--id`.

   With `--id`, first poll the bg id in one Bash call every 2s for up to 30s.
   A busy, blocked, done or waiting-for-input row is started; null or idle status with working
   state is not. Output columns are status, state and waitingFor:
   ```bash
   deadline=$((SECONDS + 30))
   while (( SECONDS <= deadline )); do
     row=$(claude agents --json | jq -r --arg id <bg-id> '.[] | select(.id==$id and (.status=="busy" or .waitingFor!=null or .state=="blocked" or .state=="done")) | [.status, .state, .waitingFor] | @tsv')
     if [[ -n "$row" ]]; then
       printf '%s\n' "$row"
       break
     fi
     (( SECONDS + 2 <= deadline )) || break
     sleep 2
   done
   ```

   If no row is printed, answer `No session named <name> is reachable from here.`
   and stop. If its state is `done` and status is not busy and `waitingFor` is null, decline as in step 2 unless this is a fresh launch. When declining a registration that carries `--record`, run `task-list` (Commands) with `--all --id <T-id> --json --with-decisions`; if its `report_id` differs from `--prior-report`, handle it per [notices.md](notices.md) § New report.

   Resolve `<name>` with `ListAgents`. The row must be a Claude Code
   session on this machine — `notify_when_idle` covers nothing else, so a
   cloud/remote agent or an in-process subagent row does not qualify. If no such
   row matches, answer `No session named <name> is reachable from here.` and do
   not write the registry.

   **Glob branch:** match the glob against the session *name* of every
   `ListAgents` row that qualifies by the same rule — whole name,
   case-sensitive, matching only the name that opens the row and not its
   trailing `[ref]`, kind, status, or tmux address. `ListAgents` omits this
   session from its own listing, so no self-exclusion is needed. Skip a match
   with a live `peer-idle` entry for that target, or one step 2 rules out because
   its turn has already ended; say which ones you skipped and why. No match:
   answer
   `No session matching <name> is reachable from here.` and do not write the
   registry. One or more remaining matches: show the operator each matched name
   with the live status its row reports (`idle`, `busy`, `waiting`, `shell`; some
   rows carry none, so show the name alone there) and wait for confirmation
   before doing anything else. On confirmation, run step 2 and the registration section below once per
   matched name, each producing its own registry entry; do the registration relay check
   on the first match before subscribing to the rest, and if it comes back
   operator-only, stop there and decline the whole set rather than subscribing
   the others.
2. With `--id`, decide from the polled row's status and state rather than the
   `ListAgents` status or a re-read: `busy` subscribes as below; `blocked`
   subscribes and reports an actual non-null `waitingFor`; any non-null `waitingFor` can also subscribe for resident-start recovery; `done` on a fresh launch also subscribes without a body. Only the fresh launch passes `--fresh-launch`.
   Without `--id`, apply the row checks below, including the one re-read.
   Call `SendMessage` with `to: <name>` and `notify_when_idle: true`. Omit
   `message`: this is a pure subscription and costs the watched session nothing.
   A target whose turn has already ended fires its notice at once for that same
   turn, so do not send a bodyless subscription to a row showing `idle` or
   `waiting` (except the polled blocked case or the fresh launch above), nor to a target you are sending work to: arm that one by passing
   `notify_when_idle: true` on the same `SendMessage`, then use the registration section below. A session just launched or resumed with a prompt can take a
   moment to show busy, so without `--id`, re-read its row once before deciding. If it still
   shows `waiting`, read that name's row in `claude agents --json`. When its
   `state` is `blocked`, send the bodyless `notify_when_idle` subscription,
   use the registration section below, and tell the caller the session is
   blocked on its `waitingFor`. A subscription taken while blocked stays
   silent until the prompt is answered, then fires when the turn ends.
   For `idle`, or `waiting` with any other state or no registry row, answer `<name> is not working on anything right
   now, so there is no turn to watch; the next message sent to it arms the
   watch.` and do not write the registry.
   After a successful subscription, follow Registering an existing idle subscription below.

### Registering an existing idle subscription

Inputs: the target name, note, optional record/purpose/retry/account metadata and bg id, the
sent message text when the send carried one, and the
result of a successful `SendMessage` with `notify_when_idle: true`. This section
only records that subscription; do not send another message or subscribe again.
A `REPORT_STORED` for the supplied record that arrives before the registry write is handled after it, so the follow-up retry still applies.

1. Read the supplied send result: it says whether the notice will be shown to you or only
   to the operator. When it is operator-only (this session holds peer messages
   for approval, e.g. under `bypassPermissions`), no relay is possible — say so
   plainly instead of claiming the watch is live, and do not write the registry.
2. Read `.hermit/state/monitors.runtime.json`; create it if missing
   with `{"monitors": [], "last_cleared": null}`. For an already-live `peer-idle` entry for this helper, add the supplied `{record, prior_report}` to `records` unless the record is already listed. Keep the first baseline for the same record within the watched turn. Append the exact sent text to `followup` when present, associated with its record, then write the registry. Start no second poll.
3. Generate id `session-<name>-<epoch>-<4char-random>` — same timestamp + random
   suffix convention as an ad-hoc id, so two watches on one name in the same
   second do not collide. Append:
   `{id: "session-<name>-<epoch>-<rand>", description: <note or "session <name>">, target: <name>, started_at, source: "adhoc", class: "peer-idle"}`.
   Store `records: [{record, prior_report}]` when a record is supplied, along with any source `proposal`. Reject a supplied record without a baseline; store no pair for a general session watch. Implementation
   purpose (`--implement`) as `purpose: "implement"`, `--retry` as `retry: true`, and `--account` as `account: <name>`.
   `switch` is an optional object with `record` and `model` and/or `effort`; only
   `/hermitd:spawn-session`'s switch procedure writes it.
   When the send carried a message, store its exact text in `followup` with its associated record.
   Do not add `task_id` (`task_id` means a Monitor task and drives `TaskStop`).
   Write the registry back.
4. Resolve the helper's bg id from the supplied `--id`, otherwise from the `id`
   of the row whose `name` equals the target in `claude agents --json`. No row:
   keep the subscription, say no background poll was started, and skip to step 5.
   Start one Bash call with `run_in_background: true`, substituting the resolved
   id as a shell-quoted value for `<bg-id>`:
   ```bash
   while true; do
     if agents=$(claude agents --json --all); then
       verdict=$(jq -r --arg id <bg-id> '
         select(type == "array") | (map(select(.id == $id)) | first) as $r
         | if $r == null then "ended gone"
           elif $r.status == "waiting" and $r.state == "blocked"
             then "blocked \($r.waitingFor // "unknown")"
           elif $r.state == "failed" or $r.state == "stopped" or
                (($r.status // "") == "" and $r.state == "done")
             then "ended \($r.state)"
           else empty end' <<<"$agents" 2>/dev/null)
       if [[ -n "$verdict" ]]; then
         printf '%s\n' "$verdict"
         exit 0
       fi
     fi
     sleep 60
   done
   ```
   Failed, empty or invalid CLI reads are retried. `status: "idle"` with
   `state: "blocked"` is a finished turn, not a block; keep polling. `--all`
   keeps a completed helper listed with null status and `state: "done"`; that
   row ends the poll.
   Store the returned background task id as `poll_task_id` on the entry and
   write the registry. The existing-entry return in step 2 starts no second poll.
5. Inside an open task record's turn, note the watch and its id through
   `task-note` (Commands) with arguments `<id>` with
   `- [ACTIVE] <instruction> (started HH:MM)` on stdin. Otherwise skip the note.
