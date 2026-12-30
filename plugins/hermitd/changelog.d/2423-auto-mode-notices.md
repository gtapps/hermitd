### Changed

- Auto mode notices stay out of chat by default: the agent tries another way when a call is denied, and asks in chat when it is stuck. `/hermitd:hermit-settings auto-mode-notice` (`notices.auto_mode`) turns them on, and they go where technical messages go
- Every auto mode denial is recorded in `state/permission-denied-events.jsonl` whether or not the notice is on. `HERMIT_DENY_NOTIFY`, which also stopped the record, is no longer read

### Upgrade Instructions

1. Read `send.technical` and `routes` in `.hermit/config.json`. When `send.technical` names a route that is a chat, not only `host`, tell the person who manages the agent's settings once, in plain language: the agent no longer posts a message there each time auto mode denies a call, denials are still recorded and the weekly check still reports repeated ones, and `/hermitd:hermit-settings auto-mode-notice yes` turns the messages back on. Say nothing when `send.technical` is unset, empty or only `host`.
