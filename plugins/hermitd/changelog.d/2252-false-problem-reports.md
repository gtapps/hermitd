### Fixed

- `hermitd update` no longer lists Claude Code's built-in plugins, or plugins loaded from a skills folder, as failed or skipped. They have no marketplace to update from. The update that installs this version can still list them once.
- `/hermit-doctor` said "first run pending" forever when the nightly backup never recorded a run. It now warns once two scheduled runs have passed.
