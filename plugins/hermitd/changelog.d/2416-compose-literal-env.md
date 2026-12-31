### Added
- `/hermitd:hermit-doctor` warns when Docker shortened a `.env` value because of a `$` in it, and names the line

### Fixed
- The agent now asks for keys in `.env` in single quotes, so a `$` in one reaches a Docker agent unchanged
