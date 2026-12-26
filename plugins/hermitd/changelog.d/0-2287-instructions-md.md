### Changed

- `.hermit/OPERATOR.md` is now `.hermit/INSTRUCTIONS.md`: the agent's instructions for every chat, which belong to its operators. The upgrade renames the file, together with the permission rules that guard it. The old name is no longer read. If both files exist, the upgrade changes nothing and opens a task for the agent to tell you. A separately installed plugin or a script of yours that names `OPERATOR.md` needs the new name. Before going back to an older version, see [rolling back](docs/upgrading.md#5-stale-plugin-runtime--the-opposite-case).
- `.hermit/INSTRUCTIONS.md` can now show up in Git where `OPERATOR.md` was ignored, because the rename does not touch `.gitignore` or any other ignore file.
- A session that starts or compacts before the upgrade has renamed the file tells you its instructions are not loaded, and runs no routines until the upgrade finishes. Setup on an existing agent waits for a pending upgrade.
- The template for a new agent's instructions asks what it is for, who it serves, what it does in its own time, what it never does, what to ask first and who to go to when stuck.
- The check for old names after an upgrade also looks in `TASKS.md`, `resident-prompt.md`, `helper-prompt.md` and `claude-settings.json`.

### Upgrade Instructions

1. [script] Rename `.hermit/OPERATOR.md` to `.hermit/INSTRUCTIONS.md`, after the permission rules that name it. Where both files exist, nothing changes and the agent gets a task to tell the operator.
   run: instructions-rename .hermit
   verify: instructions-rename .hermit

**Operator action required:** `.hermit/INSTRUCTIONS.md` can now show up in Git where `.hermit/OPERATOR.md` was ignored. In a shared or public repository, check what is in the file before you commit it.

**Leftover check:** `OPERATOR.md` is now `INSTRUCTIONS.md`. No prompt, routine, skill, script or launch setting of the operator's still names the old file. Where both files exist, leave the rules in `.claude/settings.json` and `.claude/settings.local.json` as they are.
