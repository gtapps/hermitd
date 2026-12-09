---
name: hermit-settings
description: View or change hermit configuration and approval rules for this project. Manages model, channels, morning brief, heartbeat, routines, compaction thresholds, Docker packages, and unattended mode.
---

# Hermit Settings

View or modify the hermit configuration for this project.

## Commands
- `accounts`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/accounts.ts`
- `artifact-render`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts render <type> .hermit`
- `artifact-scaffold-strings`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts scaffold-strings`
- `channel-group-add`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" group-add`
- `channel-show`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" show <channel>`
- `messages`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts`
- `voice-render`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts .claude/settings.local.json voice-render`

## Step 0 — Channel reply

If this skill was invoked from a channel-arrived message (the inbound prompt contains a `<channel source="...">` tag), reply via that channel's reply tool. Otherwise emit to conversation.

Everyday settings apply through `settings-edit`. A static list in `scripts/settings-gate.ts` protects trust, disclosure, credentials, executable configuration, and existing guarded settings with Claude Code's native permission prompt. Protected writes ask in either direction. Parent replacements ask only when protected content changes; routine containers keep their existing precheck comparison. A No is the operator's answer: never retry or route around it, and never edit `config.json` directly. The channel plugin delivers the prompt to the operator's DM or the terminal pane.

On a channel-tagged turn, every free-form `Ask:` prompt in this skill is delivered via the reply tool instead of waiting on terminal input — the branch proceeds as an over-channel exchange (ask, then act on the reply when it arrives), the same as any other channel conversation. **Never call `AskUserQuestion` on a channel-tagged turn** — it renders in the terminal, invisible to a remote operator. The one bounded ask in this skill (`quality-gate`) additionally queues a durable task input decision per `channel-responder` § Channel-safe ask bridge (schema: [channel-responder/questions.md](../channel-responder/questions.md)), so it survives compaction or a session restart; any free-form question that outlives the exchange also belongs to a task.

## Usage

```
/hermitd:hermit-settings              — show all current settings
/hermitd:hermit-settings name          — set agent name
/hermitd:hermit-settings language       — set preferred language
/hermitd:hermit-settings messages       : reword a fixed notice (watchdog, status, budget, login)
/hermitd:hermit-settings rules          : view or change approval rules
/hermitd:hermit-settings voice          : edit how the hermit talks (style: everyday; custom prose: native permission prompt)
/hermitd:hermit-settings timezone       — set timezone
/hermitd:hermit-settings escalation     — set escalation threshold
/hermitd:hermit-settings channels       — configure channels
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
/hermitd:hermit-settings scheduled-checks    — manage scheduled plugin skill checks
/hermitd:hermit-settings boot-skill       — view/clear/change the operator’s replacement startup skill
/hermitd:hermit-settings quality-gate     — set post-implementation /simplify gate tier (budget|balanced|quality)
/hermitd:hermit-settings skills-learning: enable or disable close-time skill learning
/hermitd:hermit-settings skills-notify: off, on, or verbose learning notifications
/hermitd:hermit-settings reflection       — tune graduation threshold (graduation_min_sessions)
/hermitd:hermit-settings push-notifications — toggle PushNotification doorbell (fires when no channel is enabled or a configured channel is unreachable)
/hermitd:hermit-settings artifact-dashboard — toggle the Hermit Dashboard artifact (single-URL status/waiting/weekly-evolution page)
/hermitd:hermit-settings artifact-weekly-review — toggle the Weekly-review artifact (stable-URL passthrough of the compiled weekly report)
/hermitd:hermit-settings artifact-authorization — record the unattended Artifact publish decision (applied by hermitd-start at boot, not from this session)
/hermitd:hermit-settings artifact-backend — where pages publish: `claude` (default), or the name of a connected MCP artifact server you registered yourself
/hermitd:hermit-settings history [path] — recent recorded settings changes (who changed what, when)
```

## Plan

### 1. Read config

Read `.hermit/config.json`. If it doesn't exist, inform the operator: "No config found — type `/hermitd:hatch` first, in a terminal or the Claude app."

Scalar and enum edits below are written through `scripts/settings-edit.ts`, which read-modify-writes the whole config (preserving every sibling key) and refuses a malformed file. Shorthand used in this skill:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json show                    # operator-facing summary of live values
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json get [dotted.path]      # dump whole config, or one value
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json set <dotted.path> <value>   # 'none'/'clear' → null; value is JSON-parsed then falls back to raw string
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json toggle <dotted.path>       # boolean flip (absent → true)
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json unset <dotted.path>        # delete a key (siblings and parents untouched)
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json history [dotted.path] [--limit N]   # recent audited changes
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json record-file HEARTBEAT.md            # record checklist fingerprint
```

**Every write goes through these verbs — never edit `config.json` with Edit/Write.** The script preserves siblings, refuses a change that would make the config invalid, and records the change in the audit ledger that `history` reads. A hand-edit bypasses all three.

### 2. Show or modify

**If argument is "rules":**
Read [rules.md](rules.md) and follow its approval-rule procedure.

**If no argument** (or argument is "all"):

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json show
```

Compose the summary from its JSON: per area (`identity`, `operational`, `artifacts`), each `label`, `value` (absent: unset on a `nullable` row, else default), the `arg` that changes it (null: read-only) and when it `applies`; then each `stateful` section and its `arg`. Report only what it carries, never a remembered or example value.

**Scalar and enum arguments — one table, one shape.**

Each row is the same shape: ask the operator for a value, then write it with

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json apply-known <argument> <value>
```

Pass the **argument name**, not the dotted path — the script looks the path up, coerces the value by kind, and refuses an out-of-enum value or an unknown argument with `status: refused` and a `detail` to relay (this matters: `settings-edit` writes through `fs`, so the `validate-config.ts` PostToolUse hook never sees the write and a bad value would otherwise land silently). On success relay the new `value` and when it `applies`. `none`/`clear` maps to null wherever a row is marked nullable. Compose the prompt itself from the hint and the enum values.

| Argument | Config path | Type | Values | Applies |
|---|---|---|---|---|
| `name` | `agent_name` | string, nullable | any; any string, or 'none' to clear | immediately |
| `timezone` | `timezone` | string, nullable | any; scheduler-usable zone (UTC, Europe/Lisbon, America/New_York) | immediately; run `/hermitd:hermit-routines load` after success |
| `escalation` | `escalation` | enum | conservative / balanced / autonomous; how much it acts without asking | immediately |
| `remote` | `remote` | boolean | yes / no; connect from claude.ai/code or phone | next hermitd-start |
| `chrome` | `chrome` | boolean | yes / no; use the operator's signed-in browser | next hermitd-start |
| `browser` | `browser.enabled` | boolean | yes / no; enable the hermit’s own browser | next hermitd restart (Docker: next hermitd update) |
| `browser-default` | `browser.default` | enum | agent-browser / chrome; agent-browser or chrome (requires chrome enabled) | immediately |
| `browser-use-when-fetch-fails` | `browser.use_when_fetch_fails` | boolean | yes / no; open a page the agent could not fetch in its browser; off reports the block and offers the browser instead | immediately |
| `browser-inactivity-timeout` | `browser.inactivity_timeout` | integer | any; seconds before an unused signed-in browser closes; 0 turns it off | within a minute |
| `browser-saved-logins` | `browser.saved_logins` | boolean | yes / no; off stops the agent from saving or using saved logins; existing saved logins stay on disk until deleted | next start of the agent's browser |
| `browser-software-webgl` | `browser.software_webgl` | boolean | yes / no; render WebGL in software when no GPU is usable; off leaves WebGL sites broken on GPU-less machines | next start of the agent's browser |
| `browser-executable-path` | `browser.executable_path` | string, nullable | any; absolute path or command name of a Chromium-based browser for the agent's browser, or 'none' for the bundled Chrome | next start of the agent's browser |
| `browser-engine` | `browser.engine` | enum | chrome / firefox / lightpanda / obscura; engine for anonymous --session browsers; anything but chrome launches without the agent's Chrome flags and loses the metadata-address block | next anonymous browser session |
| `browser-engine-path` | `browser.engine_path` | string, nullable | any; absolute path or command name of the firefox, lightpanda or obscura binary, or 'none' to let agent-browser look for it | next anonymous browser session |
| `browser-default-args` | `browser.default_args` | boolean | yes / no; off drops the agent's anti-detection, WebGL and matched user-agent flags; the metadata-address block stays | next start of the agent's browser |
| `transcription` | `transcription.enabled` | boolean | yes / no; transcribe inbound voice notes | next voice note (Docker image: next hermitd update) |
| `transcription-echo` | `transcription.echo` | boolean | yes / no; echo transcripts in the same chat | next voice note |
| `auth-mode` | `auth_mode` | enum, nullable | login / token; login (claude.ai sign-in, renew ~monthly) or token (long-lived, renew yearly) | run /relogin to sign in with the new method |
| `model` | `model` | string, nullable | any; model name passed straight to --model, or 'none' for the Claude Code default | next hermitd-start |
| `delegation-model` | `delegation.model` | enum, nullable | opus / sonnet / haiku; model for work handed to background helpers and task workers, or 'none' for the built-in default | next helper or worker dispatch |
| `delegation-effort` | `delegation.effort` | enum, nullable | low / medium / high / xhigh / max; effort for work handed to background helpers and task workers, or 'none' for the built-in default | next helper or worker dispatch |
| `boot-skill` | `boot_skill` | string, nullable | any; operator-selected replacement startup skill; core startup does not run first; 'none' restores /hermitd:resident-start | next hermitd-start |
| `permissions` | `permission_mode` | enum | auto / acceptEdits / default / plan / dontAsk / bypassPermissions; how much Claude Code asks before acting | next hermitd-start (Docker, to or from bypassPermissions: hermitd restart --build) |
| `push-notifications` | `push_notifications` | boolean | yes / no; doorbell when no channel is reachable | immediately |
| `skills-learning` | `skills.learning` | boolean | yes / no; review reusable procedures at task close | immediately |
| `skills-notify` | `skills.notify` | enum | off / on / verbose; off, on, or verbose close replies | immediately |
| `reflection` | `reflection.graduation_min_sessions` | integer | any; distinct sessions before a pattern becomes a proposal candidate | next reflect run |
| `artifact-dashboard` | `artifacts.dashboard` | boolean | yes / no; status, proposal queue, weekly evolution | next refresh |
| `artifact-weekly-review` | `artifacts.weekly_review` | boolean | yes / no; the compiled weekly report at a stable URL | next refresh |
| `artifact-backend` | `artifacts.backend` | string | any; 'claude', or the name of a connected MCP artifact server | next refresh |

The enum values, dotted paths, and "applies" notes come from `scripts/lib/settings/registry.ts`, the same module `show` reads and `validate-config.ts` shares its enums with. When a setting is added, add the row there; this table mirrors it.

A change that applies at the next start or restart on a host agent takes effect when the operator types `/hermitd:hermit-restart` in a terminal or the Claude app; say so when relaying it.

**`model` takes whatever Claude Code takes.** The stored value is passed verbatim to `--model` by `hermitd-start.ts`, so no model list lives here. Offer the operator the aliases Claude Code itself accepts (`opus`, `sonnet`, `haiku`) or a full model ID, and pass it through.

**Permission-mode note (surface when the operator picks one):** `auto` is classifier-reviewed autonomy and the default; `acceptEdits` auto-approves file edits but prompts for shell; `default` prompts on first use of each tool; `plan` is read-only; `dontAsk` denies anything not in `permissions.allow`; `bypassPermissions` is for isolated containers only. `auto` may report unavailable depending on plan/model/provider — see [Permission Modes](https://code.claude.com/docs/en/permission-modes).

The remaining arguments each do more than write one leaf, so each has its own procedure in a file beside this one. Each branch's steps live only in its file, and a context summary does not carry them. When you resume a branch after one, Read its file again before the next step.

- `language`, `messages`, `voice`: Read [language-voice.md](language-voice.md) and follow the section for the argument.
- `channels`: Read [channels.md](channels.md) and follow it.
- `routines`, `brief`, `scheduled-checks`: Read [routines.md](routines.md) and follow the section for the argument.
- `heartbeat`, `watchdog`: Read [heartbeat-watchdog.md](heartbeat-watchdog.md) and follow the section for the argument.
- `env`, `docker`, `browser-chrome-args`, `browser-options`: Read [runtime.md](runtime.md) and follow the section for the argument.
- `remote-environments`, `accounts`: Read [helpers.md](helpers.md) and follow the section for the argument.
- `quality-gate`, `artifact-authorization`: Read [decisions.md](decisions.md) and follow the section for the argument.

**If argument is "history":**
Run `settings-edit ... history [dotted.path] [--limit N]` (the operator may name a setting: "history heartbeat"). Relay the rows in the operator's language, naming who made each change — `settings-edit` is an operator edit, `hermit-evolve` a change an upgrade made, `evolve-finalize` an upgrade's version stamp alone, `channel-hook` a channel the hermit learned, `hermitd-start`/`hermitd-stop` a boot flip, `heartbeat-edit` a checklist edit made from chat (hash and line count, never the text). In a channel reply, drop the dotted paths and script names for plain language ("the heartbeat interval went from 2h to 30m on the 18th"). An empty ledger means nothing has changed since the audit trail started, not that the setting is unset.

### 3. Write config

Every branch persists through `settings-edit` verbs — `apply-known` for the registry table, `set`/`unset`/`toggle` everywhere else (arrays and objects are expressible: the value is JSON-parsed). Nothing in this skill edits `config.json` with the Edit/Write tools: the script preserves siblings, refuses a change that would leave the config invalid, and records every mutation in the audit ledger. If a verb refuses a write, relay its error to the operator instead of falling back to a direct edit.

Confirm the change to the operator.
