### Fixed

- `hermitd update` no longer lists Claude Code's built-in plugins, or plugins loaded from a skills folder, as failed or skipped. They have no marketplace to update from. The update that installs this version can still list them once.
- `/hermit-doctor` said "first run pending" forever when the nightly backup never recorded a run. It now warns once two scheduled runs have passed.
- A request refused because another person wrote in the same turn said the first sender lacked the right, even when the person asking had it. The refusal now asks for the request to be sent again on its own. This covers settings, protected files, cost and setup reads, mods, the saved model and effort, skill actions, host commands and connected tools.
