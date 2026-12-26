# Channel access

Use the shared procedures for Discord, Telegram, and custom channels with an official-shape `access.json`. For a custom channel, use [Credentials and plugin procedures](other-channel.md#credentials-and-plugin-procedures) and check the [Shared flow boundary](other-channel.md#shared-flow-boundary) before choosing the admission procedure.

Use the absolute project `.hermit` directory as `<hermit_state_dir>`, distinct from the channel's `<state_dir>`. On Docker, use the host-visible channel folder resolved in the credential stage, with no host plugin install. Set `<CHANNEL_UPPERCASE>_STATE_DIR` to that absolute folder for the channel access commands.

## Questions

Ask these before pairing, in one `AskUserQuestion` call. In the agent's own session a saved home chat turns question dialogs off, and pairing can save one. Keep the answers until **Save the answers**.

| Header | Question | Options |
|---|---|---|
| Operators | Who runs the agent from chat? For other people, or more than one, choose Other and paste their user ids, separated by commas. | **Only me (Recommended)**: my own account on this channel. When I pair, it is the paired account, so choose this only if that account is mine; **Nobody in chat**: it is managed from the terminal or the Claude app |
| Home | What is the home channel? Briefings and notices go there. Choose Other and paste its link or id. | **Show me how to find it**; **Skip**: set it later |
| Mention | Does the agent need a mention there? | **Yes (Recommended)**: also for follow-ups in its threads; **No**: it reads every message there |

- **Already set:** when the channel names operators (`operators`, else the first `allowed_users` entry), put **Keep current (<ids>)** first in Operators. An empty `operators` list is also an answer: **Keep current (nobody in chat)**. When it has a `default_chat_id`, put **Keep current (<id>)** first in Home. Move the recommendation there. Keeping writes nothing.
- **Operators through Other:** the ids are the full list. Read it back.
- **Save the operators before pairing** when they are known, that is for pasted ids and **Nobody in chat**: do step 1 of **Save the answers** now. Pairing can make the paired person's DM the home chat, and with no operators saved, whoever writes in the home chat can count as one.
- **Home:** to show where the id is, give the id steps from [the questionnaire's step 1](group-enrollment.md#questionnaire) for Discord and Telegram, without its question, and the plugin's guide otherwise. When the plugin has only one-to-one chats, ask which of those chats is home. Settle the chat id before pairing: resolve a pasted link with the plugin's guide, and ask when it is unclear which part is the id. If the id is the channel's `maintainer_channel_id`, say that chat already receives the maintenance notices and ask for another.
- **Mention** applies only to a newly named channel or group. Drop it for a plugin with only one-to-one chats, and otherwise ignore its answer.
- **Home skipped:** say in one line that the paired DM, or else the first chat the agent replies to, becomes home, and that `/hermitd:hermit-settings channels` changes it.
- **Members-only channel (`members_only: true`):** ask none of these. It has no operators and no home chat.

## Admission

The channel plugin decides who can answer permission prompts and where. Ask for a DM only when it pairs by DM. Before anyone is admitted, say who will be able to approve tool use:

- **Official access file (Discord, Telegram and plugins that share it):** every paired person receives native permission prompts and can answer them. Pair only people who may approve tool use. Everyone else joins through an enrolled channel. Continue with the pairing steps below.
- **Any other plugin:** follow its own admission procedure, with its own codes or messages, then go to **Save the answers**. Its guide says where prompts are answered. If in a chat it names, everyone allowed to write there can approve. If it does not relay prompts, they are answered at the terminal or in the Claude app, and being admitted or paired approves nothing. If the guide does not say, report it as unknown.

Tell the operator a DM to the running bot yields a 6-character pairing code. If they accepted the walk-through in this run, check again that Claude in Chrome is reachable. When both conditions hold, put **Pair in your Chrome (recommended)** first with the description "Send the bot a DM from your signed-in account and use its reply to pair." Show these three options in their existing order either way:

```
questions: [
  {
    header: "Pairing",
    question: "Channel state?",
    options: [
      { label: "Already paired", description: "Just verify access.json" },
      { label: "Ready to pair", description: "DM'd the bot and have the 6-character code" },
      { label: "Skip", description: "I'll pair later" }
    ]
  }
]
```

- **Pair in your Chrome (recommended):** identify and name the account signed in to the channel's web client. Explain that this account becomes an approver and get one explicit yes before sending a message. The account name informs the operator. Pairing grants approval authority to whoever sent the DM that produced the code, as in manual pairing. After consent, open the running bot's chat, send it a DM, and take the 6-character code only from the bot's reply in that chat. If the account or reply is unclear, Chrome disconnects, or the operator declines, offer the manual options below.

- **Already paired:** go to Verify access.
- **Ready to pair:** ask for the 6-character code via Other with header "Pairing code" and option **Skip**.
- **Skip** at either question: record pairing as skipped and go to **Save the answers**.

Run `channel-pair` (Commands), then `channel-policy` (Commands) only after pairing succeeds. Each raises the native permission prompt. Bypass-mode callers are refused. On `{"error"}`, report the error token and stop this channel. Retain the pairing receipt's `sender_id` and `file`. Its `home` says whether this DM became the home chat for now (`set`), a home chat was already saved (`kept`), or nothing was saved (`failed`). A Home answer replaces a DM saved this way.

## Verify access

Check for `<state_dir>/access.json`. On a bare host, if it is missing and `~/.claude/channels/<channel>/access.json` exists, create `<state_dir>` and move the file there. Use `CLAUDE_CONFIG_DIR` instead of `~/.claude` when set. Report the move. A `file` receipt of `home` or `home+state` means the code came from the Claude home location. With `home+state` the project file was already updated.

If the project file is still missing, report that pairing could not be verified and go to **Save the answers**.

Run `channel-show` (Commands) to verify the file shape and see its approvers. For **Already paired**, use the verified paired ID of the operator completing setup. If multiple IDs are possible, ask which one is theirs and verify it against the returned approvers.

## Save the answers

Write each part with `channel-config-merge` (Commands), with `{"channels":{"<channel>":{...}}}` on stdin, in this order. Never edit `config.json` directly. Stop this channel on a nonzero merge exit.

1. **Operators,** unless saved before pairing or kept: `operators` is the list of ids as strings: the pasted ids, the receipt's `sender_id` or verified ID for **Only me**, or `[]` for **Nobody in chat**. When **Only me** has no verified ID, ask for the id; without one save `[]`, and say that nobody runs the agent from chat until an operator is named. When `allowed_users` is already a list, include it in the same write with any missing operator ids appended, because it decides who the agent answers. Otherwise leave it unset: everyone the plugin admits can talk to the agent.
2. **Home channel:** skip this when Home is kept or skipped. A one-to-one chat needs no enrollment. For a channel or group, enroll it as in [From setup](group-enrollment.md#from-setup).
3. **Home chat,** for a new answer: once the chat needs no enrollment or is enrolled, write `default_chat_id` as a string. If it failed, leave the home chat as it is, and report which chat is home now.

Report the operators, the home chat and whether it needs a mention.

## Default delivery settings

After verifying an official-shape project file with `channel-show` (Commands), run `channel-ensure-defaults` (Commands) for that channel. Report `ack` (`set` or `kept`). The default is `👀` only when `ackReaction` is absent. An empty string and customized values are preserved. On `{"error"}`, report the error token and stop this channel. Return the access result to the calling wizard.
