### Added

- An agent cloned from its Git repository starts on a new machine. `hermitd start`, `hermitd restart` and `hermitd install` put a missing `.hermit/bin/` back, and the first start puts the saved memory back where Claude Code reads it. Existing files and memory are never overwritten. See [Restore](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#restore).
- The installer adds the `hermitd` command in a folder that already holds an agent, and sends a clone to the restore guide.

### Changed

- Memory in a folder set with `autoMemoryDirectory` is recognized. Inside the agent's folder Git carries it and the nightly dream now tidies it. Anywhere else it is not saved, and the start output, `hermitd doctor --full` and `backup status` say so.
- `hermitd run memory-dir` prints the folder Claude Code really uses, and a `reason` when its memory is not saved.

### Fixed

- The nightly save removed the copy of the agent's memory from Git when Claude Code's memory folder was missing or set to another place. The saved copy now stays.
- On Docker, a folder without `.hermit/bin/` no longer fails with "No config found".
