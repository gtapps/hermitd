# hermitd-relay

Talk to your agent from any chat platform OpenClaw connects, or from an ACP front end. No per-platform code and no OpenClaw model.

OpenClaw carries the messages. The agent reads and answers them in its usual session, with its memory and tools. Replies, edits, reactions, files and Claude Code permission prompts go back to the chat.

Use it for platforms that have no Claude Code channel plugin, or when OpenClaw already carries your chats. Where a native channel such as Discord or Telegram exists, that is simpler.

## How it works

- **The relay channel** (`server.ts`) is a Claude Code channel that knows no platform. It pulls messages from one or more feeders over a small HTTP contract ([feeder contract](docs/feeder-contract.md)), gates senders, and relays permission prompts as `yes <code>` / `no <code>`.
- **Feeders** speak that contract. The OpenClaw plugin in `openclaw/` claims allowlisted chats before OpenClaw would answer them and sends through the Gateway. The ACP adapter in `acp/` serves chats bound to an ACP agent.
- **Two gates** check each sender: OpenClaw's own channel access settings, then the relay's `allowed_users`.
- **Chats the relay doesn't claim** still go to OpenClaw. With no model configured, OpenClaw answers them with its own "No model is configured" notice, so limit OpenClaw's channel access to the chats you relay.

**Build your own feeder.** Any front end that serves the [feeder contract](docs/feeder-contract.md) can feed the relay, with no change to the channel.

## Requirements

- Core `hermitd` 1.4.58 or newer.
- OpenClaw 2026.12.1 or newer, in its own container or installed on the agent's host, with the chat platform configured there.

## Set up

<details>
<summary>Prefer a coding assistant? Send it a prompt</summary>

Open Claude Code, Codex or another coding assistant on the machine that runs OpenClaw and send:

```text
Connect a hermitd agent to my chats through OpenClaw by following https://github.com/gtapps/hermitd/blob/main/plugins/hermitd-relay/docs/setup.md. First ask me which folder the agent lives in, which chats it should answer, which platform user ids may reach it and answer permission prompts, which chat gets permission prompts, and whether the relay will be the agent's primary channel. Check whether an OpenClaw Gateway already runs on this host or in a container and use it; if it runs on the host, keep listenHost at 127.0.0.1. Create the shared secret, install and configure the OpenClaw plugin, then stop and tell me when the Gateway needs a restart or something needs my approval. Write the relay config in the agent's relay state folder, add the send wrapper if the relay is the primary channel, and hand me /hermitd:channel-setup with the values to type myself. If I want an ACP front end instead, follow the guide's ACP section. Finish by running status.ts and showing me the result.
```

</details>

Or follow the [setup guide](docs/setup.md) by hand. `bun <plugin folder>/status.ts` checks every feeder, including the OpenClaw version and the plugin's self-check.

## After an OpenClaw upgrade

Run `status.ts` again. If the OpenClaw plugin's self-check fails, it keeps claiming your chats and the relay alerts you once through the agent's channel. The exception is a failed `before_dispatch` check: then OpenClaw answers those chats itself until you disable the channel there or roll back ([details](docs/setup.md#4-check-it)).
