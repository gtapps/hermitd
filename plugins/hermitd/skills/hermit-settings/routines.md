# Routines, morning brief and doctor checks

## routines

Interrupted runs never repeat automatically. For maintainer-only interruption notices, `set routines.<index>.on_interrupt technical`. Use `unset` on that field to restore the chat offer to check and finish.

- Show current routines from `get routines`:
  ```
  Routines (config.json routines → routine monitor; CronCreate fallback if the routine monitor misses its first tick):

    #  ID           Schedule       Skill                                Status    Gate
    1. morning      30 8 * * *     hermitd:brief --morning    enabled   —
    2. evening      30 22 * * *    hermitd:brief --evening    enabled   —
    3. reflect      0 9 * * *      hermitd:reflect            enabled   reflect
    4. weekly-deps  0 9 * * 1      hermitd:task list  disabled  tools/deps-gate.sh

  (or "No routines configured" if empty)
  Gate = the routine's `precheck`, run by the routine monitor before it wakes the session;
  `—` means the routine always wakes it.
  ```
- A gate script is written with `.hermit/bin/hermitd-run script-save gate <routine-id> --script-stdin` and the script in one quoted heredoc, after the routine's `precheck` names its path; a gate written any other way is reviewed before it runs. Anyone the lab lets set up routines in a chat (`routine`, every admitted member by default) manages the ones bound to it; a write past them, and one no person asked for, takes `routine:manage-any`.
- **Chat scope.** A routine's optional `chat` (`<sourceKey>:<chat_id>`) is the chat that owns it. On a channel turn, list only
  the routines whose `chat` is the asking chat, keeping their table numbers; edit, remove, enable and disable accept only a
  number from that listing, and a write to a routine the asking chat does not own takes the `routine:manage-any` right. A
  turn in a thread belongs to the thread's chat, so a routine bound to that chat is the asking chat's own. The terminal, and a sender the `[sender check]` line calls an operator in a direct chat, see every
  routine, with each one's `chat` (or `home`) shown beside its status.
- Every write below names **one entry** — `routines.<index>`, 0-based, so table number − 1. Never write the
  whole `routines` array: the settings gate reads the value, and refuses one it cannot parse
  (`$(cat …)`, a heredoc, a shell variable) even when nothing in it is protected.
  Entry JSON goes inline, single-quoted, in the command itself.
- **Indices are only valid until the next add or remove.** An add appends and a remove closes the gap, so the
  numbers from the listing above are stale the moment either lands. Re-run `get routines` and re-show the
  table after every add and every remove, and derive the next index from that fresh listing — a stale index
  is an in-range write that silently replaces or edits the wrong routine, with nothing to refuse it.
- Ask what to do next: add / edit / remove / enable / disable / done.
- **Add wizard:** ask for:
  - ID (unique name, e.g., "weekly-deps")
  - Schedule — offer common presets, or accept raw 5-field cron:
    - Daily at 08:30 → `30 8 * * *`
    - Weekdays at 09:00 → `0 9 * * 1-5`
    - Sundays at 23:00 → `0 23 * * 0`
    - Every 15 minutes → `*/15 * * * *`
    - 1st and 15th of month at 10:00 → `0 10 1,15 * *`
    - Custom → operator types raw cron
  - Skill to run (full slash-command name, e.g. `hermitd:brief` for plugin skills, `refresh-inventory` for local project skills)
    - When an installed skill does the work, use it. For a weekly chat-rules review, use `hermitd:role-review`. Otherwise use `hermitd:task <text>`: what to do each time, on one line, in the person's language, complete enough to follow without this conversation. A repeating reminder is one too: "Remind the team to order paper".
    - Schedule what the operator wants each run to achieve, not only what to read: "check my inbox" usually means drafted replies. When an installed skill, or an argument it documents, prepares that outcome without sending anything, choose it and say the goal once in the confirmation, with how to keep it to a summary. Keep a summary-only or unclear request as asked.
    - When the operator wants one routine to wait for another routine's result, chain them per [Routines that use another routine's output](../../docs/routine-authoring.md#routines-that-use-another-routines-output) rather than only moving the time. Write, in this order, the upstream's `expect_artifact`, the waiting routine's `precheck`, its gate, and once the gate is saved, the check window. Keep a window within the same day as the upstream's run, since its `{date}` is the day it starts. When the gate cannot be saved, unset the `precheck` and any `expect_artifact` you added (an upstream that already declared one keeps it) and keep the schedule as it was, since a missing gate wakes the routine every time. Confirm once, in the operator's language: what now waits for what, the window, that an upstream run that writes nothing means no run, and that a reply undoes it. When the upstream skill does not clearly write one fixed file as its last step and only when the run worked, the waiting routine already has a `precheck`, or the two routines belong to different chats, say plainly they cannot be chained yet and keep the schedule as asked.
    - When they want you to look after something and work out what it needs, or you would decide by yourself what to tell or promise someone outside, it is a job: invoke `/hermitd:job`.
    - On a channel turn, a routine that stays in this chat needs no yes. Add it, then say in one short message what comes when and that they can stop it any time. When a run sends or changes something outside this chat, first show exactly what the first one would send, to whom, and ask. Save that question with their answer deciding ([questions.md](../channel-responder/questions.md)) and `"resume":"/hermitd:hermit-settings routines"`, with the whole routine in the body. Add it only after the yes, and send nothing before its time.
  - Enabled (yes/no, default yes)
  - Optional: each run in its own thread (`"thread": "per-run"`), for a routine posting long output into a busy chat
  - On every channel turn, including the home chat and any configured channel, add
    `"chat": "<sourceKey>:<chat_id>"` for the asking chat and `"creator": "<sourceKey>:<user_id>"` for the sender.
    The routine keeps running if that person later loses the right, and neither chat nor an edit changes who it
    names; on an edit keep the entry's `creator` as it is. Reply-tool skills can reach it; script notices need
    a direct sender or `send_script`. Binding a new routine here keeps the existing checks; any other `chat`
    value takes the `routine:manage-any` right, and so does setting `model` or `effort`.
  - Append it with `set routines.<count> '<entry as JSON>'`, where `<count>` is the number of routines in the
    latest listing (the first free index). Write each routine as its own call with a literal index and the JSON
    in single quotes: a variable, escape or stdin value hides the entry from the settings check, which then
    refuses it. A duplicate id is only a warning, so check the id against the listed ones before
    writing; an invalid cron is refused by the script — relay its error rather than retrying.
- **Edit:** select by number, then `set routines.<index>.<field> <value>` (one call per changed field; siblings are preserved). A change that makes it send or change something new outside this chat gets the same question first as a new one.
- **Who may use what a routine learns:** the nightly dream keeps it for the operator. When the operator says every chat may use
  it, `set routines.<index>.audience shared`; `unset` that field takes it back for later nights. It has no effect on a routine
  with a `chat`, whose learning stays with that chat: say so. One bound to the home chat can drop `chat` when `send.briefing` is unset or `["home"]`, since it then posts there anyway.
- **Remove:** select by number, then `unset routines.<index>` — one call, and the remaining entries close the gap.
- **Enable/disable:** select by number, `set routines.<index>.enabled true|false`.
- Loop until operator says "done".
- **After all edits are written**, invoke `/hermitd:hermit-routines load` via the Skill tool to apply the new schedule live (no restart). Surface the result inline:
  - Success: "Routines reloaded: <id1>, <id2> (<N> total). Active immediately."
  - Failure: "Settings saved to config.json, but `/hermitd:hermit-routines load` failed: <reason>. Run `/hermitd:hermit-routines load` manually to apply."

## brief

The morning brief is the `hermitd:morning` routine, delivered to the outbound channel like every proactive send.
- Find it in `get routines` by id `hermitd:morning`, else by skill `hermitd:brief --morning` under any id. Show its time and enabled state, or "No morning brief routine", and ask: "Morning brief? (on <HH:MM> / off) [current]".
- Write it as the routines path does (edit, enable/disable, then load); when the entry is missing, on appends `{"id":"hermitd:morning","schedule":"<cron>","skill":"hermitd:brief --morning","enabled":true}`.

## doctor-checks

- Show `get doctor.checks` as a numbered table: id, script, timeout, and `maintainer` when `tier` is set. Empty: "No doctor checks configured".
- A doctor check is a project script every doctor run executes with no model. It prints one line, `OK [detail]`, `WARN <detail>` or `FAIL <detail>`, and its finding reaches the operator once per episode as the row `custom:<id>`. Suggest that the detail use the script's own fixed words rather than raw text from an outside system, and that the script stay self-contained, since only the listed file is pinned.
- Ask: add / edit / remove / done.
  - **Add:** ask for an id (1 to 64 lowercase letters, digits or hyphens), the script's project-relative path, an optional `timeout_s` (1 to 20, default 5), and whether findings go to the maintainer only (`tier: "maintainer"`). Write the entry first with `append doctor.checks '<entry JSON>'`, then save the script with `.hermit/bin/hermitd-run script-save check <id> --script-stdin` and the script in one quoted heredoc. Both take the `code:scripts` right. A script written any other way does not run until the operator types `script-save approve <path>`.
  - **Edit:** `set doctor.checks.<index>.<field> <value>`. A changed script is saved again with `script-save check`.
  - **Remove:** `unset doctor.checks.<index>`, then re-run `get doctor.checks` before the next write, because indices shift.
- At most 10 checks run. Changes take effect on the next doctor run.
