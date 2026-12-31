# Channel plugins

To connect an existing channel, start with `/hermitd:channel-setup`. To route a [weekly report routine](routine-authoring.md#weekly-report-precheck) to a review chat on a configured channel, set the routine's [`chat`](config-reference.md#routines). This selects the audience for notices. The draft stays in the project unless a separate action shares it.

Build a channel plugin when the chat service needs its own integration with Claude Code.

The official channel plugins and the [channels reference](https://code.claude.com/docs/en/channels-reference) define the baseline. A plugin owns access, pairing, credentials, sender gating and its tools. Claude Code owns channel registration and approval decisions. Core adds task routing, reply capture, pause exemptions, author-submitted task reports and optional script notices. `/hermitd:channel-setup` guides any conforming third-party plugin through **Other**, including plugin-owned credentials and admission, selected-channel reply proof, and an access report that leaves unreadable facts unknown.

## Plugin contract

Install a packaged Claude Code plugin declaring `claude/channel` and emitting channel notifications. Its `<channel>` tag must carry the chat id, message id and sender identity. Official field names are `chat_id`, `message_id`, `user_id` and the display name `user`. A `reply` tool takes the chat id; `edit_message` is optional for progress cards; its text is not logged, so send a final answer with `reply`. A plugin that can send an update answering no prompt names that tool `send_message`, with the chat id, `text` and a stable `delivery_id`. Core logs it once per `delivery_id`, and skips a JSON receipt whose `status` is `refused` or `withdrawn`. The plugin must gate inbound senders before emitting events. Hermit's `allowed_users` narrows admission further and does not replace the plugin's access controls or permission-relay policy.

For voice notes, name the tool that fetches a message's files `download_attachment`. It takes the message's chat id and message id, or the `file_id` in the tag's `attachment_file_id`, or an `attachment_id` listed in `attachment_ids`, and returns each file's absolute path on its own line, inside the channel's state folder. hermitd then transcribes the audio, saves the text and posts it. List the files in the tag as `attachments` (`name (type, 12KB); …`), `attachment_mime` or `attachment_names`, so the channel log can mark a note that has no transcript yet.

The config key is the server portion of `source="plugin:<plugin>:<server>"`. Set `plugin` when the installable plugin name differs from that key, and `marketplace` to its registered marketplace name. Boot uses `plugin:<plugin-or-key>@<marketplace>`. Bare `.mcp.json` `server:` channels are outside this integration.

Find a plugin's field names in its README, MCP server instructions, reply-tool input schema, and notification `meta` fields in its source. Inspect an incoming tag when necessary. Map canonical fields to wire names through `attributes`; omitted names retain official defaults. `user_id` and `user` must map to different names. A duplicate sender-id attribute voids identity, so it cannot impersonate an allowlisted sender.

Send the message time as `ts`, a full ISO 8601 time with a zone, preferably UTC as `new Date(...).toISOString()` writes it. The official plugins do the same. When `ts` is missing, in another format (such as Slack's epoch seconds) or in the future, hermitd uses the time it processed the message.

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

With `attributes.thread_id`, tasks use `<server>:<chat>~<thread>` keys. That mapping is the supported thread contract for new channels: each thread keeps its parent `chat_id`, so it inherits parent-chat behavior (home chat recognition; rules in `chat_grants`; and routine, watch and script-command ownership) while sibling threads stay separate. Mapping a thread that arrives under its own `chat_id` to a parent works only on Discord through its chat cache; on any other channel such a thread is an unrelated chat. `conversation.ts .hermit thread-open --source <server> --chat-id <chat> --message-id <message> --name <title>` prints the task's key, destination chat and any reply parameter as JSON for every channel. It calls a platform API only on Discord, to read the chat's type and create a native thread in a server channel; a mapped thread attribute applies on any other channel, built-in ones included. A top-level message, including a DM with no thread attribute, is outside that thread. After a context reset, the first message in a chat or thread brings that chat's or thread's own latest messages from the chat log; a thread also gets the top-level message it started from when the thread id is that message's id. Status, shutdown and harness replies keep the incoming thread. Routine, heartbeat and alert notices target the configured chat, not a thread. `thread-open --routine <id>` opens a routine run thread, which expects no task record. Without a mapping, Telegram forum topics remain one shared chat. A real thread holds one open task. New work asked in a busy thread gets its own top-level card and thread; a Discord forum post cannot host a second task. Chats without threads can hold several records routed by the agent from the hook’s open-tasks list. Helpers and workers submit reports through `task report`. It checks task ownership, stores the text and records the result or wait under the task lock, then sends to the task’s own conversation and thread. When multiple open tasks share a chat, reports carry the task handle and title. The resident acts on the receipt without reading or recording a sent report again.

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

Converted text arrives on stdin, whole: core never splits it for a send script, so the script owns the platform's length limit and may split long text, for example posting later parts as replies in a thread under its first part. The environment contains only `PATH`, `HERMIT_DIR`, `HERMIT_CHAT_ID`, `CHANNEL_STATE_DIR`, and `HERMIT_THREAD_ID` when the target carries a thread. Direct replies include `HERMIT_REPLY_TO` when the incoming message has an ID. Only a terminal reply with that ID also sets `HERMIT_FINAL=1`. `HERMIT_LATE` is `1` for an answer to a message whose turn is already over, else `0`. The script runs from the project root within the send timeout, which every part it posts shares; exit 0 means delivery succeeded, and a non-zero exit or timeout reports the whole send as failed even when earlier parts already posted. Child processes the send script starts are stopped when it exits or times out. Successful sends enter the outbound chat log unless marked sensitive or logging is disabled. Any configured channel supports routine `chat` ownership. Reply-tool skills can reach that chat; notices without a send path work as described below.

A configured channel without a send script returns `no_send_path`. For an author-submitted task report this becomes `delivery: relay`: the resident uses the channel’s reply tool to give a short report-back in the task’s conversation. On “full report”, it returns the immutable body verbatim in that same conversation. The resident passes saved report attachments through the reply tool’s file parameter with the task thread parameters when supported. Other reply tools can describe the files in text. The author never resubmits. Routing stays on that channel; core never sends its message to another app or person. A notice the model composes (`channel-send --notice`) returns `relay` with the channel and chat instead, and the model sends the client text through that channel's reply tool; technical detail keeps its usual destination. Script alerts (watchdog, spend, reminders, permission denials) have no model to relay them and fail when a third-party channel without a send script resolves first: it is `channels.primary`, or, when `channels.primary` names no enabled Discord or Telegram channel with a chat, it comes before every such channel in config order once it has a chat. Set `channels.primary` to `discord` or `telegram`, or add a send script, so those alerts have a send path. Doctor and boot leave detection of unapproved third-party channels to the harness or the channel's own diagnostics. Doctor's `channel-send-path` check warns when an enabled channel has no send path. The connector is an exception for delivery failures. Doctor warns when a dispatched message the agent did not deliberately ignore has gone unanswered for more than 10 minutes, which can happen when the channel is unapproved.

## Platforms through OpenClaw or ACP

The [`hermitd-relay`](../../hermitd-relay/README.md) plugin is a conforming channel for chats that arrive through an OpenClaw Gateway (any platform OpenClaw connects) or an ACP front end, with no per-platform plugin. It uses the official field names; map `thread_id` through `attributes` as shown in its [setup guide](../../hermitd-relay/docs/setup.md). Its [feeder contract](../../hermitd-relay/docs/feeder-contract.md) lets any other front end feed the same channel.

## Approval and installation

For the connector, register `plugin` and the registered `marketplace` together with one approved `channel-register connector` write. On Docker include `docker_source: "gtapps/hermitd"` in that write. [Connector setup runbook](../../hermitd-connector/docs/setup.md)

A channel needs the optional `claude/channel/permission` capability to relay native permission prompts to chat. Without it, nobody can answer a prompt from chat, and a step that needs one is [refused there at once](access-model.md#approvers). Core counts a channel as relaying when its access file has someone paired, or when the plugin declares it: see [permission relay](#permission-relay). It cannot tell whether one prompt was relayed, so its waiting notice says to answer in the chat that shows the request, else at the terminal or in the Claude app. A channel that relays prompts shows `tool_name`, `description` and `input_preview` before the answer or one action away, then waits for the answer, and sends the prompt only to authenticated senders who may approve, since anyone who can reply can approve tool use. The answer carries only the request id and the verdict, never who gave it. See [permission relay](https://code.claude.com/docs/en/channels-reference#relay-permission-prompts).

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

`channel-setup` confirms the exact plugin and repository before installation, then uses `settings-edit.ts <config> channel-register <key> '<json>'` to merge integration fields without replacing learned home or access settings. From chat that verb takes `grants:manage`, `settings:change` and `access:allowed-users`. On tmux and interactive installs the operator performs the [Claude Code approval step](https://code.claude.com/docs/en/channels#enterprise-controls), following [managed settings](https://code.claude.com/docs/en/managed-settings).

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

Core manages access for any configured channel plugin that uses the official `access.json` file. It recognizes a JSON object containing at least one of `dmPolicy` (string), `allowFrom` (array of string IDs), `pending` (object), or `groups` (chat IDs mapped to objects with optional boolean `requireMention` and string-array `allowFrom`). Every present field in that list must have the expected type. For another format, the plugin can ship an [access script](#access-script); without one, follow the plugin's own access and pairing procedures. State in the plugin's `README.md` how to let someone write, which file or place holds the list and whether a restart is needed: when someone asks for access in chat, the agent reads that file and passes the step on. Permission relay and live access reload depend on the plugin. See the [access model](access-model.md).

## Permission relay

A plugin that sends prompts by its own settings, not to the people in `allowFrom`, declares that in `.claude-plugin/hermit-meta.json`:

```json
{ "channel": { "permission_relay": true } }
```

A step from chat that opens a prompt then waits 60 seconds for an answer. Declare it only when the plugin has the `claude/channel/permission` capability. Without a declaration and with nobody paired, the step is refused at once.

## Access script

A plugin that keeps its own list of who may write can let the agent change that list from chat. Declare a script in the plugin's `.claude-plugin/hermit-meta.json`, as a path inside the plugin:

```json
{ "channel": { "access_script": "access.ts" } }
```

`/hermitd:channel-access` then uses the script for `show`, `--add` and `--remove` on every channel configured with that plugin. Core checks who asks ([the exact conditions](security.md#auto-mode-classifier)), refuses to remove an operator or the last person, adds people to an existing `allowed_users` list, records the change and reports the result. Before a change that covers more than the request names, going by `reach` and `can_approve`, the agent asks the admin first. The script only reads and writes the plugin's list.

Core runs `<script> show|add|remove <chat_id> [user_id...]` from the project root, without a shell, the same way as a [`plugin:` send script](#threads-and-notices). IDs arrive exactly as the channel sent them. The environment holds only `PATH`, `HERMIT_DIR` and `CHANNEL_STATE_DIR`. After 20 seconds the script is stopped and the change counts as unconfirmed. Print one JSON object and exit 0:

| Field | Meaning |
|-------|---------|
| `allowed` | User IDs that may write in that chat, read back after the change |
| `reach` | What being on the list opens: `chat`, `connection` (every chat on it) or `connections` (several share the list) |
| `can_approve` | `true` when someone on the list can answer a tool permission prompt from chat |
| `restart` | `true` when a change applies only after the agent restarts |
| `note` | Optional: one more thing to tell the requester, such as another place that also decides |

When the plugin cannot make the change, print `{ "status": "refused", "reason": "<snake_case>", "detail": "<what to tell the requester>" }` and exit 0. On a failure, print `{ "error": "<token>" }` and exit with another code. Core reports a person as added or removed only when `allowed` shows it.
