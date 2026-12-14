# Changelog

## [Unreleased]

### Added

- Front-end-neutral relay channel: pulls chats from feeders over an HTTP contract, gates senders (per feeder when configured), relays permission prompts with configurable words, and offers `reply`, `edit_message`, `react`, `download_attachment` and `relay_status`
- OpenClaw plugin feeder: claims allowlisted conversations so OpenClaw never answers them, sends through a loopback Gateway client, and self-checks the OpenClaw version and SDK pieces at load
- ACP adapter feeder for chats bound to an ACP agent, with image input, end of turn from the Stop hook, and an out-route for files and messages outside a turn
- Operator alert through the agent's channel when a feeder fails its self-check, and `status.ts` for a terminal check
- `send.ts` send script, so script alerts reach the operator when the relay is the agent's channel
