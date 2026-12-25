---
name: commit
description: Changelog and commit — lightweight motion for day-to-day plugin dev work in the monorepo. One commit per plugin scope; changelog entry and staging routed by detected slug. Trigger when the user says "commit", "commit this", "save this", "wrap this up", "let's commit", or finishes a change and wants to capture it. NOT for releases, version bumps, or pushing — defer to /release for those.
---

# Commit

Detect which plugin's scope this change belongs to, add its changelog entry to that plugin's `changelog.d/`, then commit. No push, no tag, no version bump — that's `/release`'s job.

## Guardrails (check before starting)

- Clean tree (`git status` shows nothing) → stop and say so, nothing to commit.
- Detached HEAD, mid-rebase, or mid-merge → stop and ask the user to resolve that first.
- Never `--amend`, `--no-verify`, force-push, or create tags here.
- Never use `git add -A` or `git add .` — staging is path-scoped per step 0.
- If a pre-commit hook fails, fix the root cause and create a new commit — don't bypass the hook.
- **`main` is the default base for everyday work.** Claude Code's `/plugin update` only fires when `version` in `plugin.json` changes, so commits merged to `main` between releases are invisible to operators on the standard install path. Their entries wait in `plugins/<slug>/changelog.d/` until `/release` ships them.

## Steps

### 0. Detect scope

Run `git status --porcelain` and partition the changed paths:

- Paths matching `plugins/<X>/...` → group by `<X>` (the slug).
- Paths outside `plugins/` (root README, `.github/`, `.claude/`, `.claude-plugin/marketplace.json`, root configs) → "root-scope" paths.

Then decide:

- **Single plugin slug, no root-scope paths** → set `$PLUGIN_DIR = plugins/<slug>/`, set `$SCOPE = plugin`. Continue.
- **Multiple plugin slugs touched** → stop. Print the per-slug file groups and ask the user to split the change into separate `/commit` runs (one per plugin). Do not stage anything.
- **Single plugin slug + a few root-scope paths** → ask the user via AskUserQuestion: "Bundle the root-scope files (`<list>`) into the `<slug>` commit, or split them out as a separate root-scope commit?" Default to splitting if uncertain.
- **Root-scope only (no `plugins/<X>/...`)** → set `$SCOPE = root`, `$PLUGIN_DIR = none`. Continue.

The rest of this skill branches on `$SCOPE`.

### 1. Review the diff

Run `git status` and `git diff HEAD` (or `git diff` if nothing staged yet). Scan for:
- Secrets or credentials (`.env`, API keys, tokens)
- Large binaries or generated files that shouldn't be versioned
- Unrelated files that shouldn't be bundled in this commit

If anything suspicious appears, pause and ask the user before continuing.

### 2. Add the changelog entry (skip for `$SCOPE = root`)

For `$SCOPE = root`: skip this step entirely. Root-scope edits (CI tweaks, root README, `.github/`) never ship to operators, so there is no operator-facing changelog to update.

For `$SCOPE = plugin`: write the entry in `$PLUGIN_DIR/changelog.d/<branch>.md`, where `<branch>` is the branch name without its `fix/`, `feat/` or `chore/` prefix (on `main`, a short slug for the change). Each branch has its own file, so open PRs do not conflict. If this branch's file already exists, add to it. Never put an unreleased entry in `CHANGELOG.md`: `/release` combines the files into it.

```markdown
### Fixed

- `hermitd update` finds plugins when the project folder is a symlink.
```

Allowed headings are `### Added`, `### Changed`, `### Fixed`, `### Removed`, `### Security` and `### Upgrade Instructions`. Under them write only list items and lines indented under an item. `### Upgrade Instructions` also takes `**Operator action required:**` and `**Leftover check:**` lines. When the change corrects or reverts something another unreleased PR added, edit or delete that PR's file instead of adding a second bullet.

Follow the changelog-bullet format defined canonically in root `AGENTS.md` §Commits and releases: a plain sentence-case line under the category header (`### Added`/`### Changed`/`### Fixed`), with no `**component:**` prefix and no leading Fixed/Added verb, since the header carries the category. Backticks for commands/paths/flags; 1–2 lines each. Content that doesn't obviously affect operator behavior belongs in the commit message body, not here. The verbose form is reserved for `### Upgrade Instructions`, added with the change and following `/release` step 3, which `hermit-evolve` reads imperative-step-by-step.

Number upgrade steps from 1 in each file. `/release` puts the files in name order and renumbers the steps, so keep steps that depend on each other in one file. Run `bun scripts/changelog.ts show <slug>` to check that the file parses and to see the combined entry.

Do not create a new version header (`## [X.Y.Z]`). That belongs to `/release`.

### 3. Draft the commit message

Write a short imperative first line (≤72 chars). Add a body only if the why isn't obvious from the diff. Show the proposed message to the user and wait for approval.

### 4. Commit

Once approved, stage path-scoped (never `-A`):

- `$SCOPE = plugin`: `git add $PLUGIN_DIR` (plus any root-scope paths the user opted to bundle in step 0).
- `$SCOPE = root`: `git add` each root-scope path explicitly enumerated from step 0.

Then commit:

```bash
git commit -m "$(cat <<'EOF'
<message here>
EOF
)"
```

Report the resulting commit hash. Do not push, do not tag.
