# Configuration Reference

Use `/hermitd:hermit-settings` to see current values or change a setting. To look up one key, start with [top-level keys](#top-level-keys) or search for the field name within its section, such as `every` under [heartbeat](#heartbeat).

| Question | Where to look |
|---|---|
| Who can give commands or approve work? | [Channels](#channels), [chat commands](#chat_commands) and [permission prompts](access-model.md#approvers) |
| Why did a change ask for permission? | [Settings from chat](security.md#settings-from-chat) and [unattended asks](security.md#unattended-asks) |
| What wakes the agent or recovers a stalled session? | [Routines](#routines), [heartbeat](#heartbeat) and [watchdog](#watchdog) |
| Which processes receive an environment variable? | [Environment variable flow](#environment-variable-flow) |
| What changed and when? | [Settings change history](#settings-change-history) |

**Saved values.** `/hermitd:hatch` writes identity, setup choices, lists and maps to `.hermit/config.json`. The file can omit tunables that use plugin defaults. The [complete example](#complete-example) illustrates one installation.

**Effective values.** The installed plugin fills missing tunables from `TABLE` in [config-read.ts](../scripts/lib/config-read.ts). For example, an absent `heartbeat.clean_recheck_cooldown` uses `6h`. An explicit `null` disables the cooldown. A changed plugin default reaches installations that omitted the key.

For a single value, [settings-edit.ts](../scripts/settings-edit.ts) with `get heartbeat.clean_recheck_cooldown` returns the effective value and its source. For tunables, `default` means the path is absent and `custom` means it is present, even if the value equals the default. Keys listed in `WRITTEN_PATHS`, such as `timezone`, carry no source label. A bare `get` returns the whole file as written.

**Refused values.** The agent refuses a value it would not follow, such as a wrong type, a number outside the limits, or text or a list where a block belongs (`heartbeat: "off"` instead of `heartbeat.enabled: false`). `null` is accepted only where it turns something off or means not set. To go back to a default, `unset` the setting. A refused value that is already in the file blocks no other change, and `/hermitd:hermit-doctor` names it. Keys of your own are kept and never checked, at the top level or inside a block.

**Durations.** Every duration setting takes a whole or decimal number with `s`, `m`, `h` or `d`, such as `"30m"`, `"1.5h"` or `"7d"`. Letter case does not matter, and a space before the unit is fine. A value without a unit is refused. If a hand-edited file holds one the agent cannot read, the setting uses its default and `/hermitd:hermit-doctor` names it.

---

## Top-Level Keys

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `_hermit_versions` | object | `{}` | Plugin version tracking. Updated by `/hermit-evolve`. |
| `agent_name` | string | `null` | Display name for the agent (e.g., "Atlas"). Optional; Quick leaves it unset. Also becomes the session's cross-session peer name and its Remote Control name: letters and digits of any script, `_` and `-` are kept and other characters become `-` ("Inês" stays "Inês", "Ana Paula" becomes "Ana-Paula"), falling back to the tmux session name (`hermit-<project>`) when unset. Two agents sharing a config dir and an `agent_name` collide; `ListAgents` disambiguates them with a `[ref]` suffix. This value is the name the agent *requests*: when another live session already holds it, Claude Code keeps the name with that session and renames this one to a variant, so the effective name is the `name` field of `<config dir>/sessions/<pid>.json` (the pid is `runtime.json`'s `session_pid`), not `peer_name`. The agent sees the name in its session context only when it is at most 40 characters with no control characters, `<` or `>`, and contains no credential-shaped string. |
| `language` | string | `null` | Language of messages nobody asked for, such as briefs, alerts and the script-composed channel messages (budget, denial, mint, watchdog, status). A reply uses the language of the person who wrote. Unset until an operator chooses it or writes the first message in another language. Setting it writes their translation to `state/messages.json`, where per-message custom wording (`/hermitd:hermit-settings messages`) also lives. The agent does not pass it to Claude Code. Claude Code's own `language`, set with the `/config` Language picker, tells it to answer everyone in one language, so leave that unset. See the [access model](access-model.md#preferences). |
| `timezone` | string \| null | machine zone at setup | Zone name (e.g., "Europe/Lisbon") stored from the machine during setup; must be usable by the scheduler. Also the agent's browser time zone, applied when the browser next starts. |
| `voice` | object | `{"style": null, "prose": null}` | How the agent talks to you, rendered into Claude Code's `outputStyle`. See [`voice`](#voice--voice) below. |
| `channel_recovery` | object | `{"enabled": true, "max_age": "6h"}` | Retry unfinished channel conversations. See [`channel_recovery`](#channel_recovery). |
| `chat_commands` | object | `{}` | Chat command policy keyed by name, without the leading `!`. See [`chat_commands`](#chat_commands). |
| `groups` | object | `{}` | The lab's own groups of people. See [Access and delivery](#access-and-delivery). |
| `grants` | object | `{}` | Who may do each action, for the whole agent. See [Access and delivery](#access-and-delivery). |
| `chat_grants` | object | `{}` | The same map for one chat. See [Access and delivery](#access-and-delivery). |
| `routes` | object | `{}` | Named chats that messages can go to. See [Access and delivery](#access-and-delivery). |
| `send` | object | `{}` | Which routes each kind of message uses. See [Access and delivery](#access-and-delivery). |
| `dashboard_detail` | `summary` \| `full` | `"summary"` | How much the dashboard page shows. See [Access and delivery](#access-and-delivery). |
| `skill_actions` | object | `{}` | Reviewed scripts of lab skills and the action each one needs. See [Access and delivery](#access-and-delivery). |
| `channels` | object | `{}` | Channel configuration keyed by channel name. See [`channels`](#channels) section. |
| `remote` | boolean | `true` | Enable Remote Control via claude.ai/code, for the resident session and for background helpers `/spawn-session` launches. When `false`, the agent and its local helpers start with Claude Code's [`disableRemoteControl`](https://code.claude.com/docs/en/settings-reference#disableremotecontrol), so they cannot connect even when your user settings turn it on. While it is off, `/remote-control` is refused there, for someone at the terminal too, and Claude Code's message blames "your organization's policy". To turn it back on, set `remote` to `true` with `/hermitd:hermit-settings remote`, then run `hermitd restart`. A session you open yourself with `claude` follows your own Claude Code settings instead. `false` also sets `isolatePeerMachines: true`, so cross-machine peer messages require approval. Remote Control itself only connects on a claude.ai sign-in — see `auth_mode` below. |
| `remote_environments` | object | `{}` | Named Remote Control spawn environments for helpers. Each name maps to an `env_` ID, listed by `/remote-env`. Requires `remote: true` and a claude.ai login. |
| `accounts` | object | `{}` | Other Claude accounts a helper can run on, by explicit `--account <name>` only. Each name maps to `{config_dir, label}`: an absolute Claude Code config folder its owner signed in to. Managed with `/hermitd:hermit-settings accounts`; a change from chat takes `security:credentials`. `default` is reserved. See [security.md § Helper accounts](security.md#helper-accounts). |
| `auth_mode` | string \| null | `null` | Which credential this agent runs on: `"login"` (a claude.ai sign-in in `.credentials.json`, renewed about every 30 days, and the only credential Remote Control accepts) or `"token"` (a long-lived `setup-token`, renewed about yearly). `null` means nobody has said, and it is resolved from what is actually on the credential volume — a token file means `token`, a stored sign-in that `claude auth status` reports as usable means `login`. An API key or cloud-provider credential in the environment outranks both and resolves as `external`, which no renewal flow here can help with. Setting this records an intent only; run `/hermitd:relogin` (or `hermitd-docker login` / `hermitd-docker setup-token`) to actually sign in with the new method. Docker API keys are delivered through `.env`; the renderer has no auth input. |
| `model` | string | `"sonnet"` | Session model passed to Claude Code (e.g., `"opus"`). |
| `effort` | string \| null | `null` | Override reasoning effort, passed as `--effort` at boot (e.g. `"high"`). This is the main control for reasoning cost; `null` uses the model's default. Re-asserted on every start, so a channel `!effort` change reverts on restart, **only when set**: at the default `null` no flag is passed, and the `!effort` override the core mod keeps in `state/effort-override.json` survives restarts. Mutually exclusive in practice with `env.CLAUDE_CODE_EFFORT_LEVEL`, which pins the session's own level. |
| `delegation` | object | `{"model": null, "effort": null}` | Model (`opus`, `sonnet`, `haiku`) and effort (`low`, `medium`, `high`, `xhigh`, `max`) for work the agent hands off: background helpers that `/spawn-session` launches and `hermitd:task-worker` dispatches. Heartbeat, routines and other subagents keep their own settings. A model or effort named in the request wins for that one dispatch; `null` keeps the built-in default (a helper takes the box default, a worker the session model at its own `medium` effort). A resumed helper keeps the options it was launched with. `env.CLAUDE_CODE_EFFORT_LEVEL` overrides the effort for task workers. Applies at the next dispatch. |
| `permission_mode` | string | `"auto"` | Claude Code permission mode: `default`, `acceptEdits`, `auto`, `plan`, `dontAsk`, `bypassPermissions`. `auto` (default) is generally available to all users across subscription plans and API usage; supported models and provider configuration can vary. If Claude reports it unavailable for the current selection, choose a supported model or switch via `/hermit-settings permissions`. Re-asserted on every start, so a channel `!permission-mode` change reverts on restart. On a host, `bypassPermissions` takes effect once a person accepts it at a terminal; until then the agent starts in auto mode ([details](security.md#bypass-mode-on-a-host)). See [permission modes docs](https://code.claude.com/docs/en/permission-modes). |
| `tmux_session_name` | string | `"hermit-{project}"` | tmux session name for always-on mode. |
| `auto_session` | boolean | `true` | Run resident boot initialization on launch. |
| `boot_skill` | string \| null | `null` | Operator-only replacement for the default `/hermitd:resident-start` bootstrap on launch. Set or clear with `/hermitd:hermit-settings boot-skill`; hatch preserves it. Core does not invoke `resident-start` before the selected skill. |
| `shutdown_skill` | string \| null | `null` | Skill sent on resident stop (`hermitd-stop`, `hermitd-docker down`, container SIGTERM) after the running turn ends. It does not confirm, cancel, or archive task records. |
| `always_on` | boolean | `false` | Set to `true` by `hermitd-start`. Affects routine framing and channel behavior. |
| `push_notifications` | boolean | `true` | If `true`, fires `PushNotification` (desktop notification, plus mobile push if Remote Control is connected) on proactive alerts when no channel is enabled, when a configured channel is unreachable (no home chat, or empty `allowed_users`), or as a last-resort signal if a successful resolve's reply call fails. In always-on Docker / headless tmux only the Remote Control mobile push is visible. Push is one-way: you cannot reply to the notification itself. When no chat is reachable, the agent also posts the notice or question in its conversation, where a typed reply still answers it. Toggle via `/hermit-settings push-notifications`. |
| `ask_gate` | boolean | `true` | See [`ask_gate`](#ask_gate) below. |
| `worktree_gate` | boolean | `true` | See [`worktree_gate`](#worktree_gate) below. |
| `channel_mcp_gate` | boolean | `true` | See [`channel_mcp_gate`](#channel_mcp_gate) below. |
| `notices` | object | `{"prompt_waiting": true, "auto_mode": false}` | Built-in operator notices. See [`notices`](#notices). |
| `quality_gate` | object | `{"tier": "budget"}` | Post-implementation quality gate at step (e.5) of the shared proposal task apply procedure. `tier` is one of: `"budget"` (never runs `/simplify`; default), `"balanced"` (makes an inline per-implementation run/skip decision from the proposal category and touched files), `"quality"` (always runs `/simplify`). Cleanup cost depends on the native command, selected models, and target. Anything outside the enum or a missing key resolves to `budget` at runtime (default-safe). The run/skip decision itself is owned by `proposal.ts quality-gate`, which reads this key and the proposal's `category` and returns one verdict to every caller — the tiers above describe intent, the verb is the authority. Tune via `/hermit-settings quality-gate`. |
| `budget` | object | `{"daily_usd": null, "weekly_usd": null, "monthly_usd": null, "action": "alert"}` | Spend caps checked at every Stop. See [`budget`](#budget) below. |
| `telemetry_export` | object | `{"enabled": false, ...}` | Optional health/cost bundle export to a webhook. See [`telemetry_export`](#telemetry_export) below. |
| `artifacts` | object | `{"dashboard": false}` | Publish the dashboard (including its waiting section) to Claude Code Artifacts when turned on. See [`artifacts`](#artifacts) below. |
| `chrome` | boolean | `false` | The agent launches with `--chrome` when enabled and auth is usable, otherwise `--no-chrome`. Enabling it through settings warns that it uses the operator's signed-in browser. The `browser.default` field selects the default browser; selecting `chrome` requires `chrome: true`. See [Browser Tasks](how-to-use.md#browser-tasks) and [Claude Code's Chrome documentation](https://code.claude.com/docs/en/chrome). |
| `storage_drift` | object | `{"ignore": []}` | `storage_drift.ignore` lists extra top-level directories inside `.hermit/` that the storage-drift detector should not flag. |

---

## Access and delivery

The lab names its own groups, says what each may do, and picks where messages go. Every key is optional and protected: a change from chat takes [the right for it](security.md#settings-from-chat).

**Turning them on.** These settings, and `operators` on a channel, take effect only when `chat_commands` holds `"$access": 1`. Hatch and the upgrade write it. When you write `.hermit/config.json` by hand for a new agent, write it too, on the host: without it the settings are ignored, and the config check and `/hermitd:hermit-doctor` say so. It is there so that settings left over from an older version never grant anything by surprise. An agent set up before these settings existed needs its [upgrade](access-model.md#upgrades) instead, and until then only the member defaults work in chat and its own messages wait on the host. Do not add the mark there by hand: the upgrade would then skip moving the old settings.

A complete example of the access settings. Put it in a `.hermit/config.json` that already has the keys every file needs, such as `agent_name` and `timezone` (the [complete example](#complete-example) shows them all), with real IDs in place of these:

```json
{
  "channels": {
    "discord": { "enabled": true, "allowed_users": ["101", "102", "103"], "operators": ["101"] }
  },
  "groups": { "lab_team": ["discord:102"], "sales": ["discord:103"] },
  "grants": {
    "agent:pause": ["operators", "lab_team"],
    "detail:technical": ["operators", "lab_team"],
    "skill:order-send": ["operators", "sales"]
  },
  "chat_grants": { "discord:700": { "agent:resume": ["operators", "sales"] } },
  "routes": { "home": { "to": "discord:700" }, "lab_chat": { "to": "discord:900" } },
  "send": { "technical": ["lab_chat"], "operator_question": ["host"] },
  "skill_actions": { ".claude/skills/orders/send.ts": "order-send" },
  "dashboard_detail": "summary",
  "chat_commands": { "$access": 1 }
}
```

- `groups` maps a name to people written `<channel>:<user id>`. Names use lowercase letters, digits, `_` and `-`, and start with a letter. `members`, `operators` and `host` are taken. A group cannot hold another group.
- `grants` maps a right, or a [whole area](#who-may-do-what), to `members`, `operators`, lab groups or single people. An empty list means nobody in chat. A right that is not listed keeps its default. `members` is everyone admitted, on every channel, so to open a right to one team only, name a group: `"detail:costs": ["operators", "finance"]`.
- `chat_grants` holds the same map for one conversation key. Its list replaces the agent-wide one there. `grants:manage`, `settings:routes`, `access:allowed-users` and `access:unpair` given in one chat still reach every chat.
- `search:everything` (default nobody) lets a chat search everything the agent keeps: every chat, the lab's own included. It applies when every member of the chat has it, as in `"chat_grants": { "slack:C7": { "search:everything": ["members"] } }`. It includes the questions the agent asks its admins, so do not give it to a chat that should not see those.
- A custom command's right is `command:<name>`, and a lab skill's is `skill:<name>`.
- A [host command](security.md#host-commands)'s right is its Claude Code rule, such as `Bash(docker *)` or one of the lab's own. Its list may also name a routine or a watch: `routine:<id>`, `watch:<id>`.
- A [connected tool](security.md#connected-tools)'s right is its name in Claude Code: `mcp__<server>__<tool>`, or `mcp__<server>__*` for a whole server. Its list may name a routine or a watch too. A tool no grant names is open to everyone, so removing its last entry opens it again.
- `routes` names destinations as `{"to": "<channel>:<chat id>"}`. `home` is where briefings go. Channel setup asks for it. Without an answer it is saved once, from the paired DM when setup pairs, otherwise from the first chat the agent replies to, and no later message moves it. `host` is built in and means the machine the agent runs on. Every other name is the lab's own, `lab` included: an upgrade uses that one for the old maintainer chat. When a route's channel is off, its messages wait on the host. Making another channel primary moves no route, so change `routes.home` too.
- `send` maps a kind of message to route names or `host`. An empty list means `host`. The built-in kinds are `briefing` (default `home`), `technical`, `spend`, `operator_question`, `maintenance` and `agent_login` (all default `host`). `operator_question` with nothing set also lets an approval question be asked [where the work was asked for](access-model.md#where-a-yes-counts).
- To find a chat or user id: in Discord turn on Developer Mode, then right-click the chat or person and copy the id. In Telegram forward a message from it to `@userinfobot`. For another channel, see its plugin's guide.
- `work:permission-prompt` decides whose message in chat can lead to one of Claude Code's own permission prompts. Who can tap Allow is the channel plugin's list: see [approvers](access-model.md#approvers).
- `skill_actions` maps a project-relative script to the one action it needs. The value is the bare name, `"order-send"`; the right in `grants` is `skill:order-send`. It is for scripts only: name a connected tool in `grants`. The agent runs it with `access run <action> [arguments]`, only while its text is the [reviewed one](security.md#script-pins).

### One agent or two

Every chat of an agent shares one session, one memory and the same connected accounts. The settings here decide what people may do and what a chat can search, not what the agent knows.

- **One agent** when everyone may know what it knows, and people differ only in what they may do.
- **A separate agent** when some people must never see certain information, when it needs different accounts, or when it serves a different client.

See [one agent is one trust domain](security.md#threat-model).

### Who may do what

Every right is named `area:action`. This is what each covers, and who has it when the lab says nothing. The owner at the host may always do it. `-any` in a name means for any chat; without it, the right covers the chat someone writes in.

| Area | Members have | Operators have |
|---|---|---|
| `agent` | `agent:restart` | `agent:pause`, `agent:stop`, `agent:resume`, `agent:snooze`, `agent:cancel`, `agent:doctor`, `agent:release-browser` (`!release`) |
| `session` | | `session:clear`, `session:compact`, `session:model`, `session:effort`, `session:advisor`, `session:context`, `session:mcp`, `session:reload-plugins` |
| `chat` | `chat:help`, `chat:mute`, `chat:unmute`, `chat:status`, `chat:scheduled`, `chat:memory` (what the agent keeps for the chat), `chat:instructions` (that chat's own instructions), `chat:listen` (whether it follows that chat without being mentioned) | `chat:instructions-any`, `chat:listen-any` (the same for every chat) |
| `work` | `work:ask` (ask for work), `work:steer` (change work under way), `work:own-task` and `work:chat-task` (answer, close or cancel your own task, or one of the chat), `work:permission-prompt` ([a step that opens a permission prompt](access-model.md#approvers)) | |
| `answer` | `answer:proposals` (accept a [listed offer](access-model.md#proposal-consent)) | `answer:questions` (answer the agent's questions), `answer:proposals-any` (accept any other proposal) |
| `routine`, `watch` | `routine:manage`, `watch:manage` (one that belongs to the chat) | `routine:manage-any`, `watch:manage-any` |
| `job` | | `job:manage` (give the agent a [job](build-your-agent.md#who-can-give-one), change it or end it) |
| `access` | | `access:admit` (let someone in who the channel already admits), `access:allowed-users` (who the channel admits), `access:unpair`, `access:add-chat`, `access:share-history` |
| `grants` | | `grants:manage` (rights, groups, operators) |
| `settings` | | `settings:instructions` ([what the agent is told to do](security.md#settings-from-chat)), `settings:change` (how it is set up), `settings:routes` (chats and what they get), `settings:learned-skills` |
| `code` | | `code:commands`, `code:scripts`, `code:send-script`, `code:mods` |
| `login` | | `login:agent` (the agent's own Claude login), `login:tools` (its tools) |
| `detail` | | What an answer may include: `detail:status`, `detail:scheduled`, `detail:costs`, `detail:technical` |

Operators also have added commands (`command:<name>`), lab skills (`skill:<name>`), and the host commands `Bash(docker *)`, `Bash(kubectl *)`, `Bash(ssh *)`, `Bash(git push origin main*)`, `Bash(*--no-verify*)`, `Bash(claude mcp add*)`, `Bash(claude plugin install*)` and any `Bash(...)` rule the lab adds. A connected tool the lab names for one chat only is theirs in every other chat.

Nobody has these until the lab names someone:

- `search:everything`.
- The closed rights: `security:permission-rules` (permission rules and approvals), `security:permission-mode`, `security:credentials` (accounts, environment, channel credentials), `security:isolation` (container isolation), and the host commands `Bash(git push --force*)`, `Bash(git reset --hard*)` and `Bash(npm publish*)`. `grants:manage` alone does not give these: whoever gives one must hold it too, or do it on the host. Taking one away takes only `grants:manage`.

**A whole area.** `"settings:*": ["leads"]` gives every right in an area, the ones a later release adds included. To give only what exists today, name each right.

- Its list replaces who has each right there, as with any grant. `"work:*": ["leads"]` takes asking for work away from everyone else, so add `"members"` to keep them. `"session:*"` also decides who may use `!clear`, `!model` and `!effort` in their own task thread.
- A right's own name wins over its area in the same place, and a rule for one chat wins over a rule for the whole agent.
- `search:everything` and the closed rights are always given by name. So are custom commands, lab skills, host commands and connected tools.

**Who may do this here?** Ask the agent, for example why you cannot pause it. Behind it is `access show <conversation> <right> [<channel>:<user id>]`, which says who has the right in that chat, whether that person does, and which rule decides. It takes `!pause` for a command too. For `!clear`, `!model` and `!effort`, `in_task_thread_open_to` says who may use them on the work in a task thread of its own.

Someone who holds a right can use it from any chat where they hold it. A right does not skip the checks that come with an action: Claude Code's classifier, any ask or deny rule of the lab's and the approval rules still apply.

**Changing them together.** Ask the agent, for example "finance handles costs", or use `/hermitd:hermit-settings access`. It works out who gets which right and which chat gets which messages, shows the change with everything that already uses a reused name, and saves all of it in one step. A request that says who gets what is itself the yes; the agent asks only when it had to choose something the request left open. The two halves are independent: a grant opens no chat, and everyone in a chat sees what the agent sends there, whatever their grants. The script behind it is `settings-edit .hermit/config.json access-setup preview`, then `apply <digest>`, with `groups`, `grants`, `routes` and `send` as JSON on stdin. `null` removes an entry. It refuses to save when the settings moved since the preview.

**Who signs the agent in.** Two settings cover the agent's own Claude login: `send.agent_login` is where the agent asks, and the `login:agent` right is who may answer there. Signing in from the host always works. Three common setups:

- **The lab works from outside the client's chat.** Write nothing. The request waits on the host, where `hermitd status` shows it, also with `--json` for other tools. The home chat gets one plain line that the agent is offline.
- **The lab has its own chat, on another channel.** `"routes": { "lab_chat": { "to": "slack:C9" } }, "send": { "agent_login": ["lab_chat"] }`. Operators of that channel may answer.
- **The client's IT person signs it in.** `"groups": { "client_it": ["discord:456"] }, "grants": { "login:agent": ["client_it"] }, "routes": { "it_chat": { "to": "discord:789" } }, "send": { "agent_login": ["it_chat"] }`. The grant replaces the default, so add `"operators"` to keep them.

A reply counts only in a chat that was asked, from a sender the channel identifies. A channel with its message log off is never asked, because the agent reads the reply from that log.

**Who signs the agent's tools in.** The `login:tools` right is who may ask in chat to sign a tool in (`session:mcp` covers reconnecting and switching servers on or off). They ask the agent, or send `!mcp login <server>`, and [finish it in that chat](access-model.md#tool-sign-in). A link that a server sends on its own, in the middle of a call, goes where `operator_question` goes, and otherwise waits on the host. The agent cannot check who opens a link: whoever does connects their own account, and every chat then works through it. Choose a chat for operator questions only if you trust everyone in it with that. [Adding a server](security.md#tools-from-chat) is a right of its own.

The same right covers every way to do a thing: `session:model` and `session:effort` also cover saving those settings from chat, and `skill:<name>` also covers calling the script by its path. A request that waits its turn is checked again before it runs.

---

## `chat_commands`

Each key is a built-in or added command name. Names use 1 to 64 lowercase letters, digits, underscores or hyphens. `checkup` is an alias for `doctor` and follows its entry. It cannot be a separate key.
An optional `description` supplies the command menu label in one line of at most 100 characters. Added commands default to their name. `$access` is not a command: it [turns the access settings on](#access-and-delivery).

```json
{
  "chat_commands": {
    "model": { "enabled": false },
    "refund": { "script": ".hermit/commands/refund" }
  },
  "grants": { "session:clear": ["members"], "command:refund": ["operators", "support"] },
  "chat_grants": { "slack:C7": { "agent:cancel": ["support"] } }
}
```

- `enabled` is a boolean and defaults to `true`.
- `session` is `"resident"` by default. Set it to `"helper"` for an added mod command that runs in a helper.
- `script` is a project-relative path for an added script command. Use `script-save command` to save and pin it. A script command runs in the resident. Built-ins accept only `enabled`.
- An added entry with no `script` that names another Claude Code built-in command or bundled skill, such as `usage` or `plugin`, is refused in chat, because a built-in can open a terminal panel that holds the agent's command queue until someone closes it. Use a script command for them.

Who can run a command is set in [`grants` and `chat_grants`](#access-and-delivery): a built-in by [its right](#who-may-do-what), such as `agent:pause`, an added command as `command:<name>`. Removing a command removes its rules too, so a new command of the same name starts with none.

Without a rule, these answer every admitted sender: `status`, `scheduled`, `help`, `mute`, `unmute` and `restart`. The other built-ins and added commands answer the channel's `operators`. `permission-mode` answers nobody in chat until you grant `security:permission-mode`. In a task thread with its own worker, `clear`, `model` and `effort` act on that worker and are open to members unless a rule says otherwise. How much `status` and `scheduled` show, and whether they show spending, follows `detail:status`, `detail:scheduled` and `detail:costs`.

## Settings Change History

The agent records settings changes in the append-only `.hermit/state/settings-audit.jsonl` ledger. Each row names the changed dotted path, when it changed, and the source — an operator edit, upgrade, learned channel id, boot flip, or permissions sync. For id-keyed arrays such as `routines`, the row also names which entries and fields changed. Writes made during an upgrade are marked `upgrade:<actor>`. Credential-bearing keys and every key under `env.*` record presence only, never values. `HEARTBEAT.md` edits made through `heartbeat edit` are recorded as a fingerprint and line count (`heartbeat-edit`); hand edits are not recorded until the next chat-side edit.

Run `/hermitd:hermit-settings history [setting]` to print recent changes, optionally filtered to one setting. `/hermitd:recall` reads the same ledger when you ask questions such as "did something change my settings?"

Before applying a version's migrations, `/hermitd:hermit-evolve` snapshots `config.json` so additions and rewrites are attributed to that upgrade. If the snapshot is unavailable, the migration still succeeds and reports `Audit scope: version_only` instead of silently claiming complete attribution.

---

## `env` (Environment Variables)

Resolved at boot by `hermitd-start` into the resident launch overlay and process environment. Truthy ambient values win over config. Exported to hooks, MCP servers, and Bash tool calls. A key removed from `env` after the agent has started with it is unset for the agent at its next start, unless the environment the agent is started from (a shell, `.env` or the compose file) still provides it. Names must be valid shell variable names (letters, digits and underscores, not starting with a digit): an invalid one is refused on write, reported by doctor and skipped at start with a warning. These values, the setup token and the agent's hook profile and connector socket reach the agent's own session only, through its launch file. They are not handed to the tmux server, so other agents and other sessions on the same tmux server (such as sessions started from a phone through Remote Control) do not get them.

| Key | Default | Purpose |
|-----|---------|---------|
| `AGENT_HOOK_PROFILE` | _(unset)_ | Hook profile: `minimal`, `standard`, `strict`. Not seeded into a new config — with nothing set, a managed (always-on/Docker) launch resolves `strict` and an interactive one `standard`. Set it here to override; an ambient value in the environment outranks it. A managed launch is floored at `standard`, so `minimal` is raised. Never written to `settings.local.json`. |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | _(unset)_ | Unset, Claude Code compacts at the [window it tunes for the model](https://code.claude.com/docs/en/model-config#default-auto-compact-thresholds). Any value sets the percentage of the window at which compaction triggers, and on a model with a native 1M window it also makes that window the full 1M; to move the window, use `/autocompact` or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. |
| `MAX_THINKING_TOKENS` | _(unset)_ | Fixed thinking budget. Only models without [adaptive reasoning](https://code.claude.com/docs/en/model-config#adaptive-reasoning-and-fixed-thinking-budgets) honor it: Haiku 4.5 (what the `haiku` alias resolves to on some [third-party providers](https://code.claude.com/docs/en/model-config#model-aliases)) and Sonnet 4.5. Opus 4.6 and Sonnet 4.6 honor it too with `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING=1`. Use `effort` otherwise. |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | `"1"` | Skips the subagent spinner labels Claude Code requests every 30 seconds while a subagent runs. Reaches only the agent's own launch, so your interactive sessions in the same folder keep them. Set `"0"` to turn the labels back on. |
| `DISABLE_LOGIN_COMMAND` | `1` in the always-on session | Turns off Claude Code's `/login` in the agent's own session. Claude Code opens that menu by itself when a claude.ai login has expired, and chat messages then wait behind it, including the `reauth` reply. A `claude` you start yourself keeps `/login`. Set `"0"` to turn it back on. |
| `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` | `1` in the always-on session | Turns off the question Claude Code asks before it continues a conversation that started on another account. Chat messages would wait behind it. The agent continues, so [the new account gets the conversation's history](troubleshooting.md#agent-continues-after-an-account-change). A `claude` you start yourself is not affected. Set `"0"` and restart the agent to stop turning it off. Claude Code then asks, unless someone chose there not to be asked again. |
Modify with `/hermit-settings env` — except `AGENT_HOOK_PROFILE`, which that command refuses; edit `config.json` directly for it.

`*_STATE_DIR` vars are **not** stored in `env` — `hermitd-start` derives them from `channels.<name>.state_dir` at boot.

---

## `channels`

An assignment from chat opens a task record and runs in an internal task worker with its own context. On a Discord text or announcement channel the assignment opens a thread first; a mapped `attributes.thread_id` identifies a thread on other channels. A thread holds one open work task alongside agent-opened questions. With several work records the agent lists handles and asks which one; it binds none. New work asked in a busy thread gets its own top-level card and thread; a Discord forum post cannot host a second task. Chats without threads can hold several open records, listed by the hook and routed by the agent as continuations or independent new work.

| Platform | Thread ownership |
| --- | --- |
| Discord | One thread per task from a text or announcement channel; an existing thread holds one open work task alongside agent questions, with separate work routed to a top-level card and thread; a forum post cannot host a second task; DMs share several records. |
| Telegram | Groups and DMs share several records; a mapped topic holds one open task; separate work gets its own top-level card and thread. |
| iMessage | Several records may share a chat. |
| Channels with `attributes.thread_id` | One open task per thread; a message without the thread attribute is outside any thread. |
| Other marketplace channel plugins | Several records may share a chat id supplied by the plugin. |

A message in an open task thread costs one resident routing turn in addition to the worker's own work; the worker edits its own progress card, so progress costs the resident nothing. Results and progress cards use the channel plugin's reply/edit tools. `!mute`, `!unmute`, `!restart`, and `!help` apply to the task thread; `!mute` and `!unmute` also work in a task's own thread after the task closes. In a chat without threads, use `!restart` for the sole open task or `!restart <handle>` to select one. On a helper-bound thread, `!model` and `!effort` switch that helper and keep its conversation; a busy helper switches when its current turn ends. Per-conversation `!model` and `!effort` remain unsupported on a worker-owned thread.

Thread ownership lives in the task record under `tasks/`, not in a separate store. An allowed sender's messages in an open task thread or a shared chat with open tasks bypass the passive-chat block; a muted thread admits mentions and any addressed `!` command, so `!pause`, `!status`, and the conversation commands keep working there. A chat with no open record retains its mention requirement, except a closed task's own thread (a Discord thread or a thread-attribute thread), which stays addressed unless muted. The upstream channel plugin must still deliver the message: Discord threads inherit the parent's mention gate and sender allowlist.

Object keyed by channel name. Built-in channels (`"discord"`, `"telegram"`, `"imessage"`) resolve their plugin from `claude-plugins-official` automatically; third-party channel plugins set the `marketplace` field below. All channel configuration lives here; there is no top-level `allowed_users` key. The morning brief is the `hermitd:morning` routine, not a channel setting.

An inbound message's envelope carries a plugin-qualified `source` on the wire (e.g. `source="plugin:discord:discord"`), not this bare key — every hook that reads `channels` normalizes the envelope source back to it first (`lib/channel-envelope.ts`'s `normalizeChannelSource`), so config only ever needs the bare name shown here.

| Top-level key | Type | Default | Description |
|---------------|------|---------|-------------|
| `primary` | string | _(absent)_ | Names one channel as the main one (e.g. `"discord"`). It does not decide where messages go: [`routes` and `send`](#access-and-delivery) do. Only the upgrade from the older access settings reads it, to choose among several home chats or several maintainer chats. Must name an existing channel key. |

Per-channel keys (under `channels.<name>`):

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Whether this channel is active. |
| `allowed_users` | array | _(absent)_ | User IDs allowed to wake the agent. Being on the list, first or not, makes nobody an operator. Absent accepts all senders admitted by the plugin. `[]` accepts none. Channel setup leaves the list unset and saves who runs the agent in `operators`. It adds a newly named operator to a list that already exists. Native approval relay follows the plugin's paired `allowFrom` list. |
| `bot_user_id` | string | _(absent)_ | The agent's **own** bot account id on this platform, captured at pairing by `/channel-setup` (or backfilled by `hermit-evolve`). Three readers. It lets the reply reminder tell the model that a mention of this id is addressed to it; without it, a mention-gated channel can deliver `<@bot-id>` and the model reads it as third-party traffic. It is also what strips a leading `<@bot-id>` off a control command, so `<@bot-id> !pause` binds where a mention is required; absent the key, that whole channel's control commands silently no-op. On Discord it is also the member id in the guild-roles lookup (`GET /guilds/{guild}/members/{bot_user_id}`) that decides which `<@&role>` mentions are addressed to the agent; absent the key that lookup is skipped and a role mention never wakes a passive chat. Never an auth input: it only ever decides which message text is addressed to the agent, and who may actually issue a control command is still decided by [`grants` and `operators`](#who-may-do-what). Automatic capture covers Discord and Telegram; any other channel (iMessage, third-party plugins) prints a `SKIP` line instead, and setting the key by hand there gives the same behavior. Re-running `/channel-setup` refreshes it after a bot swap; `hermit-doctor` warns when it no longer matches the token's bot. |
| `bot_username` | string | _(absent)_ | The bot's own `@handle`, captured alongside `bot_user_id`. Telegram mentions carry the handle rather than the numeric id, so the self-mention match needs both. It is also what lets a control command addressed to the bot be accepted, in either form — the `!pause@handle` suffix, or a leading `@handle !pause` mention — on any channel with a stored handle, not just Telegram, though it's Telegram that produces both. Unlike the id, a handle can be reassigned — `hermit-doctor` warns when the bot has been renamed, because a stale handle stops matching (including suffixed commands, which stop working) and can start matching whoever claimed the freed name. |
| `passive_chats` | string array | _(absent, off)_ | Chats recorded for recall while waking only for mentions from allowed senders. Requires plugin `requireMention:false` and empty per-chat `allowFrom`. Telegram requires privacy mode disabled in BotFather; forum topics share the group id. Discord threads follow the listed parent; forum channels are unsupported. Denying Create Public/Private Threads is the zero-code alternative, at the cost of automatic task threads (see conversation ownership above). A listed DM id is just blocked. Authorized replies in a task thread, open or closed, wake without a mention unless the thread is muted. Elsewhere, reply-to-bot without a mention and plugin `mentionPatterns` do not wake in a passive chat, and neither do the five control commands — `<@bot-id> !pause` binds, bare `!pause` is swallowed. Needs `bot_user_id` or a plugin-reported `attributes.mentioned` marker and `allowed_users` (absent, every member who mentions the bot wakes it); `hermit-doctor` warns for both. An addressed turn includes the most recent un-mentioned messages from allowed senders since the agent's last recorded reply in that chat (sensitive sends are never recorded, so the boundary is the log, not every platform reply) and within the last six hours; this requires channel logging to be on, and non-allowed members' rows are recorded but never injected. Rows are kept for `knowledge.channel_log_retention_days`, `/recall` visibility follows `isolate_chats` and `shared_chats`, and `log_chats: false` stops recording for the whole channel (there is no per-chat switch); see [Security, Known limitations](security.md#known-limitations). Plugin-provided mention markers can be mapped with `attributes.mentioned`; verify group delivery in the plugin's own access settings. |
| `format` | string | _(inferred for `discord` and `telegram` keys)_ | Core send conversion and session formatting hint. Values: `discord`, `telegram`, `signal`, `matrix`, `mattermost`, `sms`, `bluebubbles`, `line`, `irc`, `email`, `ntfy`, `slack`, `google_chat`, `whatsapp`, `passthrough`. Custom keys require an explicit value; `passthrough` disables conversion and the hint. Protected like `instructions`. Model-written replies follow the hint and are sent as written. `send_script` receives converted, unsplit text. |
| `instructions` | object array | _(absent)_ | Chat policies as `[{"chat_id":"<id>","text":"<text>"}]`: unique nonempty string chat IDs and nonempty text up to 2,000 characters, with multiple lines allowed. Protected settings: the entry of the chat it is asked in takes `chat:instructions`, by default every member, and any other takes `chat:instructions-any`. Injected only on that chat's admitted turns, ahead of that chat's remembered rules. Exact chat entry wins; Discord threads otherwise inherit their parent channel. |
| `isolate_chats` | boolean | `true` | Channel-log `/recall` sees the asking chat by default; `false` widens to every chat on this channel only, including compiled pages whose `audience` is that channel. Listed shared chats from any channel are also visible. A chat whose members all have `search:everything` sees every chat, the lab's own included. A Discord thread (type 10, 11 or 12) also sees its parent channel, while the parent never gains its threads. Recall lazily looks up uncached Discord metadata; a failed lookup keeps the thread scoped to itself. An unknown channel stays private to its own chat. Terminal search without `--chat` is unscoped. |
| `shared_chats` | string array | `[]` | Chats on this channel whose log may be recalled by any chat on any configured channel, in addition to its own chat and any whole-channel grant. This includes the questions the agent asks its admins in a listed chat, so do not list a chat whose questions other chats should not see. Nightly dream files those chats as `audience: shared` compiled pages and to auto-memory; a routine or watch with its own `chat` is filed under that chat, and one without under the operator unless the routine sets `audience`. What is typed at the terminal or in the Claude app, and headless runs, are filed under the operator when any channel is enabled, and as `shared` when none is. What was filed before the first channel was added stays `shared`. |
| `unsearchable_chats` | string array | `[]` | Chats on this channel left out when another chat searches, even one with `search:everything` or on a channel with `isolate_chats: false`: their messages, and the pages and tasks filed under them. The chat itself, its threads and the host still find them. It wins over `shared_chats`. For example, list the chat where IT maintains the agent, so a chat that searches everything does not turn up its details. It is left out of search, not secret: the agent has one session and one memory, so it can still know what was said there, and reports may mention that work. A Discord thread the agent has not looked up yet counts as its own chat. |
| `operators` | string array | _(absent)_ | User ids of the people who run the agent from this channel. They hold every right the lab gave nobody else ([the defaults](#who-may-do-what)). Absent or `[]` names nobody. An id outside an existing `allowed_users` list warns and does not bypass admission. |
| `log_chats` | boolean | _(inherit)_ | Overrides `knowledge.channel_log_enabled` both ways: `false` skips this channel even when global capture is on; `true` records it even when global capture is off. Omit to inherit. Existing rows remain. Takes `settings:change`. |
| `state_dir` | string | `.claude.local/channels/<name>` | Path to channel plugin state dir — relative to project root or absolute. `hermitd-start` resolves relative paths against `cwd`; on a bare-host boot, an omitted value uses the project-local default shown here. It derives and exports `<NAME>_STATE_DIR` at boot in either case. |
| `plugin` | string | _(absent)_ | Installable plugin name when it differs from the channel server key; letters, digits, underscores and hyphens only. See [channel plugins](channel-plugins.md). |
| `send_script` | string | _(absent)_ | Executable project-relative wrapper for script-owned sends on third-party channels, or `plugin:<file>` for a sender inside the channel's own plugin (needs `marketplace`; see [channel plugins](channel-plugins.md#threads-and-notices)). Text on stdin; chat and optional thread in `HERMIT_CHAT_ID` and `HERMIT_THREAD_ID`. Direct replies include `HERMIT_REPLY_TO` when the incoming message has an ID. Only a terminal reply with that ID also sets `HERMIT_FINAL=1`; `HERMIT_LATE` is `1` for an answer to a message whose turn is over, else `0`. Command results stop at 8 messages for built-in senders or 16000 characters for a send script. A notice replaces the eighth message or follows the script text when the result is cut. A project script must remain inside the project after resolving symlinks. Without it sends return `no_send_path`, with no cross-channel fallback; model-composed notices relay through the channel's reply tool instead. A project script runs only as reviewed text: it is pinned on first use, saved with `hermitd-run script-save send <channel> --script-stdin`, and a file changed any other way keeps sending with the approved text until a review approves it (see `script_review`). |
| `attributes` | object | _(absent)_ | Maps canonical `chat_id`, `message_id`, `user_id`, `user`, `thread_id`, `mentioned` to plugin fields. Unmapped identity fields use official names; sender id and display name must differ. `mentioned` accepts `attribute` (value `true`) or `attribute=value`. `thread_id` enables `<server>:<chat>~<thread>` keys and same-thread script replies, so threads keep their parent `chat_id` and inherit their parent chat's behavior; parent lookup for threads arriving under a separate `chat_id` is Discord-only. See [examples](channel-plugins.md). |
| `marketplace` | string | _(absent)_ | Marketplace name for third-party channel plugins. When set, `hermitd-start` builds `--channels plugin:<plugin-or-name>@<marketplace>` instead of using the built-in `claude-plugins-official` mapping. Required for any channel other than `discord`/`telegram`/`imessage`. |

Example:
```json
"channels": {
  "discord": {
    "enabled": true,
    "allowed_users": ["123456789012345678"],
    "operators": ["123456789012345678"],
    "state_dir": ".claude.local/channels/discord"
  }
}
```

Manage with `/hermit-settings channels` (subcommands include `primary <name>` and `primary clear` to set or clear `channels.primary`) and `/hermit-settings brief`.

---

## `heartbeat`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Enable heartbeat on idle transitions. |
| `every` | string | `"30m"` | Heartbeat interval (e.g., `"15m"`, `"30m"`, `"2h"`). Quiet polls are zero-token at any cadence, so this sets how fast the damper-bypassing gates (pending proposals, budget, suppressed digest) are picked up — not how often the full checklist is re-read, which `clean_recheck_cooldown` governs. |
| `active_hours.start` | string | `"08:00"` | Start of active window (heartbeat pauses outside). |
| `active_hours.end` | string | `"23:00"` | End of active window. |
| `model` | string/null | `"haiku"` | Model for the heartbeat EVALUATE subagent (`opus`, `sonnet`, `haiku`). `null` uses the session model. |
| `effort` | string/null | `"high"` | Effort for the heartbeat EVALUATE subagent (`low`, `medium`, `high`, `xhigh`, `max`), passed on each dispatch. `null` uses the subagent's own effort. Haiku at `medium` misreads checklist items it gets right at `high`. `env.CLAUDE_CODE_EFFORT_LEVEL` overrides it; the top-level `effort` does not. |
| `clean_recheck_cooldown` | string/null | `"6h"` | After a clean EVALUATE (nothing found), suppress re-evaluation for this window. Trades up to this much latency for surfacing a newly-arising condition in exchange for ~3× fewer LLM wakes/active-day. `null` disables (reverts to per-tick EVALUATE). Time-sensitive gates (a pending decision with a delivery due, an unreadable decision inventory, an un-notified budget alert, the task queue and the suppressed digest) bypass the damper. A pending decision wakes only while its delivery budget is unspent and no attempt was made in the last 24 hours. |

> **Note:** The tick counter (`total_ticks`) lives in `state/alert-state.json`, not here. It is runtime state, not operator configuration.

Modify with `/hermit-settings heartbeat`.

---

## `watchdog`

Out-of-session supervisor that detects dead or wedged sessions and restarts them. On a tmux always-on boot, `hermitd-start` registers the OS scheduler automatically (`scheduler_enabled` defaults to `true`). That first registration also sets `enabled: true`; hygiene-only (`enabled: false` with the timer installed) is still valid. Opt out with `hermitd watchdog uninstall` (removes an already-registered timer and sets both flags `false`), or with `scheduler_enabled: false` before the first boot to skip registration entirely. **Docker agents:** `/docker-setup` sets `enabled: true` automatically at the end of setup; the entrypoint loop already runs the watchdog, so no host scheduler is needed.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `scheduler_enabled` | boolean | `true` | Durable scheduler policy. `true` (the default, including when the key is absent) means a tmux always-on boot will register the watchdog. `false` is the operator opt-out: boot skips registration, and doctor reports "scheduler opted out" instead of telling you to install. It only blocks *re-registration* — a timer already installed keeps ticking (and keeps restarting, since `enabled` is untouched), so on an existing install run `hermitd watchdog uninstall`, which removes the unit and sets both flags `false`. `install` sets this `true`. Docker ignores it: the entrypoint loop is not an OS scheduler, so doctor still checks the tick there. Distinct from `enabled` (recovery policy) so a hygiene-only agent can keep the timer without restarts. |
| `enabled` | boolean | `false` | Enable restart/nudge/re-arm machinery. `enabled: false` disables the wedge-detection and restart path only. `context_hygiene.clear` and `context_hygiene.compact` (see below) are scheduler-owned context-hygiene — they run on every scheduler tick regardless of this flag. |
| `ping_url_env` | string | `null` | Name of the variable in the project's `.env` holding the [outside alarm](always-on.md#outside-alarm) address. Requires automatic restart. |
| `stale_factor` | number | `2` | Heartbeat staleness multiplier. A stale heartbeat is a precondition for a nudge, not sufficient on its own. With a healthy heartbeat monitor and no wake left unconsumed for more than 30 minutes, the watchdog resets quietly instead of nudging. The heartbeat is stale when `now - mtime(state/.heartbeat) > max(stale_factor × heartbeat.every, wedge_floor)`. Raise it to widen the threshold past the floor; to tighten below the floor, lower `wedge_floor` instead. The same threshold also spaces repeat nudges inside one wedge episode (see `wedge_floor`), so raising this widens both. |
| `wedge_floor` | string | `"4h"` | Lower bound on the staleness threshold above, independent of `heartbeat.every`. Each nudge is a paid full-context wake, so its cadence is recovery policy rather than a multiple of the poll interval — the floor stops a short poll interval from tightening wedge detection by itself. Lower it to buy back faster detection on an install that deliberately tightened `heartbeat.every`; `"0s"` disables the floor entirely (plain `stale_factor × every`). Duration format: `"30m"`, `"4h"` — always a string, a bare `0` is read as a malformed value and settles back to the `4h` default. The resulting threshold also spaces *repeat* nudges inside one wedge episode: the first stale tick nudges immediately, and further ticks are counted but silent until the window elapses (`nudge-throttled` in `watchdog-events.jsonl`), so a wedge that never escalates costs one probe per window instead of one per scheduler tick. |
| `escalate_after` | integer | `3` | Number of consecutive stale watchdog cycles before escalating from nudge to restart. |
| `operator_grace` | string | `"15m"` | If `last-operator-action.json` shows activity within this window, the watchdog backs off (operator is mid-conversation). Duration format: `"15m"`, `"1h"`. |

**Decision flow (one `run` cycle):**
0. Stamp `last_run` (current UTC) into `state/watchdog-state.json` — before any gate or early exit, so it records that the scheduler/loop fired the script even when `enabled: false`. `hermit-doctor` reads this as the watchdog liveness signal (stale/missing ⇒ "enabled but not firing" when recovery is on, "scheduler isn't firing" when only hygiene needs the tick).

Pause enforcement runs next, followed by steps 1–2. Telemetry export (with a 5-second wall cap), state backup and chat retention follow step 2, before the recovery config gate. These maintenance checks run even when watchdog recovery is disabled.

Steps 1–2 are **scheduler-owned context-hygiene** — the watchdog script runs them unconditionally, before the `enabled` gate at step 3.

Nothing here types into the resident's pane. Steps 1–2, the pause abort, the wedge nudge's fallback and the monitor re-arm queue a request for the core mod, which runs it with `$.command.run` once the main turn is idle and never answers an open permission prompt or question. Each tick reads the outcomes of its own requests and logs `context-compact-result`, `context-clear-result`, `monitor-rearm-result`, `nudge-result` or `pause-abort-result`. When the core mod has not loaded for the resident session, these requests are skipped (`mod-not-loaded`) and doctor's `harness-mod` check warns; native autocompact and idle compaction still run.

1. If standalone clear is enabled, a quiet/age/policy trigger is due, and the safe execution boundary passes, queue `/clear`.
2. If routine-hygiene compact conditions met (see `context_hygiene.compact` below) → queue `/compact`, exit.
3. If `enabled: false` → exit (restart/nudge machinery disabled).
4. Read `runtime.json`. Adopt the session's launch-env stamp first: `config_dir` is assigned onto the watchdog's own `CLAUDE_CONFIG_DIR` (reaching every later `defaultConfigDir()` call, the transcript paths, and every child it spawns), a session recorded on Claude's default folder clears that variable instead (never inside a container), and `env_auth` records whether the *session's* environment owns the credential. On a host install the watchdog runs from a systemd unit / launchd job / cron entry carrying only `PATH`, so its own environment describes the watchdog and never the session; an absent stamp (pre-upgrade, or a hand-launched session) falls back to that environment. Then: if explicit shutdown markers are set, the runtime is interactive, or no tmux session is named → exit. Idle execution still permits alert reporting; monitor recovery requires the safe execution boundary.
5. If an active session's tmux session is gone → restart and end the tick, unless fresh shared-liveness says the process survived without tmux; in that orphan shape, alert and exit instead of starting a duplicate. Fresh files do not count when `runtime.json.session_pid` is no longer a running Claude process: the monitors of a killed agent write them until their next poll, then end themselves. The watchdog checks that pid only where it was recorded, so a host timer never judges an agent that runs in a container.
5a. If the current launch has no session yet (`runtime.json.session_pid` is `null` until the `SessionStart` hook stamps it) → end the tick, for up to 24h from `runtime.json.launched_at`, so no later step acts on the previous session's record. Ten minutes after the launch, first send one operator alert for it, because Claude Code may be waiting on a question it asks before the session begins. It reads no screen text. Context cleanup (steps 1 and 2 and keep-alive), pause aborts and planned restarts wait until a session begins, even past 24h.
6. If a re-auth relay was spawned or remains active → exit while it owns recovery.
6a. If the resident session's last turn failed with `authentication_failed` (the StopFailure stamp in `state/stop-failure.json`, for an expired `/login`, a dead setup token or an invalid API key alike; a stamp from another session never counts), branch on how the session authenticates. An agent using a token (per the stamped `config_dir`) spawns the re-auth relay. An agent using `/login` asks `claude auth status` first, because Claude Code reports a transient edge block such as a Cloudflare 403 the same way: a usable login means nothing fires, and a lapsed one spawns the relay, or gets a `lapsed-login-detected` notice repeating daily when the relay cannot reach anyone. A status that gives no verdict starts nothing. When `env_auth` says the session's *environment* owns the credential (an API key, a bearer token, or Bedrock/Vertex/Foundry), neither applies — there is no login to renew — so it gets its own `env-auth-failure-detected` notice on the same daily cadence and the tick stops there. Stopping is required, not incidental: the tiers below would restart the session, and a restart spawns `hermitd-start` with the watchdog's environment, which on a host unit carries no key and nothing re-derives one. The notice clears (`env-auth-failure-recovered`) once no authentication failure is stamped for the resident session.
7. If the session's own entry in Claude Code's registry reads `waiting` → send one deduplicated operator alert for the episode. The event names what it waits for (`waitingFor`, such as `permission prompt`, `input needed` or `dialog open`). Except for a permission prompt, the alert says only that the agent is waiting for technical intervention and can't reply in chat. [Run `hermitd attach` and answer on screen](troubleshooting.md#agent-stopped-at-a-question-on-its-computer). The harness sets `waiting` for any permission prompt, question, setup wizard or modal. It needs the `session_pid` stamp. A waiting session suppresses the tiers below for 24h; a dialog still unanswered past that falls through to step 10 so an unattended session is reclaimed.
8. If the transcript ends with an `enqueue` that has not drained for 30 minutes while tmux is alive → send one deduplicated `session-wedged` alert for the episode.
8a. If the newest assistant record in that same transcript tail is a harness-emitted API failure (`isApiErrorMessage`, model `<synthetic>`) reporting a usage limit or a 529/500 outage → send one deduplicated `api-failure` alert for the episode. Visibility only: nothing is restarted, nudged or suppressed, because the next scheduled wake re-fires on its own once the outage clears. Auth failures are left to step 6a so one event isn't notified twice; the stamp clears when a healthy assistant record supersedes the failure.
9. If a dialog is pending → exit before any tier that queues work or restarts the session. A supervision-only (`idle`) session skips step 10's wedge nudge and pane-frozen restart, but still reaches the monitor re-arm in step 11 — an agent rests at `idle`, so that is where a dead Monitor has to be recovered from.
10. If the heartbeat is stale and the operator is quiet and the pane is frozen for `escalate_after` cycles → restart and end the tick. Before that threshold: nudge only if the heartbeat monitor is dead or unhealthy, or a wake newer than `state/.heartbeat` has been left unconsumed for more than 30 minutes. With a healthy monitor and no such wake, reset the stale episode quietly. The first nudge of an episode posts over the inbox socket; the next one queues `/hermitd:heartbeat run`. A nudge that went over the inbox socket is re-checked against the registry on the next tick: a resident still `idle` since before the post was written never read it (refused, held, or declined), so that tick queues immediately instead of waiting out the throttle window (`socket undelivered` in the event detail).
11. If heartbeat or routine Monitor registration has drifted or liveness is stale, require the safe execution boundary before recovery. A restart ends the tick, so this step does not run after one. A context clear itself never re-arms monitors.

Recovery actions and alerts (including context resets, nudges, restarts, re-arms, `startup-stalled`, `stall-question-detected`, `session-wedged`, and `api-failure`) are appended to `state/watchdog-events.jsonl`. Restarts also set `runtime.json.watchdog_restart_reason`; `resident-start` announces the restart to the operator channel. Upgrade and requested restarts carry a one-shot planned stamp and are not recorded as crashes. Restarts the watchdog detects resume the conversation when the session id is known, no other detected restart happened in the previous hour, the transcript contains a user turn, and the resident prompt is unchanged; planned restarts (one requested through `hermitd-watchdog restart`, such as a login renewal, an upgrade, or an auto-mode rules change) also resume and neither check nor set the one-hour guard, until more than five planned restarts in an hour start fresh.

**Install:** a tmux always-on boot registers the watchdog on every qualifying boot (idempotent). Manual `hermitd watchdog install` remains the doctor's repair for a stale tick or an unbaked unit PATH. systemd user timer on Linux/WSL2, LaunchAgent on macOS, cron line printed as fallback. A first registration also flips `enabled: true` and `scheduler_enabled: true`; re-running install to repair a unit leaves `enabled` as the operator set it, so a hygiene-only agent keeps the restart tier off. The cron fallback never flips either flag — nothing was scheduled. `uninstall` removes the systemd unit or launchd plist and sets `scheduler_enabled: false` and `enabled: false`; a cron fallback must be removed manually with `crontab -e`. Docker agents don't need `install` — the entrypoint already runs the watchdog on its own ~5 min cycle.

Modify with `/hermit-settings watchdog`.

---

## `ask_gate`

Single boolean. When `true` (default), a PreToolUse hook denies `AskUserQuestion` and redirects the model to send the question via the channel reply tool and save a task record holding an `input` decision for whoever must answer, answered with `task answer`, so a spontaneous ask can't silently stall an unattended pane. The deny fires only on the **managed unattended session** (an `always_on` boot with a reachable channel, identified per-session by the `HERMIT_MANAGED` env marker `hermitd-start` sets). A terminal session (`always_on: false`), a session with no reachable channel, and — crucially — a hand-launched interactive `claude` (or `docker exec` shell) in the same project are all left untouched: without the marker they read as attended, so operator maintenance flows (`/hermit-evolve`, `/hermit-settings`, `/docker-setup`) still ask normally. See [Unattended Asks](security.md#unattended-asks) for the full taxonomy, including the watchdog's separate fail-loud check for prompts that can't be redirected this way (native permission dialogs).

```json
"ask_gate": true
```

Set to `false` to opt out entirely, or launch a one-off session with `HERMIT_ASK_GATE=off` to bypass the gate for that session only. Validated by `validate-config.ts`.

## `worktree_gate`

Single boolean. When `true` (default), the resident and its subagents are refused `EnterWorktree`, which would move the agent's working folder out of its launch folder for good, and are pointed at a `/hermitd:spawn-session --worktree` helper or the Agent tool's `isolation: "worktree"` instead. Helpers and a hand-launched `claude` keep the tool.

```json
"worktree_gate": true
```

Set to `false` when your own skills should run the always-on session inside a worktree; the change applies without a restart.

## `channel_mcp_gate`

Single boolean. When `true` (default), `!mcp disable <server>` from chat is refused for a server that carries one of the agent's enabled channels: a name starting `plugin:<plugin>:`, where `<plugin>` is `channels.<name>.plugin`, or the channel name when that is unset. Turning that server off could cut the chat needed to turn it back on. `!mcp reconnect` and `!mcp enable` are never refused by it.

```json
"channel_mcp_gate": true
```

Set to `false` to let operators turn off channel servers from chat; turn one back on from a terminal or another channel. The change applies without a restart.

---

## Settings from chat

No settings change opens a permission prompt. A protected setting is changed at once when the person who asks holds its right, and refused at once otherwise, with who can do it. Everyday settings are open to anyone who may write to the agent. In a turn nobody started, a protected change is refused and the agent asks someone who can decide; see [turns nobody started](security.md#turns-nobody-started). See [which setting takes which right](security.md#settings-from-chat).

## `budget`

Optional daily/weekly/monthly USD spend caps with an enforcement action, checked at every Stop against `state/cost-index.json`. Ships inert (all caps `null`) — set at least one cap to activate. Windows are independent: set any subset. Boundaries are computed in `config.timezone` — a `daily_usd` cap resets at local midnight, `weekly_usd` at the next Monday, `monthly_usd` on the 1st.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `daily_usd` | number \| null | `null` | Daily spend cap in USD. `null` disables the daily window. |
| `weekly_usd` | number \| null | `null` | Weekly (ISO Mon–Sun) spend cap in USD — mirrors Claude Code's own weekly usage-reset cadence, useful when the agent runs on a Max/subscription plan. `null` disables the weekly window. |
| `monthly_usd` | number \| null | `null` | Monthly spend cap in USD — aligns with a billing cycle, useful on an API-key client box where `estimated_cost_usd` is real money. `null` disables the monthly window. |
| `action` | string | `"alert"` | `"alert"`: at 100% of any cap, write a deduped breach alert — no functional change, the operator is notified. `"pause"`: also set the binding pause flag (`reason: "budget"`), which blocks every tool except a channel reply and `PushNotification` until the breached window's boundary passes (auto-resume — no operator action needed to un-stick it). |

Every session's Stop in the folder counts toward the caps and can trip the alert or pause, background helpers included. The pause gate rides the resident launch overlay ([unattended asks](security.md#unattended-asks)), so a helper already running keeps going and keeps billing until it goes idle; stop it with `claude stop <id>`.

At **80%** of any cap, a one-time warning alert is queued (separate from the 100% breach alert — both can fire independently for the same window). Alerts are deduped per period-instance (`budget-<warn\|breach>:<daily\|weekly\|monthly>:<period-key>`), so each window/level pair notifies exactly once. When several windows breach at once under `action: "pause"`, the pause resumes at the **longest** breached window's boundary (monthly > weekly > daily) — a monthly breach must not resume at tonight's midnight only to re-trip the monthly cap moments later.

Under OAuth/subscription auth, `estimated_cost_usd` (and therefore this cap) is notional — Claude Code isn't billing per-token — but the cap still bounds a runaway loop (a misfiring routine gets stopped regardless of what the dollar figure means). On an API-key client box the figure is real money; pair `monthly_usd` with a provider-side hard limit for true belt-and-suspenders coverage — this cap is a fast, local backstop, not a replacement for one.

An unrecognized model string is still priced (so caps keep working): at the current model of the tier its name contains (`fable`, `opus`, `sonnet`, `haiku`), or at the sonnet-5 rate when it names no tier, but its cost-log line is flagged `model_unpriced: true` and surfaced by `hermit-doctor`. What is priced: base input/output rates, 5-minute and 1-hour cache writes, cache reads, and fast mode. `inference_geo: "us"` is not applied.

```json
"budget": {
  "daily_usd": 5.0,
  "weekly_usd": 25.0,
  "monthly_usd": 100.0,
  "action": "alert"
}
```

Modify with `/hermit-settings`. Validated by `validate-config.ts`.

---

## `telemetry_export`

Opt-in periodic export of a sanitized health/cost bundle to a webhook, sent from the watchdog tick (not a routine — it still fires while the session is wedged or dead, which is the point). Ships inert (`enabled: false`, `destination.url: null`) — this is core's second direct outward egress after `hermit-doctor`'s `channel-liveness` check, so unlike most new features it defaults off; see [`docs/security.md`](security.md#known-limitations). Absent or disabled: nothing ever leaves the box.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `false` | Turn the export on. Requires `destination.url` to be set. |
| `destination.type` | string | `"webhook"` | Discriminated for future destinations (e.g. `"git"`); only `"webhook"` ships in v1. |
| `destination.url` | string \| null | `null` | HTTPS endpoint to POST the bundle to. `http://` is accepted (warns) for loopback receivers/testing, but is rejected when `destination.bearer_env` is set and the host isn't loopback — a plaintext endpoint would leak the token. |
| `destination.bearer_env` | string \| null | `"HERMIT_TELEMETRY_TOKEN"` | Name of an environment variable holding the bearer token — the token itself is never read from `config.json`, only from `process.env` at send time (same convention as channel bot tokens). |
| `interval_hours` | number | `24` | Minimum hours between successful exports. |
| `redact_operator_text` | boolean | `true` | `true` (default): only numerics/enums/counts are sent — `cost.by_source` keys that embed an operator-chosen routine id (`routine:<id>`) are collapsed into a single `routine` bucket so no operator naming leaves the box. `false`: also includes named free-text fields (doctor check detail, session task/tags, alert keys, last error, pause reason, recent watchdog event reasons) and the per-routine `by_source` keys verbatim. |

```json
"telemetry_export": {
  "enabled": true,
  "destination": { "type": "webhook", "url": "https://example.com/hermit-telemetry", "bearer_env": "HERMIT_TELEMETRY_TOKEN" },
  "interval_hours": 24,
  "redact_operator_text": true
}
```

**Bundle contract (`schema_version: 1`)** — this is the interface a future fleet-side receiver consumes, so the field list below is the actual data-flow answer, not just documentation:

```
schema_version, ts,
hermit: { agent_name, versions },
doctor: { ts, checks: [{ id, status }] } | null,
cost: { today, this_month, all_time: { total_cost_usd, total_tokens, total_sessions }, by_source } | null,
alerts: { active, suppressed, total_ticks } | null,
session: { id, status, date, duration, cost_usd, tokens, closed_via, proposals_created_count } | null,
runtime: { runtime_mode, paused, paused_until, watchdog: { last_run, events_last_24h } }
```

A source that's missing or unreadable on disk becomes `null` for its section — the bundle assembler never crashes on partial state.

**Retry and failure handling:** on failure the bundle is spooled to `state/telemetry/spool/` (newest 7 retained) and retried on the next due tick; a run that's still failing waits at least 15 minutes between retries regardless of `interval_hours`, so a dead endpoint can't add a timeout to every scheduler tick. After 3 consecutive failures a deduped `telemetry:export-failed` alert is raised (cleared automatically on the next success, which also drains the spool oldest-first). None of this blocks anything else the watchdog does.

**Privacy:** the destination is *your* endpoint — this is operator-directed egress (a fleet dashboard, your own monitoring), never a phone-home to the plugin authors. Even fully redacted, the bundle is behavioral metadata: spend, session cadence, when-active, health. If you run this agent on a **client project** (consultant/agency), be aware that exported cost/session figures can reveal that client's billing patterns even with `redact_operator_text: true` — point the webhook only at an endpoint you control, and prefer keeping redaction on.

**Step-by-step export:** this webhook is the health and cost bundle above. Claude Code's OpenTelemetry export is the per-step trail (prompts, model requests, tool calls). How to turn that on for a resident is [OpenTelemetry](opentelemetry.md). Event names, attributes, and collector examples are in [Claude Code's monitoring docs](https://code.claude.com/docs/en/monitoring-usage).

Modify with `/hermit-settings`. Validated by `validate-config.ts`. Manual export/debugging: `bun scripts/report-export.ts [hermit-dir] [--print]` (`--print` builds the bundle to stdout without sending or stamping state).

---

## `backup`

Saves the agent's own folder in its Git repository and keeps a private local copy with its state and secrets, driven by the watchdog tick with no model turn. On by default. Where the folder is not the agent's own, only the private copy is made and Git is never touched. Full guide in [`docs/backup.md`](backup.md).

```json
"backup": {
  "enabled": true,
  "folder": "agent",
  "schedule": "0 3 * * *",
  "remote": null,
  "push": true,
  "include": []
}
```

| Key | Meaning |
|---|---|
| `enabled` | `false` stops the commits and the private copy. |
| `folder` | Whose folder this is. `agent`: the whole folder is saved in the agent's own Git repository. `shared` (deprecated): it is also a project, so Git is never touched. Unset: nobody has said, the same as `shared` until someone does. Setup and the upgrade write it. When you change `agent` to `shared`, also remove `worktree.bgIsolation` from `.claude/settings.json`, or [helpers](backup.md#helpers) go on editing the folder directly. |
| `schedule` | 5-field cron, evaluated in `timezone`. Plain cron semantics: windows missed during downtime are skipped, never caught up, and there is no retry between windows. |
| `remote` | Where to push. `https://`, `git@host:path`, `ssh://` (converted to https, because the Docker image has no ssh client), `file://`, or an absolute path. `null` means nothing leaves the machine. |
| `push` | `false` keeps commits on the machine even with a remote. |
| `include` | Optional extras. Only `"transcripts"` is recognized. Auto-memory is always included, unless it is kept in [another folder](backup.md#memory-in-another-folder). |

The backup never runs `pull`, `fetch`, `rebase`, `merge`, `reset --hard`, `push --force` or `--no-verify`, and never edits the repository's remote configuration. A diverged remote is reported for you to reconcile.

Live state, secret-shaped paths, local settings files, helper worktrees, files over 10 MB and nested repositories are refused per path; see [`docs/backup.md`](backup.md#what-gets-refused) for the list and its limits. Push credentials come from `HERMIT_BACKUP_TOKEN`, then `GH_TOKEN`, then a `HERMIT_BACKUP_TOKEN=` line in the project-root `.env`, never from `config.json`.

Every `backup.*` key is protected: a change from chat takes `settings:change`, because a remote decides where a copy of the agent goes.

---

## `artifacts`

Publishing of the agent's pages to Claude Code's [Artifacts](https://code.claude.com/docs/en/artifacts) feature, private `claude.ai/code/artifact/<uuid>` pages, refreshed in place from the main session. The dashboard is off by default: core pre-creates no page, so which pages an agent has is the operator's or lab's choice (publish rides Claude Code's own governed path, org admin toggle, RBAC, retention, audit log, not an egress path of hermitd's own). See `docs/artifacts.md` for the full refresh protocol; this section covers the config and privacy/entitlement surface.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `dashboard` | boolean | `false` | Publish the Hermit Dashboard (status, latest brief, pending decisions, weekly evolution, compiled-docs index), refreshed by `brief`, `weekly-review` and `proposal-create`. |
| `delivery` | `"file"` \| `"link"` | `"file"` | How a page or document someone asks for reaches them. `file` attaches it in the chat and publishes nothing; a chat that cannot carry files gets the content as text. `link` publishes it to `backend` and sends the link. The dashboard is always a link. |
| `backend` | string | `"claude"` | Where pages publish. `"claude"` is Claude Code's native Artifacts. Any other value names a connected MCP artifact server. See below. |

```json
"artifacts": {
  "dashboard": false,
  "delivery": "file",
  "backend": "claude"
}
```

**Alternative backend:** setting `backend` to anything other than `"claude"` routes publishing to a connected MCP artifact server instead of claude.ai. The value is that server's name as Claude Code knows it. Setup is entirely yours and entirely manual: register the server, mint its token, and grant its tool permissions yourself; the agent neither performs nor verifies any of that. The plugin's `PreToolUse` hook (`scripts/artifact-backend-guard.ts`) refuses Claude Code's calls that create or change a claude.ai page, its data, comments or files, and names the backend in its reason. Reading claude.ai pages still works. Once set, the agent follows that server's own MCP `instructions` for how to publish (see [`docs/artifacts.md`](artifacts.md) § Non-claude backend deviations); the plugin hardcodes nothing about any particular server. If the server is unreachable or a call fails, the publish is **skipped**, not retried against claude.ai; a `state/artifacts.json` entry records which backend minted its URL, so switching backends never redeploys a page against the wrong host. Two things worth checking before you choose one: the pages are large (the dashboard can run well over 100 KB and grows with its waiting section), and the HTML they render is a fragment without a `<!doctype>` wrapper; a backend that wraps content itself handles this, one that serves HTML verbatim may render it in quirks mode.

**Requirements and fallback:** publishing needs a `/login`-authenticated session (API-key/gateway-token/cloud-provider sessions can't publish) with Artifacts entitled — available on Pro, Max, Team, and Enterprise plans, off by default in the Agent SDK/GitHub Action/MCP-server contexts and when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set. There is no reliable pre-check, so the agent just tries to publish and falls back silently to the existing markdown-only channel delivery on any failure — flip a flag on and off freely, nothing else changes.

**Publish permission:** an unattended session can't answer a permission prompt, so `hermitd-start` adds the publish permission to the launch settings while `delivery` is `link` or `dashboard` is on, with `backend` at `"claude"`. In every other case the plugin's `PreToolUse` hook refuses the calls that create or change a claude.ai page in the agent's own session; reading pages people paste still works. With the dashboard on, `file` is an instruction to the agent and not a block. A change to `dashboard`, `delivery` or `backend` from chat takes `settings:change`, and takes full effect at the next start.

**Requested pages:** anyone in the chat may ask for a compiled doc, a proposal or any other document as a page. An agent set to `link` still attaches a file when asked for one. On Pro and Max a claude.ai link opens only for the account holder, so `link` suits a Team or Enterprise account whose owner shares pages, or another `backend`.

**Privacy:** on Pro/Max, an artifact is private to your account — only you can view it, even in a shared channel. Team/Enterprise plans can additionally grant **Share** to specific org members or the whole org from the page header; sharing never crosses an organization boundary. Each published page is a rendered snapshot of agent state (cost, proposal titles/bodies, session status, and — for the dashboard's latest-brief section — the model-composed brief text) — treat it like any other operator-facing report.

**Disabling artifacts at the Claude Code level** (independent of these flags) — any of: `"disableArtifact": true` in `settings.json`, `CLAUDE_CODE_DISABLE_ARTIFACT=1`, or adding `Artifact` to `permissions.deny`. With any of these set, publish attempts fail and the agent falls back the same way as a missing entitlement. If you run the agent in tmux/headless (the norm for `hermitd-start`), also set `CLAUDE_CODE_ARTIFACT_AUTO_OPEN=0` in `config.env` — otherwise a successful publish tries to open a browser with nothing to receive it.

Modify with `/hermit-settings artifact-dashboard`, `page-delivery`, or `artifact-backend`. Validated by `validate-config.ts`. Renderer: `scripts/lib/dashboard.ts` (via `scripts/artifact.ts render dashboard`; deterministic, no model authorship except the dashboard's embedded brief text, so a refresh costs a render, not a generation).

---

## `channel_recovery`

Channel conversations interrupted by a crash, API failure or Esc are retried when the core mod is idle after 60 seconds of quiet. Each recovery turn reads that conversation's chat log before replying, so existing replies and work remain visible. Logging must be enabled for the channel. Pauses defer recovery, and muted conversations and threads owned by another agent are excluded.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | Set `channel_recovery.enabled` to `false` to turn recovery off and discard unfinished entries. |
| `max_age` | duration string | `"6h"` | Expire unfinished conversations after this age. |

Recovery stops after two attempts. API outages refund attempts and defer the next probe by 10, then 30, then 60 minutes.

## `notices`

Built-in notices the agent sends where `send.technical` says, by default its event log on the host. Set one to `true` or `false` to turn it on or off.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `prompt_waiting` | boolean | `true` | When a permission prompt has waited a few seconds unanswered and no enabled channel's `access.json` lists a paired user, sends one notice saying what step waits and to answer it in the chat that shows the request, else at the terminal or in the Claude app, at most once a minute. A channel plugin that keeps its own access list may have relayed the prompt already. With a paired user this notice is not sent, since the relay already shows Allow / Deny. A chat message sent while a prompt is open is not seen until the prompt closes. Replace it with your own `Notification` hook by setting `false`; put that hook in the project's `.claude/settings.json`, since the agent's generated hooks replace the `hooks` key of `.hermit/claude-settings.json`. |
| `auto_mode` | boolean | `false` | When auto mode denies a call, sends one notice per tool every 30 minutes with the tool, the reason and how many denials it stood in for. Off by default because the agent tries another way and asks in chat when it is stuck. Every denial is recorded in `state/permission-denied-events.jsonl` either way, and the weekly doctor check reports repeated ones. To get it in a chat, also set `send.technical`. A change applies to the next denial. |

## `context_hygiene`

Context resets are independent of task closure. A record remains open across `/clear`, `/compact` and a resident restart until it is checked, confirmed or cancelled.

### Standalone clear

| Full field path | Type | Default | Description |
|-----|------|---------|-------------|
| `context_hygiene.clear.enabled` | boolean | `true` | Enable the standalone clear rule. |
| `context_hygiene.clear.quiet` | duration string | `"1h"` | Operator quiet duration that makes a clear eligible. |
| `context_hygiene.clear.max_age` | duration string | `"24h"` | Age since the last context reset that makes a clear eligible. `clear.quiet` still applies, so raise both to keep a context longer. |
| `context_hygiene.clear.min_tokens` | number | `20000` | Minimum estimated compactible conversation tokens for any standalone clear. |

A policy change is also a trigger. The policy hash covers `INSTRUCTIONS.md`, `TASKS.md`, `CLAUDE.local.md`, `.claude/settings.json` and `config.json`, excluding `_hermit_versions` and the home chat. Missing files contribute empty content.

Every trigger requires lifecycle guards, `execution.json` idle for at least 60 seconds with matching runtime identity, no running task worker, and an idle or shell registry entry when present. The token floor must be met, and the core mod re-checks the boundary when it claims the request. The fire takes the lifecycle lock, queues `/clear`, and records the `clear:<reason>` trigger in `state/context-clear.json`. The resident's SessionStart records the reset once Claude Code has cleared the context, whoever ran it, with the new policy hash; a clear that fails or never runs stamps nothing and stays due. The same reason recorded for the current reset does not fire again. It creates no model wake and does not re-arm native monitors.

### Routine compaction

| Full field path | Type | Default | Description |
|-----|------|---------|-------------|
| `context_hygiene.compact.enabled` | boolean | `true` | Enable routine summarizing compaction. |
| `context_hygiene.compact.min_context_tokens` | number | `100000` | Compactible-conversation threshold after subtracting the recorded fixed context surface. |
| `context_hygiene.compact.min_interval` | duration string | `"4h"` | Minimum interval between routine compactions. |

Measured across seven installs from 2026-09-10 to 2026-09-24, the tier fired 6 to 20 times per install-week, and the first wake after a fire carried a median 77k to 120k fewer prompt tokens. 146 of 148 in-session context reductions came from this tier; native autocompact, then set to 65% of the window, never fired below its ceiling.

Routine compaction keeps its own operator-quiet, execution-boundary and token guards, and has a hard 60,000-token floor. It counts as done, for `min_interval` and the boundary marker, only when the core mod reports the compaction finished; a failed or uncertain one stays due. One request is outstanding at a time, and none is queued behind a pending clear. Context size uses the peak prompt tokens for one API call, not the sum of every call in a turn. A clear discards the conversation; compaction summarizes it. Neither closes task records.

### Prompt cache keep-alive

| Full field path | Type | Default | Description |
|-----|------|---------|-------------|
| `context_hygiene.keep_alive.enabled` | boolean | `true` | Allow the watchdog to refresh an idle resident's 1-hour prompt cache with a model fork. |
| `context_hygiene.keep_alive.idle_budget` | duration string | `"8h"` | Maximum time since the last resident turn during which keep-alives can run. |

Keep-alive runs only when the agent's main conversation has a one-hour cache. [By default](https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets), a Claude subscription gets one hour within its included usage. An API key, a cloud provider or usage credits get five minutes, so keep-alive does not run. To get one hour, [set `promptCacheTtl` to `1h`](https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself) in the agent's Claude Code settings. Two things follow: each cache write [costs more](https://code.claude.com/docs/en/prompt-caching#cache-lifetime), and keep-alive, which is on by default, starts to make paid model calls while the agent is idle.

Ask the agent to change a full field path, for example: "Set context_hygiene.clear.quiet to 2h." The existing `/hermit-settings watchdog` route covers context hygiene.

## `tasks`

| Full field path | Type | Default | Description |
|-----|------|---------|-------------|
| `tasks.queue_nudge_minutes` | number | `30` | Minutes a runnable resident record waits before heartbeat offers a queue notice. |

Runnable means open, `owner: resident`, no result, no waiting reason and no open helper record doing its work. Close/cancel returns the next runnable record for same-turn continuation. Heartbeat's delayed notice carries a token derived from the record ID, opening time and result revision; acknowledgement suppresses repeat notices for that state. The agent continues the record in the turn that carries the notice.

Ask: "Set tasks.queue_nudge_minutes to 90." This changes the notice delay, not a deadline or automatic closure timer.

---

## Routines

Monitor scheduling applies one global lateness limit to all scheduled routines. After downtime, the latest missed occurrence runs only if it is within `routine_max_lateness_minutes` of the current minute. Exactly the limit remains eligible; older occurrences are consumed as `skipped-late` before prechecks or model wakes. Missed occurrences still collapse into one run per routine within the existing 24-hour search window. Time an occurrence spends deferred by an open operator turn does not count toward lateness, so it fires at the first poll after the turn clears; an occurrence already past the limit when the turn opens, or one whose deferral was interrupted by downtime, is still skipped. Pause skips retain precedence. This is a dispatch-time check, not a deadline on already dispatched work.

The default is 60 minutes, including existing installations that omit the setting. For example, a 09:00 routine can run at 10:00 but is skipped at 10:01. A skipped weekly routine waits until its next scheduled occurrence. Set the limit to 1440 to retain the previous catch-up window. No config rewrite is needed to adopt the default, and operator-configured values are preserved on upgrade.

The limit requires Monitor scheduling. CronCreate fallback warns during registration that it cannot enforce the limit.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `routine_max_lateness_minutes` | integer | `60` | Global dispatch lateness limit in minutes, 1–1440 inclusive. Monitor scheduling only; no per-routine overrides. |
| `routine_interrupt_notice_days` | integer | `3` | How many days the agent tries to deliver the notice that a routine was [interrupted](always-on-ops.md#interrupted-runs), once a day from when it is first free to send it. At least 1. Each try is a model turn, so there is no value for "never stop". A change from chat takes `settings:change`. A new number applies at once, also to a notice that already waits. |
| `script_review` | object | `{"enabled": true, "watches": true, "model": null, "timeout_s": 120}` | Review of a routine gate script or channel `send_script` whose file changed without `script-save`. Before the next run, a separate `claude -p` session with only Read and Bash (at most `timeout_s` seconds) reads the file and re-saves it through `script-save review-commit`, which the auto-mode classifier judges like any save. `model` unset or `null` uses the agent's own `model`; otherwise an alias (`opus`, `sonnet`, `haiku`) or a full model id. On approval, the script runs. The undo notice for a gate goes where `send.technical` says, or to Findings on the host. A send script announces approval through the previously approved sender. Refused: the routine holds (`script_blocked`) and a send script keeps sending with the last approved text, until the agent restores the file or the operator approves it with `hermitd-run script-save approve <path>`, which takes `code:scripts` from chat. A review that cannot run holds the routine as `script_unreviewed` and skips that fire, a send script keeps the approved text and the operator hears once, and the same text is reviewed again at most once an hour. Each review is a short paid run; `enabled: false` turns reviews off, so every change waits for restore or approve. `watches` covers saved watches: each new or changed one is reviewed before it runs. `false` lets them start with no review; with `enabled: false` and `watches: true` each waits for approval. See [`docs/security.md`](security.md) § Script pins. |
| `routines` | array | `[]` | Scheduled routines. Each entry: `{id, schedule, skill, reflect_after?, model?, effort?, expect_artifact?, max_consecutive_failures?, precheck?, precheck_timeout_s?, hold_notes?, chat?, thread?, audience?, on_interrupt?, creator?, enabled}`. `creator` is the person who asked for it in chat, as `<channel>:<user id>`; the settings gate requires it there. The routine keeps running when that person later loses the right. `schedule` is a 5-field cron expression (`minute hour dom month dow`) interpreted in `config.timezone`. One native plugin monitor evaluates enabled routines in `config.timezone`. Skips cost zero model tokens. When the monitor misses its first tick, enabled routines use per-session CronCreates. `model` (optional, one of `opus`/`sonnet`/`haiku`) runs the skill in a subagent at that model to save cost on lightweight routines; omit to use the session model. Subagents run in isolated context and return only a one-line status ; only use `model` on stateless routines (not ones whose primary value is chat/transcript output), unless the skill delivers that output itself, as `hermitd:brief` does. `effort` (optional, one of `low`/`medium`/`high`/`xhigh`/`max`) sets that subagent's effort level, and agents its skill dispatches inherit it unless their frontmatter pins an effort; omit it to keep the subagent's default. It has no effect without `model`, and `env.CLAUDE_CODE_EFFORT_LEVEL` overrides it. `expect_artifact` (optional) declares the exact file the routine must produce, relative to `.hermit/` ; `raw/<name>` or `compiled/<name>`, with at most one `{date}` token expanded to `YYYY-MM-DD` in `config.timezone` at fire start. Globs are rejected. When set, the fire is only recorded as `fired` if that file changed during the run; otherwise the ledger records `failed-artifact-missing` / `failed-artifact-unchanged` / `failed-verification-error` and the operator is notified. Opt-in per routine: core cannot infer what a project-level skill writes. **Most routines should not set it** ; it fits only a single file at a path known before the run and written every run; routines whose value is chat output, or whose output is variable or runtime-named, should leave it unset (see [Routine Authoring](routine-authoring.md)). `precheck` (optional) is the routine's wake gate: one of the builtins `"reflect"`, `"doctor"`, `"later"`, `"dream"`, or a project-relative path to an executable. In monitor mode, `hermitd:later-check` also fires at each pending reminder's minute and each pending operator-origin row's due minute. `"doctor"` and `"later"` ship wired on the `hermitd:doctor` and `hermitd:later-check` routines by default ; all are pure verdict checks with no model involvement, so a gate run costs the same as the check itself. The routine monitor runs it at fire time, before waking the session; a first stdout line of `SKIP` consumes the fire and records `skipped-precheck` at zero token cost, while `WAKE`, a non-zero exit, unparseable output, or the timeout all fire the routine as an ungated one would (failures record `precheck-error` with the reason, surfaced by the `routine-precheck` doctor check). The script gets `HERMIT_DIR`, `ROUTINE_ID` and `ROUTINE_LAST_FIRED` in a minimal environment, must be read-only, and hands nothing to the skill ; no gate output reaches the session. In CronCreate fallback mode the gate runs after the wake: same behavior, no saving, except that `"dream"` cannot wait for quiet there and skips. A script precheck may also answer `HOLD <code>` to hold a routine that is blocked until someone fixes something: one notice to the routine's chat, later fires consumed silently as `skipped-held`, and the next `SKIP` or `WAKE` lifts it (see [Routine Authoring](routine-authoring.md)). `hold_notes` (optional) maps each snake_case code (40 characters or fewer) to the note that notice gives (300 characters or fewer); any other code gets a generic line, and the script's output never reaches the chat. `precheck_timeout_s` (optional, default 30, max 300) bounds one gate run. A script precheck runs only as reviewed text: save it with `hermitd-run script-save gate <routine-id> --script-stdin`, and a file changed any other way is reviewed before it runs (see `script_review`). `chat` (optional) is the chat that owns the routine, as `<channel>:<chat_id>` (for example `discord:1287345098123456789`). The fire tags its notices with the routine id (`channel-send --notice --routine <id>`), and the client text goes to that chat instead of the home chat; maintainer detail keeps its usual destination. Any configured channel can own a routine. Reply-tool skills can reach it, and model-composed notices relay through its reply tool when the channel has no direct sender or `send_script`. For a Discord public thread (type 10 or 11), a confirmed rejection (10003, 50083 or 160005) before any chunk is accepted posts the client text in its text or announcement parent (type 0 or 5), prefixed with "(the original thread is no longer reachable)". Disabled channels, private threads, forum parents, missing metadata and transient or partial failures do not reroute. A parent success still records `chat-undelivered`. For other failures, the text is saved to `state/watchdog-events.jsonl`, the home chat gets a plain line saying the routine can't post to its chat (unless the home chat is the one failing), the channel and error go where `send.technical` says, or to `state/watchdog-events.jsonl` on the host, and `routines.ts health` counts the `chat-undelivered` row. That notice is sent once a day per routine and chat. `thread` (optional, only value `"per-run"`) delivers each run with something to report as a one-line announcement in the routine's chat with the output in a thread under it; see [Routine Authoring](routine-authoring.md#delivering-each-run-in-its-own-thread). `audience` (optional, only value `"shared"`) lets every chat use what the nightly dream learns from a routine without a `chat`; by default it stays with the operator. See [who can find what a routine learns](routine-authoring.md#who-can-find-what-a-routine-learns). `hermit-settings` sets `chat` when a routine is added from any chat, including the home chat, and from a channel turn lists and edits only that chat's routines; a write from a channel turn to a routine the asking chat does not own takes `routine:manage-any`. An admitted member alone in a chat or one of its threads manages one routine bound to that chat at a time, except setting `model` or `effort` (clearing either is open); other writes by someone without `routine:manage-any`, and writes from an unknown origin, are refused. See [`docs/security.md`](security.md) § Settings from chat. Interrupted routines never repeat automatically. Omit `on_interrupt` for a chat offer to check and finish, or set it to `"technical"` for a maintainer notice only (Findings if no technical contact). See [Interrupted runs](routine-authoring.md#interrupted-runs). `max_consecutive_failures?` is an optional non-negative integer, default 3: after that many failed runs in a row (a run that reported it could not do its job, or an unmet `expect_artifact` contract) the routine stops running its skill (at zero tokens under the routine monitor; the CronCreate fallback still wakes the session to skip it), and the operator gets one notice. A reply asking to resume it, `/hermitd:hermit-routines resume <id>`, or an edit to the routine beyond `on_interrupt` starts it again. `0` never pauses. |
| `monitors` | array | `[]` | Phone sign-in setup (`hermitd run browser-host`, or `/hermitd:browser` in chat for Take over links) declares one optional `browser-handback` stream with command `.hermit/bin/hermitd-run browser events`; it is silent when idle and uses a durable delivery cursor. Declared background watches: `{id, description, command, class?, enabled, chat?, creator?}`, with `creator` as for a routine. The background watch monitor starts at boot, reloads config changes live, and restarts commands on exit with backoff (5 seconds doubling to 5 minutes). It prints one `WATCH_MONITOR_ERROR` per failure episode; a run of 10 minutes or longer ends the episode and resets the backoff. `/hermitd:watch stop <id>` sets `enabled: false` permanently. `class` is `"stream"` or `"poll"` (documentation label only). A command runs only as text a [review](security.md#script-pins) passed. The poller writes `state/watch-monitor.runtime.json`. Commands run from the project root with `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PROJECT_DIR}` substituted, inheriting PATH and exported variables; shell-profile functions are unavailable. `chat` is the owning chat as `<channel>:<chat_id>`; client notices follow routine `chat` routing, read live from config. An unreachable watch chat adds no `routines.ts health` row. Ad-hoc watches started from a non-home chat record that chat in their registry entry. |
| `routine_wake_lint` | object | `{"max_windows": 6}` | Wake-clustering lint, CronCreate fallback only (routines due in the same monitor poll already batch into one wake — nothing to lint there). On every `/hermitd:hermit-routines load`, configured routines' enabled, timezone-shifted fire times are bucketed into 30-min windows; when they spread across more than `max_windows` distinct windows, `load` logs one advisory `WARN` line naming the loneliest fires. A wake-count nudge (fewer distinct wake windows ≈ fewer cache-cold wakes); advisory only, never blocks registration. See [Staggering routines](#cron-schedule-rules) below. |
| `doctor` | object | `{"routine_cost_floor_usd": 2}` | Tunables for `/hermitd:hermit-doctor` checks. `routine_cost_floor_usd` (default 2) is the absolute `$/run` floor for the `routine-cost` check: a routine is flagged only when its per-run cost exceeds both 3× the peer median (the other routines' median) and this floor, so cheap routines that are merely relative outliers stay quiet. Raise it to suppress low-dollar noise; lower it to catch smaller regressions. `checks` (protected, absent by default) lists your own check scripts as `{id, script, timeout_s?, tier?}`: `id` is 1 to 64 lowercase letters, digits or hyphens, `script` a project-relative path saved with `script-save check <id>`, `timeout_s` 1 to 20 (default 5), `tier` only `"maintainer"`. Each runs on every doctor run with no model and adds the row `custom:<id>`; at most 10 run. See [Recipe: doctor checks](extension-contract.md#recipe-doctor-checks). |

Modify with `/hermit-settings routines`.

### Tasks

| Key | Type | Default | Purpose |
| --- | --- | --- | --- |
| `tasks.duties_open_records` | boolean | `true` | Let heartbeat and watch skills open deduplicated records when a human must act. |
| `tasks.chat_decided_proposals` | string[] | `["/hermitd:make-me-proactive apply"]` | Apply procedures whose proposals a chat may consent to: the home chat or one that gets the agent's questions. The offer goes to that chat (`Decided-In:` on the proposal, with that procedure as `Resume:`), whoever has `answer:proposals` there answers it, by default every member, and only that procedure acts on the yes. An offer asked for in any other chat goes to the home chat. An offer nobody asked for (`Source: auto-detected`) goes to the `chat` of the routine that makes it when that chat may consent, else to the agent's home chat. Every other proposal takes `answer:proposals-any`. `[]` leaves every proposal to that right. |

Task policy wording lives in operator-owned `TASKS.md`. Transition validity and closure evidence stay in code. See [Task records](task-records.md).

### Cron schedule rules

The `schedule` field uses standard 5-field cron syntax: `minute hour dom month dow`.

| Field | Range | Notes |
|-------|-------|-------|
| minute | 0–59 | |
| hour | 0–23 | |
| dom | 1–31 | day of month |
| month | 1–12 | |
| dow | 0–7 | day of week (0 and 7 = Sunday) |

Atoms: `*` (any), exact value, comma-separated list (`1,15`), range (`9-17`), step (`*/15`, `0-30/10`). Named days/months and macros (`@daily`) are not supported. Both DOM and DOW non-`*` in the same expression is rejected (ambiguous semantics). Leading zeros are allowed (`09` = `9`). Step base `0` is invalid (`*/0`).

**Monitor mode** evaluates each routine's `schedule` directly against `config.timezone` — no shift needed, so none of the shift caveats below apply to it.

**CronCreate fallback** shifts each routine's `schedule` from `config.timezone` to the machine's local timezone before registering — CronCreate only knows machine local time. This happens at session start and on every `/hermitd:hermit-routines load`. The shift handles minute-granularity offsets, so half-hour and 45-minute IANA zones (Asia/Kolkata, Australia/Adelaide, Asia/Kathmandu) work correctly. DOW is shifted automatically when a day-wrap occurs.

CronCreate fallback uses `hermitd:heartbeat-restart` internally for a fixed daily 04:00 anchor in `config.timezone` (machine-local time when unset). It renews fallback registrations in place and detects DST changes within 24 hours. **On the DST transition day itself, one CronCreate-mode fire may land at the wrong wall-clock hour.** Monitor mode evaluates schedules in `config.timezone` directly: a schedule inside the skipped spring-forward interval fires one hour later that day, and a fixed-hour schedule inside the repeated fall-back hour fires on its first occurrence only (a wildcard or stepped hour field fires in both occurrences). If your `config.timezone` is null, schedules pass through unchanged (machine-local time used as-is).

Schedules that cannot be expressed as a single CronCreate after shifting are passed through unchanged with a warning: mixed day-wrap on restricted-DOW schedules, and hour step patterns (`*/7`) that lose their structure. Avoid these in routines when `config.timezone` differs from the machine TZ; split into separate fixed-time entries instead.

**Clustering and staggering routines.** In Monitor mode, routines due in the same poll batch share one wake, so exact co-scheduling is cheapest when they can run together. Offset routines you want as separate turns by a few minutes to keep each fire inside the prompt-cache window. In CronCreate fallback, co-scheduled routines fire as separate idle turns; the same small stagger lets later turns reuse warm context. The defaults stagger daily `reflect` at `0 9` and weekly `hermit-doctor` at `10 9`. Plugin checks are ordinary routines with their own cron schedules.

Beyond that intra-cluster stagger, the number of *distinct* times of day the agent wakes also matters — each cache-cold wake re-warms the whole context. `hermit-routines load` lints this: when enabled routines spread across more than `routine_wake_lint.max_windows` (default 6) distinct 30-min windows, it logs one advisory line naming the loneliest fire-times so you can consolidate them into fewer wake windows. Every-hour routines (hour field `*`, `*/1`, or `0-23`) are excluded, since they wake continuously by design.

---

## `knowledge`

Optional. Controls domain knowledge retention and startup injection. Who may find a compiled page is set on the page itself, by its [`audience`](frontmatter-contract.md#core-field-rules-knowledge-artifacts-and-writer-defined-records).

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `raw_retention_days` | integer | `14` | Days before raw artifacts are archived to `raw/.archive/` by the weekly review |
| `compiled_budget_chars` | integer | `2500` | Character budget for the compiled knowledge catalog injected on fresh and resumed SessionStart (range: 500–6000); post-compaction startup uses a separate bounded delta capsule |
| `working_set_warn` | integer | `20` | Warn in weekly review when unsuperseded compiled artifact count exceeds this |
| `channel_log_enabled` | boolean | `true` | Episodic channel-log capture. Set `false` to disable both capture hooks. Per-channel `channels.<name>.log_chats` overrides this switch both ways. Takes `settings:change`. Disabling capture leaves previously logged rows subject to retention |
| `channel_log_retention_days` | integer/null | `180` | The background timer checks weekly and deletes incoming and outgoing messages older than this many days across all chats. `null` keeps everything. Invalid values skip deletion. See [chat retention](#chat-retention). |
| `usage_stale_days` | integer | `30` | Days without tracked use before the weekly review lists a compiled doc as untouched |
| `usage_auto_archive` | boolean/null | `true` | Let the weekly review move untouched compiled docs to `compiled/.archive/`. `false` or `null` only lists them |
| `archive_retention_days` | integer/null | `null` | Days before entries in `raw/.archive/` are purged. `null` keeps them forever |
| `dream_max_budget_usd` | number | `10` | Target cost of one nightly dream run, in API-equivalent US dollars at list price. The run estimates its cost from what its analyzers cost per evidence token in recent runs plus the organizers' fixed cost, exports the oldest evidence that fits within at most 60 inputs, and leaves the rest for the next night. It is an estimate, not a hard cap: the routine's own session is not counted, and the oldest entry always exports. On a subscription this measures usage, not money |

```json
"knowledge": {
  "raw_retention_days": 14,
  "compiled_budget_chars": 2500,
  "working_set_warn": 20,
  "channel_log_enabled": true,
  "channel_log_retention_days": 180,
  "dream_max_budget_usd": 10
}
```

Modify with `/hermit-settings`. Validated by `validate-config.ts` when present.

### Chat retention

The watchdog checks `state/channel-log.sqlite` once a week, starting a week after it first sees a matching installed core version. The host timer or Docker loop runs cleanup even with recovery, backups, reflection and weekly reports off. An agent opened only by hand without a background timer gets no automatic cleanup.

Deleted messages disappear from chat history and recall searches. Messages on the original platform, transcripts used by nightly dream, private copies and saved knowledge stay intact. To keep the old limit, set `knowledge.channel_log_retention_days` to `90`. An upgrade saves `null` when the weekly review was disabled or missing and no limit was saved. A review paused after failures still counts as enabled. A saved limit applies even when the report is off.

---

## `skills`

`skills.learning` defaults to `true`: closed delegated tasks and tasks with at least ten resident tool calls while the task is open receive a best-effort skill review in the main session after closure, only in `auto` or `bypassPermissions` mode. A lost review is not resumed and no per-task result is stored. `skills.notify` accepts `off`, `on` (default), or `verbose`: no close-reply learning line, one line only when a skill changed, or that line plus a short change preview. Set these through `/hermitd:hermit-settings skills-learning` and `skills-notify`. Learning writes require `permission_mode` `auto` or `bypassPermissions`.

## `reflection`

Optional. Tunes how the self-improvement pipeline graduates patterns from the observations ledger.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `graduation_min_sessions` | integer | `1` | Minimum number of distinct sessions a pattern must appear in before it graduates from `state/observations.jsonl` to a proposal candidate. 1 = surfaces after the first session (default); 2 = requires recurrence across two separate sessions (pre-v1.2.6 behavior). |

```json
"reflection": {
  "graduation_min_sessions": 1
}
```

At `1`, a ledger candidate graduates on its first sighting — the three-condition rule's cross-session *recurrence* (condition 1) is satisfied by the ledger entry itself, while *meaningful consequence* and *operator-actionable* still gate through triage. Structural drift (`storage-drift:*`, `schema-drift:*`) is recorded once per occurrence rather than once per session, so it graduates only at `1`; set `2` to suppress single-sighting drift proposals while still graduating genuinely recurring behavioral patterns.

Set to `2` if the operator channel gets noisy. Applies to the observations-ledger graduation gate; close-time learned skills use their own task trigger. Validated by `validate-config.ts` when present. Modify with `/hermit-settings reflection`.

---

## `browser`

The top-level `browser` object is protected: a change from chat takes `settings:change`. Missing browser defaults are read from the plugin and never written into config. New hatches default on; the upgrade migration preserves existing choices and authenticated Chrome, and leaves operator-installed Docker browsers off.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `enabled` | boolean | `true` | The agent's managed browser. Use `/hermitd:hermit-settings browser` to decline; On tmux it applies at the next `hermitd restart`; on Docker either toggle applies at the next `hermitd update` through the `HERMIT_BROWSER` build argument, without rewriting the Dockerfile. |
| `default` | string | `agent-browser` | `agent-browser` or `chrome`. Choosing Chrome requires `chrome: true`; turn the default back to `agent-browser` before disabling Chrome. Set through `/hermitd:hermit-settings browser-default`. |
| `use_when_fetch_fails` | boolean | `true` | Opens a page in the agent's browser when WebFetch cannot read it: a refusal (401, 402, 403 and similar), a rate limit that persists after a retry, a timeout, an empty or JavaScript-only page, or a block notice returned with HTTP 200. A plain 404 does not count. Set `false` to have the agent report the block and offer the browser, opening it only when asked. Has no effect while `enabled` is `false`. Set through `/hermitd:hermit-settings browser-use-when-fetch-fails`. |
| `port` | integer or null | `null` | Viewer loopback port, 1–65535, saved by `hermitd run browser-host`. |
| `host` | string or null | `null` | Verified Tailscale DNS host saved by the host command. Links use `https://<browser.host>:<browser.port>/?task=<id>`. Authenticated HTTP and socket requests must match this Host. |
| `temporary_links` | boolean | `false` | Research preview. Set to `true` to let the agent send an admin a private Take over link through a temporary Cloudflare address, with nothing to install. Off by default because it puts the signed-in browser behind a public address. `false` also closes an open link. On Docker with the network guard, it applies after the next `hermitd restart`, which allows `trycloudflare.com` and `argotunnel.com`. Set through `/hermitd:hermit-settings browser-temporary-links`. See [Take over links](how-to-use.md#take-over-links). |
| `link_url` | string or null | `null` | Research preview. Your own public address for Take over links, `https://<name>` with an optional port and no path. It is used instead of a temporary Cloudflare address. Run `hermitd run browser-host` on the host after changing it. Set through `/hermitd:hermit-settings browser-link-url`. |
| `link_port` | integer or null | `null` | Loopback port that `link_url` must point at, saved by `hermitd run browser-host`. It is never the same as `port`. |
| `inactivity_timeout` | integer | `900` | Seconds the signed-in browser stays open with no task holding it and no person in control before the agent closes it. Sign-ins stay in the profile and the next task reopens it. Set to `0` to turn the idle close off; the close also frees the memory flow capture holds, so with `0` a busy page left open keeps growing. Checked once a minute, so a change applies within a minute and values under 60 act as about one minute. Set through `/hermitd:hermit-settings browser-inactivity-timeout`. |
| `viewport` | string or null | `null` | Page size for the agent's signed-in browser as WIDTHxHEIGHT, such as `"1280x900"`. `null` keeps phone width (500px). Applied at the agent's first command after the browser starts and after a person hands control back; Take over still shows phone width. Anonymous `--session` browsers are unaffected. Set through `/hermitd:hermit-settings browser-viewport`. |
| `chrome_save_passwords` | boolean | `false` | Let Chrome offer to save passwords in the signed-in profile on its next start. Existing passwords can still autofill. Independent of `saved_logins`. Enabling from chat also requires `security:credentials`. |
| `saved_logins` | boolean | `true` | Set to `false` to prevent the agent from saving or using logins. The browser policy applies the next time the agent's browser starts. Existing logins stay on disk until deleted. Set through `/hermitd:hermit-settings browser-saved-logins`. |
| `software_webgl` | boolean | `true` | Renders WebGL in software (SwiftShader) when no GPU is usable, so WebGL sites work in Docker and on GPU-less hosts. Docker adds `--enable-unsafe-swiftshader --use-gl=angle --use-angle=swiftshader-webgl`; a host adds `--enable-unsafe-swiftshader`, which does nothing while a GPU works. Set `false` to turn it off. Applies at the next start of the agent's browser. See [security](security.md#known-limitations). |
| `chrome_args` | array | `[]` | Extra Chrome flags, one per entry (`["--lang=pt-PT"]`), appended after the agent's own flags on every browser launch. The browser refuses to start (`browser_arg_refused:<flag>`) on flags that take over its profile, debugging port, user agent or headed mode, replace its metadata block, load extensions or disable web security, and on `--no-sandbox` outside Docker. Applies at the next start of the agent's browser. |
| `executable_path` | string or null | `null` | A Chromium-based browser the agent's signed-in browser and anonymous Chrome `--session` browsers run instead of the Chrome that `chrome` chooses: an absolute path, or a command name found on `PATH` (`google-chrome`). With it, anonymous sessions skip the user agent matched to that Chrome. Point at the browser binary itself, not a script that starts it without `exec`, so the agent can tell when it is running. Install it yourself; on Docker, in `docker-build.hermit-local.sh`. On a Linux host that restricts unprivileged user namespaces, the AppArmor profile from `hermitd run browser-host` covers only the Chrome that `chrome` chooses, so the browser you choose needs its own profile or setuid sandbox, or it stops with `browser_sandbox_blocked`. `null` uses the Chrome that `chrome` chooses. A new value applies at the next start of the agent's browser, but one that is not an executable file refuses signed-in browser commands at once with `browser_executable_missing:<value>`. |
| `chrome` | string | `"chrome"` | Chrome build for the agent's browser, the same on hosts and Docker (research preview). `chrome` is stable Google Chrome, which sites with bot checks accept like an ordinary Chrome; `chrome-for-testing` is the pinned, checksum-verified Chrome for Testing build. On Docker it chooses what the image installs: Google Chrome comes from Google's signed apt repository on amd64 and arm64, is not version pinned, and has its version recorded in the image when the browser layer is rebuilt; a change applies at the next `hermitd update`. On a host, `chrome` uses an installed Google Chrome (`/opt/google/chrome/chrome` on Linux, `Google Chrome.app` in `/Applications` or `~/Applications` on macOS). Without one, `hermitd run browser-host` asks once on an apt host whether to install `google-chrome-stable` from Google's signed apt repository and saves `chrome-for-testing` if you decline; otherwise the agent uses the bundled Chrome for Testing. Your package manager, not the agent, updates a host Google Chrome; `hermitd doctor` warns when it changed under a running browser, which loads the update at its next start. On a host a change applies at the next start of the agent's browser. `executable_path` overrides both builds. Switching back to `chrome-for-testing` can leave a profile written by a newer Google Chrome that the pinned build will not open; sign in again if it does. Set through `/hermitd:hermit-settings browser-chrome`. |
| `engine` | string | `"chrome"` | Engine for anonymous `--session` browsers: `chrome`, `firefox`, `lightpanda` or `obscura`. The signed-in browser always runs Chrome. The other engines refuse Chrome flags, so they launch without the agent's flags, including its block on the `169.254.*` cloud-metadata addresses; only the agent's URL check remains, and it does not follow redirects. A per-command `--engine` may pick only `chrome` or this value (`browser_engine_refused:<value>`). Install the engine yourself. Firefox needs version 150 or newer from Mozilla's build or a distro package and is set as `engine_path`; snap Firefox does not start under agent-browser. Applies at the next anonymous session. |
| `engine_path` | string or null | `null` | Binary for a non-Chrome `engine`: an absolute path, or a command name found on `PATH`. `null` lets agent-browser look for it. A value that is not an executable file stops anonymous commands with `browser_executable_missing:<value>`. |
| `default_args` | boolean | `true` | `false` drops the agent's own anti-detection flag, its WebGL flags, smooth scrolling (on otherwise, as in a person's browser; `"smoothScrolling": false` in `options` turns it off alone) and the anonymous user agent matched to the agent's Chrome, and lets `chrome_args` set `--user-agent`. The metadata-address block, the Docker `--no-sandbox` switch and the signed-in window geometry stay. Applies at the next start of the agent's browser. |
| `unsafe` | array | `[]` | Explicit security opt-ins, one token per entry: the Chrome flags `--load-extension`, `--disable-extensions-except` and `--disable-web-security`, and the `options` keys `plugins`, `extensions`, `initScripts`, `enable`, `allowFileAccess`, `ignoreHttpsErrors`, `caCert`, `cdp`, `autoConnect`, `provider`, `restore` and `state`. Without its token, a flag stops with `browser_arg_refused:<flag>` and a key with `browser_option_refused:<key>`. The matching command-line flag (such as `--ignore-https-errors`, `--cdp` or `connect`) stops with `browser_flag_refused:<flag>`. |
| `options` | object | `{"capture": ["flow"]}` | [agent-browser config](https://agent-browser.dev/configuration) keys (camelCase, such as `proxy`, `idleTimeout`, `userAgent`, `colorScheme`, `downloadPath`) written to the config file the agent hands agent-browser; nothing from the environment or `~/.agent-browser/` reaches it. Keys the agent sets or that attach another browser are always refused with `browser_option_refused:<key>`: `session`, `sessionName`, `namespace`, `profile`, `encryptionKey`, `actionPolicy`, `headed`, `executablePath`, `args`, `engine`, `streamPort` and `dashboardAllowedOrigins`. `userAgent` replaces the matched user agent in every browser, including the signed-in one, and arrives as an override that leaves the brand hints (`Sec-CH-UA`) empty; `idleTimeout` applies to anonymous sessions only (`inactivity_timeout` governs the signed-in browser). agent-browser accepts unknown keys silently and rejects the whole file on a wrong type. Launch keys apply at the next browser start, live keys at the next command. `capture` (an array; a string makes agent-browser ignore the whole file) turns on request capture so routines can save and rerun [flows](../skills/browser/flows.md); `"capture": []` turns it off and upgrades keep that value. While capturing, `har stop` is unavailable. Firefox sessions run without capture, since agent-browser refuses it there. `"observe": true` adds `--observe` to every command that changes the page. |

`/hermitd:browser` checks `browser:control` grants and asks for the host command once; the command declares the `browser-handback` monitor. The command skips Tailscale and leaves `monitors` untouched when no route is requested. With Take over links on, it also opens the port behind `link_url`, and it sets up Tailscale only when `port` is already set or it runs as `hermitd run browser-host tailscale`. Managed Docker images carry `/etc/hermit/managed-browser` containing `display=plugin`; the plugin starts the display on demand. Older bare markers require `hermitd update`, and unconverted Docker files require `/hermitd:docker-customize "Convert"` before the rebuild. See [Browser Tasks](how-to-use.md#browser-tasks) and [host prerequisites](../skills/browser/host-setup.md).

## transcription

Voice-note transcription is enabled by default, including when the block is absent.

| Key | Default | Purpose |
|-----|---------|---------|
| `transcription.enabled` | `true` | Transcribe inbound voice notes. Set to `false` to disable transcription and downloads. |
| `transcription.echo` | `true` | Echo the transcript into the same chat before replying to its content. |

There is no key for the engine: a script saved as `.hermit/transcribe` replaces the built-in one ([Other engines](voice-notes.md#other-engines)).

## `docker`

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `packages` | array | `[]` | Apt packages read from config before every host lifecycle render. Add or remove through `/hermitd:hermit-settings docker`, then run `hermitd restart --build`. |
| `recommended_plugins` | array | `[]` | Plugins installed on container boot after confirmation through `/docker-setup`, settings, or `/hermitd:channel-setup` Other. |
| `git_identity_mount` | boolean | `true` | Mount the host Git identity into the container. |
| `security.managed_ceiling` | boolean | `true` | Protected `docker.security.managed_ceiling` controls the managed never-allowed deny floor and conditional bypass lock. Takes effect on rebuild; `false` omits the file. Switching to `bypassPermissions` also needs `hermitd restart --build`. See [Managed deny floor](security.md#managed-deny-floor-in-docker). |
| `security.network`, `security.resources`, `security.audit` | object | absent | Protected. Written by `/hermitd:docker-security` on the host. See [Docker Security](docker-security.md). |
| `security.credential_proxy` | object | absent | Protected. `{ "enabled": true }` when `/hermitd:docker-security` added the credential proxy sidecar. Read by the wizard and doctor; the mapped hosts and values live in a host-only store. See [Credential proxy](docker-security.md#credential-proxy). |
| `fleet_mesh` | boolean | `false` | Opt-in, same-box Docker peer discovery and messaging. Requires the two external volumes and the pid namespace holder documented in [Always-On Mode](always-on.md#fleet-mesh-opt-in). Set it in `config.json`, then re-run `/docker-setup`. |

### `recommended_plugins` entry schema

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `plugin` | string | _(required)_ | Plugin name to install (substring of `claude plugin list --json` `id` left of `@`). |
| `marketplace` | string | `"anthropics/claude-plugins-official"` | Marketplace `org/repo`, passed as `claude plugin install <plugin> --marketplace <org/repo>`, which adds the marketplace on first boot. |
| `scope` | string | `"project"` | Install scope: `"project"` or `"local"`. |
| `enabled` | boolean | `false` | Whether to install on container boot. |

**Security model:** The entrypoint installs every `enabled` entry regardless of marketplace. The safety gate is at configuration time: entries are only written here when the operator explicitly confirms the list during `/docker-setup` or `/hermit-settings docker`, or confirms the exact channel plugin and repository through `/hermitd:channel-setup` Other. Channel setup uses `channel-register` to merge channel fields and append only missing boot entries, and from chat a new channel takes `grants:manage`, `settings:change` and `access:allowed-users`; activate with `hermitd restart --build`. See [Recommended Plugins](recommended-plugins.md) for details.

Modify `packages` and `recommended_plugins` with `/hermit-settings docker`. `docker.git_identity_mount` is protected and controls the generated host Git identity mount.

`Dockerfile.hermit` and `docker-compose.hermit.yml` carry a `Generated by hermitd <version>` header and are regenerated from config on every host `up`, `restart` and `update`. Unconverted files stay untouched until docker-customize "Convert" completes. A newer version line alone keeps the approved files and prints a warning. Changed generated content requires a compatible host core. Customize through `docker.packages`, `docker-build.hermit-local.sh` (root at image build after Claude Code and Bun), `docker-entrypoint.hermit-local.sh` (claude at boot), and `docker-compose.override.yml`. The build context must include `docker-build.hermit-local.sh`: an allowlist `.dockerignore` needs a `!docker-build.hermit-local.sh` line. The plugin never writes the three operator files. The security overlay and netguard files are rendered from `docker.security` at the same boundaries; operator DNS lines go in `.hermit/docker/dnsmasq.hermit-local.conf`. Compose order is base, security overlay if present, operator override if present; the operator override wins. API keys belong in `.env`, since host-shell-only exports are not forwarded.

---

## Voice — `voice`

How the agent talks to you is a config setting, rendered into a native Claude Code [output style](https://code.claude.com/docs/en/output-styles). The style reaches the **system prompt** at session start, which is why it holds for a whole session and survives compaction, where startup context fades.

```json
"voice": { "style": "Concise", "prose": null }
```

| `style` | What you get | File on disk |
|---|---|---|
| `null` (default) | The agent doesn't own the key. Whatever you picked in `/config` — including styles the agent doesn't render, like `Explanatory` — stays yours; the agent only reports it. | none |
| `"default"` | Claude Code's Default style. Lowercase: the `/config` picker displays "Default" but persists the lowercase literal. | none |
| `"Concise"` | Leads with the result, skips narration, keeps error and security detail in full. | none |
| `"custom"` | `prose` — your own words — becomes the voice. Requires a non-empty `prose`. | `.claude/output-styles/hermit-voice.md`, rendered from `prose` |

Change it with `/hermitd:hermit-settings voice`, from a terminal or from your chat. The style name is an everyday setting; custom prose takes `settings:instructions` from chat (it becomes every future session's system prompt).

Notes:

- **`config.json` is the truth; the rest is its render.** `hermitd-start` writes `outputStyle` into the launch overlay; `apply-settings.ts voice-render` renders the style file for `custom` — at hatch, when you change the voice from a terminal, and at every boot. Edit `voice.prose`, not the rendered file: a hand-edit there is overwritten at the next restart.
- **Resident launch scope.** Only sessions started through `hermitd-start` receive the voice selection. The rendered style file remains gitignored.
- **Changes apply at the next hermitd-start.** The launcher renders the settings overlay for that resident session.
- **An unset voice is left alone.** Neither hatch nor boot reclaims a key you set yourself; `hermit-doctor`'s `voice-carrier` check reports what's persisted and flags only a real mismatch with `config.voice`.
- **The rendered voice file is gitignored**, so it doesn't travel with a clone (it's in `.worktreeinclude`). Migrating `config.json` is enough on its own: the next boot re-renders it.
- **Tone only.** Project focus, constraints and approvals stay in `INSTRUCTIONS.md`; channel routing rules ship with the plugin.

---

## Environment Variable Flow

```
config.json "env"  ->  hermitd-start.ts  ->  launch overlay "env"  ->  Claude Code  ->  hooks, Bash
                   ->  shell env (tmux temp file / Docker environment:)  ->  MCP servers
```

- **Shell env only, as far as the agent is concerned:** `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY` (OAuth credentials live in `.credentials.json`, written by `claude /login`). In Docker, keep `ANTHROPIC_API_KEY` in `.env`: a key exported only in the host shell is not forwarded to the container. Claude Code stopped reading `CLAUDE_CONFIG_DIR` from *project* settings in 2.1.251, which is the scope `settings.local.json` occupies, so shell env is the only carrier `hermitd-start` has for it.
  - **But Claude Code also honors it from your own user or managed settings' `env` block**, and a value set there re-points `.credentials.json`, sessions, plugins and hooks without ever passing through the launcher's environment. `hermitd-start` cannot see it, so nothing outside the session can infer it. That is why the `SessionStart` hook stamps the resolved value into `state/runtime.json` as `config_dir` — the watchdog, which runs from a systemd unit or cron entry carrying only `PATH`, adopts the stamp instead of guessing from its own environment.
- **Hooks:** the hooks of hermitd and its plugins use the environment of the session they run in, on a host, in Docker and in an interactive session. They do not read the project's `.env` files or `bunfig.toml`. An `.env` value the agent was started with reaches them; an edit reaches them when the agent does, at its next start on a host or when the container is recreated. For an interactive session, set a value such as `AGENT_HOOK_PROFILE` or `RELAY_STATE_DIR` in the shell that runs `claude`.
- **Project `.env` on a host:** see [Values from the project `.env`](#values-from-the-project-env). In Docker, Compose's `env_file` delivers it instead.
- **Launch overlay and process env:** all `config.env` keys except `AGENT_HOOK_PROFILE`, including `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES`.
- **Process env only (never persisted):** `AGENT_HOOK_PROFILE`: resolved per launch and delivered via the tmux env file (an agent in Docker launches through tmux too), and stripped from `settings.local.json` so an interactive `claude` in the same project never inherits the managed session's profile. Independent [spawn gate sessions](remote-endpoint.md#operator-only-spawn-gate) do not inherit that profile either.
- **Derived at boot:** `DISCORD_STATE_DIR`, `TELEGRAM_STATE_DIR` — injected into shell env (tmux forward) and the launch overlay by `hermitd-start`, from `channels.<name>.state_dir` or, on a bare-host boot when that key is absent, `.claude.local/channels/<name>`

### Values from the project `.env`

On a host, `hermitd-start` reads `.env`, `.env.<mode>`, `.env.local` and `.env.<mode>.local` from the project folder at every start, later files winning. The mode is `development` unless `NODE_ENV` in `.env` or `.env.local`, or else in the shell, says `production` or `test`; `test` skips `.env.local`. The values go to this agent's own session through its launch file, which only your user can read and which is removed as the session starts. They are not handed to the tmux server, so another agent on it does not get them. A variable exported in the shell that first starts tmux, and named in no `.env`, still reaches every agent on that server. An edit or a removed line takes effect at the next start.

- **Order:** `.env` wins over the shell you start from, and both win over `config.env`. Values are taken as written: `$NAME` inside one is not expanded.
- **Quoting:** put a value that contains `$` or `#` in single quotes, as in `CRM_API_KEY='...'`, and it is read the same on a host and in Docker. Without them, Docker Compose expands `$NAME`, turns `$$` into `$` and leaves out a name that is not defined, while a host cuts an unquoted value at `#`. In Docker, `/hermitd:hermit-doctor` warns about a value that lost text this way. This is for the project's `.env`: a channel's own `.env` holds its token without quotes.
- **Settings are the exception:** `.env` can supply `ANTHROPIC_*`, `CLAUDE_*`, `*_STATE_DIR`, `AGENT_HOOK_PROFILE` and names with an empty value, but a value from the shell you start from wins over it. The agent can write `.env`, so it cannot use the file to override those. A watchdog restart keeps the shell's value while the tmux server that has it runs, and only for a name this agent was once started with. After changing or removing one, restart from a terminal: a restart from inside the agent carries its current settings over.
- **Login session names win too:** `.env` fills in the locale, `TMPDIR`, `DISPLAY`, `XDG_*` and the SSH and D-Bus sockets only when the start has none. The same goes for `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM` and `TMUX_TMPDIR`, which running tmux takes: a value the file fills in for these does reach the tmux server.
- **Not taken from `.env`:** the names below. The start prints the ones it left out, never their values, and continues.

  | Names | Why | Where to set them instead |
  |---|---|---|
  | `LD_*`, `DYLD_*`, `BASH_ENV`, `BUN_OPTIONS`, `BUN_INSTALL`, `BUN_ENV` | Change how the programs that start the agent run | `config.env` |
  | `CLAUDE_CODE_SYNC_SKILLS`, `CLAUDE_CODE_SYNC_PLUGINS`, `CLAUDE_CODE_PLUGIN_CACHE_DIR`, `CLAUDE_CODE_PLUGIN_SEED_DIR`, `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`, `CLAUDE_CODE_RESTRICTED` | Change how Claude Code starts | `config.env` |
  | `CLAUDE_CODE_PROCESS_WRAPPER` | Changes how Claude Code starts | `env` in the user `settings.json` of Claude Code |
  | `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` and `CLAUDE_CODE_DISABLE_` with `POWERSHELL_CMD_RM_DENY`, `DANGEROUS_RM_TIMEOUT`, `SUBSTITUTION_RM_PROMPT`, `INLINE_SHELL_RM_PROMPT`, `MOUNTED_DRIVE_RM_PROMPT`, `ULTRAREVIEW_TRUST_CHECK` or `UNCHECKED_ACTIONS_ERROR` | Loosen Claude Code's permission checks | `config.env` |
  | `UID`, `EUID`, `PPID`, `SHELLOPTS`, `BASHOPTS`, `BASH_VERSINFO`, `BASH_ARGC`, `BASH_ARGV`, `BASH_LINENO`, `BASH_SOURCE`, `FUNCNAME`, `GROUPS`, `HISTCMD`, `LINENO`, `OPTIND`, `RANDOM`, `SRANDOM`, `SECONDS`, `TMUX`, `container`, `CLAUDE_CODE_REMOTE` | Set by the shell, tmux, the container or Claude Code | Nowhere: use another name |
  | `AGENT_DIR`, `CLAUDE_PLUGIN_ROOT`, `EVAL_HERMIT_RESIDENT` and hermitd's own switches: `HERMIT_` with `RESIDENT`, `MANAGED`, `DIR`, `PLUGIN_ROOT`, `FORCE_BOOT`, `ASK_GATE`, `CACHE_GUARD`, `DENY_NOTIFY`, `NOW`, `CRON_TZ_SHIFT_NOW`, `HOST_REMEDY`, `RENDERER_WARNED`, `APPROVE_SUMMARY`, `BACKUP_SCRIPT`, `CONNECTOR_SOCKET`, `CREDPROXY_DIR`, `MCP_ROOTS`, `BROWSER_VIEWER_BIND`, `BROWSER_LINK_PROBE`, `UPGRADE_*`, `DOCTOR_*`, `DUE_*`, `DISCORD_API_URL`, `TELEGRAM_API_URL` or `*_MS` | hermitd sets or obeys them | The shell you start from, for a switch meant for you |

hermitd leaves out only the Claude Code names that change how it starts or loosen its permission checks. It takes the rest of [Claude Code's list for a project's settings](https://code.claude.com/docs/en/settings-reference#variables-claude-code-ignores-in-env) from `.env`, such as sign-in, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_TMPDIR` and telemetry, because each agent can have its own account, folders and collector.

This covers the agent's session, which the start and the watchdog launch. Another `hermitd-run` command you run in a terminal still loads the project's `.env` as it is.

This list is a safeguard, not a boundary. It keeps a line in `.env` from changing how the agent starts. It does not contain an agent, which runs commands as your OS user.

Agents that run under one OS user can still read each other's files, `.env` included, and an agent can read its own. See [Secrets in `.env`](security.md#secrets-in-env).

---

## Complete Example

This Docker installation uses Discord. Some values are written explicitly even where they match the plugin defaults.

```json
{
  "_hermit_versions": {
    "hermitd": "1.4.0"
  },
  "agent_name": "Atlas",
  "language": "en",
  "timezone": "America/New_York",
  "channels": {
    "discord": {
      "enabled": true,
      "allowed_users": ["123456789012345678"],
      "operators": ["123456789012345678"],
      "state_dir": ".claude.local/channels/discord"
    }
  },
  "routes": { "home": { "to": "discord:987654321098765432" } },
  "chat_commands": { "$access": 1 },
  "remote": true,
  "permission_mode": "auto",
  "tmux_session_name": "hermit-myproject",
  "always_on": true,
  "routines": [
    {"id": "hermitd:morning", "schedule": "0 8 * * *", "skill": "hermitd:brief --morning", "enabled": true},
    {"id": "hermitd:evening", "schedule": "0 22 * * *", "skill": "hermitd:brief --evening", "enabled": true}
  ],
  "env": {
    "AGENT_HOOK_PROFILE": "strict",
    "CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES": "1"
  },
  "docker": {
    "packages": ["python3", "python3-pip"],
    "git_identity_mount": true,
    "recommended_plugins": [
      {"plugin": "my-plugin", "marketplace": "anthropics/claude-plugins-official", "scope": "project", "enabled": true}
    ]
  },
  "heartbeat": {
    "enabled": true,
    "every": "30m",
    "active_hours": {
      "start": "08:00",
      "end": "23:00"
    },
    "clean_recheck_cooldown": "6h"
  },
  "budget": {
    "daily_usd": 5.0,
    "weekly_usd": 25.0,
    "monthly_usd": 100.0,
    "action": "alert"
  }
}
```

Run `/hermitd:hermit-settings` to see every setting, including the defaults the file omits.

Native settings that config.json does not model go in the optional operator-owned `.hermit/claude-settings.json`. The resident launch overlay is read at launch only. Generated settings win; env merges by key with resolved Hermit values winning. Hooks merge additively per event, with the generated `pause-gate`, `ask-gate`, `worktree-gate`, and `permission-denied-notify` entries first and operator entries after them; operator-only events pass through. This array order does not guarantee execution order, because hooks on an event run in parallel. These four hooks are absent from the plugin manifest. Malformed hooks objects or event arrays are ignored with a warning. Project-wide settings stay in `.claude/settings*.json`.

The operator `autoMode` lists `environment`, `allow`, `soft_deny`, and `hard_deny` merge individually after generated entries. When a generated list already contains `"$defaults"`, the operator's duplicate is dropped; without a generated list, the operator list is kept as written. A `hard_deny` without `"$defaults"` replaces Claude Code's built-in hard block and triggers a warning. Malformed lists are skipped independently with a warning. Operator-only keys pass through; generated non-array keys win. An `allow` cannot override native ask or deny rules. Use `/hermitd:hermit-settings rules` to request changes from chat; they take `security:permission-rules`, which nobody in chat has until the lab names someone on the host. Plugin scripts write this operator file only to keep a person's [bypass mode acceptance](security.md#bypass-mode-on-a-host) and, once, to carry over a retired setting during an upgrade. Local helpers follow only [`permissions.denyInsteadOfPrompting`](access-model.md#helpers-that-wait) and the `autoMode` lists `soft_deny` and `hard_deny` from it, with `"$defaults"` always kept ([where a limit goes](how-to-use.md#where-a-limit-goes)).
