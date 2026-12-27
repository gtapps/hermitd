# The agent's files in Git, and a private copy

Every agent is its own Git repository. Its instructions, skills, knowledge and settings are saved there each night, so you can review a change, undo it, or copy the agent like any other code. Live state and secrets never go in Git. A private copy of everything, state and secrets included, stays on the machine for 7 days.

It is on from the start and needs no setup. It runs from the watchdog, not from a session: no model turn, no tokens, and it keeps working when the agent is rate-limited, stuck or signed out. It needs an [always-on agent](always-on.md). In a plain interactive session nothing runs at night, and files are saved only around upgrades and when the agent changes itself on purpose.

To keep a copy off the machine as well, send this to a coding assistant:

```text
Help me keep a copy of my hermitd agent in a private Git repository, using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md. Ask which agent folder and which private repository. Run `hermitd run backup status` in the folder and show me what is saved. Tell me about risks without printing secrets, let me put the token in .env privately, then set backup.remote, run a backup and check that the push worked.
```

## What is saved, and where

| | In Git | Private copy |
|---|---|---|
| `.hermit/config.json`, `INSTRUCTIONS.md`, `HEARTBEAT.md`, prompts, `compiled/`, `TASKS.md` | yes | yes |
| `.claude/`, `CLAUDE.md`, `.gitignore`, `.worktreeinclude`, `.mcp.json`, the Docker files | yes | yes |
| Claude Code's memory for the folder | yes, in `.hermit/memory-mirror/` | yes, in `claude-memory/` |
| `.hermit/tasks/`, `proposals/`, `sessions/`, `raw/`, `helper-reports/` | only if you remove the line from `.gitignore` | yes |
| `.hermit/state/`, `.env*`, `.claude.local/`, the local settings files | never | yes |
| `projects/` and other folders | only files Git already tracks | no |

A new file outside the agent's own paths is left to whoever made it: commit it yourself if you want it saved. Transcripts are left out. Add `"include": ["transcripts"]` to `config.backup` if you want them in Git (they are large and grow fast).

**Commits.** One each night when something changed, one on each side of an upgrade, and one when the agent changes itself on purpose, with a subject that says what and why. `hermitd run backup run --message "<text>"` makes one by hand. Nothing is sent anywhere unless you set a [remote](#a-copy-off-the-machine).

### The settings copy

`.claude/settings.local.json` and `.hermit/claude-settings.json` are refused because they can hold secrets, but they also hold your plugins, permission rules and approval sentences (`autoMode`). Each nightly run writes the safe part of both to `.hermit/settings-mirror.json` in the repository:

- **Copied:** `enabledPlugins`, the lists of approved and refused MCP servers, and permission rules that name a tool, path, domain, skill or agent.
- **Never copied:** approval sentences, command rules such as `Bash(...)`, `env` values, hooks, and every other setting. An entry of a copied kind is also dropped if it looks like it holds a token, a login or a password.

`left_out` lists what to put back by hand: setting names under `keys` (all or part of that setting was left out), variable names under `env`, the number of approval sentences per list under `autoMode`, the number of dropped permission rules per list under `rules`, and under `unnamed` how many setting or variable names were withheld because they look like a token. It never holds a value. A settings file that is missing has no entry. One that is a link, sits in a folder linked from outside the project, or is not valid JSON is marked `skipped`. There is no copy at all when `.hermit` itself is linked from outside the project.

**Approval sentences and command rules are not in it.** They are free text, and no check can find every password in it. The [private copy](#the-private-copy) has both settings files whole.

### What gets refused

Some paths are never committed, whatever `.gitignore` says:

| Reason | What it covers |
|---|---|
| `live-state` | `.hermit/state/`. An old copy of it would replace the running agent's own |
| `secret-filename` | `.env` and every suffixed variant of it, `*.pem`, `*.key`, `id_rsa*`, `.credentials.json`, anything under `.claude.local/` |
| `local-settings` | `.claude/settings.local.json` and `.hermit/claude-settings.json`, which can hold `env` values |
| `chat-history` | Claude Code's transcripts and prompt history, when its config folder is inside the agent's folder |
| `worktree` | `.claude/worktrees/`, the checkouts of helper sessions |
| `report-attachment` | `.hermit/helper-reports/<id>.files/`, the copies of files a helper attached, which may come from anywhere on the host |
| `credential-marker` | A file whose text contains a recognizable credential shape (Anthropic, AWS, GitHub, Slack), checked for files under 512 KiB |
| `too-large` | Anything over 95 MB, which most git remotes reject outright |
| `nested-repo` | A directory that is its own git repository |
| `unreadable-name` | A file name that is not valid UTF-8, because its content cannot be checked |
| `transient` | Lock and temporary files |

**This is a screen, not a boundary.** It catches the obvious shapes and nothing else. A credential in a file with an ordinary name, in a format the patterns don't know, or past the size cap, will be committed. It is also not retroactive: a refused file that is already tracked stays at its last committed version, and anything already in history stays in history. `live-state`, `local-settings`, `chat-history` and `worktree` paths stop being tracked and stay on disk, but earlier commits still contain them.

`config.env` is free-form and is committed with `config.json`. Credentials belong in `.env`.

Keep the repository private: it holds what the agent knows and how it is set up.

## The private copy

Each night, before anything is committed, the agent's own files, `.env*`, `.claude.local/`, `CLAUDE.local.md` and Claude Code's memory are copied to a dated folder:

```
<Claude config dir>/hermit-backups/<folder key>/<date and time>/
```

Only your user can open it. Copies older than 7 days are removed, and the newest is always kept. While a file cannot be read, no older copy is removed, and `/hermit-doctor` says which file it is. In Docker the folder is on the `claude-config` volume, so it survives a rebuild. A file that did not change is shared between copies, so a week costs little more than one copy. When less than 2 GB would stay free on the disk, no copy is made and `/hermit-doctor` says so.

It is on the same machine, so it does not help when the disk is lost. To cover that, point your own backup tool at the `hermit-backups` folder. It holds secrets, so the tool must encrypt it. A tool that does not keep hard links stores each day in full.

A copy can hold a file caught half-written, because the agent keeps running. The next night's copy has it whole.

## Whose folder it is

`hermitd run backup status` shows `repo`:

- **`own`**: the folder is the agent's own repository. Everything above applies.
- **`undecided`**: the folder is a repository that does not track `.hermit/config.json`. The agent asked, or will ask, whether the folder is only for the agent. Until someone says yes, only the private copy is kept.
- **`no_git`**: there is no repository. Same as above.
- **`inside_project`**: the agent lives in a folder of someone else's project. That project's repository is never read for changes or written. Only the private copy is kept.

`hermitd run backup adopt` is the yes. It makes the folder the agent's own repository, writes `.gitignore`, sets a commit name and email when Git has none, sets [`worktree.baseRef`](https://code.claude.com/docs/en/settings-reference) to `head` so that helpers start from the last local commit, and commits. It never pushes.

### Move an agent out of a project

1. Stop the agent with `hermitd stop`.
2. Make a folder for it outside the project, and move `.hermit/`, `.claude.local/`, `.env` and the agent's own files under `.claude/` there. Leave what belongs to the project.
3. Clone the project into `projects/<name>/` of the new folder.
4. In the new folder, install the plugin and run `/hermitd:hatch`. It keeps the agent's instructions and settings, and saves the first version.
5. Copy the memory: from `claude-memory/` in the newest private copy to the folder `hermitd run memory-dir` prints in the new place. For Docker, run `/hermitd:docker-setup` again there.

### Two running copies of one agent

Each running copy has its own `.hermit/state/`, which Git does not carry. Upgrade every copy before any of them pulls: a pull that brings in the commit `Stop keeping live state in Git` deletes the state files of a copy that still tracks them.

## Undo a change

Ask the agent ("undo the change to the report skill"), or do it yourself in the folder:

```bash
git log --oneline -- .claude/skills/report
git revert <commit>                       # one saved change
git checkout <commit> -- <file>           # one file as it was
```

**Never check out or reset the whole folder to an old version**, and never revert the commit `Stop keeping live state in Git`. If the older version still had `.hermit/state/`, Git overwrites or deletes the live state without a warning, because it treats ignored files as disposable. To look at an old version, clone the repository somewhere else.

## `git clean`

`git clean -fdx` deletes ignored files too: the agent's secrets, tasks and live state. The [seeded permission rules](security.md#never-allowed-permissionsdeny) refuse `git clean` for the agent. When an operator asks for a cleanup, the agent removes the leftovers by name, keeps its secrets and state, and says what it removed. Otherwise it asks first.

**The limit:** a permission rule reads the command text. A script, a Makefile or a package script that calls `git clean` gets past it, and so do you in a terminal. The private copy brings the files back, up to a day old.

The rule also covers projects the agent works on under `projects/`. To lift it, remove both `git clean` entries from `permissions.deny` in `.claude/settings.json` or `.claude/settings.local.json`. In Docker they are also in the image's [managed settings](security.md), so set `docker.security.managed_ceiling` to `false` and rebuild as well.

## A copy off the machine

Use a private repository that is only for this agent. A remote that belongs to a project in the folder is refused. The whole branch is pushed, including commits you made yourself.

1. Put the token in the folder's `.env`, as `HERMIT_BACKUP_TOKEN=<token>`. For GitHub, a fine-grained personal access token with **Contents: write** on that one repository is enough. Use the agent's own identity, as in [GitHub CLI authentication](docker-security.md#github-cli-authentication).
2. Set the remote, from a terminal in the folder:

   ```bash
   hermitd run settings-edit .hermit/config.json set backup.remote 'https://github.com/<owner>/<repository>'
   ```

3. Run it once and read the result. Look for `"push": "ok"`:

   ```bash
   hermitd run backup run
   ```

In Docker, run `hermitd-docker update` after step 1 so the container has the token.

`git@host:path` and `ssh://` remotes are converted to https, because the Docker image has no ssh client. Local paths and `file://` need no token. The token is read when pushing, from `HERMIT_BACKUP_TOKEN`, then `GH_TOKEN`, then `.env`. On a host the watchdog runs with a nearly empty environment, so use `.env`. The token never appears in a command line, in `.git/config`, or in a file the backup writes, and the repository's own remotes are not changed.

If a mounted `~/.gitconfig` rewrites https to ssh (`url.<base>.insteadOf`), pushes from the container fail with an error that mentions `ssh:`. Remove the rewrite or drop the mount.

## Schedule

`backup.schedule` is a 5-field cron expression in `config.timezone`, `0 3 * * *` by default. The watchdog checks it about every 5 minutes. Windows missed while the machine was off are skipped, not caught up, and a failed run is not repeated before the next window. `/hermit-doctor` warns after two windows without a success. `backup.enabled: false` turns off both the commits and the private copy.

## When something goes wrong

Run `hermitd doctor` for the `backup` check, or `hermitd run backup status` for the last run.

- **`dirty_index`**: something is staged in the repository. The backup does not commit it, because it may be someone's half-finished work. Commit or unstage it, and the next run goes on.
- **`unsafe_tree`**: detached HEAD, or a merge or rebase in progress. Finish it.
- **`push: "diverged"`**: the remote has commits this agent lacks. The backup never pulls, rebases, merges or forces. Reconcile it at a terminal. Until then each run still commits on the machine.
- **`last_error` with `low_disk`**: free some space. Commits go on, and the private copy starts again by itself.
- **`waiting` from `backup adopt`**: nothing was committed. `detail` says why. Fix it and run the same command again.

## Restore

**One file or a few:** copy them out of the newest private copy, with the agent stopped. Never edit a file inside a copy: copies share unchanged files, so an edit changes every day at once.

**A lost folder, on the same machine:** copy everything except `claude-memory/` from the newest private copy to the old path, and `claude-memory/` to the folder `hermitd run memory-dir` prints. Then follow from step 4.

**On a new machine, from the remote:**

1. Clone the repository into the new folder. Restore by hand and keep the agent stopped meanwhile.
2. Copy `.hermit/memory-mirror/memory/` to the folder `hermitd run memory-dir` prints there. It depends on the folder's full path, so run the command in the new place.
3. Bring back what Git does not have: `.env`, `.claude.local/`, and the two local settings files. Without a private copy, rebuild the settings from `.hermit/settings-mirror.json`:
   1. Run `/hermitd:hatch` to add the hermitd rules back.
   2. For each file under `files`, add the entries under `copied` that you still want. Do not copy `settings-mirror.json` over the real file.
   3. Install the plugins that `enabledPlugins` sets to `true`. If `extraKnownMarketplaces` is under `keys`, add that marketplace first.
   4. Put back your approval sentences and command rules, which are only counted there, and what else `left_out` names. A `deny` or `ask` count above zero can include a command rule you wrote yourself, so add those before starting the agent.
4. Set aside stale files under `.hermit/state/`: `*.lock`, `runtime.json`, `.heartbeat`, `*-liveness.json`, `backup-status.json` and `backup-schedule.json`.
5. Run `/hermitd:hermit-evolve`, then `/hermitd:hermit-doctor`. Check `backup.remote` and the schedule before you start the agent, then ask it about a known task or memory.

## Configuration

See the [`backup` section of the config reference](config-reference.md#backup). A `backup` change asked for in chat takes the `settings_manage` right, because a remote decides where a copy of the agent goes.
