---
name: ha-apply-change
description: Validate and apply a generated HA automation or script YAML with safety checks and reload. Use after building or modifying an automation.
allowed-tools:
  - Bash
  - Read
  - Write
---

# Apply HA Change

## Steps

1. **Pre-check**: Run `${CLAUDE_PLUGIN_ROOT}/scripts/ha-agent-lab ha policy-check <artifact_path>` to verify safety. Require `file` to match the intended YAML path before using `decision`. An `entity_id` result means the CLI treated the argument as an entity. Check that the file exists and ends in `.yaml` or `.yml`, then repeat the check.
   - `"deny"` (strict mode): stop and explain why. Create a proposal via `/hermitd:proposal-create`.
   - `"ask"` (ask mode): include the sensitive entities in the preview in step 2.
   - `"allow"`: proceed to step 2.

2. **Preview**: Present the artifact, policy result, affected entities, and reload domain. Get operator confirmation before running step 3, which also reloads the domain. A changed artifact or target requires a fresh preview.

3. **Validate and apply**: Run `${CLAUDE_PLUGIN_ROOT}/scripts/ha-agent-lab ha validate-apply <artifact_path> --reload automation` (or `script`).
   - This runs HA config check, **pushes the config to HA via REST**, then reloads the domain.
   - The artifact must include `id:` at the top level — if missing, the CLI derives an ID from the alias or filename and warns in the output. A derived ID drifts if the alias is renamed, creating a duplicate.

4. **Post-apply**: Use this invocation's JSON and its `report_path` when present. The latest report may belong to another run.
   - `{"status":"invalid","reason":"simulation_failed"}`: the artifact references missing entities or hits a blocked reason; run `ha simulate <artifact_path>` for the list and fix the YAML.
   - `status: blocked` or `{"error":...}` stops the workflow. Surface the reason. A reload error can follow a successful push. Check the target with `ha get-automation-config <id>` or `ha get-script-config <id>` before considering another write.
   - Report the config ID and read-back separately from reload. `creation_ok: true` confirms REST returned an object with a matching alias if supplied. `reload_attempted` alone proves neither installation nor runtime behavior.
   - `creation_ok: false` + message contains "YAML mode" — HA is in YAML config mode (403). Tell the operator to place the generated YAML in their HA config directory and reload manually.
   - `creation_ok: false` + other message: the push was not verified. Show the message.
   - If the report shows `config_check_ok: false`, flag the failed check even if the push succeeded. Only on overall success, update your auto memory if this automation introduces a new pattern.

## Safety

- This skill only reloads `automation` and `script` domains.
- A `deny` policy verdict stops the apply; an `ask` verdict requires approval covering the sensitive entities.
- The operator must confirm before any reload happens.
