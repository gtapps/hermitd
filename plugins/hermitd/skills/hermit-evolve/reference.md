Record notes only inside an open record's turn, using `task-note` (Commands) with arguments `<id>` with the note on stdin. Otherwise skip record notes. Never edit a task file directly.

# Hermit Evolve — Upgrade Steps Reference

Follow steps 1 through 9 using the attempt id passed by the caller. Use the Commands entries from the runner body. Record operator notes, deferrals and findings through `upgrade-attempt` as described there.

### 1. Resolve hatch target, then run the pre-pass

First determine `hatch_target` for settings routing in Step 8:

Run `domain-hatch-preflight` (Commands) and take `target` as `hatch_target`. It owns the whole chain (the stamped file first, then install-scope detection), so hatch, evolve and every domain hatch resolve the target identically. A `plugin_*` `error` at exit 1 still carries the target fields; read them the same way.

If it returns `needs_target_question: true` the project has no stamped target. Use the returned `target_default` and stamp it with `domain-hatch-ensure-target` (Commands) with arguments `--target <target_default>`, so the next run of anything reads an answered file instead of re-deriving.

Then run the deterministic pre-pass, a single analyzer that computes the version gap, the bounded CHANGELOG slice, new config keys, and changed templates/bin, so the steps below act on its output instead of reading and diffing whole files. It also records the gap's `**Leftover check:**` lines for Step 7b:

Run `evolve-plan` (Commands) with `--attempt <id>` and parse its JSON. If `blocked` is set or `errors` is non-empty, stop and hand back the receipt id. If `work_pending` is false, hand back the receipt id. If the core is current and sibling work is pending, continue with Steps 7, 7b, 8 and 9.

**Snapshot the config for the audit ledger.** Once the version check above has decided the run proceeds (so a stop-here run writes nothing), record what `config.json` looked like before any migration touches it:

Run `evolve-snapshot` (Commands) with arguments `--attempt <id> --core=<to>`.

Step 2b migrations write `config.json` (through settings-edit) before the finalizer runs; without this snapshot, the finalizer's audit `before` is taken after those writes and the ledger could only ever show the version stamp and its own defaults merge. It always exits 0; on a `skip` status, continue the upgrade anyway. The finalizer reports which happened as `audit_scope` in Step 9.

### 2. Read the changelog

Read the plan's `changelog_slice`. It already contains only the entries in `(from, to]`, oldest-first — no full-file read. It is input for Step 2b, not output: keep changelog text out of the receipt except for recorded deferrals.

### 2b. Execute version migrations

Use `evolve-steps next` to claim the next prose instruction. Execute only the claimed instruction and write only the listed touches. Use settings-edit for config changes. Record the outcome with `evolve-steps record`. For a choice without a safe default, record it as deferred with the original instruction and options. The coordinator handles script instructions and operator-only notes.


### 3. New config keys

The plan's `new_config_keys` array lists every key in the current `config.json.template` that is missing from the project's config, each as `{path, default}` — a dotted `path` for a nested leaf, or a fully-absent parent carrying its whole default subtree. Operator-set values are never listed, so acting on these never overwrites them.

### 4. Apply new settings

**Delegated mode:** you write nothing here for most keys — Step 9's finalizer applies every still-missing template default itself. There is no prompting (the subagent can't `AskUserQuestion`), and operator-set values are never listed by the plan, so nothing overwrites a choice. If `new_config_keys` is empty, skip this step.

Special-default keys — the **only** keys this step writes, because their value is detected, not templated:
- `language` (0.0.1): when it appears in `new_config_keys`, **auto-detect** the value from `$LANG` and write it now, so the finalizer sees it as already present and skips it:

  Run `settings-set` (Commands) with arguments `language <detected>`.

  A missing `timezone` needs nothing here: the finalizer fills it with the machine's zone.

  (Both are 0.0.1 keys, set at hatch, so they are almost never missing at evolve time.)
- All other keys: **do nothing** — the finalizer writes them from `state-templates/config.json.template`, the same source `evolve-plan.ts` derives `new_config_keys[].default` from, and reports what it added as `settings_added`. The operator tunes them via `/hermit-settings` afterward.

### 4b. Legacy plan-table check

### 5. Update templates

Run `evolve-apply` (Commands) with `--attempt <id>` first, once for Steps 5 through 5c. Parse its JSON receipt: `applied` and `remaining`. On an error, report the error and stop this upgrade rather than claiming files were refreshed.

The script copies missing/unmodified templates and wrappers, parks template conflicts as `<name>.new`, backs up and replaces boot-wrapper conflicts, refreshes unmodified entrypoints, and seeds the corresponding pristine baselines. Resolve only `remaining` entries in Steps 5b–5c; preserve customized files unless that procedure resolves their entrypoint sidecar migration.

On Docker installs, run `.hermit/bin/hermitd-run render-docker-templates <project-root> --attempt <id>` after `evolve-apply`. Generated Docker files are header-gated. `skipped(newer_renderer)` needs a newer host plugin. `skipped(not_converted)` means the installed Docker files stay as they are, so a rebuild applies nothing from this release: record the Convert procedure for the maintainer through `upgrade-attempt note` with `host_command: true`.

Keep the receipt for Step 10:
- Templates: `restored`/`refreshed` from `applied`; `parked-new` counts as `conflicts-parked-N`; untouched `remaining` templates count as kept.
- Bin wrappers: `restored`/`refreshed` from `applied`, with `<name>.bak` for replaced conflicts; untouched `remaining` wrappers count as kept.
- Docker entrypoint: `refreshed` from `applied`, plus only outcomes completed in Step 5c.
- `baseline-seeded` reports baseline recovery only, not a file refresh.

**Never refresh from templates:** sessions, proposals, OPERATOR.md, HEARTBEAT.md, resident-prompt.md and helper-prompt.md (operator-editable), or config.json (handled separately).

### 5a. Migrate obsidian/ surface

If `<project-root>/obsidian/` exists in the target project:

- Leave the directory untouched — operators may have customised it.
- Append to open record notes: `"obsidian/ no longer maintained by hermit; safe to delete or keep as personal vault."`
- Also leave `.hermit/cortex-manifest.json` in place if present — operator-managed.

### 5b. Update boot script wrappers

The Step 5 `evolve-apply` receipt already covers copies, executable modes, conflict backups and the bootstrap safety net. Do not copy or back up these files again. Keep any `remaining` `bin/` entry with `class: "customized-kept"` unchanged and count it as kept in the report.

### 5c. Update the Docker entrypoint (boot-critical, manifest-managed)

Use only the `docker-entrypoint.hermit.sh` entry in the `evolve-apply` receipt's `remaining`. If absent, the script already handled it or there is no deployed entrypoint; use the receipt's outcome and skip the manual procedure. Upstream is `state-templates/docker/docker-entrypoint.hermit.sh.template` under the plugin root.

- **`customized-kept` without `base_path`**: keep the operator's copy unchanged.
- **`conflict` without `base_path`**: save the operator's copy to `.hermit/state/docker-entrypoint.hermit.sh.<UTC-timestamp>.bak`, replace with upstream and `chmod +x`. Report `conflict-replaced(<backup path>)`.
- **`conflict` or `customized-kept` with `base_path`**: perform the sidecar migration below. The script deliberately leaves these entries untouched so replacement cannot get ahead of the sidecar move.

**Sidecar migration (`base_path` present on the entry).** `manifest-seed.ts` keeps the baseline *content* at `state/pristine/docker/docker-entrypoint.hermit.sh`; the plan surfaces it as `base_path` when it exists. With a base you can see which lines are the operator's, so a `conflict` (and a `customized-kept`, which otherwise keeps a copy that drifts further from upstream every release) also moves those lines to the operator sidecar, `<project-root>/docker-entrypoint.hermit-local.sh`, which upstream never touches. Without `base_path`, do exactly the class actions above and nothing here.

1. **Apply the `conflict` action first — for both classes**: the operator's copy to `.hermit/state/docker-entrypoint.hermit.sh.<UTC-timestamp>.bak`, upstream over the managed file, `chmod +x`. A `customized-kept` entry gets the `.bak` too, even though its own class action never writes one: the next step diffs against it. The managed file is at upstream from here on, whatever happens next, so there is no rollback to get wrong.
2. **Park the delta, always**: `diff -u <base_path> <the .bak> > .hermit/state/docker-entrypoint.delta.<UTC-timestamp>.patch || true`. This is the operator's exact hunks even if every later step fails. The `|| true` is required, not defensive: `diff` exits 1 whenever the files differ, which is the only case that reaches this step, so without it the always-taken path reads as a failed command.
3. **Move what the sidecar can carry.** For each hunk, decide the phase from intent: env exports, package installs, directory setup and pre-session checks → `pre-boot`; side services and last-second overrides → `pre-launch`. Append to `docker-entrypoint.hermit-local.sh` under `# --- hermit-evolve <UTC-timestamp>: migrated from docker-entrypoint.hermit.sh ---`, inside an `if [ "$HERMIT_ENTRY_PHASE" = pre-boot ]; then … fi` (or `pre-launch`) branch. Create the file with a `#!/usr/bin/env bash` line if absent (it is sourced, never executed, so it needs no `chmod +x`); **never overwrite existing content** — an operator sidecar is theirs.
4. **A hunk inside a heredoc** (`<<'JSEOF'` … `JSEOF`, or any other), **inside a loop body, or inside the plugin-install logic is never moved.** This is a rule, not a judgment call: the sidecar is sourced between phases, so it cannot reach inside one, and a re-expressed heredoc cannot be verified. Leave those hunks in the parked patch and say which phase they touched — that note is the evidence for a future hook point, or for an upstream fix.
5. **Syntax-check**: `bash -n <project-root>/docker-entrypoint.hermit-local.sh`. On failure, remove the block appended in step 3 and treat every hunk as unmoved. The sidecar is sourced under `set -euo pipefail`, so a broken one would abort the boot.
6. **Report**: `Docker entrypoint: migrated(<moved> moved, <unmoved> in <patch path>)`. Channel notice names `docker-entrypoint.hermit-local.sh` and the counts, no paths; apply the replaced managed file and moved customizations with `hermitd update`. Anything unmoved is the operator's to re-home, and the patch is where it is.

After a migration the operator's next upgrade sees `unmodified` and Step 5c is a plain overwrite. The sidecar is never classified, never backed up, and never read by the plan.

The script already saves the bootstrap recovery backup before refreshing an unmodified entrypoint. Do not repeat that backup.

The update refreshes an unmodified entrypoint in its pre-build pass before launching evolve. Step 10 requests `hermitd update` when evolve runs separately or the update reports `deploy_pending`.

**Baselines after manual entrypoint resolutions.** After replacing or migrating a remaining entrypoint, run `manifest-seed` (Commands) with `{ "plugin_version": "<plan.to>", "entries": [{ "key": "docker/docker-entrypoint.hermit.sh", "file": "<project-root>/docker-entrypoint.hermit.sh" }] }` on stdin. Never seed an unresolved or kept file.

### 6. Clean up session settings

Remove every resolved Hermit env key and every `*_BOT_TOKEN` from `.claude/settings.local.json`'s env object; remove `language`, and remove `outputStyle` only when it equals `outputStyleFor(config.voice)`. The resolved keys are config.env without AGENT_HOOK_PROFILE plus each channel's state-dir key; also remove the legacy AGENT_HOOK_PROFILE key. Preserve unrelated settings and a null-voice operator style. Leave malformed JSON intact and report it.

### 7. Upgrade registered sibling agents

Sibling Upgrade Instructions arrive in the same `evolve-steps next` loop in version order. Use the sibling code and deployed project files named in the instruction. Record each step’s outcome. Record unresolved installations as receipt notes for the maintainer. Leave detected but unregistered plugins for their typed hatch.


### 7b. Leftover check

If Steps 2b and 7 collected no `**Leftover check:**` declarations, skip this step and run no scan.

Collect the declarations from Steps 2b and 7 into one batch and turn them into subjects `{id, terms, kind: "routine_id" | "name", to?}`, each with a unique `id`. A routine-id rename can stay grouped as declared: its old ids as `terms` and the declared pattern as `to`, for example `"to": "hermitd-fitness:<id>"`. The command expands it per old id and scans only renames whose new id is a routine in current `config.json`, listing the rest in `not_live`. Pass a `name` subject only when its replacement exists in the current install; a removal is always live. Check current state, never this run's migration receipt, so replay after a migration still scans. If one old name has two live replacements, list both and leave that reference for the operator to decide.

Pass `{"subjects":[...]}` on stdin to `leftover-check` (Commands). The command changes no operator file: it enumerates candidate references once and records the subjects, with the declarations the plan recorded verbatim, for a later Fix. Subjects in `not_live` have nothing to fix: leave them out of Findings. Judge whether each candidate actually invokes the subject and depends on the declared change: prose and references already in the new form are not hits. Open `context_filtered` example lines when they could be real references; use its counts to check remaining filtered lines in the scoped files when needed. Search further only when a declaration calls for it. A `truncated` result means the check is incomplete: report that, never report none. Do not edit any files in this step. With no real hits, say nothing.

For real hits, record each subject with `upgrade-attempt finding`, supplying its replacement, count, file examples and whether the files are shared. Record one `upgrade-attempt defer` choice for the batch, with `source: leftover-check`, the declarations as instructions, options `Fix them` and `Leave them`, and `skipped: Leave them`. Step 10 routes the choice through [leftover-check.md](leftover-check.md).

### 8. Ensure plugin permissions in settings file

This step reports and never writes. `hermitd update` applies the plugin's sealed permission list when it moves the core plugin, adding missing sealed entries and removing only ones this plugin has retired, and prints what it changed; the operator's own rules are never touched.

Run `permissions-plan` (Commands) with `<resolved-settings-file>` as `.claude/settings.local.json` when `hatch_target` is `local`, or `.claude/settings.json` when it is `committed`. Its one JSON line is `{"missing":[...],"obsolete":[...],"obsolete_deny":[...],"missing_deny":[...]}`. `missing_deny` is separate: it forecasts never-allowed rules the image's managed floor enforces after the next rebuild that neither project settings file carries; the upgrade steps say when to mention it. `missing`, `obsolete` and `obsolete_deny` all empty means the list is current; say nothing. Otherwise the plugin was updated some other way or the sync failed: report the counts, name each `obsolete_deny` entry verbatim (deny rules the operator may have wanted), and give the operator the command that applies them: the `permissions-plan` command as you ran it, with its last argument changed to `permissions-sync`.

### 8b. Retranslate changed notices

Skip this step when `config.language` is unset or `en` (`settings-get` (Commands) with `language`).

Run `messages-scaffold` (Commands) with the language. Its `todo` holds only the script notices this upgrade added or reworded, plus any never translated; when `todo` is empty, skip. Otherwise translate each entry's `en` text into the language (its `note` gives context; keep every `{placeholder}` token verbatim), write `.hermit/state/messages-draft.json` as `{"language":"<language>","locale":"<BCP 47 tag>","strings":{"<key>":"<translation>"}}`, and run `messages-apply` (Commands). Translate again, once, any key it returns under `rejected`; a key still rejected sends in English and doctor reports it. Existing translations and the operator's custom wordings are kept. Report `Messages: retranslated-<applied>`.

### 9. Write updated config

Run `upgrade-run --context full` through the Commands entry with the attempt id. It re-reads live config, merges missing defaults, confirms the applied versions and records the result. If it still needs prose work, return to `evolve-steps next`. Hand back the receipt id after a terminal outcome.
