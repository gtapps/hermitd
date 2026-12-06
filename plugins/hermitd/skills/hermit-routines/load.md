# Arming a `load` plan

Read when `arm-begin` returned `status: "arm"`. `arm-begin` and `arm-commit` are the commands named in [SKILL.md](SKILL.md) § Commands; run them exactly as written there, with the flags below appended.

3. **Execute the `arm` plan.** Fetch `select:CronCreate,CronList,CronDelete` in one `ToolSearch`. Then:
   - `heartbeat` (`interval`, `first_start`): the heartbeat leg needs registration; pass `--heartbeat native` at commit. Without it the leg is current or disabled; pass `--heartbeat none`.
   - `first_transition`: `CronList`, then delete every `[hermit-routine:*]` entry, the anchor included.
   - `monitor_skip`: no routine registration is needed; pass `none` as its commit argument.
   - `activate`: invoke that skill once via the `Skill` tool, even when both legs need registration. The host starts the two resident-guarded supervisors on dispatch.
   - Execute `delete` / `create` through the **CronCreate flow** below.
4. **Commit:** run `arm-commit` with ` <native|none|fallback> --created "<succeeded-csv>" --heartbeat <native|none>` appended. Use `fallback` for `mode: "fallback"`, `none` when `monitor_skip` is set, and `native` otherwise. For fallback, complete step 3 (including `activate` if present and the CronCreate flow), then commit with `fallback --heartbeat <native|none>`. Append ` --reset` when `begin` got it. The verb accepts a live supervisor PID or waits up to 10 seconds for liveness, then writes runtime and the registry mirror.
   - `armed` (`scheduled`): log it.
   - `fallback` (`liveness_absent`): go to Step 3-F. The routine monitor failed to report its first tick.
   - `heartbeat`: the independent heartbeat result. Log `registered`; for `dead`, report that the heartbeat will not run this session.
5. **Step 3-F, fallback** (only after `fallback`): run `arm-begin` with ` --fallback` appended. This re-plans over the full enabled set without activation or a heartbeat leg. Execute its `delete`/`create` through the **CronCreate flow** below, then run `arm-commit` with ` fallback --created "<succeeded-csv>" --heartbeat none` appended.

## CronCreate flow

Executes the `delete` and `create` lists from `arm-begin`. Monitor mode can delete tracked crons and only fallback creates them. Report each `warnings` entry's `message` as a scheduler warning, including when all registrations are kept.

1. Empty `delete` and `create` means already current. Log `Routines unchanged: <keep> current, 0 registered.` (plus the wake-spread line if present). No `CronList`, no `CronCreate`, no `CronDelete` this run; go straight to the `arm-commit` call. Otherwise, if `delete` is non-empty: call `CronList` once, `CronDelete` each entry whose prompt contains `[hermit-routine:<id>]` (skip silently if absent).
2. For each `create` entry, call `CronCreate`: `cron: <schedule>` (as-is: already tz-shifted), `recurring: true`, `durable: false`, `prompt:` `anchor_prompt` for the internal fallback anchor `hermitd:heartbeat-restart`, or one built per [SKILL.md](SKILL.md) § Shared execution semantics for any other id, with its commands copied from there already absolute. **Per-routine error isolation:** if `CronCreate` throws for one routine, record the failure and continue; track which ids succeeded.
3. Log: `Routines registered: <N> ok, <M> failed, <K> kept[, <W> tz-warned]`. List failures/warnings on their own lines. If `wake_spread` is present: `WARN: wake spread: <distinct> distinct 30-min wake windows (max <max_windows>); consider clustering: <loneliest>` (advisory only).

## `load --reset`

Retries native monitoring within the current boot. Pass `--reset` to the initial `arm-begin` and `arm-commit` to clear the schedule cursor and plan from scratch. Sweep every live `[hermit-routine:*]` CronCreate, including the anchor. If `commit` returns `fallback`, use Step 3-F to recreate the fallback crons.

## Fallback anchor

Its prompt is rendered by `arm-begin` as `anchor_prompt` and used verbatim. It runs `arm anchor` and stops after one line on a `healthy` verdict.

The internal anchor fires daily at 04:00 when fallback has scheduled routines. It renews CronCreate registrations in place once they are more than 25 days old, before they expire at 30 days. It also checks the heartbeat leg and honors `heartbeat.enabled: false`. The watchdog handles native monitor recovery.
