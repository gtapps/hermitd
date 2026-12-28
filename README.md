<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gtapps/hermitd/main/plugins/hermitd/assets/logo-dark.svg" />
    <img src="https://raw.githubusercontent.com/gtapps/hermitd/main/plugins/hermitd/assets/logo-light.svg" alt="hermitd" width="310" />
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <a href="https://code.claude.com/docs/en/plugins"><img src="https://img.shields.io/badge/Claude%20Code-plugin-orange.svg" alt="Claude Code Plugin" /></a>
  <a href="plugins/hermitd/CHANGELOG.md"><img src="https://img.shields.io/badge/version-1.4.68-green.svg" alt="Version 1.4.68" /></a>
  <img src="https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/gtapps/hermitd/_gh_traffic_stats/.github/badges/clones.json" alt="Downloads" />
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" />
  <a href="https://discord.gg/54sJqAxhUh"><img src="https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white" alt="Join" /></a>
</p>

# Persistent Claude Code agent, local, fully customizable.

Run it on your own machine with your **Claude subscription**, for **yourself or your team**.

**Make it yours.** Change its [prompt](plugins/hermitd/docs/how-to-use.md#replacing-the-resident-prompt) and [container](plugins/hermitd/docs/always-on.md#customizing-the-container), add skills, routines, hooks, MCP servers and mods, and [build your own agent](#build-your-own-agent) on its extension points. [Run native Claude Code evals](plugins/hermitd/docs/agent-evals.md) with your agent's prompt and hooks.

**Multi-user, channel-agnostic.** Connect **Discord, Telegram, iMessage, any compatible Claude Code [channel](https://code.claude.com/docs/en/channels)**, or any [chat platform supported by OpenClaw](https://docs.openclaw.ai/channels) through [hermitd-relay](plugins/hermitd-relay/README.md) (research preview). Define your own [roles, groups and access controls](#roles-and-access-control).

**Its own browser ([agent-browser](https://github.com/vercel-labs/agent-browser)).** Repeated lookups can become [saved flows](plugins/hermitd/docs/how-to-use.md#browser-tasks). The agent can replay the underlying request in one call instead of navigating the page again. Take over from your phone when needed, or use [Chrome on your laptop](https://code.claude.com/docs/en/chrome), even when the agent runs elsewhere.

**It's Claude Code.** No new harness, no wrapper. Continue the same session in your terminal or the Claude app via [Remote Control](https://code.claude.com/docs/en/remote-control). Use native [plugins](https://code.claude.com/docs/en/plugins), [Artifacts](https://code.claude.com/docs/en/artifacts) and [evals](https://code.claude.com/docs/en/plugin-evals).

## How it compares

| Option | Why hermitd |
|--------|-------------|
| [Hermes Agent](https://github.com/NousResearch/hermes-agent), [OpenClaw](https://github.com/openclaw/openclaw) | Use hermitd **instead of, or alongside** them. hermitd runs directly inside Claude Code as a plugin, without a wrapper or separate agent loop. You get Claude.ai, Artifacts, the Claude app, [Remote Control](https://code.claude.com/docs/en/remote-control), and the rest of Claude Code, with your tools, permissions, skills, plugins, and MCP, on your **Claude subscription**. Keep OpenClaw's chat platforms, or an ACP front end, with [hermitd-relay](plugins/hermitd-relay/README.md), [reuse their plugins](#reuse-plugins-from-other-agents), or [import your setup](#coming-from-another-agent). |
| [Claude Projects](https://code.claude.com/docs/en/claude-projects.md) | Your own **always-on agent**, running on your machines with your CLIs and tools. Connect your team's existing [channels](https://code.claude.com/docs/en/channels), customize its behavior and orchestrate work across projects. [Monitor](https://code.claude.com/docs/en/tools-reference#monitor-tool) and [prechecks](plugins/hermitd/docs/routine-authoring.md) can skip routine runs without model tokens. |
| [Claude Tag](https://claude.com/docs/claude-tag/concepts/how-it-works) | Run locally, **fully customizable**. Connect through **Claude Code channels** or OpenClaw via [hermitd-relay](plugins/hermitd-relay/README.md) (research preview). Continue the same session in the Claude app or terminal. |
| [Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet), [ChatGPT Dots](https://learn.chatgpt.com/docs/dots), [Grok Bot](https://docs.x.ai/grok-bot/overview) | **Self-hosted, multi-user and fully customizable.** Run in your team's existing channels with your own tools, integrations, access controls and approval policies. |
| [Self-hosted Claude Managed Agents](https://claude.com/resources/articles/self-hosted-claude-managed-agents) | hermitd runs on **your Claude subscription**, so its work draws on your plan instead of per-token API billing. An [API key](plugins/hermitd/docs/faq.md#can-i-use-an-api-key-instead-of-a-subscription) works too. |

<a id="quick-start"></a>

## Set up

**Choose one installation method below.** Run it in a new folder for your agent. An agent lives in its own folder with its own Git repository, and works on projects from there, not from inside them. Runs on Linux, macOS, or Windows via WSL2, with your Claude subscription or an API key. See [prerequisites](plugins/hermitd/docs/how-to-use.md#prerequisites).

<details open>
<summary>Already run Claude Code? Install the plugin</summary>

With Claude Code 2.1.354+ and Bun 1.5.0+ installed:

> Check `claude --version` against [the plugin manifest](plugins/hermitd/.claude-plugin/plugin.json) before installing. Use the minimum in `engines.claude-code` if it differs from the version above.

```bash
claude plugin install hermitd --marketplace gtapps/hermitd --scope project
claude --chrome "/hermitd:hatch"
```

</details>

<details>
<summary>Fresh machine? Use the bootstrap installer</summary>

Prepares Claude Code, Bun, and tmux, installs the plugin, and launches setup:

```bash
curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash
```

</details>

<details>
<summary>Prefer a coding assistant? Send it a prompt</summary>

Open Claude Code, Codex or another coding assistant anywhere on the machine and send:

```text
Set up a hermitd agent by following the Set up and Keep it running sections of https://github.com/gtapps/hermitd#quick-start. First ask me which new folder the agent should live in. Install or update what's missing, then hand me each Claude Code command I have to type myself, starting with hatch in that folder. Stop and tell me when something needs my login or approval.
```

</details>

Each option sets up the agent in the folder you pick. Hatch guides you through the agent’s purpose and preferences, then shows how to start it. Choose Quick for defaults you can adjust later.

## Keep it running

After setup, follow the printed next steps to start your agent.

### On your machine

To start without a chat channel, run:

```bash
hermitd start
```

Requires tmux. The watchdog recovers failed sessions while your machine stays on. Claude Code's `/sandbox` is recommended for unattended use. If you selected a chat channel at hatch, type `/hermitd:channel-setup start` to configure the credential, start the agent, and pair. To add a channel to a running agent, type `/hermitd:channel-setup`.

[Host setup and operations](plugins/hermitd/docs/always-on-ops.md)

### In Docker

Run the guided setup in Claude Code:

```text
/hermitd:docker-setup
```

Builds and starts the container, then walks you through authentication and channel pairing. Requires Docker Compose v2.17 or newer.

[Docker setup](plugins/hermitd/docs/always-on.md) · [Choose an account and sign-in](plugins/hermitd/docs/always-on.md#account-and-sign-in)

**Customize the container.** Ask the agent to add tools, packages, or services to its Docker setup. For example: “Add ffmpeg to the container.”

Optional [Docker security controls](plugins/hermitd/docs/docker-security.md) cover local-network access, DNS policy, resource limits, and plugin installation auditing.

## Coming from another agent

Moving from OpenClaw, Hermes, or any other agent? Run this in Claude Code from your new hermitd agent's folder:

```text
/hermitd:import-agent
```

## What the plugin adds

- **Continuity.** Persistent working state and archived session handoffs carry progress across compaction and restarts. An external watchdog recovers failed sessions, while context management keeps long-running sessions manageable.

- **Proactive work.** Does the work you agreed, without waiting to be asked. Heartbeats regularly check the responsibilities you give the agent. Routines run scheduled work, and watches surface changes.

- **Work through chat.** Assign work and receive results in your connected chat. Longer assignments get threaded progress updates, with a separate reply when the agent needs a decision. Assignments can also carry a persistent task record with requester, due date, result confirmation, and a dashboard view by person.

- **Your network.** Local databases, SSH, LAN devices, filesystem are reachable because the agent runs where they are.

- **Its own browser.** The agent runs Chrome on hosts and in Docker by default; `browser.executable_path` swaps in another Chromium-based browser, and `browser.options` passes [agent-browser settings](plugins/hermitd/docs/config-reference.md#browser). Lookups that repeat become saved browser flows, and it can watch a page and report only what changed, at no model cost while the page stays the same.

- **Helpers anywhere.** Helpers start in any folder or repository on the host, or under another configured Claude account. They report back by message, so a helper outside the agent's project needs none of its paths.

- **Token efficiency.** With Claude Code’s [Monitor](https://code.claude.com/docs/en/tools-reference#monitor-tool), heartbeat checks and optional routine prechecks run outside the model. Quiet checks and skipped routines use no model tokens; eligible routines due together can share a wake.

- **Lasting knowledge.** Turn source material in `raw/` into a maintained LLM wiki in `compiled/`, alongside Claude Code's auto memory. `/recall` searches past sessions, knowledge, proposals, and captured channel conversations.

- **Learning from experience.** The agent reviews evidence from its work and operation, saves useful lessons, and verifies proposed behavior changes before bringing them to you for approval.

- **Control and visibility.** Track progress, pending decisions, and usage through the dashboard. Pause is enforced at the tool boundary, and optional usage caps can alert you or pause further work. From the host, `hermitd doctor` checks health and can upgrade a shared Bun installation with `--fix`, `hermitd audit` reports what to change without touching anything, and `hermitd update` upgrades the agent.

**Part of your team's channels.** Team members can assign work, receive results and manage their chat's routines, watches and instructions. The agent replies in each person's language. On supported channels, passive mode captures group messages without model calls and wakes on mentions from people you allow. An optional scheduled review proposes rule updates when the same correction keeps coming up.

**Work that belongs to a chat.** Routines, watches and reminders report back to the chat that created them. By default, only operators can change another chat's routines. [Third-party channel plugins](plugins/hermitd/docs/channel-plugins.md) can join in: a small send script gives them proactive notices and routine chats, and Docker approves them for you.

## Roles and access control

Define your own groups and grants, built on Claude Code's native [hooks](https://code.claude.com/docs/en/hooks) and [permissions](https://code.claude.com/docs/en/permissions).

- **Members** ask for work and manage their chat's routines, watches and instructions.
- **Operators** manage the agent, its settings and work across chats.
- **Custom groups** get the rights you give them.
- **The owner** controls the host and decides which sensitive rights can be granted through chat.

Grant individual rights or entire areas of responsibility, across the agent or within a single chat. For example, with groups named `engineering` and `finance`:

```json
{
  "grants": {
    "Bash(docker *)": ["engineering"],
    "mcp__erp__pay_invoice": ["finance"],
    "detail:costs": ["operators", "finance"]
  }
}
```

Choose where briefings, spending reports, technical alerts and questions go. By default, briefings go to the home chat and everything else stays on the host.

[Access model](plugins/hermitd/docs/access-model.md) · [Groups and grants](plugins/hermitd/docs/config-reference.md#access-and-delivery) · [Host commands and connected tools](plugins/hermitd/docs/security.md#seeded-permission-rules)

## Build your own agent

Add [skills, plugins, hooks, MCP servers](plugins/hermitd/docs/build-your-agent.md), [routines](plugins/hermitd/docs/routine-authoring.md), [chat commands](plugins/hermitd/docs/how-to-use.md#your-own-chat-commands) and [mods](plugins/hermitd/docs/mods.md). The [extension contract](plugins/hermitd/docs/extension-contract.md) lists every extension point.

- **[Package and distribute agents](plugins/hermitd/docs/package-for-a-lab.md):** Share skills, integrations and behavior across agents while keeping their instructions, credentials and access rules separate.
- **[Evals](plugins/hermitd/docs/agent-evals.md):** Test your agent with its own prompt, skills, hooks and simulated chats. Compare versions across repeated runs and see whether an improvement is larger than chance.
- **Config:** `config.json` keeps only the settings you changed; defaults ship with the plugin.
- **Prechecks:** answer `SKIP`, `WAKE`, or `HOLD`, which parks a routine until a person fixes what blocks it.

## Safe to leave running

- **Reviewed automation:** routine gates, channel send scripts and watches run as reviewed. Changes trigger a new review.
- **No prompt left hanging:** a permission prompt [nobody is there to answer](plugins/hermitd/docs/access-model.md#approvers) is refused at once. One raised from a chat closes after 60 seconds. `!cancel` ends the current turn.
- **Access checked at execution:** restricted commands, connected tools and protected settings are checked against the rights of whoever asked.
- **Sensitive settings:** permission rules, credentials and container isolation stay under host control until you explicitly grant access.
- **[Credential proxy](plugins/hermitd/docs/docker-security.md#credential-proxy):** on Docker, API keys stay outside the agent's container.

## Reuse plugins from other agents

If a package holds only skills and MCP configuration, it installs as is. If it imports its host's plugin API, the host runs it beside the agent.

- **Skills-only:** [Agent Plugins 1.0.0 packages](plugins/hermitd/docs/recommended-plugins.md#agent-plugins-packages) and [Agent Skills folders](plugins/hermitd/docs/recommended-plugins.md#agent-skills-folders), such as OpenClaw and ClawHub skills.
- **Needs its host:** [OpenClaw](plugins/hermitd/docs/recommended-plugins.md#openclaw-tool-plugins) and [Hermes](plugins/hermitd/docs/recommended-plugins.md#hermes-tool-plugins) tool plugins, served to the agent as one MCP server.
- **Chat platforms:** OpenClaw and ACP front ends through [hermitd-relay](plugins/hermitd-relay/README.md) (research preview). OpenClaw only carries the messages; Claude Code remains the agent. This is transport, separate from tool plugins that need their own runtime.

Tools only; Agent Plugins 1.1.0 hooks are not covered. Review each package before you add it.

## Ask it from your chat

| Ask | What it does |
|-----|--------------|
| “Let Finance see spending and send cost reports to their channel.” | Configures group access and notification routes. |
| “Who can change the instructions in this chat?” | Shows who has the right and which rule grants it. |
| “Undo the change you made to the morning briefing.” | Reverts an individually saved change in the agent's own Git repository. |
| “Start X in `~/code/api` on Opus at high effort, in its own worktree.” | Starts a session in any project, on your model and effort. Take it over in the Claude app via Remote Control when the agent has it on, or with `claude attach` in a terminal. |
| “Tell me when my session in `~/code/web` finishes.” | Watches your other Claude Code sessions. |
| `!pause` · `!snooze 2h` · `!model sonnet` · `!effort high` | Claude Code controls, straight from chat. |
| `!status` · `!scheduled` | See work in progress, what’s waiting on you, and this chat’s routines and watches without a model turn. |
| Voice messages | The agent transcribes it and replies in text in the same chat. See [voice-note requirements and controls](plugins/hermitd/docs/voice-notes.md). |
| “How can I customize the way you work?” | The agent checks its installed documentation and explains which settings, skills, routines or hooks fit your goal. |
| “Write an eval for my refund skill.” | Creates a [scenario](plugins/hermitd/docs/agent-evals.md) to evaluate how your agent handles refund requests. |
| “`/later` check tomorrow whether those errors have returned.” | Checks whether a fix held up over time. |
| “Download last month's invoices from the supplier portal.” | Uses its [own managed browser](plugins/hermitd/docs/how-to-use.md#browser-tasks) by default and offers phone Take over and Hand back on Docker and Linux/WSL2 tmux. The operator's Chrome is opt-in for their account. |
| “Keep a private release page with failed CI and blocked PRs.” | Publishes a private [Artifact](plugins/hermitd/docs/artifacts.md) from what your `gh` CLI can read, and refreshes the same page in place instead of sending a new link. Turn it on with `/hermit-settings page-delivery link`; by default pages arrive as files. |
| “What else could you be doing for me?” | [Make me proactive](plugins/hermitd/skills/make-me-proactive/SKILL.md) offers standing jobs such as reminders and watches. Say yes to set one up, or ask to “brainstorm capabilities” for new capability ideas. |

<a id="configure-it"></a>

## Configure

Tune from a terminal with `/hermit-settings`, or change permitted settings from a trusted connected chat. Every write is validated and recorded in a redacted audit ledger; `/hermit-settings history [setting]` shows what changed. Some of the settings available:

| Key | Default / options (default **bold**) |
|-----|--------------------------------------|
| `agent_name` | the agent's name |
| `groups`, `grants` | your own groups and what each may do across the agent |
| `chat_grants` | rights specific to one chat |
| `timezone` | machine's zone stored at setup; must be usable by the scheduler |
| `language` | default language for proactive messages and fixed replies |
| `model` | session model: **`sonnet`** |
| `effort` | session reasoning effort: **unset** (Claude Code default) |
| `permission_mode` | how freely the unattended agent acts: **`auto`** |
| `AGENT_HOOK_PROFILE` | guardrail profile: `minimal` / **`standard`** (interactive) / **`strict`** (always-on) |
| `channels` | Discord / Telegram / iMessage / third-party channel plugins (+ `allowed_users`) |
| `routes`, `send` | which chat gets briefings, technical detail, spending and the agent's questions; everything but briefings stays on the **host** until you choose |
| `push_notifications` | native/mobile push on alerts: **`true`** |
| `remote` | remote control; `false` also requires approval for cross-machine peer messages; **`true`** |
| `ask_gate` | route unattended questions to a paired channel: **`true`** |
| `budget` | optional daily / weekly / monthly caps; **`alert`** or binding `pause` action |
| `artifacts` | dashboard: **off**, requested pages: **`file`** / `link` |
| `backup` | nightly Git saves and private local copies: **enabled**, optional remote |
| `heartbeat.enabled` | timed idle sweeps: **`true`** |
| `heartbeat.every` | idle sweep cadence: **`30m`** |
| `heartbeat.active_hours` | active window: **`08:00`–`23:00`** |
| `heartbeat.model` / `heartbeat.effort` | heartbeat evaluator: **`haiku`** at **`high`** |
| `routines` | persistent routines managed via `/hermit-routines` |
| `monitors` | persistent background watches managed via `/watch` |
| `reflection.graduation_min_sessions` | proposal recurrence bar: **`1`** |
| `quality_gate.tier` | post-change cleanup spend: **`budget`** / `balanced` / `quality` |
| `knowledge.compiled_budget_chars` | fresh/resumed startup catalog budget: **`2500`** |
| `knowledge.raw_retention_days` | `raw/` retention: **`14`** |
| `knowledge.working_set_warn` | warn above N compiled docs: **`20`** |
| `auto_session` | auto-start session on boot: **`true`** |
| `boot_skill` / `shutdown_skill` | custom boot / teardown skill |
| `context_hygiene.clear` | safe-boundary context clear: enabled, quiet **`1h`**, max age **`24h`**, minimum **20,000** tokens |
| `context_hygiene.compact` | compact long-running active context: **enabled**, `100000` compactible tokens / `4h` cooldown |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | skips subagent spinner-label requests: **`1`** |
| `watchdog.scheduler_enabled` | OS scheduler for the watchdog tick: **`true`** on tmux always-on (auto-installed at boot); `false` or `hermitd-watchdog uninstall` opts out |
| `watchdog.enabled` | recovery/restart tier: **`false`** until first scheduler registration (or `/docker-setup`); hygiene still runs |

Full schema in the [Config Reference](plugins/hermitd/docs/config-reference.md)

**Your own prompt.** Replace the agent's built-in prompt and rules with `.hermit/resident-prompt.md`, and spawned helpers' with `.hermit/helper-prompt.md`. Delete the file to return to the shipped prompt. See [Replacing the resident prompt](plugins/hermitd/docs/how-to-use.md#replacing-the-resident-prompt).

## Observe

**Artifacts.** The agent uses [Claude Code Artifacts](https://code.claude.com/docs/en/artifacts) to provide an interactive dashboard and custom pages generated on demand that you can view, interact with, and share. A page you ask for arrives as a file in the chat until you set `page-delivery` to `link`. Ask it to build your own personalized agent dashboard.

Ask for an update from your terminal or connected chat:

| Command | What it gives you |
|---------|-------------------|
| `/brief` | Current status and a summary of recent work. |
| `/recall` | Search past sessions, knowledge, proposals, and captured conversations. |
| `/hermit-doctor` | Diagnostics for the installation, runtime, scheduling, credentials, and permissions (`--fix` for safe repairs, `health` for alerts/routines/channels/blockers/learnings, `trends` for cost trends and evolution). |
| `/cost-reflect` | A breakdown of usage by token type, session, and what triggered the work. |
| `/hermit-dashboard-design` | A dashboard designed around what your agent actually tracks. |

## Learning loop

The agent learns along three paths: closed work can save or revise its own learned skills when skill learning is enabled, a nightly dream verifies and tidies memory, and reflection keeps durable lessons and brings other behavior changes to you for approval.

```text
        Work produces evidence
  (task records, transcripts, cost logs)
                   │
     ┌─────────────┼──────────────┐
     ▼             ▼              ▼
Task closes    Nightly dream  Reflect when due
     │             │              │
     ▼             ▼              ▼
Review the     Verify and     Verify the cited
procedure      tidy memory    evidence
     │         and topic          │
     ▼         pages (undo)   ┌───┴────┬─────────┐
Save or patch                 ▼        ▼         ▼
a learned skill           Remember  Note it  Candidate
(pin, rollback)           a lesson  until it change
                                    recurs       │
                                                 ▼
                                          Drop duplicates,
                    Monthly brainstorm ──► weak cases, and
                                          what memory covers
                                                 │
                                                 ▼
                                           You approve?
                                              │     │
                                             no    yes
                                              │     │
                                        No change   Re-check,
                                                    then implement
                                                    │
                                                    ▼
                                              A check passes, or
                                              you accept the result
```

With skill learning enabled, the agent can recognize repeated browser lookups across completed tasks and [save a skill](plugins/hermitd/docs/task-records.md) that reuses the flow.

Reflection runs daily when something is due, after routines configured to reflect, and on scheduled skill checks. Ideas that conflict with your instructions or repeat what memory already records are dropped. Close-time learning reviews delegated and longer tasks and edits only learned skills. A needed routine or agent becomes a proposal. Proposals are [task records](plugins/hermitd/docs/task-records.md) waiting for a yes from whoever decides them.

## Cost

Quiet heartbeat checks, skipped routines, and passive chat capture use no model tokens. Work, evaluations, and replies consume usage; context management keeps conversation history bounded.

```text
event: a file, a log line, a webhook, a schedule
   │
   ▼
precheck (plain script, no model tokens)
   │
   ├── nothing changed ──▶ back to sleep
   │
   ▼ something to do
Claude Code turn on your machine
   │
   ├── needs a decision ──▶ asks you in chat
   │
   ▼
result in your chat  +  usage recorded
```

- **See what drives usage.** Token usage is recorded per call, including the model, input/output/cache split, and whether work came from a routine, heartbeat, channel, or another source. Session and daily totals feed the dashboard, weekly review, and `/cost-reflect`.
- **Set limits.** Optional daily, weekly, and monthly caps can alert you or enforce a pause until the exceeded budget window resets. Under Claude subscription billing, dollar figures are usage estimates rather than additional per-token charges.
- **Choose where to spend.** Set the session model and effort, and optionally a model and effort per routine or per task. Heartbeat checks run on Haiku at high effort by default. Routine models run in isolated subagents, so use them for work that can return a concise result.

See [budgets](plugins/hermitd/docs/config-reference.md#budget) and [routine scheduling](plugins/hermitd/docs/routine-authoring.md) for configuration and scheduler fallback behavior.

## Remote work

**Multi-project orchestration**: The agent can start and orchestrate sessions in any project it can reach. Tasks, saved watches, and pending decisions survive a restart.

- **Reach your agent.** Use a connected channel or open the running session in the Claude app with [Remote Control](https://code.claude.com/docs/en/remote-control). With [hermitd-connector](plugins/hermitd-connector/README.md), paired users can ask for work by voice or text in Claude, ChatGPT, Grok, or Gemini. They can receive files, and apps that support background tasks can follow longer replies.
- **Start independent sessions from the Claude app.** Type [`/hermitd:rc-gate start`](plugins/hermitd/docs/remote-endpoint.md#operator-only-spawn-gate) yourself after an interactive Claude.ai login on the machine. Each new session gets its own Git worktree. This optional gate is separate from reaching your running agent.
- **Delegate across projects.** [`/spawn-session`](plugins/hermitd/skills/spawn-session/SKILL.md) starts a Claude Code helper in a Git project. Choose a folder, model, and effort. A helper changes the agent's own folder directly and works on a branch of its own everywhere else. Pass `--worktree` to give it a separate copy at launch. You can also send a helper to a [remote-controlled machine](https://code.claude.com/docs/en/remote-control) or run one locally under another configured Claude account.
- **Get results and follow up.** Helpers report back in the task conversation, or give you a summary with the full report on request in the terminal and reply-only channels. Continue related work with the same helper. Use `!model` or `!effort` in its thread to switch it. Ask the agent to watch another local Claude Code session and tell you when it goes idle. [Session watching](plugins/hermitd/skills/watch/SKILL.md)
- **Steer from chat.** Operators can use `!pause`, `!resume`, `!snooze`, `!cancel`, `!model`, `!effort`, `!advisor`, `!compact`, `!clear`, `!doctor` (or `!checkup`), `!permission-mode`, `!mcp reconnect|enable|disable <server>`, `!reload-plugins`, and `!context`. Use [`/when-done-switch-to`](plugins/hermitd/skills/when-done-switch-to/SKILL.md) to switch model or effort after the current turn. [Who can use controls](plugins/hermitd/docs/access-model.md#control-commands)

## Extensions

Optional plugins that add domain tools and workflows to your agent.

- [dev-hermit](plugins/hermitd-dev/README.md): Branch discipline, push guards, and gated PR workflows.
- [hermitd-feed](plugins/hermitd-feed/README.md): Source curation, recurring briefs, and weekly synthesis.
- [hermitd-connector](plugins/hermitd-connector/README.md): Pair people to talk to the agent from their own Claude, ChatGPT, Grok or Gemini app.
- [hermitd-relay](plugins/hermitd-relay/README.md): Chats from any platform OpenClaw connects, or from an ACP front end, as a channel for the agent (research preview).
- [hermitd-laravel-forge](plugins/hermitd-laravel-forge/README.md): Laravel Forge deployments, logs, and server management.
- [hermitd-scribe](plugins/hermitd-scribe/README.md): GitHub issues and comments from proposals through a dedicated bot identity.

You can run separate agents for different responsibilities, each with its own working state, knowledge, and routines. See [Build your agent](plugins/hermitd/docs/build-your-agent.md).

**External orchestration.** Other agents and tools can check the agent’s status, health, and recent work through its [MCP interface](plugins/hermitd/docs/external-control-surface.md), and request a wake when needed.

## Maintenance

- **Check the agent.** Run `hermitd status` for current work, `hermitd list` for other agents on the host, or `hermitd doctor` for health findings. In a host terminal, `hermitd doctor --fix` can upgrade Bun for all your agents and open a pending Docker review. You decide whether to approve the changes. Run `hermitd audit` for a report of what to change, also over SSH. [Audit an agent](plugins/hermitd/docs/always-on-ops.md#9-audit-an-agent) [Troubleshooting](plugins/hermitd/docs/troubleshooting.md)
- **Manage it from the host.** Start, stop, restart, or attach with the `hermitd` CLI. Use `hermitd agents` to open Claude Code’s agent view and `hermitd skills --help` to see how to manage learned skills. Run `hermitd --help` for the full command list. [Host operations](plugins/hermitd/docs/always-on-ops.md)
- **Renew sign-ins.** Use `/relogin` to renew the agent’s Claude sign-in: at its terminal, or from the chat you choose for sign-in requests. An admin reconnects tools and Claude connectors with `/mcp` in the agent’s terminal. The agent uses that account across chats and routines. [Login renewal](plugins/hermitd/docs/always-on-ops.md#6-login-renewal)
- **Review and undo its changes.** The agent saves its own folder in Git each night, around upgrades and when it changes itself. Ask it to undo an individual change. State and secrets stay out of Git, with a private local copy kept for 7 days. Optional private remote. No model tokens. [Git and private copy](plugins/hermitd/docs/backup.md)
- **Audit instructions.** Type `/doctor prompt-audit` in the agent’s terminal or the Claude app to check its `CLAUDE.md` files, skills, and subagents for outdated or conflicting guidance. The agent’s standing instructions are not included by default, so check them by path: `/doctor prompt-audit .hermit/INSTRUCTIONS.md`. Do the same for `.hermit/HEARTBEAT.md`.

## Upgrading

```bash
hermitd update
```

Or name the agent from anywhere on its host.

```text
hermitd update <name>
```

[Upgrade guide](plugins/hermitd/docs/upgrading.md)

<a id="tips--tuning"></a>

## Guides

- **Configure:** the [Config Reference](plugins/hermitd/docs/config-reference.md) covers the full schema and tuning details.
- **Use:** [Getting Started](plugins/hermitd/docs/how-to-use.md) covers everyday work, decisions and controls.
- **Share:** [Company Contact Guide](plugins/hermitd/docs/company-contact-guide.md) and [What the Agent Can and Cannot Do](plugins/hermitd/docs/what-the-agent-can-do.md). Two short, printable guides.
- **Build:** the [Extension Contract](plugins/hermitd/docs/extension-contract.md) covers extension points, the stable public surface, turning features off, and evals.
- **Automate:** [Routine Authoring](plugins/hermitd/docs/routine-authoring.md) covers schedules and prechecks. [Channel configuration](plugins/hermitd/docs/config-reference.md#channels) includes third-party channel plugins.
- **Observe:** [Artifacts](plugins/hermitd/docs/artifacts.md) explains the dashboard, pending decisions, and pages published on request. [OpenTelemetry](plugins/hermitd/docs/opentelemetry.md) explains how to export each step to a collector you run. Event names and attributes are in [Claude Code's monitoring docs](https://code.claude.com/docs/en/monitoring-usage).
- **Maintain:** [Upgrading](plugins/hermitd/docs/upgrading.md), [Backup](plugins/hermitd/docs/backup.md), [Troubleshooting](plugins/hermitd/docs/troubleshooting.md), and [Uninstalling](plugins/hermitd/docs/how-to-use.md#install).
- **Understand:** [Architecture](plugins/hermitd/docs/architecture.md), [Security](plugins/hermitd/docs/security.md), and [FAQ](plugins/hermitd/docs/faq.md).

[All documentation](plugins/hermitd/docs/)

## Community

Join the [Discord community](https://discord.gg/54sJqAxhUh) for setup help and discussion. See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting bugs or contributing.

## Credits

[Andrej Karpathy](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) inspired the `raw/` → `compiled/` knowledge system.

[Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) describes the surrounding architecture: an event inbox, timers, memory, permissions, and an outbox.

[The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) describes a small index loaded every session, with the detail behind it.

[Continual-ARC](https://arxiv.org/abs/2611.14505) measures skill acquisition over a working lifetime for agent harnesses (Lenton, Arif, and Mahmood, 11 Nov 2026). The authors' write-up is [Why we built Continual-ARC](https://unify.ai/blog/why-we-built-continual-arc).

[Securing persistent agents like OpenClaw at OpenAI](https://developers.openai.com/blog/securing-persistent-agents-like-openclaw-at-openai) describes how OpenAI isolates, sandboxes, and identifies the persistent agents in its own deployment.

[Hermes Agent](https://github.com/NousResearch/hermes-agent) and [OpenClaw](https://github.com/openclaw/openclaw) are other open source agents.

[agent-browser](https://github.com/vercel-labs/agent-browser) from Vercel is the managed browser. [Claude in Chrome](https://code.claude.com/docs/en/chrome) is the alternative.

## License

[MIT](LICENSE)

Independent project, not affiliated with Anthropic.
