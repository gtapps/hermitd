# Contributing to hermitd-dev

Thanks for wanting to contribute! This plugin extends [hermitd](https://github.com/gtapps/hermitd) with dev workflow capabilities. Whether it's a bug fix, a new skill idea, or better docs — we appreciate it.

## Design Constraints

These are non-negotiable. Read them before making any changes.

- **No dependencies.** No `package.json`, no `node_modules`. Hook scripts use only runtime built-ins (`node:` modules under Bun).
- **No build step.** Skills are plain markdown. Hooks are `.ts` scripts that Bun runs directly.
- **Hooks fail open.** Catch errors and `process.exit(0)`. Never exit non-zero on transient failures. Only a deliberate denial by a guard exits 2, which blocks the call.
- **Consume stdin.** Every hook must read stdin to completion even if unused, to avoid broken pipe errors from Claude Code.
- **No test framework.** Tests are plain Bun scripts. Don't add Jest, Vitest, or anything else.
- **Don't reinvent.** Before building something, check if Claude Code already has it natively (built-in skills, Explore subagent, Task API, etc.). If it does, delegate — don't build.
- **Profile gates.** `git-push-guard` blocks only at `strict`. `worktree-boundary-guard` has no profile gate: it acts in any linked worktree unless `WORKTREE_GUARD=off`.
- **`scripts/lib/` must be pure.** Helpers in `scripts/lib/` must be importable with no side effects — no top-level `process.exit`, no Monitor entrypoint behavior, no I/O at load time. Process entrypoints (scripts spawned by the Monitor or hooks.json) belong in `scripts/`.

## Local Development

Test the plugin against a target project using `--plugin-dir`:

```bash
cd /path/to/your-project
claude --plugin-dir /path/to/hermitd/plugins/hermitd-dev
```

Then run `/hermitd-dev:hatch` to activate. Edits to hook scripts take effect on their next run. After editing a skill or `hooks.json`, run `/reload-plugins`.

### Prerequisites

- [Claude Code](https://code.claude.com) v2.1.354+ (required by hermitd core)
- [hermitd](https://github.com/gtapps/hermitd) core, installed in the target project; `/hermitd-dev:hatch` enforces the required version from `.claude-plugin/hermit-meta.json`
- [Bun](https://bun.sh), the Bun version hermitd core requires

## Testing

```bash
bun run test hermitd-dev   # from the repo root
```

The test suite covers all hooks and helpers; add tests for any new hook or lib logic.

## Project Structure

```
skills/hatch/        — one-time setup wizard
skills/              : diagnosis, merge conflicts, domain brainstorm
hooks/hooks.json     : registers both guards
scripts/             : git-push-guard.ts, worktree-boundary-guard.ts, their tests, lib/find-hermit-dir.ts
tests/               — run-all.sh, skill-structure.test.ts, hatch.test.ts
docs/                — user-facing documentation
.claude-plugin/      — plugin manifest + hermit-meta.json
```


## PR Workflow

1. Create a feature branch
2. Make changes
3. Run `bun run test hermitd-dev` from the repo root
4. Keep commits focused — one concern per PR
5. Update docs if your change affects user-facing behavior

## What Makes a Good Contribution

- **New skills** that complement the dev workflow without duplicating Claude Code built-ins
- **Hook improvements** that make git safety smarter without being annoying
- **Bug fixes** with a test case that reproduces the issue
- **Doc improvements** — clearer explanations, missing examples, typo fixes
- **Ideas** — open an [issue](https://github.com/gtapps/hermitd/issues) to discuss before building something big

## What to Avoid

- Adding npm dependencies or build steps
- Skills that duplicate Claude Code native features (`/code-review`, `/simplify`, `/batch`, `/debug`, Explore subagent)
- Hooks that activate below their intended profile level
- Large refactors without prior discussion
