### Removed

- Three settings that did nothing. The agent behaves the same without them.
  - `scheduled_checks`: nothing ran its entries. Use a routine with a [plugin check](docs/routine-authoring.md#plugin-checks), or a Claude Code [`Stop` hook](https://code.claude.com/docs/en/hooks#stop) to run something each time the agent finishes responding. `/hermitd:hermit-settings scheduled-checks` is gone too.
  - `heartbeat.stale_threshold`: to choose how long the agent can stay silent before the watchdog acts, use [`watchdog.stale_factor` and `watchdog.wedge_floor`](docs/config-reference.md#watchdog).
  - `heartbeat.waiting_timeout`: nothing replaces it.

### Upgrade Instructions

1. [script] Remove `scheduled_checks`, `heartbeat.stale_threshold` and `heartbeat.waiting_timeout` from the config. The report names each saved session check that is not already a routine, and no routine is created.
   run: settings-edit .hermit/config.json migrate drop-unused-settings
   verify: settings-edit .hermit/config.json migrate drop-unused-settings

**Leftover check:** `scheduled_checks`, `heartbeat.stale_threshold` and `heartbeat.waiting_timeout` in `.hermit/config.json`, and `/hermitd:hermit-settings scheduled-checks`, are gone. A prompt, skill or script of the operator's that reads or sets one gets nothing from it. A session check becomes a routine with `hermitd:reflect --check-id <id> --check <skill>`, a stale time becomes `watchdog.stale_factor` and `watchdog.wedge_floor`, and `waiting_timeout` has no replacement.
