### Added

- `area:*` in `grants` or `chat_grants` gives every right in one area, such as `"settings:*": ["leads"]`, and includes rights added to it later. Its list replaces who has each of them, members included. `search:everything`, the closed rights, custom commands, lab skills and host commands are still given by name. See [who may do what](docs/config-reference.md#who-may-do-what).
- `access show <conversation> <right> [<person>]` says who has one right in a chat, whether that person does, and which rule decides. Anyone may ask it about themselves in their own chat.
- The access setup preview lists the rights an `area:*` grant covers and the ones members would lose.

### Changed

- Every right is named `area:action`, such as `agent:pause`, `session:model` or `answer:questions`.
- Someone who asks in chat to save or delete a browser login and may not is also told the command that does it on the host.
