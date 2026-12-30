### Changed

- An upgrade step that changes a file it did not list no longer stops the upgrade. The maintainer gets the name of each file and the path of its earlier copy, and can ask the agent to put it back.
- Open "Keep or revert the upgrade's changes" questions close at the next upgrade. No file changes, and the upgrade note says so.

### Fixed

- Upgrade steps no longer get the blame for file changes made before they started, such as the settings change when the agent restarts during `hermitd update`.
- Undoing an upgrade leaves files that someone else may also have changed, and names them.
- Upgrades that finish after an answer no longer show as blocked.
