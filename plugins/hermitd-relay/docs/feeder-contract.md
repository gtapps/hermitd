# Feeder contract

The relay channel (`server.ts`) knows no chat platform and no agent front end. Anything that serves this small HTTP contract can feed it: the OpenClaw plugin in `openclaw/`, the ACP adapter in `acp/`, or a front end you write yourself. A feeder can be written in any language.

## Transport

- Plain HTTP. Every request carries `Authorization: Bearer <secret>`. Answer any other request with `401`.
- JSON bodies and answers, UTF-8.
- The relay is the only client. It long-polls one feeder at a time per configured entry.

## Identifiers

- `chat_id`: a string the feeder chooses. It must be stable for one conversation and unique across feeders. Start it with a prefix that names the feeder or platform (`matrix:`, `acp:`), because the relay routes outbound calls by prefix when it has not yet seen the chat inbound.
- `message_id`, `thread_id`, `user_id`: opaque strings, passed back unchanged.

## Routes

### `GET /events?wait=<seconds>` (required)

Long poll. Answer as soon as at least one event is queued, or with an empty list after `wait` seconds (the relay asks for 25; cap it at 55).

```json
{ "events": [
  { "chat_id": "matrix:room:!abc:example.org", "message_id": "$ev1", "thread_id": null,
    "user_id": "@alice:example.org", "user": "Alice", "text": "hello", "ts": "2026-12-14T12:00:00.000Z",
    "attachments": [{ "id": "a1b2", "name": "photo.png", "mime": "image/png", "kind": "image", "size": 1234 }] }
] }
```

Deliver each message once. The relay drops events from senders outside its `allowed_users`. By default it turns `yes <code>` / `no <code>` into a permission answer when an allowed sender writes it in a chat listed in `permission_chats`. The event's `chat_id` must equal the listed one exactly, and `thread_id` is ignored. From any other chat, or with `native_permission_user` set, the text remains ordinary chat input.

### `POST /send` (required)

```json
{ "chat_id": "...", "text": "...", "thread_id": "optional", "reply_to": "optional message_id",
  "files": [{ "name": "a.png", "data_b64": "..." }] }
```

Feeders ignore unknown request fields. The optional boolean `notice` marks a script message sent without a reply target or wake token. When true, deliver it normally without counting it as an answer to an open prompt. Omission or false keeps ordinary send behavior.

Answer `{ "ok": true, "message_id": "..." }` or `{ "ok": false, "error": "<token>" }`. A feeder may ignore `reply_to`.
The reply tool accepts an optional boolean `final`. Omitted or false leaves streaming open. For targeted replies without a lifecycle origin, the relay omits the flag and keeps ordinary delivery, including threads and files.

For a lifecycle prompt, only a targeted, nonempty text acknowledgment can use `final: true`. Reject threads, files and late acknowledgments before emission. The feeder checks the exact open target and ends the turn after the text streams. A stale target returns `stale_reply` without delivery. Direct command senders can still finish a matching foreground prompt without lifecycle negotiation.

An ordinary send (without `late`) that the feeder cannot deliver because no prompt is open and no route is declared returns `no_open_turn_and_no_out_route`.
A notice may carry `wake` with a one-use token. Only the matching wake turn in that chat can accept it. Otherwise return `{"ok":false,"error":"no_wake_turn"}` without using another route.

### `POST /edit` and `POST /react` (optional)

`{ "chat_id", "message_id", "text" }` and `{ "chat_id", "message_id", "emoji" }`. Answer `{ "ok": true }`, or `{ "ok": false, "error": "..." }` when the front end has no such action.

### `POST /plan` (optional)

`{ "chat_id": "chat:A", "items": [{ "text": "Fix the login page", "status": "in_progress" }] }` shows the chat's current task list. `status` is `pending`, `in_progress` or `completed`. Each call carries the whole list and replaces the previous one, and an empty list clears it. It never answers or ends a prompt.

Answer `{ "ok": true }` once written, or `{ "ok": false, "error": "..." }`. A front end without a task list can leave the route out: the relay reads `404` as `not_supported`.

### `GET /attachment?id=<id>` (required when events carry attachments)

The file bytes for an attachment id from an event, or `404`. Serve only ids you issued.

### `GET /status` (optional)

A self-check: `{ "ok": true|false, "kind": "...", ... }`. Include no secrets: the relay passes the first 500 characters of it to the operator. The relay polls it every 5 minutes. When a reachable feeder answers `ok: false`, the relay alerts the operator once through the agent's own channel, and once more when it recovers. `404` counts as healthy.

Add `"claiming": ["<chat_id>", ...]` when the feeder relays only a fixed set of chats: every `chat_id` it can send events for, spelled as in those events. The relay alerts the operator once about each chat in `permission_chats` routed to this feeder that is missing from the list, because answers there will not count. Leave the field out when the feeder cannot list its chats. The relay then does not check. It also skips feeders with `native_permission_user` set, and waits while the feeder answers `ok: false`.

Add `"senders": "front_end"` when the feeder does not say which person wrote, so all its events carry one shared `user_id`. The agent then refuses to add or remove a person for its chats and says that the front end decides.

### `POST /idle` (optional)

Sent by the relay's Stop hook, to feeders whose config entry has `"turn_end": true`, when the agent finishes a turn. A front end that waits for the end of a turn, such as ACP, closes its open turns here. Answer `{ "ok": true }`.

### `POST /permission` (opt-in)

Set `native_permission_user` on a feeder to a trusted sender ID in its effective `allowed_users`. This replaces text permission delivery and disables text answers on that feeder. Ordinary events remain chat input. Other feeders retain their own settings.

```json
{ "user_id": "operator", "request_id": "abcde", "tool_name": "Bash", "description": "List files", "input_preview": "ls" }
```

The relay sends one request per eligible feeder without waiting to notify other destinations. Only show it to the named user in an unambiguous active conversation. Hold the HTTP response for a structured selection, then return `{ "request_id": "abcde", "behavior": "allow" }` or the same with `"deny"`. Return `{}` for no decision. Never infer a decision from chat text or forward the request to an alternate route.

The first matching decision consumes the request. Discard outstanding work when the connection closes, the turn ends or the two-minute deadline expires. No decision leaves other approval paths available.

### Command menus (optional)

A relay supporting command discovery sends `X-Relay-Describe: 1` on event polls. Only after seeing this header may a feeder queue `{"type":"describe","chat_id":"chat:A","user_id":"user"}`. For an allowed sender the relay answers with `POST /describe` and `{"chat_id":"chat:A","commands":[{"name":"help","description":"List available commands"}]}`. A failed lookup gives an empty list. After the chat commands the list may add the agent's skills, each marked `"kind":"skill"`. Send a picked skill as ordinary message text, `/name args`, never as a command; entries without `kind` are chat commands. A feeder may show, hide or ignore skill entries. The relay caches a sender's list for five minutes per feeder and chat. The menu grants no access. Each command still goes through the agent's checks.

### Deferred replies (optional)

A relay that supports deferred replies sends `X-Relay-Lifecycle: 1` on event polls. Other feeders can ignore it. A participating feeder marks each supported unthreaded prompt with `deferred: true` and gives it a unique, never reused `message_id`. On completion return a control event through the same stream:

```json
{"type":"closed","chat_id":"chat:A","message_id":"origin","outcome":"ended"}
```

Only a normally ended prompt with a text reply qualifies as `ended`. Use `cancelled` for cancellation, replacement or an unanswered timeout, except for the `replaced` outcome below. A control event cannot create a prompt. The relay records closure only for a matching authorized prompt and echoes processed IDs in the next poll's `X-Relay-Closed` header (comma-separated, percent-encoded IDs, at most 64 per batch and 4096 bytes including separators). Repeat unconfirmed closures while connected. Allow a short bounded wait for confirmation before ending the client turn. A lost closure never grants permission to deliver.

The relay stores one immutable text result per ended origin privately. It reuses `POST /send` with `late: true`, `reply_to` naming the closed origin, and `contact_id` only when an authorized prompt is open in that conversation. Verify the exact open contact and emit a distinct assistant message without answering that prompt. With no open prompt, a feeder may emit a separate response in the same connected conversation if the client supports agent-initiated work. It must not end any newer prompt. A feeder may also deliver through a route the operator declared for late results and return `ok: true` with a `via` token. Otherwise return `{ "ok": false, "error": "wait" }` before emitting anything. Use no destination the operator did not declare. Return `ok: true` only after writing. A lost response leaves delivery uncertain. Permissions, threads, files and ordinary script sends do not participate; a script send with `HERMIT_LATE=1` uses the same late delivery.

### Independent conversation messages (optional)

A relay offering independent text messages adds `X-Relay-Messages: 1` to lifecycle polls. A feeder supporting the operation below may mark unthreaded prompts `conversation_messages: true` alongside `deferred: true`. Only advertise stable, private conversation IDs that remain bound to one sender across restarts. Never reuse them for another recipient. The relay records the authorized conversation independently of prompt closure. Existing reply eligibility stays unchanged.

For a prompt marked this way, a feeder that knows a newer message took its place without anyone stopping it may close it with `"outcome":"replaced"` and an optional short `quote` of the original message. Replies to that prompt are then sent through `/publish` as separate messages that start with the quote. Identical text is sent once. When the person stops the conversation, close every replaced prompt again with `cancelled`. The relay then refuses further replies and withdraws the ones still waiting. If the two cannot be told apart, use `cancelled`. An older relay treats `replaced` as `cancelled`.

`POST /publish` takes `chat_id`, `text`, an opaque `delivery_id` (64 lowercase hex characters) and, during an authorized prompt, its exact `contact_id`. It has no reply target. Emit a distinct assistant message without satisfying or closing any prompt, consuming a wake token or answering a permission. Require the exact negotiated contact when one is open. Otherwise use the same idle delivery policy as late replies. This separate endpoint prevents an older feeder interpreting a message as a foreground reply.

Return `ok: true` only after a write, with an optional `via` route token. Use `{ "ok": false, "error": "wait" }` only for a temporary refusal before emission. Return `{ "ok": false, "error": "uncertain" }` if a downstream write may have happened. The relay never automatically replays ambiguous writes. Withdrawal acts on the local queue and cannot recall an emitted message.
