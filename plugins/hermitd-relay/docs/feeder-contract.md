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

Deliver each message once. The relay drops events from senders outside its `allowed_users`. By default it turns `yes <code>` / `no <code>` from allowed senders into permission answers. With `native_permission_user` set, those messages remain ordinary chat input.

### `POST /send` (required)

```json
{ "chat_id": "...", "text": "...", "thread_id": "optional", "reply_to": "optional message_id",
  "files": [{ "name": "a.png", "data_b64": "..." }] }
```

Answer `{ "ok": true, "message_id": "..." }` or `{ "ok": false, "error": "<token>" }`. A feeder may ignore `reply_to`.
The reply tool accepts an optional boolean `final`. Omitted or false leaves streaming open. For targeted replies without a lifecycle origin, the relay omits the flag and keeps ordinary delivery, including threads and files.

For a lifecycle prompt, only a targeted, nonempty text acknowledgment can use `final: true`. Reject threads, files and late acknowledgments before emission. The feeder checks the exact open target and ends the turn after the text streams. A stale target returns `stale_reply` without delivery. Direct command senders can still finish a matching foreground prompt without lifecycle negotiation.

An ordinary send (without `late`) that the feeder cannot deliver because no prompt is open and no route is declared returns `no_open_turn_and_no_out_route`.
A notice may carry `wake` with a one-use token. Only the matching wake turn in that chat can accept it. Otherwise return `{"ok":false,"error":"no_wake_turn"}` without using another route.

### `POST /edit` and `POST /react` (optional)

`{ "chat_id", "message_id", "text" }` and `{ "chat_id", "message_id", "emoji" }`. Answer `{ "ok": true }`, or `{ "ok": false, "error": "..." }` when the front end has no such action.

### `GET /attachment?id=<id>` (required when events carry attachments)

The file bytes for an attachment id from an event, or `404`. Serve only ids you issued.

### `GET /status` (optional)

A self-check: `{ "ok": true|false, "kind": "...", ... }`. Include no secrets: the relay passes the first 500 characters of it to the operator. The relay polls it every 5 minutes. When a reachable feeder answers `ok: false`, the relay alerts the operator once through the agent's own channel, and once more when it recovers. `404` counts as healthy.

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

A relay supporting command discovery sends `X-Relay-Describe: 1` on event polls. Only after seeing this header may a feeder queue `{"type":"describe","chat_id":"chat:A","user_id":"user"}`. For an allowed sender the relay answers with `POST /describe` and `{"chat_id":"chat:A","commands":[{"name":"help","description":"List available commands"}]}`. A failed lookup gives an empty list. The relay caches a sender's list for five minutes per feeder and chat. The menu grants no access. Each command still goes through the agent's checks.

### Deferred replies (optional)

A relay that supports deferred replies sends `X-Relay-Lifecycle: 1` on event polls. Other feeders can ignore it. A participating feeder marks each supported unthreaded prompt with `deferred: true` and gives it a unique, never reused `message_id`. On completion return a control event through the same stream:

```json
{"type":"closed","chat_id":"chat:A","message_id":"origin","outcome":"ended"}
```

Only a normally ended prompt with a text reply qualifies as `ended`. Use `cancelled` for cancellation, replacement or an unanswered timeout. A control event cannot create a prompt. The relay records closure only for a matching authorized prompt and echoes processed IDs in the next poll's `X-Relay-Closed` header (comma-separated, percent-encoded IDs, at most 64 per batch and 4096 bytes including separators). Repeat unconfirmed closures while connected. Allow a short bounded wait for confirmation before ending the client turn. A lost closure never grants permission to deliver.

The relay stores one immutable text result per ended origin privately. It reuses `POST /send` with `late: true`, `reply_to` naming the closed origin, and `contact_id` only when an authorized prompt is open in that conversation. Verify the exact open contact and emit a distinct assistant message without answering that prompt. With no open prompt, a feeder may emit a separate response in the same connected conversation if the client supports agent-initiated work. It must not end any newer prompt. A feeder may also deliver through a route the operator declared for late results and return `ok: true` with a `via` token. Otherwise return `{ "ok": false, "error": "wait" }` before emitting anything. Use no destination the operator did not declare. Return `ok: true` only after writing. A lost response leaves delivery uncertain. Permissions, threads, files and script sends do not participate.

### Background assignments (optional)

A relay offering task delivery adds `X-Relay-Tasks: 1` to lifecycle polls. A feeder with both operations below marks supported unthreaded prompts `task_delivery: true` alongside `deferred: true`. Ordinary prompt closure rules still apply. The authenticated operations use separate paths so an older feeder cannot mistake a publication for a foreground reply.

- `POST /accept` takes `chat_id`, `reply_to` and an opaque `binding`. Accept only the exact active negotiated prompt, once per binding. Return `{ "ok": true, "binding": "..." }` on acceptance or the same binding's retry while active. Reject any other request without side effects. This transfers responsibility for independent work to the resident. No output or permission is implied. The relay records acceptance, opens or recovers the resident task and sends its targeted final acknowledgment separately. A later prompt cancellation cannot undo the transfer.
- `POST /publish` takes the late text send fields plus `delivery_id` (64 lowercase hex characters). Use this ID for a distinct assistant message. Require an exact authorized contact during foreground work. Otherwise use the negotiated idle delivery policy. Return the same receipts as a late send. Never satisfy another prompt, consume a notice token or route a stale contact elsewhere.

The relay binds each task to the original feeder, credential, conversation, sender and origin. Each recorded outcome or milestone event has a separate immutable receipt. Changing a completion check preserves the receipt for the same outcome. Check the task's cancellation before draining saved publications. Unknown bindings, disallowed senders and missing task state cannot authorize a send. Existing single-result receipts remain independent.

Return `{ "ok": false, "error": "uncertain" }` when a downstream write may already have happened. Only use `wait` before emission. The relay never automatically replays ambiguous writes. On success through an explicit route, `publish_task` returns the same `status: "sent"` and `via` token on the first call and on retries.
