# External control surface (MCP stdio)

Read-mostly adapter so an orchestrator (OpenClaw, another hermit, a script) can
discover, observe, and wake hermits on this box without reading
`.hermit/` internals. Those files stay internal. This MCP server is
the supported integration point for orchestrators. Terminal tools that keep a
live view of each agent use `hermitd list --json` and `hermitd attach <name>
--ignore-size` instead; see [For terminal tools](always-on.md#for-terminal-tools).

v1 is stable and additive-only: new tools or fields may appear; existing field
names, types, and semantics will not change meaning.

To connect, [declare project roots](#spawn) and [negotiate the protocol](#handshake). To diagnose a quiet agent, check [pause status](#get_status) and [liveness](#get_health) before requesting a [wake](#wake).

## Spawn

The server is consumer-spawned over stdio. It never listens on a port. Stdout
is JSON-RPC frames only; logs go to stderr. The process writes nothing under
any hermit root.

Inventory is explicit. There is no auto-discovery of hosts or of hermit folders
on disk. Pass every project root you want visible:

```bash
hermitd mcp serve --roots /path/to/project,/path/to/other
```

`hermitd mcp serve` runs the control surface from the installed plugin, never
from a file inside a project. `--roots` wins over `HERMIT_MCP_ROOTS`
(comma-separated). Relative roots resolve against the folder you run the command
from. Each root is canonicalized (`realpath`) and must contain `.hermit/`. Duplicates
are rejected at startup. Tool `root` arguments must match an inventory entry;
arbitrary paths come back as a tool error (`isError: true` in the result), not
a protocol error.

### Local

```bash
hermitd mcp serve --roots /home/you/project
```

### OpenClaw

```bash
openclaw mcp set hermit '{"command":"hermitd","args":["mcp","serve","--roots","/home/you/project"]}'
```

### Cross-host

ssh does not forward `HERMIT_MCP_ROOTS`. Pass `--roots` on the remote command, with
`hermitd` on the remote shell's `PATH`:

```bash
ssh box hermitd mcp serve --roots /home/you/project
```

### Docker agents

Run the same command on the host, with the project folder as the root:

```bash
hermitd mcp serve --roots /home/you/project
```

The read tools read the project's state through its bind mount. A wake reaches the
container through Docker, so it still depends on project state and, when the host
has no Docker approval record, on the live compose files. Cross-host auth is out of
scope for v1; ssh keys are the boundary.

To let people talk to an agent from their own Claude app instead, see
[the connector](connector.md).

## Fleet split

One server is the per-box primitive. It reports only the roots it was given.
Aggregating many boxes, many hermits, or many hosts is the orchestrator's job.

## Handshake

Newline-delimited JSON-RPC 2.0 over stdin/stdout. `capabilities` is
`{tools:{}}`, and `serverInfo.version` is this plugin's
`.claude-plugin/plugin.json` version.

The server speaks `2025-11-25` and `2025-06-18`. `initialize` echoes the
client's `protocolVersion` when it is one of those, and otherwise returns a
successful result naming `2025-11-25`, per the lifecycle rule for those
revisions: the server offers a version it supports and the client disconnects
if it cannot use it. An unsupported version is never answered with an error.

`2026-07-28` is deliberately not advertised. That revision is stateless and
has no `initialize` handshake at all, carrying the version in each request's
`_meta`; a client speaking it would find nothing to talk to here. Its
`-32022 Unsupported protocol version` error belongs to that revision and is
not used by this server.

## Tools

Every successful tool result carries `structuredContent` (the JSON object)
plus `content: [{type:"text", text}]` as a JSON-string mirror of the same
object. Tool-originated errors use `isError: true` inside the result.

### `list_hermits`

No arguments. Returns the configured inventory only.

| Field | Meaning |
| --- | --- |
| `hermits[].root` | Canonical project root |
| `hermits[].name` | `config.agent_name`, or `null` |
| `hermits[].runtime_mode` | From `runtime.json`; `unknown` when missing. No docker probe. |
| `hermits[].liveness_age_secs` | Age of the freshest shared liveness file, or `null` |
| `hermits[].paused` | Binding pause flag |

### `get_status`

Argument: `root`. Runtime digest distinguishes `missing` vs `invalid` vs `ok`.
`status` is `{ execution, tasks, tasks_omitted }`: hook-observed execution
plus up to 20 normalized task records (newest first). `paused` and
`liveness_age_secs` as in `list_hermits`. `resident` is the validated
registry entry for `runtime.session_pid` looked up in the per-root stamped
`runtime.config_dir`, or in Claude's default folder when the agent runs with
that one. The server's own config dir is used only when nothing is recorded yet;
absent
enrichment is `null`, not an error.

### `get_health`

Argument: `root`. Two facets, no composite verdict.

**`availability.state`**

| Value | When |
| --- | --- |
| `alive` | Liveness fresher than 600s, or a validated resident registry entry |
| `reported_down` | `shutdown_completed_at` is set and liveness is stale. "Reported": the stamp has unverified writers. |
| `unknown` | Everything else |

Stale or missing liveness is never `down`. Fresh proves alive; stale proves
nothing. Evidencing timestamps travel with the facet
(`liveness_age_secs`, `liveness_fresh_secs`, `shutdown_completed_at`,
`resident`).

**`diagnostics`** is `state/doctor-report.json` as-is: `ts`, age, per-status
counts, failing check ids. `null` when the file is absent. The server does
not read `watchdog-events.jsonl`.

### `get_brief`

Argument: `root`. Returns `state/last-brief.json` when present, otherwise a task-record digest through `task-report.ts`.

The text/summary is capped at **16 KiB** with UTF-8-safe truncation and a
`truncated` flag. Never reads `state-summary.md`.

### `get_version`

Argument: `root`.

| Field | Source |
| --- | --- |
| `loaded` | This process's `.claude-plugin/plugin.json` version |
| `applied` | The hermit's `config._hermit_versions["hermitd"]`, or `null` |
| `required_bun_version` | `.claude-plugin/hermit-meta.json` |
| `min_claude_code_version` | `engines["claude-code"]` in `.claude-plugin/plugin.json` |
| `contract_version` | `1` |

### `wake`

Argument: `root`. No `source` parameter; the payload is always
`HEARTBEAT_EVALUATE` posted to `runtime.json`'s stamped `inbox_socket`.

If the hermit is paused: `{delivery:"suppressed", reason:"paused"}` and no
socket write. Pause exists to prevent paid turns; wake does not bypass it.

Suppression is not transient, and this surface cannot lift it: resuming is
out of scope for v1, so retrying only produces the same refusal. Only the
operator can resume, from their own chat or a terminal. An unattended
orchestrator should treat `suppressed` as "stop and surface to a human",
not as a retryable failure, and can confirm the state out of band via
`paused` on `get_status` or `list_hermits`.

Otherwise the response is
`{write_status:"flushed"|"unreachable", delivery:"unconfirmed"}`.
`flushed` means bytes reached the socket (or the docker relay exited 0).
`delivery` is always `unconfirmed` here: the receiving session can still drop,
hold, or ignore the turn. Never treat `flushed` as "the model ran".

`delivery` is the discriminator between the two shapes, and it is the only
field present in both. `write_status` is absent when suppressed: never read
its absence as a failed write. Wake does not echo pause state as its own
field — read `paused` from `get_status` or `list_hermits`.

When `runtime_mode` is `docker` and this process is not inside the container,
wake relays with
`docker compose <stack> exec -T hermit .hermit/bin/hermitd-run mcp-server --wake-local`
from the project root, where `<stack>` is `-f docker-compose.hermit.yml`, then
`-f docker-compose.security.yml` and `-f docker-compose.override.yml` when present. Relay spawn failure, timeout, or nonzero exit is
`unreachable`. The in-container `--wake-local` path posts locally and does
not recurse.

## Out of scope (v1)

`send_message`, pause/resume, config mutation, lifecycle ops, HTTP transport,
cross-host auth, automatic host discovery, fleet-wide aggregation.
