### Added

- Tool sign-in from chat: ask the agent to connect a tool, or send `!mcp login <server>`. It sends the link to that chat and takes the address you paste at the end, and neither reaches the model, a transcript or the chat log. Only the person who asked can finish it, within 10 minutes. It takes the `login:tools` right, which operators have by default.

### Changed

- The agent no longer opens a tool's own sign-in from a chat request, because that showed it the link.
- A pasted sign-in address for this machine is always kept from the model, also when no sign-in is waiting.

### Fixed

- `!mcp reconnect` reported success for a server that needs a sign-in.
