### Added

- Channel and Docker setup ask who runs the agent, what its home channel is, and whether it needs a mention there. You can name several operators, or nobody. If you skip the home channel, the paired DM or the first chat the agent replies to becomes home, as before.

### Changed

- Channel setup no longer asks who may wake the agent. Everyone the channel admits can ask for work, and only the people you name run the agent. Existing `allowed_users` and `operators` lists are kept.
- Channel setup asks for a DM only when the channel plugin pairs that way.
