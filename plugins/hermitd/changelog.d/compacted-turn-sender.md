### Fixed

- When Claude Code compacted the conversation in the middle of a request, the agent lost track of who had asked. An operator's settings change or a valid answer to a question was refused, and a member could be shown costs or access rules they had no right to; in a session opened by hand they could change protected settings too. The request now keeps its sender, and when the message that started it can no longer be read, the agent refuses and asks for it again.
- Costs of a turn compacted midway are counted under the chat or routine that started it, instead of "other", and a long one no longer misses the calls made before the compaction.
