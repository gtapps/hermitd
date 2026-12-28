### Changed

- Three settings are deprecated. They already did nothing, and the next minor release removes them. **Operator action required:** only if you set one of them, use its replacement:
  - [`scheduled_checks`](docs/config-reference.md#scheduled_checks): a routine with a [plugin check](docs/routine-authoring.md#plugin-checks), or a Claude Code [`Stop` hook](https://code.claude.com/docs/en/hooks#stop). `/hermitd:hermit-settings scheduled-checks` now only lists and removes saved entries.
  - [`heartbeat.stale_threshold`](docs/config-reference.md#heartbeat): `watchdog.stale_factor` and `watchdog.wedge_floor`. `/hermitd:hermit-settings heartbeat` no longer asks for it.
  - [`heartbeat.waiting_timeout`](docs/config-reference.md#heartbeat): nothing replaces it.

### Upgrade Instructions

1. [script] Tell an agent that has a chosen value for `scheduled_checks`, `heartbeat.stale_threshold` or `heartbeat.waiting_timeout` that the setting does nothing. Nothing in the config changes, and other agents get no note.
   run: settings-edit .hermit/config.json migrate unused-settings-notice
   verify: settings-edit .hermit/config.json migrate unused-settings-notice
