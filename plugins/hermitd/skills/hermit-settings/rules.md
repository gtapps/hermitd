# Approval rules

Manage standing classifier rules for this hermit, not a single chat. Use the channel reply tool for channel turns and ordinary conversation in the terminal. When someone asks why a step opens a permission prompt, or wants it to stop, follow [Stop a prompt](#stop-a-prompt) instead of the numbered steps.

1. **Authority.** Every change to these rules or to `permissions` takes the `security:permission-rules` right, which nobody in chat holds until the lab names someone. A terminal turn may do it too. The settings gate checks the message's sender when you save, so never decide it from a name or from the chat. When it refuses, say in plain words who may set this, as the refusal names them, and stop.
2. **Passing remarks.** A one-off instruction such as "don't push until I review" stays conversational; do not save it as a standing rule. If persistence is unclear, ask. Add or widen a rule only when the person asked for that rule. When you think one would help, offer it and wait.
3. **Choose a list.** `environment` describes trusted context; `allow` permits classifier-reviewed actions; `soft_deny` blocks absent direct operator intent; `hard_deny` blocks unconditionally. Discuss scope or consequences when the intent does not select one. Wanting to approve a result in chat before it goes out needs no `permissions.ask` entry: their yes there is the approval. Who may have the agent run a shell command is a grant, not a rule here: use [access.md](access.md). Add an ask entry only when the operator asks for a prompt before every use of a tool, and say first what it does where they write: see [Who can answer a prompt](#who-can-answer-a-prompt).
4. **Compose.** Write one narrow sentence naming the action, its target, and the reason. Avoid broad unintended exceptions.
5. **Critique.** Run `.hermit/bin/hermitd-run operator-auto-mode critique --list <list> --text '<sentence>'`, shell-quoting the exact sentence. Treat the critique as wording advice, not enforcement. If you revise it, critique the revised sentence again or explicitly label it unchecked. On `unchecked`, tell the operator it could not be checked.
6. **Show.** Tell the person the exact sentence and its list. When they asked for the rule in those terms, save it. When you chose its scope, ask first. For `allow`, explain that it cannot lift native ask or deny rules; inspect `permissions.ask` in the project's `.claude/settings.json` and `.claude/settings.local.json`, and name any ask rule the action hits.
7. **Save.** Read `.hermit/claude-settings.json`; if absent, create an object with Write. Use Edit or Write to add the sentence to its `autoMode` list, creating the list with `"$defaults"` first when absent. Preserve all other keys and entries. A refusal is final, with no retry or workaround. Never use a script or shell to write the settings file.
8. **Validate.** Run `.hermit/bin/hermitd-run operator-auto-mode check`. Report `quiet_restart` as taking effect after the next quiet restart and `next_start` as taking effect at the next start. A `soft_deny` or `hard_deny` sentence then also reaches local helpers launched after that, but not ones already running, helpers launched with `--environment` or sessions opened through the Remote Control gate; `allow` and `environment` stay with the main agent. Report an invalid result rather than claiming success.
9. **List.** When asked to list rules, distinguish saved operator rules in `.hermit/claude-settings.json` from currently running rules in `.hermit/state/claude-settings.overlay.json`. The overlay includes generated entries and reflects the last launch, not an unswitched edit.
10. **Remove.** Identify the one named saved sentence, ask which if ambiguous, and delete only that entry using the same check. Preserve `"$defaults"` and all other entries.
11. **Hardened.** If the Edit or Write is denied by the install, report "locked on this install". Do not retry or use another path.

## Stop a prompt

Anyone admitted may ask why a step prompts. Removing an entry takes the same right as step 1. A setting never prompts: it is saved, or refused with who may change it.

1. **Find the source.** A connector tool can prompt through its organization's policy. Say so and offer no removal, even when an ask entry also matches.
2. **Find the entry.** Otherwise look for every `permissions.ask` entry that matches the step, since one step can match several and each one left still prompts. Check the project's `.claude/settings.json` and `.claude/settings.local.json`, then `.hermit/claude-settings.json`, then the user's `~/.claude/settings.json`.
3. **Name and offer.** Say which rule or rules ask, and that they ask on every use, whatever was agreed in chat. Offer to remove them: that stops the prompt for everyone, and auto mode still checks the step. An `allow` sentence does not lift an ask entry, so do not offer one in its place.
4. **Remove.** On a yes, or when the request already was to remove it, delete only the entries you named with Edit. When it is refused, say who can remove them; step 11 applies. A change in `.hermit/claude-settings.json` takes effect at the next start, one in the other files at once. The user's file covers every project on the machine, so say that before editing it.
5. **No entry matches.** Say you found no rule for it. When auto mode keeps blocking a routine step, save an `allow` sentence through the numbered steps above.

## Who can answer a prompt

- **In chat**, a prompt stays open for 60 seconds, and only when the person who wrote holds `work:permission-prompt` and a channel can deliver Allow and Deny to someone. On a channel without those buttons, a step with an ask rule never runs from chat. Say that before adding one, and offer a grant instead ([access.md](access.md)): it decides who may ask for the step, and needs no button.
- **At the terminal or in the Claude app**, a prompt waits for the person who wrote.
- **A routine, a watch and a helper** never wait. The step is refused at once and reported.
- **Helpers that should wait.** When the lab answers its helpers' prompts in the Claude app or at the terminal, set `permissions.denyInsteadOfPrompting` to `false` in `.hermit/claude-settings.json`. It takes the right in step 1, and helpers started after the agent's next start wait for an answer, however long it takes.
- **Refuse every prompt.** `true` there makes the agent refuse at once in every chat and at the terminal too.
