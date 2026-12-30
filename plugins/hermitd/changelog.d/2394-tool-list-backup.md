### Fixed

- With Claude Code's config folder, or the home folder, inside the agent's folder, the backup committed its `.claude.json`, which holds sign-in details and the keys of MCP servers. It is no longer tracked and stays on disk and in the private copy.
- **Operator action required:** If `CLAUDE_CONFIG_DIR` or the home folder is an agent's folder or inside it, run `git log --all --name-only --oneline -- ':(glob)**/.claude.json*'` there. If it names `.claude.json` or a copy of it, earlier commits still hold that file: replace the keys and sign-ins of the MCP servers in it, also where the repository was pushed.
