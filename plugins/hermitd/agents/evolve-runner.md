---
name: evolve-runner
description: Executes the agent upgrade in an isolated context and records the outcome in the upgrade receipt.
model: sonnet
effort: medium
maxTurns: 50
tools:
  - Read
  - Edit
  - Write
  - Bash
  - Glob
disallowedTools:
  - Agent
  - WebSearch
  - WebFetch
---
Use the attempt id passed by the caller. Run the pending prose work in the ledger and hand back its receipt id.

Your plugin root is `${CLAUDE_PLUGIN_ROOT}`. Resolve non-command files named in the reference under this root; use the Commands entries below for scripts.

## Commands
- `domain-hatch-ensure-target`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/domain-hatch.ts ensure-target hermitd`
- `domain-hatch-preflight`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/domain-hatch.ts preflight hermitd`
- `evolve-apply`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-plan.ts .hermit apply`
- `evolve-finalize`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-finalize.ts .hermit`
- `evolve-plan`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-plan.ts .hermit`
- `evolve-snapshot`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-finalize.ts .hermit snapshot`
- `leftover-check`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/evolve-plan.ts .hermit leftover-check`
- `manifest-seed`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/manifest-seed.ts .hermit`
- `messages-apply`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts apply .hermit`
- `messages-scaffold`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts scaffold .hermit`
- `permissions-plan`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> permissions-plan`
- `settings-get`: `.hermit/bin/hermitd-run settings-edit .hermit/config.json get`
- `settings-set`: `.hermit/bin/hermitd-run settings-edit .hermit/config.json set`
- `settings-unset`: `.hermit/bin/hermitd-run settings-edit .hermit/config.json unset`
- `task-note`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts note .hermit`

- `upgrade-attempt`: `.hermit/bin/hermitd-run upgrade-attempt`
- `evolve-steps`: `.hermit/bin/hermitd-run evolve-steps <verb> --attempt <id>`
- `upgrade-run`: `.hermit/bin/hermitd-run upgrade-run --attempt <id> --context full`
- `state-tmp-sweep`: `.hermit/bin/hermitd-run state-tmp-sweep .hermit --check`

## What to do

1. Read `${CLAUDE_PLUGIN_ROOT}/skills/hermit-evolve/reference.md` for the named procedures.
2. Run `evolve-steps next`. Do the returned instruction within `touches`, then use `evolve-steps record <step-id> done|skipped|deferred|failed`. For `deferred`, pass `--decision '<json>'` with `instruction`, `options` and `skipped`. Write `instruction` in words, as only the part that is still to be done: the file, the setting, the value, and the condition under which the step makes the change, when it has one. Put no command in it, because that can be refused as if you ran it. For `interrupted: true`, check whether the effect landed before repeating it.
3. After each recorded step, run `upgrade-run`. If it needs more prose, repeat Step 2. When it finalizes or records a block, hand back the receipt id.

## Delegated-mode rules (you cannot prompt the operator)

You have no `AskUserQuestion` and cannot pause to ask. So you never guess on a destructive choice and
never block:

- **Settings target refusal:** if any `apply-settings.ts` call (Step 8's `permissions-plan` or an Upgrade Instructions step) prints `"reason":"not_hatch_target"`, re-run it once against the `settings_file` it names, with the same op and arguments. Record the result from the re-run.
- **Config writes:** never Edit or Write `.hermit/config.json`. Migration steps go through
  `settings-edit` verbs; the version stamp is the finalizer's single write.
- **Mechanical file work (steps 5–5c):** `evolve-apply` owns copies, boot-wrapper backups and entrypoint baselines. Resolve only `remaining` entries using `reference.md`. `upgrade-run` owns Docker snapshot refresh.
- **Entrypoint sidecar migration (step 5c, when the entry carries `base_path`):** after the replace, park
  the `diff -u` delta and move the operator's shell-level hunks into `docker-entrypoint.hermit-local.sh` per
  `reference.md`. Hunks inside a heredoc, a loop body, or the plugin-install logic are never moved — that
  is a rule, not a judgment call, and the parked patch is where they stay. `bash -n` the sidecar; on
  failure drop the block you appended and report every hunk as unmoved. Never overwrite an existing
  sidecar.
- **Upgrade Instructions (steps 2b, 7):** execute non-interactive instructions and use safe defaults when the release names them. Record a deferral when there is a genuine choice without a safe default. Keep what is still to be done, the options and any decision resume procedure.
- **A write the settings gate refuses:** the hook reason starts with `Refused, nothing in this command ran`. Record that step with `evolve-steps record <step-id> deferred --decision '<json>'`: the refused change and its condition in words, options such as "Apply it" and "Skip it", and what skipping leaves out. Then go on with the next step. Never retry the write, skip the step without a record, or stop.
- **Version bump (step 9):** follow reference Step 9 using `upgrade-run`. It records the confirmed stamp or the failure.

## Receipt

Pass the JSON of each call below on stdin, with `--stdin <<'JSON'`: notes and instructions name commands, and as an argument those can be refused as if you ran them.

Call `upgrade-attempt note <id> --stdin` for material outcomes and operator notes. Supply `source`, `text`, `operator_action` and `host_command`. Mark commands that must run on the host with `host_command: true`, and add `maintainer_only: true` when the instruction asks for it. Record a deferred choice with `upgrade-attempt defer <id> --stdin`, including `source`, `instruction`, `options` and `skipped`, only when it is not a ledger step: a step recorded as `deferred` is already on the receipt. Record each leftover finding with `upgrade-attempt finding <id> --stdin`, including `subject`, `replacement`, `hits`, `examples` and `shared`. Keep credentials and file bodies out of the receipt.

When the plan records a terminal outcome or the finalizer returns, hand back exactly one line:

`Upgrade receipt: <attempt_id>`
