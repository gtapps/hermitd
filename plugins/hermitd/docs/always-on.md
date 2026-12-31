# Always-On Setup

Docker is the guided way to run your hermit autonomously, and the rest of this page is that workflow. It is not the only one: tmux runs the same hermit with the same heartbeat, monitors, and channels, and which one fits depends on the machine more than on the hermit. See [Always-On Operations](always-on-ops.md) for the tmux setup and the lifecycle internals both share, and [Security](security.md) for hardening.

---

## Docker vs tmux

Both run your hermit unattended between tasks with heartbeat, monitors, and channels live. Docker adds config isolation, a reproducible environment, and kernel-enforced hardening, and it is what `/docker-setup` walks you through. tmux skips the image build and reaches host services natively. The tmux setup lives in [Always-On Operations](always-on-ops.md); the rest of this page is the Docker workflow.

| Dimension        | Docker                                                        | tmux                                                        |
| ---------------- | ------------------------------------------------------------- | ---------------------------------------------------------- |
| Isolation        | Container sees only what you mount                            | Full host access as your user                              |
| Crash recovery   | Container restarts itself (`restart: unless-stopped`) as long as Docker is running | Watchdog scheduler auto-installed on first tmux boot (systemd timer / LaunchAgent); restarts dead sessions |
| Environment      | Pinned, reproducible image (Node, Bun, project packages)      | Whatever is installed on the host                          |
| Host services    | Reach localhost DBs/dev servers via mounts or `network_mode`  | Native, no networking setup                                |
| Hardening        | Opt-in `/docker-security` overlay (LAN containment, sysctls)  | Deny patterns and hooks only                               |
| Setup cost       | Image build on first `up` (slower first run)                  | `hermitd start`, no build                               |

Isolation is a spectrum rather than a Docker-or-nothing choice, and Claude Code's own [sandbox environments](https://code.claude.com/docs/en/sandbox-environments) page compares the options — the bash sandbox, the sandbox runtime, containers, VMs. A boundary is required for `bypassPermissions` and is defense in depth under the default `auto` mode.

**Choose Docker when** the hermit runs on a shared or long-lived host, you want it to survive reboots unattended, or you want the container to only see the project you mount.

**Choose tmux when** you're on a trusted single-user box, Docker isn't available, or you need the hermit to reach host services with no networking setup.

**Either way, "always-on" is bounded by the machine.** Sleep pauses everything, on both paths. Logout depends on the host: a Linux system Docker daemon keeps running, while Docker Desktop, systemd *user* timers, and macOS LaunchAgents stop with your session — on Linux, `loginctl enable-linger` is what keeps a user timer alive across a reboot before anyone logs in. A hermit that has to be up at 4am belongs on a machine that is up at 4am.

Either way, the first launch needs one attended step to clear the trust gate, then subsequent boots are headless. On Docker the default `auto` mode (classifier-reviewed autonomy) requires the same one-time Screen 2 acknowledgement as `bypassPermissions`; both persist in the named volume after you click through once. If your workload cannot tolerate routine action-level confirmations, opt into `bypassPermissions` via `/hermit-settings permissions`. [Ask rules still prompt](security.md#seeded-permission-rules) in that mode; the Hardened tier blocks those commands instead.

---

## Prerequisites

| Requirement              | For          | Notes                                          |
| ------------------------ | ------------ | ---------------------------------------------- |
| **Docker**               | Container    | `docker compose` v2.17 or newer (Docker Desktop or modern Docker Engine), see [Install Docker Compose](https://docs.docker.com/compose/install/) |
| **Node.js 22+**          | Hooks        | Inside the container — handled by the Dockerfile |
| **Bun**                  | Plugins      | Inside the container — always included          |
| **Claude Code v2.1.354+** | Channels, sandbox | Minimum supported version |

---

## Setup

For guided setup, send a coding assistant on the host this prompt.

```text
Help me run my agent in Docker using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/always-on.md. Ask which project folder to use and which sign-in, channels and host services I need. Check Docker Compose, hatch state and any running agent first. Explain any downtime before switching from tmux. Preserve my container customizations. Walk me through the wizard and leave credentials and approval of Docker inputs to me. Check the running service and help me test a reply through my chosen interface.
```

After `/hermitd:hatch`, type the following command in Claude Code.

```
/hermitd:docker-setup
```

**Already running this hermit in tmux on this box?** Stop it first with `hermitd stop`. Both instances share the same `.hermit/` state dir, so the container's entrypoint refuses to boot beside a live host instance and goes inert instead. The wizard checks for this before it builds anything and will tell you to stop the host hermit.

The resident launch overlay carries `pause-gate`, `ask-gate`, `worktree-gate`, `permission-denied-notify` and `prompt-waiting-notify` instead of the plugin manifest. It is read at launch only; `hermitd update` restarts the resident, which applies migrations when it starts and then restarts once more when quiet to load the rewritten overlay. Resume keeps the conversation only when the resident prompt is unchanged.

The wizard scans your project for dependencies, asks about auth, and generates four hermit-namespaced files (so they don't clash with your own Docker setup):

| File                          | Purpose                                               |
| ----------------------------- | ----------------------------------------------------- |
| `Dockerfile.hermit`           | Ubuntu 26.04, Node 26, Bun, Claude Code, managed browser unless disabled, project packages, host UID matching |
| `docker-entrypoint.hermit.sh` | Onboarding bypass, workspace trust seed, channel MCP enable, permission patch, channel symlinks, graceful SIGTERM handling, PID 1 keepalive |
| `docker-compose.hermit.yml`   | Named volume, bind mounts, env vars, healthcheck, restart policy, kernel-enforced hardening (`no-new-privileges`, `cap_drop: ALL`, `pids_limit`) |
| `.env`                        | Auth token (appended if file already exists)           |

New and existing Docker hermits get the managed browser by default through hatch or upgrade, unless `browser.enabled` is false. The image grows by about 1.4 GB. The browser profile uses the existing `claude-config` named volume, keeping it on a Linux filesystem on Linux, WSL2 and macOS hosts. Full parallel use needs 4 GiB; see [Browser Tasks](how-to-use.md#browser-tasks).

### Customizing the container

`Dockerfile.hermit` and `docker-compose.hermit.yml` start with `Generated by hermitd <version>` and name the four operator surfaces below. Every host `up`, `restart` and `update` regenerates them from config before validation and building. Hand edits to generated files are overwritten. Files without the header stay untouched until `/hermitd:docker-customize "Convert"` completes. A newer version line alone keeps the approved files and prints a warning. If generated content also changed, update the host core before starting or restarting.

Turn `browser.enabled` on or off through `/hermitd:hermit-settings`, then rebuild with `hermitd restart --build` or `hermitd update`. The plugin starts the display on demand when `/etc/hermit/managed-browser` contains `display=plugin`; a bare marker requires a rebuild. An operator-installed browser is preserved by the conversion procedure's browser-default migration.

| Need | Operator surface | Apply on the host |
| ---- | ---------------- | ----------------- |
| apt packages | `docker.packages` in `.hermit/config.json`, editable through `/hermitd:hermit-settings docker` | `hermitd restart --build` |
| root or toolchain installs | `docker-build.hermit-local.sh`, run as root after Claude Code and Bun install | `hermitd restart --build` |
| boot-time shell work | `docker-entrypoint.hermit-local.sh`, sourced as claude in `pre-boot` and `pre-launch` phases | `hermitd restart` |
| volumes, ports and env | `docker-compose.override.yml` | `hermitd restart` |

The plugin never writes the three operator files. Compose uses the base, then `docker-compose.security.yml` if present, then `docker-compose.override.yml` if present. The operator override wins, including over the security overlay; use `!override` or `!reset` when replacing or removing inherited entries. API keys must be in `.env`; an export only in the host shell is not forwarded.

The hermit routes this through `/hermitd:docker-customize` when asked in chat.

The wizard also checks `.claude/settings.json` permissions to detect tools your project needs in the container.

---

## First Run

```bash
hermitd start
```

This builds the image, starts the container, and prints the tmux attach command.

`hermitd-start` seeds workspace trust for the project before launching Claude Code, including the first boot. The trust state persists in the `claude-config` named volume. If the seed warns that it could not read or write that state, use the printed attach command to accept trust manually, then detach with Ctrl+B, D. `hermit-doctor` checks the trust configuration with `overlay-hooks`.

> **First run is slower** — the named volume starts empty, so the entrypoint runs onboarding bypass and installs channel plugins. Subsequent restarts are fast.

---

## Advanced Hardening (opt-in)

To enable optional hardening, open the wizard from a host terminal once the container is running:

```
hermitd setup docker-security
```

The wizard saves opt-in toggles under `docker.security` in `config.json`. Host lifecycle commands render `docker-compose.security.yml` from those settings and start the container from approved copies.

| Toggle | What it adds | Honest limitation |
| --- | --- | --- |
| LAN containment + DNS policy | nftables firewall and dnsmasq sidecar. Enforce mode restricts outbound connections to addresses resolved by allowlisted names and explicit carve-outs. | Log-only mode leaves public egress open. |
| Resource bounds + sysctls | `mem_limit`, `cpus`, ICMP-redirect / source-route hardening | Network sysctls auto-skip when `network_mode: host` |
| Plugin install audit log | One JSONL line per boot-time `claude plugin install` to `state/plugin-installs.jsonl` | Post-boot installs run via tmux are not captured |

The wizard is fleet-aware: it scans installed sibling plugins whose names contain `hermit` for a `## Docker network requirements` section and offers their domains and LAN suggestions for per-entry confirmation. The LAN containment toggle is **hard-skipped** when `docker.network_mode: "host"` because host mode and bridge-based netns sharing are mutually exclusive.

To disable a toggle, rerun `hermitd setup docker-security` and answer No for that toggle. You can also turn it off under `docker.security` in `config.json`, then run `hermitd restart` from the host terminal. See [Docker Security](docker-security.md#reversal).

---

## Fleet mesh (opt-in)

Fleet mesh lets Docker hermits on the same host discover and message each other with Claude Code's native `ListAgents` and `SendMessage` tools. Each hermit appears in `ListAgents` under its configured `agent_name`.

Create the shared volumes and PID namespace holder once on the host:

```bash
docker volume create hermit-fleet-sessions
docker volume create hermit-fleet-socks
docker run -d --name hermit-fleet-pidns --restart unless-stopped --init alpine sleep infinity
```

Set `docker.fleet_mesh` to `true` in each hermit's `.hermit/config.json`, re-run `/docker-setup`, then apply the rendered files:

```bash
hermitd update
```

Every hermit in the mesh must run as the **same host UID**. The shared socket directory is `0700` and the shared `sessions/` volume is owned by whichever hermit mounted it first, so a hermit started by a different host user cannot read either: Claude Code silently falls back to `/tmp` for its inbox socket and the hermit stays invisible to its peers, with only a `[hermit] Cannot secure socket directory` line in `hermitd-docker logs` to say so. Compose reads the UID from `${UID:-1000}` in the launching shell.

The generated Compose file uses `pid: "container:hermit-fleet-pidns"` so peer registry filenames use unique PIDs without exposing host processes. The holder is a hard dependency: if it is removed or recreated, every mesh hermit must be recreated too (`hermitd-docker update`), since a container cannot rejoin a namespace that went away. As a manual alternative, replace that line with `pid: host`. Host PID mode removes the holder dependency, but every hermit can then see and signal every process on the host, not only other hermits.

---

## Managing Your Hermit

| Action    | Command                                                       |
| --------- | ------------------------------------------------------------- |
| Start     | `hermitd start`                    |
| Stop      | `hermitd stop`                  |
| Force stop| `hermitd stop --force`          |
| Attach    | `hermitd attach`                |
| Agents    | `hermitd agents`                |
| Shell     | `hermitd docker bash`                  |
| Logs      | `hermitd docker logs -f`               |
| Restart   | `hermitd restart`               |
| Status    | `hermitd status`                       |
| Audit     | `hermitd audit` ([Audit an agent](always-on-ops.md#9-audit-an-agent)) |

On Docker and tmux projects, `hermitd up` is an alias for `hermitd start`, and `hermitd down` is an alias for `hermitd stop`.

`hermitd start` starts the container and prints the attach command.
`hermitd attach` connects to the agent's tmux session. Detach with Ctrl+B, D.
`hermitd stop` sends a graceful session close before stopping. Use `--force` to skip.
`hermitd docker bash` opens a shell inside the container. Use `hermitd docker bash -c "cmd"` for one-off commands.

---

## Account and sign-in

**Which account.** Anthropic's [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page says which terms cover each plan and which uses each sign-in method is for. Free, Pro, Max and Ultra plans fall under the Consumer Terms. Team, Enterprise, Claude API keys and cloud providers (Amazon Bedrock, Google Cloud, Microsoft Foundry) fall under the Commercial Terms. Read that page before running an agent for a company or for other people, and ask [Anthropic sales](https://www.anthropic.com/contact-sales) when your case is unclear.

**Which sign-in.** Set by [`auth_mode`](config-reference.md) or your environment:

| Sign-in | Remote Control | claude.ai connectors | Chrome | Renewal | Billing |
| --- | --- | --- | --- | --- | --- |
| `login` (`claude /login`) | Yes | Yes | Yes | About every 30 days, from chat | Plan usage |
| `token` (`claude setup-token`) | No | No | No | About yearly, from chat | Plan usage |
| API key or cloud provider | No | No | No | None here; you manage the key | Per token |

See [Authentication](https://code.claude.com/docs/en/authentication) for how each method works and which one wins when several are present. An `ANTHROPIC_API_KEY` in `.env` takes precedence over a sign-in and moves the agent to per-token billing. To call the API from your own skills while the agent stays on its plan, see the [FAQ](faq.md#can-i-use-an-api-key-instead-of-a-subscription).

**OAuth login:** After the container starts for the first time, run `claude /login` inside it:

```bash
hermitd docker login
```

This opens a browser URL for OAuth. Complete the login and credentials are saved to the container's named volume — they persist across restarts. The entrypoint waits for credentials on first boot, then starts automatically.

**API key:** For pay-per-token billing, set `ANTHROPIC_API_KEY` in `.env` instead. No container login needed.

The docker-setup wizard walks you through the right auth method and ensures `.env` is gitignored.

---

## MCP servers

See the [access model](access-model.md#connections) for connection ownership and revocation. To add a server or a plugin, [ask the agent in chat](security.md#tools-from-chat), and [sign it in](access-model.md#tool-sign-in) there too. The rest of this section is about the servers in `.mcp.json`.

**In an agent's own folder** (`backup.folder` is `agent`), a server added from chat is saved in `.mcp.json`, and setup writes `enableAllProjectMcpServers: true` in `.claude/settings.json`, so every server there starts. Both files are saved in Git with the agent. This also covers a server that someone pushes to the agent's repository, so give write access only to people who may add one. Set it to `false` to approve each server yourself: the agent then saves the ones it adds outside `.mcp.json`, on this machine only.

**In a folder that is also a project,** nothing is approved for you. To enroll a server, add its name to `enabledMcpjsonServers` in the project's `.claude/settings.json`, preserving the file's other settings:

```json
{
  "enabledMcpjsonServers": ["my-server"]
}
```

A server in `.mcp.json` loads only when approved through native settings, in Docker too. A server listed in `disabledMcpjsonServers` stays off, whatever approves it. **One that is neither approved nor listed there stops the next start:** Claude Code asks about it in the terminal ("New MCP server found") and the agent answers no chat until someone does, while `hermitd-start` reports a normal start. To revoke enrollment at the next restart, remove its name from the approval list (and turn off blanket approval if enabled), or add it to `disabledMcpjsonServers` in the same file. Approval in other native settings scopes must also be removed. Toggling a server off in `/mcp` records the change in the config volume's `.claude.json`, which the harness does not consult for `.mcp.json` approval, so a server left listed in settings comes back on the next boot.

A hermit using `auth_mode: login` loads every connector on the operator's claude.ai account by default. Account connectors are added and authorized on claude.ai, not in the agent, and each one reaches every chat the agent serves; for an agent shared with other people, sign it in with a dedicated account that holds only the connectors they should reach. To turn them all off for this project, add this setting to the same `.claude/settings.json` file:

```json
{
  "disableClaudeAiConnectors": true
}
```

Hermits using `setup-token` fetch no claude.ai connectors. See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp) for native server and connector settings.

---

## Channels

`/hermitd:channel-setup` lists existing channels and **Add another channel**, with Discord, Telegram and Other choices. Other guides a conforming plugin through confirmation, installation, gated `channel-register`, and plugin-owned credentials and admission. On tmux or interactive installs, follow the linked [Claude Code approval step](https://code.claude.com/docs/en/channels#enterprise-controls); on Docker, confirm the boot entry and run the wizard’s `--build` start or restart command in your own terminal. The selected-channel reply check and access report also cover custom plugins.

Official channel tokens live in `.claude.local/channels/<name>/.env` (project-local scope). `hermitd-start` derives `DISCORD_STATE_DIR` / `TELEGRAM_STATE_DIR` from `channels.<name>.state_dir` in config.json (relative paths resolved against project root); on a bare-host boot, an omitted value defaults to `.claude.local/channels/<name>`. It writes the derived paths into the resident launch overlay and shell env so MCP servers can find them.

<a id="channels-in-docker"></a>

### Docker

The Docker setup wizard handles credentials and pairing during first run. For changes later, run `hermitd setup channel-setup` from the host. After the credential stage, run the requested `hermitd start` or `hermitd restart` in your own terminal and respond to any approval diff there. The wizard checks that the container is running, then continues with access.

Compose bind-mounts `.claude.local/channels/<channel>/` into the matching folder under `~/.claude/channels/` inside the container. The folder uses the configured channel key, and its contents persist across restarts.

### Local / tmux

On a first install with a channel selected at hatch, type `/hermitd:channel-setup start` after reloading plugins. The wizard installs the channel plugin, guides credential entry, starts the agent, and continues with pairing. If you defer the credential, the agent still starts. To start without chat, run `hermitd start`.

To add or re-enable a channel for a running agent, type `/hermitd:channel-setup`. In a separate host session, choose **Restart now** to activate the channel and continue pairing in the same run, or **Later** to keep the agent running and defer pairing. Restart resumes the conversation.

In the host agent’s own managed Claude app session, you can add its first channel. The wizard requests a restart after saving the credential. When the agent returns, type `/hermitd:channel-setup` again in the app. On Discord and Telegram, first send the bot a DM for a pairing code. The wizard asks who runs the agent and what its home channel is. Change either later with `/hermitd:hermit-settings channels`.

Channel setup requires [Bun](https://bun.sh). For built-in channels, private token entry uses `.claude.local/channels/<channel>/.env`. Pasted tokens enter conversation history. Other follows the plugin’s runtime credential location.

---

## Pausing the Hermit

```bash
hermitd stop   # graceful close + stop
# ... do your thing ...
hermitd start     # hermit recovers and resumes
```

`down` waits for a graceful execution boundary before stopping (see [Graceful Shutdown](#graceful-shutdown) below for the exact sequence). On `up`, the resident reads execution state and open task records.

To queue work for the hermit to pick up next, use `/hermitd:proposal-create` followed by `/hermitd:task-decide <id> yes` or `task answer <id> --local --reply yes` from the terminal ([when it prompts](task-records.md#proposals-and-durable-questions)). From chat use `task answer <id> --chat <key> --user <sender-id> --reply yes`. In bypass mode the operator types `/hermitd:task-decide <id> yes` to answer from the terminal. Consent makes the existing proposal task runnable. A close or cancel returns the next runnable record; heartbeat nudges work left queued.

---

## Outside alarm

To hear when the machine or its watchdog stops, have another machine watch for missing calls.

1. Create a check outside the machine that expects a GET about every five minutes. Set it to warn once a call is 15 minutes late, which allows for missed ticks, short restarts and a quick look at a screen in the agent's terminal. Choose who gets the warning.
2. On the host, put the HTTPS address in the project’s `.env` as `ALARM_URL`. Keep it out of chat. In `.hermit/config.json`, set `watchdog.ping_url_env` to `"ALARM_URL"` and ensure `watchdog.enabled` is true. In Docker, allow the destination through any network restrictions.
3. After the next tick, check `hermitd doctor` for `configured last=ok` and confirm receipt outside. The last result belongs to the variable name and may predate an address change. A failed call retries on the next eligible tick. Remove the setting to turn it off.

The watchdog sends an empty GET without following redirects. HTTP works only on loopback, which is inside the container for Docker. Busy, paused, stuck and usage-limited sessions can still call, and so can one waiting on a permission prompt. When Claude Code reports that any other question or screen is open in the agent's terminal, the calls stop until it closes, because chat messages wait behind it. That includes one a person left open, such as `/config`. `hermitd doctor` then shows `last=dialog_open`. A known sign-out also stops the calls, but an idle login can expire unnoticed until a turn fails. Pause the outside check before a planned stop or long update. A broken network or receiver can also cause a warning.

## Quick Status

```bash
hermitd status
```

No tokens burned. Prints transport, execution and its age in seconds, open and waiting task counts, and the task in progress (the first runnable one, else one a worker or helper runs):

```
NAME       RUNTIME  TRANSPORT  EXECUTION  AGE  OPEN  WAITING  WORKING ON
myproject  docker   up         idle       10   1     0        Add input validation
```

Use `hermitd attach` to connect, `hermitd status --json` for one JSON document, and `hermitd list` for all registered or discovered agents. A running sidecar without the `hermit` service reports transport `down`; a failed Docker inspection reports `unknown`. The JSON also carries `docker_inputs`, the Docker inputs as the last host lifecycle command left them: `approval_required`, `approved_not_deployed`, `deployed`, or null on a host agent or before any approval. `deployed` means the approved file set started, not that the image was rebuilt; read it with `transport`. `evolve_stamp` is the core version that hatch or the last upgrade recorded, not proof that an upgrade finished.

### For terminal tools

A tool that keeps a live view of each agent, such as one terminal pane per agent, uses two supported commands and never reads `.hermit/` files or Docker labels:

- `hermitd list --json` finds agents. These row fields are stable: `name`, `project_dir`, `state`, `agent_name`, `runtime`, `transport`, `execution`, `working_on`, `open`, `waiting` and `cost`. Changes are additive only: new fields and new values (for example of `transport` or `execution`) may appear, and listed fields keep their name, type and meaning. A row whose `state` is not `present` carries, of these, only `name`, `state`, `project_dir` and `transport`, plus `execution` unless `state` is `error`. Other fields, and `hermitd status --json`, carry no such promise.
- Present rows and `hermitd status --json` include a per-agent `cost` object. In the agent’s `timezone`, `last_7_days_usd` covers today and the previous six calendar dates and `month_to_date_usd` covers the current calendar month so far. These are unrounded estimates from the local cost index. A period without recorded spend is zero. Treat `cost: null` as unknown, including when the index is missing, incompatible, malformed, keyed to another timezone or out of sync with the log size, or the log is unavailable. Discovery never scans the log or rebuilds the index. External tools can group and sum agents by reporting timezone.
- `hermitd attach <name> --ignore-size` attaches read-write without resizing the window for other clients, so an operator attached from a real terminal keeps their size. It needs tmux 3.2 or newer where the session runs. On a Docker agent, the attach ends its own client inside the container about a second after the host side exits, even when the terminal is killed; other clients are untouched.

---

## Graceful Shutdown

For complete removal rather than a graceful stop, see [How do I uninstall an agent?](faq.md#how-do-i-uninstall-an-agent).

The entrypoint traps SIGTERM and runs `hermitd-run graceful-shutdown` within its 30-second timeout: it waits until `state/execution.json` is no longer `in_flight`, queues the configured `shutdown_skill`, if any, for the core mod, and waits for the turn that skill started to settle. A skill that fails or is skipped still lets the shutdown proceed. `hermitd-docker down` runs the same verb with a 60-second timeout before removing the container, and the SIGTERM that follows finds that operation instead of running the skill again.

## Context clear

The watchdog queues a context clear for the core mod at a safe execution boundary when the operator has been quiet for an hour, the context is a day old, or policy changed. The token floor applies, and the reset is recorded only once the clear has happened. Records never close because time passed.

## Crash Recovery

Container restarts trigger recovery automatically:

1. Entrypoint re-seeds onboarding bypass and channel symlinks
2. `hermitd-start` launches tmux with Claude Code
3. The resident reads execution state and open task records
4. Hermit offers to resume where it left off

`restart: unless-stopped` handles crashes and host reboots. Session state is on disk via the project bind mount, config state persists in the `claude-config` named volume — nothing is lost.

---

## Cost Management

**Spend caps:** set daily, weekly, and monthly USD caps in the `budget` block of `.hermit/config.json`, through `/hermitd:hermit-settings`. They cover the whole installation, not one session: every session's Stop in the folder counts toward them, background helpers included. A cap warns once at 80%; at 100% it writes a breach alert, or pauses the resident until the window resets, depending on `budget.action`. Ships inert, so nothing is capped until you set one. See [Budget](config-reference.md#budget).

**Token optimization** (managed in `config.json` `env`):

| Setting                            | Value   | Effect                           |
| ---------------------------------- | ------- | -------------------------------- |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES` | `1` | Skips subagent spinner-label requests |

Adjust with `/hermit-settings env`.

Reasoning cost follows `effort` (session, delegation, per routine and heartbeat), not a token cap; see the [Config Reference](config-reference.md).

---

## Gotchas

| Issue | Fix |
| --- | --- |
| Ubuntu 26.04 default user conflicts at UID 1000 | `userdel -r ubuntu` before `useradd` — handled by Dockerfile |
| Volume paths must match host | `${PWD}:${PWD}`, not `/app` or `/project` |
| OAuth credentials expired | Re-run `hermitd docker login` and restart with `hermitd-docker restart` |
| Entrypoint exits after tmux spawns | Entrypoint polls `tmux has-session` to keep PID 1 alive. SIGTERM trap handles graceful close. |
| `.local` mDNS hostnames don't resolve | Use IP addresses in service URLs, even with `network_mode: host` |
| Workspace trust prompt on first run | Attach once, press Enter, detach |
| `permission_mode` shows `bypassPermissions` or `auto` causing unexpected pauses in fully unattended ops | Change via `/hermit-settings permissions`: use `bypassPermissions` for the fewest prompts in unattended Docker ([ask rules still prompt](security.md#seeded-permission-rules)), `auto` for classifier-reviewed autonomy |
| Windows paths break config | Must run from WSL2 — clone inside WSL2 (`/home/you/project`) |
| Docker not available | Channels still work — see [Always-On Operations](always-on-ops.md) for bare tmux |

---

## Moving to a new host

See [How do I move my agent to another machine?](faq.md#how-do-i-move-my-agent-to-another-machine) for the base steps. A [backup file](backup.md#one-file-with-everything) also brings the memory out of the volume, and its restore prints the Docker steps. From a clone, handle these Docker-specific additions:

1. **Stop the container before leaving the source:** `hermitd stop`
2. **Auth credentials are in the named volume** (`claude-config`) — they do not migrate with the project. Re-authenticate on the destination with `hermitd-docker login` after the container is up
3. **Rebuild the image on the destination:** run `/hermitd:docker-setup` (or bring up the existing compose file if the host environment is identical)

The named volume is the main Docker-specific gotcha — it holds OAuth credentials and Claude Code's internal config. There's no way to transfer it cleanly across hosts. Plan to re-authenticate on the destination.


### Browser on tmux hosts

The managed browser defaults on here too. Hatch starts its download in the background; existing hermits download on first use. Run `hermitd run browser-host` in the terminal for missing packages, libraries or the AppArmor sandbox prerequisite. On Linux/WSL2 always-on tmux hermits, boot starts a separate `browser-<resident>` tmux session with Xvnc and openbox once packages exist. Each hermit owns its display, socket and project-local profile; a watchdog restart leaves takeover running. Shutdown closes without installing anything and preserves queued waits for the next boot.

Interactive hosts have anonymous public browsing but no takeover display. macOS uses Claude in Chrome for signed-in work. See [host setup](../skills/browser/host-setup.md).
