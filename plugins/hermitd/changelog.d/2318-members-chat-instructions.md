### Added

- `chat:instructions` and `chat:listen`, open to every member: the instructions of the chat someone writes in, and whether the agent follows that chat without being mentioned. Another chat's still take `chat:instructions-any` and `chat:listen-any`, for operators.
- `channel-access group-listen <channel> <chat> on|off` sets whether the agent follows a chat without being mentioned. Who may write there stays the same.

### Changed

- "From now on, in this chat, do X" goes to that chat's instructions. Where the lab closed those to the person, the agent remembers the rule for the chat as before.
- A chat's instructions come before what the agent remembers for that chat, and no longer before a rule for the whole agent.

### Fixed

- A line inside a chat's instructions could look like a line the agent's own checks had written.

### Upgrade Instructions

1. Run `.hermit/bin/hermitd-run settings-edit .hermit/config.json get grants` and `.hermit/bin/hermitd-run settings-edit .hermit/config.json get channels`. When `grants` already has both `chat:instructions` and `chat:listen`, skip this step. Otherwise write one `upgrade-attempt note` with `maintainer_only: true`, in plain words. Members can now set, change and remove the instructions of the chat they write in, and whether the agent follows that chat without being mentioned; other chats still take an operator. Name every chat that already has an entry in `channels.<name>.instructions`, by its name when you know it and always with its channel and id, and say members there can now change what those instructions say; when no chat has one, say so. End with the one change that keeps both with operators, to send in chat or set by hand: `{"grants":{"chat:instructions":["operators"],"chat:listen":["operators"]}}`, added to the grants already there. For a single chat, the same two go under `chat_grants` for that chat.
