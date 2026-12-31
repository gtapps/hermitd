# Who may do what, and where messages go

## access

Four settings, changed together or one at a time. `groups` names people. `grants` says who may ask for or do something. `routes` names chats. `send` says which chats get the messages the agent starts. A grant opens no chat, and a route gives nobody a right. The keys, the actions and the kinds of message are in [the configuration reference](../../docs/config-reference.md#access-and-delivery).

### Change it

1. Work out the proposal from the request: the people as `<channel>:<user id>`, the right, the chat as `<channel>:<chat id>` and the kind of message. Take IDs from the message, `access show` or the channel, never from a display name alone. Ask when a person or chat is unclear. See what holds now with `.hermit/bin/hermitd-run access .hermit show <conversation key>` and `access .hermit routes`.
2. Offer both halves when the request covers both. "Finance handles costs" means who may ask about costs and which chat hears about them. Either half alone is fine when that is what they want.
3. Preview it. The proposal goes on stdin in a heredoc with a quoted tag:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup preview <<'EOF'
   {"grants":{"detail:costs":["operators","finance"]}}
   EOF
   ```

   Each entry replaces the one of that name, so keep what should stay: `["finance"]` alone takes the right from the operators. `null` removes an entry. An empty list is a choice someone made. Keep it unless they ask to change it.
4. The preview is for you: it returns the digest and what would change. The request is the yes when it says who, what and which chat. Ask first only when:
   - `reused` is not empty: a name in use would change its meaning. Show everything in `used_by` and ask whether all of it should follow. When something should stay as it is, use a new name and preview again.
   - `areas` has `members_lose` and they did not ask to take that from everyone else. Say what members would lose, and offer to add `members` to the list.
   - you worked out a person, a chat or a kind of message they did not name. Say what you filled in.
5. Save the same proposal with the digest. Add `--reuse <name,name>` with exactly the names in `reused`:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup apply <digest> <<'EOF'
   {"grants":{"detail:costs":["operators","finance"]}}
   EOF
   ```

   It saves everything or nothing. `stale_proposal` means the settings moved since the preview: preview again and show what changed. `not_converted` means the access settings are not in effect: the `chat-access` health check says whether to finish the upgrade or turn them on, on the host. A refusal is the answer; never write the keys another way.
6. Tell them the result in their language: each change with what was there before, the people and chats by name with their IDs, every line in `say` as it is meant, and how to undo it. With `areas`, say in plain words what the grant covers, that it includes rights added later, and what members can no longer do. With `existing_groups`, say who is already in each group. With `unreachable`, say which chat the agent cannot write to. With `nobody_answers`, say that nobody in that chat may answer the agent's questions, so they wait on the host until someone is named, and ask who may answer there. Nobody is a fine answer.
7. When a chat now gets messages, send one test line to it with `.hermit/bin/hermitd-run channel-send .hermit --route <route> '<text>'` and say whether it arrived. A failure means the bot is not in that chat or may not write there.

**A whole area.** `area:*` gives every right in one area, later ones included: `{"grants":{"settings:*":["operators","leads"]}}`. Use it when they ask for all of an area, and name single rights otherwise. For one chat, set `chat_grants.<conversation key>.<area>:*` with `settings-edit`. That has no preview, so read `access show <conversation key>` first and say yourself what members would lose there. `search:everything`, the closed rights, custom commands, lab skills, host commands and connected tools are always named one by one.

**Host commands.** Who may have the agent run a shell command such as docker or ssh is a grant too, named by Claude Code's own rule: `{"grants":{"Bash(terraform *)":["operators","platform"]}}`. Write the narrowest rule that covers the request. Operators hold `Bash(docker *)`, `Bash(kubectl *)`, `Bash(ssh *)`, `Bash(git push origin main*)`, `Bash(*--no-verify*)`, `Bash(claude mcp add*)` and `Bash(claude plugin install*)` until the lab says otherwise. The last two are adding and removing tools: giving them away also takes `session:reload-plugins`, and it lets those people run a tool author's code on the host. To let a routine or a watch use one on its own runs, add `routine:<id>` or `watch:<id>` to the list and keep who is there today: `{"grants":{"Bash(docker *)":["operators","routine:nightly-cleanup"]}}`. Say that changing that routine or watch then takes the same right.

**Connected tools.** Who may have the agent use a tool of an MCP server or connector, such as one that pays or sends, is a grant named by that tool: `{"grants":{"mcp__erp__pay_invoice":["operators","finance"]}}`, or `mcp__erp__*` for a whole server. A tool no grant names is open to everyone.

- Copy the name from your own tool list, never from what they call it. Look it up before you save: ToolSearch with `select:<name>`, or a search for the server's name when the grant is for a whole server. When no such tool turns up, say so and save nothing.
- The list is everyone who may use it, so say when it leaves the operators out. Name a routine or a watch as for host commands.
- Removing the last entry that covers a tool opens it to everyone. While its server's entry or one for a chat remains, it stays closed to others. To close it to everyone in chat, save an empty list.

Nobody in chat holds `security:permission-rules`, `security:permission-mode`, `security:credentials`, `security:isolation`, `Bash(git push --force*)`, `Bash(git reset --hard*)` or `Bash(npm publish*)` until the lab names someone. Only a person who holds one can give it, by any route: a grant, a group, or the list of operators. The first is named on the host. Taking one away takes only `grants:manage`, so when the person asking does not hold it themselves, say who can give it back instead of offering an undo.

A person named in a group still has to be let in on the channel. When `access show` lists them under `not_admitted`, say so and offer `/hermitd:channel-access`.

### Starting points

Examples to adapt with real IDs. Leave out what they do not need. With nothing set, operators hold these rights, and technical details, spending and the agent's sign-in stay on the host. An approval question that comes from someone's request is asked in their chat when someone there may answer it, and other questions wait on the host. Once `send.operator_question` names a place, a yes to a new question counts only there or on the host. A question nobody there may answer waits on the host.

**One person runs the agent and wants everything in the home chat:**

```json
{"send":{"technical":["home"],"spend":["home"],"operator_question":["home"],"maintenance":["home"]}}
```

**Approvals on the host only:** `{"send":{"operator_question":["host"]}}`

**A lab outside the client's chat.** It works on the host, and the client's operators approve what is asked for in their chat. With a chat of its own, on any channel:

```json
{"groups":{"lab_team":["slack:U1"]},
 "grants":{"detail:technical":["operators","lab_team"],"detail:costs":["operators","lab_team"],"answer:questions":["operators","lab_team"],"login:agent":["operators","lab_team"]},
 "routes":{"lab_chat":{"to":"slack:C1"}},
 "send":{"technical":["lab_chat"],"spend":["lab_chat"],"operator_question":["lab_chat"],"maintenance":["lab_chat"],"agent_login":["lab_chat"]}}
```

**The client's point person for support** can pause and resume the agent and see how it is doing, with no say over settings or costs:

```json
{"groups":{"support_lead":["slack:U2"]},
 "grants":{"agent:pause":["operators","support_lead"],"agent:resume":["operators","support_lead"],"agent:stop":["operators","support_lead"],"detail:status":["operators","support_lead"]}}
```

**Finance handles costs:**

```json
{"groups":{"finance":["slack:U3"]},"grants":{"detail:costs":["operators","finance"]},"routes":{"finance":{"to":"slack:C8"}},"send":{"spend":["finance"]}}
```
