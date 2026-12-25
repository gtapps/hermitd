### Fixed

- The agent's rules told it never to retry an action auto mode blocked, even after an operator approved it in chat. A yes to that exact action now allows one more try. See [when a chat approval is enough](docs/security.md#when-a-chat-approval-is-enough).

### Upgrade Instructions

1. If `.hermit/resident-prompt.md` still contains the words `never retry the denied call.`, replace only those words with `never retry the denied call unless an operator of this agent then says yes to that exact action, and then only once.` Preserve everything else, also on the same line, and tell the operator what changed. Skip an empty, absent or already-updated file.
   touches: `.hermit/resident-prompt.md`
