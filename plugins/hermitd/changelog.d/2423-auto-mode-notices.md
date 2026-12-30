### Changed

- Auto mode notices stay out of chat by default: the agent tries another way when a call is denied, and asks in chat when it is stuck. `/hermitd:hermit-settings auto-mode-notice` (`notices.auto_mode`) turns them on, and they go where technical messages go
- Every auto mode denial is recorded in `state/permission-denied-events.jsonl` whether or not the notice is on. `HERMIT_DENY_NOTIFY`, which also stopped the record, is no longer read

### Upgrade Instructions

1. Run `.hermit/bin/hermitd-run settings-edit .hermit/config.json get send`. When `technical` is missing, empty or only `host`, skip this step. Otherwise write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, and change no setting: the agent no longer posts a message there each time auto mode denies a call, denials are still recorded and the weekly check still reports repeated ones, and `/hermitd:hermit-settings auto-mode-notice yes` turns the messages back on.
