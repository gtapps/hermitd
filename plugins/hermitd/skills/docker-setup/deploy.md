### 8. Guided deployment

For **every** direct Compose command below, build the array immediately before use in the same Bash call, including after an overlay is created:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml)
[ ! -f docker-compose.security.yml ] || COMPOSE_FILES+=(-f docker-compose.security.yml)
[ ! -f docker-compose.override.yml ] || COMPOSE_FILES+=(-f docker-compose.override.yml)
```

The order is base, security overlay, operator override. Use `docker compose "${COMPOSE_FILES[@]}"` for all operations.

Print generated files summary:
```
Dockerfile.hermit              — container image definition
docker-entrypoint.hermit.sh    — startup script
docker-compose.hermit.yml      — orchestration config
.env                           — auth credentials
```

**Auth token (apikey only):** If operator chose apikey and `.env` already has a real key (not placeholder), skip. Otherwise ask with `AskUserQuestion` (header: "API key"): **Skip** (add `ANTHROPIC_API_KEY` to `.env` manually before starting) / **Enter now** (paste key via Other). If "Enter now" and a key was typed via Other: update `.env`.

**Build and start:**

Install the host operator command from the project root before either deployment path:

`install-cli` (Commands)

**Quick:** silently treat as `Yes — build now` and proceed directly to the build sub-section below. No prompt.

**Advanced:** ask with `AskUserQuestion` (header: "Deploy"): **Yes — build now** (run hermitd-docker up immediately) / **No — manual** (print commands to run later).

**If "No — manual":** Print the full manual deployment guide below, then skip directly to Step 9 (do not attempt Login, Workspace trust, or Channel pairing — the container is not running yet):

```
Manual deployment guide
──────────────────────
1. Start the container:
   hermitd start

2. (Subscription auth only) From a second terminal, complete login:
   hermitd docker login

   Then, optionally (recommended), mint the long-lived token so future renewals need only a browser tap and no server access — skip it and you'll re-run `hermitd-docker login` from a terminal when the `/login` credentials expire:
   hermitd docker setup-token

3. Accept first-run prompts (press Ctrl+B D to detach when done):
   hermitd attach

   Screen 1 — Workspace trust: press Enter to accept.
   Screen 2 — Permission mode acknowledgement (appears for bypassPermissions AND auto; skip for acceptEdits/default/dontAsk):
     - bypassPermissions: arrow keys → "Yes, I accept" → Enter.
     - auto: "Enable auto mode?" → press 1 then Enter (persists in the named volume).

4. (Channels only) Pair each bot from a host terminal:
   hermitd setup channel-setup

5. Verify everything is healthy:
   hermitd status

For guided help on this install, run hermitd setup docker-setup.
```

**If "Yes — build now":**
1. Pre-create all channel state directories on the host so Docker doesn't create them as root on first mount: if a bind-mount source doesn't exist, `docker compose up` creates it owned by root, making it unwritable by the `claude` user inside the container. For each enabled channel run `mkdir -p .claude.local/channels/<channel>` using the channel key. Then run `mkdir -p .hermit/state && touch .hermit/state/.setup-mode` to put the container in setup mode (suppresses the bootstrap prompt while setup runs). Then run `hermitd start --build` to build and start. Help fix errors (daemon not running, network, disk). Step 9 supplies the attach and detach instructions.
2. **Read the start's outcome.** Exit 0 means the container is up; continue, since a first boot that is still starting (credential wait, first-run plugin install) is normal and the login and first-run acceptance steps below wait for it. A non-zero exit that asks for `hermitd approve` means the Docker inputs changed: ask the operator to run `hermitd approve` in their terminal, wait for their confirmation, then run `hermitd start --build` again. Any other non-zero exit means the container did not start cleanly: run `hermitd doctor`, relay its findings, and stop here. **Do not continue to Login / Workspace trust / Channel pairing after a failed start; ask the operator to fix it and re-run the skill.**

**Login (subscription auth only):** If operator chose subscription auth, proceed only once the container is confirmed running. Guide them through login:
1. Tell them: "The container is waiting for you to log in. Run this from another terminal:"
   ```
   hermitd docker login
   ```
   This opens a claude REPL inside the container. Type `/login`, follow the URL in a browser, then paste the code back when prompted. Type `/exit` when done — the hermit starts automatically.
2. Ask with `AskUserQuestion` (header: `"Login"`) — `"Done — login succeeded"` / `"Failed — couldn't complete login"`. Do **not** poll logs in a loop. Do **not** rebuild or restart the container. `hermitd-docker login` already verifies `.credentials.json` and exits non-zero if absent, so a "Done" answer means creds are present.
3. On `"Failed"`: run `docker compose "${COMPOSE_FILES[@]}" logs --tail=30 hermit` and show output. Suggest the targeted fix:
   - **OAuth URL unreachable** → copy the URL from the log and open it manually in a browser
   - **Code expired / rejected** → re-run `hermitd-docker login` (codes expire in ~10 min)
   - **Credentials not written** → `docker compose "${COMPOSE_FILES[@]}" exec -T hermit ls /home/claude/.claude/.credentials.json` (should exist after login); missing = named volume not mounted — check `docker-compose.hermit.yml` volume entry
   Then **stop**. The operator runs `hermitd setup docker-setup` after resolving the issue.

**Post-login decision — which credential this hermit runs on:** ask immediately after the login above succeeds. The attended login is still required first — the first-launch wizard demands an interactive login and will not accept the env token (confirmed live), and initial setup is attended anyway.

Both options renew from chat with no server access; they differ in cadence and in what the credential can do. Present them neutrally, with no recommendation — background on the two credential types is at `https://code.claude.com/docs/en/authentication`.

Ask with `AskUserQuestion` (header: `"Auth method"`) — **Sign in with claude.ai** (the credential you just created; renewed about every 30 days from chat, and Remote Control works on it, so you can reach this hermit from claude.ai/code or your phone) / **Long-lived token** (a one-year token stored only on the container's config volume, never printed or written to `.env`; renewed yearly from chat, and Remote Control does not work on this credential today).

**Sign in with claude.ai:**
1. Record the choice — the hermit is already running on this credential, so nothing else has to happen:
   `login-mode` (Commands)
2. Note for the summary: renewal is due in about 30 days, the hermit asks over the channel 3 days ahead, and it takes one browser tap with no server access — it stages the new sign-in and applies it on its own restart. Remote Control is available on this credential; converting to a long-lived token any time is `hermitd docker setup-token`. Continue to first-run acceptance.

**Long-lived token:**
1. Tell them: "One more step and this hermit never needs server access again. Run:"
   ```
   hermitd docker setup-token
   ```
   It prints a sign-in link, takes the code back, writes the token to the container's config volume, and restarts the hermit. The token is never printed and never stored in `.env`.
2. Ask with `AskUserQuestion` (header: `"Token"`) — `"Done"` / `"Failed"`. On `"Failed"`, the hermit still works on the `/login` credentials from the previous step; tell the operator that plainly and that they can retry `hermitd-docker setup-token` any time. Do not block setup on it.
3. On success, note for the summary: renewal is due in a year, the hermit will ask over the channel 3 days ahead, and it takes one browser tap with no server access. Remote Control does not work on this credential today — switching back is `hermitd docker login`. Continue to first-run acceptance.

**First-run acceptance (workspace trust + bypass mode):** Before asking the operator to attach, verify the tmux session exists inside the container (the entrypoint may still be installing plugins):
```
docker compose "${COMPOSE_FILES[@]}" exec -T hermit tmux has-session -t <TMUX_SESSION_NAME>
```
If the session is not ready, retry every 5s until one of two **outcomes** lands: the tmux session appears (continue), or `.hermit/state/.boot-conflict` appears (stop). This is where an inert container actually surfaces, since the entrypoint reaches its §4b guard only after the credential wait and the first-run plugin install, well past the start in step 8.2. On the marker, show its contents and stop with "Container is up but inert. Stop the other instance (`hermitd stop`), then `hermitd restart`."; do not continue to workspace trust or channel pairing. A first run installs plugins over the network, so a slow boot here is normal: give up only after 10 minutes with neither outcome, then show the last 30 lines of entrypoint logs (`docker compose "${COMPOSE_FILES[@]}" logs --tail=30 hermit`) and stop.

Note: a running tmux session does **not** mean claude has finished booting — it may still be sitting on an acceptance screen waiting for input.

Once the session exists, tell the operator:

> "Attach now and accept two prompts in order — claude will look frozen until you do, and later steps will misdiagnose it as a crash if you skip this:"
> ```
> hermitd attach
> ```
> **Screen 1 — Workspace trust** (always): You'll see "Accessing workspace … Quick safety check: Is this a project you created or one you trust?" — press **Enter** to accept.
>
> **Screen 2 — Permission mode acknowledgement** (only if `permission_mode` is `bypassPermissions` OR `auto`):
> - If `bypassPermissions`: you'll see the `--dangerously-skip-permissions` acknowledgement. Use the **arrow keys** to select **"Yes, I accept"**, then press **Enter**.
> - If `auto`: you'll see "Enable auto mode?" with three options. Press **1** then **Enter** ("Yes, and make it my default mode") so the acknowledgement persists in the named volume and won't re-prompt on future restarts.
>
> After accepting, you'll see a **blank claude prompt** — that's expected during setup. Leave the agent at that prompt while setup continues on the host.
>
> Then press **Ctrl+B, D** to detach.

Read `config.permission_mode` from `.hermit/config.json`. If it is NOT `bypassPermissions` AND NOT `auto`, omit the "Screen 2" paragraph entirely. Otherwise emit it, and inside the paragraph keep only the branch matching the resolved mode (drop the other bullet).

Wait for the operator to confirm they have detached before continuing.

**Channel pairing** (skip if no enabled channels):

For each enabled Docker-compatible channel with a configured credential from Step 7, follow the [channel access stage](../channel-setup/references/access.md). For a skipped credential, tell the operator to run `hermitd setup channel-setup` from the host when ready, then move to the next channel.

If the operator reports that the bot sent no code, run `docker compose "${COMPOSE_FILES[@]}" exec -T hermit tmux capture-pane -t <session> -p`, show the output, and continue setup with the next channel.

Later changes: `/hermitd:hermit-settings channels` (groups, recall, recording, operators).

If "skip": tell them to DM the bot later and run the commands manually.

### 8b. Finalize — clean restart

**Skip this step entirely if the operator chose "No — manual" at step 8.** The container isn't running, so there's nothing to restart. Tell the operator that if they sign it in with a Pro plan, they can ask the agent to stay off Fable, which needs paid usage credits on that plan.

Tell the operator (set expectations — this step takes ~30-60s and otherwise looks like a hang):

> "Finalizing setup with a clean restart so the first real hermit session starts with everything configured and plugins fully loaded."

Then run, in sequence:

1. `hermitd stop`; sends the configured shutdown skill, if any, and polls for a fresh execution boundary up to 60s before removing the container. If it prints "Timed out waiting for graceful close; forcing stop", flag it in the final summary (session that witnessed setup didn't close cleanly; not blocking but worth noting).

2. `hermitd start` recreates the container. Docker's named volume preserves credentials, plugins, workspace trust. Bind-mounts preserve `.claude.local/channels/<plugin>/access.json` and `.hermit/`.

3. Read the start's outcome with the same rule as step 8.2. On a failed start, stop; don't proceed to step 9.

Why this step exists: mid-setup, claude REPL starts before plugins are fully enabled and channel pairing completes. The session it was running is a "bootstrap session" full of setup chatter. A clean restart gives the operator a first *real* session with correctly-loaded plugins, fresh tmux state, and no config-time noise.

Why `down` + `up` rather than `hermitd-docker restart`: a recreated container clears ephemeral container-layer state and re-runs the entrypoint from a clean slate.

Then check the plan of the account signed in to the container:

```bash
docker compose "${COMPOSE_FILES[@]}" exec -T -e HERMIT_PLUGIN_ROOT=/home/claude/.claude/plugins/marketplaces/hermitd/plugins/hermitd hermit .hermit/bin/hermitd-run apply-settings .claude/settings.local.json fable-off
```

The script decides whether to keep the agent off Fable, which needs paid usage credits on a Pro plan. When its JSON has `operator_note`, tell the operator that in one line, in their language. Otherwise say nothing.

If `browser.enabled` is true, finish with one public-page check inside the container: `docker compose "${COMPOSE_FILES[@]}" exec -T -e HERMIT_PLUGIN_ROOT=/home/claude/.claude/plugins/marketplaces/hermitd/plugins/hermitd hermit agent-browser --session setup-check open https://example.com`, then close that session with `agent-browser --session setup-check close` through the same compose exec. The `-e` is required because `exec` does not inherit the entrypoint's environment. Report whether the page loaded; surface a failure rather than switching browsers.

### 8c. Seed permission rules

Runs whether or not steps 8/8b were skipped. This step sits after the deployment steps on purpose: it seeds `Bash(docker *)` / `Bash(ssh *)` / `Bash(kubectl *)` into `permissions.ask`, and ask rules hot-reload — seeding earlier would make every `docker compose` call in steps 8/8b raise its own approval prompt mid-wizard.

**Resolve `hatch_target`** from the `"target"` field of `.hermit/state/hatch-options.json`, else from the scope `claude plugin list --json` reports. Do not silently default to committed when the state file is absent: that can leak operator-personal hardening into the repo. Map: `hatch_target == "local"` → `.claude/settings.local.json`; `hatch_target == "committed"` → `.claude/settings.json`.

Run: `apply-settings` (Commands)
(Reads canonical `deny` + `ask` from `state-templates/deny-patterns.json`. Purely additive and idempotent; previously offered ask entries deleted by the operator stay deleted through `state/ask-offered.json`. It never removes an existing entry, so a hermit hatched Hardened keeps its hard blocks and a hermit already seeded at hatch gets nothing new. Risky ops such as docker/ssh/kubectl land as `permissions.ask`, so future host sessions prompt on them rather than hard-block.)

Tell the operator: "Added safety deny rules for always-on operation — protects against destructive commands and casual credential dumps. Risky ops (docker, ssh, kubectl, git push, settings edits) prompt for approval. Written to {.claude/settings.local.json | .claude/settings.json}."

### 9. Verify

**Enable the Docker watchdog.** Docker hermits run the watchdog from the entrypoint loop, so turn it on now:

`enable-watchdog` (Commands)

This only flips `.watchdog.enabled` — the other watchdog tuning keys (`stale_factor`, `wedge_floor`, `escalate_after`, `operator_grace`) are preserved, the whole config is validated, and the change lands in the settings ledger. Never write `config.json` with Edit/Write or a shell redirect; direct `Edit` calls raise an approval prompt (seeded ask rule) and skip validation and the ledger.

Run `hermitd status` and show output. The table reports transport, execution and its age, open and waiting task counts, and the task in progress, including one a worker or helper runs. Transport `up` means the `hermit` service is running; a sidecar alone reports `down`. Execution can be `unknown` until the first execution stamp appears. Do **not** add `sleep` before the status check.

If healthy:
```
You're all set! Your hermit is live and running autonomously.

  hermitd start               — start container
  hermitd stop                — graceful stop (--force to skip)
  hermitd attach              — connect to tmux session
  hermitd docker bash         — shell into container
  hermitd docker login        — subscription login (first boot)
  hermitd docker setup-token  — (optional) mint/renew the long-lived login token
  hermitd docker logs -f      — follow logs
  hermitd restart             — restart container
  hermitd update              — update host core, update plugins and evolve, build, then restart once
  hermitd status              — quick check
```

If something looks wrong, help diagnose — suggest concrete next steps.

---
