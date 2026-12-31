# The agent's files in Git, and a private copy

An agent lives in its own folder with its own Git repository. To work on a project, it reaches that project from there. The whole folder is saved in the repository each night, so you can review a change, undo it, or copy the agent like any other code. Live state and secrets never go in Git. A private copy of everything, state and secrets included, stays on the machine for 7 days.

It is on from the start and needs no setup. It runs from the watchdog, not from a session: no model turn, no tokens, and it keeps working when the agent is rate-limited, stuck or signed out. It needs an [always-on agent](always-on.md). In a plain interactive session nothing runs at night, and files are saved only around upgrades and when the agent changes itself on purpose.

To keep a copy off the machine as well, send this to a coding assistant:

```text
Help me keep a copy of my hermitd agent in a private Git repository, using https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md. Ask which agent folder and which private repository. Run `hermitd run backup status` in the folder and show me what is saved. Tell me about risks without printing secrets, let me put the token in .env privately, then set backup.remote, run a backup and check that the push worked.
```

## What is saved, and where

| | In Git | Private copy |
|---|---|---|
| Everything in the agent's folder, also files you put there: `.hermit/`, `.claude/`, `CLAUDE.md`, `tools/`, notes, the Docker files | yes | yes |
| Claude Code's memory for the folder ([another folder](#memory-in-another-folder)) | yes, in `.hermit/memory-mirror/` | yes, in `claude-memory/` |
| `.hermit/tasks/`, `proposals/`, `sessions/`, `raw/`, `helper-reports/`, and what else `.gitignore` lists | only if you remove the line from `.gitignore`, or added the file to Git yourself | yes |
| `.hermit/state/`, `.env*`, `.claude.local/`, the local settings files, other files that look like a secret | never | yes |
| Files over 10 MB | no | yes, up to 100 MB. In `.hermit/`, `.claude/` and `.claude.local/`, any size |
| Dependencies and caches (`node_modules`, `.venv`, `venv`, `__pycache__`, `.cache` and similar) | no | no |
| Repositories inside the folder, such as `projects/<name>/` | no, they have their own | no, except under `.hermit/`, `.claude/` and `.claude.local/` |

Transcripts are left out. Add `"include": ["transcripts"]` to `config.backup` if you want them in Git (they are large and grow fast).

**Commits.** One each night when something changed, one on each side of an upgrade, and one when the agent changes itself on purpose, with a subject that says what and why. Nothing is sent anywhere unless you set a [remote](#a-copy-off-the-machine). To make one by hand:

```bash
hermitd run backup run --message "Shorter weekly report" .claude/skills/report   # only these paths
hermitd run backup run --message "Before the holidays"                           # the whole folder, and a private copy
```

A save with paths leaves everything else as it is, also what you have staged. That is what makes one change undoable alone.

### MCP servers

In an agent's own folder, an MCP server added from chat is saved in `.mcp.json` and committed at once, so a restore or a move brings it back. Its key stays in `.env`, which is only in the private copy, and a sign-in is done again on a new machine. These stay in Claude Code's own files on the machine, and a move loses them:

- Servers added before the agent saved them this way. To move one, ask the agent to remove it and add it again.
- Servers added from chat to an agent in a folder that is also a project.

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
| `secret-filename` | `.env` and every suffixed variant of it, `*.pem`, `*.key`, `*.p12` and other key stores, SSH keys, `credentials.json`, `token.json`, `client_secret*.json`, service account files, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `.claude.json` and its copies, anything under `.claude.local/` |
| `local-settings` | `.claude/settings.local.json` and `.hermit/claude-settings.json`, which can hold `env` values |
| `chat-history` | Claude Code's transcripts and prompt history, when its config folder is inside the agent's folder |
| `claude-state` | Claude Code's `.claude.json` and the copies it makes of it, when its config folder or the home folder is inside the agent's folder. It holds sign-in details and the keys of MCP servers |
| `worktree` | `.claude/worktrees/`, the checkouts of helper sessions |
| `report-attachment` | `.hermit/helper-reports/<id>.files/`, the copies of files a helper attached, which may come from anywhere on the host |
| `credential-marker` | A file whose text contains a private key or a recognizable token shape (Anthropic, AWS, GitHub, GitLab, Google, OpenAI, Slack, Stripe, Telegram) |
| `too-large` | Anything over 10 MB, because Git keeps every version of it for good |
| `nested-repo` | A directory that is its own git repository, at any depth |
| `unreadable-name` | A file name that is not valid UTF-8, because its content cannot be checked |
| `dependencies` | Installs and caches, such as `node_modules` and `.venv`, at any depth |
| `transient` | Lock and temporary files, such as `*.tmp`, `*.swp` and `*.pyc` |

**This is a screen, not a boundary.** It catches the obvious shapes and nothing else. A credential in a file with an ordinary name, or in a format the patterns don't know, will be committed. It is also not retroactive: a refused file that is already tracked stays at its last committed version, and anything already in history stays in history. `live-state`, `local-settings`, `chat-history`, `claude-state` and `worktree` paths stop being tracked and stay on disk, but earlier commits still contain them.

`config.env` is free-form and is committed with `config.json`. Credentials belong in `.env`.

Keep the repository private: it holds what the agent knows and how it is set up.

## The private copy

Each night before anything is committed, and before each upgrade, the agent's whole folder and Claude Code's memory are copied to a dated folder. In a folder that is [not the agent's own](#whose-folder-it-is), only the agent's known files are: `.hermit/`, `.claude/`, `CLAUDE.md`, `CLAUDE.local.md`, `.mcp.json`, the Docker files, `.env*` and `.claude.local/`.

```
<Claude config dir>/hermit-backups/<folder key>/<date and time>/
```

Only your user can open it. Copies older than 7 days are removed, and the newest is always kept. While a file cannot be read, no older copy is removed, and `/hermit-doctor` says which file it is. In Docker the folder is on the `claude-config` volume, so it survives a rebuild. A file that did not change is shared between copies, so a week costs little more than one copy. When less than 2 GB would stay free on the disk, only the agent's known files are copied, state included, and `/hermit-doctor` says so. Below 256 MB no copy is made. `hermitd run backup status` prints the newest copy's path as `newest_copy`.

It is on the same machine, so it does not help when the disk is lost. To cover that, keep [a backup file](#one-file-with-everything) elsewhere, or point your own backup tool at the `hermit-backups` folder. It holds secrets, so the tool must encrypt it. A tool that does not keep hard links stores each day in full.

A copy can hold a file caught half-written, because the agent keeps running. The next night's copy has it whole.

## Whose folder it is

`backup.folder` in `config.json` says it: `agent`, or `shared` (deprecated) when the folder is also a project. Setup writes it, an upgrade asks once, and a change from chat takes the `settings:change` right. A project can track the agent's files, so the agent never guesses it from the repository. `hermitd run backup status` shows the result as `repo`:

- **`own`**: `backup.folder` is `agent`. Everything above applies.
- **`shared`** (deprecated): the folder is also a project. It works as before, and a later release removes it: [move the agent to its own folder](#move-an-agent-out-of-a-project). Its Git repository is never touched. Only the private copy is kept. When you change `agent` to `shared`, also remove `worktree.bgIsolation` from `.claude/settings.json`, or [helpers](#helpers) go on editing the folder directly.
- **`undecided`**: nobody has said yet. The same as `shared` until someone does.
- **`no_git`**: there is no repository. Only the private copy is kept.
- **`inside_project`**: the folder is part of a larger repository, which is never touched, whatever `backup.folder` says. Only the private copy is kept.

To say that the folder is the agent's own:

```bash
hermitd run settings-edit .hermit/config.json set backup.folder agent
hermitd run backup adopt
```

`backup adopt` makes the repository when there is none, writes `.gitignore`, sets a commit name and email when Git has none, sets [`worktree.baseRef`](https://code.claude.com/docs/en/settings-reference) to `head` and `worktree.bgIsolation` to `none` in `.claude/settings.json`, and commits the folder. It never pushes.

A new agent gets its own folder from the start: setup in a project's repository stops and shows how. An agent that already lives inside a project keeps working there, but move it out: its changes there cannot be undone from Git, and a file outside the known paths is in no copy.

### Helpers

In the agent's own folder, [helpers](../skills/spawn-session/SKILL.md) change files directly and each saves its own change, so there is no branch to merge back. This starts with the first helper launched after `backup adopt`, without a restart. Everywhere else, `projects/<name>/` included, helpers work on a branch of their own, unless that project's settings say otherwise. To give helpers here a branch each, set `worktree.bgIsolation` to `worktree` in `.claude/settings.json`: a value you set is kept. For one job, ask for a worktree.

### Move an agent out of a project

1. Stop the agent with `hermitd stop`.
2. Make a folder for it outside the project, and move `.hermit/`, `.claude.local/`, `.env` and the agent's own files under `.claude/` there. Leave what belongs to the project.
3. Clone the project into `projects/<name>/` of the new folder.
4. In the new folder, install the plugin and run `/hermitd:hatch`. It keeps the agent's instructions and settings, and saves the first version.
5. Copy the memory: from `claude-memory/` in the newest private copy to the folder `hermitd run memory-dir` prints in the new place. For Docker, run `/hermitd:docker-setup` again there.

### Two running copies of one agent

Each running copy has its own `.hermit/state/`, which Git does not carry. Upgrade every copy before any of them pulls: a pull that brings in the commit `Stop keeping live state in Git` deletes the state files of a copy that still tracks them.

## Undo a change

Ask the agent, in any language: "undo the change to the report skill", "undo only the first change you made to the report today". It reads the Git history, or compares with an older private copy, takes back only that change, keeps what was changed later, and says what went back and what stayed. Settings go back through the same permission check as any other settings change, also when a Git command would do it.

**The limit:** changes to one file on the same day that were not saved apart cannot always be told apart. The agent then says so and asks what should stay.

To look yourself, in the folder:

```bash
git log -p -- .claude/skills/report
```

**Never check out or reset the whole folder to an old version**, and never revert the commit `Stop keeping live state in Git`. If the older version still had `.hermit/state/`, Git overwrites or deletes the live state without a warning, because it treats ignored files as disposable. To look at an old version, clone the repository somewhere else.

## `git clean`

`git clean -fdx` deletes ignored files too: the agent's secrets, tasks and live state. The [seeded permission rules](security.md#never-allowed-permissionsdeny) refuse `git clean` for the agent. When an operator asks for a cleanup, the agent removes the leftovers by name, keeps its secrets and state, and says what it removed. Otherwise it asks first.

**The limit:** a permission rule reads the command text. A script, a Makefile or a package script that calls `git clean` gets past it, and so do you in a terminal. The private copy brings the files back, up to a day old.

The rule also covers projects the agent works on under `projects/`. To lift it, remove both `git clean` entries from `permissions.deny` in `.claude/settings.json` or `.claude/settings.local.json`. In Docker they are also in the image's [managed settings](security.md), so set `docker.security.managed_ceiling` to `false` and rebuild as well.

## A copy off the machine

Use a private repository that is only for this agent. A remote that belongs to a project in the folder is refused; the one the agent's own repository already has is fine. The whole branch is pushed, including commits you made yourself. A remote is used only in the agent's own repository: anywhere else nothing is sent, and `/hermit-doctor` warns while `backup.remote` is set.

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

- **`dirty_index`**: something is staged in the repository. The backup does not commit it, because it may be someone's half-finished work. Commit or unstage it, and the next run goes on. A save with named paths is not stopped by it.
- **`unsafe_tree`**: detached HEAD, or a merge or rebase in progress. Finish it.
- **`push: "diverged"`**: the remote has commits this agent lacks. The backup never pulls, rebases, merges or forces. Reconcile it at a terminal. Until then each run still commits on the machine.
- **`last_error` with `low_disk`**: almost nothing is left on the disk. Free some space. Commits go on, and the private copy starts again by itself. `copy_low_disk` means the copy holds only the agent's known files for now.
- **`copy_too_large`**: files over 100 MB that are in neither Git nor the private copy. Keep them elsewhere if you need them.
- **`skipped` from `backup adopt`**: `backup.folder` is not `agent`, or the folder is inside a larger repository. See [whose folder it is](#whose-folder-it-is).
- **`waiting` from `backup adopt`**: the setup did not finish. `detail` says why. Fix it and run the same command again. During an upgrade, the upgrade goes on and its report says this.

## One file with everything

`hermitd backup create` puts a whole agent in one `.tar.gz`: its folder, state, secrets, Git history and memory. Use it to move an agent, or keep one elsewhere for the day the machine is lost. Nothing makes or sends this file by itself.

**The file can hold sign-ins, keys and conversations**, and there is no option to remove them. Protect it like the agent's own folder. Restore only one you trust: its hooks and scripts run once the agent starts.

To have a coding assistant do it, open one on the machine and send:

```text
Move or restore my hermitd agent with one backup file, following https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#one-file-with-everything. First ask me whether to make the file or bring an agent back from one, and which agent, file and new folder. Add --json to the hermitd commands, run the check after each step, and stop when one fails: `next` in the answer says what to do. Hand me the steps marked "a person". The file can hold sign-ins, keys and conversations: never print what is in it. Finish with hermitd doctor.
```

With `--json` the commands never ask a question, and print one object: what was done, `left_out`, `warnings` and the steps in `next`. On a failure they exit with 1, change nothing, and `error`, `detail` and `next` say what to do. They run on the host, and the agent itself is refused.

### Make the file

1. **To move the agent for good, pause it first**, in its folder: `.hermit/bin/hermitd-pause on`. The pause is in the file, so the new copy starts paused. Skip this for a copy to keep.
2. **Make it.** A Docker agent must be running. The folder must be in no agent and no Git repository.

   ```bash
   hermitd backup create <name> --output <folder> --json
   ```

   Check: `"status":"created"`. The file was unpacked and compared before it got its name. Read `memory`, `memory_from`, `left_out` and `warnings`. The notes come from the Claude folder the agent itself uses. In a terminal without `--json`, it asks once when your shell uses another one.
3. **To move, stop the old agent (a person):** `hermitd stop <name>`.
4. **Copy the file to a private place on the other machine (a person decides where)**, for example with `scp`.

   Check, where hermitd is installed: `hermitd backup verify <file> --json` prints `"status":"ok"`. A restore does the same check.

**What is left out.** Only the agent's folder and its memory go in the file. `left_out` names each of these that the folder had:

- Projects with their own repository, installs and caches, and work files over 100 MB.
- A few files of Claude Code that change all the time or belong to one machine, when its configuration folder is in the agent's: `.claude.json`, `.credentials.json`, `history.jsonl` and the conversations under `projects/`. The same things under another name or in another place are copied.
- What a link leads to outside the folder. A memory folder that is a link is in the file, with its notes. A memory folder set outside the agent's is not, and `memory` says so.

What the host keeps elsewhere has to be set up again, such as `hermitd credproxy` and the connector.

### Bring it back

1. **Stop the old agent (a person).** Two copies answer the same chats and do the same work twice.
2. **Restore it**, into a new or empty folder. Nothing is overwritten and nothing is started.

   On a machine with nothing installed. This also installs hermitd, and needs `git`, `tar` and `gzip`:

   ```bash
   curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash -s -- restore <file> <new folder>
   ```

   On a machine that has hermitd:

   ```bash
   hermitd restore <file> --target <new folder> --json
   cd <new folder> && claude plugin install hermitd --marketplace gtapps/hermitd --scope project && hermitd install
   ```

   Check: `ls .hermit/bin/hermitd-start` in the new folder finds the file, and `memory` in the answer says `restored`, `no notes yet` for an agent without any, or the outside folder to copy the notes from.
3. **Do the steps it printed, in order:** the other plugins, what only the old host had, the sign-in (a person), the start.

   Check: `hermitd status` says it is running.
4. **Check the whole:** `hermitd doctor --full`, and ask the agent about something it should remember. End a pause with `.hermit/bin/hermitd-pause off`.
5. **Confirm the rest (a person).** Approvals, access, reminders and open tasks are as they were on the date of the file.

The restored memory is in the agent's folder, in `.hermit/memory/`, and so are the first notes of an agent that had none, so a Docker volume no longer holds it. A folder the lab chose inside the agent's stays where it was. Notes kept in a folder outside the agent's are not in the file: before the start, copy them to the folder that `memory` names in the restore's answer. On the same machine, to keep using that outside folder, set `autoMemoryDirectory` in `.claude/settings.local.json` to it again by hand. See [Memory in another folder](#memory-in-another-folder).

## Restore

With [a backup file](#one-file-with-everything), follow that section. Without one, but with the agent's private repository, open Claude Code, Codex or another coding assistant on the new machine and send:

```text
Bring my hermitd agent back on this machine from its private Git repository by following https://github.com/gtapps/hermitd/blob/main/plugins/hermitd/docs/backup.md#on-a-new-machine-from-the-remote. First ask me which repository, which new folder, whether it runs on the host or in Docker, whether I have a private copy, and whether the old agent is stopped. Do the steps in order, run the check after each one, and stop when a check fails. Do not start the agent before the memory check passes. Hand me the steps marked "a person", and never print a secret. Finish with hermitd doctor and tell me what is still missing.
```

**One file or a few:** copy them out of the newest private copy, with the agent stopped. Never edit a file inside a copy: copies share unchanged files, so an edit changes every day at once.

**A lost folder, on the same machine:** copy everything except `claude-memory/` (`claude-memory-copy/` when the folder has a `claude-memory/` of its own) from the newest private copy to the old path, clone the projects again, and copy that memory, when the copy has it, to the folder `hermitd run memory-dir` prints. Remove stale files under `.hermit/state/`: `*.lock`, `runtime.json`, `.heartbeat`, `*-liveness.json`, `backup-status.json` and `backup-schedule.json`. Then start it and run `hermitd doctor`.

### On a new machine, from the remote

You need access to the machine, to the agent's private repository and to its secrets. Whoever owns the agent's work should confirm its pauses, access and open tasks at the end.

Run the commands in the agent's new folder, unless a step says otherwise. Go on only when the check passes. **A person** marks what a coding assistant cannot do for you.

1. **Stop the old agent (a person, on the old machine):** `hermitd stop`. Two running copies answer the same chats and do the same work twice. If you cannot reach that machine, replace its channel tokens, its backup token and the tokens of the services it uses.

   Check: `hermitd status` there says it is not running.
2. **Clone it**, not inside another agent's folder, and run the installer. Signing in to Git can need a person.

   ```bash
   git clone <repository> <folder> && cd <folder>
   curl -fsSL https://gtapps.github.io/hermitd/install.sh | bash
   ```

   Check: `ls .hermit/bin/hermitd-start` finds the file. If the installer said `command not installed`, fix the reason it gives and run `hermitd install`.
3. **Install the other plugins** listed under `enabledPlugins` in `.claude/settings.json` and `.hermit/settings-mirror.json`, channels included: `claude plugin install <name>@<marketplace> --scope project`. Add a missing marketplace first with `claude plugin marketplace add <source>`. In Docker, the container installs channels and recommended plugins itself.

   Check: `claude plugin list` shows each one.
4. **Bring back what Git does not have (a person has the secrets):** `.env`, `.claude.local/`, `.claude/settings.local.json` and `.hermit/claude-settings.json`. `.claude.local/channels/<name>/access.json` says who may write to the agent. Without a private copy, rebuild the two settings files from the settings copy. Keep the saved one aside first, because the setup writes a new one: `mkdir -p .claude.local && cp .hermit/settings-mirror.json .claude.local/`.
   1. A person runs `/hermitd:hatch` in Claude Code to add the hermitd rules back.
   2. For each file under `files` in `.claude.local/settings-mirror.json`, add the entries under `copied` that you still want. Do not copy it over the real file.
   3. If `extraKnownMarketplaces` is under `keys`, add that marketplace, then install the plugins that `enabledPlugins` sets to `true`.
   4. A person puts back the approval sentences and command rules, which are only counted there, and what else `left_out` names. A `deny` or `ask` count above zero can include a command rule you wrote yourself, so add those before starting the agent.

   Check: `ls -d .env .claude.local .claude/settings.local.json` finds what this agent had.
5. **[Put the saved memory back](#put-the-saved-memory-back)**, with its own check. Nothing does this by itself. Skip it and the agent starts with an empty memory, and its first new note replaces the saved ones at the next nightly save.
6. **Keep a pause:** Git does not carry one. If the agent was paused, run `.hermit/bin/hermitd-pause on`.

   Check: `.hermit/bin/hermitd-pause status`.
7. **Start it.** On a host, a person signs in to Claude first, with `claude` and `/login`. Then `hermitd start`. In Docker, a person approves the setup when asked, then runs `hermitd docker login`. If the installed version is newer, an always-on agent upgrades itself and restarts once: wait for that.

   Check: `hermitd status` says it is running.
8. **Check the whole.** Run `hermitd doctor --full`. Its `backup` check warns while a saved memory is not in use. Look at `backup.remote` and the schedule, and ask the agent about something it should remember.
9. **Confirm the rest (a person):** who has access, and what Git does not carry: reminders, open tasks and paused routines. Routines go on from now, and a run missed in between is not made up.

A clone is trusted as much as its repository. The restored memory, and the scripts that routines and channels run, are used without a new review. Look at recent commits first if someone else can push there.

### Put the saved memory back

Do this with the agent stopped, in its folder. It is the same on a host and in Docker. An agent that never had notes needs none of it: Git then has no notes in `.hermit/memory-mirror/memory/` or in a memory folder of its own, in no commit.

1. **See whether the memory had its own folder:**

   ```bash
   grep -os '"autoMemoryDirectory"[^,}]*' .hermit/claude-settings.json .claude/settings.local.json .claude/settings.json
   ```

   - No output: go on with step 2.
   - A folder inside the old agent folder: that memory is in the clone already. Change the path to the new folder in that file, and go to step 3.
   - A folder elsewhere: Git never had that memory. Bring the folder back yourself, and skip the rest.
2. **Move the saved memory and point Claude Code to it:**

   ```bash
   test ! -e .hermit/memory && mv .hermit/memory-mirror/memory .hermit/memory
   bun -e 'const fs = require("fs"), f = ".claude/settings.local.json"; const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {}; s.autoMemoryDirectory = process.cwd() + "/.hermit/memory"; fs.mkdirSync(".claude", { recursive: true }); fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n")'
   ```

   The second command keeps the other settings. If `.hermit/memory` exists already and holds something else, use another name in both. If `.hermit/memory-mirror/memory/` is not there, look for it in an older commit.
3. **Check:**

   ```bash
   .hermit/bin/hermitd-run memory-dir
   find <dir> -type f -name '[!.]*.md' -size +0 | wc -l
   ```

   The first must print the folder you chose, inside this agent's folder, with `"exists":true` and no `reason`. Put its `dir` in the second, which must print more than 0. Do not start the agent before both do.

From then on the memory is part of the agent's folder, so Git carries it directly and a Docker volume no longer holds the only live copy. The local settings file is not in Git, so a later clone needs the second command and the check again.

### After a lost Docker volume

The agent's folder is still there, but its memory in the volume is gone. An empty memory never replaces the saved one, but the agent's first new note does, at the next nightly save. So stop the agent with `hermitd stop`, [put the saved memory back](#put-the-saved-memory-back), and run `hermitd start`, then `hermitd docker login`.

## Memory in another folder

Claude Code keeps the memory in its own configuration folder, and the nightly save copies it to `.hermit/memory-mirror/`. A lab can choose another folder with [`autoMemoryDirectory`](https://code.claude.com/docs/en/memory#storage-location):

| Where it is | What happens |
|---|---|
| Inside the agent's folder, for example `.hermit/memory/` | Git carries it like any other file, so there is no second copy, and a clone has it already. The path in the setting must be right for the clone. |
| Outside the agent's folder, in a folder Git ignores, or in another Git repository | It is not saved, or tidied by the nightly dream, because other projects may keep their notes there. The start output, `hermitd doctor --full` and `hermitd run backup status` say so. Back it up yourself. A folder Git ignores inside the agent's folder is still in the [private copy](#the-private-copy). |

Set it in `.claude/settings.json` or `.claude/settings.local.json`. A value in `.hermit/claude-settings.json` reaches only the main session, so helpers would use another folder. The path must be absolute or start with `~/`: Claude Code ignores any other, without a warning. A folder that an organization sets in its managed settings is not recognized here.

The memory is also not saved when `CLAUDE_CODE_PROJECT_DIR_NAME` is set, or when the agent's folder is inside a larger repository or is a linked worktree. Claude Code then shares the memory with other folders.

**To erase memory for good**, also remove `.hermit/memory-mirror/`. Older commits, private copies and the remote still have it.

## Configuration

See the [`backup` section of the config reference](config-reference.md#backup). A `backup` change asked for in chat takes the `settings:change` right, because a remote decides where a copy of the agent goes.
