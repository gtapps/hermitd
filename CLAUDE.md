@AGENTS.md

## Claude Code

- Start unfiltered `bun run test` with `run_in_background`. Bash `cd` persists and plugin runners end in `plugins/<slug>/`, so prefix later commands with `cd "$(git rev-parse --show-toplevel)" && …`.
- `/commit` accumulates `[Unreleased]` entries; `/release <slug>` promotes them (the ship event); read-only `/release-status` is fine to suggest.
- Under `--plugin-dir`, skills load at session start: relaunch or `/reload-plugins` after editing one.
- Auto mode suspends wildcarded-interpreter `permissions.allow` rules, so a hermit's sealed script allow-list is moot there.
