### Added

- The lab decides who may do what in chat. `groups` names people, `grants` says what each group may do across the agent, and `chat_grants` does the same for one chat. Whoever is not named keeps the defaults: members ask for work and look after their own tasks and their chat's routines; operators run the agent. See [access and delivery](docs/config-reference.md#access-and-delivery).
- The lab decides where messages go. `routes` names chats, and `send` says which of them get briefings, technical details, spending, the agent's questions, maintenance notes and sign-in requests. Everything but briefings stays on the host until a lab picks a chat.
- Ask the agent "finance handles costs", or use `/hermitd:hermit-settings access`. It shows the whole change, with everything that already uses a reused name, and saves it in one step.
- Questions no chat gets are shown on the host, at session start and in `hermitd status`. The chat where one came up hears once that the agent is waiting for an answer.
- `login:agent` decides who may sign the agent in from chat, and `send.agent_login` where it asks. By default the request waits on the host, where `hermitd status --json` reports it, and the home chat gets one line that the agent is offline. Chat sign-in needs a session that is still running.
- `login:tools` decides who may ask in chat to sign a tool in. The link goes where the agent's questions go, or waits on the host.
- `search:everything` lets a chat search everything the agent keeps, the lab's own chat included. It includes the questions the agent asks its admins.
- `channels.<name>.unsearchable_chats` leaves a chat out when other chats search, whatever else lets them. The chat itself, its threads and the host still find it. See [the channel settings](docs/config-reference.md#channels).
- `skill_actions` gives a reviewed lab script the one right it needs. Run it with `access run`.
- The `chat-access` health check reports access and delivery settings that do not work the way they read. It and the config check also say when access settings written by hand are not turned on, and how to turn them on: `"$access": 1` under `chat_commands`. See the [complete example](docs/config-reference.md#access-and-delivery).

### Changed

- Being in the home or lab chat no longer gives anyone a right. Only the people named as operators, or in a group with that right, have it.
- `members_only` is gone. Whoever is listed as an operator on such a channel now runs the agent from there, and a right the lab opens to `members` includes everyone there. To limit a right to one team, name a group.
- The agent has one home chat. When its channel is off, or another channel becomes primary, briefings wait on the host until the lab changes `routes.home`, instead of moving to another channel's chat.
- Someone who holds a right can use it from any chat, access changes and work that belongs to no chat included. A member can no longer stop a watch that belongs to no chat from the home chat without approval.
- `!permission-mode` is closed in chat until the lab grants it.
- The home chat searches only its own history, like any other chat, unless it has `search:everything`. An upgrade gives `search:everything` to a home chat that could already search everything, so nothing changes there. A client's home chat does not get it.
- A private Discord thread of a home or lab chat no longer searches everything. It finds its own history and that chat's.
- The agent's questions count as answered only in the chat that was asked, or on the host. Other chats do not see them unless the lab gave them `search:everything` or shared that chat.
- The dashboard leaves out spending and technical details unless `dashboard_detail` is `full`.
- A message that cannot be delivered is no longer sent to another chat instead.
- A routine or watch added in chat records who asked for it.
- Refusals name the groups that may do it.
- For plugins and scripts: `channel-send --route <name>` replaces `--tier maintainer --channel`, and `conversation is-trusted` is gone: `skill_actions` gives a script the right it needs. A refused task change reports `not_allowed` with `open_to`, or `asked_elsewhere`.
- The `chat-access` health check replaces `maintainer-deciders`.

### Fixed

- When the settings gate itself failed, the call went through. It is now blocked. The owner's terminal is not affected.
- Commands a skill runs while it loads were not checked by the settings gate.
- A chat command that waited its turn ran even if the person had lost the right to it by then.
- An upgrade step waiting for an answer could be put on the receipt twice, so the lab could get the same question twice.

### Upgrade Instructions

1. [script] Move who may do what, and where messages go, to the new access settings. The old config is kept on the host in `.hermit/state/config-before-access-upgrade.json`.
   run: settings-edit .hermit/config.json migrate lab-access
   verify: settings-edit .hermit/config.json migrate lab-access

2. Tell the lab what the move changed. Read `.hermit/state/access-upgrade.json`; if it is missing, record this step as skipped. Never open or quote the old config next to it. Look each entry up in [access model § Upgrades](docs/access-model.md#upgrades). Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words: each chat in `search:everything` can still search everything the agent keeps, and how to remove that; a command opened to one Discord channel now also works in its public threads; a private Discord thread of a chat that searches everything no longer does; the listed operators of a `members_only` channel now run the agent from there; and for each `not_carried` entry what the old setting did, what happens now, and the setting that restores it. When the list holds anything besides `send.agent_login`, `send.operator_question` and `chat_commands.permission-mode`, also record this step as deferred. Name those entries in the question, with the options "Restore the ones we name" and "Leave it as it is", and say that skipping leaves the new defaults. Restore only what someone who may change these settings asks for, with `/hermitd:hermit-settings access`.
   touches: `.hermit/config.json`

**Leftover check:** The access settings have new names. Prompts, routines, skills and scripts of the operator's that read or write an old one need the new one: a channel's `default_chat_id` and `maintainer_channel_id` are the entries in `routes` that name its chat (`home` and `lab`; a second channel's chat has none, so read `routes` before proposing one), `proposal_deciders` is `chat_grants.<chat>.answer:proposals`, `chat_commands.<name>.allow` is `grants` or `chat_grants`, and `operator_profile` is `dashboard_detail` and `grants.detail:costs`.

**Leftover check:** `channel-send --tier maintainer --channel <name>` is `channel-send --route <name>`, with a name from `routes`. `conversation is-trusted` is gone: a script that called it before acting is listed in `skill_actions` with the right it needs, and runs with `access run`.
