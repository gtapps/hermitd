### Changed

- `.hermit/OPERATOR.md` is now `.hermit/INSTRUCTIONS.md`: the agent's instructions for every chat, which belong to its operators. The agent renames the file at its first start on this version and carries your permission rules and ignore lines over with it, so there is nothing to do. The old name is no longer read. If both files exist, both are kept, only `INSTRUCTIONS.md` is read, and the upgrade report says so. A separately installed plugin or a script of yours that names `OPERATOR.md` needs the new name. Before going back to an older version, see [rolling back](docs/upgrading.md#5-stale-plugin-runtime--the-opposite-case).
- The template for a new agent's instructions asks what it is for, who it serves, what it does in its own time, what it never does, what to ask first and who to go to when stuck.
- The check for old names after an upgrade also looks in `TASKS.md`, `resident-prompt.md`, `helper-prompt.md` and `claude-settings.json`.

### Fixed

- What a script step of an upgrade had to tell you was dropped. It is now in the upgrade report.

### Upgrade Instructions

1. [script] Session start has already renamed `.hermit/OPERATOR.md` to `.hermit/INSTRUCTIONS.md`. Report it when both files exist and only the new one is read.
   run: instructions-check
   verify: instructions-check

**Leftover check:** `OPERATOR.md` is now `INSTRUCTIONS.md`. No prompt, routine, skill or script of the operator's still names the old file. Leave the permission rules that name it: the agent's next start moves them together with the file.
