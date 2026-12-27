### Added

- Every agent is its own Git repository. Its instructions, skills, knowledge, settings and memory are saved there each night, around each upgrade, and when the agent changes itself on purpose. Nothing is sent anywhere unless `backup.remote` is set. See [the guide](docs/backup.md).
- A private copy of the agent's files, state and secrets included, is made each night in the Claude config folder and kept for 7 days. It never goes in Git. `backup.enabled: false` turns both off.
- `hermitd run backup adopt` makes an existing folder the agent's own repository. In a folder that is already a repository, setup asks first whether it is only for the agent.
- `hermitd run backup run --message "<text>"` saves the agent's files at once.
- `git clean` is refused, because it also deletes the agent's secrets and live state. When an operator asks for a cleanup, the agent removes the leftovers by name and says what it kept. A script that calls `git clean` gets past the rule.

### Changed

- Backups are on by default. Where the folder is part of someone's project, only the private copy is made and the project's repository is not touched.
- Only files Git already tracks and new files in the agent's own paths are saved. A new file elsewhere in the folder is left to whoever made it.
- `.hermit/state/` is never committed. An agent that tracked it stops, in a commit of its own, and the files stay on disk.
- New `.gitignore` files no longer list `config.json`, `INSTRUCTIONS.md`, `HEARTBEAT.md`, `TASKS.md`, `compiled/`, the prompts and `knowledge-schema.md` under `.hermit/`.
- Helpers in a worktree start from the agent's last local commit instead of the last pushed one, unless `worktree.baseRef` is already set.
- Setup installs at project scope, so a clone of the agent brings the plugin along. The install scope decides where setup files live.
- A remote that belongs to a project repository in the folder is refused when pushing.

### Removed

- The `mirror` backup mode and `backup.mode`. An old mirror folder stays where it is and is no longer updated.
- The separate backup setup command, and the Visibility question in setup.

### Upgrade Instructions

1. Run `bun <plugin_root>/scripts/backup.ts status` in the project folder. If `repo` is `undecided` or `no_git`, defer this step: the question is "Is this folder only for the agent?", the options are "Yes, only for the agent" and "No, it is also a project", and what is skipped is that nothing changes in Git until someone answers, while a private copy is kept each night (leave the copy out when `enabled` is false). Name the variables in `env_names` in the question, because `config.json` is saved in Git after a yes. On yes, run `.hermit/bin/hermitd-run backup adopt` and report its result. On no, change nothing and link `docs/backup.md`. For any other `repo`, record the step as skipped. This step changes no file of the operator's.

2. [script] A private copy of the agent's files, and, where the folder's own Git repository already tracks `.hermit/config.json`, a commit that stops tracking `.hermit/state/`. No file in the folder is deleted.
   run: backup adopt --if-tracked
   verify: backup adopt --if-tracked

3. Use the `settings_file` Step 1's preflight resolved. If its `permissions.deny` holds `Bash(rm -rf *)`, run `bun <plugin_root>/scripts/apply-settings.ts <resolved-settings-file> deny-add 'Bash(git clean *)' 'Bash(git * clean -*)'`; otherwise the seeded rules were declined, so add nothing. If `.hermit/resident-prompt.md` is non-empty, do not edit it: give the operator the two lines of `prompts/resident.md` § Rules that name `backup run --message` and `git clean`, to merge into theirs. Then run `.hermit/bin/hermitd-run backup status` and tell the operator, as one `upgrade-attempt note`, only what applies:
   - `enabled` is false: backups stay turned off, as someone chose. Nothing is saved in Git each night and no private copy is kept. Setting `backup.enabled` to true turns them on. Leave out the `own` and `inside_project` lines below.
   - `repo` is `own`: the agent's files are now saved in Git each night, nothing is sent anywhere unless `backup.remote` is set, and a private copy of its state and secrets is kept on the machine for 7 days.
   - `state_untracked_at` is set: a second running copy of this agent must be upgraded before it pulls, because pulling first deletes that copy's state. Do not revert the commit `Stop keeping live state in Git` or check out an earlier version of the whole folder: both overwrite or delete the live state.
   - `repo` is `inside_project`: the agent stays where it is, a private copy is kept each night, and `docs/backup.md` shows how to move it to its own folder.
   - `old_mirror` is present: the separate copy in that folder is no longer updated or sent to its remote. It was not deleted.
   - `last_error` is present: what to do about it. The nightly run tries again.
   touches: `.claude/settings.json` `.claude/settings.local.json`

**Leftover check:** The separate backup setup command and `backup.mode` are gone. A remote is set with `backup.remote`, and `backup adopt` makes a folder the agent's own repository.
