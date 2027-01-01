# Docker Security — Advanced Hardening

`hermitd setup docker-security` opens the opt-in wizard for stronger container isolation beyond the default `cap_drop: ALL`, `no-new-privileges` and `pids_limit: 2048` settings. The wizard saves your choices under `docker.security` in `config.json`. `hermitd start`, `restart` and `update` render `docker-compose.security.yml` and the netguard files from that config inside the approved copy, so the overlay is part of the Docker inputs the host checks for approval.

> **Trust model.** Installing a plugin runs that plugin's hooks and skills with the same authority as hermit. The hardening here reduces what a *compromised* plugin can do to the host kernel and your local network — it does not vet the plugin's intent, sandbox its file access within the project, or prevent it from acting on your behalf via the agent. A malicious or careless plugin still runs as you. See [Plugin Security](security.md#plugin-security).

## When to run it

- You run hermit on a home or office machine alongside HA, NAS, printer, personal laptops, etc. (LAN containment is the headline gain.)
- You're worried about an injected prompt or a compromised plugin exfiltrating data via DNS or scanning your local network.
- You want kernel-level guarantees on top of the agent-level deny patterns.

## When *not* to run it

- You use `docker.network_mode: "host"` and need host-bound services to remain reachable. The wizard will hard-skip the LAN containment prompt; the other toggles still apply.
- You run an arbitrary dev workflow that hits many third-party domains (e.g. multiple package ecosystems beyond npm/pypi/github). The strict DNS allowlist will break things until you tune it. Use **log-only mode** instead and tune over a few days before flipping to enforce.

## Managed browser

New and existing Docker hermits include a browser through hatch or upgrade unless `browser.enabled` is false or the Dockerfile already installs `agent-browser`. Decline through `/hermitd:hermit-settings`, then run `hermitd update` to remove it. Full parallel use needs 4 GiB; the resource wizard defaults to `4g`. Docker Desktop's VM and the WSL 2 VM each default to 50% of host memory shared by all containers, so an 8 GiB host needs that limit raised in Docker Desktop's Resources settings or `.wslconfig`.

DNS enforce mode limits the browser, like every other process, to addresses resolved by allowlisted names and explicit carve-outs. A page can still send data to any allowlisted host. Chrome renders arbitrary pages with `--no-sandbox` beside the agent's credentials, and the browser supports [saved logins for agent-owned accounts](how-to-use.md#browser-tasks). With `browser.temporary_links` on, enforce mode also allows `trycloudflare.com` and `argotunnel.com` from the next `hermitd restart`, for every process in the container. Metadata URL checks provide an additional guard. Host Chrome keeps its own sandbox; avoid shared hosts because local users can reach debugging ports and forge loopback viewer headers. Tailnet peers were not tested; `100.64.0.0/10` is not in netguard's drop list.

## What each toggle does

| Toggle | What it does | Real teeth? |
|--------|--------------|-------------|
| **LAN containment + DNS policy** (Prompt 1) | Spins up a `hermit-netguard` Alpine sidecar with nftables + dnsmasq. Hermit shares the sidecar's network namespace via `network_mode: "service:hermit-netguard"`. nftables drops RFC1918 + link-local egress AND redirects all egress :53 to local dnsmasq for actual DNS-policy enforcement. In enforce mode, outbound connections go only to addresses that allowlisted names resolved and to carve-outs (see [limitations](#documented-limitations)). | **Yes — categorical.** Today: a compromised hermit on your home network can scan your router, NAS, HA, printer, etc. After: it cannot. In enforce mode it also cannot reach a public host that is not on the allowlist. |
| **Resource bounds + kernel hygiene** (Prompt 2) | `mem_limit` / `cpus` caps + a network sysctl bundle (`accept_redirects=0`, `accept_source_route=0`, …). Sysctls placed on the netns owner: hermit-netguard if Prompt 1 is on, hermit otherwise. Sysctls **omitted entirely** in `network_mode: host` — Docker rejects them. | Resource caps are hygiene, not a security primitive. Sysctls block exotic ICMP-redirect / source-routing tricks. |
| **Credential proxy** (Prompt 4) | Adds a `hermit-credproxy` Envoy sidecar that adds the real header to the agent's shell HTTPS requests for hosts you map from a host terminal. See [Credential proxy](#credential-proxy). | **Yes, for mapped hosts.** The key leaves the container; the agent can still use it on its mapped host. |
| **Boot-time plugin install audit log** (Prompt 3) | The entrypoint appends a JSONL line to `.hermit/state/plugin-installs.jsonl` for every `claude plugin install` it performs (hermit core, channels, recommended plugins). | Cheap paper trail, not a security primitive on its own. **Honest scope:** post-boot installs run by the operator via tmux are NOT captured. **Empty-log expectation:** the log only grows when an install actually fires — on subsequent boots when the marketplace + plugin set is unchanged, the entrypoint short-circuits the install path and writes nothing. An empty log on a boot where nothing changed is normal, not a failure. |

## Host trust boundary

On a Docker install, the host `hermitd` command runs the installed plugin's code and ignores the project's `bunfig.toml` and automatic Bun `.env` loading. It leaves project wrappers to the container. The agent must be running for `hermitd run`, `pause`, `skills` and `watchdog run`. The `browser-host` script runs from the installed plugin on the host. The host registry remembers that a project uses Docker even if its Compose file is deleted. `hermitd prune <name>` removes that registry entry and the project's two host stores (approved copies and credential proxy), keeping them while any container of the project still runs.

`hermitd start`, `restart` and `update` freeze Docker's inputs under `~/.claude/hermitd/approvals/`, render the security files there from config, and build and start from those copies. The copies include the project's `.env`. Each start builds `hermit-netguard` from Docker's layer cache, so a changed allowlist applies on a plain `hermitd restart`; `restart --build` and a full `update` build without the cache. The first check records the current inputs as approved and prints a summary. Later changes to the override, security overlay, entrypoint, build hook, files under `.hermit/docker/`, build-related configuration or Compose-referenced `.env` variables require approval because they can change what the image does or what the container can reach. Operator-authored Dockerfiles and base Compose files also require approval when changed. Generated versions are compared through their configuration inputs. `HERMIT_GH_TOKEN`, unreferenced environment variables and unrelated config keys pass without a prompt. The approval check displays environment variable names only.

A mounted channel folder must be a real folder or a link to one inside the project. Otherwise `hermitd start`, `restart`, `update` and `approve`, also with `--preview` or `--expect`, stop and name the link to replace. When the agent's folder contains your home folder, `--preview` and `--expect` stop earlier and say to move the agent instead. The check covers the Compose files hermitd generates. Hand-written Compose files can contain mounts it does not check, so review those yourself.

Core upgrades refresh the generated project snapshots `Dockerfile.hermit` and `docker-compose.hermit.yml`. They remain usable for direct Compose commands. Check the running container for installed versions because an approved build may still be waiting for deployment. Use `hermitd setup docker-customize` for changes.

If only the generated version line changed and the host core is older, the host warns once and keeps the approved files. If the contents changed, the host lacks a trusted baseline or another change needs review, `hermitd start` (including `up`) and `restart` stop before changing the container. Run the host command shown in the project and retry. A version mismatch alone sends no approval notice.

When changes need approval, the terminal displays the diff and asks `Apply these changes? Type y and press Enter to approve. [y/N]`. Pressing Ctrl+C or Ctrl+D cancels the review and keeps the change waiting. Declining leaves the running agent and project files alone, prints the location of the last approved copies, and records the change as waiting, so `/hermitd:hermit-doctor` reports it until you approve or revert it. No chat notice follows a decline. Once approved, the doctor's `docker-approval` check also reports an approved set that has not started yet, with or without a declared posture. Without a terminal (cron, systemd, ssh without a tty), the command stops, names the changed inputs and sends a one-time technical notice; if that notice fails, the command says so and `/hermitd:hermit-doctor` reports the pending change. Run `hermitd approve` in a terminal to review them before retrying. A file swapped in the project after the check cannot replace the frozen copy.

### Approve from another tool

The terminal is the default. A tool on the host, such as a chat bot or a deploy script, can also show the changes and pass on a person's yes:

1. `hermitd approve [name] --preview` prints a fingerprint, the diff, and the names of changed `.env` variables. It approves nothing. With `--json` it prints one object with names only, no values or file lines, and the exact next command in `next`.
2. The tool shows that output to a person who may approve it.
3. After their yes, the tool runs `hermitd approve [name] --expect <fingerprint> --by '<person>' --via '<tool>' [--json]`. Exit code 0 means approved. If anything Docker would use changed since the preview, nothing is approved and the new fingerprint needs a new yes. Running the same command again after it worked is safe.

`--expect` only records the approval. The next `hermitd start`, `restart` or `update` applies it.

Before you connect a tool, know that:

- **`--by` is what the tool reported, not proof of a person.** hermitd saves it with the time and the tool, and shows it as the last approval.
- **Any program running as your host user can approve this way**, including a coding agent. That account is already trusted: it can also answer the terminal question. The agent in the container cannot use either command and gets `host_only`.
- **The diff and the file names are text the agent wrote.** Take the yes from a button or card your tool's own code handles, not from a model that read the diff. Show the full diff first. If it does not fit, offer no Approve button and send the person to the terminal.
- **Any edit to `.env` needs a new yes**, even to a variable no Docker file uses. The preview shows names only, so a person could not see which value moved.
- A changed file that is not plain text has no diff to show, so it needs the terminal.

For Docker channel activation, run the start or restart in your own terminal as directed by `channel-setup`. The wizard waits for you to finish reviewing any approval diff and checks that the service is running before pairing.

`hermitd setup [skill]` opens a host Claude Code session at the project root. The session excludes project settings, hooks, instructions, MCP servers, skills and agents. Text in project files the session reads can still steer the model. See [Claude Code's CLI reference for `--setting-sources`](https://code.claude.com/docs/en/cli-reference#cli-flags).

- Commands you run separately on the host still use the project files. This includes `docker compose` typed by hand, git hooks, package scripts, a plain Claude Code session and an external MCP client that starts the project's wrapper. First-time Docker setup starts directly from the project before recording its baseline. An older launcher still follows its previous startup behavior until a lifecycle command refreshes it.
- Approval covers the frozen inputs. Compose can still read files referred to by `include`, `extends` or `additional_contexts`, and a `provider` service can run a host program. A changed Compose file that adds one of those keys displays a warning in the review. Bind mounts and the agent's own `env_file` still refer to the project.
- On an unconverted install, the agent image still builds from the project directory. Open `hermitd setup docker-customize` and ask for Convert to use the managed build context. Its Dockerfile keeps its own `BUN_VERSION`, so raise it when hermitd's minimum Bun (`required_bun_version`) rises. `hermitd update` stops before restarting onto an image whose Bun is older and leaves the agent running.
- If the project contains the host's Claude configuration or plugin, the agent can rewrite code the host runs. The host warns and continues. If the approval store would be inside the project, the host warns and uses project files without recording approval.
- The agent can still make its own start fail, for example by deleting a required file.

## Documented limitations

Images carry a managed deny floor at `/etc/claude-code/managed-settings.d/hermitd-security.json`, with never-allowed seed rules and a bypass lock unless config opts into bypass. It also turns on the channels the agent starts with, for API key, Team and Enterprise logins. The agent can write image build inputs, and a staged change to tracked inputs requires a person's approval on the host. Protected `docker.security.managed_ceiling: false` plus a rebuild omits the drop-in. Switching to `bypassPermissions` needs `hermitd restart --build`. Organization server-managed settings can supersede the drop-in. `/status` and `claude doctor` show the active source. See the [managed deny floor](security.md#managed-deny-floor-in-docker).

The wizard makes the container *meaningfully harder to abuse*. It does not make it bulletproof. Operators should know the gaps:

- **Log-only mode does not constrain public egress.** Only enforce mode drops connections. Log-only shows name lookups, not connections, so a tool that connects to a literal IP never appears in the log and fails after the switch to enforce until that IP gets a carve-out.
- **Enforce mode filters by IP, not by site.** dnsmasq adds every address an allowlisted name resolves to the firewall's allowed set, so another site served from the same CDN address is reachable too. The set grows while the sidecar runs, as allowlisted names resolve to new addresses, and clears when it restarts.
- **Allowed hosts are still exfiltration routes.** GitHub, npm and PyPI are on every allowlist and accept uploads, as do channel platforms. The allowlist narrows where data can go; it does not stop data leaving through an allowed host.
- **The netguard rule sources stay writable.** The host renders the rules from `docker.security` in `config.json` and from `.hermit/docker/dnsmasq.hermit-local.conf` and builds them into the netguard image. An agent can edit those or the Compose override. The host requires [approval](#host-trust-boundary) before it applies those changes.
- **No per-host filter for shell commands.** Claude Code's [sandbox](https://code.claude.com/docs/en/sandboxing) filters shell commands by host, but it does not run inside the agent's container without relaxing the container's seccomp and AppArmor profiles ([Bash Sandbox](security.md#bash-sandbox)), so netguard's IP filter is the only egress control here.
- **Verified on Linux only.** The credential proxy and the approved-copy build were verified on Linux; macOS and WSL2 are not yet exercised.
- **Docker's default bridge (172.17.0.0/16) is dropped** by the LAN block — it sits inside `172.16.0.0/12`. Operators with adjacent Compose stacks must add carve-outs for the relevant bridge IPs (Prompt 1b "Extra LAN carve-outs").
- **Compose service-name DNS doesn't work through dnsmasq.** Compose's embedded resolver at 127.0.0.11 isn't an upstream. Operators with adjacent services like `db`, `cache`, etc. must add per-service-name lines to the DNS policy:
  ```
  server=/db/127.0.0.11
  ```
  Add them to `.hermit/docker/dnsmasq.hermit-local.conf`, then run `hermitd restart`.
- **mDNS / `.local`** doesn't resolve through dnsmasq. Services must be referenced by IP address (with a LAN carve-out) rather than `.local` hostnames.
- **Host-bound services unreachable in bridge+containment mode** — `localhost`/`127.0.0.1` on the host is only reachable when `network_mode: host`. Operators wanting both LAN containment AND host-bound access need to refactor their host service to bind on the bridge IP and add a carve-out for that IP.
- **Sidecar crash isolates hermit** — because hermit shares hermit-netguard's network namespace, if the sidecar dies hermit loses *all* networking until you bring it back up. The sidecar has `restart: unless-stopped` and a fail-safe entrypoint (loads-rules-or-tail-stay-up rather than crash-loop), but a misconfigured `nftables.conf` can still strand hermit. If this happens, `docker compose -f docker-compose.hermit.yml -f docker-compose.security.yml logs hermit-netguard` will tell you what went wrong.
- **Fleet mesh weakens sibling isolation.** Every mesh container shares a PID namespace, so it can see and signal every other hermit's processes. The shared `sessions/` volume also holds every hermit's peer auth key, so a compromised hermit can message any sibling. Fleet mesh is for hermits on one host only; `isolatePeerMachines` remains unaffected.

## How to run it

1. Run `hermitd setup docker-security` from a terminal at the project root.
2. Answer the wizard's questions. The wizard will:
   - Detect host-network mode and gate Prompt 1 / Prompt 2 sysctls accordingly.
   - Scan installed fleet plugins for declared `## Docker network requirements`. Surface their domain/LAN suggestions for per-entry confirmation.
   - Save your choices to `docker.security` in `config.json` and render `docker-compose.security.yml` and (if Prompt 1) the `.hermit/docker/{Dockerfile.hermit-netguard,netguard-entrypoint.sh,nftables.conf,dnsmasq.allowlist}` files.
   - Ask you to run `hermitd approve` in your terminal. After you confirm approval, it rebuilds and recreates the container so the new settings take effect.
   - Run a verification pass and print a per-toggle pass/fail table.
3. Re-run the wizard at any time to change toggles. Answer No to a prompt to disable that toggle.

## Verifying it's active

The wizard runs verification automatically. To re-verify later from the host:

```bash
hermitd docker bash -c 'sh -s' <<'VERIFY_EOF'
echo "=== Baseline ==="
grep -E '^Cap(Eff|Bnd)' /proc/self/status            # both 0000000000000000
grep NoNewPrivs /proc/self/status                    # NoNewPrivs: 1
echo "pids.max: $(cat /sys/fs/cgroup/pids.max)"      # 2048

echo "=== LAN containment (when on) ==="
bun -e '
const s = require("net").connect({ host: "192.168.1.1", port: 22, timeout: 2000 });
s.on("connect", () => { console.error("connected"); process.exit(0); });
s.on("timeout", () => { console.error("timed out"); process.exit(1); });
s.on("error", (e) => {
  console.error(e.code === "ECONNREFUSED" ? "refused"
    : e.code === "ENETUNREACH" || e.code === "EHOSTUNREACH" ? "Network is unreachable"
    : String(e));
  process.exit(1);
});
' 2>&1 \
  | grep -qE 'timed out|refused|Network is unreachable' && echo "OK"

echo "=== DNS policy (enforce mode) ==="
getent hosts api.anthropic.com >/dev/null && echo "allow OK"
bun -e 'require("dns").lookup("example.com", (e) => { if (e) { console.error(e.code === "ENOTFOUND" ? "Name or service not known" : String(e)); process.exit(1); } console.log("resolved"); });' 2>&1 \
  | grep -q 'Name or service not known' && echo "block OK"

echo "=== Resource bounds + sysctls (when on, applicable) ==="
cat /sys/fs/cgroup/memory.max
cat /proc/sys/net/ipv4/conf/all/accept_redirects     # 0 if sysctls active
VERIFY_EOF
```

Or use `/hermit-doctor` — the `docker-security` check flags drift between declared posture and the rendered overlay.

## Tuning the DNS allowlist

In **log-only mode**, dnsmasq logs every queried domain (allowed or not — log-only does not block) to the container's stdout. Read it via:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml -f docker-compose.security.yml)
[ ! -f docker-compose.override.yml ] || COMPOSE_FILES+=(-f docker-compose.override.yml)
docker compose "${COMPOSE_FILES[@]}" logs hermit-netguard
```

In **enforce mode**, the same command shows every query, and a denied name appears as `config <name> is NXDOMAIN`. A connection to an address no allowlisted name returned is dropped without a log line; give that IP a carve-out by re-running `/docker-security`. Decide which domains to allow, then:

1. Add the domains to `docker.security.network.additional_domains` (re-run `/docker-security`), or add lines like this to `.hermit/docker/dnsmasq.hermit-local.conf`:
   ```
   server=/example-vendor.com/1.1.1.1
   ```
2. Restart the agent and the sidecar together. The host renders the allowlist and rebuilds the netguard image that carries it:
   ```
   hermitd restart
   ```
   (Restarting only `hermit-netguard` leaves `hermit` with stale resolver/conntrack state, and DNS fails for all domains until hermit itself is bounced.)
3. When the log goes quiet, re-run `/docker-security` and switch from "Yes — recommended (log-only)" to "Yes — strict (enforce)".

The wizard does not auto-promote blocked domains. Manual review keeps the trust boundary at the operator.

`dnsmasq.allowlist` is generated at every start, so hand edits there do not apply. Your own lines belong in `dnsmasq.hermit-local.conf`, which the plugin never rewrites; the render places them above the catchall.

**Pinning an internal/private hostname (e.g. Tailscale MagicDNS) to an IP:** add a static record to `.hermit/docker/dnsmasq.hermit-local.conf`:
```
address=/internal-host.example/10.0.0.5
```
Then run `hermitd restart`. In enforce mode a public pinned IP also needs a carve-out, because pinned answers do not reach the firewall's allowed set. Resolution works in both enforce and log-only mode: log-only extracts and honors static `address=` records while still forwarding everything else (block-nothing preserved); enforce loads the file as-is. `extra_hosts` on the `hermit` service is **not** a usable alternative here: hermit runs with `network_mode: "service:hermit-netguard"`, and Docker rejects `extra_hosts`/`--add-host` outright on any container sharing another container's network namespace.

<a id="gh-cli-authentication"></a>
<a id="github-cli-authentication-gh-cli-authentication"></a>

## GitHub CLI authentication

`gh` is pre-installed in the hermit Docker baseline image. By default it runs anonymously — fine for read-only public-repo operations, but subject to GitHub's unauthenticated rate limit (60 req/hr per IP).

When the agent needs authenticated GitHub access, give that agent its own identity. Pull requests, comments, and authenticated pushes then belong to the agent, and revoking its credential cuts the agent off without rotating yours. Leave `HERMIT_GH_TOKEN` unset to keep `gh` anonymous.

Use one of these:

- **GitHub App.** Register an App in the agent's name and install it on the repositories that agent should touch. Grant only the repository permissions its git and `gh` use (Contents, Pull requests, and Issues, as needed). An installation access token expires after one hour. Keep the App's private key outside the container, and write a current installation token into `HERMIT_GH_TOKEN` from outside the agent before start, then again before each expiry. Hermit uses the value of `HERMIT_GH_TOKEN` as-is.
- **Dedicated bot account.** A separate GitHub account with a fine-grained personal access token scoped to those same repositories. Put that token in `.env`:

```
HERMIT_GH_TOKEN=<bot-account-token>
```

The Compose template maps `HERMIT_GH_TOKEN` to `GH_TOKEN` inside the container, which `gh` reads natively. Restart the container to pick up the change:

```
hermitd-docker down && hermitd-docker up
```

Verify with `hermitd-docker bash -c 'gh auth status'`.

**Why `HERMIT_GH_TOKEN` instead of `GH_TOKEN` directly?** `HERMIT_*` is the namespace for operator-facing credentials. The name stays stable if the way the token is produced changes later. Only the mapping into the container would change.

**Commit author is a different identity.** `docker.git_identity_mount` defaults to `true`, so the container bind-mounts the host `~/.gitconfig` read-only and commits use that name and email. The GitHub account on `gh` and on HTTPS git is the owner of `HERMIT_GH_TOKEN`. To make the commit author match the agent, turn the mount off or point Git at the agent's name and email.

**Other services.** For every other credential the container loads from `.env`, and for every tool sign-in stored for this agent, use a dedicated service account or API key for this agent. One credential serves every chat and routine. See [Connections](access-model.md#connections).

**Netguard note:** No allowlist entry is needed for GitHub API calls. The existing `server=/github.com/` rule in `dnsmasq.allowlist` already covers `api.github.com` and all other `*.github.com` subdomains — dnsmasq's `server=/<domain>/` syntax matches a domain and all its subdomains.

## Credential proxy

The credential proxy keeps API credentials for hosts you choose outside the agent's container. A sidecar running [Envoy](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/credential_injector_filter) shares the agent's network namespace and listens on loopback. When one of the agent's shell commands sends an HTTPS request to a mapped host, the sidecar replaces the mapped header with the real value. Requests to every other host pass through untouched.

**What it promises:** a credential for a mapped host is absent from the agent container's environment and files; the agent's shell sends a placeholder and the mapped host receives the real header. **What it does not promise:** the agent can still use a mapped credential on its mapped host, and a mapped service that echoes request headers can hand the value back in a response.

### Enable it

Run `hermitd setup docker-security` from a host terminal and answer Yes to "Credential proxy". Then map each host and header and store the value, from the project folder in a host terminal:

```
hermitd credproxy map api.datadoghq.com --header DD-API-KEY --secret dd_api
hermitd credproxy map api.datadoghq.com --header DD-APPLICATION-KEY --secret dd_app
hermitd credproxy set dd_api        (typed, not shown)
hermitd credproxy set dd_app
hermitd credproxy status
hermitd restart
```

- `map <host> --header <name> --secret <name>` adds one header for one host. `--prefix "Bearer "` puts text before the value; `--basic-user <user>` sends `Basic` authentication with the value as the password.
- `set <name>` reads the value with echo off, or from standard input. `unset <name>` deletes it. `unmap <host> [--header <name>]` removes a mapping. `set`, `unset`, `map` and `unmap` drop a replaced or removed value from the sidecar's rendered config right away; new hosts, and a running sidecar's in-memory copy, wait for `hermitd restart`.
- `status` lists hosts, headers, and whether each value is set. No command prints a value.
- `local <host> <port>` also serves a mapped host on `http://127.0.0.1:<port>` for a remote MCP server; `local <host> off` stops it. See [Remote MCP servers](#remote-mcp-servers).
- `hermitd restart` applies every change. `start`, `restart` and `update` render the sidecar's files from the store; a failed render stops the command before anything is stopped.

After mapping a credential, remove it from the project `.env`. The agent's tools keep sending the header with any placeholder value, and the proxy replaces it.

Never map `api.anthropic.com`. A mapped host is intercepted for every client of the proxy, so the key would ride on the model traffic of any Claude Code process started from a shell command (see [What it covers](#what-it-covers)).

The map, the values and the proxy's certificate authority live in a host-only folder, `~/.claude/hermitd/credproxy/` (always under your home folder, whatever `CLAUDE_CONFIG_DIR` says), outside the project. The `hermitd credproxy` commands run only from the installed plugin, never from a file in the project. The proxy needs the host's `openssl`, which makes its certificates.

In DNS enforce mode a mapped host must also be on the allowlist; the wizard offers mapped hosts there, and `/hermitd:hermit-doctor` warns about any that are missing.

### What it covers

Only the agent's shell commands (Bash and Monitor) use the proxy: the SessionStart hook points them at it and adds its authority to the trust bundle `curl`, `git`, `gh`, `bun`, `node` and Python read. MCP servers go direct unless pointed at a [local listener](#remote-mcp-servers). Hooks, channel plugins and the resident's own Claude Code traffic go direct. A Claude Code process started from a shell command while the proxy is on (`claude -p`, a `claude --bg` helper) inherits `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS`, so its model traffic probably goes through the proxy (inferred, not tested). The managed browser is kept off the proxy and sees each site's own certificate.

A tool shell in the container can still read the Claude login, channel bot tokens, MCP tokens (except for servers moved onto a local listener), and anything left in `.env`.

### Remote MCP servers

- For a remote MCP server that authenticates with a fixed header, map its host as above, then run `hermitd credproxy local <host> <port>` and `hermitd restart`.
- Point the server at the printed URL plus its path, with no auth header, using [`claude mcp add --transport http`](https://code.claude.com/docs/en/mcp) or `.mcp.json`. Approval stays as in [MCP servers](always-on.md#mcp-servers).
- HTTPS upstreams on port 443 only. Not for servers that sign in with OAuth, local (stdio) servers, or channel bot tokens.
- The listener accepts only `127.0.0.1:<port>` and `localhost:<port>` as Host, refuses requests that carry an `Origin` header (a web page in the agent's browser), and the mapped host always receives its own name.
- Pick a port nothing else in the container listens on. If the sidecar cannot bind it, the whole proxy is down and `/hermitd:hermit-doctor` warns that the proxy does not answer.

### Limits

- Fixed headers only: no request signing (AWS SigV4), no token refresh, no credentials in a URL path or query string.
- Not available under `network_mode: host`.
- Not used when the agent's session already has its own `HTTPS_PROXY`; an operator's own HTTPS proxy is not chained.
- A host that echoes request headers returns the value to the agent, including an MCP server on a local listener.
- A tool that ignores the proxy variables, or pins certificates, sends the placeholder and gets a 401 from the mapped host.
- Without LAN containment, when the agent's container restarts on its own, mapped hosts answer 401 until `hermitd restart`. With LAN containment the proxy stays reachable.
- If the sidecar stops, sessions that start afterwards go direct: mapped hosts answer 401, everything else keeps working. A session that started while the proxy answered keeps pointing its shell commands at it, so their HTTPS fails until that session's `/clear` or a new session. Chat, model traffic, MCP and channels are unaffected, except that an MCP server on a local listener fails to connect while the sidecar is down; reconnect it with [`/mcp`](https://code.claude.com/docs/en/mcp). `/hermitd:hermit-doctor` warns when the proxy does not answer.

### GitHub without `HERMIT_GH_TOKEN`

Set `HERMIT_GH_TOKEN=placeholder` in the project `.env` (`gh` sends nothing without a token, and the proxy replaces the placeholder on the wire) and map the agent's token:

```
hermitd credproxy map api.github.com --header Authorization --secret gh --prefix "Bearer "
hermitd credproxy map github.com --header Authorization --secret gh --basic-user x-access-token
hermitd credproxy set gh
hermitd restart
```

`gh api` calls and HTTPS `git` pushes then carry the token while it stays outside the container.

## Connector

When `hermitd connector` is enabled, the overlay adds a `hermit-connector` service: the [connector](connector.md)'s trusted server on `oven/bun:1.5.0-distroless`, running as your host user with every capability dropped and with `eval` and the `Function` constructor refused (`--disallow-code-generation-from-strings`). It has its own network namespace and publishes its port on host loopback only, for your tunnel. The agent gets the store's socket folder read-only at `/run/hermit-connector`; the server's code, settings, sign-in state and record are not mounted into the agent. Enabling or disabling it changes no approval-tracked value, so it applies at the next restart without a prompt; enrolling its channel plugin is a tracked change and asks. A compose override that already defines a service named `hermit-connector` collides with it.

## Reversal

Two ways:

1. **Through the wizard** (preferred — keeps config and overlay consistent): re-run `/hermitd:docker-security` and answer No to every prompt. The wizard removes `docker-compose.security.yml`, clears `docker.security.*` from `config.json`, and offers to restart the container.
2. **By hand**: turn the toggles off under `docker.security` in `config.json` (`network.enabled`, `resources.enabled`, `audit.plugin_installs`, `credential_proxy.enabled`), then run `hermitd restart`. The host removes the overlay, the netguard files and the old sidecar containers. Deleting `docker-compose.security.yml` alone does not turn anything off; the next start renders it again.

To reverse just one toggle: re-run the wizard, answer Yes to the toggles you still want and No to the one you're disabling.

## Design rationale

A few decisions that operators occasionally ask about:

**Why one combined sidecar.** nftables and dnsmasq share the same network namespace by design — the port-53 redirect rule points to local dnsmasq. Separating them would require careful coordination and provides no operational benefit. Single failure domain, single image to maintain, one health signal.

**Why the dnsmasq UID exemption.** dnsmasq's own upstream queries to `1.1.1.1:53` would otherwise hit the port-53 redirect rule and loop back to itself, breaking all DNS resolution. The `meta skuid != <DNSMASQ_UID>` rule in `nftables.conf` exempts dnsmasq's outbound DNS so it can actually resolve.

**Why the dnsmasq UID is hardcoded.** Alpine's `dnsmasq` package consistently ships `dnsmasq` as uid 100 (its `apk` post-install runs `adduser -u 100 -D -H -s /sbin/nologin dnsmasq`). The wizard renders `100` directly into `nftables.conf`, with no probe step. If a future Alpine release ever changes this, the netguard sidecar's fail-safe entrypoint holds the netns open instead of crash-looping (`tail -f /dev/null` after rule-load failure), and the operator can `docker exec hermit-netguard getent passwd dnsmasq` to grep the live UID. `nftables.conf` is rendered at every start, so a hand edit does not persist.

## For plugin authors — declaring network requirements

Fleet plugins can declare their network requirements so `/docker-security` surfaces them as pre-checked additions during Prompt 1's fleet-aware seeding sub-step. The declaration format and validation rules are in [Build your agent: Docker network requirements](build-your-agent.md#docker-network-requirements).

## Troubleshooting

If a healthy resident loses access to a host service after restart, [check the route and host bridge](../skills/docker-customize/host-networking.md). With LAN containment enabled, `hermit-netguard` owns the network attachment.

### `conflicting options: port publishing and the container type network mode`

Your `docker-compose.hermit.yml` has a `ports:` block on the `hermit` service. With LAN containment on, hermit joins `hermit-netguard`'s network namespace — Docker forbids port publishing on a container that joins another container's netns. Only the netns owner (`hermit-netguard`) can publish ports.

**Fix:** Re-run `/hermitd:docker-security`. The wizard detects the ports and offers to move them to `hermit-netguard`, then clears them from the `hermit` service with `ports: !reset []` in `docker-compose.override.yml` (the base Compose file is generated). The wizard hard-gates the start until that's done, so a partial state can't reach the daemon.

### `invalid pool request: Pool overlaps with other one on this address space`

The overlay's `hermit-net` subnet (`172.28.0.0/24` by default) collides with another Docker network on the host. This happens most often when a second hermit project (each project gets its own `<proj>_hermit-net` network name, but subnets are host-global) or an unrelated Compose stack already claims that range.

**Fix:** Re-run `/hermitd:docker-security`. The wizard now scans all Docker networks on the host, excludes this project's own `hermit-net` via Compose labels, and auto-picks the first free /24 from a candidate list (`172.28-31`, then `10.244-247`). If all candidates are taken it prompts for a custom CIDR.

The new `docker.security.network.subnet` field in `config.json` records the chosen subnet. Running `/hermit-doctor` from the host will flag a WARN before the next `hermitd-docker up` if the stored subnet has since been claimed by another network — the scheduled in-container doctor run can't perform this check (no docker CLI inside the container), so it reports `ok` instead.
