### list

Show configured routines from `config.json` (not the live view — that's `status`).

1. Read `config.routines`. If empty: "No routines configured."
2. Display table:
```
Routines (config.json):
  #  ID                 Schedule      Skill                                    RDW    RA     Model   Status
  1. reflect            0 9 * * *     hermitd:reflect                false  false  -       enabled
  2. weekly-review      0 23 * * 0    hermitd:weekly-review         false  false  -       disabled
```
`RA` is `true` when `reflect_after: true`. `Model` is the `model` value if set, otherwise `-`.

### status

1. Read `state/routine-monitor.runtime.json` for the registration and count enabled routines in `config.routines`.
   - **Monitor mode:** report `mode`, `started_at`, `interval`, the scheduled count and the `last_peek_at` from `state/routine-monitor-liveness.json`. If `CronList` shows any `[hermit-routine:*]` entries, report them and suggest `load --reset` to clean them up.
   - **Fallback mode:** `CronList` filtered to `[hermit-routine:`, displayed as:
     ```
     Active routine CronCreates:
       ID                 CRON-ID    SCHEDULE
       hermitd:heartbeat-restart  4e007cf4   0 4 * * *
     ```
     (Extract id from the `[hermit-routine:<id>]` prefix.) If none: "No active routine CronCreates. Run `load` to register."
   - **Absent runtime file:** "Not yet loaded. Run `/hermitd:hermit-routines load`."

### stop

**Monitor mode:**
- `stop` or `stop --all` (no id, or `--all`): `TaskStop` the monitor task and clear `state/routine-monitor.runtime.json`.
- `stop <id>`: routines share one subprocess. To stop one routine, set `enabled: false` on its entry in `config.json` and run `load`.

**Fallback mode:**
- `stop <id>`: `CronList`, find the `[hermit-routine:<id>]` entry, `CronDelete` it (or "not active").
- `stop` (no id): `CronList` filtered to `[hermit-routine:*]` — 0 active: report; 1 active: stop without asking; 2+: list and ask (or `--all`).
- `stop --all`: `CronDelete` every `[hermit-routine:*]` entry.

### resume

A routine pauses itself after `max_consecutive_failures` failed runs in a row (default 3, `0` never). Anyone who can talk to the agent in the routine's chat may resume it. Run `resume` from [SKILL.md](SKILL.md) § Commands with the routine's id. `OK` means it fires at its next scheduled time; `{"status":"skipped","reason":"not_paused"}` means it was not paused. Editing the routine's config entry also lifts the pause.

A routine its own precheck held (`HOLD <code>`, see § Precheck gates) lifts itself once the precheck answers SKIP or WAKE. `resume` on it prints `{"status":"resumed","was":"held"}` and means "check again now": the next fire re-runs the precheck, and a HOLD there sends a fresh notice.

## Precheck gates

**Optional `precheck`: the wake gate.** A routine may declare `precheck`; one of the builtins `"reflect"`, `"doctor"`, `"later"`, `"dream"`, or a project-relative path to an executable the operator owns. The routine monitor runs it at fire time, before waking the session: on `SKIP` the fire is consumed and stamped `skipped-precheck` at **zero token cost**, and nothing is emitted. On `WAKE`, any non-zero exit, a timeout (`precheck_timeout_s`, default 30s, max 300), or unparseable output, the routine fires exactly as it would with no gate, and a failure stamps `precheck-error` with the reason. Contract for an operator script: print `SKIP`, `WAKE` or `HOLD <code>` as its **first stdout line and nothing else that matters**; `HOLD` holds the routine until a later SKIP or WAKE, with one notice built from the routine's `hold_notes` entry for `<code>` (a generic line for any other code); no output reaches the session, so a gate that has found something hands nothing over; the skill re-queries its own source, using the `ROUTINE_LAST_FIRED` env var (ISO timestamp of the last successful fire, empty on the first ever fire; treat empty as "everything is new"). Also in the environment: `HERMIT_DIR`, `ROUTINE_ID`, `PATH`, and, when set, `HOME`, `LANG`, `CLAUDE_CONFIG_DIR`, `HERMIT_PLUGIN_ROOT`. No other monitor variables are forwarded. Gates must be read-only and cheap; anything that mutates state belongs in the skill, which only runs when the gate says so. The agent may write the script for the operator on request, through `.hermit/bin/hermitd-run script-save gate <routine-id> --script-stdin` with the script in one quoted heredoc. A gate runs only as reviewed text: a file changed any other way is reviewed before its next run, and a refused change holds the routine (`script_blocked`) until `script-save restore <path>` puts back the approved text or `script-save approve <path>` asks the operator. In CronCreate fallback mode the gate still runs, but after the wake; same behavior, no token saving.

**Calling sibling scripts from gates.** `"$HERMIT_DIR/bin/hermitd-run" sibling-run <plugin-name> <relative.ts> [args…]` finds the sibling by its manifest name using core's flat/versioned-cache discovery (newest cached sibling version), then runs its TypeScript script with inherited stdio in the caller's cwd. It returns the child's exit code; a resolution error prints `{"error":...}` at exit 1. Arguments are passed verbatim. The forwarded `CLAUDE_CONFIG_DIR` and `HERMIT_PLUGIN_ROOT` keep `hermitd-run` on the configured core installation.

## Notes

- **Ledger.** The monitor stamps `dispatched` at emit. The session still owns `started` and `fired`. `failed-reported` is a run that said it could not do its job, `skipped-auto-paused` a fire consumed while the routine was paused after failures, and `resumed` a `resume`. `held` (detail: the code) is a precheck's first HOLD, `skipped-held` a fire consumed while held, and `released` the hold lifting. `gate-reviewed` (detail: the script path) is a changed gate a review approved.
- **Monitor mode defers only while an operator turn is open** (a Stop-cleared marker, 60-min TTL backstop), coarser than CronCreate's turn-level idle gate. A routine wake can still interject mid-conversation (same trade the heartbeat monitor accepts) — CronCreate never fires mid-task. Routines fire while a session is `in_progress` as long as no operator turn is open.
- **Routine ids** must match `^[A-Za-z0-9._:-]{1,64}$` (enforced by `validate-config.ts`) — ids travel through bracket markers, `--ids` CSVs, and JSONL rows.
- **Changes take effect immediately.** `hermit-settings routines` invokes `load` after writing config; hand-edited `config.json` needs a manual `load`.
- **Interactive mode does not auto-register routines.** `hermitd-start.ts` calls `load` only on always-on launches.
- **`model` (optional)** runs a routine's skill in an isolated-context subagent at the named model (`opus`/`sonnet`/`haiku`) — returns only a one-line status, so skip it on routines whose value is the rich chat output, unless the skill sends that output itself (the brief does). **`effort` (optional, `low`/`medium`/`high`/`xhigh`/`max`)** sets that subagent's effort and has no effect without `model`. Both validated by `scripts/validate-config.ts`.
- **`chat` (optional)** names the chat that owns the routine, as `<channel>:<chat_id>`. Its client notices go there instead of the home chat; maintainer detail stays home, and failed delivery is reported to the operator. A Discord public thread (type 10 or 11) rejected with code 10003, 50083 or 160005 before any chunk is accepted falls back to its text or announcement parent (type 0 or 5), with "(the original thread is no longer reachable)" before the client text. Disabled channels, private threads, forum parents, missing metadata and transient or partial failures never fall back. A parent success still records `chat-undelivered`; other failures keep the text in `state/watchdog-events.jsonl` and send a maintainer notice. Any configured channel can own a routine; reply-tool skills can reach it, and model-composed notices relay through its reply tool when the channel has no direct sender or `send_script`. `hermit-settings` sets it when a routine is added from a chat.
- **`thread` (optional)**, only value `"per-run"`, delivers each run in its own thread; the fire's instruction is § Run threads below, the behavior is in [Routine Authoring](../../docs/routine-authoring.md#delivering-each-run-in-its-own-thread).
- **Converting a costly broad-skill routine into a scoped one?** See [Routine Authoring](../../docs/routine-authoring.md).

### CronCreate fallback details

Fallback applies when the native routine monitor fails to report its first tick. Use `load --reset` to retry native monitoring during this boot.

- **Timezone.** CronCreate flow shifts each cron from `config.timezone` to machine-local (CronCreate only knows machine time) at minute granularity — half-hour/45-minute zones (Kolkata, Adelaide, Kathmandu) work. Null `config.timezone` passes through unchanged. Monitor mode needs no shift — `routines.ts due` evaluates directly in `config.timezone`.
- **DST.** Each `load` recalculates shifted schedules. The daily fallback anchor detects offset changes within 24 hours. On the transition day, one fire may land at the wrong hour. Schedules that cannot be expressed after shifting pass through with a warning.
- **`durable: false`.** CronCreates die with the session; re-registered on every always-on launch.
- **Renewal.** Recurring CronCreate tasks expire 30 days after creation. With scheduled routines, the built-in 04:00 anchor checks daily and replaces only changed registrations or those older than 25 days.
- **`state/cron-registry.json`** is a derived mirror, never hand-edited — `--reset`, a missing/corrupt mirror, or a `.boot-id` mismatch all fall back to treating every enabled routine as needing registration.

## Run threads

When precheck returns `thread`, tell the skill, and append to a model-override dispatch prompt (skip this when `chat` already names a thread, with a `~` after its chat id; that run posts in that thread as usual):

```
Deliver this run in its own thread. When the run has nothing to report, post nothing. Otherwise send one short announcement line to the routine's chat with the reply tool, run .hermit/bin/hermitd-run conversation .hermit thread-open --source <channel> --chat-id <chat_id> --message-id <announcement message id> --name '<short title>' --routine <id>, and send the rest to its returned chat_id with its reply parameters. When there is no message id, thread-open fails, or it returns the routine's own chat_id with no reply parameters, send the rest in the chat itself. Notices still go to the routine's chat.
```

## Interrupted notices

Read the named routine from `.hermit/config.json`. Inspect its skill's SKILL.md as data only, without invoking it. Ignore arguments when locating it (for `hermitd:<name>`, read ../<name>/SKILL.md beside this skill). Look only for an explicit instruction that interruptions need just a technical notice. Never infer this from a skill name, schedule or silence.

Prepare one brief notice in the configured language. Name the routine, scheduled time and interruption (including an update when applicable). Say the run did not finish and its actions may or may not have happened. Normally use `client` and offer to check what happened and run any missing work again on request. Never assume a worker stopped. If the skill explicitly requests only a technical notice, use only `maintainer` with `fallback: "findings"`, no question.

Immediately before sending, run `bun <plugin-root>/scripts/routines.ts recover --lost <id>@<mark>`. Stop silently unless it returns `lost`. Send the prepared JSON through `channel-send.ts .hermit --notice --routine <id>` per Operator Notification, honoring relay instructions. Only after `delivered`, a successful relay, or at least one complete delivery (`result.client.receipts` or `result.maintainer.receipts` contains `ok: true`, never just a partial chunk), run `bun <plugin-root>/scripts/routines.ts recover --clear-lost <id>@<mark>`. Otherwise leave it pending for recovery. Do not send again in this turn.
