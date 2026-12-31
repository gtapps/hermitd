### Fixed

- Changing `.claude/settings.json` or `.claude/settings.local.json` from a shell command takes `security:permission-rules`, the same right as editing the file
- `disableAllHooks` in a project, local or user settings file, or in `.hermit/claude-settings.json`, does not switch off hermitd's own checks in the agent and its helpers. Applies from the next start
- Shell commands that name a protected file are read more precisely, so reading one with `sed --quiet` or `sed --expression=` is allowed
