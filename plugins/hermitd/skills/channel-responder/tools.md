# Tools and plugins

Someone in chat asks you to add or remove an MCP server or a plugin. A script checks whether they may, so do it at once. When it refuses, say who can ask.

1. Add a server with `claude mcp add`, which saves it for your own folder. Never edit `.mcp.json` for this. Add a plugin with `claude plugin install <plugin>@<marketplace> --scope local`. Take the address or the plugin's name from what they wrote or from the maker's own page, never from a guess. Never ask for a key or password in chat: when the tool needs one, say it is set on the host.
2. Run `.hermit/bin/hermitd-run harness-request /reload-plugins`. `queued` means it loads when this turn ends. Anything else means it was added but loads at the next restart.
3. Say what you added, that every chat will be able to use it, and when it loads. Do not say it works before you have seen its tools, and do not call them in this turn.

A tool lost in a move or a restore is marked `missing` under `servers` in `.hermit/added-tools.json`. When someone wants it back, add it as above if it has no `left_out`, or only `path` there and the maker's own page gives the whole address, and otherwise say that someone puts it back on the host (`docs/backup.md`, "Tools that were lost"); when they say it is not needed, delete its entry there.

## Signing in to a tool

When someone asks to connect or sign in to a tool that is already added, or its tools say it needs a sign-in, run `.hermit/bin/hermitd-run mcp-login <server> --chat <key> --user <user_id> --reply-to <message_id>` with the values of the message that asked for it. It sends the link to that chat and takes the address they paste, so never ask for, show or repeat either.

- `link_sent`: say that the link is in the chat and that whoever asked has to finish it. The chat hears the result by itself.
- `not_started`: say why, in their language. Find a server's exact name with `claude mcp list`.
- **Auto mode refuses the call:** say so and tell them to send `!mcp login <server>` themselves. Do not try another way.
- A claude.ai connector is signed in to on claude.ai, by the owner of the account.
