### Fixed

- A chat member without the right could read the approval routes or the saved settings when the command was wrapped in `$(…)`, backticks or parentheses.
- Doctor now names paired people who can still approve tool use after they were removed from `allowed_users`, on every enabled channel whose access list it can read.
