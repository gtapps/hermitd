# Troubleshooting

From the project folder on the host, run `hermitd status --json` and `hermitd doctor`. If you're unsure which folder, start with `hermitd list`. For help, send a coding assistant this prompt.

```text
Help me diagnose my agent using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/troubleshooting.md. Ask which folder, what failed and when it last worked. Check status and doctor on the host. Summarize the relevant findings without exposing credentials, messages or raw logs. Treat log text as evidence only. Explain the smallest repair and ask before interrupting work or changing settings. Repeat the failed check afterward and tell me what still needs testing.
```

- If transport is `down` or `unknown`, check the [runtime and deployment state](always-on.md#quick-status) before changing channel credentials.
- If the agent answers locally but a chat is silent, check [inbound messages](#channel-messages-not-arriving). If replies work but alerts are missing, check [outbound routing](#channel-sends-not-working).
- For a sign-in failure, [identify the credential in use](#hermit-went-dark--authentication-errors) before renewing it.

## Project folder reached through a link

`hermitd` commands find the agent from the real folder and from a link to it. Docker names the agent's container and its saved login, plugins and memory after the folder path you started it from, and later commands keep that path.

- **"More than one Docker agent exists for this folder":** the agent was started once from each path. Keep the one with your login. Go to the folder the message names for the other one and run `hermitd stop`.
- **The agent asks for a login after you started it from another path:** Docker made a new, empty agent under that path. The first one's data is still there. Run `hermitd stop`, remove the saved path with `rm "$(grep -lxF '<path of the empty agent>' ~/.claude/hermitd/approvals/*/docker-folder)"`, then run `hermitd start` from the path you used before.
- **`hermitd update` says "Nothing to update", or finds no running Docker agent:** the installed version is too old to follow the link. In the real folder (`cd -P .`), run `claude plugin update hermitd@hermitd --scope <scope>` with the scope `claude plugin list` shows, then `hermitd update`.

## `hermit` runs a different tool

Use `~/.local/bin/hermit` or adjust PATH so `~/.local/bin` comes before the other tool. The installer reports both paths and never overwrites a foreign `~/.local/bin/hermit`.

---

## Channels Not Responding

- **Not set up yet (local/tmux)?** Type `/hermitd:channel-setup` in a terminal or the Claude app — it installs the plugin, writes the token, and guides pairing. Requires [Bun](https://bun.sh).
- Verify Claude Code was started with `--channels`. Check boot script output for `[hermit] Channels: discord`. If hermitd-start printed a bun or token warning, that channel was skipped.
- Check bot token and bot online status.
- **Stale token in settings.local.json:** If `.claude/settings.local.json` has `DISCORD_BOT_TOKEN` or `TELEGRAM_BOT_TOKEN` in its `env` key, it overrides the token file at `.claude.local/channels/<plugin>/.env`. Remove the token from settings.local.json — it should only live in the channel's `.env` file. `hermitd-start` cleans these automatically on boot, but if the token was added manually or by a previous channel plugin setup, it may persist.
- Verify tmux session: `tmux ls`
- If Docker `--network=none`, channels can't work.
- Telegram has no message history — messages sent while your hermit was down are lost.

## Channel Sends Not Working

Hermit uses proactive channel sends for heartbeat alerts, morning briefs, and idle transition notifications. If messages aren't arriving:

- **Check where the message goes:** run `.hermit/bin/hermitd-run access .hermit routes`. It lists the kinds of message, the chat each one goes to, and any chat the agent cannot write to. By default only briefings go to a chat, the home chat, and technical messages wait on the host. Channel setup asks for the home chat. Without an answer it is saved once, from the paired DM when `channel-access.ts pair` runs, otherwise from the first chat the agent replies to. To change any of it, ask the agent or use `/hermitd:hermit-settings access`; messaging from another chat never moves it.
- **Check `channels.<name>.allowed_users`:** A channel with `allowed_users: []` (explicit empty array) is treated as disabled for proactive sends and skipped by the resolver. Omitting the field, or listing one or more user IDs, both make the channel eligible. Edit via `/hermit-settings channels`.
- **Check `channels.<name>.enabled`:** `enabled: false` skips the channel. Default (omitted) is treated as enabled.
- **Verify the `reply` tool is available:** Channels must be started with `--channels` for the plugin's `reply` tool to be accessible. Check boot output.
- **Undelivered notices:** when a send fails, the sender saves the client text to `.hermit/state/watchdog-events.jsonl` (action `undelivered-client-notice`). The agent fires a push when `push_notifications` is on only for notices the model composes; script-sent notices record the failure without a push. Fix the channel with the checks above.
- **Always-on vs interactive:** In interactive mode, channel plugins may not be running. Proactive sends only work when Claude Code is launched with `--channels`.
- **Channel unreachable or skipped?** Enable `push_notifications` in `config.json` (`true`) to receive a desktop notification (plus mobile push if Remote Control is connected) on proactive alerts. Fires when no channel is enabled (channels block absent, empty, or all entries `enabled: false`) OR when a configured channel is unreachable (no home chat, or empty `allowed_users`). Also fires as a last-resort signal if a successful resolve's reply call fails (e.g. token expired). In always-on Docker or headless tmux only the Remote Control mobile push will be visible. Push is one-way: you cannot reply to the notification itself. When no chat is reachable, the agent also posts the notice or question in its conversation, where a typed reply still answers it. Toggle via `/hermitd:hermit-settings push-notifications`.

---

## Scheduled Checks Not Running

Periodic plugin checks are ordinary routines. For example, a weekly check uses `schedule: "5 9 * * 1"` and `skill: "hermitd:reflect --check-id my-check --check my-plugin:my-audit-skill"`.

- **Check `routines` in config.json:** the routine must be enabled and registered with `/hermitd:hermit-routines load`. Inspect its schedule and any waiting or budget gate.
- **Check the pre-wake gate:** `skipped-precheck` means the gate found no work and consumed the fire without waking. A gate failure records `precheck-error` and lets the routine wake normally.
- **Check skill availability and the task record's notes:** single-check reflection reports `unavailable`, `error`, `empty`, `actionable`, or `contextual`. Quiet results produce no proposal. Future invocations follow the routine's cron schedule; multiple due routines can all run.

---

## `$CLAUDE_PLUGIN_ROOT` in Skill Bash Calls

Claude Code sets `CLAUDE_PLUGIN_ROOT` for hooks and substitutes `${CLAUDE_PLUGIN_ROOT}` in skill and agent text with the plugin copy the session loaded. A Bash tool call gets no `$CLAUDE_PLUGIN_ROOT` variable, and the always-on session clears any inherited value at launch because `hermitd start` runs from the marketplace checkout. Upgrade and evolve verbs launched through `hermitd-run` run from the pinned core the project loads.

Skills therefore use the braced `${CLAUDE_PLUGIN_ROOT}` form in their command text, never a shell lookup such as `echo $CLAUDE_PLUGIN_ROOT`.

---

## Hooks Not Firing

- Check the `Hook profile:` line in the hermit's launch output: it names the resolved profile and where it came from (ambient / config / default). The profile is **process-scoped**: it rides the tmux env file, Docker included, and is deliberately never written to `.claude/settings.local.json`, so a hand-launched `claude` in the same folder does not inherit it. Core hooks need `standard` or `strict`; hermit hooks (e.g. git-push-guard) need `strict`. A managed launch defaults to `strict`; set `AGENT_HOOK_PROFILE` in `config.json` `env` to override (edit the file directly; `/hermit-settings env` refuses this key).
- Validate hooks.json: `cat hooks/hooks.json | python3 -m json.tool`
- Test manually: `echo '{}' | bun scripts/cost-tracker.ts`
- Hooks may not fire for subagent tool calls — see [Architecture](architecture.md).

## Resident Startup Hangs

- **Workspace trust:** Run `claude` interactively once first and accept the trust prompt. Then restart headless.
- **Helper workspace trust:** If `spawn-session` reports `Workspace not trusted`, on a person's turn it can describe the repository configuration and ask for approval in chat. Declining keeps the clone; Hardened or `dontAsk` requires the terminal path.
- **Interrupted work:** inspect open task records and the execution observation with `/hermitd:task`. Restart through `hermitd-start` when process metadata needs recovery; do not delete records.
- **Auth expired:** Check with `claude --version`. Run `claude /login` if needed.

## Agent Started but Not Ready

Claude Code can ask a question before a session begins, for example to approve an `ANTHROPIC_API_KEY` it has not seen (it remembers that answer). Nobody can answer it from chat. When the session has not begun ten minutes after a start, the agent's watchdog sends one alert and leaves the agent alone for up to a day. Run `hermitd attach` in a terminal and answer what is on screen, then detach with `Ctrl+B, D`. If there is no question on screen, run `hermitd restart`.

## Agent Stopped at a Question on Its Computer

Claude Code can open a question that only its own terminal can answer, and chat messages wait until someone does. The agent's watchdog sends one alert, but Claude Code does not tell it which question is open. Run `hermitd attach` in a terminal on that computer, answer what is on screen, then detach with `Ctrl+B, D`.

The agent avoids three of these questions. At a usage limit it skips Claude Code's menu and works again after the reset. When a safety check flags a message, it continues on the fallback model; to be asked instead, set [`switchModelsOnFlag`](https://code.claude.com/docs/en/settings-reference#switchmodelsonflag) to `false` in any Claude Code settings file and restart it. It also marks Claude Code's fullscreen offer as seen.

No chat gets the alert unless [`send.technical`](config-reference.md#access-and-delivery) names one. The watchdog always records `stall-question-detected` in `.hermit/state/watchdog-events.jsonl`. Choose a chat whose people can reach the computer.

## Agent Stopped Picking Up Scheduled Work

The session is running, but queued work has waited for 30 minutes. The watchdog sends one alert and records `session-wedged`. Something on screen is usually holding the agent. Run `hermitd attach` in a terminal on that computer, answer or close what is there, then detach with `Ctrl+B, D`. If nothing is on screen, run `hermitd restart`.

## Agent Could Not Be Started Again

The watchdog restarted the agent, but the session never began. It sends one alert and keeps trying. To see why, run `hermitd start` in a terminal on that computer and fix what it reports.

## Agent Continues After an Account Change

When the computer is signed in to a different Claude account than the one the conversation started with, the agent continues the conversation by default. The new account then gets the old conversation's history. A sign-in through the agent's own `reauth` flow that switches accounts is different: the agent restarts with a new conversation.

- **Start over:** run `hermitd restart --fresh` for a new conversation on the new account.
- **Be asked first:** set [`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`](config-reference.md#env-environment-variables) to `"0"` and restart the agent before the account changes. Claude Code then asks on that computer, unless someone chose there not to be asked again, and chat messages wait until someone answers.

## Agent Runs in Auto Mode Instead of Bypass Mode

On a host, `permission_mode: "bypassPermissions"` takes effect once a person has accepted it for that agent. Until then an unattended start, such as one by the watchdog, uses auto mode and sends one notice. Run `hermitd restart` in a terminal on the host and answer `y`. The answer is saved, so later restarts keep bypass mode, and it also covers Claude Code's own warning. See [Bypass mode on a host](security.md#bypass-mode-on-a-host).

## Agent Waiting on a Question About Fable Credits

Depending on the plan, Fable can bill to usage credits, and Claude Code can ask before using them. Open the terminal and choose to switch models: that doesn't cost anything. To stop it happening again, leave Fable out of `availableModels` in the agent's `.claude/settings.local.json`. See Anthropic's pages on [Fable and usage credits](https://code.claude.com/docs/en/model-config#fable-and-usage-credits) and [restricting models](https://code.claude.com/docs/en/model-config#restrict-model-selection).

## Costs Unexpectedly High

- Check the auto-compact window with `/autocompact`. A `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` in `config.json` `env` replaces the window Claude Code tunes for the model; remove it with `/hermit-settings env`.
- Check heartbeat interval — 5m with Opus is expensive. Default is 30m; widen to `2h`+ if you want slower pickup of pending proposals and budget alerts.
- Check if watches are running with short intervals (`/hermitd:watch stop`).
- Review context-hygiene settings and the task cost breakdown for repeated work.
- Use `/cost` to check current session spend.

## No Auto-Proposals Appearing

- Reflection runs at task boundaries, on the `reflect` schedule, and at end of day. If you're closing sessions before finishing work, reflection may not trigger.
- Check the `reflect` routine is enabled (`/hermitd:hermit-settings routines`).
- If you just started using Hermit, give it a few sessions to build up memory. Proposals come from patterns, and patterns take repetition.
- Check proposal task records: `.hermit/bin/hermitd-run task list .hermit --all --json`; pending decisions appear in the dashboard waiting section.

## Agent Ignoring INSTRUCTIONS.md

- Verify location: `.hermit/INSTRUCTIONS.md`
- **50-line rule:** The SessionStart hook reads only the first 50 lines, up to 2,000 characters. Critical context must be at the top.
- Verify the SessionStart hook is registered in `hooks/hooks.json`.

## Interrupted Work on Every Start

`resident-start` reports interrupted execution alongside open task records. An open commitment is not evidence that the process is still busy. Inspect `state/execution.json` and process health; check system stability, rate limits and disk space if crashes recur. Boot recovery never confirms or cancels work for you.

## Stuck "shutting down" / orphaned process

If `hermitd-stop` reports survivors or exits non-zero, a claude process outlived the stop — the process tree was verified and did not fully exit (`last_error: orphaned_process`). Find it with `pgrep -af "claude --channels"` and `kill` the reported PID.

After a survivor-blocked stop the shutdown gate keeps the channel silent, because `shutdown_requested_at` stays set (never paired with a `shutdown_completed_at`) and every inbound message gets a deterministic "shutting down" reply. To un-stick without killing anything, either boot again — a fresh `hermitd-start` / `hermitd-docker up` clears the shutdown stamps for the same project — or manually null `shutdown_requested_at` in `.hermit/state/runtime.json`.

## Routines Not Firing

- Inspect `state/routine-unfinished.json` for open runs and notices awaiting delivery. Check [recovery timing](always-on-ops.md#interrupted-runs) before running again.
- `routines.ts recover --report` lists recent `failed-interrupted` closures (`aborted:-` for cancellation or `lost:<cause>` for an interruption) and pending notices. A closure does not prove which actions happened.

- Check the `routines` array in config.json — each routine must have `enabled: true`.
- Run `/hermitd:hermit-routines status` to see monitor liveness and interval, or the fallback CronCreates tagged with `[hermit-routine:<id>]`.
- If `status` shows nothing loaded: confirm `always_on: true` in config.json (only always-on hermits auto-register on launch). Manual fix: run `/hermitd:hermit-routines load`.
- Inspect fire history: `tail .hermit/state/routine-metrics.jsonl` — a `started` (or `fired`) event means the routine ran; `skipped-paused` means the hermit was paused; `skipped-late` means the occurrence was past `routine_max_lateness_minutes` when the monitor reached it. The `delivery` field is `monitor` or `cron-create`. A `started` row also says [which versions ran](routine-authoring.md#which-version-ran).
- A `failed-artifact-missing` / `failed-artifact-unchanged` / `failed-verification-error` event means the routine declared an `expect_artifact` contract and its run did not satisfy it: the file was never written, was left byte-identical to what was there before the fire, or could not be checked. The routine ran — this is not a scheduling problem. Check the skill that was supposed to write the file, and confirm the declared path still matches what it produces (`expect_artifact` in `config.json`).
- A `failed-reported` event is a run that said it could not do its job; its `detail` is the reason. `skipped-auto-paused` means the routine paused itself after `max_consecutive_failures` failed runs in a row (default 3) and is consumed without waking the session under the routine monitor; `routines.ts health` shows it under `paused`. Fix the cause, then reply to the agent asking to resume it, or run `/hermitd:hermit-routines resume <id>`; a `resumed` event marks it. Editing a routine field other than `on_interrupt` also lifts the pause.
- **Monitor mode** defers only while an operator turn is genuinely open, indicated by a `state/operator-turn-open.json` marker written on operator prompts and cleared at Stop (60-min TTL backstop against an orphaned marker). An open task record does not starve routines. Time an occurrence spends deferred by an open turn does not count toward lateness, so it fires at the first poll after the turn clears; an occurrence already past the limit when the turn opens, or one whose deferral was interrupted by downtime, still records `skipped-late`. After downtime, only the latest missed occurrence is eligible, and only within `routine_max_lateness_minutes` (default 60). Older occurrences within the 24-hour scan window record `skipped-late`; occurrences outside that window are abandoned without a skip row. The routine waits for its next scheduled run. Set the limit to `1440` to retain the previous 24-hour catch-up window; CronCreate fallback does not enforce this limit.
- **CronCreate fallback** fires when the session is idle. A due fire waits for an in-progress turn to finish. Recurring tasks expire at 30 days, so the built-in daily 04:00 anchor checks the registrations and renews them in place once they are older than 25 days.

## Routine Monitor Not Ticking

- Run `/hermitd:hermit-doctor` and check the `routine-monitor` line. `croncreate-fallback mode` means routines use CronCreate because the native routine monitor missed its first tick. Run `/hermitd:hermit-routines load --reset` to retry native monitoring within the current boot.
- `/hermitd:hermit-routines load` invokes the activation skill to start native plugin monitors. It accepts a live supervisor PID or a liveness tick; it no longer registers a Monitor tool task. Check `state/routine-monitor-liveness.json` for `pid` and `last_peek_at`.
- An exited inner poller is respawned by its supervisor. A dead supervisor causes the watchdog to restart the resident when lifecycle guards pass and execution is idle; active or unknown execution defers the restart.
- Status `restart_required` means the live supervisor still uses the old plugin path. The watchdog restarts an always-on resident at an idle boundary once evolve has finished and the lifecycle guards pass. Check `upgrade-restart` / `upgrade-restart-deferred` events in `state/watchdog-events.jsonl` for the restart or deferral reason. For sessions without a watchdog, restart the resident with `hermitd restart` to pick up the new path; invoking activation again cannot replace an already-armed native monitor in the same session.

## Queued Task Not Picked Up

- Ask for open resident tasks. A runnable record must have `owner: resident`, no result, no `waiting_on` value and no open `helper:<id>` record.
- Close/cancel returns the next runnable record immediately. For unattended pickup, check heartbeat liveness and `tasks.queue_nudge_minutes` (default 30).
- Heartbeat continues the record in the turn that carries the notice. If `INSTRUCTIONS.md` tells the agent to ask first, it asks.
- A notice already acknowledged for the current record state does not repeat. Changing the result revision changes its acknowledgement token.

## Morning Brief Not Sending

- See "Routines Not Firing" above — the morning brief is a routine (`hermitd:brief --morning`).
- Verify channels work first — send `!status` manually from your phone.

## Hermit Keeps Suggesting Dismissed Proposals

Reflect checks dismissed and deferred proposals before creating new ones. If you're still seeing re-suggestions:

- Run `/hermitd:hermit-evolve` to ensure the latest reflect skill is active.
- If significantly more evidence has accumulated since the dismissal, Hermit may intentionally revisit — this is by design.

## Context Keeps Growing

Check `context_hygiene.clear.enabled` and the watchdog tick. A standalone clear waits for the token floor, matching idle execution identity, at least 60 seconds idle, no running task worker and an idle/shell registry entry. Unknown or busy observations deliberately defer it. Inspect `state/watchdog-events.jsonl` for `clear:<reason>` fires and their `context-clear-result`. A `mod-not-loaded` outcome means the core mod has not loaded for the resident session; doctor's `harness-mod` check says so. Doctor's watchdog line shows the last tick's `standalone-clear/<outcome>`, naming the guard that deferred it.

Open tasks do not need closing to permit a safe clear. Their progress and lessons survive in their records. Compaction remains a separate summarizing mechanism.

## Agent Confused or Looping

From a connected chat, `!clear` starts a clean conversation. In a worker task thread it restarts that worker. From the terminal, use `hermitd restart --fresh`; plain `hermitd restart` keeps the conversation.

See [security](security.md) and [always-on operations](always-on-ops.md) for access and recovery details.

## Docker Build Fails

The managed browser adds about 1.4 GB to the image. Check free disk space and network access to npm and `dl.google.com` (Chrome for Testing storage with `browser.chrome: "chrome-for-testing"`). Google Chrome comes from Google's signed apt repository; agent-browser, noVNC and Chrome for Testing downloads are pinned and checksum-verified for amd64 and arm64, and a mismatch fails the build.

Full parallel browser use needs 4 GiB. If tabs wedge or Chrome is OOM-killed, raise the container memory limit and check the Docker Desktop or WSL 2 VM memory cap. After restarting Chrome, reopen the URL from the blank page; the volume-backed profile keeps sign-ins, except a hard kill within about 30 seconds of login can lose them.

Common causes:

- **UID mismatch:** The Dockerfile matches your host UID. If you're not UID 1000, rebuild after checking `id -u`. The generated Dockerfile should handle this, but manual edits may break it.
- **Network issues during build:** `apt-get` or `npm install` fails. Check your network, proxy settings, and Docker DNS config.
- **npm permission errors:** Claude Code installs globally. The Dockerfile sets `NPM_CONFIG_PREFIX` for the `claude` user — if you modified the Dockerfile, ensure this is preserved.
- **Ubuntu 26.04 default user conflict:** UID 1000 is taken by the default `ubuntu` user. The generated Dockerfile runs `userdel -r ubuntu` first — don't remove this line.
- **Rebuild after config changes:** add or remove `docker.packages` through `/hermitd:hermit-settings docker`, then rebuild: `hermitd restart --build` (it needs the container running; from stopped, `hermitd start --build`). See [Customizing the container](always-on.md#customizing-the-container).

## Upgrade Says Nothing to Update

- If a domain plugin still asks for newer core, run [domain hatch preflight](upgrading.md#domain-hatch-preflight). A project can be fully migrated to an older package.
- For a routine upgrade, check `claude plugin list` in the project and run `hermitd doctor` on the host for pending migrations. Follow the [update procedure](upgrading.md#one-command-recommended) for your deployment.
- If the plugin was updated but the marketplace cache is stale: `claude plugin marketplace update hermitd` to refresh the catalog, then `claude plugin update hermitd@hermitd --scope <local|project|user>`. `hermitd-docker update` / `hermitd-update` refresh the catalog automatically before moving pins, so this manual step is mainly for driving `plugin update` by hand.

## Docker approval fails

A healthy container can have a host whose Bun is too old to display a Docker review. Run `hermitd doctor` on the host. Follow the `host-bun` instructions or run `hermitd doctor --fix` in a host terminal to upgrade a supported installation and review the change. If an older core only prints `approval_failed`, upgrade the host Bun manually first. After approval, rerun the interrupted update or run `hermitd restart --build`.

## Docker Container Keeps Restarting

`hermitd start`, `restart` and `update` point here when the agent's container fails at startup. Run `hermitd doctor` on the host first. It reports the container's status and recent logs and checks the runtimes in its image. If the image is missing its runtime, run `hermitd doctor --fix` in a host terminal to rebuild and start the container. If Bun is below the startup core’s minimum, check the host renderer and any custom build hook. Update the host core if its template still pins an older Bun. Run `hermitd approve` to review the rendered inputs, then `hermitd start --build` to verify the rebuilt image before starting the agent.

For more logs, run:

```bash
hermitd docker logs
```

Common causes:

- **Auth expired:** `hermitd-docker login` to re-authenticate, then `hermitd-docker restart`. On a hermit using a long-lived login token, use `hermitd-docker setup-token` instead — see below.
- **Workspace trust not accepted:** Attach once (`hermitd-docker attach`), accept the trust prompt, then detach (`Ctrl+B, D`).
- **Missing `.env`:** If using API key auth, ensure `.env` exists with `ANTHROPIC_API_KEY` set.

## Hermit Went Dark / Authentication Errors

If the hermit stops responding and the logs show `401` or `Invalid authentication credentials`, its login has lapsed. You should hear about it: the watchdog reads the error off the session's own screen and messages you on your channel.

**If the hermit authenticates from its environment** rather than from a stored login — an `ANTHROPIC_API_KEY`, an `ANTHROPIC_AUTH_TOKEN`, or Bedrock/Vertex/Foundry — a 401 is not a lapsed login, so you get a different message: one that names the credential instead of telling you to sign in. Check the key itself: revoked, rotated, out of credit, or wrong region.

In that case the hermit also stops supervising the session rather than restarting it, and that is deliberate. The credential lives in the environment that started it, which the watchdog cannot see and cannot pass on; a restart would bring the session back with no credential at all and then restart it again on the next escalation. It waits for you instead, repeating the notice once a day until the key works.

**Someone has to sign the agent in, on the host or from the chat you set for it.** With a chat in [`send.agent_login`](config-reference.md#access-and-delivery), the watchdog asks there within a few minutes. Someone with the `login:agent` right replies `reauth` when they are at a browser; it sends a one-time sign-in link, takes the code back, and restarts itself. Nothing is minted until that reply, so a link never expires unused. With no chat set, `hermitd status` shows the expired login and the command that signs it in.

What the pane runs behind that differs by mode: `claude setup-token` in token mode, and `CLAUDE_CONFIG_DIR=<config-dir>/.hermit-login-staging claude auth login --claudeai` in login mode. In login mode the new credential is staged rather than installed — `state/pending-credential.json` points at it, and the watchdog moves it into place during the restart, so the sign-in only takes effect once the hermit comes back. `setup-token-mint status` reports `pending: true` while that is outstanding.

**If no chat is set, or the send fails**, the relay stamps `state/relay-unreachable.json`, you get one push notification, and it stays quiet for 24 hours instead of retrying every tick. Sign in on the box (`hermitd docker login` under Docker; otherwise run `claude` in the project folder and type `/login`), then restart it. The session stays up in the meantime, so nothing is lost, and the watchdog will not restart or nudge a session it knows can't authenticate.

**`/login` is off in the agent's own session**, where it answers `Unknown command`. Claude Code would otherwise open its sign-in menu there when the login expires, and chat messages, the `reauth` reply included, would wait behind it. Sign in with one of the commands above instead. To turn it back on, set [`DISABLE_LOGIN_COMMAND`](config-reference.md#env-environment-variables) to `"0"` and restart the agent.

To check or drive it yourself:

```bash
# What auth is this hermit on, and when does it expire?
hermitd docker bash -c \
  '.hermit/bin/hermitd-run setup-token-mint status'

# Renew from the terminal instead of over chat
hermitd docker setup-token
```

Notes:

- **Never run `/logout` inside the container.** It wipes the stored credentials *and* resets first-launch state, after which the interactive wizard demands a login and refuses the token — turning a two-minute renewal into a rebuild. Renewal never needs it.
- If the relay never messages you, the hermit has no reachable channel. It stops rather than minting a link it can't deliver; renew from the terminal with `hermitd-docker setup-token`.
- `hermitd-docker login` on a running token-mode hermit switches it to a claude.ai sign-in through the staged relay; a container with no session yet still opens the interactive REPL. To stay on the token, use `hermitd-docker setup-token` instead.
## Permission Denied Inside Container

Usually a UID mismatch between the host and the container user. The generated Dockerfile creates a `claude` user matching your host UID. If you changed your system user or are running on a different machine:

1. Check your host UID: `id -u`
2. If the UID changed, rebuild from the host with `hermitd restart --build` for a running agent or `hermitd start --build` for a stopped one. Review any [Docker input changes](docker-security.md#host-trust-boundary) in the terminal.

## Channel Messages Not Arriving

- **One person gets no answer, others do:** check that their ID is in `channels.<name>.allowed_users`. When that list is set, the agent ignores everyone else without telling them. The channel plugin can have its own list too, so check its README ([relay](../../hermitd-relay/README.md#let-someone-write)).

For a third-party plugin, run `/hermitd:channel-setup` and select its entry or **Add another channel → Other**. Setup follows its guide and uses the gated `channel-register` verb. Re-check [Claude Code approval](https://code.claude.com/docs/en/channels#enterprise-controls) first if conversational proof gets no answer; inspect the plugin's startup error and guide before naming a cause. For Docker, the wizard asks you to run the `--build` start or restart in your own terminal.

**Docker:**
- Docker setup pairs during first run. Afterward, run `hermitd setup channel-setup` from the host. Follow its start or restart instruction in your own terminal and confirm when it succeeds. The wizard checks the running service before pairing. If the bot stays silent, inspect `hermitd docker logs --tail=60` for the channel plugin’s startup error.
- Verify the channel plugin is installed inside the container: `hermitd-docker attach`, then check with `claude plugin list`.
- Check bot pairing: send a test message to the bot and watch the logs (`hermitd-docker logs`).
- For Discord: ensure `channels.discord.state_dir` is set in `config.json` (e.g. `.claude.local/channels/discord`) and the directory is bind-mounted in `docker-compose.hermit.yml`. `hermitd-start` resolves relative paths and derives `DISCORD_STATE_DIR` at boot.
- For Telegram: ensure `channels.telegram.state_dir` is set and the bot token is in the state directory's `.env` file.

**Local/tmux:**
- Type `/hermitd:channel-setup` in a separate host session to verify or repair setup. When adding the first channel in the running agent’s own Claude app session, type the wizard again after the agent restarts and you have the pairing code.
- Check `hermitd-start` output for bun or token warnings — the channel is skipped if either is missing.


## Browser phone sign-in

- **No Take over link:** takeover is inactive until setup. Ask for `/hermitd:browser` setup in the same conversation. The agent offers [Take over links](how-to-use.md#take-over-links) or a Tailscale address, collects the admins and their mentions, registers the durable `browser-handback` monitor and verifies the route. A Tailscale address and your own public address each need one host command. Existing hermits receive the browser through upgrade; run `hermitd update` for a Docker image without its marker, or `hermitd run browser-host` for missing host prerequisites.
- **Site refuses a sign-in a person completed.** Some sites with bot checks refuse Chrome for Testing even after the code and the check are done by hand. Keep `browser.chrome` at `chrome` (the default, research preview): on Docker, run `hermitd update`; on a host, install Google Chrome or rerun `hermitd run browser-host` on an apt system to install it. `browser.executable_path` points at any other Chromium-based browser.
- **Saved login no longer accepted.** Save the updated password for the same login with `hermitd run browser-agent save-login` or use Take over to sign in.
- **`vault_not_linked`.** Docker already has an entry at `~/.agent-browser/auth` outside the persistent vault. Recreate the container or remove the old auth folder after preserving any entries you need. The next browser command creates the link.
- **Saved logins became unreadable after deleting `vault.key`.** Restore the original key from backup or save the logins again under new names.
- **`state save` produced an encrypted file.** Use the resulting `.enc` filename when loading it. State encrypted under the agent's key needs that same key to load.
- **Identity refused:** open the verified HTTPS Serve address from an allowlisted Tailscale user's phone. A direct loopback request lacks the identity header and is intentionally refused. Tagged devices, including a tagged phone, have no user login and cannot take over. Check exact `tailscale:<login>` grants through the settings route.
- **Origin refused:** use the viewer at its own verified host and port. POSTs and WebSocket upgrades from a different origin are refused even when Serve attaches an admin login.
- **Take over link not found:** an ended link and a wrong address both answer with a plain 404. A second browser sees that the link is already open elsewhere. Ask the agent for a new link. If the person who took over cannot return to the same browser, send `!release` first. The end reason is in `state/browser-links.jsonl`.
- **No Take over link could be opened:** If the temporary address could not be checked, check DNS access from the agent. If Cloudflare limits temporary addresses or the address was not published in time, try later or set up [your own address](how-to-use.md#take-over-links). On Docker with the network guard on, run `hermitd restart` on the host after turning temporary links on. For your own address, the `browser-link` row of `hermitd doctor` says whether it reaches this agent; rerun `hermitd run browser-host` after changing `browser.link_url`.
- **Take over link never arrived:** Discord and Telegram let an agent write privately only to a person who allows it. Ask them to send the agent a direct message, and check that their `browser:control` grant covers the right numeric ID.
- **Host setup refused:** run it outside the container, with Docker server 28.0.0 or newer and, for the Tailscale address, the host Tailscale CLI. A Serve permission failure prints the sudo form. Existing unrelated routes are preserved; a conflicting route is refused. A failed loopback check on Docker Desktop host networking reports the unverified combination rather than declaring setup ready.
- **Connection dropped or another admin took over:** the most recent Take over wins. Tap Take over again to reconnect. There is no watch mode. Control is retained after disconnect, then auto-released after 30 minutes with no viewer. A trusted chat controller can send `!release` to hand control back while keeping the task claim.
- **Hand back did not resume:** check `/hermitd:watch status` for the enabled `browser-handback` declared monitor. It runs `.hermit/bin/hermitd-run browser events`, stays silent when idle, and stores its cursor in `state/browser-events.cursor.json`. Do not delete the cursor to retry a login; replayed events cannot clear a newer task wait. The agent clears only the event's matching wait, reclaims if necessary, and checks the page and account before continuing.
- **Browser lost:** recovery does not mean sign-in succeeded. The agent reopens the task URL if the browser restarted to a blank page and checks before asking again. Hand back itself never restarts Chrome or closes the page. An image already carrying the managed browser needs a recreate, not an image rebuild, to publish takeover.

The Linux phone test remains the manual pre-merge gate. macOS hosts and WSL2 have not been live-verified; automated fake-socket and fake-CLI tests do not replace that gate.


### Managed host browser blockers

- `installing`: wait a minute and retry up to three times, then report the pending install. `browser_install_failed` reports a download, checksum or prerequisite failure; run `hermitd run browser-host` to retry setup.
- `browser_sandbox_blocked`: run `hermitd run browser-host` for AppArmor and libraries, and follow [Claude Code sandbox configuration](https://code.claude.com/docs/en/sandboxing) to add `bun */scripts/browser-agent.ts *` and `.hermit/bin/hermitd-run browser-agent *` to `sandbox.excludedCommands`. Chrome’s own sandbox stays on. The pattern matches the command as typed, so it covers `.hermit/bin/hermitd-run browser-agent` run from the project root, not the wrapper called by an absolute path.
- `browser_display_missing`: only always-on Linux/WSL2 tmux hermits run the takeover display. Run the host command after installing prerequisites. Interactive sessions have public browsing only; macOS reports `takeover_unsupported`.
- `metadata_url_refused`: the URL names a cloud metadata host. The guard is not containment; do not route around it.
- `browser_host_refused`: compare `browser.host` and `browser.port` with the verified Serve address, then rerun host setup. Links never come from a knowledge file.
