### Changed

- In an agent's own folder, an MCP server added from chat is saved in `.mcp.json` with the agent, so a backup, a restore and a move keep it. A key it needs stays in `.env` on the host: the file holds only the variable's name. In a folder that is also a project it is saved on the machine only, as before.
- An agent's own folder approves every server in its `.mcp.json` (`enableAllProjectMcpServers`). Changing that file directly takes the same right as adding a server from chat.
- Helpers get the keys that the servers in the agent's `.mcp.json` name.

### Upgrade Instructions

1. [script] An agent in its own folder approves the MCP servers in its `.mcp.json`. One that nobody approved, or that someone refused, stays off. A value someone set for `enableAllProjectMcpServers` stays.
   run: backup project-servers
   verify: backup project-servers
