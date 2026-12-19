@AGENTS.md

## Claude Code

- Start unfiltered `bun run test` with `run_in_background`. `cd` persists across Bash calls and plugin runners end in `plugins/<slug>/`; prefix later commands with `cd "$(git rev-parse --show-toplevel)" && …`.
- Skill evals: state each skill's production effort; plan effort arms with the maintainer before paid runs (`plugins/hermitd/evals/README.md#effort`). Always-loaded files also re-seed every subagent.
- `/commit` accumulates `[Unreleased]` entries; `/release <slug>` promotes them and is the ship event. Never suggest `/release` or `/fleet-release`; `/release-status` is read-only and fine.
- Probe with `/probe` (it owns the tmux session, sentinel-verdict protocol, and model). Under `--plugin-dir`, skills load at session start: relaunch or `/reload-plugins` after editing one.
- Auto mode suspends wildcarded-interpreter `permissions.allow` rules (`Bash(bun */scripts/*.ts*)`), so a hermit's sealed script allow-list is moot there.
