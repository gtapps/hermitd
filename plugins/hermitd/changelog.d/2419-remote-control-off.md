### Fixed

- Agents with `remote: false` still connecting to Remote Control when the user's settings or Claude Code's default turned it on. The agent and its local helpers now start with it off, and typing `/remote-control` there is refused until `remote` is on and the agent restarts
