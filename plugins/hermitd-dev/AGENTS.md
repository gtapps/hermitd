# Dev Hermit

A language-agnostic safety and workflow layer for any agent doing dev work in a hermit project: a `git-push-guard` hook, a worktree boundary guard, a one-time `/hatch` wizard, and diagnosis and merge-conflict skills. The operator can use any implementation agent; the plugin ships none, and its safety contract lives in its hooks.

## Structure

- `skills/`: one directory per skill; each `SKILL.md` frontmatter describes it. `diagnosing-bugs` and `resolving-merge-conflicts` are adapted from mattpocock/skills (MIT). `domain-brainstorm` is operator-invoked only and carries its own retirement criteria.
- `docs/`: `GIT-SAFETY.md` (what the hook blocks, the profile model), `HOW-TO-USE.md`, `RECOMMENDED-PLUGINS.md`.

## Contracts

- `scripts/git-push-guard.ts` is a `PreToolUse` hook for Bash that enforces only the strict `AGENT_HOOK_PROFILE` (`minimal`/`standard`/`strict`; it exits 0 immediately otherwise). It blocks `--no-verify`, `--force`/`-f` (always), `--force-with-lease` on protected branches or without an explicit refspec, `--mirror`/`--all`, and direct push to any branch in `hermitd-dev.protected_branches`. Keep the protected-branch and explicit-refspec distinctions in [Git safety](docs/GIT-SAFETY.md). Git safety otherwise uses core's approval prompts.
- `/hatch` defaults to strict, offers an explicit opt-out, and re-runs never silently downgrade an existing strict install.
- `scripts/worktree-boundary-guard.ts` is a `PreToolUse` hook for `Edit`/`Write`, independent of the profile and inert outside linked worktrees; `WORKTREE_GUARD=off` disables it. In a linked worktree it blocks edits that escape into the main checkout. Its `.hermit/` live-state carve-out must not become a general escape.
- Execution checks use core's `.hermit/state/execution.json`; commitments live in task records. Preserve the operator's own commit/test/PR sequence.
- Native surfaces first: `/code-review` and `/simplify` already cover review and cleanup; use them rather than reimplementing. (`/debug` toggles Claude Code session debug logging, not code debugging.)
- Hatch uses core `domain-hatch preflight` for version checks. Core `hermit-evolve` runs migrations on upgrade.

Tests: `bun run test hermitd-dev` from the repo root runs the structural lint plus every `scripts/*.test.ts`.
