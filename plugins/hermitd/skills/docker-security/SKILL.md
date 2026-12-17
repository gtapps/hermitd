---
name: docker-security
description: Opt-in advanced Docker security hardening beyond the docker-setup baseline — LAN containment with DNS policy, resource bounds with kernel-hygiene sysctls, a boot-time plugin install audit log, and a credential proxy that keeps API keys for mapped hosts outside the container. Applied as a reversible docker-compose overlay (does not touch the base compose file) and verified against the live container. Run after /docker-setup; requires bridge networking.
disable-model-invocation: true
---

# Docker Security

Advanced hardening for already-deployed agent containers. Each toggle is opt-in, presented with honest cost/benefit framing, and applied as a `docker-compose.security.yml` overlay that the `hermitd-docker` wrapper auto-detects. Reversal: re-run and answer No to every prompt, or turn the toggles off under `docker.security` in config and run `hermitd restart`.

**Tone:** Honest about tradeoffs. Tell operators what each toggle does AND does not protect. Do not oversell.

Each step's commands depend on the previous step's answer, so run them in order.

Templates live in `${CLAUDE_SKILL_DIR}/../../state-templates/docker/security/`.

## Trust model framing (read to operator at the start of step 2)

> Installing a plugin runs that plugin's hooks and skills with the same authority as hermit. The container hardening here reduces what a *compromised* plugin can do to the host kernel and your local network — it does not vet the plugin's intent, sandbox its file access within the project, or prevent it from acting on your behalf via the agent. A malicious or careless plugin still runs as you.
>
> **Honest limitation:** DNS policy below blocks domain-based exfil/C2. In log-only mode it cannot stop direct-IP egress to a hardcoded public address; enforce mode drops connections to addresses no allowed name returned, except carve-outs.

## Commands

- `resolve-siblings`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/resolve-siblings.ts "$(pwd)" --role siblings`
- `mcp-hosts`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/render-security-overlay.ts mcp-hosts <PROJECT_ROOT>`
- `render-templates`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/render-docker-templates.ts" <project-root>`
- `pick-subnet`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/render-security-overlay.ts pick-subnet <PROJECT_ROOT>`
- `check-subnet`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/render-security-overlay.ts pick-subnet <PROJECT_ROOT> --candidate <cidr>`
- `render-overlay`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/render-security-overlay.ts render <PROJECT_ROOT>`
- `stack-status`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/lib/compose-files.ts" "$(pwd -P)" "" ps --status running --format '{{.Service}}'`
- `verify-security`: `bun "${CLAUDE_PLUGIN_ROOT}/scripts/lib/compose-files.ts" "$(pwd -P)" "" exec -T hermit sh -s < "${CLAUDE_PLUGIN_ROOT}/state-templates/docker/security/verify-security.sh"`

## Plan

### 0. Refuse to run inside the hermit container

This skill is host-only — it writes a `docker-compose.security.yml` overlay on the host and recreates the container with stronger isolation.

Run: `[ -f /.dockerenv ] || [ -f /run/.containerenv ] && echo container || echo host`

If the output is `container`, **stop immediately** — do not proceed to step 1. Print:

> Run `hermitd setup docker-security` from a host terminal at the project root. To inspect live security inside the container, run `/hermitd:hermit-doctor`.

For every direct Compose command, rebuild `COMPOSE_FILES` immediately before use in the same Bash call:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml)
[ ! -f docker-compose.security.yml ] || COMPOSE_FILES+=(-f docker-compose.security.yml)
[ ! -f docker-compose.override.yml ] || COMPOSE_FILES+=(-f docker-compose.override.yml)
```

Use `docker compose "${COMPOSE_FILES[@]}"`: base, security overlay, then operator override. Re-evaluate after writing either overlay.

### 1. Prerequisites

1. Read `.hermit/config.json`. If missing: "Run `/hermitd:hatch` first." Stop.
2. Verify `docker-compose.hermit.yml` exists at the project root. If missing: "Run `/hermitd:docker-setup` first." Stop.
3. **Docker daemon check**: run `timeout 10s docker info >/dev/null 2>&1`. If it fails or times out: tell the operator "Docker daemon is not reachable or timed out. Start Docker before re-running `/docker-security`." Stop.
4. Read `docker.network_mode` from config (default: `"bridge"`). If `"host"`, set `HOST_NETWORK_MODE=true` and surface to operator: "Detected `network_mode: host` in your config. The LAN containment toggle (Prompt 1) will be skipped — it would replace host mode and break your HA / host-bound service access. Resource bounds (Prompt 2) will not apply network sysctls in host mode either; Docker rejects them and the container would fail to start."
5. **Detect hermit ports**: run `timeout 10s docker compose "${COMPOSE_FILES[@]}" config --format json 2>/dev/null` and parse `.services.hermit.ports`. Store as in-memory `detected_hermit_ports` (array of long-form Compose port objects: `{target, published, host_ip, protocol, mode}`). If the command fails or returns no JSON, scan the selected Compose files for `ports:` keys and set `detected_hermit_ports_unparsed=true` if found. Either way, a non-empty result means ports are present.
6. Check whether the container is currently running: `docker compose "${COMPOSE_FILES[@]}" ps --status running --format '{{.Service}}' 2>/dev/null | grep -x hermit`. If absent, tell the operator "The wizard will write the overlay. Start the container with `hermitd start --build` before live verification."
7. Read current `docker.security.*` from config.json. Also read `sandbox.enabled` from the target settings file (same `hatch_target` routing as hatch/docker-setup: `hatch_target == "local"` → `.claude/settings.local.json`; else → `.claude/settings.json`) — display only, hermit does not configure this key. Print a "current posture" summary. Example:

   ```
   Current security posture:
     LAN containment: off
     Resource bounds: off
     Audit log: off
     Credential proxy: off

   Baseline (always on):
     cap_drop: ALL, no-new-privileges, pids_limit: 2048

   Sandbox (bash tool isolation, operator-managed via /sandbox):
     enabled: true  (or: false / not configured)
   ```

### 2. Trust model framing

Print the trust-model paragraph from the top of this file (the blockquote). Then continue.

## Step index

Continue in order. Read each file only when its phase starts. After compaction, re-read the current phase file before resuming the current step. Resolve names marked (Commands) in the Commands section above.

- Steps 3-5a: [prompts.md](prompts.md)
- Steps 6-9: [apply.md](apply.md)

## Notes

**Reversal, limitations, DNS allowlist tuning, and design rationale**: see [docs/docker-security.md](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/docker-security.md).
