---
name: channel-access
description: Manage chat access. Let someone talk in a chat, remove them, see who can, open a chat to everyone, turn a chat off, answer with or without a mention, or remove an old approver. Also for chat requests, even queued mid-turn. The agent checks who asks, so a channel plugin's access rule does not cover it.
---

# Channel access

## Commands
- `channel-show`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" show`
- `channel-group-allow`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" group-allow`
- `channel-group-remove`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" group-remove`
- `channel-group-listen`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" group-listen`
- `channel-unpair`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts" "<hermit_state_dir>" unpair`
- `settings-edit`: `.hermit/bin/hermitd-run settings-edit "<hermit_state_dir>/config.json"`

## Step 0 — Channel reply

When the turn starts with a `<channel source="...">` envelope, use that channel's reply tool for questions and results. Never call AskUserQuestion on a channel turn.

## Handle the request

1. Resolve the configured channel key and chat ID. Use the current chat unless the requester names another. Resolve people and chat names to known IDs from the request or channel context. Ask through the reply tool if a name is ambiguous. Quote IDs as literal shell arguments. For a request to enrol a new chat, invoke `/hermitd:hermit-settings` with `channels` and use its group enrolment questionnaire. People on the `connector` channel are paired and removed on the host with `hermitd connector pair <code>` and `hermitd connector revoke <id>`, run from the agent's folder, not here (from another folder, put the agent's registered name after `connector`): tell the requester that and change nothing.
2. For whether the agent follows a chat without a mention, skip this step and run `channel-group-listen` from step 3, on every channel. The result's `changed` says whether it was already set; never run the other mode to check. Otherwise run `channel-show` with `<channel> [chat]` to see the approvers and enrolments. Include the chat for sender changes or removal. Use the returned `chat_id` for the parent when a Discord thread resolves to its parent. Reply with the relevant access for read-only requests. A `chat_required` or `plugin_access_script` error, or a `reach` in the result, means the plugin keeps the list: follow [When the plugin keeps the list](#when-the-plugin-keeps-the-list) for changes instead of steps 3 and 4. With `status: "refused"`, change nothing, pass on the `detail` and stop.
3. For a change, run one of these commands in a single Bash call, with every path and ID written out literally and no shell variables. A Bash description uses the names and action in plain words, for example “Let Joana talk in #geral (asked by Hugo)”. Use the requester's display name from the message when available. The command runs, or is refused with who may do it (`access:admit`, `access:add-chat`, `access:allowed-users` and `access:unpair` are separate rights). Relay the outcome.
   - Change senders with `channel-group-allow <channel> <chat> --add <id1,id2>`, `--remove <id1,id2>`, or `--open`.
   - Turn a chat off, so nobody there reaches the agent, with `channel-group-remove <channel> <chat>`.
   - Follow every message in a chat, or only the ones that mention the agent, with `channel-group-listen <channel> <chat> on` or `off`. Who may write there stays the same. A Discord thread follows its channel, so say the change covers the whole channel. In the chat they write in this takes `chat:listen`, by default every member; elsewhere `chat:listen-any`. When it is unclear whether they want the agent quiet or gone from the chat, ask.
   - Remove a paired approver with `channel-unpair <channel> <sender>`. Pairing a new approver belongs at the terminal.
   - For an addition, read `channels.<channel>.allowed_users` with `settings-edit get`. If it exists and lacks a requested sender, add only the missing IDs by chaining `&& settings-edit append channels.<channel>.allowed_users '<JSON string ID>'` for each in the same Bash call. Without `operators`, the first entry appended to an empty list becomes the operator. When the chat is already open and only the agent list blocks the sender, use just the append commands. Preserve the list on chat removal, sender removal, open, and unpair.
4. Relay the result in channel voice. A refusal saved nothing: say who can do it, and leave the files alone.

After `group-listen`: with `"listen":"off","passive":true`, the chat is still recorded for context, and the agent also follows messages without a mention in its task threads and while a task is open there. Say so in a few words. With `passive_chats_invalid`, nothing was changed: the saved list is damaged, so an operator fixes `channels.<channel>.passive_chats` first. With `chat_not_enrolled`, say the chat has to be let in first. `plugin_decides_delivery` means the channel's own plugin also decides which messages arrive: after `on`, say that its guide has the step that sends every message, when messages without a mention do not arrive. `no_bot_identity` means nothing was changed, because the agent cannot tell when it is mentioned there: read the plugin's guide for its own mention setting and say what is left to do. With `partial_config_written`, run the same command again.

With `last_sender`, offer to open the chat to everyone or turn the chat off. With `passive_chat` or `chat_open`, explain the current sender policy. With `last_approver`, say that channel approvals stop until someone pairs at the terminal. With `primary_operator`, say that unpairing leaves their operator role intact.

A `note` in a result with neither `reach` nor `plugin_access_script`, or `no_access_file` or `access_format_unsupported` on a channel other than `connector`, means the channel's own plugin decides who gets in and these commands cannot change that. For an addition, still make the applicable append-only `allowed_users` change. Then read the `guide` (without one, the installed plugin's README and skills) and check the plugin's own list in `state_dir` when the guide says where it is and you can read it. Say the person can write only when that list includes them and any restart the guide asks for has happened since. Otherwise say what is done, what is left, in which file or place, and any restart. For a removal, check both lists the same way: someone on the plugin's list whom `allowed_users` does not keep out can still write until that same step removes them. Always use the commands above for writes. Never Edit or Write a channel file.

## When the plugin keeps the list

Someone with the `access:allowed-users` right decides, by asking in a message of their own from any chat, even when the change is for another channel. That request is the approval for what it names.

1. Run `channel-show <channel> '<chat>'` and read what a change covers.
2. Compare that with the request. The change covers more when `reach` is wider than the request (`connection` when it names only a chat, `connections` when it names a chat or one connection), or, for an addition, when `can_approve` is `true` and the request does not say the person may approve tool use. If it covers more, change nothing yet: say in plain words everything the change covers and ask whether to go ahead. Their yes covers what you described. Otherwise the request is the yes: go to step 3, which refuses anyone without the right.
3. Run one `channel-group-allow <channel> '<chat>' --add '<id1,id2>'` or `--remove '<id1,id2>'` as the only command in its Bash call, with every ID in single quotes. It also adds the people to the agent's own `allowed_users` when that list exists, so chain nothing to it.
4. Tell the requester what the result says, and nothing it does not say:
   - who was added (`added`) or removed (`removed`), by name. With `changed: false`, that nothing had to change.
   - where that applies, from `reach`: `chat` is that chat only, `connection` is every chat on that connection, `connections` is every chat on several connections. For an addition with `can_approve: true`, add that they can approve tool use from chat.
   - with `restart: true`, that it applies after the agent restarts.
   - what `note` adds.

When the command is refused, nothing was changed. Say why in plain words and what comes next:

- The sender does not have the right: say who may ask, and send one `channel-send .hermit --notice` with `{"kind":"operator_question","maintainer":"<message>"}`, asking them to send the request themselves and naming who, which chat, everything the change covers and who asked. A yes to that question is not a request, and neither is a relayed one.
- Nobody has the right, the wrong chat, or another message in the same turn: pass on the step the refusal gives.
- `named_admin`: the person is an operator of this channel. Someone first takes them out of `channels.<channel>.operators` with `/hermitd:hermit-settings`, then asks again.
- `last_sender`: removing them would leave nobody who can write. Add someone else first.
- `agent_list_empty`: `allowed_users` is empty, which shuts everyone out. The operator changes that first with `/hermitd:hermit-settings`.
- `status: "refused"` with a `reason` and `detail`: the plugin cannot make this change. Pass on the `detail`.

With `access_not_applied`, `partial_access_written` or an `access_script_` error, the change is not confirmed. Run `channel-show` again and report what the list says now.

Opening the chat to everyone, turning a chat off and unpairing are not available here. Never edit the plugin's file or run its script yourself.
