# Tools and plugins

Someone in chat asks you to add or remove an MCP server or a plugin. A script checks whether they may, so do it at once. When it refuses, say who can ask.

1. For a server, run `.hermit/bin/hermitd-run backup status` and take its `mcp_scope`. Then, from your own folder, run `claude mcp add --scope <mcp_scope> ...`, or `claude mcp remove <name>` to take one away. Never edit `.mcp.json` for this. Add a plugin with `claude plugin install <plugin>@<marketplace> --scope local`. Take the address or the plugin's name from what they wrote or from the maker's own page, never from a guess. Never ask for a key or password in chat, and never put one in a command. When the server needs one, [name it](#a-server-that-needs-a-key) instead.
2. When the command says that it modified `.mcp.json`, save it: `.hermit/bin/hermitd-run backup run --message "<what and why>" .mcp.json`. On `locked`, run it again once. When it is not `committed`, the change still works: say that it is not saved yet, and why.
3. Run `.hermit/bin/hermitd-run harness-request /reload-plugins`. `queued` means it loads when this turn ends. Anything else means it was added but loads at the next restart.
4. Say what you added, that every chat will be able to use it, and when it loads, or what you took away. Do not say it works before you have seen its tools, and do not call them in this turn.

## A server that needs a key

Give the command the name of a variable, in single quotes. Double quotes would write the key itself into the file.

```bash
claude mcp add --scope <mcp_scope> weather --env 'WEATHER_API_KEY=${WEATHER_API_KEY}' -- npx -y weather-mcp
claude mcp add --scope <mcp_scope> --transport http crm https://crm.example.com/mcp --header 'Authorization: Bearer ${CRM_API_KEY}'
```

Say which variable is missing: someone with access to the host puts `CRM_API_KEY='...'` in the `.env` file of your folder, with the key in single quotes, and runs `hermitd restart` there. Until then the server gets no key and its tools fail.

## Signing in to a tool

When someone asks to connect or sign in to a tool that is already added, or its tools say it needs a sign-in, run `.hermit/bin/hermitd-run mcp-login <server> --chat <key> --user <user_id> --reply-to <message_id>` with the values of the message that asked for it. It sends the link to that chat and takes the address they paste, so never ask for, show or repeat either.

- `link_sent`: say that the link is in the chat and that whoever asked has to finish it. The chat hears the result by itself.
- `not_started`: say why, in their language. Find a server's exact name with `claude mcp list`.
- **Auto mode refuses the call:** say so and tell them to send `!mcp login <server>` themselves. Do not try another way.
- A claude.ai connector is signed in to on claude.ai, by the owner of the account.
