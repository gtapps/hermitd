# Relay Hermit

A front-end-neutral Claude Code channel plus two feeders that connect it to a chat platform. `server.ts` is the channel (a stdio MCP server declared inline in `.claude-plugin/plugin.json`). `lib.ts` holds the config reader and feeder client it shares with `hooks/turn-end.ts` (Stop hook) and `status.ts`.

- `server.ts` stays platform neutral: no platform names, no OpenClaw or ACP logic. Feeders own platform behavior behind [the feeder contract](docs/feeder-contract.md); change the contract there first.
- `server.ts` gates senders against `allowed_users` before emitting anything, permission answers included. A text permission answer also has to come from a chat in `permission_chats`.
- `openclaw/` runs inside the OpenClaw Gateway, not under Claude Code, so it is plain JS that imports only Node built-ins and `openclaw/plugin-sdk/*` (the one exception in `tests/cross-plugin/no-runtime-deps.test.ts`). `bridge.js` takes the api and the GatewayClient loader as arguments so tests use fakes.
- `acp/hermit-acp.mjs` is started by an ACP client with `node`, so it uses Node built-ins only.
