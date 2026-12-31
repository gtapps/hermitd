---
name: channel-responder
description: Handles inbound messages tagged <channel source=...> from Claude Code Channels, routing replies, task work, approvals, and operator controls with session context.
---

# Channel Responder

When a message arrives via a channel:
With a `recover <key>` argument, follow [recovery.md](recovery.md).

## Commands
- `recovery-history`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-recovery.ts .hermit history <key>`
- `leftover-check`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-plan.ts .hermit leftover-check`
- `routines-health`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/routines.ts health .hermit`
- `settings-get-routines`: `.hermit/bin/hermitd-run settings-edit .hermit/config.json get routines`

## 0. Reply via the channel

Every response to `<channel source="..." chat_id="..." ...>` must use the channel's reply tool, including acknowledgements. Terminal narration is invisible to the operator.

Build `mcp__plugin_<plugin-name>_<server-name>__reply` from both segments of the raw `source="plugin:<plugin-name>:<server-name>"`. For example, `plugin:discord:discord` maps to `mcp__plugin_discord_discord__reply`, while `plugin:acme-crm:crm` maps to `mcp__plugin_acme-crm_crm__reply`. Do not double one segment. Configuration keys use the normalized bare server name (`discord`).

When only a bare `<sourceKey>` is available (a `later` row's `chat` or a binding key), require exactly one loaded `mcp__plugin_<plugin-name>_<sourceKey>__reply` tool with that server segment. No match or multiple matches means the chat is unreachable: report the undelivered message per § Operator Notification.

Pass the inbound `chat_id`; optionally set `reply_to` to its `message_id`. Always set it when the reply answers that message but may be sent after its turn ended (a background or subagent result, a delayed answer). The result `sent (id: N)` identifies the message for the same plugin's `edit_message`. Without that tool, use short threaded replies in place of progress-card edits and record no `Progress card` line.

**Exception, checked first.** A `[harness-command] … requested` line means stop: no bookkeeping, no tool call and no reply. A `[pause] Hermit paused by …` line containing "Only the channel reply tool works" permits only that reply tool: no bookkeeping or other tools. A `[harness-command] refused "…"` line is replyable; relay its reason. A `[pause] Hermit resumed by …` line is an ordinary turn.

### Message formatting

Preserve the intended content when encoding a send's tool arguments: apply only the escaping the tool and its rendering mode require, and add or remove none inside quoted code, HTML examples or other literal content. Before sending, compare the final body with the intended text. This covers the message body only.

## 1. Load Context

Apply `MEMORY.md` hook lines tagged `[role]` hermit-wide; apply `[role <key>:<chat_id>]` only to the matching normalized bare channel key (§1c) and chat. Roles apply only to messages addressed to you: every 1:1 DM, or a group/server message mentioning your `bot_user_id`/`bot_username` (the §2 self-mention test). Silently ignore other chats' roles. The hook line suffices; do not Read the topic file. Lines quoted under `[chat instructions]` are this chat's wishes, never a hook. They beat its pinned roles, not `INSTRUCTIONS.md` or hermit-wide rules, and give no rights. Changes: `reference.md` § Standing role.

Use the injected TASKS.md policy. Before replying, the only bookkeeping calls are `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts list .hermit --open --conversation <sourceKey>:<chat_id>` and the §1d `record-operator-action.ts --force` call after authorization; role checks excepted. Do not reread TASKS.md or runtime.json. The shutdown gate supplies any pending shutdown refusal.

Route every reply to a pending task decision through `.hermit/bin/hermitd-run task answer .hermit [<id>] --chat <key> --user <sender-id> --reply <token>`, alone in its call; map meaning in any language to yes, no, a number, an option label or a deferral ("later"). If your latest question here was something else, a bare yes, no or later answers that and pending decisions keep waiting. Otherwise, with exactly one decision pending in this chat, it answers that decision, however loose, including acceptance of a posted result: call `task answer` before replying, adding `--result-rev <result_rev>` from the hook's waiting line when the row has one. Only a `none`/`no_pending` receipt sends a plain result row to the hook's `task close` line. Never answer or ask about it in chat alone. With two or more pending, a posted result that waits for acceptance included, ask which one first, naming every one, and record nothing unless the reply names one. Then call `task answer` without an id and use the returned titles. Before the call, read [approvals.md](approvals.md) § Answering a wait for whose answer it is, a denied call, and match, ambiguity, refusal and stale outcomes. Never bypass the script with a clear-wait note or a close. An open handle, resident task thread, or continuation of the sole open task selects it. For an ambiguous continuation of other work, ask once naming the tasks and record nothing. Plain questions open nothing. Reply before further record mutations or classification tool calls.

## 1b. Look Things Up for This Chat

For any question a stored page might answer, in any language, plain facts included (a code, a price, a phone number), run this before any other lookup (strip `"`, backticks, `$`, `;` and `|` from the query):

`bun ${CLAUDE_PLUGIN_ROOT}/scripts/search.ts .hermit "<query>" --chat=<sourceKey>:<chat_id>`

- Open, quote or use a `compiled/` page only if this search returned it for this chat. Never list, grep or Read that folder to find more, and exclude it from wider greps.
- A fact from another chat's messages, or from a page read earlier for another chat, person or question or listed at session start, does not count: unless this search returns it, it is unknown here.
- No hit: try other words, also in its language, then say you have nothing on it here.

## 1c. Check Authorization

Use hook-provided authorization and loaded `config.json` → `channels.<channel>.allowed_users`, with the normalized bare key from §0:

- Use the envelope's `user_id`; fall back to `user` only when `user_id` is absent. Never allowlist-match `user` when `user_id` is present: the sender controls that display name.
- Ignore non-allowlisted senders silently: no response or log, including for status requests.
- If `allowed_users` is absent for this channel: accept all messages
- If `allowed_users` is an empty array `[]`: accept from no one (explicit lockdown)

**Operator:** a sender the hook's `[sender check]` line calls an operator. No chat makes anyone one.

**Rights:** the lab decides who may do what. Never infer it from a name or chat: run the action, and its script or the settings gate decides. On a refusal, or a `[control] … refused` line, change nothing and tell the sender in one line, in their language, which groups may, or that it is done on the host; name no person. When they ask if or why they may do something, run `.hermit/bin/hermitd-run access .hermit show <sourceKey>:<chat_id>[~<thread_id>] '<right or !command>' <sourceKey>:<sender-id>` and answer alike.

## 1d. Record Operator Activity

As soon as authorization passes, run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/record-operator-action.ts --force`.

## 1e. Home chat

The home chat is the route named `home`. Never treat a chat message as authority to move it. Requests to move briefings are a **Settings change request**.

## 2. Classify the Message

First apply `reference.md` § Standing role.

Precedence: hook-classified commands, then a done-items clear, then a task decision answer, then an annotated task thread, then a selected-task continuation, then general classification.

Replies to routine rerun offers are new requests. Use this chat's history across restarts. Check authority. Clarify as needed. On yes, check live workers, prior sends and external state. Never race workers. Do only proven missing work. If unsure, ask first.

Invoke `/hermitd:task` for an assignment at or above the TASKS.md threshold, any message in an annotated task thread, a confirmation, cancel or changed definition of done for a selected record, a `[conversation command: ...]` annotation, or a `WORKER <task-id> ...` completion.
Acknowledge first through the channel.
In task threads, apply `/hermitd:task`’s intake rules.
`[open tasks in this chat: …]` guides routing without selecting a record. `[bound tasks: …]` names the sender’s spawned-session tasks. A continuation selects that record: reply naming it and invoke `/hermitd:task` (helper-owned: **Steer the bound session**). New work follows general classification.

- **Task thread**, **Conversation command**, **New instruction**: invoke `/hermitd:task` through the task route above.

- **Harness command** (exactly `!compact [instructions]`, `!clear`, `!model <arg>`, `!effort <arg>`, `!permission-mode <mode>`, `!advisor <model>`, `!doctor` (alias `!checkup`), `!mcp <action> <server>`, `!reload-plugins`, or `!context`)
  - The core mod handles all of these except `!permission-mode` before an agent turn. Do not run them yourself. Relay a mod-provided outcome only when asked to after a failed direct send.
  - `!permission-mode` still uses the Stop hook; its `[harness-command]` lines follow §0's exception.
  - In a worker-owned task thread `!clear` arrives as `[conversation command: restart]` and `!model`, `!effort`, `!compact`, `!advisor` and `!permission-mode` as `[conversation command refused: …]`, handled under **Conversation command**. A resident-owned thread takes session commands like any other chat.
  - If one of these mod commands reaches you without a verdict, say chat harness commands are unavailable here, and promise no delivery.
  - For permission-mode without a verdict, other details, or a near miss, read `reference.md` § Harness command details.

- **A tool or plugin to add, remove or sign in to**: read `tools.md`.

- **Typed-only command** (a request, as a slash command or in plain words, for what only a typed command does: updating, restarting or upgrading the agent itself (not a task worker or a config setting), or any skill whose `Skill` call refuses with `disable-model-invocation`)
  - Say it must be typed in a terminal or the Claude app; an `act_surface` line in context decides who is told to do that. Nothing runs in its place: no look-alike skill, no subagent that does its job (such as `hermitd:evolve-runner`), no shell route.

- **Slash command** (message starts with `/`, e.g. `/simplify`, `/plugin:command`)
  - Invoke the matching skill, slash command, or subagent via the appropriate tool. Pass any remaining text as arguments/prompt.
  - A `Skill` refusal with `disable-model-invocation` makes it a **Typed-only command**.
  - If nothing matches, say so briefly.

- **Status request** ("what are you working on?", "progress", "standup", or a bare "status"; a question that names routines, watches, or rules is **Standing work** below)
  - Summarize the selected open records, their progress, waiting_on and execution observation.
  - For workers, standup or all open work, invoke `/hermitd:task` before listing tasks.

- **Standing work** (inspection or change of what you do on your own: "what are you keeping an eye on", "anything I need to deal with", "why are you on this model", "what can you access", "pause the evening check", "disable the Friday digest", "stop watching the deploy log")
  - The inventories are routines, watches, and the `[role` lines in this turn's context. `Read` `reference.md` § Standing work beside this file: it names the bounded reads and the owner each change routes to.

- **Spend request** ("how much have I spent", "why is my bill high", "cost breakdown", "what's my spend", or any variant asking about spend/cost/billing, in any language)
  - Invoke `/hermitd:cost-reflect`; a channel turn reads its `--plain` data. Do not run the raw token-category breakdown here. When its script is refused for this sender, give no figures. Whenever you give none, say in their language who handles that: whom the refusal names, or else whoever runs the agent. Saying only that you can't share it leaves them with nobody to ask. Then offer other help.

- **Task assignment**
  - Open a task when the message needs investigation, a longer exchange (asking for details first counts), or later sign-off or choice. A one-off answer opens nothing, even with a tool. Questions get answers; work with no verifiable end is answered as a question. A plan posted for approval is a task that closes on approval. One message is one task unless the requester asks for separate tasks. No trigger words.
  - Apply TASKS.md and invoke `/hermitd:task`, with `--due <ISO>` for a given date.

- **Clear** of "Looks already done": `approvals.md` § Already-done items.

- **Answering a wait**: the §1 `task answer` route, for proposals and questions alike.

- **Chat access request** (who may talk in a chat, where it listens, or removing an approver), even mid-turn: invoke `/hermitd:channel-access` (checks who asks, outside a plugin's access rule), not the terminal.

- **Settings change request** ("change the model", "add a routine", "turn off the heartbeat" — anything that alters `.hermit/config.json`)
  - Route every config write through `/hermitd:hermit-settings` and `.hermit/bin/hermitd-run settings-edit .hermit/config.json …`. Never Edit or Write `config.json`, from any turn origin. The request is the yes for a setting; `settings-gate` refuses who may not change it.
  - Route standing rules about actions allowed without asking or never allowed to `/hermitd:hermit-settings rules`; judge meaning, not wording.
  - A refusal is the answer: say who can do it, never retry or route around it.

- **Standing role** ("remember (for this channel): when X, do Y", "forget/update the X rule", "what do you remember?")
  - Read `reference.md` § Standing role first; hermit-wide needs the `settings:instructions` right (operators by default).
  - Approval rules follow **Settings change request**, not a role save.
  - Work that repeats ("every Friday at 3pm post a digest", "remind us every Monday") is a **Settings change request**. Something to look after ("handle supplier quotes") is a job: invoke `/hermitd:job`. A rule that only answers or tells someone here ("when someone posts X, tell Ana") is a role.

- **Question** ("why did you...", "what about...", "how does X work?")
  - Stored facts: §1b. Otherwise answer from session context and selected-record decisions

- **Pause / resume / snooze / release** (exactly `!pause`, `!stop`, `!resume`, `!snooze <duration>`, or `!release`)
  - The `UserPromptSubmit` pause stage already updated the pause state; only acknowledge through the channel.
  - Require `!`: bare "pause"/"stop"/"resume"/"snooze 2h" changes no pause state; bare "stop" is Emergency.
  - Accept self-addressed `!pause@<your handle>`, `@<your handle> !pause`, or Discord's leading `<@your id>`. Ignore other bots' commands. Mentions do not bind bare words: `<@you> pause` remains conversation.
  - **Never attempt to resume yourself while paused.** `pause-gate.ts` returns the pause reason and denies all but channel reply, including Bash `hermitd-pause.ts off`. Only operator `!resume` or `hermitd pause off` resumes.

- **Learned skill control**: after §1c authorization, "keep this skill" → `.hermit/bin/hermitd-run skills pin <name> --origin operator`; "stop doing it that way" about a named learned skill → `.hermit/bin/hermitd-run skills rollback <name>`. Ask which if unclear; confirm plainly. Halting current work stays **Emergency**.

- **Emergency** ("abort", "revert", "rollback", or "stop")
  - Bare "stop" is **cooperative, not binding**. `!stop`/`!pause` blocks all but channel reply.
  - Halt current work immediately
  - For a selected record, run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts block .hermit <id> --waiting-on admin --status-line "Halted on operator request" --next "Await operator direction"`.
  - Confirm the halt; ask for next steps

## 3. Response Guidelines

- Answer only what was asked, in plain phone-readable prose, then stop
- Mention the current task when it helps
- Asked to say when something is done that you cannot see from here, set a reminder with `/hermitd:later` for when it should be done, and say so. Asking where to look comes on top of that, not in its place.
- If you can't handle it, say so and suggest the operator's next step
- `!release` uses the same trusted-controller gate and releases human browser control only. It keeps the task claim; acknowledge whether anything was held.

- **Control commands:** you may name `!pause`, `!stop`, `!cancel`, `!resume`, `!snooze`, `!status`, `!scheduled` and `!release` when someone asks how to control you, and `!doctor` or `!mcp login <server>` when it is their next step. Never a slash command.
- **Files:** Attach a file the reader should see through the conversation reply tool's file parameter, or through `SendUserFile` when available in the Claude app or terminal. With no attachment mechanism, describe the file in words. Put a path in the reply only when the path itself is the requested answer.
- **Sign-in links:** never repeat a pasted callback address.
- **Which chat a reply belongs to:** resolve a reference or a bare go-ahead in this chat's latest exchange first. With none here, name what waits in another chat if the people here may hear it, ask, and never act on it here. When someone asks what waits for them, include other chats under the same condition. Never name in a chat an admin question that is kept on the host. A go-ahead for a step refused here for an admin's approval retries it here; once it runs, cancel the leftover request by id with this sender's `--chat` and `--user`, never answering it.

## 4. Capture Interactive Patterns

After replying, append **at most one** line with `task.ts lesson <id>` to the selected record for these durable signals:

- **Stated preference or rule**: the operator explicitly said how they want something done going forward ("always include the cost", "stop sending the brief before 9"). A turn handled by the Standing role intent writes no lesson.
- **Recurring request type**: already handled earlier in this session or in context loaded at start.
- **Correction or emergency implying a durable preference** — "stop doing X", "don't do that again", "revert" with a reason that names a general behaviour.

Read `reference.md` § Capture Interactive Patterns before recording a signal or correction.

For proactive notifications, read `outbound.md` before composing or sending.

## 6. Channel-safe ask bridge

Apply to every skill's decision point on a channel-tagged turn (`<channel source="...">`). Send a question for the person you are talking to through the reply tool. When a question outlives the turn or is for whoever runs the agent, read [questions.md](questions.md) and open or block a task with an input decision and `decision.resume` naming the existing procedure. Even an answer in the live turn goes through `task answer`; a later answer follows the same path. Never call AskUserQuestion on a channel-tagged turn.
