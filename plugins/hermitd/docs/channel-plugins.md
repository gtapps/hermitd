# Channel plugins

To connect an existing channel, start with `/hermitd:channel-setup`. To route a [weekly report routine](routine-authoring.md#weekly-report-precheck) to a review chat on a configured channel, set the routine's [`chat`](config-reference.md#routines). This selects the audience for notices. The draft stays in the project unless a separate action shares it.

Build a channel plugin when the chat service needs its own integration with Claude Code.

The official channel plugins and the [channels reference](https://code.claude.com/docs/en/channels-reference) define the baseline. A plugin owns access, pairing, credentials, sender gating and its tools. Claude Code owns channel registration and approval decisions. Core adds task routing, reply capture, pause exemptions, author-submitted task reports and optional script notices. `/hermitd:channel-setup` guides any conforming third-party plugin through **Other**, including plugin-owned credentials and admission, selected-channel reply proof, and an access report that leaves unreadable facts unknown.

## Plugin contract

Install a packaged Claude Code plugin declaring `claude/channel` and emitting channel notifications. Its `<channel>` tag must carry the chat id, message id and sender identity. Official field names are `chat_id`, `message_id`, `user_id` and the display name `user`. A `reply` tool takes the chat id; `edit_message` is optional for progress cards. The plugin must gate inbound senders before emitting events. Hermit's `allowed_users` narrows admission further and does not replace the plugin's access controls or permission-relay policy.

The config key is the server portion of `source="plugin:<plugin>:<server>"`. Set `plugin` when the installable plugin name differs from that key, and `marketplace` to its registered marketplace name. Boot uses `plugin:<plugin-or-key>@<marketplace>`. Bare `.mcp.json` `server:` channels are outside this integration.

Find a plugin's field names in its README, MCP server instructions, reply-tool input schema, and notification `meta` fields in its source. Inspect an incoming tag when necessary. Map canonical fields to wire names through `attributes`; omitted names retain official defaults. `user_id` and `user` must map to different names. A duplicate sender-id attribute voids identity, so it cannot impersonate an allowlisted sender.

A conforming plugin with thread support needs only these integration fields (the names here are examples):

```json
{
  "channels": {
    "teamchat": {
      "plugin": "teamchat-channel",
      "marketplace": "team-tools",
      "attributes": { "thread_id": "thread_ts" }
    }
  }
}
```

A plugin shaped like the Slack PR #23 integration can map its fields:

```json
{
  "channels": {
    "slack": {
      "plugin": "slack-channel",
      "marketplace": "slack-tools",
      "allowed_users": ["U0123"],
      "attributes": {
        "chat_id": "channel_id",
        "message_id": "ts",
        "user_id": "user",
        "user": "user_name",
        "thread_id": "thread_ts",
        "mentioned": "event=mention"
      }
    }
  }
}
```

Use names from the installed plugin, not these placeholder marketplace names. `attributes.mentioned` accepts an attribute name (matching the value `"true"`) or `attribute=value`. In `passive_chats`, that marker can wake the hermit without matching an `@handle`; configure group delivery in the plugin's own access settings.

## Threads and notices

With `attributes.thread_id`, tasks use `<server>:<chat>~<thread>` keys. That mapping is the supported thread contract for new channels: each thread keeps its parent `chat_id`, so it inherits parent-chat behavior (home and maintainer chat recognition; routine, watch and script-command ownership; and admin authority over task decisions) while sibling threads stay separate. Mapping a thread that arrives under its own `chat_id` to a parent works only on Discord through its chat cache; on any other channel such a thread is an unrelated chat. `conversation.ts .hermit thread-open --source <server> --chat-id <chat> --message-id <message> --name <title>` prints the task's key, destination chat and any reply parameter as JSON for every channel. It calls a platform API only on Discord, to read the chat's type and create a native thread in a server channel; a mapped thread attribute applies on any other channel, built-in ones included. A top-level message, including a DM with no thread attribute, is outside that thread. Status, shutdown and harness replies keep the incoming thread. Routine, heartbeat and alert notices target the configured chat, not a thread. `thread-open --routine <id>` opens a routine run thread, which expects no task record. Without a mapping, Telegram forum topics remain one shared chat. A real thread holds one open task. New work asked in a busy thread gets its own top-level card and thread; a Discord forum post cannot host a second task. Chats without threads can hold several records routed by the agent from the hook’s open-tasks list. Helpers and workers submit reports through `task report`. It checks task ownership, stores the text and records the result or wait under the task lock, then sends to the task’s own conversation and thread. When multiple open tasks share a chat, reports carry the task handle and title. The resident acts on the receipt without reading or recording a sent report again.

Model replies use the channel's tools and are sent as written, with the session's channel format hint. Core sends convert standard markdown using the Hermes Agent converters selected by `channels.<key>.format`; only the `discord` and `telegram` keys infer a format. `passthrough` disables conversion. Built-in senders split long messages with fence repair and numbered parts. Command results stop at 8 messages for built-in senders or 16000 characters for a send script. A notice replaces the eighth message or follows the script text when the result is cut. Task reports cap Discord delivery at eight messages, with a localized notice that the rest is on the task; ordinary notices have no cap. Script-owned notices on a third-party channel require `send_script`, an executable project-relative path with no `..` segments. The real executable must stay inside the real project root, including through symlinks. When the channel's plugin ships its own sender, set `send_script` to `plugin:<file>` instead, a path inside the plugin with no `..` segments. Core finds the plugin's install for this project from the channel's `plugin` and `marketplace` at each send, so a plugin update needs no config change. It runs a `.ts` file with core's Bun, without the project's `.env` or `bunfig.toml`, and any other file as an executable. Only an absolute install path recorded for a user, project or local scope counts, and a real path outside the plugin is refused. Plugin code is trusted when it is installed, so this form is not pinned or reviewed, and `script-save` refuses it. A project script runs only as reviewed text: it is pinned on first use, the agent saves changes with `.hermit/bin/hermitd-run script-save send <channel> --script-stdin`, and a file changed any other way keeps sending with the approved text until a review approves it (see [`docs/security.md`](security.md) § Script pins). Find sibling files through `$HERMIT_DIR`, not the script's own path. Official Discord and Telegram senders keep their direct API paths.

For example, configure `"send_script": "tools/send-teamchat.sh"`, make that wrapper executable, and adapt it to the plugin's documented sending command:

```sh
#!/bin/sh
set -eu
# This example assumes the plugin provides a teamchat-send command.
# Load credentials only as the plugin documents; none are inherited here.
if [ -n "${HERMIT_THREAD_ID:-}" ]; then
  exec teamchat-send --state-dir "$CHANNEL_STATE_DIR" \
    --chat "$HERMIT_CHAT_ID" --thread "$HERMIT_THREAD_ID" --stdin
fi
exec teamchat-send --state-dir "$CHANNEL_STATE_DIR" \
  --chat "$HERMIT_CHAT_ID" --stdin
```

Converted text arrives on stdin, whole: core never splits it for a send script, so the script owns the platform's length limit and may split long text, for example posting later parts as replies in a thread under its first part. The environment contains only `PATH`, `HERMIT_DIR`, `HERMIT_CHAT_ID`, `CHANNEL_STATE_DIR`, and `HERMIT_THREAD_ID` when the target carries a thread. Direct replies include `HERMIT_REPLY_TO` when the incoming message has an ID. Only a terminal reply with that ID also sets `HERMIT_FINAL=1`. The script runs from the project root within the send timeout, which every part it posts shares; exit 0 means delivery succeeded, and a non-zero exit or timeout reports the whole send as failed even when earlier parts already posted. Child processes the send script starts are stopped when it exits or times out. Successful sends enter the outbound chat log unless marked sensitive or logging is disabled. Any configured channel supports routine `chat` ownership. Reply-tool skills can reach that chat; notices without a send path work as described below.

A configured channel without a send script returns `no_send_path`. For an author-submitted task report this becomes `delivery: relay`: the resident uses the channel’s reply tool to give a short report-back in the task’s conversation. On “full report”, it returns the immutable body verbatim in that same conversation. The resident passes saved report attachments through the reply tool’s file parameter with the task thread parameters when supported. Other reply tools can describe the files in text. The author never resubmits. Routing stays on that channel; core never sends its message to another app or person. A notice the model composes (`channel-send --notice`) returns `relay` with the channel and chat instead, and the model sends the client text through that channel's reply tool; maintainer detail keeps its usual routing. Script alerts (watchdog, spend, reminders, permission denials) have no model to relay them and fail when a third-party channel without a send script resolves first: it is `channels.primary`, or, when `channels.primary` names no enabled Discord or Telegram channel with a chat, it comes before every such channel in config order once it has a chat. Set `channels.primary` to `discord` or `telegram`, or add a send script, so those alerts have a send path. Doctor and boot leave detection of unapproved third-party channels to the harness or the channel's own diagnostics. Doctor's `channel-send-path` check warns when an enabled channel has no send path. The connector is an exception for delivery failures. Doctor warns when a dispatched message has gone unanswered for more than 10 minutes, which can happen when the channel is unapproved.

## Optional background delivery

An unthreaded channel can expose `task_delivery="true"` on an authorized prompt and implement the `accept_task` and `publish_task` tools described in the [task skill](../skills/task/branches.md#background-delivery). The channel validates that the prompt is still active, saves its return route and owns delivery receipts. Keep text, approval decisions and worker selection with the agent. Ordinary replies, permissions, notices and script sends keep their own contracts.

Pass JSON on stdin to `.hermit/bin/hermitd-run task channel .hermit`. Supply the configured `plugin`, bare `chat`, sender `user`, message `origin` and a stable opaque `binding` (64 lowercase hex characters) from the authenticated route. Exactly one enabled plugin channel must match. Send `title`, `done`, optional ISO `due` and optional `approver` key to open or recover a resident task. Save the returned `id` before acknowledging. Repeating acceptance must reuse the binding and original inputs.

For publication and redelivery pass the same route fields and `id`. Require the matching ID and task status. A positive integer `result_rev` retrieves only the matching current result and its `result_at`. A changed completion check advances the revision while retaining that outcome and receipt. Refuse missing or mismatched state. Cancellation revokes publication, including queued messages. Use a distinct immutable receipt per recorded outcome or source event and retain uncertain writes for manual reconciliation. Never publish historical notes automatically.

## Platforms through OpenClaw or ACP

The [`hermitd-relay`](../../hermitd-relay/README.md) plugin is a conforming channel for chats that arrive through an OpenClaw Gateway (any platform OpenClaw connects) or an ACP front end, with no per-platform plugin. It uses the official field names; map `thread_id` through `attributes` as shown in its [setup guide](../../hermitd-relay/docs/setup.md). Its [feeder contract](../../hermitd-relay/docs/feeder-contract.md) lets any other front end feed the same channel.

## Approval and installation

For the connector, register `plugin`, the registered `marketplace` and `members_only: true` together with one approved `channel-register connector` write. On Docker include `docker_source: "gtapps/hermitd"` in that write. [Connector setup runbook](../../hermitd-connector/docs/setup.md)

A channel needs the optional `claude/channel/permission` capability to relay native permission prompts to chat. Without it, a prompt waits at the terminal until the watchdog notice; chat replies cannot answer that prompt. A channel that relays prompts shows `tool_name`, `description` and `input_preview` before the answer or one action away, then waits for the answer, and sends the prompt only to authenticated senders who may approve, since anyone who can reply can approve tool use. The answer carries only the request id and the verdict, never who gave it. See [permission relay](https://code.claude.com/docs/en/channels-reference#relay-permission-prompts).

Claude Code applies its own [channel controls](https://code.claude.com/docs/en/channels#enterprise-controls). For a personal installation, an administrator can create `/etc/claude-code/managed-settings.d/hermitd-channels.json` as root on Linux (use the platform's managed-settings directory elsewhere):

```json
{
  "channelsEnabled": true,
  "allowedChannelPlugins": [
    { "marketplace": "claude-plugins-official", "plugin": "discord" },
    { "marketplace": "team-tools", "plugin": "teamchat-channel" }
  ]
}
```

List every channel you want available, including official ones: an explicit allowlist replaces the default approved set. Keep existing administrator policy intact. See [managed settings and drop-in files](https://code.claude.com/docs/en/managed-settings) for precedence and platform paths. For Team or Enterprise, an Owner sets the policy in Organization settings > Claude Code > Managed settings; organization policy can take precedence over local files.

`channel-setup` confirms the exact plugin and repository before installation, then uses `settings-edit.ts <config> channel-register <key> '<json>'` to merge integration fields without replacing learned home or access settings. The native settings prompt always gates that verb. On tmux and interactive installs the operator performs the [Claude Code approval step](https://code.claude.com/docs/en/channels#enterprise-controls), following [managed settings](https://code.claude.com/docs/en/managed-settings).

Docker rendering writes the drop-in automatically when third-party marketplaces are configured. Update existing Docker hermits with `hermitd update` from the host. If the update reports unconverted Docker files, follow the [Convert step](../skills/docker-customize/SKILL.md#convert) and rerun the update. The entrypoint uses the configured plugin and server names for MCP approval. Official plugins retain their official install path. After confirmation, channel setup adds a missing boot entry to `docker.recommended_plugins` using `docker_source: "org/repo"`; existing boot entries remain unchanged. Activate with `hermitd restart --build`, or `hermitd start --build` when stopped. Third-party plugins use `docker.recommended_plugins`, for example:

```json
{
  "docker": {
    "recommended_plugins": [
      {
        "plugin": "teamchat-channel",
        "marketplace": "acme/team-tools",
        "scope": "local",
        "enabled": true
      }
    ]
  }
}
```

Use the plugin's documented marketplace source and the [recommended plugin schema](config-reference.md#recommended_plugins-entry-schema). Add its network hosts through `docker.security.network.additional_domains` via `/hermitd:docker-security`, as described in [Docker security](docker-security.md). Installation and approval are separate prerequisites.

At boot, channel keys whose uppercase `<KEY>_STATE_DIR` matches `^[A-Z_][A-Z0-9_]*$` receive a state directory environment variable. Keys containing hyphens do not. Set `state_dir` for the channel's documented location. Other non-secret variables belong in `config.env`. Store tokens in the plugin's documented ignored credential files. A send wrapper must explicitly load the credentials it needs.

Core manages access for any configured channel plugin that uses the official `access.json` file. It recognizes a JSON object containing at least one of `dmPolicy` (string), `allowFrom` (array of string IDs), `pending` (object), or `groups` (chat IDs mapped to objects with optional boolean `requireMention` and string-array `allowFrom`). Every present field in that list must have the expected type. For other formats, follow the plugin's own access and pairing procedures. Permission relay and live access reload depend on the plugin. See the [access model](access-model.md).
