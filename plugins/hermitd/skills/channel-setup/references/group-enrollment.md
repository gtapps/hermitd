# Group enrollment

Inputs: a configured channel key, the absolute Hermit state directory (`<hermit_state_dir>`, containing `config.json`), and how to ask (`AskUserQuestion` or channel reply). Deliver every question by that method and wait for the answer. Collect all answers before writing.

## From setup

The calling stage already has the chat ID and the mention answer. Enroll a thread through its parent channel ID. Check the chats `channel-show` (Commands) returned, running it if it has not run yet. When the chat is already enrolled, leave its enrollment as it is and say that `/hermitd:hermit-settings channels` changes it. Otherwise ask nothing more and run step 5 with `--mention <answer> --allow none --shared no --passive no`. When `access.json` is missing or unsupported, enroll with the plugin's own procedure and the same mention answer.

Mention **No** can need a change on the platform, such as the privacy mode in step 1 for Telegram. Give the step from the plugin's guide. Report the outcome as in step 6 and return.

## Questionnaire

Run `channel-show` (Commands) for the channel first. If its `access.json` is missing or unsupported, use the plugin's own documented enrolment procedure. Read the channel config and its resolved `access.json` for `passive_chats`, the bot identity (`bot_user_id`, `bot_username` or an `attributes.mentioned` marker) and `ackReaction`. The state directory uses the channel's state-dir environment override, then `channels.<channel>.state_dir`, then `.claude.local/channels/<channel>` relative to the project root.

1. Ask for the chat ID, or Skip for DMs only:
   - Discord, header **Server channel**: Want the agent to also listen in a Discord server channel? Enable Developer Mode in Discord settings, right-click the channel, then Copy Channel ID. Threads inherit their parent policy, so use the parent channel ID.
   - Telegram, header **Group chat**: Want the agent to also listen in a Telegram group? Forward a message from the group to `@userinfobot` or use `@RawDataBot`. Group IDs are negative integers, such as `-1001234567890`. BotFather privacy mode must be disabled.
   - Other channels: use the plugin's documented way to get a chat ID.
   - Offer to add the chat with the ID via Other, or skip for DMs only. For channel replies, accept the ID as text.
2. For each ID, ask these four questions together, recommending the defaults:

   | Header | Question | Options |
   |---|---|---|
   | Mention required | Require an @mention for this chat? | **Yes, require @mention** (default); **No, respond to all messages** |
   | Shared history | Let every other chat recall what is said here? | **No, private to this chat** (default); **Yes, shared with every chat** |
   | Trigger nicknames | Which nickname regexes should also trigger replies? | **None**, no new patterns (default); Other: regex list |
   | Who can trigger | Who may trigger replies in this chat? | **Anyone in the chat** (recommended for team agents); Other with specific user IDs |

   Shared history means any chat on any channel can recall what is said here. Nickname triggers are channel-wide and never wake a passive chat.
3. Passive wakes on an @mention. Allowed senders need no mention in the agent's task threads, or while a task is open in a chat without threads.
   - Mention **No**, **Anyone**: ask **Record the chat but wake only on @mention (passive)? Yes / No.**
   - Mention **Yes**: say that follow-ups on the agent's tasks, including replies in its task threads, will need an @mention or a quote-reply. With **Anyone** and a bot identity, also ask **Wake on @mention, but replies in the agent's task threads need none? Switch / Keep mentions.** Skip it when the operator already said no to passive for this chat. Switch sets mention **No** and passive **Yes**.

   Use `--passive no` unless passive is **Yes**. If this ID was in `passive_chats` and passive is now **No**, say: **passive recording is off for this chat**.
4. When passive is **Yes** and `ackReaction` is a non-empty string, ask once: **Turn off the plugin-global seen-emoji?** Options: **Turn off** (default, also stops the emoji on your DMs for this channel); **Keep**. Missing or empty `ackReaction` asks nothing. Pass `--ack-off` only for Turn off.
5. Validate the chat and sender IDs against `^[\w.~+@;=-]{1,128}$` and quote each shell argument containing an ID. Reject the channel's lab chat (the route `lab` or `lab_<channel>`). Encode nickname patterns as a JSON array of strings and validate each as a case-insensitive regex. Make one call that runs only this command, with every path and value written out literally and no shell variables, so the settings gate can recognize it:

   Run `channel-group-add` (Commands) with arguments `<channel> <id> --mention <yes|no> --allow <id1,id2|none> --shared <yes|no> --passive <yes|no> [--nicknames '<json array of strings>'] [--ack-off]`.

   Omit `--nicknames` for no new patterns. The script replaces this group's mention and sender settings, updates its `shared_chats` and `passive_chats` membership while preserving other IDs, unions channel-wide nickname patterns, and preserves the seen-emoji unless explicitly turned off.
6. The command runs directly or raises a native approval. Report the outcome. On success, relay the returned `mention`, `allow`, `shared`, `passive`, `patterns` and `ack` as confirmation. Changes apply on the next message when the plugin reloads access live. Static access requires a restart. On `{"error"}`, report the token and stop writing. For `partial_config_written`, relay that config landed and the operator can **re-run the same command** to finish access. For a hook refusal, follow its directions. Never retry a denied call through another writer.

Passive chats are recorded; retention, who can recall the messages and how to turn recording off are in [Security, Known limitations](../../../docs/security.md#known-limitations) (episodic channel-log). Recording needs channel logging on; `/hermitd:hermit-doctor` checks it. Discord's bot needs Create Public Threads to open task threads; without it, have the sender open a thread. Quote-replies to the bot count as implicit mentions at the plugin gate; unbound passive chats still need a self-mention at the Hermit gate. Forum channels are unsupported.

Ask **Add another? Yes / Done**, taking the next ID via Other or channel reply. Repeat the questionnaire for each ID until Done.
