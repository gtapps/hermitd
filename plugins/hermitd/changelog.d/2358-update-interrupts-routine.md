### Changed

- Interrupted routines now offer to finish after checking prior work. Upkeep can request a technical notice only. **Operator action required:** To keep automatic retries for a safe routine, set `retry_after_crash: true`. This includes updates.

### Fixed

- Terminal updates wait up to two minutes for quiet, including delegated routines, and recover interrupted work. A routine stopped with Esc stays stopped even if another prompt arrives first.

### Upgrade Instructions

- Read `bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json get routines`. Add one operator note to the upgrade receipt naming enabled routines with `retry_after_crash` omitted. Explain that omission and false now mean a notice instead of automatic replay after a crash, API outage, usage limit or update. The operator can ask to set true on a named safe routine for one retry within six hours, now including updates. Preserve all settings. Do not write config.
