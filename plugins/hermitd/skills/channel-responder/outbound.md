Use this protocol for proactive notifications (`prompts/resident.md` § Operator Notification). Main owns sends and any `AskUserQuestion`; delegates return composed messages.

- **If no channel is enabled** (channels block absent, `channels === {}`, or every channel-config entry has `enabled === false` — exclude the `primary` string pointer when iterating):
  - If `push_notifications === true` in `config.json`, fire `PushNotification(message="<condensed one line, per `prompts/resident.md` § Operator Notification push format>", status="proactive")`. Push is best-effort; do not retry on failure.
  - Respond in conversation either way (the conversation response is the durable record).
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
  - Actionable content with technical detail → `{ "client": "<plain headline + the ask>",
    "maintainer": "<technical detail and figures only>" }`. When both audiences share a chat,
    the script sends both parts together. Neither part repeats the other.
  - add `"sensitive": true` for credential-bearing text (keeps it out of the searchable channel log).

  A notice about one open task adds `--task <id>` after `--notice`: the client part goes to that task's own chat, or the home chat when the task has none.

  Compose each version in the operator's configured `language` and apply §0 Message formatting
  to the completed message bodies before sending.

  The script prints `{ "status", "reason"?, "relay"?, "result" }`.
  - **`delivered`**: every leg landed. Done.
  - **`relay`**, or a `relay` field beside another status: this channel has no script send
    path. Send the client text, or the maintainer text when you sent only that, verbatim through `relay.channel`'s reply tool to
    `relay.chat_id`, then handle any other status as below. If that reply fails, treat the
    client leg as `undelivered`; the sender did not save it, so with an open record, pipe the client text into
    `.hermit/bin/hermitd-run task note .hermit <id>`; with none, the text is not kept.
  - **`error`** (`invalid_payload:…`): nothing was sent. Fix and re-run; do not push.
  - **`undelivered`**, or **`degraded`** when unreachable maintainer detail landed
    only in state/watchdog-events.jsonl: if `push_notifications === true`, fire
    `PushNotification(message="<condensed one line, per § Operator Notification push format>", status="proactive")`.
    The sender persists failed client text to state/watchdog-events.jsonl and reports `undelivered_saved` or `persistence_error` in the client result.
    On `reason: "no_reachable_channel"`, also respond in conversation with the part no chat took (the push above is the only push). With a channel enabled, this reason means that part found no chat: no home chat, empty `allowed_users`, unreadable config, the notice's own chat on a disabled channel, or a failed maintainer chat whose detail went only to state/watchdog-events.jsonl.
    For an empty `default_chat_id`, tell the operator to send the bot any message so it learns the chat; a pairing code in reply means pairing goes through `/hermitd:channel-setup`.
- Send a proactive notice through a channel reply tool only when the script returns `relay`, and never advise `/<channel>:access`: home chats are learned from pairing or a message, and the maintainer chat is reached by direct API POST, not `access.json` pairing (it is outbound routing for technical alerts, `docs/security.md` § Tiered disclosure, not reply routing).
