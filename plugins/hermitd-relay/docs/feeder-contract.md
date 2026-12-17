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

### Deferred results (optional)

A feeder with `result_db` shares a private SQLite file in the relay state directory with the channel. Use a distinct basename per feeder. Only the feeder creates eligible origins after a normal acknowledged turn ends. The channel can fill each origin once through `submit_result`, even while the feeder is offline. The original chat and inbound message ID identify one immutable text result. No thread, file, permission or notice support.

On an allowed unthreaded event the channel calls `POST /reconcile` with `chat_id` and the new `message_id` before notifying the resident. Return `{ "ok": false }` for a stale contact. Otherwise claim pending results only for this chat, emit them as separate output without answering the new request and return `{ "ok": true }`. Never send these through an out-route. A failed reconciliation must not suppress the incoming event.

The feeder owns the `results` table. Use `origin TEXT PRIMARY KEY` (unique inbound message ID across all chats), `chat TEXT NOT NULL`, `state TEXT NOT NULL`, nullable `body TEXT` and `digest TEXT`. A feeder can add defaulted columns for retention. Reserve an `unconfirmed` origin before acknowledging. If reservation fails, reject the acknowledgment with `results_unavailable`. Delete the reservation on cancellation. Change it to `ready` only after a normal close. An unresolved reservation returns `origin_unconfirmed` and cannot accept a result. The relay atomically replaces `ready` with `pending`, the UTF-8 body and its lowercase hexadecimal SHA-256 digest. Claim each row conditionally as `uncertain` before writing. After a successful stream write, set `emitted` and clear the body. Preserve the digest for identical retries. Never recreate expired origins.
