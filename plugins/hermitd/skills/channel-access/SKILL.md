---
name: channel-access
description: Manage chat access. Let someone talk in a chat, remove them, see who can talk here, open a chat to everyone, turn a chat off, or remove someone who is no longer an approver. Also for chat requests, even queued mid-turn. Writes are approval-gated, so a channel plugin's access rule does not cover it.
---

# Channel access

## Commands
- `channel-show`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" show`
- `channel-group-allow`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" group-allow`
- `channel-group-remove`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" group-remove`
- `channel-unpair`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" unpair`
- `settings-edit`: `.hermit/bin/hermitd-run settings-edit "<hermit_state_dir>/config.json"`

## Step 0 — Channel reply

When the turn starts with a `<channel source="...">` envelope, use that channel's reply tool for questions and results. Never call AskUserQuestion on a channel turn.

## Handle the request

1. Resolve the configured channel key and chat ID. Use the current chat unless the requester names another. Resolve people and chat names to known IDs from the request or channel context. Ask through the reply tool if a name is ambiguous. Quote IDs as literal shell arguments. For a request to enrol a new chat, invoke `/hermitd:hermit-settings` with `channels` and use its group enrolment questionnaire. People on the `connector` channel are paired and removed on the host with `hermitd connector pair <code>` and `hermitd connector revoke <id>`, run from the agent's folder, not here (from another folder, put the agent's registered name after `connector`): tell the requester that and change nothing.
2. Run `channel-show` with `<channel> [chat]` to see the approvers and enrolments. Include the chat for sender changes or removal. Use the returned `chat_id` for the parent when a Discord thread resolves to its parent. Reply with the relevant access for read-only requests.
3. For a change, run one of these commands in a single Bash call, with every path and ID written out literally and no shell variables. A Bash description uses the names and action in plain words, for example “Let Joana talk in #geral (asked by Hugo)”. Use the requester's display name from the message when available. The command runs directly or raises a native approval. Relay the outcome.
   - Change senders with `channel-group-allow <channel> <chat> --add <id1,id2>`, `--remove <id1,id2>`, or `--open`.
   - Stop listening in a chat with `channel-group-remove <channel> <chat>`.
   - Remove a paired approver with `channel-unpair <channel> <sender>`. Pairing a new approver belongs at the terminal.
   - For an addition, read `channels.<channel>.allowed_users` with `settings-edit get`. If it exists and lacks a requested sender, explain before the approval that the first entry is the operator, with control commands, when `operators` is absent. Add only the missing IDs by chaining `&& settings-edit append channels.<channel>.allowed_users '<JSON string ID>'` for each with the same Bash call. An empty list makes the first appended entry primary without `operators`. When the chat is already open and only the agent list blocks the sender, use just the append commands. Preserve the list on chat removal, sender removal, open, and unpair.
4. Relay the result in channel voice. If team policy refuses the step for the requesting member, follow the tool's instructions to send one approval question to the admin chat. A DM-paired approver's reply there starts the native approval. Respect a denial and leave the files alone.

With `last_sender`, offer to open the chat to everyone or turn the chat off. With `passive_chat` or `chat_open`, explain the current sender policy. With `last_approver`, say that channel approvals stop until someone pairs at the terminal. With `primary_operator`, say that unpairing leaves their operator role intact.

A `note` in a result, or `no_access_file` or `access_format_unsupported` on a channel other than `connector`, means the channel's own plugin decides who gets in and these commands cannot change that. For an addition, still make the applicable append-only `allowed_users` change through its approval. Then read the `guide` (without one, the installed plugin's README and skills) and check the plugin's own list in `state_dir` when the guide says where it is and you can read it. Say the person can write only when that list includes them and any restart the guide asks for has happened since. Otherwise say what is done, what is left, in which file or place, and any restart. For a removal, check both lists the same way: someone on the plugin's list whom `allowed_users` does not keep out can still write until that same step removes them. Always use the commands above for writes. Never Edit or Write a channel file.
