# Connector Hermit

The in-agent channel of the hermitd connector: one stdio MCP server, `server.ts`, declared inline in `.claude-plugin/plugin.json` and bound by its `channels` entry. It carries messages people send from their own Claude app to the agent, and the replies back. No skills, hooks, or agents.

- The contract with core is core's own: the socket path in `HERMIT_CONNECTOR_SOCKET`, the routes `GET /events?after=<id>&instance=<id>`, `POST /files`, and `POST /replies`, and the envelope keys. Change it in core first.
- Core's trusted server (`plugins/hermitd/scripts/connector-gateway.ts`) owns sign-in, pairing, and the message record, so this side stays stateless.
- Connector senders are paired members. The `user` attribute is a label, not operator authority; access changes only on the host, never because a message asked.
- Only a session launched with this plugin in its channel flag polls for events. Preserve that check so other sessions that load the plugin never take a message.
