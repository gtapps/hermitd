### Added

- Tools from chat: ask the agent for an MCP server or a plugin and it adds it for its own folder and loads it with no restart. Operators can by default, and `grants` or `chat_grants` can open `Bash(claude mcp add*)` and `Bash(claude plugin install*)` to a group or to one chat.

### Changed

- Adding or removing an MCP server through the agent takes the right `Bash(claude mcp add*)`, and a plugin takes `Bash(claude plugin install*)`. Before, anyone who could ask the agent for work could ask for it.

### Upgrade Instructions

1. Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, and change no setting. Only operators can now have the agent add or remove MCP servers, plugins and marketplaces, or turn a plugin on or off, from any chat. Where no channel names an operator, nobody in chat can, and it is done at the agent's terminal. A routine or watch that does this now needs the rule to name it: read `.hermit/bin/hermitd-run settings-edit .hermit/config.json get routines` and the same with `monitors`, and name any that does. A helper session puts the command in its report instead, and the agent runs it when someone who may asks. To let everyone in one chat add tools again, tell the agent so, or give that chat `Bash(claude mcp add*)`, `Bash(claude plugin install*)` and `session:reload-plugins` in `chat_grants`. A plugin or local server runs its author's code on the host.
