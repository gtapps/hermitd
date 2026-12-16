# Remote Control spawn gate

This optional Dev feature starts **new** Claude Code sessions in Git worktrees
from the Claude app or claude.ai/code. It is independent of resident access via
`config.remote` and of delegated helper sessions. Installing Dev does not
grant a command, open a gate, or create a routine.

## Set up

Prefer a coding assistant? Send it this prompt:

> Ask which Git agent folder to set up, whether I want the operator-only
> Remote Control spawn gate, and separately whether I want unattended
> cleanup. Check that the resident has booted and that I can sign into Claude
> on the machine. Show the exact settings and routine changes, ask before
> applying them, then verify the setup without opening a gate for me.

Manually, install Dev in the project with the coordinated Core version that
removes the legacy gate. Boot the resident once to generate the
helper settings, and sign in to a Claude subscription on the machine running
the agent. Setup-token auth is not supported. Run
`/hermitd-dev:rc-gate start` yourself when ready; it prints an app link if ready.
Use `status`, `stop`, and `gc` from the same operator skill. Keep the link
private. Only the signed-in account can spawn, but anyone with access to that
account can do so while the gate is open. The spawned sessions use standard
hook profile, not the resident's strict profile.

You may approve commands when prompted without adding persistent grants.
If you prefer preapproval, use the resolved versioned Dev plugin path. Run
`bun /absolute/dev-plugin/scripts/rc-permissions.ts gate` in the agent project
to print a read-only diff. Review it and approve only the four exact
`Bash(bun /absolute/dev-plugin/scripts/rc-server.ts <verb>)` entries for
`start`, `status`, `stop`, and `gc`, without wildcards. Invoke the literal
command without pipes, redirects or wrapper commands. If the path cannot be
represented safely, use native prompts rather than widening the grant.

## Optional unattended cleanup

Opt in separately. Use the existing routine scheduler, not a second poller.
Agree on the interval and review the exact routine config and files before
changing them. For example, add this entry to the existing routines list:

```json
{"id":"hermitd-dev:rc-sweep","schedule":"*/10 * * * *","skill":"hermitd-dev:rc-sweep","precheck":".claude.local/rc-sweep-precheck.sh","enabled":true}
```

Using [the core routine precheck procedure](../../hermitd/docs/routine-authoring.md#the-conversion-checklist),
save and pin the approved precheck in the project. Substitute the absolute
Dev install path in the script text before sending it for review:

```sh
.hermit/bin/hermitd-run script-save gate hermitd-dev:rc-sweep --script-stdin <<'SH'
#!/bin/sh
exec bun '/absolute/dev-plugin/scripts/rc-server.ts' precheck
SH
```

The precheck inspects only. No eligible work means `SKIP`, which consumes the
fire without waking the session when the monitor is running. On `WAKE`, the
routine uses the separate exact `sweep` action. Use
`rc-permissions.ts gate-and-sweep` to review the additional action grant;
approve it only for an opted-in project. If the action is declined, do not
enable the routine. Reapprove the wrapper and exact commands when the Dev
install path changes; remove only old version-specific grants you recognize.

Cleanup only inspects registered `bridge-*` worktrees at the Git root. It
keeps live, dirty, untracked, detached and uninspectable worktrees, preserves
unmerged branch refs, and never forces removal. The routine also excludes
worktrees younger than two minutes or with initialized submodules. Manual `gc` and cleanup after `stop`
have no age cutoff, so don't run them during a spawn.

## Upgrade from core

1. Determine use before suggesting Dev: check for a live legacy gate and
   actual calls in operator instructions and routines separately from stale
   exact allow entries in project and local settings. A stale entry by
   itself is not opt-in. Tell the operator what you found.
2. Resolve any active legacy gate while the previous version is still
   available. Confirm its project and agree when to close it; closing archives
   its connections. A legacy tmux name is not proof of ownership. The new
   command never adopts or stops an ambiguous legacy gate.
3. For projects still using the feature, install/update Dev and use the new
   skill and, only if approved, the new routine. For stale-only installs the
   operator can remove exact legacy grants without installing Dev. Show two
   per-file diffs as applicable for `.claude/settings.json` and
   `.claude/settings.local.json`: remove only the exact old
   `Bash(.hermit/bin/hermitd-run rc-server <verb>)` entries for the four verbs;
   add only separately approved exact Dev grants. Preserve custom rules and
   unrelated keys. Ask once before changing operator-owned files. The
   read-only planner supports `legacy-only`, `gate`, and `gate-and-sweep`.
4. Check again after the approved edit: the planner should show no remaining
   approved changes, and no operator routine or instruction should still call
   the removed path unless the operator declined the edit. Do not repeat a
   declined change or grant it silently.

## Troubleshooting and remove

- `starting` means the tmux process exists but has not reported ready.
  An exited server or a timeout is not readiness. Do not open a second gate
  for the same project.
- `login_required` needs the operator to sign in, not a retry or a token
  workaround. `helper_settings_missing` means the resident needs to boot;
  `git_root_missing` means the project is not inside a Git working tree.
- `stale_settings` means the gate opened with different helper settings.
  Ask when to stop and reopen; stopping archives its active spawned sessions.
- Before uninstalling Dev, check the gate, worktrees, exact grants, and
  routines. Close the gate at an agreed time, inspect remaining worktrees
  without deleting protected work, disable/remove the approved routine and
  its wrapper, and remove only the approved Dev grants. Uninstall Dev after
  those checks; resident access, switching and delegation need no core repair.

For a separate supervised endpoint, see the [systemd recipe](remote-endpoint.md).
