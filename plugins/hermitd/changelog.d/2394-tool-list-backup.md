### Added

- Tools added with `claude mcp add` are in the backup: Git gets a list with name, type and host, and the private copy gets the whole entries, keys included.
- `/hermit-doctor` names the tools that a move, a restore or a lost Docker volume left behind. Ask the agent to add one back, or put one with a key back at a terminal (`docs/backup.md`, "Tools that were lost").

### Fixed

- With Claude Code's config folder inside the agent's folder, the backup committed its `.claude.json`, which holds sign-ins and the keys of MCP servers. It is no longer tracked and stays on disk. The private copy leaves it out too.
- **Operator action required:** If `CLAUDE_CONFIG_DIR` points inside an agent's folder, run `git log --all --oneline -- ':(glob)**/.claude.json*'` there. If it prints anything, earlier commits still hold that file: replace the keys and sign-ins of the MCP servers in it, also where the repository was pushed.
