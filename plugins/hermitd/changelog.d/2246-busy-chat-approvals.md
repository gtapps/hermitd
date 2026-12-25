### Fixed

- The agent's rules told it never to retry an action auto mode blocked, even after an operator approved it in chat. A yes to that exact action now allows one more try. See [when a chat approval is enough](docs/security.md#when-a-chat-approval-is-enough).

### Upgrade Instructions

1. If `.hermit/resident-prompt.md` is non-empty and its line that starts with `- Auto-mode denial handling:` still contains `never retry the denied call.`, replace only that line with the shipped one from `prompts/resident.md`. Preserve every other line and tell the operator what changed. Skip an empty, absent or already-updated file.
   touches: `.hermit/resident-prompt.md`
