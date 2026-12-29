Use this protocol for proactive notifications (`prompts/resident.md` § Operator Notification). Main owns sends and any `AskUserQuestion`; delegates return composed messages.

- **If no channel is enabled** (channels block absent, `channels === {}`, or every channel-config entry has `enabled === false` — exclude the `primary` string pointer when iterating):
  - If `push_notifications === true` in `config.json`, fire `PushNotification(message="<one line>", status="proactive")`. Push format: ≤200 chars, no markdown, what to do first. Push is best-effort; do not retry on failure.
  - Respond in conversation either way (the conversation response is the durable record). A decision stays open.
- **If at least one channel is enabled**, compose the audience version(s) and deliver them in one
  call — do not resolve the channel yourself, the script owns routing:
  ```
  .hermit/bin/hermitd-run channel-send .hermit --notice
  ```
  with a JSON payload on stdin:
  - plain, client-safe notice → `{ "client": "<text>" }`
  - `{ "maintainer": "<text>" }` **alone**: only notices with no client-facing consequence
    (spend detail, FYI diagnostics, or explicitly mandated maintainer-only sends).
    Any decision, reply or operator action requires a plain client version.
  - `"kind"` says what the message is when it is not a briefing with technical detail; the lab decides which chats each kind reaches:
    `spend` (figures), `maintenance` (upgrades, doctor and checks), `operator_question` (a question for whoever runs the agent), or a kind the lab named.
  - Actionable content with technical detail → `{ "client": "<plain headline + the ask>",
    "maintainer": "<technical detail and figures only>" }`. When both audiences share a chat,
    the script sends both parts together. Neither part repeats the other.
  - add `"sensitive": true` for credential-bearing text (keeps it out of the searchable channel log).

  A notice about one open task adds `--task <id>` after `--notice`: the client part goes to that task's own chat, or the home chat when the task has none.
  A question for whoever runs the agent is `--task <id>` with `{ "maintainer": "<the question>", "fallback": "primary" }`: the script asks in the place the lab chose, and tells the task's chat only that an answer is awaited. With no place chosen it asks in the task's own chat when someone there may answer, otherwise on the host, so leave out what that chat should not read. Never put that question in another chat yourself. When the result has `origin`, send its `text` to its `chat` with the reply tool.

  Compose each version in the operator's configured `language` and apply §0 Message formatting
  to the completed message bodies before sending.

  The script prints `{ "status", "reason"?, "relay"?, "result" }`.
  - **`delivered`**: every leg landed. Done. With `reason: "host_only"` the lab sends that kind to no chat, so it waits on the host: do not repeat it in any chat.
  - **`relay`**, or a `relay` field beside another status: this channel has no script send
    path. Send the client text, or the maintainer text when you sent only that, verbatim through `relay.channel`'s reply tool to
    `relay.chat_id`, and to each chat in `relay.also`, then handle any other status as below. If that reply fails, treat the
    client leg as `undelivered`; the sender did not save it, so with an open record, pipe the client text into
    `.hermit/bin/hermitd-run task note .hermit <id>`; with none, the text is not kept.
  - **`error`** (`invalid_payload:…`): nothing was sent. Fix and re-run; do not push.
  - **`undelivered`**, or **`degraded`**: a chat the notice was meant for did not get it. The host keeps the text
    (state/watchdog-events.jsonl; the client result reports `undelivered_saved` or `persistence_error`), and a pending
    question stays open and is tried again. Do not repeat the text in this or any other chat: say here only that a
    message could not be delivered and that the owner can read it on the host. In a terminal conversation you may show it.
    If `push_notifications === true`, push that same line without the text.
    With no home chat saved, tell the operator to send the bot any message so it learns the chat; a pairing code in reply means pairing goes through `/hermitd:channel-setup`.
- Send a proactive notice through a channel reply tool only when the script returns `relay`, and never advise `/<channel>:access`: home chats are learned from pairing or a message, and the other chats are reached by direct API POST, not `access.json` pairing.
