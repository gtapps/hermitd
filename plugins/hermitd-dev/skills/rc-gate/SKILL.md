---
name: rc-gate
description: Open, close, or check the Remote Control spawn gate — the hermit-managed `claude remote-control` server that lets a phone spawn new sessions into this project.
disable-model-invocation: true
---
# RC Gate

The spawn gate is a `claude remote-control` server the hermit runs as its own
tmux child. While it is open, the operator can spawn **new** sessions into this
project from claude.ai/code or the mobile app; each spawn lands in its own git
worktree, so this folder stays single-session and the hermit keeps its own state.

This is a different leg from `config.remote`, which makes *the hermit itself*
reachable. Both can be on; neither implies the other.

## Verbs

All four are `bun "${CLAUDE_PLUGIN_ROOT}/scripts/rc-server.ts" <verb>`. Use the resolved, literal Dev plugin path for the approved command. Do not self-invoke or open the gate unless the operator invokes this skill.

| Verb | What it does | `status` |
|---|---|---|
| `start` | opens this project's gate, waits for the server | `ready` with `url`, or `refused` |
| `status` | one pane read | `down`, `starting` (not serving yet), `ready`, or `connected` (`connected`/`capacity`); `live_spawns` when spawn worktrees exist; `stale_settings` when the gate has to be reopened |
| `stop` | closes the gate, then sweeps | `closed` / `down`, with any sweep under `gc` |
| `gc` | sweeps worktrees left by archived spawns | `skip` if liveness is unknown; else lists `removed`, `kept` (uncommitted work), `failed` |

The `url` (`claude.ai/code?environment=…`) is what the operator
opens or scans. Hand it over as a link, not as a command.

Run each verb bare. The grant for these four is an exact command match, so a
pipe, a redirect, or a `timeout`/`cd` wrapper falls outside it and re-prompts.

## Behavior

Report state, not mechanics — whether the operator can spawn from their phone,
and the link if so. Never the tmux session name, the flags, or the pane text.

A spawned session is visible only to the claude.ai account signed in here, and
the server refuses to start without that login. Anyone with access to that
account can spawn while the gate is open.

When `start` is `refused` (`login_required`), that is final. Say it once,
don't retry, don't propose workarounds. `refused` with `helper_settings_missing`
means boot has not written the helper settings file: a restart with
hermitd-start writes it.

`stale_settings` (on `status`, and on `start` when the gate is already open)
means the gate was not opened with the agent's current channel settings: its
new sessions either load the agent's channel plugins or do not start, until the
gate is closed and reopened. Closing ends the sessions it is serving, so say
both and let the operator pick the moment.

Leftover worktrees are swept automatically only when the operator opts in to the Dev cleanup routine. Run
`gc` for an on-demand sweep that reports `kept`; `stop` already sweeps. A `kept`
entry means that worktree holds uncommitted work: say it is there and let the
operator decide, never delete it for them.
