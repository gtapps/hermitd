# Access model

Start with the action someone wants to take. Check the channel's delivery settings, the agent's configuration and native permissions separately.

| Question | Where to check |
|---|---|
| Can this person reach the agent or see another chat's history? | [Participants](#participants) |
| Can they answer a tool permission prompt in chat, and what if nobody does? | [Approvers](#approvers) |
| Can they accept an offer from the agent? | [Proposal consent](#proposal-consent) |
| Can they pause work or see full status? | [Control commands](#control-commands) |
| Whose account will the tool use? | [Connections](#connections) |

## Approvers

The channel plugin sends native permission prompts, with Allow and Deny, to the people paired with the agent in a direct message (`allowFrom`). Pair only people who may approve tool use. Whoever answers first decides. The agent cannot narrow who taps Allow per chat: the plugin owns delivery, and the answer names no person. For approvals limited to one chat, use a channel that delivers prompts there, such as `hermitd-relay`'s `permission_chats`. Use `/hermitd:channel-access` to unpair someone; that leaves their group membership and earlier approvals in place, and the agent warns when nobody is left or the person is still an operator. Pair a new person from the terminal. See **Settings from chat** in [security](security.md#auto-mode-classifier).

Few steps open a prompt. In auto mode Claude Code's classifier judges each action, and hermitd's own checks allow or refuse at once. What is left is mostly the lab's own `permissions.ask` rules. What happens to a prompt depends on the message that started the work:

| The latest message came from | What happens to a prompt |
|---|---|
| The terminal or the Claude app | It stays open until someone answers. |
| A chat, from someone who holds [`work:permission-prompt`](config-reference.md#who-may-do-what), on an agent where a channel can deliver Allow and Deny | It stays open for 60 seconds, then the step is refused. |
| A chat, in any other case | The step is refused at once. |
| Nobody: a routine, a watch or a wake | The step is refused at once. |

A subagent's prompt follows the same table. Helpers work in their own session, where nobody watches, so their prompts are refused at once and the step comes back in the report. When someone then asks for that step, the agent runs it itself and the table above applies. A lab that answers its helpers' prompts in the Claude app or at the terminal can [let them wait](#helpers-that-wait). A session someone opens from the terminal or the Claude app keeps Claude Code's own prompts.

`work:permission-prompt` is open to everyone who may write to the agent by default. It decides whose message can lead to a prompt, not who may tap Allow. To keep prompts to a few people, grant it to them: `{"grants":{"work:permission-prompt":["finance"]}}`.

After a refusal in chat, the agent offers once to save the step for someone who can approve it. A routine saves it right away. The question goes where the agent's questions go, and only someone who holds `work:permission-prompt` can answer it. Their yes approves nothing: the step runs again in that turn, and its prompt asks for Allow. When no channel can deliver Allow and Deny, nothing is saved. The agent says the step has to be done on the host, and the maintainer gets one notice.

### Ask rules and grants

Prefer a [grant](config-reference.md#access-and-delivery) to an ask rule for shell commands. `{"grants":{"Bash(terraform *)":["operators"]}}` lets the people you name have the agent run the command at once, and refuses everyone else with who may ask. It needs no button and works on every channel. A [connected tool](security.md#connected-tools) takes a grant the same way, by its name: `{"grants":{"mcp__erp__pay_invoice":["operators","finance"]}}`.

An ask rule in `permissions.ask` stops for an answer on every use, whoever asks. **On a channel without Allow and Deny, a step with an ask rule never runs from chat.** Someone has to ask for it at the terminal or in the Claude app. For a client who only has the chat, use a grant. To stop a step asking, delete its `permissions.ask` entry on the host, or ask for it with the `security:permission-rules` right.

### Helpers that wait

By default a helper's prompt is refused at once. Set this in `.hermit/claude-settings.json`, or ask for it with the `security:permission-rules` right, and helpers started after the agent's next start wait for an answer, with no deadline:

```json
{ "permissions": { "denyInsteadOfPrompting": false } }
```

`true` there makes the agent refuse every prompt, its own included, at the terminal and in the Claude app too. Questions and plan approvals then stop appearing.

### Standing rules

Changing a standing classifier approval rule through `/hermitd:hermit-settings rules` takes the `security:permission-rules` right, which nobody in chat has until the lab names someone on the host. The owner can also ask at the terminal. The edit is made at once for someone who has the right and refused for everyone else. A classifier `allow` cannot override native ask or deny rules.

## Participants

Groups own admission independently of the DM `allowFrom` list. Hermit `channels.<name>.allowed_users` narrows who can wake the hermit. Absent means accept all delivered senders, while `[]` accepts none. With each message the agent is told whether its sender is an operator, an admitted member or not admitted, and which of the lab's own groups name them, so a message that arrives mid-turn carries the same authority as an idle one. What that person may do is checked again for each action. Channel setup leaves an absent list unset, so everyone the plugin admits can ask for work. It asks who runs the agent and saves the answer in `operators`: one or more people, or an empty list for nobody. Existing access lists survive upgrades.

When a channel plugin keeps its access rules in another format, it can ship an [access script](channel-plugins.md#access-script). Someone with the `access:allowed-users` right, by default an operator, then adds or removes people by asking in any chat, in a message of their own ([the exact conditions](security.md#auto-mode-classifier)). When the change covers more than the request names, such as every chat on a connection or approving tool use, the agent says so and waits for their yes. That wait is an instruction to the agent, not a hard block. That right covers every channel of the agent, so give it only to people you trust with all of them. The agent refuses anyone else and says who may ask. It also refuses to remove an operator (change `operators` first) or the last person. Without an access script, the agent can change only `allowed_users`. It then says what is left to do in the plugin, with the step from the plugin's README, instead of reporting that the person can write.

For plugins using the official access file, use `/hermitd:channel-access` to show access, add or remove named senders, open a chat to everyone, or stop listening in a chat. Adding someone may also require appending their ID to an existing `allowed_users` list. Someone with the right, acting alone in chat, enrolls a chat or changes who may talk at once: `access:add-chat` for letting the agent in, with `access:share-history` when the chat gets shared history, and `access:allowed-users` or `access:admit` for people. Anyone else is refused and told who can do it. See [the exact conditions](security.md#settings-from-chat). A lab that wants an explicit yes each time [adds its own ask rule](security.md#settings-from-chat). See [channel configuration](config-reference.md#channels) and [known limitations](security.md#known-limitations).

A member's requested watch for their own chat starts at once, with no approval, unless [a separate review](security.md#script-pins) finds it unsafe. Then it stays off and the agent says so in one line.

**Connector chats.** Each person paired through the [connector](connector.md) gets their own chat, isolated by default. Listing it in `shared_chats` shares it with every chat on every channel, so do that only where every chat on the agent is the operator's own.

**Recall scope.** Per-channel `isolate_chats` and `shared_chats` own channel-log visibility: own chat by default, the whole channel when isolation is false, plus listed shared chats from any configured channel. Both a shared chat and `search:everything` include the questions the agent asks its admins, so do not give them where those should stay unseen. `search:everything` means every chat, the lab's own included. [`unsearchable_chats`](config-reference.md#channels) keeps a chat out of every other chat's search, whatever these settings say. Removing a shared id removes that grant; removing `isolate_chats` restores isolation. A chat searches everything only when [`search:everything`](config-reference.md#access-and-delivery) is open to every member there. No chat has it by default, the home chat included. An unknown channel sees only itself. Terminal search is unscoped, except that an admin question still waiting on the host is left out; `hermitd status` shows it. Briefs follow the recall scope of the chat they answer in and also count records in that chat's public threads. Shared-chat grants do not expand to their children; private threads are not rolled up. Briefs require `--agent`, `--chat` or `--routine`; terminal and Remote Control use `--agent`. Chat briefs list only the decisions that can be answered in their chat. Briefs to any chat other than the home chat omit duties and priorities and skip upgrade checks and dashboard refresh. With `dashboard_detail: "full"`, the home chat's brief covers every chat. Compiled pages are scoped by frontmatter `audience`: `shared` is every chat, `<key>:<chat_id>` is that chat, and `operator`, a missing label or an invalid one is for the host and chats with `search:everything`. The weekly review counts the pages without a valid label, and the operator says in chat who may see each one. Session reports and proposals are operator material, unavailable to scoped readers. The resident's own context is shared across chats for non-task turns.

**Operators.** `channels.<name>.operators` names the people who run the agent from that channel. They hold every right the lab gave nobody else, such as control commands, agent-wide routines and watches, sign-ins and settings ([the defaults](config-reference.md#who-may-do-what)). Four rights are closed to them too until the lab names someone on the host: permission rules, the permission mode, credentials and container isolation ([closed rights](security.md#settings-from-chat)). An absent or empty list names nobody, and the agent is then run from the host. Being first in `allowed_users`, or being in the home chat, makes nobody an operator. To give someone one right, grant that right instead of adding an operator.

**Task decisions.** For a pending question in chat, check the authority recorded on the task. An `admin` question, such as whether to change agent-wide settings or install an upgrade, takes the `answer:questions` right, and is answered only in a chat where it was asked. When the answer changes a setting, the question carries the right that setting takes instead, and only someone who holds it can say yes. A saved step that needs a permission prompt takes [`work:permission-prompt`](#approvers). A question put to one chat admits that chat's members, and one put to the requester admits that person or someone with `answer:questions`. A chat decision, close, cancel or clear-wait that names a sender is refused unless that sender's message opened or joined the current turn, so terminal and wake turns cannot name one.

Members can save roles pinned to their current chat and cannot change agent-wide rules. The operator list does not own native prompt delivery or bypass admission. Existing roles remain as saved.

### Who finds `operator` pages

The `operator` label names places, not a person. Pages with it are found from the terminal, the Claude app and any chat where every member has `search:everything`, with that chat's public Discord threads. By default no chat finds them. Three settings are easy to mix up:

- `search:everything`, in `chat_grants`, decides what a chat finds. It covers other chats' history as well as `operator` pages.
- `operators` decides who may decide. Being listed does not let someone find `operator` pages in a chat.
- `send` decides which chats get the agent's own messages. A chat that gets technical messages does not find `operator` pages for that reason.

Auto-memory has no audience: what is saved there reaches every chat. That is why nightly dream saves only `shared` facts to it.

### Proposal consent

A proposal normally needs someone with the `answer:proposals-any` right, by default an operator. Check the proposal's `Resume:` procedure and `Decided-In:` conversation. Only a procedure listed in `tasks.chat_decided_proposals` can accept chat consent, and only in the home chat or a chat that gets the agent's questions, outside threads. The default list contains `/hermitd:make-me-proactive apply`. Set it to `[]` to require `answer:proposals-any` for every proposal.

A listed offer takes the `answer:proposals` right in the chat that decides it. By default every member has it. To narrow it for one chat, name who decides there, for example `"chat_grants": { "slack:C7": { "answer:proposals": ["operators", "support"] } }`. An empty list leaves only people with `answer:proposals-any`.

Everyone in the home chat can see offers drawn from agent-wide reminders and duties, even if only a few can decide. A yes to a chat offer authorizes only the listed procedure. Native tool permissions still apply.

If someone cannot decide, check what holds in that chat with `.hermit/bin/hermitd-run access .hermit show <conversation key>`, and add a right and a person to get one answer: `show slack:C7 answer:questions slack:U2`. `/hermitd:hermit-doctor` warns when paired people cannot answer the agent's questions, and names those who can still approve tool use after they left `allowed_users`. Terminal answers use `task answer <id> --local --reply yes` ([when it is accepted](task-records.md#proposals-and-durable-questions)).

### Where a yes counts

An approval question, such as "publish this text?", can be answered by whoever holds `answer:questions` (operators by default), and only where it was asked or on the host. A question about a [job](build-your-agent.md#who-can-give-one) can also be answered in the chat where someone asked for the job, unless the lab keeps these questions on the host.

The **place** is where the lab told the agent to send these questions, in `send.operator_question`: one or more chats, or the host. It is not the home chat unless the lab chose that. With several chats, each question appears in all of them where someone may answer it. The host means the terminal, or the agent's own session in the Claude app.

| Place | Where the question goes |
|---|---|
| Nothing set | The chat where the work was asked for, when someone there may answer. Otherwise the host. |
| One or more chats | Those of them where someone may answer. With none, the host. A question about a [job](build-your-agent.md#who-can-give-one) stays in the chat where it was asked for when `chat_grants` names who decides jobs there. |
| `["host"]` | The host |

- **Nobody may answer there.** A question never goes to a chat where nobody may answer it. It waits on the host, at session start and in `hermitd status`. Once someone is named, the agent asks it in the chosen chat within a day. With no place chosen it stays on the host. This goes by who holds the right that question takes: a settings change can wait on the host while other questions reach the chat. No chat hears that a question waits elsewhere.
- **Nothing set, and a member asks.** The question is asked in that chat too, and a yes from a member does not count. "Someone there may answer" goes by who holds the right on that channel, not by who is in the chat. A private chat with a person who may not answer is left out on Discord and Telegram, where the agent can tell. On other channels it cannot, and the question then waits there until someone answers it on the host.
- **Work the agent starts itself** has nobody asking, so its questions wait on the host until a place is set.
- **Changing the place** covers new questions. One already asked can still be answered where it was asked, and is never moved into the chat of the person who asked for the work.
- **A shared account counts as one person.** When a relay's front end sends everyone under one user id and that id is an operator, anyone there can answer.

To keep approvals on the host, tell the agent, or run `hermitd run settings-edit .hermit/config.json set send.operator_question '["host"]'`.

### Chat instructions

`channels.<name>.instructions` says how the agent works in each chat. People set, change and remove the instructions of the chat they write in, at once, with the `chat:instructions` right, by default every member. In a Discord thread that includes its channel's. Another chat's take `chat:instructions-any`, by default the channel's `operators`, and a write that touches several chats takes the right for each.

Instructions come before what the agent remembers for that chat, and never before `INSTRUCTIONS.md` or another rule for the whole agent. They give nobody a right. Whether the agent follows a chat without being mentioned works the same way, with `chat:listen` and `chat:listen-any`.

To keep both with operators: `"grants": { "chat:instructions": ["operators"], "chat:listen": ["operators"] }`. Members can then still have the agent remember a rule for the chat, unless `chat:memory` is closed too.

## Control commands

Each chat command answers the people the lab named for it in `grants`, or in `chat_grants` for one chat. Set `enabled: false` in `chat_commands` to turn a command off. When a command is off or not open to a sender, the agent says so in one line and names the groups that may use it, never a person. Changing who may use a command takes the `grants:manage` right, and editing `chat_commands` takes `code:commands`. Operators have both by default. A chat can still save [a script command of its own](security.md#script-pins). See [the configuration reference](config-reference.md#chat_commands) for the defaults.

By default control commands answer the channel's named `operators`. Being in the home chat gives nobody that right, and neither does a display name: the channel has to send the person's id. To open one command to more people, grant that command instead of adding operators. `!permission-mode` answers nobody until it is granted.

On a channel with no `operators`, everyone is a member, and `!status` and `!scheduled` answer them by default. `members` means everyone admitted on every channel, so name a group to give a right to one team. Bare `!release` releases human browser control, keeps the task claim, and reports whether anything was held.

## Connections

Each tool uses one account for every chat and routine in the resident. Anyone admitted may ask to reconnect it, but only someone with the [`login:tools`](config-reference.md#access-and-delivery) right may handle its sign-in from a chat request. A right to a single command does not include it, and an empty list grants nobody. Someone typing at the terminal can also finish it; a turn nobody typed, such as a routine, a peer wake or a background helper, is refused, and so is any turn such a wake or another sender joins midway. Prefer a dedicated account and forward the link `/mcp` shows if someone else owns the tool account. The same rule covers API keys and git credentials: a dedicated service account, API key, or GitHub App for this agent. Revoking that credential cuts the agent off. Different access requires separately configured residents.

<a id="tool-sign-in"></a>**Signing a tool in from chat.** Ask the agent to connect the tool, or send `!mcp login <server>`.

1. The agent sends a sign-in link to that chat. Open it and sign in with the account the agent should use.
2. The last page usually fails to load, because it points at the agent's own machine. Copy its whole address and paste it in the same chat within 4 minutes.
3. The agent reconnects the tool and says so.

Only the person who asked can finish it, in the chat where they asked, once. The link and the address go past the model: they are in no transcript, chat log or task. The chat app itself still shows both, so the agent could see them if someone has it read back the chat's history, but neither is of use after the sign-in ended. One sign-in waits at a time. Auto mode may refuse to start one for a request that arrives while the agent is busy, and the agent then offers the command. In a browser on the agent's own machine there is nothing to paste. Connectors of a claude.ai account are signed in to on claude.ai.

People who may can [add an MCP server or a plugin from chat](security.md#tools-from-chat), by default the operators. It is saved for the agent's folder and every chat can use it.

Native settings own project MCP enrollment through `enabledMcpjsonServers`, `enableAllProjectMcpServers`, and `disabledMcpjsonServers`. In its own folder an agent approves every server in `.mcp.json` ([MCP servers](always-on.md#mcp-servers)). One that is neither approved nor disabled stops the start at a question in the terminal. Remove approvals in every applicable native scope, including blanket approval, or explicitly disable the server to exclude it at restart. Removing enrollment does not delete its declaration or credentials. A temporary `/mcp` toggle does not remove the saved approval.

Account connectors are added and authorized on claude.ai, and each one reaches every chat the agent serves, so a shared agent belongs on a dedicated account. See [Claude Code MCP](https://code.claude.com/docs/en/mcp). Native `disableClaudeAiConnectors` owns account connector loading. When unset, a login-authenticated hermit loads account connectors; setting it to `true` disables them for the project without deleting account connections. Removing the setting restores default loading at restart. Setup-token authentication fetches no account connectors. See [MCP servers](always-on.md#mcp-servers).

## Browser phone takeover

Phone takeover is optional. Public pages need no setup. Choose [Take over links](#take-over-links) or Tailscale. For Tailscale, run `hermitd run browser-host tailscale` once to set up Serve and the handback monitor.

`browser:control` and `browser:save-logins` apply to the shared browser across every chat. New agents, and agents upgraded with no browser admins saved, grant control to `operators`. An upgrade keeps the saved admins it can match and tells the maintainer about the rest. Saving requires both rights and starts closed. Use `grants:manage` to change controllers. To give saving you must also hold it, or use the host. `agent:release-browser` is independent. Use a channel ID for links or `tailscale:ana@example.org` for Serve. Grant each identity separately or name both in a group. `members` never covers Tailscale.

The Tailscale address needs Tailscale on the host and on each admin's device. Docker also needs server 28.0.0 or newer and an image whose `/etc/hermit/managed-browser` marker contains `display=plugin`. The plugin owns display startup independently of the entrypoint; older bare markers require `hermitd update`. For an unconverted install, run `/hermitd:docker-customize "Convert"` before the host rebuild. It publishes one loopback port and uses tailnet-only Serve, never Funnel. Linux/WSL2 tmux hosts use the same command for prerequisites and display startup; macOS hosts outside Docker and interactive hermits refuse takeover; Docker Desktop host-networking loopback reachability remains unverified and a failed route check is reported. No image rebuild is needed for takeover on an image already carrying the managed browser.

Only an exact allowlisted Tailscale user login may load the viewer or its WebSocket. A tagged phone has no user identity and is refused. After checking identity, the viewer checks Host against `browser.host:browser.port`. The viewer checks Origin against Host for every POST and socket upgrade. Only the current admin and takeover generation can switch between Phone and Desktop. There is no watch mode: the newest Take over wins and closes older sockets. A dropped connection keeps control until Hand back, trusted-controller `!release`, browser loss, or 30 minutes without a viewer. The viewer tries to restore Phone when control ends or changes hands. The agent can continue even if the resize fails. Anonymous headless tasks can continue during human control; signed-in tasks share one claimed profile and queue.

The login request stays in its original conversation. Its `?task=<id>` link names the waiting task. Hand back leaves Chrome and its page running. A durable event wakes the resident; the task writer conditionally clears only the matching `waiting_since`, then the agent checks the expected page and account before continuing once. Forced release, expiry and browser loss wake it too, without claiming sign-in succeeded. The viewer never writes task records. When a secret store is prepared, the preparing task can only run `store-copied` or close the signed-in browser. The store reads the clipboard only after a hand back for that task. A new claim holder triggers cleanup before its first persistent browser command.

This checks tailnet identity, not the agent's honesty: the agent inside the container, a host process reaching loopback, or another container reaching port 6080 on the same Docker network can forge the identity header. See [known limitations](security.md#known-limitations).

### Take over links

Research preview, off until the operator turns on `browser.temporary_links` or sets `browser.link_url`. A link is a second way into the same viewer, for a person without Tailscale. Setup is in [Take over links](how-to-use.md#take-over-links).

- **Who gets one.** Only the person with `browser:control` that the task waits on. On Discord and Telegram a script sends it to their private chat, and neither the model nor the channel log sees it. No group gets one there. On any other channel, in the terminal or in the Claude app, the script returns the link and the agent puts it in its reply. It is told to do that only in a one-to-one conversation, which no script checks.
- **What opens it.** The link carries a random 256-bit secret. A request also needs the exact address the link was made for, and anything that changes state must come from that page. The first browser to tap Take over receives a cookie, and the link works in no other browser after that. Loading the page, as link previews do, takes no control. Every other request gets the same plain 404.
- **What it never trusts.** A Tailscale identity header has no effect on a link, and a link has no effect on the Tailscale address. Each has its own listener.
- **When it ends.** At Hand back or `!release`, when another takeover starts, after ten minutes unused, ten minutes disconnected or one hour, when the person leaves the control grant, when the setting is turned off, and when the browser, viewer or tunnel stops. Control returns to the agent and the task wakes. One link exists at a time.
- **What is recorded.** `state/browser-links.jsonl` keeps 90 days of when a link opened and ended, for whom, for which task and why, never the link itself.

A person who holds the link before its first use can take over, so it is only as private as the chat it was sent to. The address is public while the link is open, and with a temporary link or a named tunnel the traffic passes through Cloudflare.

Saving or deleting a login from chat takes the [`security:credentials`](security.md#settings-from-chat) right, which nobody in chat has until the lab names someone. The owner uses `hermitd run browser-agent save-login` or `delete-login` at the host terminal.

## Unattended settings writes

`channel-access.ts` manages the official `access.json` format for any configured channel. Enrolling a chat writes `config.json` before the access file. Turning off a chat removes access first and then clears its passive and shared settings. If the second write fails, the command reports `partial_config_written` or `partial_access_written` and tells the operator to rerun it. Plugins can write `access.json` concurrently, which can overwrite one writer's changes. Official Discord and Telegram reload access for incoming messages unless configured for static access, which needs a restart.

The settings gate refuses recognized direct writes into the configured channel state directory outside `inbox/`, unless the turn was typed at the terminal or in the Claude app or the sender holds `security:credentials`. Shell expansions and the Claude home fallback file are outside this check. See [known limitations](security.md#known-limitations).

The shipped `SEALED_SETTINGS_OPS` list owns the enumerated classifier exception, rendered into a per-session overlay at each boot. An absent op has no exception from this list. Removing an overlay entry by hand does not persist across restart: boot renders it again from the installed list. The exact constraints remain in [the sealed exception](security.md#auto-mode-classifier).

Boot separately owns local settings keys and terminal-only operations, including voice rendering. These run outside a session. Unset behavior depends on the key: language clears its local mirror, and voice leaves the operator's pick alone. Removing a generated local value is not a durable opt-out when configured boot ownership still applies.

## Preferences

Hermit `model` and `effort` are launch flags only when set. Unset values pass no override and leave native defaults in charge. Removing either override stops reasserting it at restart without deleting native settings; a configured override returns at restart after a runtime change.

Hermit `language` is the default for messages nobody asked for. Replies use the language of the person who wrote. It is not passed to Claude Code, whose own `language` (the `/config` Language picker, user scope) makes it answer everyone in one language.

Hermit `voice.style` owns the launch overlay `outputStyle` when configured. `voice.style: null` leaves the operator's pick alone, including an existing rendered value; clearing the config is not deletion of the style or custom style file. A configured style is reasserted at restart. See [configuration](config-reference.md).

## Upgrades

Permission rules and native settings keep their owners through an upgrade. Permission sync removes only named obsolete rules and keeps the operator's other entries. A rule the plugin ships comes back after you remove it by hand, and a value set at boot comes back at restart while its config still applies. See [security](security.md#auto-mode-classifier) for the sealed exception an upgrade triggers.

An agent set up before the lab could define access has its old settings moved once, by a script that `hermitd update` runs before the restart. Until it has run, only the member defaults work in chat and the agent's own messages wait on the host. It gives nobody a new right and sends nothing to a new chat. The old config stays on the host in `.hermit/state/config-before-access-upgrade.json`, and `.hermit/state/access-upgrade.json` lists what did not carry over.

| Before | Now |
|---|---|
| `channels.<name>.default_chat_id` | `routes.home`, the primary channel's first. It keeps `search:everything`, unless it was a client's (`operator_profile: "non-technical"`); a `members_only` channel's chat gets no route. |
| `channels.<name>.maintainer_channel_id` | `routes.lab`, the primary channel's first. Technical details, spending and the agent's questions go there, as before. The agent's sign-in does too when this is also the home chat. |
| `channels.<name>.operators` | Unchanged. Where it was missing, the first person in `allowed_users` is written there, except for a client. |
| `channels.<name>.proposal_deciders` | `chat_grants.<home chat>.answer:proposals` |
| `chat_commands.<name>.allow` | `grants` and `chat_grants` |
| `channels.<name>.members_only` | Gone. People listed in that channel's `operators` now run the agent from there. |
| `operator_profile` | `dashboard_detail: "full"` for a technical operator, `grants.detail:costs: []` for a client |

These do not carry over by themselves. Set them with `/hermitd:hermit-settings access`:

| On the list | What happens now | To restore it |
|---|---|---|
| `send.agent_login` | The agent asks to be signed in on the host, where it asked in the home chat before. | `send.agent_login` with a chat, and `grants.login:agent` with who may answer |
| `send.operator_question` | Questions from a chat request go to that chat when someone there may answer; other questions wait on the host. | `send.operator_question` with a chat (or `["host"]` to keep all on the host) |
| `chat_commands.permission-mode` | Nobody can use `!permission-mode` in chat. | `grants.security:permission-mode` |
| `channels.<name>.operators` | Nobody is named to run the agent from that channel, so nobody there may answer its questions, change its settings or approve an upgrade. Its questions wait on the host. Before, anyone in the lab's chat could answer. Ask who runs the agent from that channel, by user id, and say that nobody is a fine answer. | `channels.<name>.operators` with their ids, or `[]` for nobody |
| `channels.<name>.members_only` | The people in that channel's `operators` now run the agent from there. | An empty `channels.<name>.operators` |
| `chat_commands.<name>` | Being in the home chat no longer allows that custom command. | `chat_grants.<home chat>.command:<name>` |
| `chat_commands.<name>.allow` | An entry that was not a valid person, chat or group is gone. A custom command whose own name is not valid does not run at all. | `grants` with the people meant, and the command under a name of up to 64 lowercase letters, digits, `_` or `-` |
| `channels.<name>.default_chat_id` or `maintainer_channel_id` | The agent has one home chat and one lab chat, and another channel's no longer takes over when that one is off. Offers and questions are answered in those two. Or that chat id cannot be used: it was written as a number, or its channel let nobody in. | `routes` with that chat under a name of its own, and `send` with the messages it should get |
| `groups`, `grants` or another new key | It was in the config before it meant anything, so nobody had approved it. | The same key, once approved |

A command that was opened to one Discord channel also works in that channel's public threads now. A private Discord thread of a chat that searches everything now finds only its own history and that chat's.

## Revocation

The permission to publish on claude.ai lives in the launch settings, which `hermitd-start` builds at each start. It is there only while `artifacts.delivery` is `link` or the dashboard is on, with the default backend. After a change, the running session keeps the permission until the next start, but the publish guard refuses the calls at once.

This does not remove pages already published or change how they are shared. See [artifacts](config-reference.md#artifacts) and [security limitations](security.md#known-limitations).

Avoid shared hosts: a local user can reach Chrome’s debugging port or forge the loopback login header. Xvnc runs without `-auth`. The Linux phone test is the manual pre-merge gate; macOS hosts and WSL2 remain unverified by a live run.
