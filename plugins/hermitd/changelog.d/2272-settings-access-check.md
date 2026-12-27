### Added

- `settings:change` decides who may change the agent's own settings from chat, and `settings:instructions` who may change its instructions. Operators have both by default.
- `security:permission-rules`, `security:credentials` and `security:isolation` cover permission rules, accounts and credentials, and container isolation. Nobody in chat has them, or `security:permission-mode`, until the lab names someone on the host. After that only someone who holds one can give it to another person.

### Changed

- A settings change asked for in chat opens no permission prompt. Someone who holds the right for that setting gets it done at once, and the agent says what it was before and how to undo it. Anyone else is refused at once and told who can do it. See [settings from chat](docs/security.md#settings-from-chat).
- Letting the agent into a chat, changing who may write there and editing `INSTRUCTIONS.md` work the same way, in every permission mode.
- When no person started the turn, a protected change is refused and the agent saves one question that says which right the answer takes. Only someone who holds that right can say yes. With no chat chosen for these questions, it is asked in the chat the work belongs to when someone there holds the right, otherwise on the host.
- A standing role for the whole agent takes `settings:instructions` instead of `security:permission-rules`.
- A protected value or path the check cannot read is refused with a hint, instead of asked about.
- `enroll_chats` and `approval_chats` are gone. A lab that wants a second person's yes for a change adds its own rule to `permissions.ask`.
- New agents get no ask rules for hermitd's own files. The upgrade removes the ones hermitd added and keeps the lab's.

### Upgrade Instructions

1. [script] Keep each host command open that the lab had left without a rule. It runs before the next step takes hermitd's own rules back.
   run: settings-edit .hermit/config.json migrate host-commands
   verify: settings-edit .hermit/config.json migrate host-commands

2. Settings and host commands no longer open a permission prompt. Use the `settings_file` Step 1's preflight resolved. When `.hermit/state/host-commands-upgrade.json` is missing, step 1 has not run: change nothing and defer this step.
   - Run `bun <plugin_root>/scripts/apply-settings.ts <settings_file> ask-retire`. It removes only the rules hermitd added, and keeps any rule the lab wrote.
   - If `enroll_chats` in `.hermit/config.json` is `"prompt"`, the lab chose to be asked. Run `bun <plugin_root>/scripts/apply-settings.ts <settings_file> ask-add 'Bash(*channel-access*group-add*)' 'Bash(*channel-access*group-allow*)'`.
   - Run `.hermit/bin/hermitd-run settings-edit .hermit/config.json unset enroll_chats`, then the same for `approval_chats`.
   - Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, with only what applies here. The people who run the agent from chat now change its settings at once, without anyone else's approval; `grants.settings:change`, `grants.settings:instructions` and `grants.grants:manage` all set to `[]` keep that on the host, because whoever may change rights could open the first again. Permission rules, the permission mode, credentials and container isolation can no longer be changed from chat, unless the lab grants `security:permission-rules`, `security:permission-mode`, `security:credentials` or `security:isolation`; the first person to get one of these is named on the host, and only someone who holds it can pass it on. When no channel has `operators`, say that nobody can change settings from chat, that the people who used to answer those prompts can no longer let a change through, and the host command that names someone: `hermitd run settings-edit .hermit/config.json set channels.<name>.operators '["<id>"]'`. When `permission_mode` is `bypassPermissions`, say that changes to who may write, refused until now, are done for whoever has that right. Docker, `kubectl`, `ssh`, a push to `main` and `--no-verify` now run at once when an operator asks in chat, and nobody else can have them run; without `operators` on any channel, that is nobody in chat. A force push, `git reset --hard` and `npm publish` can no longer be asked for in chat until someone is named on the host, for example `hermitd run settings-edit .hermit/config.json set 'grants.Bash(git push --force*)' '["operators"]'`. Leave out the commands `permissions.deny` still refuses to everyone. When `opened` in `.hermit/state/host-commands-upgrade.json` is not empty, say instead of those commands that anyone who may write to the agent can still have it run them, because the lab had no rule for them, and that `null` for that grant in `/hermitd:hermit-settings access` closes it to the default. When it has `unread`, name the settings file that could not be read. When a routine or watch of the lab's uses one of these commands, name it and say that it now asks once, and that `routine:<id>` or `watch:<id>` in the grant lets it run without asking. When `approval_chats` was `"console"` and `approvals` is `"team"`, say that a paired person's own message can now lead to a prompt from any chat on that channel. When a rule was added for `enroll_chats`, say that the agent still waits for an answer there, and which rule to remove to stop it. Name the rules left in `permissions.ask` that hold the agent, and that the owner can remove them.
   touches: `.claude/settings.json` `.claude/settings.local.json` `.hermit/config.json`

**Leftover check:** `enroll_chats` and `approval_chats` are gone. Prompts, skills and routines of the operator's that wait for a permission prompt on a settings change get an answer at once instead, either done or refused.
