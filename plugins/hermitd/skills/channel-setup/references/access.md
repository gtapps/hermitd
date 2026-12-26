# Channel access

Use the shared procedures for Discord, Telegram, and custom channels with an official-shape `access.json`. For a custom channel, use [Credentials and plugin procedures](other-channel.md#credentials-and-plugin-procedures) and check the [Shared flow boundary](other-channel.md#shared-flow-boundary) before choosing the admission procedure.

Use the absolute project `.hermit` directory as `<hermit_state_dir>`, distinct from the channel's `<state_dir>`. On Docker, use the host-visible channel folder resolved in the credential stage, with no host plugin install. Set `<CHANNEL_UPPERCASE>_STATE_DIR` to that absolute folder for the channel access commands.

## Questions

Read the plugin's guide first: how people are admitted, what their user ids look like and where to find them. Run `channel-show` (Commands) when the plugin has an access list. Ask these before anyone is admitted, in one `AskUserQuestion` call. In the agent's own session a saved home chat turns question dialogs off, and pairing can save one.

| Header | Question | Options |
|---|---|---|
| Operators | Who runs the agent from chat? Choose Other to paste user ids, separated by commas. | A shortcut when there is one (below); **Nobody in chat**: it is managed from the terminal or the Claude app; **Show me how to find the ids** |
| Home | What is the home channel? Briefings and notices go there. Choose Other and paste its link or id. | **Show me how to find it**; **Skip**: set it later |
| Mention | Does the agent need a mention there? | **Yes (Recommended)**: also for follow-ups in its threads; **No**: it reads every message there |

- **Operator shortcuts,** at most two so the question keeps four options: when the plugin lists people it already admits, **Account `<id>`** for each, with none recommended, since any of them may be someone else. Otherwise, when the guide says it pairs people, **The account I pair next (Recommended)**. With neither, or more than two people listed, show no shortcut.
- **Pasted ids** are the full list. Keep each one exactly as the plugin sends it, never derive one from a name, and read the list back.
- **Already set:** when the channel names operators (`operators`, else the first `allowed_users` entry), **Keep current (<ids>)** replaces the shortcuts, first and recommended. An empty `operators` list is also an answer: **Keep current (nobody in chat)**. When it has a `default_chat_id`, put **Keep current (<id>)** first in Home, recommended. Keeping writes nothing.
- **Save the operators before anyone is admitted,** with step 1 of **Save the answers**, unless the answer is the account paired next. Pairing can make the paired person's DM the home chat, and with no operators saved, whoever writes in the home chat can count as one.
- **Home:** to show where the id is, give the id steps from [the questionnaire's step 1](group-enrollment.md#questionnaire) for Discord and Telegram, without its question, and the plugin's guide otherwise. When the plugin has only one-to-one chats, ask which of those chats is home. Settle the chat id before pairing: resolve a pasted link with the plugin's guide, and ask when it is unclear which part is the id. If the id is the channel's `maintainer_channel_id`, say that chat already receives the maintenance notices and ask for another.
- **Mention:** use this answer only when a new channel or group is enrolled. Leave the question out for a plugin with only one-to-one chats.
- **Home skipped:** say in one line that the paired DM, or else the first chat the agent replies to, becomes home, and that `/hermitd:hermit-settings channels` changes it.
- **Members-only channel (`members_only: true`):** ask none of these. It has no operators and no home chat.

## Admission

The channel plugin decides who can answer permission prompts and where. Take both from its guide, because an access file or a pairing step alone shows neither. Before anyone is admitted, say who will be able to approve tool use:

- **Discord and Telegram:** people pair by DM. Every paired person receives native permission prompts there and can answer them, so pair only people who may approve tool use. Everyone else joins through an enrolled channel. Continue with the pairing steps below.
- **Any other plugin:** follow its own admission procedure, and ask for a DM only when that procedure uses one. Use the pairing steps below only when the guide describes the same DM code and `channel-show` recognizes its access file. Prompts may be answered in a chat the guide names, where everyone allowed to write can approve, or, without a relay, only at the terminal or in the Claude app. If the guide does not say, report it as unknown. Then go to **Save the answers**.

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

Run `channel-show` (Commands) to verify the file shape and see its approvers.

## Save the answers

Write each part with `channel-config-merge` (Commands), with `{"channels":{"<channel>":{...}}}` on stdin, in this order. Never edit `config.json` directly. Stop this channel on a nonzero merge exit.

1. **Operators,** unless already saved or kept: `operators` is the list of ids as strings: the chosen or pasted ids, the id the plugin reports for the account just paired (`sender_id` in the receipt), or `[]` for **Nobody in chat**. When that account was never paired, save `[]` and say that nobody runs the agent from chat until someone is named with `/hermitd:hermit-settings channels`. When `allowed_users` is already a list, include it in the same write with any missing operator ids appended, because it decides who the agent answers. Otherwise leave it unset: everyone the plugin admits can talk to the agent.
2. **Home channel:** skip this when Home is kept or skipped. A one-to-one chat needs no enrollment. For a channel or group, enroll it as in [From setup](group-enrollment.md#from-setup).
3. **Home chat,** for a new answer: once the chat needs no enrollment or is enrolled, write `default_chat_id` as a string. If it failed, leave the home chat as it is, and report which chat is home now.

Report the operators, the home chat and whether it needs a mention.

## Default delivery settings

After verifying an official-shape project file with `channel-show` (Commands), run `channel-ensure-defaults` (Commands) for that channel. Report `ack` (`set` or `kept`). The default is `👀` only when `ackReaction` is absent. An empty string and customized values are preserved. On `{"error"}`, report the error token and stop this channel. Return the access result to the calling wizard.
