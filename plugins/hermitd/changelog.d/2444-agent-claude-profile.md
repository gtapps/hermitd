### Changed

- `hermitd restart` and `hermitd update` keep an agent on the Claude profile (`CLAUDE_CONFIG_DIR`) it already runs with, also when your shell uses another one. Before, an agent on Claude's default folder moved to the shell's profile. To move an agent on purpose, stop it, then run `hermitd start` from a shell with the other profile.

### Fixed

- `hermitd` commands, backups and the watchdog using your shell's Claude profile instead of the agent's. Backups could save another profile's memory and put their private copy there, `hermitd doctor` and `hermitd audit` could miss the installed plugin, and a watchdog restart could bring the agent back on another account.
- Plugin updates in `hermitd update` going to the shell's Claude profile while Claude Code was updated under the agent's.
- Renewing a sign-in from a terminal storing it in the shell's Claude profile instead of the agent's.
- An agent on Claude's default folder starting with the profile of whoever started the shared tmux server.
- The MCP server not finding a running agent when the server and the agent use different Claude profiles.
