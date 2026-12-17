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
- `allowed_users` holds the platform user ids that may reach the agent and answer permission prompts. User ids are only unique per platform, so with more than one feeder give each feeder its own `allowed_users` list, which replaces the top-level one for that feeder.
- `permission_chats` receive Claude Code permission prompts as `yes <code>` / `no <code>`. Use a chat only allowed users can read. `permission_words` sets the words in any language, for example `{ "allow": ["sim", "s"], "deny": ["não", "n"] }`; the first of each is shown in the prompt.

Register the channel with `/hermitd:channel-setup`, choosing **Other**: key `relay`, plugin `hermitd-relay`, marketplace `hermitd`, and `attributes: { "thread_id": "thread_id" }` so threads keep their own tasks. The relay uses the official field names otherwise. Script alerts (watchdog, spend, reminders, and the relay's own self-check alert) need a send path. When the relay is the agent's primary channel, add a wrapper in the project, make it executable, and set it as the channel's `send_script` (for example `"send_script": "tools/relay-send.sh"`):

```sh
#!/bin/sh
exec bun --no-install /path/to/hermitd-relay/send.ts
```

Point the path at the installed plugin folder. The agent passes the relay state folder from step 3 to the channel as `RELAY_STATE_DIR` and to the script as `CHANNEL_STATE_DIR`; set the channel's `state_dir` only to move it. Claude Code's channel approval applies as for any third-party channel; see [channel plugins](../../hermitd/docs/channel-plugins.md#approval-and-installation).

## 4. Check it

`bun <plugin folder>/status.ts` prints each feeder's status. For OpenClaw it includes `openclaw_version`, the result of each check (`version`, `secret`, `message_received`, `before_dispatch`, `gateway_client`) and the conversations being claimed. The agent can run the same check with its `relay_status` tool.

When the OpenClaw side fails its self-check, for example after an OpenClaw upgrade renames an SDK piece, the plugin keeps claiming the allowlisted chats so OpenClaw never answers them, and the relay alerts the operator once through the agent's channel. The one exception is `before_dispatch` itself: if OpenClaw no longer accepts that hook, nothing can claim the chats, so OpenClaw handles them as it would any chat (with no model configured, it answers with its own notice). The status shows `before_dispatch: false` and an empty `claiming` list, and the alert carries that status; disable the channel in OpenClaw or roll back the upgrade.

## ACP front ends

`acp/hermit-acp.mjs` is a stdio ACP (v1) agent. Use it when you want to talk to the agent from a front end that drives ACP agents, such as OpenClaw's acpx for a bound chat.

In OpenClaw (with `npm:@openclaw/acpx` installed):

```json5
{
  plugins: { entries: { acpx: { enabled: true, config: { agents: { hermit: {
    command: "node",
    args: ["/path/to/acp/hermit-acp.mjs", "--secret-file=/run/secrets/relay.secret", "--host=0.0.0.0",
           "--out-route=matrix:room:!bound:example.org"]
  } } } } } },
  acp: { enabled: true, backend: "acpx", allowedAgents: ["hermit"] },
  agents: { entries: { hermit: { runtime: { type: "acp", acp: { agent: "hermit", backend: "acpx", mode: "persistent", cwd: "/home/node/.openclaw" } } } } },
  bindings: [{ type: "acp", agentId: "hermit", match: { channel: "matrix", peer: { kind: "group", id: "!bound:example.org" } } }],
  messages: { visibleReplies: "automatic" }
}
```

Then add a feeder to the relay config: `{ "prefixes": ["acp:"], "url": "http://openclaw:8082", "secret_file": "relay.secret", "turn_end": true }`, and add `"acp"` to `allowed_users` (OpenClaw has already gated the sender).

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

### Native ACP permissions

**Enabling this delegates Claude Code permission decisions to the ACP client’s policy.** A client can answer without a click. In T3 Code 0.1.16 run the agent’s threads in `approval-required` mode for a visible prompt. Full access or automatic policies can answer silently, including approving a request. Leave this off unless you trust every conversation on that feeder with resident tool previews and decisions, including requests originating elsewhere.

Add `"native_permission_user": "acp"` to the ACP feeder entry and include `"acp"` in its effective `allowed_users`. Restart the relay and adapter. The setting is off by default. All ACP sessions share that sender ID. No individual conversation IDs are needed. This replaces text permission prompts and answers for that feeder only.

The sender ID must match exactly, including whitespace. If it is missing from the effective allowlist, the relay logs a startup warning and skips permission delivery to that feeder.

The adapter sends `session/request_permission` with kind `other` when exactly one turn is open. It never uses `--out-route` for these prompts. With zero or multiple turns, cancellation, timeout, disconnect or an unsupported client, use the terminal or another configured permission chat. The adapter ignores late clicks even if the client still shows a prompt after the two-minute timeout or turn end.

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

### ACP delivery and recovery

On every ACP feeder, an explicit `reply_to` must match the open prompt's inbound message ID. A mismatch returns `stale_reply` and leaves the current prompt unanswered. With pending results enabled, a targeted reply after closure also returns `stale_reply`. Use `submit_result` for eligible deferred work.

Use one active adapter per listening address and port. The adapter retries brief conflicts during client probes. If startup fails with `EADDRINUSE`, check which process owns the address and port before reconnecting.

| State | Delivery |
|---|---|
| Open turn | Text streams to the original chat. The Stop hook ends a replied turn when `turn_end` is enabled. An unanswered turn times out after `--turn-timeout-s` (default 1800), starting once the adapter can listen. |
| Running adapter, no open turn | An explicit `--out-route` forwards the message through the OpenClaw plugin's Gateway send. Without it the feeder rejects the send with `no_open_turn_and_no_out_route`. |
| Connection refused | The send did not reach the feeder. The out-route runs inside the adapter and cannot forward messages after it exits. |

Check `relay_status` or `bun <plugin folder>/status.ts`. A reachable ACP feeder reports its open turn count and whether an out-route is configured. An unreachable endpoint alone does not identify the cause. Reconnect the ACP client, load the saved session and request a fresh update. Loading does not replay a refused message.

### Pending results in the original conversation

For a resident that finishes work after acknowledging a request, enable this on a trusted local feeder. Use Node 22.13 or newer with `node:sqlite`. Add `"result_db": "results.sqlite"` to its relay config entry and pass `--result-db=/absolute/path/to/relay/state/results.sqlite` to the adapter. Both processes must see the same writable file and directory on local storage. For containers, mount the private relay state directory at the corresponding paths. Give each feeder its own database and restrict directory access to the two processes. Restart both. Omit both settings to leave this off. If the configured database cannot open or initialize, the adapter stops before accepting chat. Check the Node version, directory permissions and database locks before restarting.

1. For deferred work, have the resident send a text-only acknowledgment via `reply` with the original `chat_id` and `reply_to` set to the inbound `message_id`. Files travel through the out-route and cannot acknowledge the original conversation. Deferred results support text only. Save those IDs with the task. Only a normally ended, acknowledged prompt qualifies. A cancelled or superseded prompt does not.
2. After verification, use `submit_result` with that `chat_id`, original `message_id` and final `text` (up to 64 KiB). Use one result per prompt. Keep worker reports and permission requests separate. Repeating the same call checks the receipt. Changed text returns `result_conflict`. An unknown or cancelled origin cannot accept a result. An `origin_unconfirmed` result was not stored. Wait for the original turn to end. If this persists, check the adapter logs and retain the result for manual reconciliation. For `results_unavailable`, check both database settings and file access, then retry with identical text because the write may have succeeded.
3. `pending` waits for the next allowed prompt in that conversation, even across a restart. Loading alone does not deliver it. The adapter writes up to 16 waiting results per contact before the resident handles that prompt. The prompt still needs its own answer. `emitted` means the output stream accepted the write. It cannot confirm client display. If a write stays `uncertain`, check the conversation manually before taking further action. The adapter never retries an uncertain write automatically.

Unprompted delivery after a turn closes is unavailable. T3 Code display and history behavior for late updates still need live verification. Ordinary failed sends stay failed. No fallback destination is used for results.

The database retains pending and uncertain text until resolved. A successful write clears the text. On adapter startup, unconfirmed reservations, unused origins and emitted receipts older than 30 days from registration expire. Retire a feeder's database when changing its audience. Stop both processes before removing it, after checking outstanding results.
