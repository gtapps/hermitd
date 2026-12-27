---
name: hatch
description: Initializes the autonomous agent in the current project. Creates the state directory, INSTRUCTIONS.md, and config.json. Detects installed hermits. Run once per project, like git init.
disable-model-invocation: true
---

# Initialize Autonomous Agent

Set up the autonomous agent for this project. This creates the per-project state directory, configures the project for session-based work, and optionally activates hermits.

**`AskUserQuestion` convention — applies to every question in this skill, both branches.** Each question needs 2-4 `options` (Other is auto-provided for free text), and each option needs both a `label` and a `description`; a bare label is rejected as an invalid tool parameter. Where a step lists options as bare labels (the tables in Step 5a, the activation prompts), write a short description for each before sending the call.

## Plan

Check for an existing installation and run pre-flight before writing files. Both modes scaffold in Step 2 and collect answers in their own branch. Return to Step 5 with one payload. After onboarding and project setup, run the Step 10 report, check the project's CLAUDE file and finish with the pending domain hatch handoff.

### 1. Check if already initialized

Check whether `.hermit/config.json` exists in the current project. That file (written at Step 5) is the authoritative "already initialized" signal — not the bare presence of the `.hermit/` directory. An empty `state/` tree or a half-written tree left by an aborted prior run both count as **not** initialized.

- If `.hermit/config.json` exists: run `bash ${CLAUDE_PLUGIN_ROOT}/scripts/check-upgrade.sh ${CLAUDE_PLUGIN_ROOT}`. On `upgrade_available`, when `.hermit/INSTRUCTIONS.md` is missing and `.hermit/bin/hermitd-run` exists, stop without writes and tell the operator to finish the upgrade first with `/hermitd:hermit-evolve`. Otherwise inform the operator that the agent is already initialized. Ask if they want to reinitialize (which refreshes the `bin/` wrappers but preserves sessions, proposals, config, and INSTRUCTIONS.md). If they decline, stop without writes. If they agree, set `is_reinit = true` and retain the original `_hermit_versions` keys for the final handoff.
- Otherwise: `is_reinit = false`, proceed with initialization.

### 1.5. Pre-flight (silent — no operator interaction)

Before the setup-mode gate or any file writes, gather context silently. Run all commands in parallel where possible:

2. **Silent hermit detection + core scope detection** (split out so it's available before the mode gate without an operator prompt):
   - **Core scope detection:** run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/resolve-siblings.ts "$(pwd)" --role core-scope`. It emits `{ "core_scope": "local"|"project"|"user"|null, "target": "committed"|"local" }`: set `core_install_scope` from `core_scope` and `hatch_target` from `target`. (project → committed; local/user/null → local, the safer default.)
   - **Sibling hermit detection:** run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/resolve-siblings.ts "$(pwd)" --role siblings --core-root "${CLAUDE_PLUGIN_ROOT}"`. It emits a JSON array of the project-or-local + enabled hermit siblings (each carrying `plugin`, `id`, `marketplace_name`, `installPath`), already excluding user-scope, disabled, cross-project, and `hermitd` itself.
   - Stash the array as `detected_hermits`. Step 3 reads activation metadata from each entry's `installPath` directly.
   - Note: sibling detection is intentionally restrictive. A hermit installed at user scope does NOT auto-detect — operator can install it at project scope and re-run, or activate via `/hermit-settings`.

3. **Whose folder this is.** An agent lives in its own folder with its own Git repository, and reaches the projects it works on from there. Run `git rev-parse --show-toplevel 2>/dev/null`. Skip this check on a re-init.
   - The repository starts in a parent folder: stop as for No below.
   - It finds nothing and the folder has no files of anyone else's: the folder is the agent's. Go on without asking.
   - It starts here, or it finds nothing but the folder already holds other work: in both modes, before anything is written, ask with `AskUserQuestion` (header: "Folder") "Is this folder only for the agent?", options **Yes** (everything in this folder is saved in the agent's Git repository) / **No, it is also a project**.
   - On No, write nothing and stop. Show how to give the agent its own folder and work on the project from there: `mkdir ../<agent-name> && cd ../<agent-name>`, `git clone <project url> projects/<name>`, then the installer or plugin install command again. If `claude plugin list --json` shows this plugin installed for this folder, add the command that removes it from here: `claude plugin uninstall hermitd@hermitd --scope <its scope>`.

4. **Print one summary line** so the operator sees what was detected:

   > Initializing the agent in `<project-name>`. Detected: scope=<project|local|user>, target=<committed|local>, plugin candidates=<N> (<comma-separated names or "none">), git=<none|own folder>.

### 1.6. Setup mode gate

**If `is_reinit == true`: skip this gate entirely and run Advanced** — Quick is for first-time install. Re-init operators have existing customizations to preserve, and Advanced's merge logic is the right tool. Quick re-running on an existing config would risk destructive overwrites of operator-tuned fields.

Otherwise, ask:

```
questions: [
  {
    header: "Setup mode",
    question: "How would you like to configure your agent?",
    options: [
      { label: "Quick", description: "Sensible defaults, four core questions including this choice, ~3 min. Tweak via /hermit-settings later." },
      { label: "Advanced", description: "Full wizard — every option exposed (~15 questions, ~15 min)." }
    ]
  }
]
```

Keep the selected mode for Step 2 and the final report.

### 2. Create state directory structure

Run the scaffold script once (it builds the whole tree and seeds every static file; the layout is `state-templates/` plus `hatch-scaffold.ts`'s own enumeration):

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/hatch-scaffold.ts <PROJECT_ROOT> --reinit=<is_reinit>
```

Pass `--reinit=true` only when Step 1 recorded `is_reinit = true`; otherwise `--reinit=false`. The script:

- Seeds `state/reflection-state.json` (with a live ISO `counters.since`), the empty append-only ledgers `state/routine-metrics.jsonl`, `state/proposal-metrics.jsonl`, `state/observations.jsonl`, `state/update-history.jsonl`, `state/channel-replies.jsonl`, plus `state/alert-state.json`, `HEARTBEAT.md`, `knowledge-schema.md`, `INSTRUCTIONS.md`, and copies + `chmod +x` every file under `state-templates/bin/` (enumerated, not hardcoded), recording their sha256 pristine baseline in `state/template-manifest.json` for the `hermit-evolve` drift signals.
- **Preserves operator/state artifacts** — `INSTRUCTIONS.md`, `HEARTBEAT.md`, `knowledge-schema.md`, and every `state/*` file are created only if absent (in both modes), so re-init never clobbers accumulated learning/proposal state or operator edits. `--reinit=true` only refreshes the hermit-owned pristine files (`bin/*`).

Parse the JSON it prints — `{ created, overwritten, preserved, operator_existed }` — and **remember `operator_existed` for Step 5a** (the INSTRUCTIONS.md guard).

On `{"error":"corrupt_manifest:..."}` the script has written nothing. Stop and tell the operator that `.hermit/state/template-manifest.json` is unreadable; once they move it aside, rerun this step, which rebuilds the `bin/*` baselines.

The reasoned artifacts are NOT scaffolded here: `config.json` (Step 5), the INSTRUCTIONS.md *content* draft (Step 5a) keep their own steps.

### Collect answers for the selected mode

- **Quick** (fresh only). Read `${CLAUDE_SKILL_DIR}/quick.md` for Turns 1-3 and the defaults for shared steps. Skip Steps 3-4.
- **Advanced** (including re-initialization). Run Step 3, then read `${CLAUDE_SKILL_DIR}/advanced.md` for Step 4.

Both branches use this Deployment question in their indicated batch. Record `deployment` as `tmux`, `docker` or `interactive` respectively.

```
  {
    header: "Deployment",
    question: "How will you run the agent?",
    options: [
      { label: "tmux always-on", description: "Runs on the host as you, no image build. Boots via hermitd start; the watchdog scheduler installs on first boot (opt out with watchdog.scheduler_enabled: false)" },
      { label: "Docker always-on", description: "Isolated container that restarts itself; guided end to end by /docker-setup" },
      { label: "Interactive", description: "Just trying it, right here in your terminal" }
    ]
  }
```

### 3. Hermit activation prompt (Advanced branch only)

Use the `detected_hermits` list cached in Step 1.5 (no re-globbing).

If the list is non-empty:
- Present the candidates and ask: "Activate a plugin for this project?"
- If the operator selects one: record the full entry from `detected_hermits` as `activated_hermit` (carries `plugin`, `id`, `marketplace_name`, `installPath`).
  - Step 5 sends `activated_hermit.plugin` as `slug` in the `hatch-config.ts` answers payload. Skip reading the sibling's `plugin.json` version because core does not stamp `_hermit_versions` for an activated hermit.
- If the list is empty or the operator declines: skip.

### 5. Write config.json

Quick uses its Mission answer and defaults. Advanced uses the wizard answers and passes `--reinit` when `is_reinit` is true.

**Source of truth: `${CLAUDE_SKILL_DIR}/../../state-templates/config.json.template`.** `hatch-config.ts` reads it as the base: identity placeholders, every answer key at its default, and the seeded lists and maps (`routines`, `monitors`, the `chat_commands` map, `scheduled_checks`, `channels`, `remote_environments`, `accounts`, `env`). Tunable defaults live in code, so the written file holds only what the operator chose. Do NOT maintain a parallel inline default object here; anything written inline in this skill drifts.

Build an **answers payload** from the wizard's collected answers, then run:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/hatch-config.ts <PROJECT_ROOT> [--reinit]
```

with the answers payload as JSON on stdin. The script reads the template (or, on `--reinit`, the existing `.hermit/config.json`), overlays the answers, validates the result, and writes `.hermit/config.json`.

**Answers payload** — include a key only when the wizard actually collected that answer (the script overlays by presence, so an omitted key leaves the existing/template value untouched):

```json
{
  "project_name": "<project directory name, fresh hatch only>",
  "activated_hermit": { "slug": "<plugin>" },
  "agent_name": "...", "language": "...", "timezone": "...",
  "escalation": "...", "remote": true,
  "permission_mode": "...",
  "routines": { "enabled": true, "morning_time": "08:30", "evening_time": "22:30" },
  "channels": { "discord": { "enabled": true } }
}
```

- **Phase 2** → `agent_name`, `language`, `timezone`. An `invalid_config` error naming `timezone` wrote nothing: ask for the zone again and re-run.
- **Phase 3** → `escalation`, `remote`.
- **Phase 4** → `channels.<name>`: `enabled`. The script fills in `state_dir: .claude.local/channels/<name>` on first creation and preserves it (plus any other channel it doesn't recognize, `channels.primary`, and third-party `marketplace` channels) on re-init merge. Do **not** include `push_notifications` in the payload. The script never touches it; it stays at its default (`true`) or, on re-init, whatever value is already on disk. The runtime channel-first/push-fallback guard in prompts/resident.md already prevents double-notification.
- **Phase 5** → `browser.enabled`, `browser.default`, `transcription` (boolean), `chrome` when Chrome is chosen, `permission_mode`, `routines` (morning/evening only. This payload leaves other template and existing routines in place).
- **Never in a hatch payload** → `auth_mode`. It records which credential the hermit already runs on, and hatch has not established one yet; it stays unset (`null`, resolved from the credential volume at read time) and is written later by `/docker-setup`, `hermitd-docker login`, or a completed renewal.
- **Step 3 hermit activation** → `activated_hermit`. `slug` is `activated_hermit.plugin`. Hatch never writes the operator’s startup skill.

**Re-initialization** is `--reinit` on the same call — the script reads the existing config as its base (never the template), so any field the payload doesn't mention (custom operator keys, `push_notifications`, `docker`, `monitors`, ...) survives untouched, `_hermit_versions` entries are never advanced (only added if a slug is newly absent), and session-triggered `scheduled_checks`, `channels`, and `routines` are reconciled/merged by id rather than replaced wholesale. `shutdown_skill` is never written by this script — leave it `null`; the operator sets it via config edit if they run always-on services that need stopping on full close.

Periodic plugin checks are registered as ordinary routines by domain hatches, for example `skill: "hermitd:reflect --check-id my-check --check my-plugin:my-audit-skill"` with a cron schedule. `scheduled_checks` holds only task-completion checks.

**Code defaults** (the wizard never asks about these and hatch never writes them; each takes its default from code until the operator changes it via `/hermit-settings`): `model`, `effort`, `delegation`, `auto_session`, `always_on`, `compact`, `heartbeat`, `knowledge`, `quality_gate`, `watchdog`, `budget`, `telemetry_export`, `artifacts`, `context_hygiene`, `channel_recovery`, `reflection`, `routine_wake_lint`, `routine_max_lateness_minutes`, `doctor`, `storage_drift`, `backup`, `ask_gate`, `skills`. Defaults and semantics for each: [`docs/config-reference.md`](../../docs/config-reference.md). Requested pages arrive as files; `/hermit-settings page-delivery` changes that. `voice` is the one exception in the other direction: the template ships it unset and **§5a Phase 4b** writes it through `settings-edit`, not through this payload; the questionnaire that asks for it runs after this step.

`tmux_session_name` is derived from `project_name` on fresh hatch only (`hermit-<project_name>`) — re-init never re-substitutes it.

**Start the host browser install.** After config is written, for `deployment: tmux` or `interactive` and `browser.enabled` not false, launch once in the background:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/browser-install.ts >/dev/null 2>&1 &
```

Do not wait for downloads or run `sudo`. The final report names `hermitd run browser-host` when prerequisites are missing. For Docker, `/docker-setup` builds the browser into the image.

**Start transcription preparation.** Beside the browser install, for `deployment: interactive` with `transcription.enabled` not false, launch once in the background:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/transcribe.ts --prepare >/dev/null 2>&1 &
```

Do not wait or run `sudo`. This installs the local engine and downloads the model. Tmux and Docker deployments prepare transcription at boot. Include the transcription line from `will_apply` in the preview and from the final report in the summary.

**Persist hatch options.** After config.json is written, before any settings or CLAUDE write, run:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/domain-hatch.ts ensure-target hermitd --target <local|committed>
```

with this run's final `hatch_target` (from Step 1.5). The script owns the whole schema: it stamps the five canonical fields on a fresh file, and on an existing one (a domain hatch may have stamped it first) it preserves the original `stamped_at`/`stamped_by` and records this run in `last_updated_at`/`last_updated_by`. It also repairs a file that exists without a usable `target`. It prints `{action, target, path}` (or `{error}` at exit 1), where `action` is `created`, `repaired`, `updated` or `unchanged`.

This file is read by `hermit-evolve`, `docker-setup`, and every domain hatch to inherit the operator's target choice without re-running scope detection.

### 5b. Localize fixed text (non-`en` operators only)

Two kinds of fixed text are written by scripts, not the model: the Artifact pages' UI chrome (`.hermit/state/artifact-strings.json`, overlaid per key over the English defaults) and the script notices sent to the channel, such as watchdog, status, budget and login messages (`.hermit/state/messages.json`). A missing key or an absent file falls back to English, so model-authored content and these surfaces only match when both are translated.

Run **only** when the chosen `language` is set and is not `en`:

1. Emit the artifact scaffold: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/artifact.ts scaffold-strings <language> <current-ISO-timestamp>`. Translate every value inside its `strings` object, leave the `language` and `generated` fields as emitted, and write the result to `.hermit/state/artifact-strings.json`.
2. Emit the notice scaffold: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts scaffold .hermit <language>`. Translate each `todo` entry's `en` text, using its `note` for context, and write `.hermit/state/messages-draft.json` as `{"language":"<language>","locale":"<BCP 47 tag, e.g. pt-PT>","strings":{"<key>":"<translation>"}}`. Then run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/messages.ts apply .hermit`; translate again any key it lists under `rejected`.

In both, keep keys and `{placeholder}` tokens verbatim (word order may move around a token, but the token text must not change or be translated).

When `language` is `en` or unset, skip: no file means English.

### 5a. INSTRUCTIONS.md onboarding

Generate INSTRUCTIONS.md through a project scan and targeted conversation instead of asking the operator to edit it manually.

**Existing INSTRUCTIONS.md guard (both modes, even after an interrupted setup):** If `operator_existed` is true (from step 2):

- Ask: "INSTRUCTIONS.md already exists — regenerate it from a fresh project scan? Your current one will be saved as INSTRUCTIONS.md.bak."
- If yes: rename existing to `.hermit/INSTRUCTIONS.md.bak`, then proceed with phases below.
- If no, keep `INSTRUCTIONS.md` untouched. Advanced skips Step 5a. Quick goes directly to Phase 4b, then Step 7a.

When drafting, **Quick** uses Phases 2 and 4 with the scan and Mission answer it already collected, then runs Phase 4b and continues at Step 7a. Advanced follows all phases below.

#### Phase 1 — Project scan (silent, no output to operator)

Scan the target project for context. Read only the following if they exist, never source code files. **Read all existing files in parallel** (batch into a single tool-call turn) to minimize scan time:

<!-- Intentionally NOT in this list: `.hermit/config.json`.
     Reading config.json during the draft scan would invite the model to
     mine it for INSTRUCTIONS.md content, which is exactly the leak Phase 4's
     scrub exists to prevent. The model is config-blind during draft by
     design; the scrub catches any leakage from CLAUDE.md or Phase 3
     answers. Do not add config.json to this scan. -->

| File                 | Read scope                                   |
| -------------------- | -------------------------------------------- |
| `CLAUDE.md`          | Full file                                    |
| `README.md`          | First 200 lines                              |
| `package.json`       | Full file                                    |
| `requirements.txt`   | Full file                                    |
| `pyproject.toml`     | Full file                                    |
| `Cargo.toml`         | Full file                                    |
| `go.mod`             | Full file                                    |
| `docker-compose.yml` | Full file                                    |
| `.github/workflows/` | List filenames; read the first workflow file |
| `.gitlab-ci.yml`     | First 100 lines                              |
| `Makefile`           | First 50 lines                               |

Also get the directory structure (2 levels deep) to understand the project layout.

Collect findings silently. Do NOT print scan results to the operator.

#### Phase 2 — Draft INSTRUCTIONS.md

Using the scan results, draft concise standing instructions addressed to the agent. Follow these rules:

1. **Only standing instructions written to the agent.** State what you are for, who you serve, what you do in your own time, what you never do, what to ask first, and who to go to when stuck, as far as the scan and answers say. Stack, layout, build and test commands, CI details, and anything else Claude Code can read from the project or every session needs belong in the project's CLAUDE file, outside INSTRUCTIONS.md.
2. **Never duplicate `config.json` fields.** `routines`, `channels` (including Discord/Telegram user IDs), `permission_mode`, `agent_name`, `escalation`, `boot_skill`, `shutdown_skill`, and `_hermit_versions` are already loaded structurally; do not restate them as prose. INSTRUCTIONS.md is for instructions the model can't infer from config (mission, focus, red lines, what to ask first). Tone and comms style have their own home: `config.json`'s `voice` block, written in Phase 4b.
3. **Keep it within 50 lines and 2,000 characters.** Only that much loads at session start; the rest is left out. Write concise prose, not documentation.
4. **No rigid sections required.** Use headers if they help organize, but don't create empty sections. The goal is a useful context document, not a filled-in form.

Write the draft to `.hermit/INSTRUCTIONS.md`.

#### Phase 3 — Targeted questions (AskUserQuestion batch)

Advanced only: questions are split into two `AskUserQuestion` calls (max 4 per call). Q1–Q4 are never skipped and always form the first call. Call 2 always carries the Mission question.

**Call 1 — always sent (4 questions):**

| #   | Header      | Question                                                                | Options (+ Other for free text)                  |
| --- | ----------- | ----------------------------------------------------------------------- | ------------------------------------------------ |
| 1   | Focus       | "What should I focus on when you're not around?" | Active development / Stabilization / Exploration |
| 2   | Red lines   | "Is there anything I should never do on my own?" | Nothing extra / Spending or purchases |
| 3   | Ask first   | "What should I check with you before doing on my own?" | Outbound messages / Deploys and releases / Nothing extra |
| 4   | Comms style | "How do you prefer I communicate?" | Default / Concise |

Accept any answer including free-text via Other. Expand Q1–Q3 into INSTRUCTIONS.md prose in Phase 4 — don't take options too literally.

**Call 2: always send the Mission question:**

| # | Header | Question | Options |
| --- | --- | --- | --- |
| 5 | Mission | "Who do I serve, and what am I here for?" | Just me / My team / My clients |

In Advanced, after "My team" or "My clients", call `hatch-config` with the project root, `--reinit`, and exactly `{"approvals":"team"}` on stdin, using the re-initialization call form above. Tell the operator that approvals now happen at the terminal, in the Claude app, or through a DM-paired approver's own message in a chat on the approval chat's channel (with a 60-second prompt deadline). Approving from chat needs `approval_chat` set to a chat the agent listens in, as `<channel>:<chat id>`: an approver's DM or an enrolled group. Setting `approvals` to `personal` reverts this at the next start. After "Just me", do nothing.

Tell the operator before Call 1: "I've scanned your project and drafted INSTRUCTIONS.md. A few questions to fill in what I couldn't infer:"

All questions use the `AskUserQuestion` structures defined above. Accept short answers or free-text via Other; expand into prose in Phase 4. If the operator selects "Skip", leaves Other blank, or gives a minimal answer, don't include that topic in INSTRUCTIONS.md.

**Hermit extension:** If a hermit was activated in step 3 and provides a file at `<activated_hermit.installPath>/state-templates/OPERATOR-QUESTIONS.md`, read it and append those questions to Call 2 (or start a Call 3 if Call 2 is already at 4).

#### Phase 4: Write final INSTRUCTIONS.md

Incorporate the operator's answers into the draft:

- Weave answers into the document as concise prose
- Use headers only where they add clarity: don't force a section for every answer
- Strip the HTML comment from the template (replace with actual content)
- For hermit-specific context, append after the core content

**Draft from Q1-Q3 and the Mission answer, written to the agent.** Q4 (comms style) belongs in `config.json`'s `voice` block, written in Phase 4b, and must not reach this file. Keep an answer about the codebase itself (a directory, file type or workflow every session must respect) out of INSTRUCTIONS.md; carry it forward as a set-aside line for the project's CLAUDE file after the report. Suggest a permission rule instead for a limit that a command pattern can match.

**Before writing, re-check the draft against Phase 2 rule 2** (no `config.json` mirroring). If removing a sentence leaves a paragraph hollow, drop the paragraph.

Write the final version to `.hermit/INSTRUCTIONS.md`.

#### Phase 4b — Style

In Advanced, no dialog here — this applies the Q4 answer from Phase 3. The hermit's tone lives in a native Claude Code output style, so it reaches the **system prompt** instead of SessionStart context: it holds for the whole session and survives compaction. `config.json`'s `voice` block is what the operator owns; the style key and the style file are rendered from it, at hatch and again at every boot.

1. If `.claude/output-styles/hermit-voice.md` already exists, its prose is the operator's — adopt it instead of asking again. Take the text between the closing `-->` of its comment block and the `## Precedence` heading and write it into `voice.prose`, then set `style = custom` (the two commands in step 2's Other branch, in that order). The next render reproduces that prose verbatim. Skip the Q4 answer entirely and go to step 3.
2. Otherwise use **Default** for Quick or the Q4 answer for Advanced:
   - **Default** → `apply-known voice default`. **Concise** → `apply-known voice Concise`. Neither writes a file.
   - **Other (free text)** → the operator's own words become the voice, verbatim. Write the prose **first**, then the style (the reverse order is refused — `custom` without prose is invalid):

     ```
     bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json set voice.prose '"<their words>"'
     bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json apply-known voice custom
     ```

     Pass their wording through unchanged, or with only mechanical wrapping into instructions-to-yourself form (depth, cadence, how much reasoning to show, when to lead with the answer). Never paraphrase it into something weaker than a built-in already provides. Don't restate channel-routing rules (they ship with the plugin), don't put work context here (that's INSTRUCTIONS.md), and keep it short: it costs tokens on every API call.
3. Render it:

   ```
   bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts .claude/settings.local.json voice-render
   ```

   **Local scope, not the hatch target** — that is the scope Claude Code's own `/config` picker writes and the one that outranks committed settings, and a custom voice file is gitignored, so a committed pointer would name a file a teammate doesn't have. The op refuses any other target. It prints the applied `style`; carry that into Phase 5.

#### Phase 5 — Confirm

Tell the operator: "INSTRUCTIONS.md is ready. You can review it at `.hermit/INSTRUCTIONS.md`. Edit it anytime, or tell me the change and I'll make it with your approval, or propose the diff if edits are blocked." Add: "INSTRUCTIONS.md: what only the agent needs. CLAUDE.md: what every session here needs, helpers and subagents included."

Then report the style from what Phase 4b step 3 printed:

- **A built-in** (`default` / `Concise`): "Communication style is set to `<style>`. Change it any time with `/hermitd:hermit-settings voice` — from a chat too, once a channel is set up."
- **A custom voice** (`hermit-voice`): "How I talk to you is your own wording, at `.claude/output-styles/hermit-voice.md`. Change it with `/hermitd:hermit-settings voice`; it takes effect next session."

Either way the file is a render of `config.json` — say so if the operator asks about editing it directly, so they don't lose an edit at the next restart.

### Project setup for both modes

In Steps 7a through 9, Advanced asks the questions below. Quick applies the defaults from `quick.md` silently, including Standard in Step 9. Both modes honor existing entries and the permissions plan. Continue through Step 9a and the report.

### 7a. Update .worktreeinclude

Use `${CLAUDE_SKILL_DIR}/../../state-templates/WORKTREEINCLUDE-APPEND.txt`.

The file contains a managed block bounded by marker comments (`# >>> hermitd ...` / `# <<< hermitd >>>`). This block carries hermit context (INSTRUCTIONS.md, config.json, bin/hermitd-run, compiled/) into `claude --worktree` worktrees; `config.json` is there so config keys such as `commands.*` are readable at the relative path inside the worktree, and `bin/hermitd-run` so the state-writing commands the resident prompt documents resolve there too (a worktree session has Write/Edit blocked, so Bash is its only path to them). The rest of `bin/` is deliberately left out: those are lifecycle wrappers that act on the main hermit. **Write it even when there is no repository yet:** the last setup step makes one.

- If `.worktreeinclude` is absent: show the operator the template that will be written, and ask with `AskUserQuestion` (header: "Create .worktreeinclude") — options: **Yes — create** (default) / **No — skip**. Create only if confirmed.
- If `.worktreeinclude` exists and the `# >>> hermitd` marker is already present: skip silently.
- If `.worktreeinclude` exists and the marker is absent: append the managed block (preceded by a blank line) — ask with `AskUserQuestion` (header: "Update .worktreeinclude") — options: **Yes — append** (default) / **No — skip**. Append only if confirmed.

### 8. Ensure plugin permissions in settings file

The plugin's hooks and boot scripts require specific Bash permissions to run without prompting. The target settings file is determined by `hatch_target`:
- `hatch_target == "local"` → merge into `.claude/settings.local.json` (gitignored)
- `hatch_target == "committed"` → merge into `.claude/settings.json` (committed, current behavior)

**Do not restate the permission list here or anywhere else.** `apply-settings.ts` holds the
only copy (its sealed `HERMIT_ALLOW`); ask it what the target file is missing:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> permissions-plan
```

It writes nothing and prints one JSON line: `{"missing":[...],"obsolete":[...],"obsolete_deny":[...]}` — the
sealed entries the target lacks, and any entries from retired plugin versions it still carries in
`permissions.allow` and `permissions.deny` respectively.

**What the permissions buy:**

- `bun */scripts/<name>.ts`; Stop hooks (cost-tracker) and precheck scripts (`heartbeat.ts precheck`, reflect-precheck), scoped to plugin scripts only. Includes `manifest-seed.ts`, which docker-setup and hermit-evolve run to record template-manifest baselines. Includes `channel-log.ts` for age-based pruning and `dream.ts` for nightly transcript-based memory maintenance and undo. Includes `proposal.ts` for task-backed creation, triage, migration, routine upserts and metrics, and `transcript-digest.ts` for bounded behavioral telemetry. Includes `setup-token-mint.ts`; the login-token renewal driver `/relogin` runs; that skill exists to be driven from chat when the hermit's login is about to lapse, so a permission prompt there is an outright denial and the renewal it was meant to perform never happens
- `.hermit/bin/hermitd-run proposal metrics *` — domain plugins (the `domain-brainstorm` skills) reach core's shared scripts through the project-resident `bin/hermitd-run`, since their own `${CLAUDE_PLUGIN_ROOT}` can't resolve core's versioned cache dir. The grant is pinned to the one verb they need, never a bare `hermitd-run proposal *` — that would also expose `create`, `patch` and `routine`, i.e. arbitrary state-dir writes. The space before `*` is a word boundary, so a `metrics…`-prefixed verb does not match, and `hermitd-exec.sh` additionally rejects `/`/`..` in the script name, so the route can't reach a script outside core's `scripts/`. Without it, headless domain metrics checks are functionally denied
- `.hermit/bin/hermitd-run domain-hatch preflight *` / `ensure-target *`: the shared domain-hatch protocol checks core's version floor and resolves and stamps the settings target. Grants stay pinned per verb so a read-only preflight call cannot write core state.
- `.hermit/bin/hermitd-run channel-send *` / `observations observe *` / `task note *` — the scripts the model invokes **ad hoc mid-session**, rather than from a skill's verbatim command block. The resident prompt names the send, observation and task-note routes; sibling skills use task notes. Notes apply only inside an open record's turn, with no note otherwise. Their `bun */scripts/<name>.ts` twins are wildcarded-interpreter rules, which auto mode suspends (`docs/security.md` § Auto-mode Classifier), so on the fleet's default permission mode the model was left hand-deriving a versioned plugin-cache path — and the shortenings it improvises (an env-var prefix) both draw classifier denials and fall outside every prefix-match rule. `channel-send` is granted mode-less rather than verb-pinned because it has modes (`--notice`/`--tier`), not verbs; that is safe only because `channel-send.ts` pins its own state dir, so the grant confers exactly what the existing `bun */scripts/channel-send.ts*` entry already confers. Without these, proactive operator notifications and settled-knowledge bookkeeping are classifier-stochastic on an auto-mode install
- `bash -c 'AGENT_DIR=...` — SessionStart hook that loads session context on every startup
- `Edit` on `.hermit/**`; scripts maintain runtime state and skills update operator-editable content without prompting (Edit rules cover all file-editing tools, including Write)

**Steps:**

1. Run `permissions-plan` (command above) against the resolved settings file and parse the JSON line.
2. If `missing`, `obsolete` and `obsolete_deny` are all empty: skip silently.
3. Otherwise show the operator the entries — what will be added, and what retired entries will be removed from `permissions.allow` (`obsolete`) and `permissions.deny` (`obsolete_deny`) — and ask with `AskUserQuestion` (header: "Hook perms") — options: **Yes — add** (merge so hooks run without prompting, default) / **No — skip** (you'll be prompted during sessions).
4. If the operator confirms: run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> permissions-sync`
   (Adds every missing sealed entry and removes only entries from retired plugin versions. Operator-authored rules are never touched.)
   When its output has `other_file`, tell the operator which retired entries were also removed from that `settings_file`, naming each `obsolete_deny` entry verbatim.
   (No auto-mode step here: the classifier reads `autoMode` only from user scope, managed settings, or `--settings`, so there is nothing useful to seed into a project settings file. `hermitd-start` renders the hermit's classifier policy into a per-session overlay at every boot and launches with `--settings`.)
5. If the operator declines: skip, and note: "You may be prompted to approve hook commands during sessions. Run `/hermitd:hermit-settings permissions` to add them later."

### 9. Generate deny patterns (AskUserQuestion, single question)

Seed native Claude Code permission rules into the target settings file. Canonical source: `state-templates/deny-patterns.json` (`deny` and `hardened`). The target file is the same as Step 8 (`hatch_target == "local"` → `.claude/settings.local.json`; else → `.claude/settings.json`). After this seed, the operator owns the file: later upgrades never re-apply or remove these entries.

```
questions: [
  {
    header: "Safety rules",
    question: "Which permission rules should I seed?",
    options: [
      { label: "Standard", description: "Safety denies. Docker, ssh and pushes to main run only when an operator asks; force pushes and publishing only from the host (default)" },
      { label: "Hardened", description: "Everything hard-blocked — client-facing/prompt-averse" },
      { label: "Skip", description: "Nothing seeded — add later in the settings file" }
    ]
  }
]
```

- If **Standard** (default): run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> deny standard`. Merges `deny` into `permissions.deny`.
- If **Hardened**: run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> deny hardened`. Merges `deny` and `hardened` into `permissions.deny`.
- If **Skip**: seed nothing. Note: "You can add rules later in the settings file under `permissions.deny`. Docker, ssh and pushes to main still run only when an operator asks. To seed Standard later from a terminal session: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/apply-settings.ts <resolved-settings-file> deny standard`."

**Host commands, for a development project.** Ask this only when the operator chose Standard or Skip in Advanced setup, the project is a git repository with source code, and a channel was set up. Otherwise leave them on the host without asking.

```
questions: [
  {
    header: "Force pushes",
    question: "May operators have the agent force push, run git reset --hard and publish to npm from chat?",
    options: [
      { label: "No", description: "Only from this machine. You can name someone later (default)" },
      { label: "Yes", description: "Anyone listed as an operator can ask for these in chat" }
    ]
  }
]
```

On **Yes**, run one call for each of `Bash(git push --force*)`, `Bash(git reset --hard*)` and `Bash(npm publish*)`, with the path in single quotes:

`bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json set 'grants.Bash(git push --force*)' '["operators"]'`

On **No**, write nothing. Hardened refuses these commands to everyone, so it has no question.

### 9a. Sandbox nudge (informational only, no question, no write)

Claude Code ships its own native bash sandbox (`sandbox.*` settings, `bwrap`/`sandbox-exec`) with its own setup command (`/sandbox`). Hermit does not probe for it or configure it: whether CC's own sandbox spawn will succeed cannot be predicted from outside CC. This step only prints a one-time pointer; it never writes `sandbox.*`.

**Step:**

1. **Resolve target settings file** using `hatch_target` (`local` → `.claude/settings.local.json`; `committed` → `.claude/settings.json`).

2. **Branch on deployment:**

   **If `deployment == docker`**: print a one-line informational note (never a recommendation — recommending an in-container sandbox would push operators toward the Ubuntu 24.04+ AppArmor path where `bwrap` can't start in-container): "In Docker the container is your isolation boundary — one of the approaches Anthropic lists for unattended runs (https://code.claude.com/docs/en/sandbox-environments). Claude Code's bash sandbox is off by default; `bubblewrap`/`socat` are installed, so `/sandbox` is available if you want in-container defense-in-depth." No settings write.

   For non-Docker deployments (`tmux` or `interactive`), check the target settings file for an already-declared `sandbox.enabled` key (either value):
   - **Not declared**: print a one-time recommendation: "Bash sandboxing isn't set up. Claude Code can isolate Bash calls at the OS level, which is recommended. Run `/sandbox` to enable it (its Dependencies tab checks bubblewrap/socat for you); docs: https://code.claude.com/docs/en/sandboxing. For the managed browser, add `bun */scripts/browser-agent.ts *` and `.hermit/bin/hermitd-run browser-agent *` to `sandbox.excludedCommands` so Chrome can use its own sandbox. Settings the agent needs: https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/security.md#recipe-for-tmux-installs"
   - **Already declared**: stay silent — the operator already made the call.

No `AskUserQuestion` — enabling or disabling `sandbox.*` is entirely the operator's call via `/sandbox` or by editing their settings file directly.

---

### 10. Report results

On the host, install the operator command after setup, from the project root:

```bash
.hermit/bin/hermitd-run hermitd-cli install
```

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/hatch-report.ts final <PROJECT_ROOT> --deployment <docker|tmux|interactive> [--quick]
```

Pass `--quick` for Quick and omit it for Advanced. Run with no stdin.

Compose the report from its JSON as message text (the operator cannot see Bash output), stating only what the JSON carries, because it is what the script observed on disk rather than a file list from this session:

- `status: "incomplete"`: hatch did not complete (`.hermit/config.json` is not present); tell them to re-run `/hermitd:hatch` and report nothing else.
- Otherwise: show one browser line from `browser.enabled` and `browser.default`; say "`agent_name` is hatched" when set, or "Your agent is ready" when unset; each absence in `observed` (null `permissions_file`, false `worktreeinclude`, any `missing_bin_scripts`) as a warning you offer to fix; `next_steps` as a numbered list in order, labeling `optional: true` steps as optional and `from: "terminal"` commands as host terminal commands, saying nothing runs until step `running_after_step` finishes; then the `anytime` commands, and that they edit INSTRUCTIONS.md themselves, or tell you the change and you make it.

For Quick, render `defaults_applied` on one line starting "Applied defaults:" and ending "Change any with /hermit-settings." Include the observed permission mode, enabled routine IDs, heartbeat cadence and whether Standard deny rules are present.

Pass the `deployment` recorded in Quick Turn 2 or Advanced Phase 5.

---

After the report, add: `.hermit/claude-settings.json` is the optional hermit-only settings file.

### Create the project's CLAUDE file

After the report, without another question, check the project-root instruction files. Never write or edit `AGENTS.md`. Resolve the destination from `hatch_target`: `committed` uses `CLAUDE.md`; `local` uses `CLAUDE.local.md`.

- If `CLAUDE.md` or `CLAUDE.local.md` already exists, show any set-aside codebase lines from Phase 4 as suggested additions. Write nothing.
- If only `AGENTS.md` exists, do not run `/init`. Create the target's CLAUDE file only when set-aside lines exist, starting with `@AGENTS.md` on its first line, then a short `## Project rules` heading and those lines.
- If none of those three files exists and the 5a Phase 1 scan found a project (a manifest, README or source tree), invoke `Skill(init)` yourself. For a committed target, let it write `CLAUDE.md`. For a local target, invoke `Skill(init)` with args `Write the result to CLAUDE.local.md instead of CLAUDE.md, titled # CLAUDE.local.md.` Append any set-aside lines under a short `## Project rules` heading.
- In an empty folder, skip silently.

Report the file actually created and who sees it: "Created `CLAUDE.local.md` with Claude Code's /init: project notes every session here reads, kept out of git." Or: "Created `CLAUDE.md` with Claude Code's /init: project notes every session here reads, tracked by git so your team sees it." For an AGENTS.md import, report the import and the added project rules instead of claiming `/init` ran. Follow the report with any appended lines.

### Save the first version

On a re-init, first run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/backup.ts status`. When `repo` is `undecided` or `no_git`, ask the Folder question from Step 1.5. When `mirror_remote` is present, say with the question that `backup.remote` belongs to an old separate copy and that either answer removes it, and after the answer first run `.hermit/bin/hermitd-run settings-edit .hermit/config.json unset backup.remote`, and once `backup.folder` is saved the same with `backup.mode`. On No, run `.hermit/bin/hermitd-run settings-edit .hermit/config.json set backup.folder shared`, say that Git is left alone, that a private copy of the agent's files is kept on this machine, and that moving the agent to its own folder is recommended (`docs/backup.md`), and skip the rest of this section. When `repo` is `shared` or `inside_project`, skip this section.

`.hermit/config.json` is saved in Git. If its `env` block has variables, name them (never their values) and say that credentials belong in `.env`, which is never saved. Then run:

```bash
.hermit/bin/hermitd-run settings-edit .hermit/config.json set backup.folder agent
.hermit/bin/hermitd-run backup adopt
```

They record that this folder is the agent's, make it a Git repository or keep the one that is here, write `.gitignore` and commit the folder. On `adopted` or `unchanged`, say that everything in this folder is saved in Git each night on this machine and nothing is sent anywhere unless a remote is set. On `waiting`, give `detail` and what to do about it, and that the same command tries again. Name any `refused` path that is the operator's own work.

### Hand off pending domain hatches

Applies on **both** Quick and Advanced paths and is the **last** action of the skill. After the report, build the pending set from `detected_hermits` (Step 1.5). A sibling is **pending** when a file exists at `<installPath>/skills/hatch/SKILL.md` and its `plugin` was **not** already present in `config.json._hermit_versions` when Step 1 read the config. An activated hermit is never stamped by core, so the generic rule covers it.

Use each sibling's `plugin` field for `<slug>`: the bare plugin name, not `id`, which carries an `@marketplace` suffix. Do not invoke the Skill tool. If none are pending, stop after the report.

- For each pending sibling other than `activated_hermit`, print one line saying it is installed but not set up yet and that `/<slug>:hatch` sets it up whenever they want it. Do not present it as a next step.
- If `activated_hermit` is pending, print the block below last.

```markdown
## ▶ Next step — type this now

    /<slug>:hatch

I can't run setup wizards for you (they're operator-run by design).
After it finishes, that plugin's setup is complete.
```

These lines and the block are terminal output. Print nothing after the last of them.
