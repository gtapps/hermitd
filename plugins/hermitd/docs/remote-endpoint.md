# Remote Control sessions and helper environments

[Remote Control](https://code.claude.com/docs/en/remote-control) can make a
running resident reachable through `config.remote`. That is independent of
the remote environments configured for delegated work.

## Operator-only spawn gate

To start **new** sessions from the Claude app or claude.ai/code, type
[`/hermitd:rc-gate start`](../skills/rc-gate/SKILL.md) yourself in a terminal
session or the Claude app, not in channel chat. Core never opens this gate at
boot. It needs a committed Git checkout, tmux, the helper settings generated
by `hermitd-start`, and an **interactive Claude.ai OAuth login** (`/login`) on
the machine. A setup-token, API key or cloud-provider credentials won't work.
Changing `remote` doesn't open or close this gate.

Keep the link private. Anyone with access to the signed-in account can start
sessions while the gate is open. Each runs in a separate worktree with native
Claude Code permissions, not under resident governance or its strict hook
profile. The gate passes `.hermit/state/helper-settings.json` to suppress the
resident's channel plugins. If `status` reports `stale_settings`, finish active
work and reopen the gate to pick up the current channel settings.

Type the same skill with `status`, `stop` or `cleanup`. From the agent project
the equivalent commands are:

```sh
.hermit/bin/hermitd-run rc-server start
.hermit/bin/hermitd-run rc-server status
.hermit/bin/hermitd-run rc-server stop
.hermit/bin/hermitd-run rc-server cleanup
```

These are separate choices, not a sequence. **Stopping ends the sessions
served by the gate but leaves worktrees alone.** Run cleanup only when no
spawn is starting. It inspects registered `.claude/worktrees/bridge-*` trees
at the Git root, skips live trees, leaves dirty or detached trees alone and
preserves unmerged branches. A worktree is not a security sandbox.

### Optional unattended cleanup

There is no default schedule or standing grant. If the operator separately
requests unattended cleanup, use an existing [routine](routine-authoring.md)
with a reviewed project-local precheck script that runs
`.hermit/bin/hermitd-run rc-server precheck`. This internal check only inspects:
`SKIP` consumes the fire; `WAKE` indicates a candidate. Have the routine run
the internal `.hermit/bin/hermitd-run rc-server sweep` action, which rechecks
eligibility and excludes young worktrees and initialized submodules. Never
schedule manual `cleanup` instead. Review the routine and script with the
operator before enabling them; native permissions still apply.

### Upgrade review

- Inspect `permissions.allow` in both `.claude/settings.json` and
  `.claude/settings.local.json` if present. Released Core seeded these exact
  entries. They can survive an upgrade and are not evidence of gate use:
  ```text
  Bash(.hermit/bin/hermitd-run rc-server start)
  Bash(.hermit/bin/hermitd-run rc-server status)
  Bash(.hermit/bin/hermitd-run rc-server stop)
  Bash(.hermit/bin/hermitd-run rc-server gc)
  ```
  Report actual calls separately. The runner still accepts `gc` as an internal
  alias for `cleanup`. Don't replace the old grants with new ones.
- If you tested the unreleased Dev version, look for version-specific
  `rc-server.ts` grants, a `hermitd-dev:rc-sweep` routine in
  `.hermit/config.json` and its local precheck. A leftover routine may still
  wake or run obsolete code. Report these separately; don't repoint it.
- Show the exact proposed removals per file and obtain explicit operator
  approval before editing. No automatic changes. Preserve unrelated and
  customized rules, routines and local scripts.
- A previously opened gate can still serve sessions even when the new
  project-specific `status` says `down`. A tmux name alone doesn't establish
  ownership. Before opening another gate, have the operator identify the
  project, finish active sessions and choose when to close the old gate
  using its original version. Warn that the previous `stop` also attempted
  cleanup. Never stop or restart a gate as part of the upgrade.

## Use it as a helper environment

A folder the Claude app already serves needs no setup. Otherwise, on the
machine that will run the helper, open a trusted project folder with a
committed checkout and start the Remote Control spawn server:

```bash
claude remote-control --spawn worktree --permission-mode auto
```

Run `/remote-env` and copy that folder's `env_` ID, then enroll it on the
resident with `/hermitd:hermit-settings remote-environments <name> <env_id>`.
The resident needs `remote: true` and a claude.ai login. Ask the resident to
spawn a helper
on that environment with `/hermitd:spawn-session <work> --environment <name>`.

Work queues while the machine is offline. Anyone signed into the account can
start sessions in the enrolled folder. A wrong environment ID behaves like
`claude --cloud`: a hosted session in the operator's account receives the
committed repo from the resident's launch folder. Check the helper's placement
when reporting status.
