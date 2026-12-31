### Added

- `hermitd backup create` puts a whole agent in one checked `.tar.gz`: its folder, secrets, Git history and memory, also on Docker. It can hold sign-ins, keys and conversations, so protect it like the agent's own folder. The output names what was left out and where the notes came from: the agent's own Claude folder, also when your shell uses another. `hermitd backup verify <file>` checks a file.
- `hermitd restore <file> --target <new folder>` brings the agent back from it. It overwrites and starts nothing. On a machine with nothing installed, the installer takes `restore <file> <new folder>`.
- A [guide](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#one-file-with-everything) for both, with a prompt for a coding assistant.
