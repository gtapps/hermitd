### Added

- `hermitd doctor --full` prints every check and then the problems again, and `hermitd doctor --json` prints the full report as one JSON object. Both work with `--fix`.

### Changed

- A health check asked for in chat always answers the same way: one line when every check passes, with an offer of the full list, or the problems first with their next steps and how many other checks are fine. The full list comes only when someone asks for it.
