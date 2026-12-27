### Added

- `work:permission-prompt` decides whose message in chat can lead to a permission prompt. Everyone who may write to the agent has it by default. See [approvers](docs/access-model.md#approvers).
- `permissions.denyInsteadOfPrompting: false` in `.hermit/claude-settings.json` lets helpers wait for an answer to a permission prompt. See [helpers that wait](docs/access-model.md#helpers-that-wait).
- A channel plugin that sends permission prompts by its own settings declares it with `channel.permission_relay` in `hermit-meta.json`. See [permission relay](docs/channel-plugins.md#permission-relay).

### Changed

- The `personal` and `team` agent types are gone, and with them `approvals`, `approval_chat` and `unattended_prompts`. Every agent now treats a permission prompt the same way.
- A permission prompt no longer holds the agent when nobody can answer it. One raised from a chat closes after 60 seconds, or at once when the sender lacks `work:permission-prompt` or no channel can deliver Allow and Deny. In a routine or a watch the step is refused at once. A prompt from the terminal or the Claude app stays open as before.
- A step refused in chat can be saved as a question, once the person says yes to that. A routine saves it itself. A yes to the question starts the step again, and the prompt is still the approval.
- A helper's step that needs a permission prompt is refused at once and comes back in its report. The agent runs it itself when someone asks for it.
- Saving or deleting a browser login from chat takes `security:credentials`, which nobody in chat has until the lab names someone. The host commands work as before.
- Setup asks who the agent serves only to write its instructions. The answer changes no setting.

### Upgrade Instructions

1. [script] Replace the agent type with `grants.work:permission-prompt`. A `team` agent keeps the people who could approve from chat, and nobody else gets the right. What the agent had is kept in `.hermit/state/one-behavior-upgrade.json`.
   run: settings-edit .hermit/config.json migrate one-behavior
   verify: settings-edit .hermit/config.json migrate one-behavior

2. [script] Open approval questions move to the same right.
   run: task migrate-approvers .hermit
   verify: task migrate-approvers .hermit

3. Read `.hermit/state/one-behavior-upgrade.json`; if it is missing, defer this step. Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words, with only what applies here:
   - When `was` is `personal`: a permission prompt used to wait until someone answered. One raised from a chat now closes after 60 seconds, and in a routine, a watch or a helper the step is refused at once and reported. A prompt from the terminal or the Claude app still waits. Someone who answers helpers in the Claude app can keep them waiting with `permissions.denyInsteadOfPrompting: false` in `.hermit/claude-settings.json`.
   - When `was` is `team`: the same people as before can approve from chat, named in `grants.work:permission-prompt`. When `work:permission-prompt` is empty, say that nobody can approve from chat, as before, and that `/hermitd:hermit-settings access` names someone. Approval questions now go where the agent's own questions go, and `approval_chat` is gone.
   - When `prompts_denied` is true: the agent still refuses every prompt. The setting is now `permissions.denyInsteadOfPrompting: true` in `.hermit/claude-settings.json`.
   - When `was` is `personal` and `browser.saved_logins` is not `false`: saving or deleting a browser login from chat now takes `security:credentials`, granted on the host. The host commands still work.
   - When `permissions.ask` in `.claude/settings.json`, `.claude/settings.local.json` or `.hermit/claude-settings.json` still has rules, name them. On a channel without Allow and Deny buttons, a step with one of these rules can no longer be done from chat. For a shell command, a grant such as `{"grants":{"Bash(terraform *)":["operators"]}}` replaces the rule and works on every channel.

**Leftover check:** `approvals`, `approval_chat`, `unattended_prompts` and `/hermitd:hermit-settings unattended-prompts` are gone. Prompts, skills and routines of the operator's that read or set one, or that open a question with the `approver` authority, need `grants.work:permission-prompt` and the `admin` authority with `"rights":["work:permission-prompt"]`.
