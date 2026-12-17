# Changelog

## [Unreleased]

### Fixed

- ACP prompts waiting for a listening port no longer time out as completed before the adapter can serve them.
- ACP clients can resume conversations after an adapter restart because `session/load` returns an empty object.

## [0.0.1] - 2026-12-14

### Added

- Front-end-neutral relay channel: pulls chats from feeders over an HTTP contract, gates senders (per feeder when configured), relays permission prompts with configurable words, and offers `reply`, `edit_message`, `react`, `download_attachment` and `relay_status`
- OpenClaw plugin feeder: claims allowlisted conversations so OpenClaw does not answer them while its dispatch hook is accepted, sends through a loopback Gateway client, and checks at load that the OpenClaw version and the SDK pieces it uses are present
- ACP adapter feeder for chats bound to an ACP agent, with image input, end of turn from the Stop hook, and an out-route for files and messages outside a turn
- Operator alert through the agent's channel when a reachable feeder fails its self-check or its config.json is invalid, and `status.ts` for a terminal check; a feeder that cannot be reached raises no alert
- `send.ts` send script, so script alerts reach the operator when the relay is the agent's channel
