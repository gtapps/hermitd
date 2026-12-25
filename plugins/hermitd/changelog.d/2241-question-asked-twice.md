### Added

- `--asked` on `task open` and `task block`, for a question the agent already sent with the reply tool. It counts as the first of the question's two deliveries, and the result's `asked` says whether it was counted.

### Fixed

- A question the agent asked in chat was asked again at the next heartbeat. The one reminder now comes at least 24 hours later. An admin question asked in another chat still reaches the admin's chat at the next heartbeat.
