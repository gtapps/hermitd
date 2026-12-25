### Fixed

- `/hermitd:hermit-doctor` no longer says ask rules never fire under `bypassPermissions`, or suggests `deny hardened` for it. Those rules still ask first.
- `/hermitd:hermit-doctor` names a `.claude/settings.json` or `.claude/settings.local.json` that is not valid JSON in every permission mode, not only `bypassPermissions`. An empty file is fine.
