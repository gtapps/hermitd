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

## Let someone write

Ask the agent in chat, for example "let Bob write to you here". It adds the person's platform user ID to the relay's list, the change applies at once, and the agent says who was added and where they can write. Removing someone works the same way.

- **Who can ask:** someone with the `access:allowed-users` right, by default an operator of a channel, from any chat, in a message of their own. Name operators with `channels.relay.operators`. An operator of another channel, such as Discord, can also ask from there. Anyone else is refused, and the agent says who may ask.
- **OpenClaw:** also allow the person in the channel's access settings, and check that the chat is in the plugin's `conversations`.
- **How far it goes:** the list covers every chat on that feeder. If the feeder has no `allowed_users` of its own, it uses the top-level list, which covers every such feeder.
- **By hand:** edit `allowed_users` in `config.json`, in the relay state folder (`.claude.local/channels/relay/` in the agent's project unless the channel sets `state_dir`), and add the person to `channels.relay.allowed_users` if that list exists. The relay follows sender lists while it runs. If the file cannot be read, it keeps the last good list. Other settings need a restart.

On an ACP feeder every sender has the ID `acp`. The front end decides who can write, so there are no individual IDs to add to the feeder's `allowed_users`. The relay recognizes an ACP feeder from its running adapter, so it cannot refuse a removal for that reason while the adapter is down.

Who runs the agent is a separate choice. Adding `acp` to `channels.relay.operators` gives everyone who writes through ACP on that channel operator rights across all conversations. See [ACP setup](docs/setup.md#acp-front-ends) before changing the list.

Being on the list does not by itself let anyone approve tool use. A text answer to a permission prompt counts only in the chats listed in `permission_chats`, and everyone on the list who can write in one of those chats can approve there. An ACP feeder with [native permissions](docs/setup.md#native-acp-permissions) answers in its front end instead.
