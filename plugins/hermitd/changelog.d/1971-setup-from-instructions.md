### Changed

- `/hermitd:hatch` can save any ordinary setting you name during setup, such as `budget` or `heartbeat`. It used to save a fixed few.

### Fixed

- Setup reported success after dropping an answer it did not know. It now names that answer and saves nothing. Groups, grants, routes, credentials, versions and detailed browser settings are still not set this way.
