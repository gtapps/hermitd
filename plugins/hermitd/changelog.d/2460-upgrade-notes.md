### Fixed

- The technical notes of an upgrade could be held back when they named a protected command such as `--no-verify`, and were then marked as delivered. They now arrive whatever they name. If an earlier upgrade held yours back, [ask the agent for them](docs/upgrading.md#one-command-recommended).
- A question, note or notice that only names a protected command is no longer lost: the refusal now says how to send it as text. Running the command takes the same right as before.
- An upgrade no longer asks about a change that a later step already made, or twice about the same leftover.
