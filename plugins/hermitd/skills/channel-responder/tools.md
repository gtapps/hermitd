# Tools and plugins

Someone in chat asks you to add or remove an MCP server or a plugin. A script checks whether they may, so do it at once. When it refuses, say who can ask.

1. Add a server with `claude mcp add`, which saves it for your own folder. Never edit `.mcp.json` for this. Add a plugin with `claude plugin install <plugin>@<marketplace> --scope local`. Take the address or the plugin's name from what they wrote or from the maker's own page, never from a guess. Never ask for a key or password in chat: when the tool needs one, say it is set on the host.
2. Run `.hermit/bin/hermitd-run harness-request /reload-plugins`. `queued` means it loads when this turn ends. Anything else means it was added but loads at the next restart.
3. Say what you added, that every chat will be able to use it, and when it loads. Do not say it works before you have seen its tools, and do not call them in this turn.
