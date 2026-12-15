# Remote environments and helper accounts

## remote-environments

- With no name or value, show the entries from `get remote_environments`.
- With `<name> remove`, use `unset remote_environments.<name>`.
- Without an ID, tell the operator `/remote-env` lists each environment's `env_…` ID.
- Otherwise take the `env_…` ID as given or from the `environment` value of a `https://claude.ai/code?environment=env_…` link, and `set remote_environments.<name> <env_id>` with the ID alone; `set` rejects an invalid name or ID.

## accounts

Other Claude accounts a helper can run on with `/hermitd:spawn-session --account <name>`. `accounts.ts` below is `accounts` (Commands).
- With no name, run `accounts.ts list .hermit` and show each name and label.
- `add <name> <abs-dir> [label]`: run `accounts.ts preflight .hermit <name> <dir>`. On `refused`, say its `reason` in plain words and stop: for `signed_out`, the account's owner runs its `sign_in` command, then `/login`; for `live_sessions`, sessions are running under that folder and must end first; for `login_unknown`, the sign-in could not be read, so retry before asking the owner to sign in. On `ok`, `set accounts.<name> '{"config_dir":"<dir>","label":"<label>"}'` (omit `label` when none was given; JSON-escape both values and write each `'` as `'\''`), then run `accounts.ts check .hermit <name>`, which links the folder's session registry to the agent's so its helpers can be messaged and watched. Show the `org` and `plan`, and explain each warning: `missing_plugins:<ids>` means helpers on that account run without those plugins and their hooks until its owner installs them; `not_on_volume` means a container recreate loses the folder, so keep it under `/home/claude/.claude/accounts/<name>`. Tell the operator that the owner must open the `trust` command once in each folder helpers will use and accept the trust dialog, that helpers there load user instructions (`CLAUDE.md`, `rules/`) only from that folder, so the owner links or imports the agent's there if they should apply, and that an account is only for work that belongs to it.
- `remove <name>`: run `accounts.ts release .hermit <name>`. On `refused` with `in_use`, list its `records` and `helpers` and stop. Otherwise `unset accounts.<name>`; only once that succeeds, run `accounts.ts unlink .hermit <config_dir>` with the `config_dir` it returned.
