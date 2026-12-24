### 6. Render overlay

**Browser viewer publishing:** When `browser.port` is set and LAN containment is on, keep exactly one `{target: 6080, published: "<port>", host_ip: "127.0.0.1", protocol: "tcp"}` in `publish_ports` on netguard. When `browser.link_port` is set, keep one more entry like it with that port as both `target` and `published`. After persisting config, run `render-templates` (Commands) and check its verdict before recreating. Enabled LAN containment makes the renderer omit the base browser mapping. On a skipped or error verdict, stop and follow the renderer reason before proceeding. Never publish the same viewer in both services. With containment off, base rendering owns it. Host networking uses the loopback bind environment.

**Before rendering — preserve `publish_ports` across reruns:**
Read `docker.security.network.publish_ports` from the existing config.json (if present). Keep this as `persisted_publish_ports`. In the current wizard run:
- If the operator chose "Move ports to netguard": replace `persisted_publish_ports` with the newly detected ports from step 5 (prerequisites).
- If no base ports were detected AND the operator did not visit the port-conflict flow: keep `persisted_publish_ports` unchanged (the override already clears hermit ports; do not lose the netguard mapping).
- If the operator chose "Skip LAN containment (keep ports on hermit)": set `persisted_publish_ports = []` (LAN containment is off; ports stay on hermit in the merged stack).

**All-off branch — warn before deletion if `publish_ports` was set:**
Otherwise (all toggles off, the credential proxy included): before deleting the overlay, check if `persisted_publish_ports` is non-empty. If so, surface:

```
Heads up: turning all toggles off will remove the overlay, including these
ports that hermit-netguard currently publishes:
  - "3000:3000"
  ...

Restore the hermit ports in docker-compose.override.yml before bringing
the container back up; remove a hermit ports reset if needed.
The security overlay will no longer publish them.
```

Then `AskUserQuestion` (header: `"Confirm all-off"`):
- `"Yes — proceed (I'll restore override ports if needed)"`
- `"No — cancel"`

On Yes: clear `docker.security.*` except `managed_ceiling`, run the 6b render (its `disabled` verdict removes the overlay and netguard files), tell the operator "All toggles off: overlay removed and config cleared." Skip to step 9.
On No: exit wizard, write nothing.

If `persisted_publish_ports` is empty: proceed directly to deletion without the prompt.

**Subnet auto-detection (only if LAN containment is enabled):**

Run `pick-subnet` — it enumerates occupied Docker subnets, excludes this project's own `hermit-net`, integer-range-checks overlap, walks the 8 fixed /24 candidates, and always exits 0 (probe pattern):

`pick-subnet` (Commands)

It prints `{ "chosen": { "subnet", "gateway", "netguard_ip" } | null, "all_candidates_collide": bool }`.

- If `chosen` is non-null, use it.
- If `all_candidates_collide` is true, `AskUserQuestion` (header: `"Custom subnet"`) with an Other field for an IPv4 /24 CIDR. Validate each answer with one cheap re-run:
  `check-subnet` (Commands)
  `chosen: null` means still colliding or not a /24 — re-prompt. `chosen` set means accepted.

Persist the chosen values to `docker.security.network` (`subnet`, `gateway`, `netguard_ip` from `chosen`), alongside `enabled`, `dns_mode`, `lan_allowlist`, `additional_domains`, `publish_ports`. If LAN containment is not enabled, omit `subnet`, `gateway`, `netguard_ip`.

If at least one toggle is enabled, render the overlay. Otherwise (all-off): handled in the all-off branch above.

#### 6a. dnsmasq UID is hardcoded

Render `100` directly into `nftables.conf` as the dnsmasq UID — no probe step. Rationale and recovery path if Alpine ever changes it: see [docs/docker-security.md#design-rationale](https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/docker-security.md#design-rationale).

The host lifecycle renders these files from config and builds `hermit-netguard` before every start, so a plain `hermitd restart` applies them.

#### 6b. Render the overlay and netguard files

With config persisted, render once:

`render-overlay` (Commands)

It reads `docker.security` from `.hermit/config.json`, validates every value, and writes `docker-compose.security.yml` plus `.hermit/docker/{Dockerfile.hermit-netguard, netguard-entrypoint.sh, nftables.conf, dnsmasq.allowlist}` (domain lines include enabled channels' and voice-note hosts; the operator's `.hermit/docker/dnsmasq.hermit-local.conf` lines go above the catchall). Verdicts:

- `{ "status": "rendered", "written": [...] }`: continue.
- `{ "status": "disabled", "removed": [...] }`: no toggle is on; the files are gone.
- `{ "status": "skipped", "reason": "incomplete_config" }`: LAN containment is on without a subnet; return to subnet detection.
- Exit 1 with `{ "error": "invalid_value:<path>" }`: fix that config value and re-render.

The script places sysctls on netguard when LAN is on, on hermit when LAN is off (Prompt 2 only). If base ports were detected via the grep fallback (`detected_hermit_ports_unparsed=true`) with no parsed shape, persist `publish_ports: []` and tell the operator: "Could not parse port shapes from the compose config. Configure `docker.security.network.publish_ports`, run `hermitd restart`, then clear `services.hermit.ports` in docker-compose.override.yml using the Step 7 procedure."

#### 6c. Show diff + confirm

Print a one-screen summary of files written (paths + line counts). Ask `AskUserQuestion` (header: `"Apply"`) — `"Yes — restart container now"` / `"No — I'll restart manually later"`.

On `"No — I'll restart manually later"`, skip to step 9. Tell the operator the overlay is written and to run `hermitd restart --build` in their terminal when ready to review and apply it. They can open the wizard again with `hermitd setup docker-security`.

### 7. Restart + smoke test

**Hard gate — re-check merged ports before starting:**
Before asking for terminal approval, re-run the step 5 port detection with `timeout 10s docker compose "${COMPOSE_FILES[@]}" config --format json 2>/dev/null | bun -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log((((d.services ?? {}).hermit ?? {}).ports ?? []).length)'`. If the result is non-zero (or the command output from the grep fallback is non-empty) AND `docker.security.network.enabled === true` (LAN containment is on):

Ask with `AskUserQuestion` (header: `"Ports conflict"`):
- `"Auto-fix — I'll clear hermit ports in the override (backup first)"` (Recommended)
- `"I'll edit it myself — pause here"`

**On "Auto-fix":** Back up an existing `docker-compose.override.yml` to a timestamped `.bak` under `.hermit/state/`. Preserve its operator content and set `services.hermit.ports: !reset []` in that override (replace its existing ports key rather than duplicating it). Never write `docker-compose.hermit.yml`. Rebuild `COMPOSE_FILES`, then run `docker compose "${COMPOSE_FILES[@]}" config -q` and confirm the merged hermit service has no ports. On failure, restore the override backup (or remove only the newly created override) and stop with the error. Print: "Hermit ports cleared through docker-compose.override.yml; netguard publishes them through the security overlay." Continue to the restart sequence below.

**On "I'll edit it myself":** Print:
```
Cannot start container: the merged hermit service still publishes ports.
Set services.hermit.ports: !reset [] in docker-compose.override.yml,
then validate the merged stack and run hermitd start.
```
Stop here. Tell the operator the overlay and config have been written and the override must clear the conflicting hermit ports.

If the operator chose to restart now and the port check passed, tell them "Run `hermitd approve` in your terminal, review the changes, then tell me whether you approved them." Wait for their reply. If they decline, stop and report that the overlay is still pending.

1. Run `hermitd restart --build` if the container was running. If it was stopped, run `hermitd start --build`. Wait for the build and surface any failure before proceeding.
2. Poll the applied stack with `stack-status` (Commands) every 2s for up to 30s. Expect `hermit`, `hermit-netguard` if Prompt 1 was enabled, and `hermit-credproxy` if Prompt 4 was enabled. If a service is missing, run `hermitd docker logs --tail=30 <missing-service>`, surface the output, and suggest:
   - **hermit-netguard won't start** → nftables or dnsmasq config error; read the log for the line number
   - **hermit won't start** → check if the base `ports:` conflict was fully resolved (re-run the hard gate port check above)
   - **Both down** → Docker daemon issue; `docker info` to confirm daemon is healthy
   Then stop.
### 8. Verify

Stream the static verification script into the live container. It is placeholder-free (hardcoded probe values) and uses only tools the hermit base image ships — `bun`, `jq`, `curl`, glibc `getent` (no `python3`, `nc`, or `nslookup`):

`verify-security` (Commands)

Surface the output to the operator. Suggest: "Run `/hermitd:hermit-doctor` to also verify the docker-security check shows green."

### 9. Final report

Print a brief summary:

```
docker-security applied — current posture:
  LAN containment:   on  (DNS log-only)  | LAN carve-outs: 192.168.1.50
  Resource bounds:   on  (mem 4g, cpus 2.0)
  Audit log:         on
  Credential proxy:  on  (2 mapped hosts)

Reverse: re-run /docker-security and answer No to every prompt, OR
         turn the toggles off under docker.security in config, then `hermitd restart`.

Tune DNS allowlist: add domains to docker.security.network.additional_domains
         or lines to .hermit/docker/dnsmasq.hermit-local.conf, then `hermitd restart`.
```

When the credential proxy is on, also print the host terminal commands, run from the project folder, with the operator's own host, header and secret names:

```
hermitd credproxy map <host> --header <Header-Name> --secret <name> [--prefix "Bearer "] [--basic-user <user>]
hermitd credproxy local <host> <port>     (only for a remote MCP server; see docs)
hermitd credproxy set <name>        (typed, not shown)
hermitd credproxy status
hermitd restart
```

Add one line: "After mapping a credential, remove it from the project `.env`; the agent's shell then sends a placeholder and the proxy adds the real value."
