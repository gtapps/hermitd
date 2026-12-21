# hermitd-relay

Talk to your agent from any chat platform OpenClaw connects, or from an ACP front end. OpenClaw carries the messages; your agent answers in its usual session. No per-platform code and no OpenClaw model.

Use it where no native channel exists. For Discord or Telegram, a native channel is simpler.

**Relay or connector?** `hermitd-relay` is a channel for chat platforms and ACP front ends, and it carries the admin path and permission prompts. [`hermitd-connector`](../hermitd-connector/README.md) is for people reaching the agent from their own AI app, often by voice, as plain members by default with no permission prompts.

## How it works

- **Relay channel** (`server.ts`): a platform-neutral Claude Code channel. It pulls messages from feeders over the [feeder contract](docs/feeder-contract.md), gates senders and relays permission prompts.
- **Feeders**: the OpenClaw plugin (`openclaw/`) and the ACP adapter (`acp/`). Any front end that serves the contract can be one. A feeder with a command menu also gets the agent's skills.
- **Sender gates**: OpenClaw's channel access, then the relay's `allowed_users`.
- **Unclaimed chats** go to OpenClaw, which answers "No model is configured". Limit OpenClaw's channel access to the chats you relay.

## Requirements

- Core `hermitd`, set up and running, at the [`required_core_version`](.claude-plugin/hermit-meta.json) or newer.
- A front end: OpenClaw 2026.12.1 or newer, in a container or on the agent's host, or an [ACP front end](docs/setup.md#acp-front-ends).

## Set up

<details>
<summary>Prefer a coding assistant? Send it a prompt</summary>

On the machine that runs OpenClaw, open Claude Code, Codex or another coding assistant and send:

```text
Connect a hermitd agent to my chats by following https://github.com/gtapps/hermitd/blob/main/plugins/hermitd-relay/docs/setup.md. First ask me which folder the agent lives in, which chats it answers, which user ids may reach it, which chat gets permission prompts, and whether the relay is its primary channel. Use the OpenClaw Gateway already on this host or in a container; on the host, keep listenHost at 127.0.0.1. Stop and tell me when the Gateway needs a restart or something needs my approval. Hand me /hermitd:channel-setup with the values to type myself. For an ACP front end, follow the guide's ACP section. Finish by running status.ts.
```

</details>

Or follow the [setup guide](docs/setup.md). `bun <plugin folder>/status.ts` checks every feeder.

**After an OpenClaw upgrade**, run `status.ts` again. If the self-check fails, the relay alerts you once ([details](docs/setup.md#4-check-it)).
