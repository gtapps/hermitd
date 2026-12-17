### 7b. Recommended plugins

Mirror host-installed plugins into the container so the container starts with the same plugin set the operator already curated — including any domain hermit (e.g. `hermitd-homeassistant`) that may have triggered this setup flow.

> **SECURITY-CRITICAL STEP.** Every plugin written here is auto-installed on container boot with whatever `permission_mode` the operator chose — for `bypassPermissions` hermits, this means full unrestricted execution.

1. Run `resolve-plugins` (Commands) to enumerate plugins. It emits a JSON array of the project-or-local + enabled entries (each carrying `plugin`, `id`, `marketplace_name`, `scope`, `installPath`), with user-scope, managed, disabled, and cross-project entries already dropped, and deduped by `(plugin, marketplace_name)` keeping the `local` entry over `project` (local is the override scope in Claude Code's overlay model). Different marketplaces remain distinct entries.

   If the operator wants a user-scope plugin in the container, they install it at `project` scope on the host first and re-run this skill.
2. Filter out additionally:
   - `hermitd@hermitd` — the entrypoint already handles it unconditionally.
   - Only built-in channel plugins installed by the entrypoint via `config.channels`. Keep third-party channel plugins in scope for the recommended-plugin install path.
3. Run `claude plugin marketplace list --json` and build a `marketplace_name → repo` map from each entry's `name` and `repo` fields. Split each plugin `id` as `<plugin>@<marketplace_name>` and look up `marketplace_name` in the map to get the `org/repo`. Only the `org/repo` is recorded on each `docker.recommended_plugins` entry — the entrypoint resolves the canonical marketplace name at boot via the same `marketplace list --json` lookup, so storing it twice would just duplicate the source of truth.
   - If a marketplace entry has `source != "github"` or no `repo` field (e.g. a locally-added marketplace), ask: "What's the GitHub source for the `<marketplace_name>` marketplace? (e.g. `org/repo`)" before presenting the plugin list.

4. **Validation gate — apply to every `org/repo` before it reaches the plugin list or `config.json`:**
   - Regex: `^[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*$`
   - Applies to: `repo` values read from the marketplace JSON AND values typed by the operator.
   - If a value does not match: reject, explain why, re-prompt. Never write a failing value to config.
   - Purpose: defense-in-depth against malformed JSON, typos, or injected strings landing in `config.json` and being passed to `claude plugin install --marketplace` on boot.

5. **Partition the filtered list using the safelist:**

   ```
   def is_safelisted(marketplace):
       # marketplace is always org/repo after the step 7b.3 lookup — no literal-name shortcut.
       return (
           marketplace == "anthropics/claude-plugins-official"
           or marketplace.startswith("gtapps/")
       )
   ```

   The `marketplace` value passed to `is_safelisted` is always the `org/repo` resolved in step 7b.3 — never the marketplace name and never the slug from the `<plugin>@<name>` id.

   Split into two groups:
   - **SAFE** — `is_safelisted(marketplace)` is `True`. Examples: `anthropics/claude-plugins-official`, `gtapps/hermitd-homeassistant`.
   - **THIRD-PARTY** — everything else. Examples: `obra/superpowers-marketplace`, any non-`gtapps` `org/repo`, any locally-added marketplace without a GitHub source.

   The SAFE group can be accepted as a batch. The THIRD-PARTY group **must be confirmed one-by-one** — the host list is the **candidate** set, not the trusted set.

6. **Present the choices in plain text first**, so the operator sees the full list before any prompt (`AskUserQuestion` caps options at 4, so we cannot enumerate plugins in a single question):

   ```
   Host-installed plugins detected (project + local scope only):

   Safelisted (trusted sources):
     - context7 @ anthropics/claude-plugins-official (project)
     - hermitd-homeassistant @ gtapps/hermitd-homeassistant (project)

   Third-party (require individual opt-in):
     - superpowers @ obra/superpowers-marketplace (local)
   ```

7. **If the SAFE group is non-empty**:

   **Quick:** silently treat as if `"Mirror all"` was chosen — add every SAFE plugin to `docker.recommended_plugins` with `enabled: true`. No prompt.

   **Advanced:** ask once with `AskUserQuestion` (header: `"Plugins"`):
   - Options: `"Mirror all"` (Recommended) / `"Pick each"` / `"Skip all"`.
   - On `Mirror all`: add every SAFE plugin to `docker.recommended_plugins` with `enabled: true`.
   - On `Pick each`: loop through the SAFE plugins; for each, ask a 2-option yes/no (`"Include"` / `"Skip"`). Only include the ones the operator confirms.
   - On `Skip all`: add nothing from this group.

8. **For the THIRD-PARTY group**, loop through each plugin individually. For each, ask a 2-option `AskUserQuestion` (header: `"Third-party"`) — `"Include"` / `"Skip"`. Include only when the operator explicitly confirms.

8b. **Public-repo pre-flight (for every non-`claude-plugins-official` entry that the operator has tentatively confirmed in steps 7 or 8).** From the host, run an unauthenticated check against `https://github.com/<org>/<repo>` (e.g. `curl -fsI -o /dev/null -w '%{http_code}' https://github.com/<org>/<repo>`). If the response is not `200` (i.e. `404`, redirect-to-login, or network error), the repo is private or unreachable. Tell the operator:

   > `<org>/<repo>` appears private or unreachable. The container cannot clone private repos automatically.

   Then ask with `AskUserQuestion` (header: `"Private repo"`) — `"Include anyway"` / `"Skip"`. On `Skip`: drop the entry. On `Include anyway`: keep it. Do not suggest remediations.

9. After both groups are processed: any plugin not explicitly confirmed must **not** be written to `docker.recommended_plugins`. Write only confirmed entries with `enabled: true`.

10. **Write-time assertion — run this before handing entries to step 7c.** For each confirmed entry:
    - Assert `marketplace` matches `^[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*$` (has a slash; is `org/repo`). Uniform across official and third-party entries — official stores `anthropics/claude-plugins-official`.
    - If any entry fails: **stop, do not write config.** Re-derive the failing entry's `org/repo` from the `claude plugin marketplace list --json` output (look up the marketplace name from the plugin's `id` to get the `repo`). If the lookup cannot produce a valid `org/repo`, prompt the operator (same prompt as step 3). Re-run the assertion. Only proceed to step 7c once every entry passes.

11. If the filtered list is **empty** (no extras installed on the host), skip silently — no prompt, no entries written.

Record the confirmed selection as `docker.recommended_plugins`. Each entry has:
```json
{"plugin": "<plugin-name>", "marketplace": "<org/repo>", "scope": "<scope>", "enabled": true}
```
The entrypoint installs every enabled entry on first boot with `claude plugin install <plugin> --marketplace <org/repo>`, which adds the marketplace if missing, so the entry needs no marketplace name. See [Recommended Plugins](../../docs/recommended-plugins.md) for the full policy.

This step rebuilds `docker.recommended_plugins` from the confirmed host plugin list. Keep existing entries for enabled channels with a `marketplace` by matching the resolved plugin name and marketplace repository, preserving their scope and enabled flag and taking precedence over duplicate selections. The entrypoint warns and skips any entry whose `marketplace` is not an `org/repo` until this skill is re-run.

**On container-side `claude plugin install` failure (either in entrypoint logs or when re-running the command manually after boot):** if the error mentions SSH auth, HTTPS credentials, `gh` not found, or `.gitconfig` read-only, **stop immediately — do not attempt workarounds inside the container.** The container has no SSH client, no `gh` CLI, and `.gitconfig` is bind-mounted read-only by design. Iterating on `GIT_CONFIG_NOSYSTEM`, `git config --global url...insteadOf`, or similar is guaranteed to fail and wastes the operator's time. Surface the error to the operator verbatim and move on — no retry unless the operator changes something host-side (makes the repo public, mirrors it, etc.) and asks to retry.

### 7b.packages: Plugin-declared apt dependencies

After plugin selection is finalized, union the two sources of apt package candidates before writing to config:

1. **Project candidates** (from step 2.3 scan) — project-owned signals (native addons, Python stack, build tools, etc.). Live-scanned from project files each run.

2. **Plugin declarations** — for each confirmed entry in `docker.recommended_plugins`, locate the plugin's installed root via `claude plugin list --json` (inspect path fields). In the plugin root:
   - Check for a `## Docker apt dependencies` section in `skills/hatch/SKILL.md`.
   - Also check for a `DOCKER.md` file at the plugin root with the same section.
   - Extract the bullet-list entries under that heading (stop at the next `##` heading). Ignore lines starting with `#`.
   - **Validate every extracted package name** against `^[a-z0-9][a-z0-9+\-.]+$`. Entries that fail are dropped with a clear warning to the operator — never passed to Dockerfile rendering.
   - Track provenance: `<package-name> — declared by <plugin-name>`.
   - If no section is found for a plugin, skip silently (backward-compatible with plugins that predate this convention).

3. **Unified confirmation prompt** — present the combined deduped list with origin labels:
   ```
   Proposed image packages:
     libsqlite3-dev       — project signal (package.json sqlite3)
     <package-a>          — declared by <plugin-name>
     <package-b>          — declared by <plugin-name>
   ```
   Operator approves, removes, or adds entries. Write the approved set as the final `docker.packages` (persisted before Step 7b.6 renders).

   **Quick mode auto-accept**: if every entry in the combined list (a) passed the validator regex and (b) came from a safelisted source — meaning project-signal entries OR entries declared by plugins where `is_safelisted(marketplace)` is true (claude-plugins-official + gtapps/*) — skip the prompt and accept the list silently. Print a one-line summary so the operator sees what landed: `Quick auto-accepted N image packages (all from safelisted sources). Configure later via /hermit-settings docker.` If ANY entry came from a third-party plugin (operator-confirmed in Step 7b), fall through to the prompt — defaults stop applying once a third-party source contributed apt deps.

### 7b.6. Persist config, then render

**Pre-write gate for `docker.recommended_plugins`:** Re-run Step 7b.10's assertion on every entry. If any fails, return to Step 7b.3 without writing.

Before rendering, persist all resolved choices using `edit-setting` (Commands):

- `docker.packages` (Step 7b.packages)
- `docker.network_mode` (Step 2)
- `docker.recommended_plugins` (Step 7b, post-gate)
- `docker.git_identity_mount` (Step 1 preflight `gitconfig_exists`)
- `browser.enabled` (Step 2)
- `channels.<channel>.state_dir` (Step 7, when applicable)

Complete native permission requests for protected paths. Preserve all other config keys. Each successful write precedes rendering, so an interrupted setup retains the choices.

Run the config-driven CLI with the absolute project root and no stdin:

`render-templates` (Commands)

Parse the JSON verdict before proceeding:

- `{"status":"skipped","reason":"not_converted"}`: **stop setup**. Tell the operator to run `/hermitd:docker-customize "Convert"`, then retry setup. Never continue deployment against these unconverted files.
- `{"status":"skipped","reason":"newer_renderer"}`: stop and ask the operator to update the host plugin before retrying.
- An `error` or nonzero exit: stop with the error; do not build.
- Otherwise the renderer wrote `Dockerfile.hermit` and `docker-compose.hermit.yml`. It copies the entrypoint only if the project has none. If `docker.git_identity_mount` is false, include Step 4's note.

When the result contains `manifest_seed`, pipe **only that field's value** to `manifest-seed.ts`, preserving its absolute paths and plugin version:

`seed-manifest` (Commands)

This seeds only `docker/docker-entrypoint.hermit.sh`, hashing the newly copied on-disk entrypoint. Existing entrypoints are untouched and emit no seed. Do not hand-compute hashes or seed generated Docker templates. `manifest-seed.ts` preserves unrelated baselines and refuses a corrupt manifest.

### 7c. Confirm persisted settings

Read back the settings persisted before Step 7b.6. They are the renderer's source of truth; do not write a second set of defaults after rendering. Confirm the protected writes succeeded before deployment.

For **every** direct Compose command below, build the array immediately before use in the same Bash call, including after an overlay is created:

```bash
COMPOSE_FILES=(-f docker-compose.hermit.yml)
[ ! -f docker-compose.security.yml ] || COMPOSE_FILES+=(-f docker-compose.security.yml)
[ ! -f docker-compose.override.yml ] || COMPOSE_FILES+=(-f docker-compose.override.yml)
```

The order is base, security overlay, operator override. Use `docker compose "${COMPOSE_FILES[@]}"` for all operations.
