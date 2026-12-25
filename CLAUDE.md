@AGENTS.md

## Claude Code

- Opening any file under `plugins/<slug>/` loads `plugins/AGENTS.md` and that plugin's guide through their `CLAUDE.md` files. Read any required guide missing from context before planning or review. Skip duplicate reads.
- Those guides do not load for work done only through `git diff` or other shell output, and Explore and Plan subagents start without any of these files ([docs](https://code.claude.com/docs/en/sub-agents)). Put the rules a delegated task depends on in its prompt, or have it read the guides.
- Start unfiltered `bun run test` with `run_in_background`. Bash `cd` persists and plugin runners end in `plugins/<slug>/`, so prefix later commands with `cd "$(git rev-parse --show-toplevel)" && …`.
- `/commit` adds entries to `plugins/<slug>/changelog.d/`; `/release <slug>` combines them (the ship event); read-only `/release-status` is fine to suggest.
- Under `--plugin-dir`, skills load at session start: relaunch or `/reload-plugins` after editing one.
- Auto mode suspends wildcarded-interpreter `permissions.allow` rules, so hermits' sealed script allow-lists are moot there.
