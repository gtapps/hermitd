# Connector Hermit

The in-agent channel of the hermitd connector: one stdio MCP server, `server.ts`, declared inline in `.claude-plugin/plugin.json` and bound by its `channels` entry. It carries messages people send from their own Claude app to the agent, and the replies back. No skills, hooks, or agents.

- The contract with core is core's own: the socket path in `HERMIT_CONNECTOR_SOCKET`, the routes `GET /events?after=<id>&instance=<id>`, `POST /files`, and `POST /replies`, and the envelope keys. Change it in core first.
- Core's trusted server (`plugins/hermitd/scripts/connector-gateway.ts`) owns sign-in, pairing, and the message record, so this side stays stateless.
- Connector senders are paired members. The `user` attribute is a label, not operator authority. Pairing and removal happen only on the host, and nothing said over the connector changes who has access. The operator's direct request or recorded answer in their own chat outside the connector, or at the terminal, may add a paired person to the agent's list through `/hermitd:channel-access` and its native approval.
- Only a session launched with this plugin in its channel flag polls for events. Preserve that check so other sessions that load the plugin never take a message.
