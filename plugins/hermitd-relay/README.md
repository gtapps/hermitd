# hermitd-relay

Talk to your agent from **any chat platform OpenClaw connects**, or from an **ACP front end**, with no per-platform code and no OpenClaw model.

OpenClaw carries the messages; the agent reads and answers them in its usual session, with its memory and tools. Replies, edits, reactions, files and Claude Code permission prompts go back to the chat.

The plugin has two halves:

- **The relay channel** (`server.ts`): a Claude Code channel that knows no platform. It pulls messages from one or more feeders over a small HTTP contract ([feeder contract](docs/feeder-contract.md)), gates senders, and relays permission prompts as `yes <code>` / `no <code>`.
- **Feeders**: the OpenClaw plugin in `openclaw/` (claims allowlisted chats before OpenClaw would answer them, and sends through a loopback Gateway client), and the ACP adapter in `acp/` (for chats bound to an ACP agent). Any front end that serves the contract can be a feeder.

## Requirements

- Core `hermitd` 1.4.49 or newer.
- OpenClaw 2026.12.1 or newer, running as its own Gateway container, with the chat platform configured there.

## Set up

Follow the [setup guide](docs/setup.md). `bun status.ts` checks every feeder, including the OpenClaw version and the plugin's self-check.
