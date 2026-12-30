### Fixed

- After an upgrade, notes for the people who maintain the agent could stay on the host, sent as part of a question that no chat was chosen for. They now always go where the lab sends technical details, and the question keeps its own route.
- Upgrade notes that could not be sent were marked as reported. They are now sent again at the next start, up to twice.
- The check for removed commands after an upgrade missed calls written with a quoted path, extra spaces or as a list of arguments.

### Upgrade Instructions

**Leftover check:** `channel-log.ts` with `prune` is removed, also when it is called as `hermitd-run channel-log <state folder> prune <days>` or `hermitd run channel-log`. Search for the bare word `channel-log`, because the program path can be quoted, in a variable or on another line. Only calls that use `prune` count: reading `channel-log.sqlite` is not affected, nor is any other use of `channel-log`. The background timer applies `knowledge.channel_log_retention_days`.
