### Added

- An agent lives in its own folder with its own Git repository, and works on projects from there. Its whole folder is saved in that repository each night, around each upgrade, and when the agent changes itself on purpose. Nothing is sent anywhere unless `backup.remote` is set. See [the guide](docs/backup.md).
- `backup.folder` says whose folder it is: `agent`, or `shared` when it is also a project. Until someone answers, or when it is shared, Git is never touched.
- A private copy of the agent's files, state and secrets included, is made each night and before each upgrade in the Claude config folder, and kept for 7 days. In the agent's own folder it also covers files Git refuses, except nested project repositories, dependencies, caches and work files over 100 MB. It never goes in Git. `backup.enabled: false` turns both off.
- `hermitd run backup adopt` prepares the repository of a folder saved as `agent`. In a folder that is already a repository, setup asks first whether it is only for the agent, and in a project it stops and shows how to give the agent its own folder.
- The upgrade report says when the agent's folder could not be fully saved, why, and what to do. The upgrade itself goes on.
- `hermitd run backup run --message "<text>" <path>...` saves only those files at once, so one change can be undone alone. Staged work and other changes stay as they are.
- `hermitd run backup status` and the doctor say whose folder it is. The doctor warns when a remote is set and nothing is sent there.
- `git clean` is refused, because it also deletes the agent's secrets and live state. When an operator asks for a cleanup, the agent removes the leftovers by name and says what it kept. A script that calls `git clean` gets past the rule.

### Changed

- Backups are on by default. An agent whose `workspace` backup someone turned on keeps saving and pushing its folder.
- Dependencies, caches, temporary files, nested repositories at any depth and files over 10 MB (95 MB before) are left out of Git. More login files and token shapes are refused.
- `.hermit/state/` is never committed. An agent that tracked it stops, in a commit of its own, and the files stay on disk.
- New `.gitignore` files no longer list `config.json`, `INSTRUCTIONS.md`, `HEARTBEAT.md`, `TASKS.md`, `compiled/`, the prompts and `knowledge-schema.md` under `.hermit/`.
- Bringing back an older `config.json`, instructions or prompt with `git checkout`, `restore` or `revert` goes through the same permission check as any other change to them.
- Helpers change a folder saved as `agent` directly and save their own change, instead of leaving a branch to merge. Everywhere else, projects inside that folder included, they keep using branches. A `worktree.bgIsolation` already in the project's settings is kept.
- Helpers in a worktree start from the agent's last local commit instead of the last pushed one, unless `worktree.baseRef` is already set.
- Setup installs at project scope, so a clone of the agent brings the plugin along. The install scope decides where setup files live.
- A remote that belongs to a project repository in the folder is refused when pushing.

### Removed

- The `mirror` backup mode and `backup.mode`. An old mirror folder stays where it is and is no longer updated.
- The separate backup setup command, and the Visibility question in setup.
- The hook that hid the agent's new skills from a project's Git through `.git/info/exclude`. Lines it wrote stay.

### Upgrade Instructions

1. [script] A `workspace` backup that someone turned on is saved as `backup.folder: agent` and goes on as before. Backup settings that nobody chose or that no longer exist are removed.
   run: backup carry-over
   verify: backup carry-over

2. Run `.hermit/bin/hermitd-run backup status` in the project folder. If `enabled` is true and `repo` is `undecided` or `no_git`, defer this step: the question is "Is this folder only for the agent?", the options are "Yes, only for the agent" and "No, it is also a project", and what is skipped is that nothing changes in Git until someone answers, while a private copy is kept each night. Say in the question that on a yes the whole folder is saved in Git each night, and name the variables in `env_names`, because `config.json` is saved with it. When `mirror_remote` is present, also say that the old separate copy is no longer sent to its remote, name that remote, and say that either answer removes it from the settings, because the old copy has a different history: after a yes, a new empty private repository can be set. In that case, first run `.hermit/bin/hermitd-run settings-edit .hermit/config.json unset backup.remote`, after the answer and before anything else, so that nothing is sent to a repository nobody chose for this. On yes, run `.hermit/bin/hermitd-run settings-edit .hermit/config.json set backup.folder agent`, then `.hermit/bin/hermitd-run backup adopt`, and report its result. On no, run the same `settings-edit` command with `shared` and recommend [moving the agent to its own folder](docs/backup.md#move-an-agent-out-of-a-project). After either answer, run `.hermit/bin/hermitd-run settings-edit .hermit/config.json unset backup.mode`. For any other `repo`, or when `enabled` is false, record the step as skipped.
   touches: `.hermit/config.json` `.claude/settings.json` `.gitignore`

3. [script] A private copy of the agent's files. In a folder saved as `agent`, also a commit that stops tracking `.hermit/state/`, and the setting that lets helpers change the folder directly. In every other folder Git is not touched. No file in the folder is deleted.
   run: backup adopt --upgrade
   verify: backup adopt --upgrade

4. Use the `settings_file` Step 1's preflight resolved. Run `bun <plugin_root>/scripts/apply-settings.ts <resolved-settings-file> deny-add --if-seeded 'Bash(git clean *)' 'Bash(git * clean -*)'`; `not_seeded` means the seeded rules were declined, and nothing is added. If `.hermit/resident-prompt.md` is non-empty, do not edit it: give the operator the two lines of `prompts/resident.md` § Doing the work that name `backup run --message` and `git clean`, to merge into theirs. Do the same for a non-empty `.hermit/helper-prompt.md` with the line of `prompts/helper.md` that names `backup run --message`. Then run `.hermit/bin/hermitd-run backup status` and tell the operator, as one `upgrade-attempt note`, only what applies:
   - `enabled` is false: backups stay turned off, as someone chose. Nothing is saved in Git each night and no private copy is kept. Setting `backup.enabled` to true turns them on. Leave out the `own` and `inside_project` lines below.
   - `repo` is `own`: the agent's whole folder goes on being saved in Git each night, nothing is sent anywhere unless `backup.remote` is set, and a private copy with its state and secrets is kept on the machine for 7 days. Files over 10 MB, dependencies and caches are left out of Git. When `worktree.bgIsolation` in `.claude/settings.json` is `none`, helpers started from now on change this folder directly, and `worktree` there gives each a branch again. If the folder is also a project, setting `backup.folder` to `shared` and removing `worktree.bgIsolation` stops both.
   - `state_untracked_at` is set: a second running copy of this agent must be upgraded before it pulls, because pulling first deletes that copy's state. Do not revert the commit `Stop keeping live state in Git` or check out an earlier version of the whole folder: both overwrite or delete the live state.
   - `repo` is `inside_project`: the project's Git is never touched, a private copy of the agent's files is kept each night, and the agent should [move to its own folder](docs/backup.md#move-an-agent-out-of-a-project).
   - `old_mirror` is present: the separate copy in that folder is no longer updated. It was not deleted.
   - `mirror_remote` is present: nothing is sent to that remote any more, and the doctor warns until the question in Step 2 is answered or `backup.remote` is unset.
   - `last_error` is present, and no note of this upgrade already explains it: what to do about it, then `.hermit/bin/hermitd-run backup adopt` again when `repo` is `own`. The nightly run also tries to save again, but only `backup adopt` lets helpers change the folder directly.
   touches: `.claude/settings.json` `.claude/settings.local.json`

**Leftover check:** The separate backup setup command and `backup.mode` are gone. A remote is set with `backup.remote`, and `backup.folder` says whose folder it is.
