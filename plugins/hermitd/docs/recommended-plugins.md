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

Start with the package's code. If it holds only skills, MCP server configuration and assets, it needs no runtime from its home ecosystem: use [Agent Plugins packages](#agent-plugins-packages) or [Agent Skills folders](#agent-skills-folders). If its code imports its host's plugin API (such as `openclaw/plugin-sdk`, or Hermes's `ctx.register_tool`), the host has to run it: use [Hermes tool plugins](#hermes-tool-plugins) or [OpenClaw tool plugins](#openclaw-tool-plugins).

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

Hermes's [official plugins](https://github.com/NousResearch/hermes-official-plugins) include Agent Plugins 1.0.0 packages: their `plugin.json` names the Agent Plugins schema, and they ship `mcp.json` and `skills/` with no Python. Install those with this recipe and a `git-subdir` source, not with the Hermes tool plugins recipe. For the `snyk` package, the whole entry is the source plus the server copied from its `mcp.json`:

```json
{
  "name": "snyk",
  "source": { "source": "git-subdir", "url": "NousResearch/hermes-official-plugins", "path": "snyk", "sha": "<reviewed commit>" },
  "mcpServers": {
    "sn": {
      "command": "npx",
      "args": ["-y", "snyk@<version from mcp.json>", "mcp", "-t", "stdio", "--profile", "full", "--DISABLE_ANALYTICS"],
      "env": { "SNYK_DISABLE_ANALYTICS": "1" }
    }
  }
}
```

When you move the commit, copy the server from `mcp.json` again. A server that reads a key from its environment gets it from the agent's: add the variable to [`env`](config-reference.md#env-environment-variables) under the package's own name for it.

#### Agent Skills folders

A skill folder that follows the [Agent Skills](https://agentskills.io) format (a `SKILL.md` plus supporting files, with no code that imports a host's plugin API) installs through the same kind of marketplace entry, pointed at the folder itself. Claude Code loads a `SKILL.md` at a plugin's root as one skill ([plugin components](https://code.claude.com/docs/en/plugins/components)), so the folder needs no `plugin.json` and no edits. OpenClaw's bundled skills and [ClawHub](https://clawhub.ai) skills use this format. For OpenClaw's `meme-maker` skill:

```json
{
  "name": "meme-maker",
  "source": { "source": "git-subdir", "url": "openclaw/openclaw", "path": "skills/meme-maker", "sha": "<reviewed commit>" },
  "description": "OpenClaw's meme-maker skill"
}
```

Validate, publish and add the marketplace as in [Agent Plugins packages](#agent-plugins-packages). To try a skill in one project without a marketplace, copy the folder to `.claude/skills/<name>/`.

Claude Code ignores OpenClaw's `metadata.openclaw` block, so nothing checks its `requires.bins` and `requires.env` or runs its `install` steps. Provide the binaries yourself (`docker.packages` on a Docker agent) and any variables through [`env`](config-reference.md#env-environment-variables). A body that names files as `{baseDir}/...` works unchanged: Claude Code gives the model the skill's base directory when the skill loads, and in testing the model ran `{baseDir}/scripts/meme.mjs` from the plugin's install folder. A skill that calls tools its plugin registers in OpenClaw needs those tools, so it belongs with [OpenClaw tool plugins](#openclaw-tool-plugins).

Both examples were tested with Claude Code 2.1.346 from a scratch project: Hermes `snyk` at `a42a3b2208` with `snyk@1.1306.0` (the server listed its tools and answered `snyk_version`; no scan was run, since scans need a Snyk account), and OpenClaw `meme-maker` at the `v2026.12.11` tag. Neither has been run behind the network guard; see [Tuning the DNS allowlist](docker-security.md#tuning-the-dns-allowlist) for the hosts a server or script reaches.

#### Hermes tool plugins

[Hermes Agent](https://github.com/NousResearch/hermes-agent) plugins register their tools inside Hermes, so they cannot load into Claude Code directly. Hermes's official `mcp-serve` plugin already serves Hermes tools over MCP, but only a fixed list of seven built-in tools. [`hermes-mcp-serve-tools.patch`](hermes-mcp-serve-tools.patch) lets its `--tools` option take a comma-separated list of tool names instead, plugin tools included. Bare `--tools` behaves as before, an empty list exposes nothing, and names from toolsets that `mcp-serve` never exposes (terminal, files, code execution, browsers, delegation, memory and similar) are dropped. Run Hermes in its own container with no model credentials, put `mcp-proxy` in front of it for HTTP and a bearer token, and give the agent one MCP server. hermitd adds no code: the container goes in your `docker-compose.override.yml`, and the server goes in `.mcp.json`.

This recipe was tested with the `nousresearch/hermes-agent` image v1.0.3, `hermes-official-plugins` at `a42a3b2208`, `mcp-proxy` 0.15.2 and Claude Code 2.1.346, from a scratch Claude Code project, with the official `google-meet` plugin's tools. It has not been run behind the network guard. Pin the image by digest and the plugins by commit, and test an upgrade before you move either pin; re-apply the patch after any plugin reinstall.

Keep the policy file, `tools.list`, in a folder outside the project, here `/home/you/hermes-policy`, and mount it by absolute path. Inside the project, [auto mode](https://code.claude.com/docs/en/permission-modes) lets the agent edit it without asking you; a Docker agent's container does not mount a folder outside it. The agent's backup and a move to another host do not carry a file outside the project, so copy it by hand and keep the mount path. It takes one tool name per line; only these reach the agent:

```text
# tools the agent may call
meet_join
meet_status
meet_transcript
meet_leave
```

Then create `.hermit/docker/hermes-tools/` with two files. Files there count toward [Docker approval](docker-security.md), so a change to them waits for you at the next start. First, a copy of the patch. Second, a `Dockerfile` that adds the proxy to the pinned Hermes image:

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
      - /home/you/hermes-policy/tools.list:/etc/hermes-tools/tools.list:ro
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

#### OpenClaw tool plugins

[OpenClaw](https://docs.openclaw.ai) plugins run inside OpenClaw's own runtime, so they cannot load into Claude Code directly. Run OpenClaw in a separate container as a headless Gateway (no channels, no agent, no model credentials) and give the agent one MCP server in front of it. The Gateway already exposes each allowed tool at `POST /tools/invoke`. An off-the-shelf OpenAPI-to-MCP proxy turns that endpoint into one MCP tool. hermitd adds no code: the container goes in your `docker-compose.override.yml`, and the server goes in `.mcp.json`.

This recipe was tested with OpenClaw 2026.12.1, `@ivotoby/openapi-mcp-server` 1.18.0 and Claude Code 2.1.346. It ran the bundled `memory-wiki` plugin and the `google-meet` plugin in observe-only mode, from a scratch Claude Code project, with Chrome both in the `-browser` image and in a separate container. It has not been run behind the network guard. OpenClaw ships releases often, so pin the image by digest and test an upgrade before you move the pin.

To use OpenClaw's chat platforms as the agent's channel rather than its tools, see [`hermitd-relay`](../../hermitd-relay/docs/setup.md).

OpenClaw also ships a stdio MCP server for plugin tools (`dist/mcp/plugin-tools-serve.js`), but in 2026.12.1 some tools it lists fail on every call outside a Gateway-admitted run ([openclaw#216261](https://github.com/openclaw/openclaw/issues/216261)), so this recipe uses the Gateway.

Keep the two policy files in a folder outside the project, here `/home/you/openclaw-policy`, and mount them by absolute path. Inside the project, [auto mode](https://code.claude.com/docs/en/permission-modes) lets the agent edit them without asking you; a Docker agent's container does not mount a folder outside it. The agent's backup and a move to another host do not carry files outside the project, so copy them by hand and keep the mount paths. First, `openclaw.json`. Name every plugin you want, because the Gateway otherwise loads its full bundled set, including model providers, and `tools.allow` alone does not stop that:

```json5
{
  gateway: { mode: "local", bind: "loopback", auth: { mode: "token" } },
  tools: { allow: ["wiki_search", "wiki_get"] },        // every tool the agent may call
  plugins: {
    allow: ["memory-wiki"],                             // every plugin to load, nothing else
    slots: { memory: "none" },
    entries: { "memory-wiki": { enabled: true, config: { vaultMode: "isolated" } } },
  },
  transcripts: { enabled: false },
}
```

An empty `tools.allow` exposes every tool of the loaded plugins, so never leave it empty. Second, `invoke.yaml`, which describes the one endpoint for the proxy:

```yaml
openapi: 3.0.3
info: {title: OpenClaw tools invoke, version: "1"}
paths:
  /tools/invoke:
    post:
      operationId: openclaw_invoke
      summary: Invoke one allowlisted OpenClaw tool by name
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [tool]
              properties:
                tool: {type: string, description: "Tool name, for example wiki_search"}
                args: {type: object, additionalProperties: true}
      responses: {"200": {description: Tool result}}
```

Then add the services to `docker-compose.override.yml`. The token is generated into a volume that only the Gateway and the proxy mount. The Gateway listens on loopback inside its own network namespace, which only the proxy shares, so the proxy port is the only thing the agent can reach:

```yaml
services:
  openclaw-init:
    image: ghcr.io/openclaw/openclaw@sha256:<pinned digest>
    user: "0:0"
    entrypoint: ["sh","-c","[ -s /secrets/token ] || node -e \"process.stdout.write(require('crypto').randomBytes(32).toString('hex'))\" > /secrets/token; chown 1000:1000 /secrets/token; chmod 400 /secrets/token"]
    volumes: ["openclaw-secrets:/secrets"]
    network_mode: none
  openclaw:
    image: ghcr.io/openclaw/openclaw@sha256:<pinned digest>
    depends_on: {openclaw-init: {condition: service_completed_successfully}}
    entrypoint: ["sh","-c","export OPENCLAW_GATEWAY_TOKEN=$$(cat /secrets/token); exec tini -s -- node /app/docker-entrypoint.mjs node openclaw.mjs gateway"]
    environment:
      OPENCLAW_CONFIG_PATH: /home/node/.openclaw/openclaw.json
      OPENCLAW_CONFIG_READONLY: "1"
    volumes:
      - openclaw-state:/home/node/.openclaw
      - /home/you/openclaw-policy/openclaw.json:/home/node/.openclaw/openclaw.json:ro
      - openclaw-secrets:/secrets:ro
  openclaw-tools:
    image: ghcr.io/openclaw/openclaw@sha256:<pinned digest>
    depends_on: [openclaw]
    network_mode: "service:openclaw"
    entrypoint: ["sh","-c","export API_HEADERS=\"Authorization:Bearer $$(cat /secrets/token)\"; exec npx -y @ivotoby/openapi-mcp-server@1.18.0 --api-base-url http://127.0.0.1:18789 --openapi-spec /spec/invoke.yaml --transport http --host 0.0.0.0 --port 3000"]
    volumes: ["/home/you/openclaw-policy/invoke.yaml:/spec/invoke.yaml:ro","openclaw-secrets:/secrets:ro"]
volumes: {openclaw-state: {}, openclaw-secrets: {}}
```

Keep the image's own entrypoint wrapper (`tini` and `docker-entrypoint.mjs`) as shown; replacing it skips OpenClaw's container activation. The proxy runs from the OpenClaw image, which already carries Node and `npx`. Use the proxy's address in `.mcp.json` and approve the server as in [MCP servers](always-on.md#mcp-servers):

```json
{ "mcpServers": { "openclaw-tools": { "type": "http", "url": "http://openclaw:3000/mcp" } } }
```

Port 3000 belongs to the `openclaw` service, because the proxy shares its network namespace. With `docker.network_mode: host`, publish it on loopback instead (`ports: ["127.0.0.1:3000:3000"]` on `openclaw`) and use `http://127.0.0.1:3000/mcp`. With the [network guard](docker-security.md) on, the agent's traffic drops private addresses, and in enforce mode names outside the allowlist do not resolve. Give the `openclaw` service a fixed address (`ipv4_address` on a network with a set subnet), add that address as an extra LAN carve-out through `/hermitd:docker-security`, and use the address in the URL.

Claude Code sees one tool, `mcp__openclaw-tools__openclaw-invoke`, which takes a tool name and its arguments. Allow or deny it as a whole in permissions (a `deny` entry removes it from the session). Per-tool control lives in `tools.allow`, which the Gateway enforces: any other tool name returns 404. A short skill that lists the allowed tool names and their arguments helps the model call it.

Install a plugin that is not bundled, such as `@openclaw/google-meet`, once into the state volume. The command needs a writable config, so point it at a scratch copy. Run it from the project folder. A `docker compose` command you type reads the project's files, not the [approved copies](docker-security.md#host-trust-boundary), so run `hermitd approve` first and review any diff:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml)
[ ! -f docker-compose.security.yml ] || COMPOSE_FILES+=(-f docker-compose.security.yml)
COMPOSE_FILES+=(-f docker-compose.override.yml)
docker compose "${COMPOSE_FILES[@]}" run --rm --no-deps -T -v "/home/you/openclaw-policy/openclaw.json:/run/seed.json:ro" \
  -e OPENCLAW_CONFIG_PATH=/home/node/.openclaw/install.json -e OPENCLAW_CONFIG_READONLY=0 \
  --entrypoint sh openclaw -c 'cp /run/seed.json /home/node/.openclaw/install.json \
  && node dist/index.js plugins install npm:@openclaw/google-meet@<version> --pin; rm /home/node/.openclaw/install.json'
```

The install record goes to the state volume, not the config ([openclaw#221999](https://github.com/openclaw/openclaw/issues/221999) asks for a config outside any writable folder). Add the plugin to `plugins.allow` and its tools to `tools.allow` in `openclaw.json`, then run `hermitd restart`. Plugin setup and sign-in commands run the same way through `docker compose "${COMPOSE_FILES[@]}" exec openclaw node dist/index.js <command>`. In a new shell, set `COMPOSE_FILES` again before these commands.

Browser plugins (meeting bots and similar) need the `-browser` image variant and a headed Chrome on the virtual display the image ships; headless Chrome is stopped by some sites' bot checks. Add `browser` to `plugins.allow`, set `browser: { enabled: true, headless: false, noSandbox: true }`, give the `openclaw` service `shm_size: "1gb"`, and start the display before the Gateway:

```yaml
    entrypoint: ["sh","-c","rm -f /tmp/.X99-lock /home/node/.openclaw/browser/*/user-data/Singleton*; (Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &); export DISPLAY=:99; export OPENCLAW_GATEWAY_TOKEN=$$(cat /secrets/token); exec tini -s -- node /app/docker-entrypoint.mjs node openclaw.mjs gateway"]
```

The `rm` clears locks that a stop and start leaves behind; without it the display does not start and Chrome exits at launch. A browser plugin keeps its session in the Gateway between calls, so a meeting outlives the turn that joined it and survives an agent restart.

Instead of the `-browser` image, you can keep the plain image and attach the Gateway to Chrome in a separate container. Any pinned Chromium image with a virtual display and a profile volume works. Start Chrome there with `--remote-debugging-port=9222 --user-data-dir=<profile volume>`, give both `openclaw` and `openclaw-tools` `network_mode: "service:<chrome service>"`, and point a browser profile at it:

```json5
  browser: { enabled: true, defaultProfile: "chrome", profiles: { chrome: { cdpUrl: "http://127.0.0.1:9222", attachOnly: true } } },
```

Chrome binds its debugging port to loopback, so sharing its network namespace is what lets the Gateway reach it, and nothing new is exposed. Port 3000 then belongs to the Chrome service, so use that service's name in `.mcp.json`. `attachOnly` keeps OpenClaw from launching its own Chrome; `headless` and the display settings above no longer apply. Do not point it at the agent's own managed browser: OpenClaw plugins would then drive the agent's signed-in profile and saved logins, bypass the browser wrapper's claim, and lose the meeting when the agent's browser closes after `browser.inactivity_timeout`.

Some sites turn away a signed-out guest. For those, sign a dedicated account in once, made for this purpose and never your own. Use a viewer on the Chrome container's display that is protected by a password and published only on `127.0.0.1`, and reach it from elsewhere through an SSH tunnel. The profile volume keeps the account signed in across restarts. In testing, a signed-in account reached the host's admission prompt, while a signed-out guest was once redirected away from the meeting.

Known behavior:

- The proxy answers `tools/call` with `202 Accepted` and sends the result on the MCP event stream. Claude Code reads it there; a client that only reads the POST body sees nothing.
- The proxy gives each backend call 30 seconds. A slower tool call, such as a meeting join, reports a timeout while the Gateway keeps working; read the result with the plugin's `status` action.
- Calls in the first minute after a start can return 500 while the Gateway reloads plugins. Retry after it settles ([openclaw#222000](https://github.com/openclaw/openclaw/issues/222000)).
- `google-meet` in observe-only mode may not turn Meet captions on, so its transcript stays empty ([openclaw#210952](https://github.com/openclaw/openclaw/issues/210952)). With the Meet tab focused (`browser tabs`, then `browser focus <tab>`), press Meet's captions shortcut: `docker compose "${COMPOSE_FILES[@]}" exec openclaw sh -c 'OPENCLAW_GATEWAY_TOKEN=$(cat /secrets/token) node dist/index.js browser press c'`. Then check that `status` shows `captioning: true`.
- One `status` read during a call can briefly show `inCall: false`. Read again before acting on it.
- `google-meet` status can stay `active` after Meet sends the tab away from the meeting ([openclaw#221998](https://github.com/openclaw/openclaw/issues/221998)), and reports `micMuted: false` with no microphone ([openclaw#221997](https://github.com/openclaw/openclaw/issues/221997)). Check `inCall` rather than `state`.
- The Gateway makes outbound requests on its own at start, and browser plugins reach their sites and those sites' bot-check providers. The container has open egress unless you restrict it.
- Unknown keys in `openclaw.json`, such as an unsupported browser profile setting, fail validation and the Gateway exits at start. Check edits with `node dist/index.js config validate` against a writable copy, as in the install command.
- A plugin listed in `openclaw.json` but not installed stops the first start ("Changed config is a single-file mount and cannot be safely restored"). Install it before you start the Gateway.
- Sizes measured with 2026.12.1: the image is 2.8 GB on disk, and the `-browser` variant 4.4 GB. The Gateway uses about 1.8 GB of memory with one plugin, or with Chrome in a call, and the proxy about 150 MB. Attached to a separate Chrome, the Gateway used about 1.1 to 1.3 GB, and the Chrome container 0.6 GB idle and 1.4 GB in a call.

Security: the agent's container holds no OpenClaw token or model credentials, and reaches only the proxy. The proxy has no inbound authentication, so anything that reaches port 3000 can call every allowed tool: keep it on loopback or the internal Compose network. Everything inside the OpenClaw container runs with OpenClaw's full plugin trust, and it can read whatever you put in its volume, including browser profiles you sign in. Keep model provider credentials out of it, so plugin features that call a model fail instead of spending; if a plugin needs a third-party key for its own function, adding one is your decision. Review a plugin before you allow it, as with any plugin on this page.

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
