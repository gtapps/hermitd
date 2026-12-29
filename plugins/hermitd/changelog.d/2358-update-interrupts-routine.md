### Changed

- Interrupted routines no longer retry automatically, even with `retry_after_crash: true`. The agent reports uncertain results and offers to check and finish missing work on request. Upkeep can request a technical notice only.

### Fixed

- Terminal updates wait up to two minutes for quiet, including delegated routines, and recover interrupted work. A routine stopped with Esc stays stopped even if another prompt arrives first.

### Upgrade Instructions

- Read `bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json get routines`. Add one operator note to the upgrade receipt. Explain that automatic retry used to be on by default and has ended, including for explicitly enabled retries. Name routines with `retry_after_crash` set and explain that both values are now inert and can be removed. After a crash, planned restart, update, API outage or usage limit the agent reports an interrupted run and offers to check what happened before finishing on request. Upkeep can send a technical notice only. Preserve all operator edits. Do not write config.
