# Channels

## channels

Show current channel configuration from `get channels`. The `channels.primary` key (if set) is a magic pointer to the preferred outbound channel, not a channel itself: display it on its own line above the channel list:
```
Channels:
  Primary: discord    (or "none")
  discord  enabled  allowed_users: [123456789]  briefing chat: 987654321  state_dir: /abs/path/...
  (or "No channels configured")
```
"briefing chat" is where unattended sends go: `routes.home`, or a channel's own `routes.home_<name>`, from `get routes`. Say "not set" when neither names a chat on that channel.
Ask what to do next, offering: add discord / add telegram / remove <name> / edit <name> / primary <name> / primary clear / done (default done).
Offer `add <name>` only for a channel absent from `channels`.
Loop until operator says "done":
- **add <name>:** If the channel is already configured, point to `edit <name>` and write nothing. Otherwise prompt for `allowed_users` (paste user ID or skip) and `state_dir` (relative or absolute path, defaults to `.claude.local/channels/<name>`), then use `settings-edit set channels.<name> '{"enabled":true}'`, including `allowed_users` only when given and `state_dir` only when the operator supplied a non-default path. Do not include learned chat IDs or restate default paths. Channel enrollment raises Claude Code's native permission prompt. Note: "Configure the channel token next: Docker → `/hermitd:docker-setup`; tmux or interactive → `/hermitd:channel-setup`. Type it in a terminal or the Claude app."
- **remove <name>:** `unset channels.<name>`. If `channels.primary === <name>`, run `unset channels.primary` **first** (a dangling pointer fails validation and the write would be refused) and tell the operator: "Also cleared `channels.primary` (was pointing at the removed channel)."
- **edit <name>:** Sub-menu: "What to change? (allowed_users / briefing_chat / enabled / recall / operators / members / instructions / format / record / group / done)"
  - **allowed_users:** "Paste user IDs (space-separated), or 'clear' to allow everyone, or 'block' for empty array." → `set channels.<name>.allowed_users '["id",...]'` (clear ⇒ `unset channels.<name>.allowed_users`). Channel enrollment raises the native permission prompt.
  - **briefing_chat:** the chat for unattended sends (briefings, notices, weekly review). Chosen in channel setup, else set once from the paired DM or the first chat the agent replies to, and never moved by an inbound message, so it takes an explicit change here. Ask: "Paste the chat/channel ID that should receive briefings (current: `<value>`)." ID discovery is the same as for a group chat. Discord: Developer Mode → right-click the chat → Copy Channel ID; Telegram: forward a message from it to `@userinfobot` (group IDs are negative integers). Change the route named `home` with [access.md](access.md), as `{"routes":{"home":{"to":"<name>:<id>"}}}`. Being the home chat gives nobody there a right.
  - **enabled:** `toggle channels.<name>.enabled`.
  - **recall:** "Isolate chats? (yes / no)" Yes: `unset channels.<name>.isolate_chats`; no: `set channels.<name>.isolate_chats false`. "Chat IDs to share with every chat on every channel, or none?" IDs: `set channels.<name>.shared_chats '["id",...]'`; none: `unset channels.<name>.shared_chats`. A chat that a route marks `private` cannot be shared; the write is refused. Channel enrollment raises the native permission prompt.
  - **operators:** "Paste the user IDs of the people who run the agent from this channel, or none." IDs: `set channels.<name>.operators '["id",...]'`; none: `set channels.<name>.operators '[]'`, and the agent is run from the host. To give someone one right instead, use [access.md](access.md). Channel enrollment raises the native permission prompt.
  - **members:** "Make everyone on this channel a plain member: no operator rights, home chat or notices, you included? (yes / no)" Yes: `set channels.<name>.members_only true`; no: `unset channels.<name>.members_only`. This protected setting raises the native permission prompt.
  - **instructions:** Show current entries with `settings-edit … get channels.<name>.instructions`. Add or replace with `set channels.<name>.instructions.<n> '{"chat_id":"<id>","text":"<text>"}'` (append at index = length); when the key is absent, create it with `set channels.<name>.instructions '[{"chat_id":"<id>","text":"<text>"}]'`. Remove with `unset channels.<name>.instructions.<n>`. Each chat ID must be unique and nonempty; text must be nonempty and at most 2,000 characters, with line breaks written as `\n` inside the JSON. Escape `'` in text as `'\''` so the approval label shows the whole value. Every write raises the native permission prompt. These instructions take precedence over memory roles in that chat and apply live.
  - **format:** Offer discord / telegram / signal / matrix / mattermost / sms / bluebubbles / line / irc / email / ntfy / slack / google_chat / whatsapp / passthrough. Write `set channels.<name>.format <value>`; clear with `unset channels.<name>.format` to infer built-in Discord or Telegram formatting. This protected setting raises the native permission prompt.
  - **record:** "Record this channel? (yes / no / inherit)" Yes: `set channels.<name>.log_chats true`; no: `set channels.<name>.log_chats false`; inherit: `unset channels.<name>.log_chats`.
  - **group:** For sender changes, opening or turning off a chat, and removing an approver, invoke `/hermitd:channel-access`. For a new chat, run [the group questionnaire](../channel-setup/references/group-enrollment.md) with the selected channel key, absolute Hermit state directory, and channel-reply delivery on a channel-tagged turn (native prompts otherwise). Relay its result. Pair or enrol from a normal terminal session if bypass mode refuses the change. Never route a refusal through another writer.


- **primary <name>:** Validate `<name>` exists as a key in `channels` (and is not `primary` itself). If valid, `set channels.primary <name>`. The home chat moves to that channel's own one when it has one. If invalid, reject: "No channel named `<name>` configured. Add it first with `add <name>`."
- **primary clear:** `unset channels.primary`. The home chat stays where it is.
Note: "Channel changes take effect on next `hermitd-start` run (type `/hermitd:hermit-restart` in a terminal or the Claude app). `channels.primary`, `routes` and `send` are read on every send, so they need no restart."
