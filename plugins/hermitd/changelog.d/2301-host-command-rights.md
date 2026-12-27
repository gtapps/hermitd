### Added

- `grants` and `chat_grants` take Claude Code's own rule format, such as `"Bash(docker *)": ["operators", "platform"]`, to decide who may have the agent run a command. See [host commands](docs/security.md#host-commands).
- `routine:<id>` and `watch:<id>` in such a list let that routine or watch use the command on its own runs. Changing it then takes the same right.
- `/hermitd:hatch` asks once, for a development project, whether operators may have the agent force push, run `git reset --hard` and publish to npm from chat. The default is no.

### Changed

- `docker`, `kubectl`, `ssh`, a push to `main` and `--no-verify` open no permission prompt. They run at once when an operator asks in chat; anyone else is refused at once and told who can ask.
- A force push, `git reset --hard` and `npm publish` stay on the host until the lab names someone there. The force push rule also covers `-f` and a `--force` later in the command.
- A host command that no person asked for, in a routine or a watch for example, is refused and the agent saves one question. The yes can be for once or from now on.
- A subagent has the rights of the person who started it, for settings too, not of whoever writes while it works.
- `settings-edit` reads a quoted path, such as `'grants.Bash(docker *)'`, from chat.
