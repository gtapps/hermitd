# hermitd-relay

Talk to your agent from any chat platform OpenClaw connects, or from an ACP front end. No per-platform code and no OpenClaw model.

OpenClaw carries the messages. The agent reads and answers them in its usual session, with its memory and tools. Replies, edits, reactions, files and Claude Code permission prompts go back to the chat.

## How it works

- **The relay channel** (`server.ts`) is a Claude Code channel that knows no platform. It pulls messages from one or more feeders over a small HTTP contract ([feeder contract](docs/feeder-contract.md)), gates senders, and relays permission prompts as `yes <code>` / `no <code>`.
- **Feeders** speak that contract. The OpenClaw plugin in `openclaw/` claims allowlisted chats before OpenClaw would answer them and sends through the Gateway. The ACP adapter in `acp/` serves chats bound to an ACP agent. Any front end that serves the contract can be a feeder.

## Requirements

- Core `hermitd` 1.4.58 or newer.
- OpenClaw 2026.12.1 or newer, in its own container or installed on the agent's host, with the chat platform configured there.

## Set up

<details>
<summary>Prefer a coding assistant? Send it a prompt</summary>

Open Claude Code, Codex or another coding assistant on the machine that runs OpenClaw and send:

```text
Connect a hermitd agent to my chats through OpenClaw by following https://github.com/gtapps/hermitd/blob/main/plugins/hermitd-relay/docs/setup.md. First ask me which folder the agent lives in, which chats it should answer, which platform user ids may reach it and answer permission prompts, which chat gets permission prompts, and whether the relay will be the agent's primary channel. Check whether an OpenClaw Gateway already runs on this host or in a container and use it; if it runs on the host, keep listenHost at 127.0.0.1. Create the shared secret, install and configure the OpenClaw plugin, then stop and tell me when the Gateway needs a restart or something needs my approval. Write the relay config in the agent's relay state folder, add the send wrapper if the relay is the primary channel, and hand me /hermitd:channel-setup with the values to type myself. Finish by running status.ts and showing me the result.
```

</details>

Or follow the [setup guide](docs/setup.md) by hand. `bun status.ts` checks every feeder, including the OpenClaw version and the plugin's self-check.
