### 2. Ask operator and analyze project

**Browser choice:** read `browser.enabled` from config now. Default to on unless it is already exactly false. Every setup run records this choice; upgrades also add or remove the managed block through the normal Dockerfile merge.

**Quick:** silently keep that browser choice and apply `auth = oauth-token`, `docker.network_mode = "bridge"`. Skip the `AskUserQuestion` below. Continue at the project-dependencies scan below.

**Advanced:** ask auth method, networking, and browser choice in a single `AskUserQuestion` call:

```
questions: [
  {
    header: "Auth",
    question: "Authentication method for the container?",
    options: [
      { label: "Subscription", description: "Log in inside the container — the long-lived setup token is offered right after login (recommended)" },
      { label: "API Key", description: "Set ANTHROPIC_API_KEY in .env — bills per token instead of using a subscription" }
    ],
  },
  {
    header: "Networking",
    question: "Container network mode?",
    options: [
      { label: "Bridge", description: "Isolated from host-local services (default)" },
      { label: "Host", description: "Direct access to localhost services — use if hermit needs host-bound services" }
    ]
  },
  {
    header: "Browser",
    question: "Include the hermit’s own browser?",
    options: [
      { label: "On (Recommended)", description: "Public sites work without your laptop; full parallel use needs 4 GiB" },
      { label: "Off", description: "Leave browser automation to your existing setup" }
    ]
  }
]
```

Record the browser answer as `browser.enabled` (true or false). Record auth choice as `auth = oauth-token` for Subscription, `auth = api-key` for API Key. Record networking choice as `docker.network_mode` (`"bridge"` or `"host"`).

**Project dependencies scan:** Scan for signals that suggest extra system packages:
   - `package.json` native addons (sqlite3, sharp, canvas, bcrypt, etc.)
   - Python files (`requirements.txt`, `pyproject.toml`, `Pipfile`)
   - Build files (`Makefile`, `CMakeLists.txt`), version managers (`.tool-versions`)
   - Database config (prisma, knex, sequelize)
   - INSTRUCTIONS.md mentions of tools/stack
   - `.claude/settings.json` and `.claude/settings.local.json` `permissions.allow` entries — allowed Bash commands reveal tools the project expects (e.g. `Bash(docker *)` → docker CLI, `Bash(python *)` → python3, `Bash(psql *)` → postgresql-client). Check for commands that need system packages not in the base image.

   Present findings conversationally with reasoning. If nothing found, say so. Collect as provisional candidates — confirmation is deferred to step 7b.packages after plugin selection, where plugin-declared deps are unioned in.

### 3. Read config and prepare

Read `.hermit/config.json` and extract:
- `tmux_session_name` — resolve `{project_name}` with actual directory name
- `agent_name`
- Detect project path from `pwd`

### 4. Config inputs (rendering deferred to Step 7b.6)

Collect choices for config; the renderer reads only `<PROJECT_ROOT>/.hermit/config.json`, never stdin or installed Docker files. Do not write templates directly.

- `docker.packages`: finalized apt package union from Step 7b.packages.
- `docker.network_mode`: `"bridge"` or `"host"` from Step 2.
- `docker.recommended_plugins`: confirmed entries from Step 7b.
- `docker.git_identity_mount`: Step 1 preflight `gitconfig_exists`. If false, note: "No ~/.gitconfig found; commits inside the container have no host author identity. Create one and enable docker.git_identity_mount, or configure Git inside the container."
- `browser.enabled`: Step 2 browser choice. Preserve `browser.port` and `browser.link_port` on reruns; the renderer puts them on netguard when LAN containment is enabled, otherwise in the base stack.
- Channel configuration from Step 7 drives state-directory env and mount lines and the managed channel approval drop-in.
- `browser.chrome`: preserve the config value, absent means `chrome`.
- `docker.fleet_mesh`: preserve the config value, absent means false. When true, the external volumes and pid namespace holder in `docs/always-on.md` must exist before startup.

Auth does not affect rendering. API keys belong in `.env` (`env_file` delivers them); subscription credentials live on the named volume. Never put the setup token in `.env`.

### 5. Auto-memory seed

The Step 1 preflight already resolved `memory.path_key` (Claude Code's own scheme: every non-alphanumeric character becomes `-`, dots included, leading dash kept — e.g. `-home-user-myproject`) and `memory.seed_exists` (whether `MEMORY.md` exists under `<config-dir>/projects/<path_key>/memory/`, where `<config-dir>` is `CLAUDE_CONFIG_DIR` when set and `~/.claude` otherwise). Reuse those:

- **If `memory.seed_exists` is true:** Copy `MEMORY.md` from that same `<config-dir>/projects/<memory.path_key>/memory/` to `.hermit/MEMORY-SEED.md`. Tell the operator: "Found existing Claude Code memory for this project — seeding it into the container so your hermit starts with full context." Then ensure `.hermit/MEMORY-SEED.md` is in `.gitignore` (append if missing).
- **If false:** Do nothing. No message, no prompt.

Only the top-level project memory is seeded — not agent-scoped memories at `<path-key>/<agent-name>/`.

### 6. Environment and protection

1. If `.env` doesn't exist, create it. If it does, read it first.
2. **If apikey:** Check if `ANTHROPIC_API_KEY=` is present in `.env`. If missing, append:
   ```
   # --- hermitd ---
   ANTHROPIC_API_KEY=your-api-key-here
   ```
   If already present, leave it — note for step 8.
   **If subscription (oauth):** No auth var needed in `.env`. Check whether `ANTHROPIC_API_KEY` is set (non-empty) in `.env`. If so, warn and ask with `AskUserQuestion` (header: "API key"): **Yes — comment out** (prefix with # to disable it) / **No — keep** (container will run in API key mode).
   Also remove any `CLAUDE_CODE_OAUTH_TOKEN` line you find in `.env` — this is not a preference. A token stored there is baked in at container creation, so renewing it would require recreating the container from the host, which is exactly the manual access token mode exists to remove. The hermit stores it on the config volume and exports it at process start instead.
3. Ensure `.env` is listed in both `.gitignore` and `.dockerignore` (create the files if needed, append if missing).
4. **Sandbox note:** Hermit does not configure the Claude Code bash sandbox for container deployments — that's the operator's call via `/sandbox`. `bubblewrap`/`socat` are installed in the image so it's available if wanted. The container boundary (`cap_drop:ALL`, `no-new-privileges`, network policy) is the isolation layer here, per Anthropic recommendation for unattended runs (https://code.claude.com/docs/en/sandbox-environments), so the nested bwrap sandbox is optional rather than required. Note: on Ubuntu 24.04+/26.04 hosts (and any host with `kernel.apparmor_restrict_unprivileged_userns=1`) the AppArmor `docker-default` policy blocks `bwrap` from creating user-namespaces in-container, so an in-container sandbox may not start there and could kill heartbeat and `/watch` monitors if forced on regardless.

### 7. Channel setup

Skip if no enabled channels in `config.json`. Read `.hermit/config.json` from the project root (same root verified in Step 1 — do not rely on cwd). A channel counts as present when `config.channels[<name>].enabled !== false` (missing `enabled` is treated as enabled). Empty `channels: {}` skips.

For each enabled channel, follow the [channel credential stage](../channel-setup/references/credential.md) on the host, passing `--docker` to the Private file command, and keep its outcome for Step 8. Skip iMessage after noting it is macOS-only.

Record `channels.<channel>.state_dir` for Step 7b.6 as `.claude.local/channels/<channel>`. The directory uses the channel key. The renderer and launch environment supply the state folder to the channel.
