# Changelog

## [Unreleased]

### Changed

- Text permission answers count only in a chat listed in `permission_chats`, with the exact same id. Elsewhere they are ordinary messages. Everyone allowed to write in a permission chat can approve. See [setup](docs/setup.md#3-configure-the-relay-channel)

### Upgrade Instructions

1. Check that every permission chat can still answer. Read `permission_chats` and `feeders` in `config.json` in the relay's state folder (the channel's `state_dir`, else `.claude.local/channels/relay/`). Get each feeder's status with the `relay_status` tool, or by running `status.ts` from the installed plugin with `RELAY_STATE_DIR` set to that folder. For each permission chat on a feeder whose status has a `claiming` list, look for the identical id in that list. Tell the operator, in their language, about each one that is missing: prompts sent there can no longer be answered there, and until it is fixed they answer at the terminal or in the Claude app. Give the matching id from `claiming` if the difference is only spelling. If the room is bound to an ACP session, point to [native ACP permissions](docs/setup.md#native-acp-permissions) or a chat that is not bound. If `permission_chats` is empty, say that no chat can answer text prompts. If a feeder cannot be reached, say that its chats were not checked. Do not edit the relay's `config.json`.

## [0.0.8] - 2026-12-21

### Added

- The agent's skills in command menus, after its chat commands. An ACP client such as T3 sends a picked skill as typed `/name` text. See [feeder contract](docs/feeder-contract.md#command-menus-optional)

### Fixed

- Clearer guidance for sending verified background results with `send_message` after a follow-up interrupts the original turn

### Upgrade Instructions

**Operator action required:** update the relay and ACP adapter together. An older ACP adapter sends a picked skill as a chat command, which the agent does not know.

No `config.json` changes required.

## [0.0.7] - 2026-12-21

### Added

- Independent conversation updates through `send_message`, with offline queuing and `withdraw_message` for pending updates. See [setup](docs/setup.md#independent-conversation-messages)

### Upgrade Instructions

**Operator action required:** update and restart the relay and ACP adapter together.

No `config.json` changes required.

## [0.0.6] - 2026-12-19

### Added

- Optional `final: true` on a targeted text `reply` to finish an ACP acknowledgment and send one result later, even during a follow-up

### Fixed

- Named ACP v2 agents can start a chat in T3 Code and keep their distinct labels on reconnect
- Clearer delivery receipts for cancelled prompts

### Upgrade Instructions

**Operator action required:** update and restart the relay and ACP adapter together.

No `config.json` changes required.

## [0.0.5] - 2026-12-19

### Added

- ACP v2 negotiation, session listing, close and resume, resource links, keyed prompt retries and withdrawal of pending permission requests

### Changed

- Immediate late results in connected ACP v2 conversations by default. `--late-results=hold` keeps them for the next message
- A late `reply` refused with `result_conflict` says its text was not saved

## [0.0.4] - 2026-12-19

### Added

- ACP sessions support an agent name with `--name`, a command menu and optional wake turns for notices.

### Changed

- A direct command result closes the matching ACP turn immediately.
- Script alerts use `"send_script": "plugin:send.ts"` instead of a project wrapper; requires core 1.4.63

### Upgrade Instructions

**Operator action required:** set `"send_script": "plugin:send.ts"` on each agent's relay channel for direct command results. Preserve any project wrapper that already calls the relay sender.

## [0.0.3] - 2026-12-18

### Added

- Delayed `reply` text can wait for the next prompt in the original ACP conversation.
- Optional native ACP permission prompts delegate decisions to the client policy through `native_permission_user`.

### Changed

- ACP replies with an explicit `reply_to` return `stale_reply` instead of using `--out-route` after the targeted prompt closes.
- Late results wait for the next message by default. `--late-results=out-route` sends them through the declared `--out-route` when no prompt is open.
- `native_permission_user` turns off text permission prompts and typed answers for that feeder.

### Fixed

- ACP replies targeting an older prompt can no longer end a newer turn.
- ACP chat commands can reach the agent through wrappers with the opt-in adapter arguments `--command-envelope` and `--command-preamble`.

### Upgrade Instructions

**Operator action required:** update and restart the relay and ACP adapter together. For immediate late results in a bound chat, add `--late-results=out-route`.

## [0.0.2] - 2026-12-17

### Fixed

- ACP prompts waiting for a listening port no longer time out as completed before the adapter can serve them.
- ACP clients can resume conversations after an adapter restart because `session/load` returns an empty object.

### Upgrade Instructions

No action required.

**Operator action required:** restart the ACP adapter (`acp/hermit-acp.mjs`), for example by restarting the Gateway that launches it, so it loads the fixes.

No `config.json` changes required.

## [0.0.1] - 2026-12-14

### Added

- Front-end-neutral relay channel: pulls chats from feeders over an HTTP contract, gates senders (per feeder when configured), relays permission prompts with configurable words, and offers `reply`, `edit_message`, `react`, `download_attachment` and `relay_status`
- OpenClaw plugin feeder: claims allowlisted conversations so OpenClaw does not answer them while its dispatch hook is accepted, sends through a loopback Gateway client, and checks at load that the OpenClaw version and the SDK pieces it uses are present
- ACP adapter feeder for chats bound to an ACP agent, with image input, end of turn from the Stop hook, and an out-route for files and messages outside a turn
- Operator alert through the agent's channel when a reachable feeder fails its self-check or its config.json is invalid, and `status.ts` for a terminal check; a feeder that cannot be reached raises no alert
- `send.ts` send script, so script alerts reach the operator when the relay is the agent's channel
