### Changed

- `routines precheck` returns an `unknown_routine` error for a name that was never a routine. A mistyped command was skipped without a word, so the run was lost. A routine you removed is still skipped quietly.
- The check of a new idea no longer notes lines of `INSTRUCTIONS.md` that speak against it. Nothing used the note, and proposals still wait for your approval.
