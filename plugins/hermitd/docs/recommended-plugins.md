# Recommended Plugins

How Hermit handles third-party plugins. Hermit ships no standing recommendations — this page covers the mechanism for the plugins *you* choose to install alongside it.

> **Disclaimer:** Hermit does not vet, audit, or take responsibility for any plugin — including official ones. Plugins run with the same permissions as Hermit. Operators who use `bypassPermissions` for fully unattended Docker operation grant plugins full unrestricted execution. You are responsible for evaluating any plugin you install. Review the plugin's source, understand what it does, and only install plugins you trust.

Nothing is pre-shipped or pre-configured. During `/docker-setup`, you're asked whether to mirror each plugin already installed on the host into the container. Only plugins you explicitly opt into are added to your config and installed on container boot. You can manage them anytime with `/hermit-settings docker`.

**Hermit recommends no plugins by default.** Earlier versions offered a set of official Anthropic plugins at hatch (a codebase-automation recommender, a CLAUDE.md auditor, a skill builder, a feature-development scaffold). Claude Code now covers the same ground natively: the built-in `Plan`/`Explore` agents handle codebase research, auto-memory captures session learnings without touching CLAUDE.md, `/doctor` proposes CLAUDE.md trims once a file grows unwieldy, and the model authors a new skill directly from a procedure brief. Every installed plugin's skill descriptions are also paid on every API call an always-on hermit makes, so the bar for a standing recommendation is high. If you want one of the retired plugins anyway, install it yourself and register a routine, or a session check for task-completion work, as described below.

---

## Third-Party Plugins

The entrypoint installs every enabled entry in `docker.recommended_plugins`, regardless of marketplace. This includes domain hermits (e.g. `hermitd-homeassistant`) and any other third-party plugin.

The safety gate is at **configuration time**: entries only land in `docker.recommended_plugins` when the operator explicitly confirms the mirrored plugin list during `/docker-setup` or `/hermit-settings docker`, or confirms the exact channel plugin and repository through **Other** in `/hermitd:channel-setup`. Docker setup mirrors the host-installed list; channel setup confirms that the selected plugin runs code locally and is installed at every container start. Channel setup uses the gated `channel-register` verb and requires `hermitd restart --build` for activation.

> **Reminder:** Plugins run with the same permissions as Hermit. If you use `bypassPermissions` for fully unattended Docker operation, this means full unrestricted execution. Only add plugins you trust.

### Trust model

1. **Preselection safelist.** During `/docker-setup`, only plugins from `claude-plugins-official` or any `gtapps/*` marketplace (hermit's own org) are preselected. Third-party and unknown-source plugins are shown deselected — the operator must explicitly opt in. This prevents careless click-through from auto-installing arbitrary code.

2. **No re-confirmation on rebuild.** Once an entry is in `config.json`, the entrypoint installs it on every fresh volume without prompting again. If a marketplace repo is compromised between the original install and a later rebuild, the container will silently pull the updated version. Review `docker.recommended_plugins` periodically with `/hermit-settings docker`, and remove entries you no longer trust.

3. **`org/repo` validation.** Marketplace sources written to `config.json` must match `^[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*$`. Typos or junk values are rejected before landing in config.

### Adding a plugin after initial setup

Use `/hermit-settings docker` to add a plugin to `docker.recommended_plugins`:

```bash
add superpowers obra/superpowers-marketplace
```

Then restart the container to install it:

```bash
hermitd restart
```

### Reusing packages from other ecosystems

Some plugin formats outside Claude Code install without converting any file: a marketplace entry you write supplies what Claude Code does not read from the package. Each entry below covers one format.

#### Agent Plugins packages

[Agent Plugins](https://agent-plugins.org) 1.0.0 packages ship a root `plugin.json`, skills under `skills/<name>/SKILL.md`, and MCP servers in a root `mcp.json`. If the package also ships `.claude-plugin/`, install it like any Claude Code plugin and skip this recipe.

Otherwise, list the package in a marketplace you own, with the package as the entry's source. Claude Code finds the skills by layout, treats the entry as the manifest when the package has no `.claude-plugin/plugin.json`, and starts the MCP servers declared inline in the entry ([manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference), [marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference)). The package files stay untouched. Map the package like this:

| Agent Plugins 1.0.0 | Marketplace entry |
|---|---|
| `plugin.json` `name`, `version`, `description` | Same fields on the entry. The rest of `plugin.json`, including `extensions` and namespace directories, is ignored. |
| `skills/` | Nothing to do. Skills load as `<plugin>:<skill>`. |
| `mcp.json` | Not read by Claude Code. Copy each server into the entry's `mcpServers`. |
| stdio `command` `./bin/x` | `${CLAUDE_PLUGIN_ROOT}/bin/x`. A literal `./bin/x` fails to start. |
| `${PLUGIN_ROOT}`, `${PLUGIN_DATA}` in `args` and `env` | `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_DATA}` |
| `PLUGIN_ROOT`, `PLUGIN_DATA` in the server's environment | Add both to `env` with the values above. Claude Code sets only the `CLAUDE_`-prefixed names. |
| stdio `cwd` | No equivalent. Claude Code drops a `cwd` key at install, and the server runs in the directory Claude Code was started in, not the plugin root. A server that relies on its working directory does not work through this recipe. |
| `type: "streamable-http"` | `type: "http"`. `sse`, `url` and `headers` stay as they are. |

Example entry, translated from the spec's `local-validator` server and pinned to a reviewed commit:

```json
{
  "name": "reports-plugin",
  "source": { "source": "github", "repo": "upstream-org/reports-plugin", "sha": "<reviewed commit>" },
  "version": "1.2.0",
  "description": "Copied from the package's plugin.json",
  "mcpServers": {
    "local-validator": {
      "command": "${CLAUDE_PLUGIN_ROOT}/bin/validator",
      "args": ["--data", "${CLAUDE_PLUGIN_DATA}/validator"],
      "env": {
        "CONFIG": "${CLAUDE_PLUGIN_ROOT}/config.json",
        "PLUGIN_ROOT": "${CLAUDE_PLUGIN_ROOT}",
        "PLUGIN_DATA": "${CLAUDE_PLUGIN_DATA}"
      }
    }
  }
}
```

Check the marketplace with `claude plugin validate <marketplace dir>` before you push it. To reach a Docker agent, keep the marketplace in a GitHub repository you own and point each entry at the upstream package with a `github` or `git-subdir` source. Then add `<plugin> <your-org>/<your-marketplace-repo>` through `/hermit-settings docker`, since `docker.recommended_plugins` accepts only `org/repo` marketplaces. If managed settings set `strictKnownMarketplaces`, your marketplace repository must be on that allowlist.

Translating a package is not a review: the trust model above applies, so read the package source, including any server code, before you add it. Agent Plugins 1.1.0 hooks are not covered.

#### Hermes tool plugins

[Hermes Agent](https://github.com/NousResearch/hermes-agent) plugins register their tools inside Hermes, so they cannot load into Claude Code directly. Hermes's official `mcp-serve` plugin already serves Hermes tools over MCP, but only a fixed list of seven built-in tools. [`hermes-mcp-serve-tools.patch`](hermes-mcp-serve-tools.patch) lets its `--tools` option take a comma-separated list of tool names instead, plugin tools included. Bare `--tools` behaves as before, an empty list exposes nothing, and names from toolsets that `mcp-serve` never exposes (terminal, files, code execution, browsers, delegation, memory and similar) are dropped. Run Hermes in its own container with no model credentials, put `mcp-proxy` in front of it for HTTP and a bearer token, and give the agent one MCP server. hermitd adds no code: the container goes in your `docker-compose.override.yml`, and the server goes in `.mcp.json`.

This recipe was tested with the `nousresearch/hermes-agent` image v1.0.3, `hermes-official-plugins` at `a42a3b2208`, `mcp-proxy` 0.15.2 and Claude Code 2.1.346, from a scratch Claude Code project, with the official `google-meet` plugin's tools. It has not been run behind the network guard. Pin the image by digest and the plugins by commit, and test an upgrade before you move either pin; re-apply the patch after any plugin reinstall.

Create `.hermit/docker/hermes-tools/` with three files. Files there count toward [Docker approval](docker-security.md), so a change to them waits for you at the next start. First, a copy of the patch. Second, `tools.list`, one tool name per line; only these reach the agent:

```text
# tools the agent may call
meet_join
meet_status
meet_transcript
meet_leave
```

Third, a `Dockerfile` that adds the proxy to the pinned Hermes image:

```dockerfile
FROM nousresearch/hermes-agent@sha256:<pinned digest>
USER root
RUN /opt/hermes/.venv/bin/python -m venv /opt/mcp-proxy \
 && /opt/mcp-proxy/bin/pip install --no-cache-dir mcp-proxy==0.15.2 \
 && ln -s /opt/mcp-proxy/bin/mcp-proxy /usr/local/bin/mcp-proxy
```

Add a random token to `.env` (for example `HERMES_TOOLS_TOKEN=` followed by the output of `openssl rand -hex 32`). The agent receives it through `env_file`, and the proxy checks it on every request. Then add the service to `docker-compose.override.yml`:

```yaml
services:
  hermes-tools:
    build: .hermit/docker/hermes-tools
    command: ["sh", "-c", "exec mcp-proxy --host 0.0.0.0 --port 8765 --allowed-host hermes-tools:8765 --pass-environment -- hermes mcp-serve --tools-only --tools \"$$(grep -v -e '^#' -e '^$$' /etc/hermes-tools/tools.list | paste -sd, -)\""]
    environment:
      MCP_PROXY_AUTH_TOKEN: ${HERMES_TOOLS_TOKEN:?set HERMES_TOOLS_TOKEN in .env}
    volumes:
      - hermes-tools-data:/opt/data
      - ./.hermit/docker/hermes-tools/tools.list:/etc/hermes-tools/tools.list:ro
    mem_limit: 3g
    shm_size: 1g
    restart: unless-stopped
volumes:
  hermes-tools-data: {}
```

The image's own entrypoint starts the command as its unprivileged `hermes` user and keeps Hermes's state in the volume. The proxy strips its token from the Hermes process's environment. Install the plugins once into the volume, at a commit you reviewed, and apply the patch:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml)
[ ! -f docker-compose.security.yml ] || COMPOSE_FILES+=(-f docker-compose.security.yml)
COMPOSE_FILES+=(-f docker-compose.override.yml)
hx() { docker compose "${COMPOSE_FILES[@]}" run --rm --no-deps -T "$@"; }
SHA=<reviewed 40-character commit of NousResearch/hermes-official-plugins>
hx hermes-tools hermes plugins install NousResearch/hermes-official-plugins/mcp-serve --ref "$SHA" --enable --yes-deps
hx hermes-tools hermes plugins install NousResearch/hermes-official-plugins/google-meet --ref "$SHA" --enable --yes-deps
hx -v "$PWD/.hermit/docker/hermes-tools/hermes-mcp-serve-tools.patch:/tmp/tools.patch:ro" hermes-tools \
  sh -c 'cd /opt/data/plugins && git apply /tmp/tools.patch'
```

The image has no `patch` command, so the patch goes through `git apply`. Run `hermitd restart` and approve the changed override, `.env` variable and files. Add the server to `.mcp.json` and approve it as in [MCP servers](always-on.md#mcp-servers):

```json
{
  "mcpServers": {
    "hermes-tools": {
      "type": "http",
      "url": "http://hermes-tools:8765/mcp",
      "headers": { "Authorization": "Bearer ${HERMES_TOOLS_TOKEN}" }
    }
  }
}
```

Claude Code sees each listed tool on its own, as `mcp__hermes-tools__<tool>`. `tools.list` is the enforcement: a name that is not on it is unknown to the server. In permissions, `allow` the tools the agent may call without asking, for example `mcp__hermes-tools__meet_status`; any other tool from the server follows the agent's permission mode like any tool without a rule. A `deny` entry for one tool removes it from the session without a bridge restart.

With `docker.network_mode: host`, publish the port on loopback instead (`ports: ["127.0.0.1:8765:8765"]`), add `--allowed-host 127.0.0.1:8765` to the command, and use `http://127.0.0.1:8765/mcp`. With the [network guard](docker-security.md) on, the agent's traffic drops private addresses, and in enforce mode `hermes-tools` does not resolve. Give the service a fixed address (`ipv4_address` on a network with a set subnet), add that address as an extra LAN carve-out through `/hermitd:docker-security`, add `--allowed-host <address>:8765`, and use the address in the URL.

Known behavior:

- The bridge takes about 20 seconds to start. A Claude Code session that connects in that window fails to reach the server; reconnect with `/mcp` or start a new session.
- Messages from the Hermes process, including the warning for a dropped tool name, do not reach `docker logs`. Check what the server offers with `/mcp` or a `tools/list` call.
- `web_search` and `web_extract` work without any key through a keyless search backend, and make outbound requests if you list them. `ctx.llm`, the model access Hermes gives plugins, fails because the container has no model provider.
- `google-meet` joined and tracked its bot across calls, but Google Meet showed its guest "You can't join this video call" before any knock in six attempts, headless and headed on a virtual display. Joining as a signed-in account (`hermes meet auth`, which needs a headed login) was not tested.
- Sizes measured with v1.0.3: the image with the proxy is 4.8 GB on disk. The bridge uses about 240 MB of memory idle and about 360 MB after a meeting bot ran; memory during a call was not measured.

Security: the agent's container reaches only the proxy, with its own token, and holds no Hermes state. Everything inside the Hermes container runs with Hermes's full plugin trust and can read its volume, including any saved sign-in. Keep model provider credentials out of it, so plugin features that call a model fail instead of spending. If a plugin needs a third-party key for its own function, adding one is your decision; use the plugin's own variable name (such as `HERMES_MEET_REALTIME_KEY`), never a provider name such as `OPENAI_API_KEY`, which Hermes could also use for model calls. The container has open egress unless you restrict it. Review a plugin before you install it, as with any plugin on this page.

---

## Config Format

Each entry in `docker.recommended_plugins`:

| Field | Type | Description |
|-------|------|-------------|
| `plugin` | string | Plugin name (left side of `@` in `claude plugin list` output) |
| `marketplace` | string | Marketplace `org/repo`, passed as `claude plugin install <plugin> --marketplace <org/repo>` (e.g. `"anthropics/claude-plugins-official"`, `"obra/superpowers-marketplace"`), which adds the marketplace on first boot. |
| `scope` | string | `"project"` or `"local"` |
| `enabled` | boolean | Install on boot when `true` |

See [Config Reference](config-reference.md#recommended_plugins-entry-schema) for defaults.

---

## Automatic Skill Invocation

Periodic plugin checks use ordinary `config.json.routines` entries. For example:

```json
{"id":"my-check","schedule":"5 9 * * 1","skill":"hermitd:reflect --check-id my-check --check my-plugin:my-audit-skill","enabled":true}
```

Manage these with `/hermit-settings routines`, then run `/hermitd:hermit-routines load`. Each fire evaluates that skill's findings through reflection gates; a quiet result creates no proposal. An optional pre-wake gate can skip the wake when a deterministic check finds no work. See [Routine Authoring](routine-authoring.md).

**Session checks** run at task completion before the idle transition. Hatch starts `scheduled_checks` as an empty list. Use `/hermit-settings scheduled-checks` to list, enable, disable, remove, or add session entries:

```
add <id> <plugin> <skill> session
```

All enabled session checks run once per task completion. Unavailable or failing skills are skipped so they do not block finalization. Both routines and session checks can be disabled or removed at any time.

---

## Managing Plugins

| Task | How |
|------|-----|
| Enable during Docker setup | `/docker-setup` wizard step 7b |
| Enable/disable after setup | `/hermit-settings docker` |
| Check what's installed | `docker exec <container> claude plugin list` |
| Force reinstall | Remove the cache dir and restart: `hermitd restart` |
