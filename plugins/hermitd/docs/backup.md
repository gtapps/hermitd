# Backup

A hermit accumulates state that exists nowhere else: session reports, proposals, compiled knowledge, its config, and the auto-memory Claude Code keeps outside the workspace entirely. `backup` commits that to git on a schedule and, if you configure a remote, pushes it there.

It runs from the watchdog tick, not from a session. No model turn, no tokens, and it keeps working when the hermit is rate-limited, wedged, or logged out — which is when you most want a snapshot. The only time a model is involved is the `/hermit-doctor` `backup` check, which tells you when something stopped working.

Backups start disabled. **Setup runs the first backup immediately.** If you specify a remote it can push the whole branch, including earlier unpushed commits. Review [what gets committed](#what-gets-committed) before setup.

```text
Help me configure backups using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md. Ask which agent folder, schedule and private destination I want, including the option to keep backups local. Check whether this is a dedicated or shared repository and explain what each mode would commit and push. Show me risks without printing secrets. Wait for my choice before setup, let me enter credentials privately, then verify the snapshot and any requested push separately.
```

Run setup in the project folder from a terminal.

```
hermitd run backup setup
```

## Modes

**`workspace`** commits the workspace repo itself. Right when the hermit has its own dedicated repo (most standalone hermits). Setup rewrites `.gitignore` so hermit state stops being ignored, and marks the file so `/hatch` won't re-ignore it later.

**`mirror`** copies `.hermit/`, `.claude/`, `CLAUDE.md` and `CLAUDE.local.md` into a separate repo under your Claude config directory (`hermit-backups/<project key>/`) and commits there. Right when the hermit lives inside a real project repo: your project's history and remote are never touched. In Docker this path is on the `claude-config` volume, so it survives container rebuilds.

Either way the workspace repo's remote configuration is left alone. The push uses an explicit URL every time, so a manual `git push` on that box keeps whatever authentication it already had.

## What gets committed

Everything in scope for the mode, including files you would not think to ask for: runtime state, cost history, proposals, the lot. Restore treats runtime artifacts as stale rather than trying to be selective at backup time.

Auto-memory is copied in before each commit. Claude Code keeps it at `<config dir>/projects/<project key>/memory/`, outside every workspace, so a repo-only backup would miss the most valuable thing the hermit knows. It lands at `.hermit/memory-mirror/memory/`. Transcripts are excluded by default; add `"include": ["transcripts"]` to `config.backup` if you want them (they are large and grow fast).

### The settings copy

`.claude/settings.local.json` and `.hermit/claude-settings.json` are refused because they can hold secrets, but they also hold your plugins, permission rules and approval sentences (`autoMode`). Each run writes the safe part of both to `.hermit/settings-mirror.json` in the backup:

- **Copied:** `enabledPlugins`, the lists of approved and refused MCP servers, and permission rules that name a tool, path, domain, skill or agent.
- **Never copied:** approval sentences, command rules such as `Bash(...)`, `env` values, hooks, and every other setting. An entry of a copied kind is also dropped if it looks like it holds a token, a login or a password.

`left_out` lists what to put back by hand: setting names under `keys` (all or part of that setting was left out), variable names under `env`, the number of approval sentences per list under `autoMode`, the number of dropped permission rules per list under `rules`, and under `unnamed` how many setting or variable names were withheld because they look like a token. It never holds a value. A settings file that is missing has no entry. One that is a link, sits in a folder linked from outside the project, or is not valid JSON is marked `skipped`. There is no copy at all when `.hermit` itself is linked from outside the project.

**Approval sentences and command rules are not restored.** They are free text, and no check can find every password in it. Keep a private copy of both settings files outside the backup if you want them back.

### What gets refused

Some paths are never committed:

| Reason | What it covers |
|---|---|
| `secret-filename` | `.env` and every suffixed variant of it (timestamped backups, per-environment copies, samples), `*.pem`, `*.key`, `id_rsa*`, `.credentials.json`, anything under `.claude.local/` |
| `local-settings` | `.claude/settings.local.json`, `.hermit/claude-settings.json` and the launch overlay `.hermit/state/claude-settings.overlay.json`, which can hold `env` values |
| `worktree` | `.claude/worktrees/`, the checkouts of helper sessions |
| `report-attachment` | `.hermit/helper-reports/<id>.files/`, the copies of files a helper attached with a `FILE` line or `task report --file`, which may come from anywhere on the host |
| `channel-log` | `state/channel-log.sqlite` and its journal files — your verbatim Discord/Telegram messages, documented as local-only in [security.md](security.md) |
| `watch-events` | `state/watch-events/`, the raw text of recent [watch events](always-on-ops.md) |
| `credential-marker` | A file whose text contains a recognizable credential shape (Anthropic, AWS, GitHub, Slack), checked for files under 512 KiB |
| `too-large` | Anything over 95 MB, which most git remotes reject outright |
| `nested-repo` | A directory that is its own git repository |
| `transient` | Lock files, the backup's own status and cursor files, and the marker that this machine's [bypass mode notice](security.md#bypass-mode-on-a-host) was sent |

**This is a screen, not a boundary.** It catches the obvious shapes and nothing else. A credential in a file with an ordinary name, in a format the patterns don't know, or past the size cap, will be committed. It is also not retroactive: a refused path that is *already tracked* stays at its last committed version rather than being deleted from your tree, and anything already in history stays in history. For `local-settings` and `worktree` paths, the next backup stops tracking them and leaves the files on disk, but earlier commits still contain them.

So before you enable this, look at what is already in the workspace. In particular `config.env` is free-form and will be committed — setup prints the key names and asks. Credentials belong in `.env`, which is refused.

The destination must be a private repository. This is the one part of the hermit that ships its whole footprint outward, and unlike telemetry — which builds an allowlisted bundle of named numbers — a backup is denylist-shaped by necessity. You cannot restore from an allowlist.

## Scheduling

`backup.schedule` is an ordinary 5-field cron expression, evaluated in `config.timezone`. The watchdog tick (every ~5 minutes) checks whether a scheduled minute has passed since the last one it consumed.

Semantics are plain cron, not anacron: **windows missed while the machine was off are skipped, not caught up.** A box that was down for three days does one backup at the next scheduled time, not three. There is also no retry between windows — if a push fails, the next scheduled run is the retry, and `/hermit-doctor` warns once two windows pass without a success.

The hermit writes state while the backup runs, so an occasional file can be captured half-written. The next window fixes it. A torn line in a restored ledger is that, not corruption.

## Authentication

Local paths and `file://` remotes push with no credentials. For an https remote (including a `git@github.com:` or `ssh://` one, which are converted — the hermit Docker image has git but no ssh client), the token is read at push time from, in order:

1. `HERMIT_BACKUP_TOKEN`
2. `GH_TOKEN`
3. a `HERMIT_BACKUP_TOKEN=` line in the project-root `.env`

For GitHub, a fine-grained personal access token with **Contents: write** on that one repository is enough. Use the agent's own identity for that token, a dedicated bot account or a current GitHub App installation token, as in [GitHub CLI authentication](docker-security.md#github-cli-authentication). Backup commits are authored as the agent name. The account that accepts the push is whoever owns this token.

The token is passed to git through a credential helper that reads it from the environment. It never appears in a command line, in `.git/config`, or in any file the backup writes.

**On a host install, use the `.env` route.** A systemd user timer or launchd agent runs with a nearly empty environment, so an exported shell variable will not be there. Docker already loads the project `.env` through compose, so the same line works in both places; add it, then `hermitd-docker update`.

If a mounted `~/.gitconfig` carries a `url.<base>.insteadOf` rule rewriting https to ssh, pushes from the container will fail — there is no ssh client in the image. The push error will mention `ssh:`. Remove the rewrite or drop the gitconfig mount.

## When something goes wrong

Run `hermitd doctor` for the `backup` check or `hermitd run backup status` for the last run's digest. Read the JSON even on exit 0. Check `last_attempt_at` and `last_success_at` against the expected run. A local `result` of `committed` or `nothing_to_commit` can still have a failed push. Look for `push: "ok"` if you configured a remote, and review any `refused` count. The setup summary uses hyphens where JSON uses underscores.

- **`diverged`** — the remote has commits this hermit does not. The backup never pulls, rebases, merges, or force-pushes; a live hermit tree is not a thing a scheduled job should rewrite. Reconcile it yourself at a terminal (usually because you also work on that repo from another machine), and the next run pushes cleanly. Until then each run still commits locally and reports the same push error.
- **`dirty-index`** — something left staged changes in the repo. The backup will not commit them, because `git commit` takes the whole index and that would fold your half-finished work into a snapshot. Commit or unstage, and the next run proceeds.
- **`unsafe-tree`** — detached HEAD, or a merge or rebase in progress. Finish it.
- **`error` naming `backup setup`** — the hermit state is gitignored again and the backup marker is gone. Re-run setup.

Note that the push carries every commit on the current branch, not only the backup's own. If you work in that repo and have unpushed commits, they go too.

Repository size is not bounded. Text state compresses well; large binaries in `raw/` do not. If the repo grows uncomfortably, prune `raw/` rather than expecting the backup to.

## Restoring

Restore by hand. Work in a separate directory, confirm the snapshot and destination, and keep the destination agent stopped while copying. Preserve any newer operator edits before replacing files.

1. Clone the backup repository.
2. **Workspace mode:** copy the clone's contents over a freshly hatched project directory. **Mirror mode:** copy `.hermit/`, `.claude/`, `CLAUDE.md` and `CLAUDE.local.md` back into the project.
3. Copy `.hermit/memory-mirror/memory/` to the directory `hermitd run memory-dir` prints for the restored project. The path is keyed off the project's absolute path, so **restoring to a different path means a different directory** — run the verb from the new location rather than reusing the old path.
4. In the stopped, restored copy only, set aside stale files under `.hermit/state/` matching `*.lock`, `runtime.json`, `.heartbeat` or `*-liveness.json`.
5. Restore the files the backup refused: `.env`, `.claude.local/`, and anything else you keep outside the repo. The launch overlay regenerates at the next start. Rebuild `.claude/settings.local.json` and `.hermit/claude-settings.json` from `.hermit/settings-mirror.json`. If that file is missing or an entry is marked `skipped`, use your own private copy instead:
   1. Re-run `/hermitd:hatch` to add the hermitd rules back.
   2. For each file under `files`, read the entries under `copied` and add the ones you still want to the real file. Do not copy `settings-mirror.json` over it.
   3. Install the plugins that `enabledPlugins` sets to `true` again. If `extraKnownMarketplaces` is under `keys`, add that marketplace first.
   4. Put back your approval sentences and command rules from your private copy. The backup only counts them. Then set what else `left_out` names. A `deny` or `ask` count above zero can include a command rule you wrote yourself, so add those before starting the agent.
6. Run `/hermitd:hermit-evolve` to reconcile the plugin version, then `/hermitd:hermit-doctor`. Check the restored backup destination and schedule before starting the agent. Verify a known task or memory and test the intended communication path.

## Configuration

See the [`backup` section of the config reference](config-reference.md#backup). Every key raises Claude Code's native permission prompt, because a remote set from something the hermit merely read would be a standing exfiltration path. `backup setup` still runs from a terminal.
