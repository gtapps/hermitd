# Remote Helper Environments

[Remote Control](https://code.claude.com/docs/en/remote-control) can make a
running resident reachable through `config.remote`. That is independent of
the remote environments configured for delegated work.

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
