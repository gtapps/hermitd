---
name: hermit-settings
description: View or change configuration and approval rules, explain or stop a permission prompt. Manages model, channels, who may do what, tool use limits, which chats get costs or technical details, morning brief, heartbeat, routines (including one waiting for another's result), compaction, Docker packages, and unattended mode.
---

# Hermit Settings

View or modify the hermit configuration for this project.

For creating or revising a chat command, use `/hermitd:chat-commands`. Manage who may run it and its enabled state here: `set chat_commands.<name>.enabled false` turns it off, `set grants.<right> '["operators","<group>"]'` says who may do something everywhere, and `set chat_grants.<conversation key>.<right> '[...]'` says it for one chat. An added command's right is `command:<name>`; a built-in's is `area:action`, such as `agent:pause`. Before changing one, run `.hermit/bin/hermitd-run access .hermit show <conversation key> <right>` and tell the person who has it now. The keys are in [the configuration reference](../../docs/config-reference.md#access-and-delivery). To change several at once, use `access`.

No setting counts how often a tool is used. When someone asks for a total number of uses or an end date for a tool, follow [the call limit](../../docs/build-your-agent.md#limit-how-often-a-tool-may-be-called) instead of writing your own, and tell them what it does not do.

## Commands
- `accounts`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/accounts.ts`
- `artifact-render`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts render <type> .hermit`
- `artifact-scaffold-strings`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts scaffold-strings`
- `channel-group-add`: `.hermit/bin/hermitd-run channel-access .hermit group-add`
- `channel-show`: `.hermit/bin/hermitd-run channel-access .hermit show <channel>`
- `messages`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts`
- `voice-render`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts .claude/settings.local.json voice-render`

## Step 0 — Channel reply

If this skill was invoked from a channel-arrived message (the inbound prompt contains a `<channel source="...">` tag), reply via that channel's reply tool. Otherwise emit to conversation.

Anyone may ask for an everyday setting. Those about trust, where messages go, what runs and credentials take a right, which `scripts/settings-gate.ts` checks when you save: never decide it from a name or a chat. The person's own request is their yes: read the old value, save, then say what changed, what it was before and how to undo it. Ask first only when the request is unclear, or when the change sends data out or opens it to more people in a way they did not say. A refusal saved nothing and says who can do it: tell them in plain words and go on, never through another command or by editing `config.json`.

On a channel-tagged turn, every free-form `Ask:` prompt in this skill is delivered via the reply tool instead of waiting on terminal input: the branch proceeds as an over-channel exchange (ask, then act on the reply when it arrives), the same as any other channel conversation. **Never call `AskUserQuestion` on a channel-tagged turn**: it renders in the terminal, invisible to a remote operator. The one bounded ask in this skill (`quality-gate`) is saved as a task input decision and sent as its notice instead ([channel-responder/questions.md](../channel-responder/questions.md)), so it survives compaction or a session restart; any free-form question that outlives the exchange also belongs to a task.

## Usage

```
/hermitd:hermit-settings              — show all current settings
/hermitd:hermit-settings name          — set agent name
/hermitd:hermit-settings language       — set preferred language
/hermitd:hermit-settings messages       : reword a fixed notice (watchdog, status, budget, login)
/hermitd:hermit-settings rules          : view or change approval rules, or stop a repeated permission prompt
/hermitd:hermit-settings voice          : edit how the hermit talks (a built-in style, or custom prose)
/hermitd:hermit-settings timezone       — set timezone
/hermitd:hermit-settings channels       — configure channels
/hermitd:hermit-settings access         : who may do what, and where messages go
/hermitd:hermit-settings remote          — toggle remote control
/hermitd:hermit-settings remote-environments <name> <link|env_id|remove>: manage remote helper environments
/hermitd:hermit-settings accounts [add <name> <dir> [label] | remove <name>]: other Claude accounts helpers can run on
/hermitd:hermit-settings model           — set Claude model
/hermitd:hermit-settings delegation-model — model for background helpers and task workers
/hermitd:hermit-settings delegation-effort — effort for background helpers and task workers
/hermitd:hermit-settings brief          — configure morning brief
/hermitd:hermit-settings permissions    — configure unattended mode
/hermitd:hermit-settings heartbeat      — enable/disable, interval, quiet mode, active hours, check model and effort, clean recheck cooldown
/hermitd:hermit-settings watchdog       — scheduler_enabled, enable/disable, stale_factor, wedge_floor, escalate_after, operator_grace, context hygiene compaction
/hermitd:hermit-settings routines        — manage scheduled routines (add/edit/remove/enable/disable)
/hermitd:hermit-settings env              — view/edit environment variables
/hermitd:hermit-settings docker           — add/remove Docker packages; edit recommended plugins
/hermitd:hermit-settings browser-chrome-args — view/add/remove extra Chrome flags for the agent's browser
/hermitd:hermit-settings browser-options     - view/edit agent-browser options and the browser's unsafe opt-ins
/hermitd:hermit-settings doctor-checks: manage your own doctor check scripts
/hermitd:hermit-settings boot-skill       — view/clear/change the operator’s replacement startup skill
/hermitd:hermit-settings quality-gate     — set post-implementation /simplify gate tier (budget|balanced|quality)
/hermitd:hermit-settings skills-learning: enable or disable close-time skill learning
/hermitd:hermit-settings skills-notify: off, on, or verbose learning notifications
/hermitd:hermit-settings reflection       — tune graduation threshold (graduation_min_sessions)
/hermitd:hermit-settings prompt-waiting-notice: toggle the notice when a permission prompt waits unanswered
/hermitd:hermit-settings auto-mode-notice: toggle the notice when auto mode denies a call
/hermitd:hermit-settings push-notifications — toggle PushNotification doorbell (fires when no channel is enabled or a configured channel is unreachable)
/hermitd:hermit-settings artifact-dashboard — toggle the Hermit Dashboard artifact (single-URL status/waiting/weekly-evolution page)
/hermitd:hermit-settings page-delivery: how a page someone asks for arrives: `file` (default, attached in the chat) or `link` (published)
/hermitd:hermit-settings artifact-backend — where pages publish: `claude` (default), or the name of a connected MCP artifact server you registered yourself
/hermitd:hermit-settings history [path] — recent recorded settings changes (who changed what, when)
```

## Plan

### 1. Read through the script

Current values come from `settings-edit`, never from a Read of `.hermit/config.json`: `show` for the summary, `describe` for one setting, and `get <dotted.path>` for the one section a branch works on (`get routines`, `get heartbeat`). Any reply with `reason: no_config`, from a read or a write, means the config doesn't exist; inform the operator: "No config found. Type `/hermitd:hatch` first, in a terminal or the Claude app."

Writes go through the same script, which read-modify-writes the whole config (preserving every sibling key) and refuses a malformed file. Shorthand used in this skill:

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json show                    # operator-facing summary of live values
.hermit/bin/hermitd-run settings-edit .hermit/config.json get <dotted.path>      # one section or value
.hermit/bin/hermitd-run settings-edit .hermit/config.json set <dotted.path> <value>   # 'none'/'clear' → null; value is JSON-parsed then falls back to raw string
.hermit/bin/hermitd-run settings-edit .hermit/config.json toggle <dotted.path>       # boolean flip (absent flips its default)
.hermit/bin/hermitd-run settings-edit .hermit/config.json unset <dotted.path>        # delete a key (siblings and parents untouched)
.hermit/bin/hermitd-run settings-edit .hermit/config.json history [dotted.path] [--limit N]   # recent audited changes
.hermit/bin/hermitd-run settings-edit .hermit/config.json record-file HEARTBEAT.md            # record checklist fingerprint
```

**Every write goes through these verbs, never edit `config.json` with Edit/Write.** Run each command exactly in this form and by itself, with nothing chained and no redirection but one quoted heredoc: another form can be refused. The script preserves siblings, refuses a change that would make the config invalid, and records the change in the audit ledger that `history` reads. A hand-edit bypasses all three.

### 2. Show or modify

**If argument is "rules":**
Read [rules.md](rules.md) and follow it. Do the same when someone asks why a step opens a permission prompt or wants it to stop.

**If no argument** (or argument is "all"):

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json show
```

Compose the summary from its JSON: per area (`identity`, `operational`, `artifacts`), each `label`, `value` (null: unset), its `source` when present (`default` or `custom`), the `arg` that changes it (null: read-only) and when it `applies`; then each `stateful` section and its `arg`. Report only what it carries, never a remembered or example value.

**Scalar and enum arguments, one shape.**

These arguments each write one value: `name`, `timezone`, `remote`, `chrome`, `browser`, `browser-default`, `browser-use-when-fetch-fails`, `browser-inactivity-timeout`, `browser-viewport`, `browser-temporary-links`, `browser-link-url`, `browser-saved-logins`, `browser-software-webgl`, `browser-executable-path`, `browser-chrome`, `browser-engine`, `browser-engine-path`, `browser-default-args`, `transcription`, `transcription-echo`, `auth-mode`, `model`, `delegation-model`, `delegation-effort`, `boot-skill`, `permissions`, `push-notifications`, `prompt-waiting-notice`, `auto-mode-notice`, `skills-learning`, `skills-notify`, `reflection`, `artifact-dashboard`, `page-delivery`, `artifact-backend`.

With a value, write it with

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json apply-known <argument> <value>
```

Pass the **argument name**, not the dotted path: the script looks the path up, coerces the value by kind, and refuses an out-of-enum value or an unknown argument with `status: refused` and a `detail` to relay (this matters: `settings-edit` writes through `fs`, so the `validate-config.ts` PostToolUse hook never sees the write and a bad value would otherwise land silently). On success relay the new `value`, the `previous` one it replaced (absent or `null`: it was not set) and when it `applies`. `none`/`clear` maps to null where the setting is `nullable`. After a `timezone` write, invoke `/hermitd:hermit-routines load` with the Skill tool so the schedule follows the new zone.

With no value, read the setting's row first:

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json describe <argument>
```

It prints the setting's `label`, `hint`, `kind`, allowed `values`, current `value` (null: unset) and its `source` when present (`default` or `custom`), whether it is `nullable`, and when a change `applies`. Compose the question from that, then write the answer.

A change that applies at the next start or restart on a host agent takes effect when the operator types `/hermitd:hermit-restart` in a terminal or the Claude app; say so when relaying it.

**`model` takes whatever Claude Code takes.** The stored value is passed verbatim to `--model` by `hermitd-start.ts`, so no model list lives here. Offer the operator the aliases Claude Code itself accepts (`opus`, `sonnet`, `haiku`) or a full model ID, and pass it through.

**Permission-mode note (surface when the operator picks one):** `auto` is classifier-reviewed autonomy and the default; `acceptEdits` auto-approves file edits but prompts for shell; `default` prompts on first use of each tool; `plan` is read-only; `dontAsk` denies anything not in `permissions.allow`; `bypassPermissions` is for isolated containers only. `auto` may report unavailable depending on plan/model/provider — see [Permission Modes](https://code.claude.com/docs/en/permission-modes).

The remaining arguments each do more than write one leaf, so each has its own procedure in a file beside this one. Each branch's steps live only in its file, and a context summary does not carry them. When you resume a branch after one, Read its file again before the next step.

- `language`, `messages`, `voice`: Read [language-voice.md](language-voice.md) and follow the section for the argument.
- `channels`: Read [channels.md](channels.md) and follow it.
- `access`: Read [access.md](access.md) and follow it.
- `routines`, `brief`, `doctor-checks`: Read [routines.md](routines.md) and follow the section for the argument. A request to make one routine wait for, follow or use another's result is `routines`.
- `heartbeat`, `watchdog`: Read [heartbeat-watchdog.md](heartbeat-watchdog.md) and follow the section for the argument.
- `env`, `docker`, `browser-chrome-args`, `browser-options`: Read [runtime.md](runtime.md) and follow the section for the argument.
- `remote-environments`, `accounts`: Read [helpers.md](helpers.md) and follow the section for the argument.
- `quality-gate`: Read [decisions.md](decisions.md) and follow the section for the argument.

**If argument is "history":**
Run `settings-edit ... history [dotted.path] [--limit N]`. Relay the rows in the language of the person who asked, naming who made each change — `settings-edit` is an operator edit, `hermit-evolve` a change an upgrade made, `evolve-finalize` an upgrade's version stamp alone, `channel-hook` a channel the hermit learned, `hermitd-start`/`hermitd-stop` a boot flip, `heartbeat-edit` a checklist edit made from chat (hash and line count, never the text). In a channel reply, drop the dotted paths and script names for plain language ("the heartbeat interval went from 2h to 30m on the 18th"). An empty ledger means nothing has changed since the audit trail started, not that the setting is unset.

### 3. Write config

Every branch persists through `settings-edit` verbs — `apply-known` for the scalar arguments, `set`/`unset`/`toggle` everywhere else (arrays and objects are expressible: the value is JSON-parsed). Nothing in this skill edits `config.json` with the Edit/Write tools: the script preserves siblings, refuses a change that would leave the config invalid, and records every mutation in the audit ledger. If a verb refuses a write, relay its error to the operator instead of falling back to a direct edit.

Confirm the change to the operator.
