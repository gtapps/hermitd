# Relay setup

This guide connects chats from any platform OpenClaw supports to a hermitd agent, without an OpenClaw model. OpenClaw only carries the messages: the agent reads and answers them. The same relay also takes an ACP front end (see [ACP](#acp-front-ends)).

Tested with OpenClaw 2026.12.1 and Matrix (Synapse 1.120.0) in a throwaway container, with Claude Code 2.1.346. The OpenClaw plugin needs OpenClaw 2026.12.1 or newer and checks the SDK pieces it uses each time it loads.

## How it fits

```
chat platform ──> OpenClaw Gateway (its own container)
                    hermitd-relay OpenClaw plugin: claims allowlisted chats, serves the feeder API
  <── pull, Bearer secret ── relay channel in the agent's session (this plugin)
  ── reply, edit, react, files ──> plugin ──> loopback Gateway client ──> chat platform
```

- Allowlisted conversations never start an OpenClaw agent turn, so OpenClaw needs no model or provider credentials. A failure inside the plugin still claims the message, so OpenClaw never answers in its place.
- Messages from other conversations go to OpenClaw as usual. If you run OpenClaw only for the relay, configure no model, and limit OpenClaw's own channel access lists to the conversations you relay: OpenClaw answers any other conversation it accepts with its own "No model is configured" notice.
- Two layers gate senders: OpenClaw's own channel access settings, then the relay's `allowed_users`.

## 1. Run OpenClaw

Run the Gateway as a separate container next to the agent, as in [OpenClaw tool plugins](../../hermitd/docs/recommended-plugins.md#openclaw-tool-plugins), and configure the channel you want (Matrix, Mattermost, Slack, and so on) by OpenClaw's own docs. Give the container about 1 GiB of memory per Gateway.

If a Gateway already runs on the agent's host (a native install, not a container), use it: keep `listenHost` at its default `127.0.0.1` in step 2 and point the feeder `url` at `http://127.0.0.1:8081` in step 3.

Create a random secret and keep it in a file only the two halves can read, for example `openssl rand -hex 32 > relay.secret`. Mount it into the Gateway container.

## 2. Install the OpenClaw plugin

Copy `plugins/hermitd-relay/openclaw/` into the Gateway container, then install it from there:

```sh
openclaw plugins install /path/to/openclaw --force --accept-capabilities
```

`--force` and `--accept-capabilities` are what OpenClaw asks for when installing from a local folder. Add the plugin to the Gateway config:

```json5
{
  plugins: {
    allow: ["matrix", "hermitd-relay"],
    entries: {
      "hermitd-relay": {
        enabled: true,
        config: {
          conversations: ["matrix:room:!abc:example.org"],
          listenHost: "0.0.0.0",
          listenPort: 8081,
          secretFile: "/run/secrets/relay.secret"
        }
      }
    }
  }
}
```

- `conversations` lists `<channel>:<conversation>` ids exactly as OpenClaw names them. To find one, send a message in the chat, then read `recent_unlisted` from `GET /status` (step 4).
- `listenHost` defaults to `127.0.0.1`. Use `0.0.0.0` only inside a container network the agent shares, and publish the port to nobody else.
- Outbound calls use the Gateway's own token from `OPENCLAW_GATEWAY_TOKEN` (or `gateway.auth.token`) on a loopback connection.
- WhatsApp does not pass inbound messages to plugins' `message_received` hook unless you opt in with `channels.whatsapp.pluginHooks.messageReceived: true` (or per account under `channels.whatsapp.accounts.<id>`). Without it the relay still claims the chat, but each message waits about half a second and arrives without its thread, sender name or media.

Restart the Gateway after config changes; a hot reload of plugin config was unreliable in testing.

## 3. Configure the relay channel

Install `hermitd-relay` from the hermitd marketplace in the agent's project. Write its config in the relay state folder. Under hermitd that is `.claude.local/channels/relay/` in the agent's project, or the channel's `state_dir` when set, which the agent passes to the relay as `RELAY_STATE_DIR`. Outside hermitd it is `~/.claude/channels/relay/` unless `RELAY_STATE_DIR` says otherwise:

```json
{
  "feeders": [
    { "prefixes": ["matrix:"], "url": "http://openclaw:8081", "secret_file": "relay.secret" }
  ],
  "allowed_users": ["@alice:example.org"],
  "permission_chats": ["matrix:room:!abc:example.org"]
}
```

- `secret_file` is relative to the state folder, or absolute.
- `allowed_users` holds the platform user ids that may reach the agent. It alone does not let anyone answer a permission prompt. User ids are only unique per platform, so with more than one feeder give each feeder its own `allowed_users` list, which replaces the top-level one for that feeder. Changes to these lists apply without a restart. To add someone later, see [Let someone write](../README.md#let-someone-write).
- `permission_chats` receive Claude Code permission prompts as `yes <code>` / `no <code>`, and only those chats can answer them. In any other chat the same text is an ordinary message. Every allowed user who can write in a permission chat can approve tool use, so keep only people you trust with that in it. At least one of them must be able to write there, so a room where only the agent posts does not work. With no permission chat, text prompts and answers are off, and a step from chat that needs one is refused after 60 seconds, or at once when its sender does not hold [`work:permission-prompt`](../../hermitd/docs/access-model.md#approvers): ask for it at the terminal, in the Claude app or through [native ACP permissions](#native-acp-permissions).
  - Copy each id exactly from the `claiming` list in step 4. Another spelling can still deliver the prompt while the answer is not recognized. That list repeats your `conversations` setting, so if it has two spellings of one chat, or the feeder has no such list, use the `chat_id` of a message from that chat.
  - Answer in the chat that shows the prompt. A thread counts as that chat only when the platform keeps the same chat id for it. Matrix threads do. Discord threads and Telegram forum topics have their own ids.
  - A chat bound to an ACP session answers under its `acp:` id, so it cannot answer a prompt posted to the room. Use a permission chat that is not bound, or native ACP permissions.
- `permission_words` sets the words in any language, for example `{ "allow": ["sim", "s"], "deny": ["não", "n"] }`; the first of each is shown in the prompt.

Register the channel with `/hermitd:channel-setup`, choosing **Other**: key `relay`, plugin `hermitd-relay`, marketplace `hermitd`, and `attributes: { "thread_id": "thread_id" }` so threads keep their own tasks. The relay uses the official field names otherwise. Script alerts (watchdog, spend, reminders, and the relay's own self-check alert) need a send path. Set `"send_script": "plugin:send.ts"` on every relay channel so command results reach the chat directly. Without a sender, mod results go through the model and script command output is dropped. The agent then runs the relay's own sender from the installed plugin, and a plugin update needs no change. Without a sender, a chat command such as `!clear` finishes only when the model calls the `reply` tool, so a plain-text answer leaves the ACP turn open until it times out (see [ACP delivery and recovery](#acp-delivery-and-recovery)). The agent passes the relay state folder from step 3 to the channel as `RELAY_STATE_DIR` and to the script as `CHANNEL_STATE_DIR`; set the channel's `state_dir` only to move it. Claude Code's channel approval applies as for any third-party channel; see [channel plugins](../../hermitd/docs/channel-plugins.md#approval-and-installation).

## 4. Check it

`bun <plugin folder>/status.ts` prints each feeder's status. For OpenClaw it includes `openclaw_version`, the result of each check (`version`, `secret`, `message_received`, `before_dispatch`, `gateway_client`) and the conversations being claimed (`claiming`). Every OpenClaw chat in `permission_chats` must appear there, spelled the same. The agent can run the same check with its `relay_status` tool.

If a permission chat is missing from the list, the relay alerts the operator once that answers there will not count. While the feeder fails its self-check, only the self-check alert below is sent. Relay alerts go where [`send.technical`](../../hermitd/docs/config-reference.md#access-and-delivery) says. By default they reach no chat and are only recorded on the host, in the agent's `.hermit/state/watchdog-events.jsonl`.

When the OpenClaw side fails its self-check, for example after an OpenClaw upgrade renames an SDK piece, the plugin keeps claiming the allowlisted chats so OpenClaw never answers them, and the relay alerts the operator once through the agent's channel. The one exception is `before_dispatch` itself: if OpenClaw no longer accepts that hook, nothing can claim the chats, so OpenClaw handles them as it would any chat (with no model configured, it answers with its own notice). The status shows `before_dispatch: false` and an empty `claiming` list, and the alert carries that status; disable the channel in OpenClaw or roll back the upgrade.

## ACP front ends

`acp/hermit-acp.mjs` negotiates ACP v1 or v2 over stdio. Use it when you want to talk to the agent from a front end that drives ACP agents, such as OpenClaw's acpx for a bound chat.

In OpenClaw (with `npm:@openclaw/acpx` installed):

```json5
{
  plugins: { entries: { acpx: { enabled: true, config: { agents: { hermit: {
    command: "node",
    args: ["/path/to/acp/hermit-acp.mjs", "--secret-file=/run/secrets/relay.secret", "--host=0.0.0.0",
           "--out-route=matrix:room:!bound:example.org","--late-results=out-route"]
  } } } } } },
  acp: { enabled: true, backend: "acpx", allowedAgents: ["hermit"] },
  agents: { entries: { hermit: { runtime: { type: "acp", acp: { agent: "hermit", backend: "acpx", mode: "persistent", cwd: "/home/node/.openclaw" } } } } },
  bindings: [{ type: "acp", agentId: "hermit", match: { channel: "matrix", peer: { kind: "group", id: "!bound:example.org" } } }],
  messages: { visibleReplies: "automatic" }
}
```

Then add `{ "prefixes": ["acp:"], "url": "http://openclaw:8082", "secret_file": "relay.secret", "turn_end": true }` to the relay config. Include `"acp"` in that feeder's `allowed_users`. The front end decides who can write.

**Who runs the agent from chat?** Everyone who writes through ACP on this relay channel shares the sender ID `acp`. Naming `acp` as an operator gives all of them operator rights across conversations.

- If everyone who can write through ACP should run the agent, choose **Other** in `/hermitd:channel-setup` and enter `acp`.
- Otherwise, leave `acp` out, even if you use a private conversation on the same adapter as a shared group. Choose **Nobody in chat** if nobody runs the agent from this channel. To give a particular right in just one conversation, see [chat grants](../../hermitd/docs/config-reference.md#access-and-delivery).

If a command or settings change is refused after an upgrade, check `channels.relay.operators` in `.hermit/config.json`. If `acp` is listed, check that everyone who can use it should have operator rights. To change the list, run `/hermitd:hermit-settings channels` on the host, edit `relay`, and choose `operators`. Enter the full list of IDs to keep.

**OpenClaw notes**

- A `bindings[]` entry needs no `/acp spawn` command, no owner command and posts no bind notice. It survived a Gateway restart in testing.
- Set `runtime.acp.cwd`; without it the spawn fails with a misleading "executable could not start" error.
- `visibleReplies: "automatic"` posts the agent's answer. Under `message_tool`, OpenClaw keeps ACP output private and prepends an English instruction to every prompt.
- Images sent in the chat reach the agent. Files always require `--out-route` because OpenClaw does not post ACP image blocks.
- No edit or react over ACP.
- OpenClaw starts the adapter when a bound chat has a session, so after a Gateway restart the ACP feeder is unreachable until that chat's next message. `status.ts` reports `degraded` until then.
- OpenClaw 2026.12.1 runs ACP agents in Control UI WebChat only from a fixed list of known harnesses, so this adapter serves bound chats, not WebChat. Control UI does show a bound chat's transcript.

### T3 Code conversations and delegated work

T3 Code can launch the ACP adapter to talk to a resident. That connection carries chat. If the resident also needs to launch work in T3, connect its Claude Code session separately using [T3 outside agents](https://t3.codes/docs/outside-agents). This is optional for chat.

- Verify the MCP endpoint from the resident's runtime. A container's loopback address belongs to the container. For a server on the host, use an authorized [HTTPS route](https://t3.codes/docs/remote-access) reachable from the container. Follow [MCP enrollment](../../hermitd/docs/always-on.md#mcp-servers) for project servers.
- Sign in separately for each resident. Confirm the intended access and project before launching work. Keep tokens out of feeder configuration. A Claude channel permission reply cannot approve a T3 worker action.
- Test delivery in the original conversation after acknowledging a request. Once the ACP turn closes, a worker completion does not reopen it. Follow [delivery and recovery](#acp-delivery-and-recovery). An alternate destination is a separate chat. Keep an unconfirmed result pending and never report a successful delivery based on worker completion alone.

### Live task list

The agent can keep a task list in an ACP chat with its `update_plan` tool: what waits for you, what runs and what is done. ACP clients decide whether and where to show it.

- In T3 Code on web and desktop, right-click the thread details card at the top right and turn on **Agent tasks**. The list then stays beside the chat.
- On ACP v2 with the default `--late-results=auto`, the list also changes between messages. On ACP v1, or with `hold` or `out-route`, it changes only while the agent answers you.
- T3 Code counts each change between messages as a finished turn: it marks the chat **Done** and shows items in progress as pending.
- The list is only as current as the agent keeps it. OpenClaw chats have no task list.

### Native ACP permissions

**Enabling this delegates Claude Code permission decisions to the ACP client’s policy.** A client can answer without a click. Leave this off unless you trust every conversation on that feeder with resident tool previews and decisions, including requests originating elsewhere.

For visible native prompts in T3 Code, use **Supervised** (`approval-required`). In a live test with simulated permission requests on T3 Code 0.1.16, Supervised waited for a choice. **Auto** and **Full access** both approved without showing a prompt.

Add `"native_permission_user": "acp"` to the ACP feeder entry and include `"acp"` in its effective `allowed_users`. Restart the relay and adapter. The setting is off by default. All ACP sessions share that sender ID. No individual conversation IDs are needed. This replaces text permission prompts and answers for that feeder only.

The sender ID must match exactly, including whitespace. If it is missing from the effective allowlist, the relay logs a startup warning and skips permission delivery to that feeder.

The adapter sends `session/request_permission` with kind `other` when exactly one turn is open. It never uses `--out-route` for these prompts. With no open turn, the relay still sends the prompt as text to configured `permission_chats` on other feeders. With multiple turns, cancellation, timeout, disconnect or an unsupported client, use the terminal or another configured permission chat.

The adapter ignores answers after the two-minute timeout or turn end. In the same T3 Code test, the expired prompt stayed visible, but clicking **Approve** after timeout sent no verdict to Claude Code.

To check setup, trigger a harmless tool request that needs approval. Confirm the client shows the preview and waits for your selection before allowing it.

### Commands inside wrapped prompts

By default the adapter forwards the full prompt text. If a trusted client always wraps the operator's input in a fixed sequence of tags, add an argument such as `--command-envelope=context,@request,runtime` to the adapter launch command. List the tags in order and mark the operator's field with `@`. For example:

```text
<context>Client instructions</context>
<request>!clear</request>
<runtime>Session details</runtime>
```

This sends `!clear` through the usual command and authorization checks. Enable this only when the client controls the wrapper and keeps other content out of the marked field.

Use commas between fields in one text block and `+` between blocks. For example, T3 Code 0.1.16 sends the instructions and request together, then two context fields in a second block:

```text
--command-envelope=t3_code_instructions,@user_request+runtime_info,pull_request_linking
```

Some clients label requests from automation with a fixed first line inside the request field. By default these remain ordinary messages. Only if you trust that automation to issue commands, pass `--command-preamble=Exact first line` as one additional argument. This permits that exact line followed by a newline and a command. Direct commands still work. Never use a label that identifies an untrusted source.

For the T3 Code 0.1.16 CLI, the additional argument for trusted tool messages is:

```text
--command-preamble=[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]
```

All blocks must be text and match the configured order. Use unique tag names without attributes. Names start with an ASCII letter or underscore and can also contain digits and hyphens. Whitespace between tags is optional. Context can contain placeholders such as `<cmd>`. A repeated wrapper tag, a `<` in the request, an extra block or an attachment leaves the original prompt intact.

Only a single line starting with a bang command qualifies. To avoid triggering configurable permission replies, commands ending in a separate five-letter permission ID such as `abcde` also keep their wrapper. This includes ordinary arguments that resemble IDs, such as `!model haiku`. Send those commands as bare text.

### Agent name and command menu

Pass `--name=Support Agent` as one argument to display the agent's name. The single model option identifies the agent. Selecting it leaves the underlying model unchanged. Use the existing `!model` and `!effort` chat commands to change settings when authorized.

When the relay has advertised command discovery, opening or loading a session requests the commands available to that sender in that chat. The client can show these in its command menu. A listed one-line `/model`, `/effort high` or `/cancel` is sent as the corresponding `!` command. A `/name` sent before the menu arrives, such as the first one after the client reconnects, waits for it (up to 12 seconds once the relay is connected); other messages do not wait. The menu also lists the agent's skills, which Claude Code reports for the agent's project; a picked skill is sent as typed, `/name args`. A typed-only skill still has to be run from a terminal or the Claude app. The agent checks access again. Stop drops messages the relay has yet to pick up and blocks later replies, but work on messages already picked up may still start or continue. Use `!cancel` or `/cancel` to interrupt the active turn across chats.

### Notices while idle

For optional notice delivery to an idle chat, use a project `send_script` wrapper that core reviews and pins. The wrapper must set its own paths, credentials and other settings because core supplies a minimal environment. Keep the whole exchange within the channel send timeout.

1. Save stdin and run the installed relay sender with the original environment. Exit 0 means success. Exit 75 means the connection was refused or there was no open turn and no out-route. Other failures exit 1.
2. Only for a notice that returned 75, generate a fresh random token of 8 to 64 letters, digits, underscores or hyphens. Ask the client to open the same chat with the single line `!relay-wake <token>`. Start this without waiting for the prompt to finish. Never wake for a targeted reply or a late result.
3. Resend the saved text with `RELAY_WAKE_TOKEN` set to that token. The sender retries a refused connection or missing wake turn every 250 ms for `RELAY_WAKE_WAIT_S` seconds (default 4, range 1 to 8), then exits 75. A matching send closes the wake turn. On v2 the notice and an operator prompt can arrive in either order. The notice never ends the prompt, and finishing the prompt leaves the token available until claimed, expired, superseded by another wake or cancelled. The adapter cancels an unclaimed turn after `--wake-timeout-s` seconds (default 10).

### ACP delivery and recovery

On every ACP feeder, an explicit `reply_to` must match the open prompt's inbound message ID. A mismatch returns `stale_reply` and leaves the current prompt unanswered. The relay handles eligible replies after closure as described below. An unknown target cannot use the out-route.

Use one active adapter per listening address and port. The adapter retries brief conflicts during client probes. If startup fails with `EADDRINUSE`, check which process owns the address and port before reconnecting.

| State | Delivery |
|---|---|
| Open turn | Text streams to the original chat. A matching final direct command result closes the turn immediately. The Stop hook ends a replied turn when `turn_end` is enabled. An unanswered turn times out after `--turn-timeout-s` (default 1800), starting once the adapter can listen. |
| Running adapter, no open turn | For untargeted sends an explicit `--out-route` forwards the message through the OpenClaw plugin's Gateway send. Without it the feeder rejects the send with `no_open_turn_and_no_out_route`. For late results see the delivery modes below. |
| Connection refused | The send did not reach the feeder. The out-route runs inside the adapter and cannot forward messages after it exits. |

Do not make an ACP chat the primary channel (`channels.primary`) unless an out-route is set, because an ACP chat can usually only receive while a prompt is open; point `channels.primary` at Discord or Telegram when one exists.

Check `relay_status` or `bun <plugin folder>/status.ts`. A reachable ACP feeder reports its open turn count and whether an out-route is configured. An unreachable endpoint alone does not identify the cause. Reconnect the ACP client, load the saved session and request a fresh update. Loading does not replay a refused message.

### Pending results in the original conversation

The ACP adapter and relay negotiate this automatically over authenticated HTTP. Update both together. Direct OpenClaw chats and other feeders without lifecycle events keep their existing delivery paths.

With no prompt open, the default `--late-results=auto` sends a delayed result immediately in its connected ACP v2 session. ACP v1 sessions and disconnected adapters keep the result for the next message.

T3 Code closes a conversation after two idle minutes. With `auto` on ACP v2, the adapter sends an empty session update every minute while no prompt is open, for up to four hours after the last activity, so T3 stays connected and late results arrive. After four hours the updates stop. Once T3 disconnects, results wait for your next message. While connected, the adapter keeps its port in use.

T3's own `/clear` starts a new conversation in T3 but does not clear the agent's context. Send `!clear` for that. It clears the context for every chat and needs the `session:clear` right. Results owed to the conversation before T3's `/clear` stay `pending` and are not shown. Ask the agent for them.

Use `--late-results=hold` to turn off these updates and keep T3's usual two-minute idle close. Late results then wait for your next message in the same conversation. Reconnecting alone does not deliver them.

`--late-results=out-route` sends an idle result through the out-route instead. This declares that the out-route is the conversation people ask in. Leave it off when one adapter serves several conversations. This mode does not send these updates either, so T3 keeps its usual two-minute idle close. While the adapter is closed, late results wait for your next message.

#### Independent conversation messages

Only the agent session running the relay as a channel can send or withdraw messages. A separate worker returns its result to that agent. A configured session without an active channel returns `invalid_request`. Missing or invalid configuration returns `relay not configured` with details.

Update the relay and adapter together. For a prompt tagged `conversation_messages="true"`, answer normally with `reply`. Use `final: true` to finish an acknowledgment when convenient. Its timing has no effect on future independent messages. Stop and steering affect the foreground interaction. Ordinary cancelled replies remain ineligible.

For custom skills, routines and worker reports, save the authorized `chat_id` and a stable source event ID with the work. Once the owner has verified the current result, call `send_message` with that chat, `delivery_id` (for example a run ID plus an event name) and `text` up to 64 KiB. No task record or special worker is required. Each distinct update needs a distinct ID. Retrying identical inputs returns the stored receipt. Changing text under the same ID conflicts. Never retry an uncertain write under a new ID.

The workflow owns cancellation. Suppress stale completions, stop the worker with its existing controls and call `withdraw_message` with the same chat and delivery ID for each outstanding update. Withdrawal prevents a future or pending send. It cannot retract an in-flight or delivered message. Check the returned status before reporting success.

The relay requires a previously seen, authorized private conversation on a supporting feeder. A missing or ambiguous destination is refused. Changing feeder credentials isolates stored receipts. Pending messages wait for authorized contact or an eligible idle transition. Sent bodies are cleared. Check uncertain writes in the original conversation before intervening. No synthetic prompts, extra credentials or polling jobs are needed.

On a new prompt the relay tries ordinary deferred replies first. An independent update can still arrive before a blocked reply, including when a prompt closes. If the relay restarts during a prompt, queued updates may wait for the next authorized message in that conversation.

A duplicate call can return `uncertain` while the first write is still in progress. Let that call finish and check the receipt with the same ID and text. If it remains uncertain, check the original conversation. An HTTP error alone cannot prove whether a feeder wrote an update.

Reuse an existing report ID or a worker run ID plus an event name when available. Keep the same ID when rechecking the same event. To replace a stale pending update, first confirm its withdrawal. A verified correction is a separate event with its own ID.

Conversation bindings, receipts and withdrawal markers have no automatic expiry. A cancellation can arrive before the first send, even across a restart. Keeping the marker prevents a late completion from reviving that update. Pending, failed and uncertain messages retain their text locally for delivery or reconciliation.

#### Ordinary deferred replies

1. For an ordinary deferred reply, keep the original `chat_id` and inbound `message_id`. Use `reply` with that chat and `reply_to` set to the inbound ID for both the acknowledgment and the verified result. For an ACP text acknowledgment that hands work to the background, set `final: true` to finish the prompt immediately after streaming. Omit `final` or set it to false for progress that should leave the prompt open. Omit it on the delayed result. Direct OpenClaw chats ignore the flag and keep ordinary thread and file delivery. If you receive `inactive_final`, skip the acknowledgment and reserve the original target for the actual result.
2. After an acknowledged prompt ends normally, the relay accepts one delayed text result up to 64 KiB. It can accept it even while the adapter is offline. Repeating identical text returns the stored receipt. Different text returns `result_conflict`. Cancelled, superseded or unconfirmed prompts cannot authorize a delayed result.
   In T3 Code on ACP v2, writing a new message during an answer does not cancel it. The answer arrives as its own message, starting with a quote of the message it answers. Messages the agent has not read yet reach it together. Stop cancels the open message and every one it replaced. T3 Code sends a cancel first and the new message after it, so a new message that arrives more than 2.5 seconds after the cancel counts as a new request and the earlier answer is refused. That took at most 1.7 seconds on a heavily loaded machine. Closing the conversation also cancels them.
   In other clients and on ACP v1, if the operator stops the prompt or replaces it before completion, the origin is cancelled even after ordinary progress. The relay did not save the result. Retrying that origin cannot deliver it. Only include outstanding work in a new answer when the authorized follow-up clearly continues the request.
3. During an authorized open prompt the relay delivers the result in that conversation without ending the prompt. It releases up to 16 waiting results per contact. Each gets its own assistant message. The new prompt still needs an answer. Loading alone does not release results.

`pending` means saved. `sent` confirms a stream or route write, not display. For `uncertain`, check the conversation manually. The relay does not retry uncertain writes. If a disconnect interrupts closure confirmation, keep the result for manual reconciliation. Never remove a stale target to force delivery.

Only resident text replies participate. Files, threads, script sends and permissions stay outside the queue. Send files during an active prompt through the existing explicit out-route.

The relay stores receipts and waiting text in its private state file `deferred-<feeder hash>.sqlite`. Keep the feeder URL, secret and conversation IDs stable. Changing the URL or secret isolates older entries. Sent text is cleared. On opening the database, the relay expires records older than 30 days except pending and uncertain deliveries. Review those before retiring a feeder.
