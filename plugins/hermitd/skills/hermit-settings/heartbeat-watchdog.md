# Heartbeat and watchdog

## heartbeat

- Show current heartbeat config from `get heartbeat` (including `stale_threshold`)
- Ask whether the background heartbeat should be enabled (yes / no, default the current value).
- If yes: show the configurable sub-fields before asking each one:
  ```
  Heartbeat sub-fields (press Enter to keep current value):
    interval  — how often to check (e.g. 5m, 15m, 30m)         [current]
    active    — active hours window (e.g. 08:00-23:00)          [current]
    stale     — alert if no session progress for (e.g. 2h, 30m) [current]
  ```
  Then ask each field in sequence.
- The check's model and effort (`heartbeat.model`: `opus` / `sonnet` / `haiku`, or `none` for the session model; `heartbeat.effort`: `low` / `medium` / `high` / `xhigh` / `max`, or `none` for the subagent's own effort) and `heartbeat.clean_recheck_cooldown` (a duration, or `none` to re-check every tick) are shown with the current config and changed only when the operator asks for them.
- Write each changed field through `settings-edit ... set heartbeat.<field> <value>` (`heartbeat.enabled`, `heartbeat.every`, `heartbeat.active_hours.start`, `heartbeat.active_hours.end`, `heartbeat.stale_threshold`, `heartbeat.model`, `heartbeat.effort`, `heartbeat.clean_recheck_cooldown`). Per-field dotted sets preserve the untouched sibling (`waiting_timeout`).
- **After the change is written**, reconcile the live Monitor with the new state via the Skill tool. The monitor's poll interval is baked in at `start` time from `heartbeat.every`, so a config-only change otherwise leaves the running monitor on the old cadence (and `/hermit-doctor` would flag the mismatch). Surface the result inline:
  - If heartbeat is now **enabled**: invoke `/hermitd:heartbeat start` (idempotent — stops the old monitor and re-registers at the new interval). Success: "Heartbeat monitor restarted at new interval (`<every>`). Active immediately."
  - If heartbeat is now **disabled**: invoke `/hermitd:heartbeat stop`. Success: "Heartbeat monitor stopped."
  - Failure (either): "Settings saved to config.json, but `/hermitd:heartbeat <start|stop>` failed: <reason>. Run it manually to apply."

## watchdog

- Show current watchdog config from `get watchdog` and `get context_hygiene`:
  ```
  Watchdog (config.json watchdog)

    scheduler_enabled      true
    enabled                false
    stale_factor           2
    wedge_floor            4h
    escalate_after         3
    operator_grace         15m

  Context hygiene compact (config.json context_hygiene.compact)

    enabled                true
    min_context_tokens     100000
    min_interval           4h
  ```
- Ask whether each always-on boot should register the OS scheduler (yes / no, default the current `scheduler_enabled`, absent = yes), then whether watchdog restarts should be enabled (yes / no, default the current `enabled`).
- If yes: show the configurable sub-fields before asking each one:
  ```
  Watchdog sub-fields (press Enter to keep current value):
    stale_factor           — missed-cycle tolerance multiplier (e.g. 2); effective
                             threshold is max(stale_factor × heartbeat.every, wedge_floor) [current]
    wedge_floor            — lower bound on that threshold, whatever the poll interval
                             (e.g. 4h; lower it for faster detection, 0s = no floor)      [current]
    escalate_after         — consecutive stale cycles before escalation (e.g. 3)          [current]
    operator_grace         — silence window before alert fires (e.g. 15m, 1h)             [current]
  ```
  Then ask each field in sequence.
- Write each changed field through `settings-edit ... set watchdog.<field> <value>` (`watchdog.scheduler_enabled`, `watchdog.enabled`, `watchdog.stale_factor`, `watchdog.wedge_floor`, `watchdog.escalate_after`, `watchdog.operator_grace`). Per-field dotted sets preserve any untouched siblings. `set` JSON-parses its argument, so a bare `0` for `wedge_floor` would be written as a number and read back as the `4h` default — pass `0s` to disable the floor.
  - Note: "Changes take effect on the next watchdog run. `scheduler_enabled` (default true) is the OS-timer policy a tmux always-on boot reads: every `hermitd-start` registers the timer unless it is false. Setting it false by hand only stops future boots from re-registering — to remove a timer that is already installed run `hermitd watchdog uninstall`, which deletes the unit and sets both `scheduler_enabled` and `enabled` false. `hermitd watchdog install` re-registers it, and a first registration also sets `enabled: true`; a later re-install leaves `enabled` as you set it. Docker hermits run the watchdog from the entrypoint loop — no install step needed, and `scheduler_enabled` does not apply there."
- **Context hygiene compact** (`context_hygiene.compact` — runs independently of the "Enable watchdog?" answer above): ask "Enable routine-hygiene compaction? (yes / no) [current: <value>]". If yes, show the sub-fields:
  ```
  Context hygiene compact sub-fields (press Enter to keep current value):
    min_context_tokens     — routine-hygiene /compact when estimated compactible conversation exceeds this (e.g. 100000) [current]
    min_interval           — minimum time between compacts, avoids summary-of-summary loss (e.g. 4h) [current]
  ```
  Then ask each field in sequence. Write each changed field through `settings-edit ... set context_hygiene.compact.<field> <value>` (`context_hygiene.compact.enabled`, `context_hygiene.compact.min_context_tokens`, `context_hygiene.compact.min_interval`). No restart/reconcile step needed — the watchdog reads config.json fresh on every scheduler tick.
- **Prompt cache keep-alive**. Show `context_hygiene.keep_alive.enabled` and `context_hygiene.keep_alive.idle_budget` with their current values. Ask whether to refresh the 1-hour cache during idle periods and how long after the last resident turn to keep refreshing it. Write changed fields through `settings-edit ... set context_hygiene.keep_alive.<field> <value>`. Changes apply on the next scheduler tick.
