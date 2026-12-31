### Added

- `hermitd approve --preview` shows what a Docker approval would ask about without approving it, and `--json` gives tools the names, a fingerprint and the next command
- `hermitd approve --expect <fingerprint> --by <person> --via <tool>` lets a trusted tool on the host pass on a person's yes. It approves only what that preview covered, and the terminal review stays the default
- The last approval is saved with its time, who gave it and where
