# Environment, Docker and browser flags

## env

- Show current `env` values from config.json in a table:
  ```
  Environment Variables (config.json env → resident launch overlay)

    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE              65
    MAX_THINKING_TOKENS                          10000
    CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES 1

  Hook profile (process-scoped, not written to settings.local.json)

    AGENT_HOOK_PROFILE              (unset → strict on an always-on launch)
  ```
- **Protected keys** that cannot be changed via this command: `AGENT_HOOK_PROFILE`. If the operator tries to set one, respond: "The hook profile is resolved at boot: unset means strict for an always-on launch and standard for an interactive one, and an ambient value in the launch environment outranks config. To pin it, edit `config.json` `env` directly; the boot script validates it and floors an always-on launch at standard on the next start."
- Ask for an env var to set, change, or remove (forms: `<KEY> <VALUE>`, `remove <KEY>`, or `done`; default done).
- Loop until operator says "done", "skip", or presses Enter:
  - If input targets a protected key: reject with the message above
  - If input is `remove <KEY>`: `unset env.<KEY>`
  - If input is `<KEY> <VALUE>`: `set env.<KEY> '"<VALUE>"'` — env values must stay **strings**, and `set` JSON-parses its argument, so a bare `20000` would land as a number and reach the launch overlay as one.
- Note: "Env changes reach the session through the launch overlay at the next `hermitd-start`. Type `/hermitd:hermit-restart` in a terminal or the Claude app to apply them."

## docker

- Show current `docker.packages` list:
  ```
  Docker Packages (config.json docker.packages → Dockerfile.hermit)

    build-essential
    ffmpeg

  (or "No packages configured" if empty)
  ```
- Ask whether to add or remove packages. Validate added names against `^[a-z0-9][a-z0-9+\-.]+$`, deduplicate, and preserve the rest of the list. Apply the complete array with `settings-edit set docker.packages '<JSON array>'`; complete the protected-path native permission request. Removing a package drops only that name.
- Tell the operator: "Rebuild on the host with `hermitd restart --build` (from stopped, `hermitd start --build`). The wrapper renders from the current package list before building."

- Then show current `docker.recommended_plugins`:
  ```
  Recommended Plugins (config.json docker.recommended_plugins)

    [enabled]  context7 (claude-plugins-official) — auto-installed on boot
    [enabled]  hermitd-homeassistant (hermitd-homeassistant) — auto-installed on boot

  (or "No recommended plugins configured" if empty)
  ```
  Display each entry as `[enabled/disabled]  <plugin> (<marketplace>)` — show the `org/repo` (the `marketplace` field) in parens.
- Ask: "Enable, disable, add, or remove recommended plugins? (e.g., 'enable context7', 'add context7', 'add superpowers obra/superpowers-marketplace', 'remove superpowers', or 'done') [done]"
- Loop until operator says "done", "skip", or presses Enter:
  - `enable <PLUGIN>`: `set docker.recommended_plugins.<index>.enabled true`
  - `disable <PLUGIN>`: `set docker.recommended_plugins.<index>.enabled false`
  - `remove <PLUGIN>`: read the list, drop that entry, `set docker.recommended_plugins '<remaining array>'`
  - `add <PLUGIN> [<MARKETPLACE>]`: append an entry with `scope: "project"`, `enabled: true` and write the whole list back with `set docker.recommended_plugins '<array>'`. `<MARKETPLACE>` is an `org/repo` (e.g. `obra/superpowers-marketplace`) or omitted (defaults to `anthropics/claude-plugins-official`). The marketplace need not be registered locally: the container entrypoint adds it on first boot. **Dedupe rule:** refuse the add if an existing entry has the same `(plugin, marketplace)` pair (scope is NOT part of the key) — operator should `enable` or `remove` first.
  - If input is just a plugin name without a verb: treat as `enable` if it exists, `add` if it doesn't
- After changes, note: "Restart container to install new plugins: `hermitd restart`"

## browser-chrome-args

- Show the current `browser.chrome_args` list (or "No extra Chrome flags" if empty). These flags are appended to every launch of the agent's browser, after its own; WebGL is the separate `browser-software-webgl` setting.
- Ask which flags to add or remove. Each entry is one flag starting with `--`, with its value after `=` (`--lang=pt-PT`). Apply the complete array with `settings-edit set browser.chrome_args '<JSON array>'`; it takes effect at the next start of the agent's browser.
- A refused flag stops the browser with `browser_arg_refused:<flag>` (the list is in [config-reference.md](../../docs/config-reference.md) under `browser`); tell the operator which flag to remove.

## browser-options

- Show `browser.options` (agent-browser config keys, or "No agent-browser options") and `browser.unsafe` (or "No unsafe opt-ins").
- Ask what to change. Write each whole value with `settings-edit set browser.options '<JSON object>'` or `settings-edit set browser.unsafe '<JSON array>'`. The key lists, the tokens `browser.unsafe` accepts, and what each opt-in gives up are in [config-reference.md](../../docs/config-reference.md) under `browser`; name that cost to the operator before adding a token.
- A refused key stops the browser with `browser_option_refused:<key>`; tell the operator which entry to change.
