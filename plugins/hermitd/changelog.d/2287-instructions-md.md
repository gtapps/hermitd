### Changed

- `.hermit/OPERATOR.md` is now `.hermit/INSTRUCTIONS.md`: the agent's instructions for every chat, which belong to its operators. The agent renames the file at its first start on this version, together with the permission rules that guard it. The old name is no longer read. If both files exist, nothing is changed, only `INSTRUCTIONS.md` is read, and the agent tells you at each start until one is gone. A separately installed plugin or a script of yours that names `OPERATOR.md` needs the new name. Before going back to an older version, see [rolling back](docs/upgrading.md#5-stale-plugin-runtime--the-opposite-case).
- **Operator action required:** `.hermit/INSTRUCTIONS.md` can now show up in Git where `OPERATOR.md` was ignored, because the rename does not touch `.gitignore` or any other ignore file. In a shared or public repository, check what is in the file before you commit it.
- The template for a new agent's instructions asks what it is for, who it serves, what it does in its own time, what it never does, what to ask first and who to go to when stuck.
- The check for old names after an upgrade also looks in `TASKS.md`, `resident-prompt.md`, `helper-prompt.md` and `claude-settings.json`.

### Upgrade Instructions

**Leftover check:** `OPERATOR.md` is now `INSTRUCTIONS.md`. No prompt, routine, skill, script or launch setting of the operator's still names the old file. Leave the rules in `.claude/settings.json` and `.claude/settings.local.json`: the agent's next start changes them together with the file.
