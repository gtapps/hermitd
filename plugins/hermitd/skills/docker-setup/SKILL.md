---
name: docker-setup
description: Host-only, operator-invoked. Generates Docker scaffolding and walks the operator through token setup, build, start, MCP plugin configuration, workspace trust, and verification. Offers to back up and overwrite existing Docker files. Run after /hatch.
disable-model-invocation: true
---

# Docker Setup

Generate Docker scaffolding for running hermit as an always-on autonomous agent in a container. Docker provides isolation, crash recovery, and a reproducible environment. The default `auto` mode (classifier-reviewed autonomy) works well for most Docker hermits. Operators who need zero prompts for fully unattended operation can opt into `bypassPermissions` via `/hermit-settings permissions`.

**Tone:** Friendly guided wizard. Celebrate progress. When something fails, help fix it.

**Important:** Step 0's container check is a hard short-circuit: run it first and abort on `container` before anything else. After confirming host execution, run `docker-preflight.ts` once (Step 1); it gathers all the read-only signals (docker presence, config existence, WSL path, existing docker files, host `~/.gitconfig`, auto-memory seed, a live non-Docker owner of the state dir) as a single JSON blob, so don't fan those probes out into separate Bash calls. Reuse its result for the git-identity (Step 4) and auto-memory (Step 5) decisions rather than re-probing. Step 2's project-dependency scan stays normal file reads (Read tool) plus analysis. Everything that mutates state or drives the container (file backups, `hermitd start`, `tmux`, `mkdir`/`touch` setup-mode, status polls) must run strictly sequentially in its documented order; never batch those.

Templates live in `${CLAUDE_SKILL_DIR}/../../state-templates/docker/`.

## Commands

- `channel-group-add`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" group-add`
- `channel-pair`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" pair <channel> <code>`
- `channel-policy`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" policy <channel> allowlist`
- `channel-show`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" show <channel>`
- `channel-ensure-defaults`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-access.ts "<hermit_state_dir>" ensure-defaults <channel>`
- `channel-bot-id`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-bot-id.ts "<hermit_state_dir>" <channel> --write`
- `channel-config-merge`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/hatch-config.ts "$(pwd)" --reinit`
- `resolve-plugins`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/resolve-siblings.ts "$(pwd)" --dedupe`
- `edit-setting`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts <PROJECT_ROOT>/.hermit/config.json set <path> <JSON-value>`
- `render-templates`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/render-docker-templates.ts <PROJECT_ROOT>`
- `seed-manifest`: `echo '<the manifest_seed object only: {"plugin_version":...,"entries":[...]}>' | bun ${CLAUDE_PLUGIN_ROOT}/scripts/manifest-seed.ts <PROJECT_ROOT>/.hermit`
- `install-cli`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/hermitd-cli.ts" install`
- `login-mode`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts" .hermit/config.json set auth_mode login`
- `apply-settings`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> deny standard`
- `enable-watchdog`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json set watchdog.enabled true`

## Plan

### 0. Refuse to run inside the hermit container

This skill is host-only: it generates Docker scaffolding on the host filesystem and starts the container with `hermitd start`.

Run: `[ -f /.dockerenv ] || [ -f /run/.containerenv ] && echo container || echo host`

If the output is `container`, **stop immediately** — do not proceed to step 1. Print:

> For an existing install, run `hermitd setup docker-setup` from a host terminal at the project root. For a first-time install, open Claude Code on the host and run `/hermitd:docker-setup`. To pair a channel later, run `hermitd setup channel-setup`. To check the running container from inside it, run `/hermitd:hermit-doctor`.

### 1. Prerequisites

Run the pre-flight probe once and parse its JSON: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/docker-preflight.ts "$(pwd)"`. The probe resolves a symlinked project root, because Claude Code keys auto memory by the real path. It returns `{ docker_version, config_exists, is_wsl, existing: {dockerfile, entrypoint, compose}, gitconfig_exists, memory: {path_key, seed_exists}, live_owner }`. Hold the result — Steps 4 and 5 reuse `gitconfig_exists` and `memory` instead of re-probing. Apply these gates:

1. If `docker_version` is null: "Docker isn't installed — grab it from https://docs.docker.com/get-docker/ and come back!"
2. If `config_exists` is false: "Run `/hermitd:hatch` first, then come back."
3. If `is_wsl` is true: abort — "Clone inside WSL2 (e.g. `/home/you/project`) and run from there."
4. If `live_owner` is non-null (`{ mode, age_secs }`): abort: "A live `<mode>` hermit owns this project's state (activity `<age_secs>`s ago). Stop it first with `hermitd stop` (run it from a separate terminal if this session *is* that hermit), then re-run this skill." Drop the parenthetical when `age_secs` is null. The container's entrypoint refuses to boot beside it and goes inert, so this must abort before anything is backed up, written, or built. Do not offer to stop it for the operator, and do not suggest `HERMIT_FORCE_BOOT=1`: that override is for split-state recovery, not for a hermit that is simply still running. If the operator reports that `hermitd-stop` itself refused ("No tmux session … but state activity Ns ago"), the recorded owner is a stale record, not a live hermit — the liveness it sees is this session's own; have them follow the `pgrep -af "claude --channels"` line `hermitd-stop` prints, kill any orphan it names, and re-run `hermitd-stop` once nothing is left.
5. If any of `existing.dockerfile` / `existing.entrypoint` / `existing.compose` is true:
   - List them, then ask with `AskUserQuestion` (header: "Docker files"): **No — keep existing** (abort; remove or rename manually, then re-run) / **Yes — back up** (move to docker-backup/ and regenerate).
   - "Yes — back up" → move to `docker-backup/`, continue
   - "No — keep existing" → abort
   - Never overwrite `.env` — only append missing vars (step 5).

### 1.5. Setup mode gate

Determine whether to run in **Quick** or **Advanced** mode.

**Argument-driven**: if invoked with the positional argument `quick` (e.g. `/hermitd:docker-setup quick`), skip the question below and run Quick directly. The operator can always re-invoke `/hermitd:docker-setup` without the arg later to drop into Advanced.

**Otherwise, ask:**

```
questions: [
  {
    header: "Setup mode",
    question: "How would you like to configure Docker?",
    options: [
      { label: "Quick", description: "OAuth + bridge networking, auto-mirror trusted plugins, build immediately" },
      { label: "Advanced", description: "Full wizard — pick auth, networking, every plugin, every package" }
    ]
  }
]
```

**Quick-mode contract — security non-negotiables.** Quick mode never bulk-accepts third-party plugins, never weakens the safelist, never skips the public-repo pre-flight, and never bypasses the write-time assertion. Those gates exist because that's the line where defaults stop being safe. Quick only auto-defaults the choices that have one obviously-correct answer (auth, networking, build-now) and the SAFE plugin batch (claude-plugins-official + gtapps/* — already vetted by the safelist). Minting the long-lived setup token is never one of those auto-defaulted choices — in both Quick and Advanced it's a post-login question at Step 8.

Branch on the choice for the rest of the skill:
- **Advanced** → continue at Step 2, asking every question.
- **Quick** → apply Quick defaults silently throughout (Step 2 auth+network, Step 7b SAFE mirror, Step 7b.packages safelisted-source auto-accept, Step 8 build-now). The Quick-specific behavior is called out inline at each downstream step.

## Step index

Continue in order. Read each file only when its phase starts. After compaction, re-read the current phase file before resuming the current step. Resolve names marked (Commands) in the Commands section above.

- Steps 2-7: [prepare.md](prepare.md)
- Steps 7b-7c: [plugins.md](plugins.md)
- Steps 8-9: [deploy.md](deploy.md)

## Notes

**Why `.hermit` suffix?** The project may already have its own `Dockerfile` / `docker-compose.yml`. Hermit-namespaced files avoid conflicts.

**Customizing the boot: `docker-entrypoint.hermit-local.sh`.** `docker-entrypoint.hermit.sh` is hermit-managed — `hermit-evolve` replaces it whenever upstream changes, so edits there are lost on upgrade (parked as a `.bak`, and re-homed into the sidecar automatically when a baseline is available). The supported place is `<project-root>/docker-entrypoint.hermit-local.sh`, which upgrades never touch. It is **sourced** at two points, with `HERMIT_ENTRY_PHASE` naming which: `pre-boot` (channel dirs exist, env resolved, before plugins install — extra packages, env, mounts) and `pre-launch` (immediately before `hermitd-start` — side services, last-second overrides). It inherits `set -euo pipefail`, so a failing command aborts the boot exactly as an in-file edit would: guard anything optional with `|| true`. It lives on the project bind mount, so edits apply on `hermitd restart` with no rebuild.

**Channel state: `*_STATE_DIR` env vars and bind-mounts.** Why MCP servers need OS env rather than `settings.local.json`, and why the channel state dir is bind-mounted rather than symlinked, are in [Always-On — channel state](../../docs/always-on.md). The one thing to carry while running this skill: pre-create each `.claude.local/channels/<plugin>/` on the host **before** `docker compose up`, or Docker creates it root-owned and the `claude` user can't write to it.

**Why a named volume for config?** The container gets its own `/home/claude/.claude` instead of sharing the host's, so container state (onboarding, auto-memory, plugin cache) never leaks into host interactive sessions. It persists across restarts; first run is slower while it populates.

**Want shared config instead?** Replace the `claude-config` named volume through `docker-compose.override.yml`: `- ${HOME}/.claude:${HOME}/.claude` and set `CLAUDE_CONFIG_DIR=${HOME}/.claude`. Not recommended — changes in either direction leak.

**Domain-plugin apt dependencies.** Declare system packages your plugin needs in a `## Docker apt dependencies` section in the plugin's hatch SKILL.md or a `DOCKER.md` at the plugin root. See step 7b.packages and [Build your agent: Docker dependencies](../../docs/build-your-agent.md#docker-dependencies).

**Why the three hardening stanzas (`no-new-privileges`, `cap_drop`, `pids_limit`)?** Full per-stanza weighting is in [Security — Container Hardening](../../docs/security.md#container-hardening). The only operational consequence while running this skill: an operator extending the container with services on privileged ports (<1024), setuid helpers, or high-PID workloads has to relax the relevant stanza explicitly.

**Want stronger isolation?** `/hermitd:docker-security` is an opt-in wizard that adds LAN containment with DNS policy (firewall + DNS sidecar with port-53 redirect for actual enforcement), a read-only root filesystem with smoke test, resource bounds with kernel hygiene sysctls, and a boot-time plugin-install audit log. Each toggle is verified against the live container and is fully reversible. **Note:** the LAN containment toggle is hard-skipped when `docker.network_mode: "host"` is in use — bridge networking required. See [Docker Security](../../docs/docker-security.md).
