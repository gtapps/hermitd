# Getting Started

## Prerequisites

Use Linux, macOS, or Windows via WSL2. You need Claude Code access through a subscription or another supported [sign-in method](always-on.md#account-and-sign-in), such as a [Claude API key](faq.md#can-i-use-an-api-key-instead-of-a-subscription) with per-token billing. Choose a claude.ai subscription login if you want [Remote Control](remote-endpoint.md).

Claude Code auto memory must stay enabled (the default): learning, preferences, and standing roles live there. Setting `autoMemoryEnabled: false` or `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` disables them.

The installer below provisions the rest: [Claude Code](https://code.claude.com) v2.1.354+, **Bun** ≥1.5.0 (the hooks and scripts are TypeScript run directly by `bun`), and **tmux** for always-on mode.

---

## Install

To have a coding assistant guide setup, send it this prompt on the target machine.

```text
Help me set up hermitd using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/how-to-use.md. Ask which folder to use, how I want to sign in, whether to run interactively, in tmux or in Docker, and how I want to reach the agent. Check the folder for an existing installation before making changes. Preserve my settings. Guide me through the installer, hatch and the chosen startup path. Leave credentials, trust prompts and approvals to me in the terminal. Check that the agent answers where I expect and report anything still unverified.
```

For manual setup, run the installer in the target folder.

```bash
cd /path/to/your/project   # or any folder, even an empty one
curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash
```

The installer adds missing dependencies, registers the marketplace, installs the plugin for this folder, then launches Claude Code with the `/hatch` setup wizard after a short countdown (Ctrl+C skips the launch and prints the command to run instead; so does running without a terminal, e.g. over plain ssh or in CI). It takes no arguments.

To read it before running it:

```bash
curl -fsSL https://gtapps.github.io/hermitd/install.sh -o install.sh
less install.sh
bash install.sh
```

To uninstall this folder's agent later:

```bash
curl -fsSL https://gtapps.github.io/hermitd/uninstall.sh | bash
```

### Manual install

The installer is a convenience, not a requirement. With Claude Code and Bun already present:

```bash
mkdir my-agent && cd my-agent
claude plugin install hermitd --marketplace gtapps/hermitd --scope project
```

An agent lives in its own folder with its own Git repository. To work on a project, it reaches the project from there: clone it into `projects/<name>/`. `--scope project` writes the plugin into `.claude/settings.json`, so a clone of the agent brings it along. In a folder that already holds other work, setup first asks whether it is only for the agent. In a project it stops and shows how to give the agent its own folder.

> **Upgrading is not a second `curl`.** Once installed, use `hermitd update` (local/tmux), `hermitd update` (Docker), or `claude plugin update hermitd@hermitd --scope project`. Re-running the installer is harmless but moves nothing.

---

## Initialize

```
/hermitd:hatch
```

You can paste your notes after the command, in any language: what the agent does and for whom, its name, the channel, the routines. Leave passwords and tokens out.

Quick asks four core questions covering setup mode, deployment, chat and who the agent serves, then applies the settings and reports the defaults. It leaves the name unset and stores the machine's timezone. Advanced offers identity and operational preferences. The wizard scans your folder and generates `INSTRUCTIONS.md`, the agent's instructions. On a fresh always-on install, the first plain message, in the terminal or a newly paired private chat, gets a one-time introduction and an invitation to name ongoing work, after the agent has handled the request itself. An operator also gets a time check; with anyone else the agent leaves the time zone and language alone. Language stays unset until chosen or learned in that conversation.

### INSTRUCTIONS.md

The agent's instructions: they hold in every chat and belong to its operators. (Instructions for one chat are a [channel setting](config-reference.md#channels).) The agent reads the file at startup, `/clear` and after compaction. The more precise you are, the better it performs.

Good:

```markdown
# Your Standing Instructions

You handle supplier orders for Norte Foods, a wholesaler with 40 staff.
You serve the purchasing team. The warehouse may ask you about deliveries.
In your own time, compare open orders with stock and point out what will run short.
Never place or cancel an order, and never share a supplier's prices outside purchasing.
Ask purchasing before you write to a supplier.
When stuck: Rita for prices and contracts, Paulo for deliveries, IT for access.
```

A limit here guides the agent. One that must never be crossed also needs [a saved rule](#where-a-limit-goes).

Not useful:

```markdown
# Your Standing Instructions

A web app. Be careful.
```

The first 50 lines, up to 2,000 characters, load at startup, `/clear` and after compaction. The same section also reaches the hermit's own subagents when they compact. Keep essential instructions within this limit. Edit INSTRUCTIONS.md yourself, or ask the agent: under Standard it makes the edit when you may change its instructions (the `settings:instructions` right, which operators have by default), and under Hardened it proposes a diff for you to apply.

#### Where a limit goes

| What you want | Where it goes | What it does |
| --- | --- | --- |
| Something that must never happen, such as placing an order | A saved rule: ask the agent, or use `/hermitd:hermit-settings rules`. In chat, only [someone the lab named](access-model.md#standing-rules) can save one | Enforced in auto mode only, by Claude Code's own check. Takes effect when the agent next restarts, for the agent and for local helpers it launches after that. |
| How everyone works in this folder, such as code rules | `CLAUDE.md` | Read by every session here, helpers and subagents included. The check sees it too, but it is weaker than a saved rule for limits on actions Claude Code does not already treat as risky. |
| The agent's role, tone and priorities | `INSTRUCTIONS.md`, with tone in the `voice` setting of `config.json` | Guides the main agent only. Not enforced: the check does not see it. |

The approved answers of a [job](build-your-agent.md#build-a-job-for-a-client) are not in this table: they are instructions, not a lock. For a job that acts outside the chat without asking, use a call limit or your own script.

A saved rule does not stop Claude's Read and Grep tools. To block a file, also add `Read(//full/path)` to `permissions.deny` in the project's `.claude/settings.json`. On its own, that misses scripts and searches of the whole folder.

A saved rule goes in one of two lists. `hard_deny` holds even when someone asks. `soft_deny` gives way when someone asks for that exact action, and a helper's task that names the action counts as asking. For what must never happen, use `hard_deny` and write the sentence without an exception: "never place an order", not "never place an order unless someone asks".

A saved rule does not reach helpers sent to a [Remote Control environment](remote-endpoint.md#use-it-as-a-helper-environment), sessions opened through the Remote Control gate, or workers that are not Claude Code. Write the limit into the task you give those.

### Replacing the resident prompt

The hermit's built-in behavior rules come from the plugin's resident prompt. INSTRUCTIONS.md comes first, then the instructions of a chat, then memory, and all of them take precedence over those rules. To replace the rules themselves, create `.hermit/resident-prompt.md`. At every start the hermit then uses that file as its whole resident prompt instead of the shipped one. Claude Code's own system prompt stays underneath, and spawned helper sessions keep their own prompt (see [Replacing the helper prompt](#replacing-the-helper-prompt)). Empty or delete the file to go back to the shipped prompt. Changes take effect at the next restart. Asked from chat, the agent edits this file only for someone who may change its instructions.

Start from a copy of the prompt the hermit runs today:

```bash
cp .hermit/state/resident-system-prompt.md .hermit/resident-prompt.md
```

Before you cut anything:

- **Keep `## Watches`.** It maps the heartbeat, routine and background-task signals to the skills that handle them. Without it the heartbeat, routines and task completion stop, with no error.
- Keep `## Operator Notification`: skills point at it by name for how to reach you.
- What you remove is yours. The shipped rules on secrets, peer messages and proposals no longer apply; hooks such as the pause gate and the settings gate still enforce on their own.
- Upgrades never touch this file, so later changes to the shipped prompt don't reach you. An upgrade can add new signals to `## Watches`; your copy does not handle them until you copy that section again. After an upgrade, compare your file with `prompts/resident.md` and `prompts/rules.md` in the installed hermitd plugin.

### Replacing the helper prompt

Helper sessions the hermit spawns get their own prompt, built from the plugin's `prompts/helper.md`, its report section `prompts/helper-report.md` and the same shared rules. To replace it, create `.hermit/helper-prompt.md`. At every start the hermit uses that file as every helper's prompt, filling in `{{PROJECT_ROOT}}` with this project's path and `{{RESIDENT_NAME}}` with the hermit's name; Claude Code's own system prompt stays underneath. Empty or delete the file to go back to the shipped prompt. Changes reach helpers spawned after the next restart. Asked from chat, the agent edits this file only for someone who may change its instructions.

Start from a copy of the prompt helpers get today, which already holds this project's path and the hermit's name:

```bash
cp .hermit/state/helper-system-prompt.md .hermit/helper-prompt.md
```

Before you cut anything:

- **The report section is the plugin's.** How a helper sends its report (one SendMessage starting with `TASK_REPORT <task-id> <kind>`, `FILE` lines, the end-on-report line) comes from `prompts/helper-report.md` at every start. Put `{{REPORT_PROTOCOL}}` where you want it in your file; without it the section is added at the end. It tells the helper to ignore any other report instruction, so an older copy of the section left in your file does no harm. The resident reads the receipt when the report is stored. Ask for “full report” to get the stored text and attachments.
- Keep the project path lines: they point helpers working in a worktree at the hermit's real state folder.
- What you remove is yours: the shipped rules you cut no longer reach helpers.
- The copy holds today's path and name. Put `{{PROJECT_ROOT}}` and `{{RESIDENT_NAME}}` back in their place if you want the file to follow a moved project or a renamed hermit.
- Upgrades preserve your custom prompt, and a change to how reports are sent reaches it with no edit; prompt changes take effect after restart. After an upgrade, compare it with `prompts/helper.md` and `prompts/rules.md` in the installed hermitd plugin; lines you paste from `prompts/helper.md` keep working, placeholders included.

---

## Import from another agent

Type `/hermitd:import-agent` to get an export prompt and paste it into your old agent. To review the export, pass the path to its folder or zip, point the command at a chat attachment with `from chat`, or paste the export as one code block with the command.

The agent stages the export under `.claude.local/imports/`. It never goes in Git, but the nightly [private copy](backup.md#the-private-copy) on the same machine includes it and is kept for 7 days. Review the mapping and approve the categories, skills, and schedules you want to carry over. Changes can be applied only in the agent's own session, from an attached terminal or the Claude app.

The import can carry over the name, tone, standing instructions, checklist, user notes, memory, and eligible skills. Eligible schedules become disabled routines. MCP entries and channel pairing instructions are handed back for manual setup. Blocked secret files are reported by name, or as redacted when the name itself looks like a credential.

If you are moving this same agent to another host, follow the [machine move instructions](faq.md#how-do-i-move-my-agent-to-another-machine).

## Your First Task

Tell the hermit what outcome you need, for example: "Add request validation to the API and verify invalid payloads are rejected." Your `TASKS.md` policy determines when an assignment gets a record.

The record in `tasks/T-*.md` keeps the requester, owner, definition of done, progress and lessons together. The hermit updates it through `task.ts`, rather than editing the file by hand. In a guild channel, the assignment can also get its own resident-owned thread.

Ask "What are you working on?" for a brief or "Show open tasks" for the queue. A result awaiting confirmation remains open. A passing recorded check, named human confirmation, or the requester clearly accepting the result closes it as done; a named approver confirms in their own words. Cancellation closes it without claiming completion. Closing a task can continue the next runnable record immediately.

For boot recovery and readiness, run:

```text
/hermitd:resident-start
```

This initializes the resident without selecting a task. Always-on launches run it automatically.

---

## Talk to Your Hermit

Hermit isn't just a work engine. During any session, you can ask it to reflect and improve:

- **`!status`** answers without a model turn, even while paused. For a trusted sender it lists work and waits in this chat: results to confirm and questions for you, plus approvals and general operator waits for the admin.
- **`!context`** shows Claude Code's context-usage table, **`!reload-plugins`** reloads plugins, and **`!mcp reconnect|enable|disable <server>`** manages an MCP server, all without a model turn. **`!mcp login <server>`** [signs the agent in](access-model.md#tool-sign-in) to one. They are open to operators by default; [`channel_mcp_gate`](config-reference.md#channel_mcp_gate) keeps `!mcp disable` from turning off a server the agent's own chat channel needs.
- **`!scheduled`** lists this chat's routines and saved watches without a model turn, even while paused. Trusted senders see schedules, on or off state, each watch's check, and watches waiting for an admin's yes; other admitted senders see only the count.
- **"Every Monday, check our repository for outdated dependencies in the cloud."** Creates a native cloud scheduled task that keeps running while this machine is off. See [Cloud scheduled tasks](always-on-ops.md#cloud-scheduled-tasks) for getting its results in chat.
- **"Every Friday, tell us which deals are stuck"**, or "every Monday, remind us to order paper", is a routine. The agent sets it up and says when it comes. If it sends something outside the chat, the agent shows the first one and waits for a yes. Say "make it Thursday" or "stop it" to change it.
- **"Handle our supplier quotes from now on"** gives the agent something to look after: a job. It shows a short summary of how it will do it and starts after a yes. Say "show me everything" to see every answer, what to change, "pause it", "stop the supplier quotes" to end it, or "what are your jobs?" to list them. A member's new job, change or end also waits for someone who decides jobs, operators by default. Anyone in the chat can pause it. See [Build a job for a client](build-your-agent.md#build-a-job-for-a-client).
- **"remember for this channel: when X, do Y"** saves a standing rule. "For this channel" puts it in that chat's instructions; a plain "remember" applies to every chat only from someone with the `settings:instructions` right, by default the channel's `operators`. For other senders it goes to the instructions of the chat they write in. Ask "what do you remember about this channel?" to list the rules or "forget the X rule" to remove one. For rules members must not change, [keep the instructions with operators](access-model.md#chat-instructions).
- **"From now on, in this chat, do X"** adds the rule to that chat's instructions with a one-line confirmation. Every member may do it, change it and remove it. Ask “every Friday, review this chat's rules” to schedule [role-review](../skills/role-review/SKILL.md): repeated agreeing corrections become proposals in that chat, and a reply applies them.
- **"Answer here without being mentioned"**, or **"only when we mention you"**, changes whether the agent follows the chat it is asked in. Even then it follows its task threads, and in a [passive chat](config-reference.md) the messages sent while a task is open.
- **"From now on, always X"** about an output updates the skill that owns it, and the reply names the change and offers a revert. A complaint alone, such as "the brief is too long", is only remembered.
- **"Can you understand voice notes?"** Transcription is enabled by default. See [Voice Notes](voice-notes.md) for platform requirements and how to turn off transcription or transcript echoes.
- **Review documents in a dedicated chat:** [Review channel](review-channel.md) covers setup, instructions, fixes and sign-off.
- **"What slowed you down recently?"** Reviews its experience and tells you what caused delays.
- **"What permissions do you keep getting blocked on?"** Suggests the exact `settings.json` entries to add so it stops getting prompted.
- **"What do you do here again and again? Suggest skills for it."** Proposes [skills](build-your-agent.md#adding-skills) for the procedures it repeats. You approve, it creates them.
- **"Which of this work needs a specialized agent?"** Proposes [subagents](build-your-agent.md#adding-agents-manually) for work that should run in parallel, long output that should stay out of the conversation, reviews from a fresh context, or jobs that should have fewer tools. You approve, it creates them.
- **"How can you be more efficient?"** Suggests workflow improvements, configuration tweaks, or structural changes.
- **"Make me proactive."** [Make me proactive](../skills/make-me-proactive/SKILL.md) offers up to three jobs based on work you already do. Say yes to set up an offer or no to dismiss it. The default routine checks for offers on the 15th of each month at 10:00 in your configured timezone. Ask to “brainstorm capabilities” for capability ideas.
- **"Create a self-improvement proposal."** Formalizes what it's learned into a proposal you can accept or reject.

You're always in control. Hermit suggests. You decide.

**Handing this off to a company's contact?** Give them the [Company Contact Guide](company-contact-guide.md) (talk, approve, pause, spend, who to call) and [What the Agent Can and Cannot Do](what-the-agent-can-do.md), both written for someone who'll never open a terminal.

---

### Your own chat commands

A chat command is either a script or a mod command. Both need the core mod loaded, and both answer in the asking conversation.

Ask for a command in your own language or use `/hermitd:chat-commands`. Members can create a local command and revise it in that chat. If a change would affect other audiences, ask for a separate local name or get operator approval. Use `/hermitd:hermit-settings` to change access. See [script ownership and undo](security.md#script-pins).

**A script command** is the lighter one, and the one members can use. Ask the agent for it: it saves the script with `.hermit/bin/hermitd-run script-save command <name> [--chat <conversation key>] --script-stdin`, which pins it and adds `"<name>": { "script": ".hermit/commands/<name>" }` to `chat_commands`. With `--chat` it also opens the command to that chat's members, as `chat_grants.<key>.command:<name>`; elsewhere it answers operators. Without `--chat` it answers operators only. The text after `!<name>` reaches the script as one argument, never as shell input. The script runs with a 30-second limit and its output goes straight to the chat without entering the agent's conversation. Command results stop at 8 messages for built-in senders or 16000 characters for a send script. A notice replaces the eighth message or follows the script text when the result is cut. A script changed by any route but `script-save` is checked before it runs, and the asker is told it is being checked (see [Script pins](security.md#script-pins)).

**A mod command** comes from one of the agent's own mods, a Claude Code plugin with a hooks module. Ask the agent to make one: it installs the mod with `.hermit/bin/hermitd-run mod-install <name> --bundle-stdin --chat-command`, which pins and loads it. Only you can install or remove a mod. Mod commands answer operators unless you grant them to someone else. See [Mods](mods.md) for install, removal, pins and an example.

**A skill with its own right** suits work only some people may start, such as a refund. List its script in [`skill_actions`](config-reference.md#access-and-delivery) with the bare name, such as `"refund"`, approve the script, and grant `skill:refund`. Its `SKILL.md` calls `.hermit/bin/hermitd-run access .hermit run <name> <arguments>`, and the gate checks who asked before it starts.

**A connected tool only some people may use**, such as paying an invoice through your ERP's MCP server. Tell the agent in chat: "Only finance and the operators may have you pay invoices. Finance is Rita." It finds the tool's exact name in its own tool list, saves `"mcp__erp__pay_invoice": ["operators", "finance"]`, and tells you who can use it now.

- Rita or an operator asks for a payment: the agent makes it, with no second question.
- Anyone else asks: the agent does not make it and says who can ask.
- A routine that should pay on its own: say so, and its name joins the list. Until then the agent asks once and waits.

Every other tool stays open to everyone who may ask the agent for work. See [connected tools](security.md#connected-tools) for whole servers and limits.

For every other extension point, the names that stay stable across releases and how to turn features off, see the [extension contract](extension-contract.md).

## Tips

- **Don't create session/proposal files by hand.** Skills handle lifecycle tracking.
- **Manage the agent by typing.** In a terminal or the Claude app, type `/hermitd:hermit-update`, `/hermitd:hermit-restart`, `/hermitd:hermit-doctor --fix`, `/hermitd:hermit-audit`, `/hermitd:hermit-evolve` or `/hermitd:import-agent`. Chat cannot start them.
- **Talk to your hermit.** Ask how it can improve. It gets better when you tell it what you need.

---

## Daily Rhythm

If daily routines are enabled (default: yes), Hermit follows a schedule tied to your active hours:

- **Morning.** `brief --morning` at the configured time (default: active hours start + 30m): reviews what happened overnight, checks pending proposals, surfaces priorities. Sends a brief via channel if configured.
- **Evening.** `brief --evening` at the configured time (default: active hours end - 30m): summarizes the day's task outcomes and flags tomorrow's priorities.

Both fire once per day from the routine monitor. Configure with `/hermitd:hermit-settings routines`.

---

## Going Always-On

Docker is the guided way to run your hermit autonomously: container isolation, a reproducible environment, and a container that restarts itself. tmux runs the same hermit on the host with no image build. See [Always-On Setup](always-on.md) for how to pick. The default `auto` mode works either way; use `bypassPermissions` as an explicit opt-in if you need fewer prompts for fully unattended operation. [Ask rules still prompt](security.md#seeded-permission-rules) in that mode.

```bash
/hermitd:docker-setup    # generates hermit Docker files, walks you through deployment
```

See [Always-On Setup](always-on.md) for authentication, channels, pausing the agent, and cost management.

**Without Docker?** You can run directly in tmux:

```bash
hermitd start
hermitd stop
```

For a first tmux install with chat, type `/hermitd:channel-setup start` after reloading plugins. It configures the channel, starts the agent, and guides pairing. For an already running tmux agent, type `/hermitd:channel-setup` to add a channel and choose when to restart.

See [Always-On Operations](always-on-ops.md) for tmux setup and operational details.

---

## Browser Tasks

Every hermit has its own managed browser by default, on Docker, Linux/WSL2 tmux and macOS. Public pages are read with web fetch first; the agent moves to its browser when a fetch fails or a page needs clicks, forms or sign-in. Use `/hermitd:browser` to start it directly; the operator’s own `agent-browser` is untouched. Hatch asks no browser question in Quick. Advanced can decline it and choose a default browser. Existing hermits receive the browser through upgrade; a Dockerfile already installing `agent-browser` stays opted out with instructions for enabling it.

Hosts download pinned, checksum-verified browser files into versioned plugin data folders, about 500 MB on first use. When packages, libraries or Chrome’s sandbox prerequisite are missing, run `hermitd run browser-host` once in the host terminal. It uses sudo only for system prerequisites. Linux hosts restricting unprivileged user namespaces need its AppArmor profile. Chrome keeps its sandbox on hosts; see the [host setup details](../skills/browser/host-setup.md) and [Claude Code sandbox configuration](https://code.claude.com/docs/en/sandboxing).

Anonymous public work uses up to three independent headless sessions. Signed-in work on Linux/WSL2 always-on tmux and Docker claims one persistent profile; other tasks wait. When no task holds it and no person is in control, the agent closes that browser after `browser.inactivity_timeout` seconds (default 900, 15 minutes, `0` turns it off), and the next task reopens it still signed in. Host profiles live under the project’s `.claude.local/browser/profile`, Docker profiles on the existing `claude-config` volume. An always-on tmux hermit starts one idle Xvnc and openbox display after prerequisites exist. Interactive hosts have anonymous browsing but no takeover display; macOS uses configured Claude in Chrome for the operator’s account and has no phone takeover.

A routine that reads the same page each run saves the request behind the data as a flow, then reruns it in one call on later runs and goes back to the page when the site changes. Delete a flow's file under the browser data folder's `flows/` to remove it; `"capture": []` in `browser.options` turns flows off. `/hermitd:hermit-audit` lists flows that keep failing, with the cause agent-browser reported.

For an account that belongs to the agent, tap **Take over**, leave only the HTTPS sign-in tab open, then choose **Save for next time** in the tools menu. Check the site before entering anything. Use the same login name, username and site to update a password. Saving does not submit the sign-in form. Sign in, then tap **Hand back**.

The viewer needs both `browser:control` and `browser:save-logins`. A forwarded private link carries those permissions. Only send it to the intended person. The agent can read saved passwords. Cloudflare sees traffic through its tunnels. Passwords pasted in chat stay in its history.

Alternatively, save a login at the host terminal. The command asks for the password twice, hides typing and saves only when both entries match. On Linux or WSL2 always-on tmux and on Docker, the agent checks saved logins in its signed-in profile before asking for takeover. A second step such as a code, passkey, SSO or CAPTCHA still needs a person. Set `browser.saved_logins: false` to turn off saving and send every sign-in through takeover once the browser next starts.

```bash
hermitd run browser-agent save-login <name> --url '<login-url>' --username '<user>'
hermitd run browser-agent delete-login <name>
```

Use these two commands for vault writes. From chat, both take the `security:credentials` right.

At login, `/hermitd:browser` can set up phone takeover, through [Take over links](#take-over-links) or a Tailscale address. The Tailscale setup checks `tailscale:<login>` grants, then runs the host command, which also declares the handback monitor. An admin opens the link, taps Take over, signs in and taps Hand back. On desktop, click a field in the picture to open the keyboard strip, then type or paste with Ctrl+V. On a phone, tap the keyboard button to open the strip and long-press it to paste. The keyboard button closes the strip. Shortcuts, arrow keys and Escape do not reach the remote page through the strip. The task continues on the same page. A missed turn can wait until someone speaks up. Setup and links use `browser:control`, `browser.host` and `browser.port`, never a knowledge-file address. Reopen the task URL after a browser restart; a hard kill just after login can lose a fresh sign-in.

Open **⋯** during takeover to switch the remote display from Phone (500 × 1082) to Desktop (1440 × 900). The page reflows in place. Reconnecting keeps the size until control ends. **Picture zoom** magnifies your view up to 5×. Use the scrollbars with a mouse or drag with one finger to pan. Tap **Fit** to reset, or pinch to zoom the remote page.

`browser.default` chooses `agent-browser` or `chrome`. The operator’s own account uses Claude in Chrome only with `chrome: true` and usable auth; selecting `browser.default: chrome` requires it. Upgrades keep authenticated Chrome as the default where it was already enabled. Browser failures are reported without silently switching. See [Claude Code’s Chrome documentation](https://code.claude.com/docs/en/chrome).

When the running agent can sign in, it offers to handle console setup and names the changes, account and credential destination before asking you to proceed. For a plugin credential in the agent's browser, use phone takeover to sign in and later to reveal the secret, press the site's Copy button and hand back so the agent can save it privately.

Docker images grow by about 1.4 GB; full parallel use needs 4 GiB. The agent's browser is stable Google Chrome on Docker and on hosts with Google Chrome installed (research preview), which sites with bot checks accept; on a host without it, `hermitd run browser-host` offers once to install it on apt systems, and otherwise the agent uses the bundled Chrome for Testing. Set `browser.chrome` to `chrome-for-testing` through `/hermitd:hermit-settings browser-chrome` to go back to the pinned Chrome for Testing; on Docker, run `hermitd update` after. A profile last opened by a newer Google Chrome may not open in the older pinned build, so expect to sign in again after switching back. To decline or remove the browser, use `/hermitd:hermit-settings browser` to turn `browser.enabled` off, followed by `hermitd update` for Docker. The host regenerates header-marked Docker files from config before rebuilding. Use `/hermitd:docker-customize "Convert"` for an install without that header; custom image and stack work lives in operator hooks and the Compose override.

With netguard enforce mode, browser DNS follows the allowlist, but a public IP can still be fetched directly. Metadata URL refusal and the resolver guard are not containment. Docker Chrome still uses `--no-sandbox`; host Chrome keeps its sandbox. Avoid shared hosts: local users can reach Chrome’s debugging port and forge the viewer’s loopback identity header, and Xvnc runs without `-auth`. See [security limitations](security.md#known-limitations).

The Linux phone test is a manual pre-merge gate. macOS host browsing and WSL2 takeover remain unverified by a live run.

## Take over links

Research preview. When a page needs a person (a sign-in, a code, a CAPTCHA), the agent can send a person with `browser:control` a private link. It opens the agent's browser on any phone or computer, with nothing to install. The person taps Take over, does the step and taps Hand back, and the agent continues on the same page. No password goes through the chat.

To set it up, send this to the agent in its chat, or to a coding assistant opened in the agent's folder:

```text
Set up Take over links for this agent's browser. Use the hermitd browser skill's setup guide.

First ask me:
1. Who may take over the browser, and their Discord user id, numeric Telegram id or other verified channel ID.
2. Whether to use temporary Cloudflare links, which need nothing installed, or my own public https address.

Then grant browser:control to those people and save my route choice through the settings command and declare the browser-handback monitor if it is missing. Tell me if I need to run a command on the host. Remind each admin to send the agent a direct message once. Finish by checking the browser-link row of hermitd doctor.
```

By hand:

1. Ask for `/hermitd:browser` setup in chat and name the people who need control.
2. Choose a route:
   - **Temporary link:** `/hermitd:hermit-settings browser-temporary-links`. On Docker with the network guard on, run `hermitd restart` on the host once.
   - **Your own address:** `/hermitd:hermit-settings browser-link-url` with an address such as `https://browser.example.com`, then `hermitd run browser-host` on the host. It prints the local address to point yours at. With a Tailscale name (`https://<machine>.<tailnet>.ts.net`, port 443, 8443 or 10000) it also prints the Funnel command. A named Cloudflare tunnel or a proxy must keep the original Host header and pass WebSockets.
3. Check the `browser-link` row of `hermitd doctor`.

When both are set, the agent uses your own address: it has no link limit. Your Tailscale address keeps working beside either one.

Which route to choose:

- **You run agents for other people:** your own domain on a [permanent Cloudflare tunnel](https://developers.cloudflare.com/tunnel/get-started/). They install nothing and see a domain they know. Give each agent its own hostname, [all on one tunnel](https://developers.cloudflare.com/tunnel/concepts/routing/) if you like, pointed at the address that agent's `hermitd run browser-host` prints. Use names one level below your domain, such as `https://client1-browser.example.com`: Cloudflare's free certificate normally [covers no deeper](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/).
- **Traffic must not pass through Cloudflare:** your own proxy, such as [Caddy](https://caddyserver.com/docs/quick-starts/reverse-proxy), or [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel).
- **Demos and occasional use:** a temporary link.
- **You and your own team:** Tailscale, since every person needs the app.

With a temporary link or a Cloudflare tunnel, the whole session passes through Cloudflare, including what the person types. Run your own tunnel or proxy on the host itself, because the printed address answers only there.

What to expect:

- The link goes to one admin's private chat on Discord or Telegram, never to a group. If the agent cannot write to that person, it asks them to send it a direct message. In a one-to-one conversation in the terminal, the Claude app or another channel, the link comes in the reply.
- The first browser that taps Take over is the only one the link works in.
- The link ends at Hand back, ten minutes after it was sent if nobody taps, ten minutes after the person disconnects, or after one hour. An unused link ends quietly; ask the agent for another.
- Cloudflare offers temporary addresses [for testing, without an uptime guarantee](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), and may refuse one. The agent then says so and stops. If you rely on takeovers, use your own address.
- The first temporary link downloads the pinned, checksum-verified `cloudflared` into the agent's browser data folder.

To turn links off, clear both settings. A link that is open closes too. See [what a link protects against](access-model.md#take-over-links) and [known limitations](security.md#known-limitations).

## Common Workflows

**Disconnected?** Restart Claude Code. Hermit detects the active session and shows where you left off. Type "continue."

**What's next?** When it finishes, just tell it what's next. It records the outcome and continues the next runnable commitment.

**Found an improvement?** `/hermitd:proposal-create` captures it without interrupting the current work.

**What's Hermit been struggling with?** `/hermitd:task` shows auto-detected patterns. Or just ask.

---

## Task and Runtime State

```
.hermit/
├── tasks/
│   └── T-*.md                 <- commitments, progress, outcomes and lessons
├── proposals/
│   └── PROP-001.md            <- improvement ideas
├── state/                     <- runtime observations (agent-owned)
│   ├── runtime.json           <- process identity, config/auth and recovery state
│   ├── execution.json         <- hook-observed idle/in-flight state
│   ├── alert-state.json       <- heartbeat alert dedup + self-eval evidence
│   ├── reflection-state.json  <- last reflection timestamp and counters
│   ├── routine-metrics.jsonl <- append-only routine fire log
│   ├── proposal-metrics.jsonl <- append-only event log
│   ├── usage-metrics.jsonl    <- append-only compiled-read usage log
│   └── state-summary.md       <- auto-generated health snapshot
├── raw/                       <- domain inputs (fetched content, snapshots, logs)
│   └── .archive/              <- expired raw artifacts
├── compiled/                  <- durable domain outputs (briefings, decisions, review-weekly-YYYY-Www.md)
├── knowledge-schema.md        <- what this hermit produces and when
├── INSTRUCTIONS.md            <- the agent's instructions
├── TASKS.md                   <- your task-record policy
├── HEARTBEAT.md               <- background checklist
└── config.json                <- settings
```

> Files in `state/` are managed by the plugin at runtime; do not edit them manually. Files you own and can edit: `config.json`, `INSTRUCTIONS.md`, `TASKS.md`, `HEARTBEAT.md`, and the optional `resident-prompt.md` and `helper-prompt.md`. Task files are script-owned; ask the hermit to update them.

---

## Model and Effort

**`config.model`** controls which Claude model your hermit runs on. Default: `"sonnet"`. Set to `"opus"` for premium reasoning or `"haiku"` for cheap idle loops. See the [Claude Code model configuration docs](https://code.claude.com/docs/en/model-config) for aliases, version pinning, and tier behavior.

**`config.effort`** sets the session's reasoning effort, passed as `--effort` at every start. The default `null` passes no flag. When it is set, a chat `!effort` change lasts until the next restart; without it, the change persists until `!effort auto` clears it. `!effort` is applied by the core mod to each of the resident's own requests, so the status line keeps showing the launch level and workers keep their own.

Work the hermit hands off can run at its own effort. A task assignment can name the effort its worker runs at (`low` to `max`). A [routine](config-reference.md#routines) with `model` set can also set `effort` for its subagent. [`heartbeat.model` and `heartbeat.effort`](config-reference.md#heartbeat) choose the heartbeat evaluator, Haiku at `high` by default. In a helper's task thread, `!model` and `!effort` switch that helper and keep its conversation; a busy helper switches when its current turn ends.

Use [`/when-done-switch-to`](../skills/when-done-switch-to/SKILL.md) inside a task turn to queue a model and effort switch that runs once the session is idle.

**`CLAUDE_CODE_EFFORT_LEVEL`** (optional) sets the reasoning effort level. Add it to `config.env` if you want to override the model default. The env var takes highest priority over a runtime `/effort`, though a chat `!effort` still overrides it for the resident's own requests, so omit it for interactive sessions where you want per-turn control. Valid values and defaults: [CC model-config docs](https://code.claude.com/docs/en/model-config#adjust-effort-level).

A trusted channel sender can also pair the main model with an experimental [advisor model](https://code.claude.com/docs/en/advisor) mid-session via `!advisor <model>` (and clear it with `!advisor off`). This selection is not re-asserted at boot. Claude Code writes it to its own user-level settings, so it persists across restarts, applies to every session sharing that config directory, and keeps adding spend until a trusted sender sends `!advisor off`.

---

## Hook Profiles

| Profile                | What runs                                      | Best for                       |
| ---------------------- | ---------------------------------------------- | ------------------------------ |
| **minimal**            | Cost tracking only                             | Experimenting                  |
| **standard** (interactive default) | + session quality checks                       | Day-to-day work                |
| **strict** (always-on default)      | + safety hooks from hermits                    | Always-on, production-adjacent |

You usually don't set this. With nothing configured, an always-on launch (tmux or Docker) resolves **strict** and an interactive one **standard**, so a managed hermit gets the safety hooks without being asked. The launch output's `Hook profile:` line tells you what was resolved and where it came from.

To override, edit `config.json` directly:

```json
"env": { "AGENT_HOOK_PROFILE": "standard" }
```

`/hermit-settings env` deliberately refuses this key: the profile is resolved at boot, and an ambient value from your shell outranks whatever is in `config.json`.

The value is process-scoped: it reaches the managed session through the tmux env file (Docker included), and is never written to `.claude/settings.local.json`. A `claude` you launch by hand in the same project is unaffected by it.

---

## Safety Rails

Hermit seeds native Claude Code permission rules. Standard (the `/hatch` default) hard-blocks `rm -rf`, `chmod 777`, casual credential dumps and more in `permissions.deny`, in every permission mode, `bypassPermissions` included. For risky-but-legitimate operations (`ssh`, `docker`, `kubectl`, a push to main) and for the agent's own settings it opens no prompt: [who asked decides](security.md#host-commands). By default operators may, and a force push, `git reset --hard` and `npm publish` stay on the host until the lab names someone. Hardened refuses all of these to everyone.

See [Security](security.md) for the full rule list and defense-in-depth model.

---

## Permissions

The init wizard adds the required permissions to `.claude/settings.json` automatically, including a `Bash(bun */scripts/*.ts*)` entry per hermit script. A representative subset:

```json
{
  "permissions": {
    "allow": [
      "Bash(git diff:*)",
      "Bash(git status:*)",
      "Bash(git log:*)",
      "Bash(bun */scripts/cost-tracker.ts*)",
      "Bash(bash -c 'AGENT_DIR=\".hermit\"*)"
    ]
  }
}
```

Or just ask Hermit: "What permissions do you need?" It'll tell you exactly what to add.

---

## Skills at a Glance

Most common actions auto-trigger from natural language. Slash commands (`/hermitd:*`) are the precision fallback for when auto-triggers don't fire.

| Category       | Skills                                                             |
| -------------- | ------------------------------------------------------------------ |
| **Tasks**      | `resident-start`, `task`, `job`                 |
| **Status**     | `brief`                                                            |
| **Monitoring** | `watch`, `heartbeat`                                               |
| **Proactive offers** | `make-me-proactive` |
| **Learning**   | `proposal-create`, `reflect`, `dream`      |
| **Config**     | `hermit-settings`, `hatch`; `hermit-update`, `hermit-restart`, `hermit-doctor --fix`, `hermit-audit`, `hermit-evolve`, `import-agent` (typed only) |
| **Docker**     | `docker-customize`; `docker-setup`, `docker-security` (type the last two; they never auto-trigger) |
| **Channels**   | `channel-responder`, `voice-notes`                                 |
| **Summaries**  | `hermit-doctor` (`health`, `trends`), `weekly-review`              |
