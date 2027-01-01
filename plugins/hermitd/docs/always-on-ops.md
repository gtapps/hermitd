# Always-On Operations (Non-Docker)

tmux-based setup for running your hermit without Docker, plus the lifecycle reference that applies to all always-on modes. For Docker setup, see [Always-On Setup](always-on.md).

---

## Prerequisites

| Requirement              | For          | Notes                                      |
| ------------------------ | ------------ | ------------------------------------------ |
| **tmux**                 | Boot scripts | `brew install tmux` / `apt install tmux` — see [Installing tmux](https://github.com/tmux/tmux/wiki/Installing) for other platforms |
| **Bun 1.5.0+**           | Hooks, scripts | Every hook and helper script runs on Bun |
| **Claude Code v2.1.354+** | Channels, sandbox | Minimum supported version |

Without tmux, `hermitd start` runs in the current terminal and closing it stops the agent. Install tmux, close the running session and start again. Channels are optional. To choose an account and sign-in method, see [Account and sign-in](always-on.md#account-and-sign-in).

---

## 1. Starting a Persistent Session

For guided setup, send a coding assistant on the host this prompt.

```text
Help me start an always-on tmux agent using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/always-on-ops.md. Ask which folder and channels to use and whether the agent must survive logout or reboot. Check prerequisites, hatch state and existing sessions first. If Docker already runs this agent, explain the switch before stopping it. Guide me through sign-in and trust prompts privately. Check hermitd status and the watchdog schedule, then help me verify a reply.
```

After hatch, start the agent from a host terminal.

```bash
cd /path/to/your/project
hermitd start
```

This reads `config.json`, starts a tmux session with your configured channels and permissions, and auto-runs `/hermitd:resident-start`. To stop:

```bash
hermitd stop        # graceful resident shutdown
hermitd stop --force # immediate kill
```

The trusted-controller `!release` chat command hands human browser control back without dropping the task claim.

To pause/resume the running session without stopping it (also triggerable from a channel via the `!pause`/`!resume`/`!snooze <dur>` message commands):

```bash
hermitd pause on|off|snooze <dur>|status
```

For a Docker agent, run `hermitd start` before using `hermitd pause`.

**Config options:** If `remote: true`, adds `--remote-control` and names the session after `agent_name`. If `remote: false`, the agent and its local helpers cannot connect to Remote Control, and boot writes `isolatePeerMachines: true`, so cross-machine peer messages require operator approval. If `model` is set, passes it to Claude Code.

**Restarting dead sessions.** The first tmux always-on boot (`hermitd-start`) registers the watchdog scheduler on a 5-minute schedule (systemd user timer on Linux/WSL2, LaunchAgent on macOS, a cron line printed as fallback). That tick restarts dead sessions, nudges wedged ones, and keeps long-running context compacted. A boot that cannot write the resident launch overlay refuses to start; the watchdog keeps retrying until the cause is cleared. The same goes for a Claude Code that exits right after an unattended start, once an earlier start has registered the watchdog (on a new host whose first start fails, run `hermitd start` again yourself): the start exits with an error, each tick tries again, and the operator is told once that the agent could not be started. `hermitd start` in a terminal then runs Claude Code in the foreground so you see why; the watchdog leaves that session alone and takes over again when it ends. If the agent replied shortly before you quit, that can take about 15 minutes and may send a message that a process may still be running. It does not take over if you close the terminal window instead of quitting, if another foreground session was already on record, or if another start keeps waiting for an answer for over a minute as the session ends. Run `hermitd start` again then. The overlay carries `pause-gate`, `ask-gate`, `worktree-gate`, and `permission-denied-notify` instead of plugin-manifest entries and is read at launch only. The first registration also sets `watchdog.enabled: true` in `config.json`; a repair re-run of install leaves that setting as you have it. Opt out with `hermitd watchdog uninstall`: it removes the timer and sets both flags off. Setting `watchdog.scheduler_enabled: false` by hand only stops future boots from re-registering; an already-installed timer keeps ticking. On Linux add `loginctl enable-linger` if the hermit has to come back after a reboot before anyone logs in. Docker hermits need none of this: the entrypoint runs the same watchdog on its own cycle, and the container restart policy handles a dead session.

### Which Claude profile an agent uses

`hermitd start` runs a host agent on the Claude profile of the shell you start it from: the `CLAUDE_CONFIG_DIR` set there, or Claude's default folder. From then on `hermitd restart`, `hermitd update`, `hermitd doctor`, backups, sign-in renewal and the watchdog use that profile, whatever your shell uses. An agent with no session recorded yet uses the shell's. A `CLAUDE_CONFIG_DIR` in the project's own `.env` still applies to an agent on the default folder.

A restart or an update never moves an agent to your shell's profile. To move one on purpose, stop it, then start it from a shell with the other profile:

```bash
hermitd stop
CLAUDE_CONFIG_DIR=~/.claude-work hermitd start
```

The `hermitd` command itself, and the agent names it knows, still come from your shell's profile. If hermitd isn't installed there, the command stops with an error before it reaches the agent.

### Manual tmux (alternative)

```bash
tmux new-session -d -s hermit
tmux -u attach -t hermit
cd /path/to/your/project
claude --permission-mode auto
```

> **Why `--permission-mode auto`?** The default `auto` mode lets a classifier review each action before it runs — safer than `bypassPermissions`, more reviewed than `acceptEdits`. Deny patterns and hooks provide an additional safety layer. **Run `claude` interactively once first** to accept the workspace trust prompt — without this, the agent hangs in tmux.
>
> For fully unattended containers/VMs where any pause would stall the agent, set `permission_mode: "bypassPermissions"` in `config.json`. `hermitd-start` maps this to `--dangerously-skip-permissions`. [Ask rules still prompt](security.md#seeded-permission-rules) in that mode. Outside a container it first needs a person to [accept it once](security.md#bypass-mode-on-a-host) at a terminal. See [Always-On Setup](always-on.md) for the Docker workflow and [Permission Modes](https://code.claude.com/docs/en/permission-modes).

### Remote access

[Remote control](https://code.claude.com/docs/en/remote-control) connects from any browser or phone. Enable via config (`/hermit-settings remote`) or `--remote-control`. Connect at [claude.ai/code](https://claude.ai/code). While `remote` is off, `/remote-control` is refused in an agent started with `hermitd start` and in its local helpers: turn the setting on and run `hermitd restart`. A session you open yourself with `claude`, as above, does not read `remote` and follows your own Claude Code settings.

To start independent worktree sessions instead, use the [operator-only spawn gate](remote-endpoint.md#operator-only-spawn-gate).

---

## 2. Always-On Lifecycle

The resident process stays available while individual task records track commitments. Heartbeat, monitors and channels continue between assignments.

### Task flow

1. `hermitd-start` launches Claude Code in tmux and invokes `resident-start` for boot recovery and readiness, without selecting a task.
2. An assignment opens a record when `TASKS.md` policy calls for one. Progress, waiting reasons and lessons are written through `task.ts`.
3. A result stays open and unconfirmed until a check passes, a named person confirms it, or the requester clearly accepts it in any wording or language. A named approver confirms in their own words. Explicit cancellation closes it without claiming success. Check closure is prompt-free only under auto permission mode; on default mode each run raises the normal permission prompt.
4. Close or cancel returns the next runnable resident record. Continue that work in the same turn.
5. `hermitd-stop` shuts down the resident process. Open commitments remain records for the next boot.

Quiet hours and midnight never complete work. A task with a waiting reason remains open until its state changes, without parking the whole resident.

### Context clears

`context_hygiene.clear` defaults to an hour of operator quiet, a maximum context age of 24 hours, and a floor of 20,000 compactible tokens. A policy change is another trigger. The watchdog queues `/clear` for the core mod only after the execution boundary is safe, and the mod runs it once the session is idle. No model wake is needed and native monitors keep running. See [context hygiene](config-reference.md#context_hygiene) for fields and guards.

### Background work

Quiet heartbeat polls stay in scripts. An EVALUATE wake handles checklist work and notices; clean results are damped by `heartbeat.clean_recheck_cooldown`. Reflection runs on its own schedule. Brief and weekly review consume task outcomes and requested/observed duty summaries, not frozen archives.

### Heartbeat findings that need you

When a new checklist finding needs a person, the agent opens a task record for it. For an `[ask]` line it also prepares one step and sends the finding, the step and a yes or no choice in one message. A plain reply such as "yes" or "1", in any language, applies the step; preparing it sends, posts, pays and deletes nothing outside the agent. The record closes by itself once the finding stays quiet for two checks, answered or not.

To shape the step, write it into the checklist line, for example `- Unpaid invoices more than 7 days past due: draft a reminder for each [ask]`. A line that names its own next step is followed as written. End a line with `[note]` for the plain alert only, or with `[act]` to let the agent handle it within its existing authority. `tasks.duties_open_records: false` turns the records off. Routines follow the same idea: [Routines that prepare the next step](routine-authoring.md#routines-that-prepare-the-next-step).



### Daily rhythm

If routines are configured (default after init or upgrade):

- **Morning routine** — `brief --morning` at configured time (default: active hours start + 30m): generates a brief, reviews pending proposals, checks priorities. Framing adapts to `always_on` setting.
- **Evening routine** — `brief --evening` at configured time (default: active hours end - 30m): summarizes the day's task outcomes and flags tomorrow's priorities.

Both fire from `/hermitd:hermit-routines`: a native plugin monitor started by the activation skill where available, per-session CronCreate jobs as fallback. Configure with `/hermitd:hermit-settings routines`.

### Idle agency

A runnable record is open, owned by `resident`, and has neither a result nor a waiting reason. When one has waited longer than `tasks.queue_nudge_minutes` (default 30), heartbeat emits a notice with an acknowledgement token. The agent continues the record in that turn. A matching acknowledgement suppresses repeat notices for that record state.

Reflection is not driven by idleness; it runs on the `reflect` schedule under `/hermitd:hermit-routines`.

### Edge cases

- **Crash during work:** records persist. `resident-start` reports open work and the execution observation without prompting to archive it or selecting a new task.
- **Waiting for input:** the record's `waiting_on` remains visible; unrelated resident duties continue.
- **Already running:** `hermitd-start` verifies runtime metadata and reports attach guidance. Missing metadata requires a restart so recovery can establish the correct process identity.
- **Container shutdown:** stopping the process does not confirm or cancel its open records.

---

## Routines

Routines are time-triggered skills managed by `/hermitd:hermit-routines`. One native plugin monitor evaluates enabled schedules outside the session, so skips cost zero model tokens and routines due in the same poll share a wake. If the monitor misses its first tick, `load` registers one per-session CronCreate job per enabled routine. Scheduled work that needs only a GitHub repository can run as a native cloud task instead: see [Cloud scheduled tasks](#cloud-scheduled-tasks).

### Config

Routines live in `config.json` as a `routines` array:

```json
"routines": [
  {"id": "morning", "schedule": "30 8 * * *", "skill": "hermitd:brief --morning", "enabled": true},
  {"id": "evening", "schedule": "30 22 * * *", "skill": "hermitd:brief --evening", "enabled": true},
  {"id": "weekly-deps", "schedule": "0 9 * * 1", "skill": "my-plugin:dependency-audit", "enabled": false}
]
```

- `id`: unique name for dedup and display
- `schedule`: 5-field cron expression (`minute hour dom month dow`), written in `config.timezone`. Monitor mode evaluates it directly in that timezone; the CronCreate fallback converts it to machine-local time at registration (see [Cron schedule rules](config-reference.md#cron-schedule-rules))
- `skill`: full slash-command name (e.g. `hermitd:brief --morning` for plugin skills, `refresh-inventory` for local project skills)
- `model` optionally runs the skill in an isolated subagent at `opus`, `sonnet`, or `haiku`. The subagent returns one status line. Use it for stateless tasks such as URL checks or threshold comparisons. See [Config reference](config-reference.md#routines).
- `effort`: optional, and only with `model`. One of `low`, `medium`, `high`, `xhigh`, `max`. Sets that subagent's effort; omit it to keep the subagent's default. See [config-reference](config-reference.md#routines).
- `enabled`: toggle without removing

Manage with `/hermitd:hermit-settings routines`. Changes take effect immediately — `hermit-settings` auto-runs `/hermitd:hermit-routines load` after writing config. If you edit `config.json` by hand, run `/hermitd:hermit-routines load` to apply.

### How it works

`hermitd-start.ts` queues `/hermitd:hermit-routines load` when launching an always-on agent with routines. The skill runs `routines.ts arm begin` to check both routine scheduling and heartbeat. A `healthy` verdict ends the skill without tool calls to change the registrations.

**Monitor mode.** The activation skill starts a native plugin monitor that runs `routines.ts due` every 60 seconds. It evaluates enabled routines against `state/routine-schedule.json`, applies the pause and execution gates, and emits a single `ROUTINE_DUE [hermit-routine:<id>] ...` line for routines that should wake the session. `hermit-routines run <ids>` stamps each start with `routines.ts precheck`, invokes the skill and records the outcome with `routines.ts finish`.

**CronCreate fallback** applies if the routine monitor misses its first tick. `arm begin` compares enabled routines with the current boot's `state/cron-registry.json`. It keeps current registrations and replaces changed ones or those older than 25 days, ahead of Claude Code's 30-day expiry. Schedules shift from `config.timezone` to machine-local time at registration. Each routine prompt runs `routines.ts precheck`, invokes the skill on `proceed`, then records the outcome with `routines.ts finish`. CronCreate defers due fires until the session is idle.

`/hermitd:hermit-routines load --reset` deletes all routine CronCreates and retries native monitoring within the boot.

`routines.ts precheck` gates every configured routine in both modes. An id removed from `config.json` after its run was sent returns `skip` with reason `unknown_id` and records nothing. An id that was never a routine, such as a mistyped one, returns an `unknown_routine` error with exit code 1. It records `skipped-paused` when paused, and `skipped-auto-paused` when the routine is paused after consecutive failed runs (`state/routine-paused.json`, lifted by `routines.ts resume <id>`); `routines.ts due` applies the same gate in monitor mode before any wake. A routine its own precheck held (`HOLD <code>`) is recorded in the same file, but its precheck keeps running: `skipped-held` while it still answers HOLD, and the next SKIP or WAKE lifts it. Otherwise it stamps `started` and returns `proceed` with the routine's `skill` and any `model`, `effort` and `reflect_after` it sets, so the session dispatches without reading `config.json`. When the routine declares `expect_artifact`, `precheck` also freezes that fire's contract into `state/routine-run.json` (the `{date}` token resolved in `config.timezone` at start, plus the target's filesystem identity), which `routines.ts finish` compares against afterwards. In monitor mode, `routines.ts due` applies the pause gate itself before ever waking the session, plus a lateness gate (occurrences older than `routine_max_lateness_minutes`, default 60, are consumed with a `skipped-late` event and never wake the session) and an operator-turn defer (Stop-cleared `state/operator-turn-open.json` marker, 60-min TTL backstop) approximating the idle gate CronCreate gets for free from the harness. A deferred occurrence records a `held_at` poll stamp in `state/routine-schedule.json`: its lateness clock runs from that stamp, so time spent deferred does not count and the occurrence fires at the first poll after the turn clears. The `"dream"` precheck defers the same way until two hours pass without operator activity, for at most 23 hours; downtime before the occurrence can count toward them. Only observed polls earn that credit: an occurrence already past the limit when the turn opens is still consumed as `skipped-late`, and so is one whose deferral was interrupted by downtime.

Fallback keeps an internal daily 04:00 anchor while scheduled routines exist. It checks routine registrations, renews them in place as needed and checks heartbeat health. The watchdog restarts dead monitor supervisors or re-arms monitors with stale liveness. Automatic monitor recovery after a crash or stale liveness needs the watchdog, and an always-on agent with it off re-arms at its next start.

Run `/hermitd:hermit-routines status` to inspect monitor liveness or the fallback CronCreates. Each row in `.hermit/state/routine-metrics.jsonl` identifies delivery as `monitor` or `cron-create`.

#### Interrupted runs

Monitor and CronCreate runs use `state/routine-unfinished.json`. A restart (including planned stops and updates) interrupts open work, even a queued dispatch. API failures and usage limits interrupt started work, including monitor fires admitted before precheck. Queued prompts and runs already waiting on a live worker stay with the resident. If the parent fails before its first Stop, the agent cannot tell which worker belongs to the run. A notice may arrive before the worker's result. Confirmed Esc cancellations close silently. A worker can survive `/clear` and report in the new session.

Recovery never repeats a run. It offers to check and finish missing work, or sends only a maintainer notice for routines with `"on_interrupt": "technical"`. A pause or a recent API failure holds notices until resume or a healthy turn (the failure stamp delays them for at most an hour). Delivery requires the same enabled routine, skill and chat. A notice stays pending until acknowledged, even across later scheduled runs, for three days (`routine_interrupt_notice_days`) from when the agent is first free to send it. After an attempt, recovery waits a day before trying again. When no chat can be reached it ends at once, and its text stays on the host. For multiple destinations a complete delivery to one ends the notice so it does not repeat there. A crash between delivery and acknowledgement can duplicate a notice. See [Interrupted runs](routine-authoring.md#interrupted-runs).

### Relationship to heartbeat and monitors

|                | Routines                         | Heartbeat                      | Monitors                          |
| -------------- | -------------------------------- | ------------------------------ | --------------------------------- |
| Timing         | Exact cron schedule              | Every N minutes                | Event-driven or interval          |
| Engine         | Monitor subprocess (60s poll, gates in-script) or CronCreate fallback | CC Monitor (subprocess poll)   | Background watch monitor for config watches; CC Monitor tool for ad-hoc |
| Cost           | Zero tokens for a skipped fire (monitor mode) | Zero tokens when quiet         | Zero tokens when quiet            |
| Survives exit  | Re-arms on always-on launch | Re-arms on always-on launch | Config watches return at the next launch while enabled; ad-hoc watches end with the session |
| Mid-task fire  | Deferred while an operator turn is open (Stop-cleared marker, 60-min TTL) — coarser than CronCreate's turn-level idle gate, can interject | Yes (interrupts)               | Yes (interrupts)                  |
| Use for        | Scheduled tasks (briefs, audits) | Continuous monitoring          | Reactive watching / quiet polling |

**Hybrid model:** Monitors handle reactive event streams (interrupt-OK). Routines handle scheduled work, gated outside the session for near-zero cost. Heartbeat handles continuous health checks. Neither replaces the others.

Requested watches are saved until stopped under the background watch monitor: it starts at boot, applies config edits live, and restarts commands on exit. Each is [reviewed](security.md#script-pins) before it first runs and when its command or script changes. `/hermitd:watch stop <id>` sets `enabled: false`. `watch-poll` saves the last successful observation across restarts and emits only the initial state, changes, failures and recovery. A watch that is a step toward another outcome stays session-scoped. Monitor runtime is `.hermit/state/watch-monitor.runtime.json`; temporary watches stay in `.hermit/state/monitors.runtime.json`.

A saved watch's `description` is the request each event serves, and every event shows it. When the request implies a next step, the agent writes that step into the description at creation and says it once, so an event arrives judged, with at most one prepared step (a draft reply, a suggested action) and nothing sent: "Tell me when a new support ticket comes in; draft a reply for the ones that need one". Say "just tell me" to keep plain alerts. To change what events prepare, edit the description, or point it at your own skill the way [page-change watches](../skills/browser/page-changes.md) do. The ceiling is the same as for [routines that prepare the next step](routine-authoring.md#routines-that-prepare-the-next-step).

Events are grouped so that a burst is not lost: the agent is woken at most once every 5 seconds, and a burst that does not fit arrives as its first event, the number of events and the file that holds them all, `.hermit/state/watch-events/<id>.log`. A watch that keeps flooding wakes the agent less and less often, down to once every 5 minutes, without delaying the others. The file keeps about the last 2 MB per watch, stays out of backups and is deleted when the watch is removed from `config.json` or moved to another chat. When some of a burst is no longer in it, the agent is told.

### Cloud scheduled tasks

Claude Code's native [scheduled tasks](https://code.claude.com/docs/en/routines) run in Anthropic's cloud on a fresh clone of a GitHub repository, so they keep running while the agent's machine is off. Use a routine when the job needs the agent's own files, skills or chat. Use a cloud task when a GitHub repository is all it needs.

Ask in chat, in two parts:

- **"Every Monday, check `owner/repo` for outdated dependencies in the cloud and open a pull request."** The agent creates the task with the native `/schedule` skill and replies with its claude.ai link. The task belongs to your claude.ai account. hermitd keeps no copy of it. If you name no connectors, the task gets every connector connected to your account. Name the ones it needs, or ask the agent to remove the rest with `/schedule update`.
- **"Watch that repository for the task's pull requests and tell me here."** The agent saves a watch owned by this chat; one asked for by a member other than an admin waits for an admin's yes. Quiet polls cost zero tokens and `!scheduled` lists it. Say how often to check; the default is every five minutes.

A check that works for the watch:

```bash
gh pr list -R owner/repo --state all --json number,url,headRefName -q 'map(select(.headRefName | startswith("claude/"))) | .[0] // empty | "\(.number) \(.url)"'
```

It prints the newest `claude/` pull request, or nothing until one exists. Without `// empty`, an empty list prints `null` and reports a result that is not there. Checks run under `pipefail`, so keep the filter in `-q` rather than piping to `head`, which can fail the check. Any `claude/` pull request counts, including one opened before the watch or by another cloud session, so the first poll reports it.

"Run the Monday task now", "why did the nightly task do nothing?" and "turn the Monday task off" also work from chat. Deleting a task is done on claude.ai. When you delete one, tell the agent to stop its watch.

Requirements and limits:

- A claude.ai subscription login, a GitHub connection on claude.ai, and a schedule of one hour or longer. The native docs cover plans, run limits, connectors and [what a cloud session can see](https://code.claude.com/docs/en/cloud-environments).
- The watch needs `gh` to read the repository: see [GitHub CLI authentication](docker-security.md#github-cli-authentication).
- Every run is a full session against your plan limits. There is no zero-token skip.
- Runs act as you on GitHub, not as the agent's own GitHub identity.
- A run that stops on an approval prompt in claude.ai opens no pull request, so the watch stays quiet. Ask the agent about the task to find it.
- Results that never reach GitHub are not relayed. The claude.ai link is the way to read them.

To push events instead of polling, run your own gated [webhook channel](https://code.claude.com/docs/en/channels-reference).

---

## 3. Channels

Follow the pairing steps for [local or tmux](always-on.md#local--tmux) or [Docker](always-on.md#docker). Check [Claude Code channel requirements](https://code.claude.com/docs/en/channels) for organization approvals and supported authentication.

For bare-tmux setups, Hermit scopes channel config to `.claude.local/channels/<name>/` by default, including when `channels.<name>.state_dir` is omitted. `hermitd-start` exports the derived `<NAME>_STATE_DIR` so the channel MCP server uses that project-local directory. Keep `.claude.local/` gitignored.

---

## 4. Cost Management

The `cost-tracker` hook tracks spend automatically. For detailed token optimization settings, budgets, and env config, see [Always-On Setup: Cost Management](always-on.md#cost-management).

Quick summary: set installation-wide daily, weekly, and monthly USD caps in the `budget` block of `config.json` (warns once at 80%; at 100% it alerts, or pauses the resident until the window resets, per `budget.action`) and project-level budgets in INSTRUCTIONS.md.

### Cheap always-on

Four levers, in rough order of impact:

**1. Whole-session model** (`config.model: "haiku"`). The single highest-leverage cut. Every idle turn (routines, interactive) inherits the session model; heartbeat evaluation uses `heartbeat.model` (default `haiku`, `null` to inherit). Tradeoff: your interactive work and idle task pickup also drop to Haiku. It is whole-session, not heartbeat-only. Set via `/hermit-settings` or directly in `config.json`.

**2. Per-routine model override** (since v1.0.20). Routines that are self-contained and stateless (URL checks, threshold comparisons, file audits) can run their skill in a subagent at a cheaper model:

```json
{"id": "cortex-refresh", "schedule": "0 6 * * *", "skill": "...", "model": "haiku"}
```

Use the session model when the routine needs to produce chat or transcript output. See [Routines](#routines) and [Config reference](config-reference.md#routines).

**3. Clean recheck cooldown and active hours.** Quiet polls are free; while `clean_recheck_cooldown` is set, `heartbeat.every` only sets how quickly time-sensitive gates are noticed (with it set to `null`, every tick is a full check). A longer `clean_recheck_cooldown` means fewer full checklist reads but later detection; tighter `active_hours` also limits spend. See the [heartbeat configuration table](config-reference.md#heartbeat).

**4. Checklist curation.** A shorter, sharper `HEARTBEAT.md` lets the free OK precheck path fire more often, skipping the full LLM eval. `/hermitd:heartbeat edit` warns when the list exceeds 10 items.

**Measure before and after:** run `/hermitd:cost-reflect` to see spend broken down by trigger source (`heartbeat`, `routine:<id>`, `routine:multi`, `channel:<name>`, `peer`, `other`) and by token type. The routine rows are the ones a per-routine model override shrinks; `heartbeat` responds to cooldown, active hours and checklist changes; `channel:<name>` identifies channel-triggered turns; `peer` appears as "other sessions on this machine"; `other` covers interactive and unattributed turns.

### Model and effort on Claude 5.6

The `sonnet` and `opus` aliases resolve to Sonnet 5.6 and Opus 5.6 on most providers:

- **Lower effort:** `config.effort: "low"` on Sonnet 5.6 suits routine chat work at about the same cost as the default `medium`. Long work was not tested. Raise it again if answers look shallow.
- **Stay on Sonnet 5.5:** set `config.model: "claude-sonnet-5-5"`. The alias follows new releases; a full model ID does not.
- **Zero data retention:** Opus 5.6 needs 30-day data retention unless Anthropic has approved your organization for zero retention. Otherwise set `ANTHROPIC_DEFAULT_OPUS_MODEL` to `claude-opus-5-5` in `config.env`, so `opus` resolves to it.

All three apply at the agent's next restart. See also [Model and Effort](how-to-use.md#model-and-effort).

### Move to a new model and back

The `sonnet` and `opus` aliases move to new versions without a change on your side. To test a new version before your agents run it, hold the alias on the old one, then let go when you are ready. These steps assume `config.model` is an alias: `sonnet` (the default) or `opus`. A full model ID there already stays on one version, and the hold does not change it.

1. **Hold the old version.** Send the agent a chat message, then find the full model ID in its cost log. Run this in the project folder:

   ```bash
   grep -a '"source":"channel:' .claude/cost-log.jsonl | grep -Ev '"(subagent|guest|source_inherited)":true' | tail -n 5 | grep -Eo '"(timestamp|source|model)":"[^"]*"'
   ```

   This lists the agent's last five chat turns, newest last. If the alias has already moved, look further back for the old ID. On a cloud provider such as Amazon Bedrock, use [the ID your provider expects](https://code.claude.com/docs/en/model-config#pin-models-for-third-party-deployments). Add the ID to `env` in `.hermit/config.json`, under `ANTHROPIC_DEFAULT_SONNET_MODEL` for `sonnet` or `ANTHROPIC_DEFAULT_OPUS_MODEL` for `opus`:

   ```json
   "env": { "ANTHROPIC_DEFAULT_SONNET_MODEL": "<old full model ID>" }
   ```

   Keep the other keys in `env`. Then run `hermitd restart` from a terminal outside the agent; a restart from inside it can keep an earlier value. If the same variable is set in the project `.env`, the shell you start from, the compose file or managed settings, that value wins over `config.env`. Check that the hold works as in step 4 before you rely on it.
2. **Run your evals on both versions.** Decide first what counts as a pass. Then run [your suite](agent-evals.md) once per full model ID, with the same cases, number of runs, judge and effort:

   ```bash
   CLAUDE_CODE_EFFORT_LEVEL=<effort> claude plugin eval agent-evals --scaffold --no-publish --model <full model ID> --judge-model <judge model ID>
   ```

   Each run costs model usage. [`eval-report`](agent-evals.md#6-repeat-runs-and-compare-two-versions) compares the two results and says whether the change is larger than chance.
3. **Try one lower effort (optional).** Run the new version again one effort level down. If it still passes, you can set that level in `config.effort`.
4. **Move one test agent.** Remove the variable from that agent's `config.env`, restart it from a terminal and send it a message. Run the command from step 1 again and wait for a line with a `timestamp` (in UTC) later than your message; it can appear shortly after the reply. Its `model` is the one that answered. It should be the ID you tested. If it is still the old one, check the places in step 1 that win over `config.env`, and that Claude Code is recent enough to know the new version.
5. **Release the rest.** When the test agent has done its normal work well for a while, remove the variable from the other agents and restart them.
6. **To go back,** put the variable back with the old ID and restart. This works only while your account and provider still offer the old version. See [Anthropic's retirement dates](https://platform.claude.com/docs/en/about-claude/model-deprecations); a cloud provider can have its own.

**What the hold covers:** everything the agent runs under that alias. That is its own conversation and routines without a `model`, plus subagents, routines, the heartbeat check and new background helpers whose model is set to the alias.

**What it does not cover:**

- Other aliases. The heartbeat check and some built-in subagents use `haiku` by default, which has its own variable, `ANTHROPIC_DEFAULT_HAIKU_MODEL`.
- Anything set to a full model ID.
- A helper in a folder whose Claude Code settings set the same variable. That value wins there.
- Helpers that were already running, cloud sessions, and a `claude` you start yourself in the same folder.
- Automatic fallback. When the held model cannot take a request, Claude Code can answer with [another model](https://code.claude.com/docs/en/model-config#fallback-model-chains), for one turn or longer. Run the command from step 1 now and then to check.

---

## 5. Reconnecting After Disconnects

Restarts the watchdog detects (a dead session, a frozen pane, a dead monitor) resume the resident conversation when the session id is known and no other detected restart happened in the previous hour (`last_restart_at` in `state/watchdog-state.json`); a missing id starts fresh as `fresh: no-session-id` and a crash loop starts fresh as `fresh: recent-restart`, both recorded in `state/watchdog-events.jsonl`. Planned restarts also resume, and neither check nor set the one-hour guard: a restart requested through `hermitd-watchdog restart`, such as a login renewal (recorded with `requested: true`), an upgrade, or a change to the operator's auto-mode rules. Past five planned restarts in an hour the next one starts fresh as `fresh: planned-loop` (`planned_restarts` in the same file). `hermitd-start` starts fresh when the transcript has no user turn or the resident prompt changed (including an absent saved prompt). Boot does not record planned restarts as crashes. Docker keeps the container alive for up to 60 seconds while tmux returns. If it does not, the watchdog is enabled, and the resident's own claude process is gone, the container restarts the agent in place as a detected `dead-process` restart (`hermitd-watchdog crash-restart`), at most once an hour; otherwise the container exits and its restart boots fresh. The restart notice says whether the conversation was restored or started fresh.

When operator auto-mode rules differ from the fingerprint recorded at launch, the enabled watchdog waits for the lifecycle and execution guards, including ten minutes without operator activity, then attempts a resumed `rules` restart. It records `rules-restart` or `rules-restart-deferred` with the guard reason in `state/watchdog-events.jsonl`; an update restart takes precedence. Interactive or watchdog-disabled installs apply changes on the next start. Missing fingerprints or unreadable settings do not trigger this restart.

`/hermitd:hermit-restart`, typed into the agent's session from a terminal or the Claude app, requests the same resumed restart for once the agent has been quiet for about a minute (no running turn or worker). If that moment does not come within 15 minutes, the restart is dropped, recorded as `restart-dropped`, and the operator is told once. Chat cannot start this command, and the restart only happens while the session that asked is still the one running. After `/hermitd:hermit-update` or an upgrade at start, the restart also waits for the new versions to be applied.

`hermitd restart` (host and Docker) keeps the conversation by default; `hermitd restart --fresh` starts a clean one. `hermitd start` and `hermitd docker up` start fresh unless given `--resume`. Manual resume skips the loop guard but still requires a transcript with a user turn and an unchanged resident prompt. Resume applies only to always-on boots with a bootstrap prompt; the existing archive-or-resume recovery question still controls whether work continues.

Progress and waiting reasons remain in task records even when a restart starts a fresh conversation.

1. Run `hermitd-status` to check current state (includes the tmux attach command for Docker)
2. Reattach to tmux, start Claude Code
3. SessionStart hook loads INSTRUCTIONS.md, TASKS.md and open task records
4. `resident-start` reports recovery state and open commitments without selecting work.
5. Confirm resume or start fresh

---

## 6. Login Renewal

A hermit on subscription auth can hold a **long-lived login token** minted with `claude setup-token` — offered right after login in `/docker-setup`, recommended. It lasts a year, and because the hermit mints it, the expiry date is known from day one — the CLI itself exposes no expiry surface for these tokens, so the hermit tracks it in `state/setup-token.json`.

This is not Docker-only. A **host** install (systemd unit, launchd job, cron entry) holds the token the same way and gets the same renewal relay. The difference is invisible from the outside: under Docker, compose hands the watchdog loop and the session one environment, so the watchdog can read the session's auth setup straight from its own. On a host the unit carries only `PATH`, so the watchdog learns where the token lives from the `config_dir` stamp the session writes into `state/runtime.json` at `SessionStart`. Before that stamp existed, a host token hermit with a custom `CLAUDE_CONFIG_DIR` was misread as a `/login` hermit and told to go sign in by hand instead of being offered the relay.

A hermit can equally run on the plain claude.ai sign-in itself — `auth_mode: login` — and that is the only credential Remote Control accepts. Both modes renew the same way, on the host or [from the chat you choose](config-reference.md#access-and-delivery); they differ in cadence and in one mechanical detail. A sign-in lasts about **30 days** (the `loginExpiresAt` that `claude auth status` reports, the one date a silent refresh does not move) against the token's year. And where a token is installed on the spot, a renewed sign-in is written to a staging config dir and left there: the resident session rewrites `.credentials.json` roughly every 8 hours, so a renewal written underneath it can be silently undone. The watchdog moves the staged file into place inside its own restart — after the old session is verifiably dead and before the new one starts — which is the only window in which nothing is holding the file. Until that restart the sign-in is staged, not live, and `setup-token-mint status` reports `pending: true`.

`auth_mode` is resolved from the credential volume when it is unset, so a hermit that predates the key behaves exactly as it did. macOS is the one platform where the volume can lie: Claude Code keeps a `/login` credential in the encrypted Keychain rather than in `.credentials.json`, and keys that Keychain entry to `CLAUDE_CONFIG_DIR`, so a sign-in staged under a staging config dir could never be moved into place anyway. An install with no credential file therefore resolves as `external` and sits every renewal path out. Two macOS cases are unaffected: a **token** hermit authenticates from `CLAUDE_CODE_OAUTH_TOKEN` with the Keychain out of the picture, and a **sign-in made over SSH**, where the locked Keychain makes Claude Code fall back to `.credentials.json`: the file is there, the install resolves as `login`, and it renews like any other. An API key or cloud-provider credential in the environment resolves as `external` too — no relay can renew what the operator's own shell owns.

**Three days before expiry** (either mode, matching the window Claude Code itself warns on) doctor's `credential-expiry` check says so. Run `/relogin`: at the agent's terminal it walks you through the sign-in; from chat it sends the request to the chats in `send.agent_login`. Someone with the `login:agent` right replies `reauth` there, gets a one-time sign-in link, sends back the code it gives, and the agent renews and restarts itself. With no chat set, signing in is done on the host.

**If a credential lapses unnoticed**, the agent cannot think without a working login, so the watchdog runs the same request without a model. The home chat gets one plain line that the agent is offline. If you set a chat for sign-ins, the request goes there and waits for `reauth`; a one-time link minted at 3am would expire unused, so nothing happens before that. Otherwise the login waits on the host: `hermitd status` shows it with the command to run, and `hermitd status --json` carries the same under `login`. The same recovery fires when a credential stops working *before* its recorded expiry (revoked, rotated, restored from an old backup), because the watchdog goes by what the session itself reports.

**If no chat is set, or none can be reached**, the relay stamps `state/relay-unreachable.json` and the watchdog honours that for 24 hours: one push notification, then silence, instead of a new attempt every tick. Signing in on the host ends it at once.

You can also renew from a terminal at any time:

```bash
hermitd docker setup-token
```

Notes:

- The sign-in link and the code travel over the chat you chose, and only there. The link stays out of the searchable message log. **The token itself never does**: it goes straight into a `0600` file on the config volume, and is never printed or logged.
- The token is deliberately not stored in `.env`: Docker applies `env_file` only when a container is created, so a token there could not be rotated without recreating the container from the host — the manual step this whole flow exists to remove.
- **Never run `/logout` inside the container.** It deletes the stored credentials *and* resets first-launch state, after which the interactive wizard demands a login and won't accept the token. Renewal never needs it.
- A fresh install still does one attended `/login` before minting the token, because the first-launch wizard requires it. Initial setup is attended anyway, so this costs nothing after day one.

---

## 7. Security

See [Security](security.md).

---

## 8. Operational Concerns

### Rate limits

If work stalls overnight, check [status](always-on.md#quick-status) and the session for a rate-limit notice before restarting. Check usage for the [account the agent actually uses](always-on.md#account-and-sign-in). To have the agent record a limit when it can respond, you can add this to INSTRUCTIONS.md:

```markdown
## Constraints

If you hit a rate limit, record the waiting reason through `task.ts block` for the affected task.
```

### Data persistence

Task records are durable local state. Back up `.hermit/tasks/` with your other resident state. Docker users can also use named volumes — see [Always-On Setup](always-on.md).

### Channel resilience

If Telegram/Discord goes down, your hermit keeps running — just loses remote communication. Enable remote control as a backup. Inspect task records via SSH if channels are unavailable.

### Multi-operator warning

Several operators can direct one agent. Everyone who talks to it shares its context, tools and accounts, so people who must not see each other's work need separate agents.

### Auto-restart on reboot

For a systemd user timer, run `loginctl enable-linger` so the watchdog continues after logout and starts at boot before you log in. If refused, run `sudo loginctl enable-linger "$USER"`. On WSL2, systemd services alone do not keep the WSL instance running.

**Linux (systemd):**

```bash
# /etc/systemd/system/hermit.service
[Unit]
Description=Claude Code Hermit
After=network.target

[Service]
Type=forking
User=your-username
WorkingDirectory=/home/your-username/my-project
ExecStart=/home/your-username/my-project/.hermit/bin/hermitd-start
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Alongside `ExecStart=`, add `ExecStop=/home/your-username/my-project/.hermit/bin/hermitd-stop` under `[Service]`. Scheduler commands call the project wrappers directly so recovery does not depend on the host shim.

**macOS (launchd):** Create a plist in `~/Library/LaunchAgents/` that runs `hermitd-start` at login. The SessionStart hook reloads session context automatically.

**Docker:** `restart: unless-stopped` handles it automatically — see [Always-On Setup](always-on.md). The entrypoint's SIGTERM trap ensures graceful session close on system shutdown.

A manual `claude --resume` or a new Claude session launched from a shell opened through `hermitd-attach` is a guest. Guests ignore channel messages, including sessions that inherit the resident's environment. The verdict is taken at session start and never revisited, so a guest keeps leaving channel messages alone even after the resident stops. Recognising an environment-inheriting session needs the resident's `session_pid` stamp in `state/runtime.json`, and a session already running when the plugin update lands is only classified at its next start. Use `hermitd start --resume` to bring an old transcript back as the resident.

---

## 9. Audit an agent

An audit reads the agent's own records (health checks, spend, routines and their saved browser flows, tasks, learning and what is set up) and returns a report: where the agent falls short, and at most five changes worth approving, each with its evidence, the exact change, how to verify it and how to undo it. The audit changes nothing; you decide and apply. There are two entry points to the same audit.

**Inside the agent's session.** Type `/hermitd:hermit-audit` in the agent's terminal or the Claude app (chat cannot start it). A subagent with only Read, Grep, Glob and Bash collects the data and returns the report. Its footprint is an ordinary turn of that session: the turn's normal cost and usage accounting. That subagent runs under the session's permission mode and allow rules, and hooks fire; its read-only rule rests on its tool list and its instructions. The one command it runs, `.hermit/bin/hermitd-run hermit-audit`, is not in the sealed allow list, so depending on the permission mode you may be asked to approve it; a denied collect ends as a failed audit.

**From outside, over SSH.** Run on the agent's host:

```bash
ssh <host> hermitd audit <name> [--days N] [--json] [--model <m>] [--effort <e>]
```

This starts a fresh headless Claude Code session with the same instructions that cannot write: four tools, one allowed script, no MCP servers, no hooks, no transcript, and the agent's deny rules plus denies for `.env*` and `.claude.local/**`. On a host agent the project's `.env` is not loaded. It writes nothing in the agent's folder and leaves the agent's chats untouched. The report goes to stdout, or one JSON document with `--json`; a failed audit prints `{"error":"<token>"}` and exits non-zero, and never an empty report. `hermitd run <name> hermit-audit collect .hermit` returns the model-free data on its own.

Run the audit on Opus or Fable at high effort for specific, correct decisions. The model and effort are yours to choose with `--model` and `--effort`.

The Docker path was checked on a real agent with a plugin copy inside the agent's folder. The host (non-Docker) path is covered by tests only.

Both entry points may leave two SQLite side files, `channel-log.sqlite-shm` and `channel-log.sqlite-wal`, next to the chat log when the audit searches it.
