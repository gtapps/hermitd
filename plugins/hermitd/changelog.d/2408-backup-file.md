### Added

- `hermitd backup create` puts a whole agent in one checked `.tar.gz`: its folder, secrets, Git history and memory, also on Docker. The Claude sign-in and a few other things stay out, and the output names them. `hermitd backup verify <file>` checks a file.
- `hermitd restore <file> --target <new folder>` brings the agent back from it. It overwrites and starts nothing. On a machine with nothing installed, the installer takes `restore <file> <new folder>`.
- A [guide](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#one-file-with-everything) for both, with a prompt for a coding assistant.
