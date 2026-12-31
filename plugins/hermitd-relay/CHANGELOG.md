# Changelog

## [0.0.13] - 2026-12-31

### Added

- Live task list in ACP chats such as T3 Code: the agent's new `update_plan` tool shows what waits for you, what runs and what is done, and replaces the list in place. In T3 Code on web or desktop, turn on **Agent tasks** in the thread details card.

## [0.0.12] - 2026-12-30

### Fixed

- T3 Code refusing `/clear`, access-mode and workspace changes in an idle chat because of background work that was not running. The ACP adapter now stays connected with an empty update every minute, for up to four hours after the last activity. T3's `/clear` starts a new conversation there. Send `!clear` to clear the agent's context
- An answer in progress being lost when someone wrote again in T3 Code. It now arrives as its own message with a quote of the message it answers. Stop still cancels it, along with every earlier message it replaced
- The first of two quick messages being lost right after T3 Code reconnected. The agent now gets both

### Upgrade Instructions

**Operator action required:** update and restart the relay and ACP adapter together.

No `config.json` changes required.

## [0.0.11] - 2026-12-30

### Added

- A script can answer a message whose turn is already over (`HERMIT_LATE=1`): the relay delivers it like a late reply, or keeps it for the next message in that chat.

### Fixed

- Script notices no longer finish an open ACP prompt before its answer arrives.

## [0.0.10] - 2026-12-28

### Changed

- Declares its permission relay to core, so a step asked for in a relay chat keeps its permission prompt open for 60 seconds

## [0.0.9] - 2026-12-24

### Added

- Letting someone write, or removing them, by asking the agent in chat. A named admin asks in the home or maintainer chat, and the agent says who was added and where they can write. See [Let someone write](README.md#let-someone-write)
- Alert to the operator when a chat in `permission_chats` is missing from its feeder's `claiming` list, so answers there would not count. See [setup](docs/setup.md#4-check-it)

### Changed

- Hooks use the environment of the session they run in and no longer read the project's `.env` files or `bunfig.toml` themselves
- `allowed_users` changes apply without a restart, for the top-level list and each feeder's own. A broken `config.json` keeps the last good list
- Text permission answers count only in a chat listed in `permission_chats`, with the exact same id. Answers from any other chat stop counting and reach the agent as ordinary messages. Everyone allowed to write in a permission chat can approve. See [setup](docs/setup.md#3-configure-the-relay-channel)
- T3 Code 0.1.17 keeps the ACP adapter's port in use and blocks access-mode and workspace changes for up to four hours after the last exchange, so late results can arrive. Use `--late-results=hold` to opt out and receive late results on your next message

### Fixed

- Late results waiting for your next prompt after two idle minutes in T3 Code
- First menu command after an ACP client such as T3 Code opens or reconnects a chat reaching the agent as plain text
- Relay stopping when an operator alert could not be started, and sending an alert twice when delivery was slow

### Upgrade Instructions

**Operator action required:** each id in `permission_chats` must equal the chat's inbound id exactly, and someone in `allowed_users` must be able to write there. Otherwise prompts can only be answered at the terminal or in the Claude app. Compare with `claiming` in `relay_status`. See [setup](docs/setup.md#3-configure-the-relay-channel)

**Operator action required:** update the ACP adapter together with the relay. Point your ACP client at the updated `acp/hermit-acp.mjs` and restart the adapter.

**Operator action required:** Only if you put `RELAY_STATE_DIR` in the project `.env` for sessions you open yourself with `claude`: set it in the shell that runs `claude` instead, or the relay does not tell ACP clients that a turn ended. An agent started with hermitd needs no change.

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
