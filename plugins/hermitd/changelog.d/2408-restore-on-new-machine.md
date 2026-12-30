### Added

- The installer adds the `hermitd` command in a folder that already holds an agent, puts a missing `.hermit/bin/` back, and sends a clone to the restore guide. `hermitd install` does the same for `.hermit/bin/`. Existing files stay.
- `hermitd doctor` warns when the agent's memory is empty and a saved one is waiting in `.hermit/memory-mirror/`.

### Changed

- Memory in a folder set with `autoMemoryDirectory` is recognized. Inside the agent's folder Git carries it and the nightly dream now tidies it. Anywhere else it is not saved, and the start output, `hermitd doctor --full` and `backup status` say so.
- `hermitd run memory-dir` prints the folder Claude Code really uses, and a `reason` when its memory is not saved.
- The [restore guide](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#restore) covers a new machine and a lost Docker volume, and how to put the saved memory back.
- A command that needs a missing file of `.hermit/bin/` says to run `hermitd install`.

### Fixed

- The nightly save removed the copy of the agent's memory from Git when Claude Code's memory folder was missing, empty or set to another place. The saved copy now stays.
- When the memory folder is a link to another folder, the nightly save now stores its notes instead of the link.
- Proposals and the doctor's memory size check looked only in Claude Code's default memory folder.
- On Docker, a folder without `.hermit/bin/` no longer fails with "No config found".
