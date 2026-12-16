---
name: rc-sweep
description: Sweep aged Remote Control worktrees only on the opted-in Dev cleanup routine.
---
# RC worktree cleanup

Run only for the configured `hermitd-dev:rc-sweep` routine fire. Otherwise
return without running a command. Run the exact approved action once:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/rc-server.ts" sweep
```

The action rechecks worktree age, liveness and cleanliness. Never substitute
manual `gc` or `stop`, force removal, or retry a permission denial. Report a
failed removal or skipped liveness check in one line. An empty successful
result needs no operator message.
