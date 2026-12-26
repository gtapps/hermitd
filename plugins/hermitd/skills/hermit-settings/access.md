# Who may do what, and where messages go

## access

Four settings, changed together or one at a time. `groups` names people. `grants` says who may ask for or do something. `routes` names chats. `send` says which chats get the messages the agent starts. A grant opens no chat, and a route gives nobody a right. The keys, the actions and the kinds of message are in [the configuration reference](../../docs/config-reference.md#access-and-delivery).

### Change it

1. Work out the proposal from the request: the people as `<channel>:<user id>`, the action, the chat as `<channel>:<chat id>` and the kind of message. Take IDs from the message, `access show` or the channel, never from a display name alone. Ask when a person or chat is unclear. See what holds now with `.hermit/bin/hermitd-run access .hermit show <conversation key>` and `access .hermit routes`.
2. Offer both halves when the request covers both. "Finance handles costs" means who may ask about costs and which chat hears about them. Either half alone is fine when that is what they want.
3. Preview it. The proposal goes on stdin in a heredoc with a quoted tag:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup preview <<'EOF'
   {"grants":{"see_costs":["operators","finance"]}}
   EOF
   ```

   Each entry replaces the one of that name, so keep what should stay: `["finance"]` alone takes the right from the operators. `null` removes an entry. An empty list is a choice someone made. Keep it unless they ask to change it.
4. Show them the result in their language: each change with what was there before, the people and chats by name with their IDs, and every line in `say` as it is meant. With `existing_groups`, say who is already in each group. With `unreachable`, say which chat the agent cannot write to.
5. With `reused`, a name in use would change its meaning. Show everything in `used_by` and ask whether all of it should follow. When something should stay as it is, use a new name and preview again.
6. After their yes, save the same proposal with the digest. Add `--reuse <name,name>` with exactly the names in `reused`:

   ```bash
   .hermit/bin/hermitd-run settings-edit .hermit/config.json access-setup apply <digest> <<'EOF'
   {"grants":{"see_costs":["operators","finance"]}}
   EOF
   ```

   It raises the native permission prompt and saves everything or nothing. `stale_proposal` means the settings moved since the preview: preview again and show what changed. `not_converted` means the upgrade has not reached these settings yet, and `waiting_for_owner` that the owner adopts the ones already there on the host first. A refusal is the answer; never write the keys another way.
7. When a chat now gets messages, send one test line to it with `.hermit/bin/hermitd-run channel-send .hermit --route <route> '<text>'` and say whether it arrived. A failure means the bot is not in that chat or may not write there.

A person named in a group still has to be let in on the channel. When `access show` lists them under `not_admitted`, say so and offer `/hermitd:channel-access`.

### Starting points

Examples to adapt with real IDs. Leave out what they do not need. With nothing set, operators hold these rights and technical details, spending, the agent's own questions and its sign-in stay on the host.

**One person runs the agent and wants everything in the home chat:**

```json
{"send":{"technical":["home"],"spend":["home"],"operator_question":["home"],"maintenance":["home"]}}
```

**A lab outside the client's chat.** It works on the host, so nothing is needed. With a private chat of its own, on any channel:

```json
{"groups":{"lab_team":["slack:U1"]},
 "grants":{"technical_detail":["operators","lab_team"],"see_costs":["operators","lab_team"],"decide":["operators","lab_team"],"agent_login":["operators","lab_team"]},
 "routes":{"lab_chat":{"to":"slack:C1","private":true}},
 "send":{"technical":["lab_chat"],"spend":["lab_chat"],"operator_question":["lab_chat"],"maintenance":["lab_chat"],"agent_login":["lab_chat"]}}
```

**The client's point person for support** can pause and resume the agent and see how it is doing, with no say over settings or costs:

```json
{"groups":{"support_lead":["slack:U2"]},
 "grants":{"pause":["operators","support_lead"],"resume":["operators","support_lead"],"stop":["operators","support_lead"],"status_detail":["operators","support_lead"]}}
```

**Finance handles costs:**

```json
{"groups":{"finance":["slack:U3"]},"grants":{"see_costs":["operators","finance"]},"routes":{"finance":{"to":"slack:C8"}},"send":{"spend":["finance"]}}
```
