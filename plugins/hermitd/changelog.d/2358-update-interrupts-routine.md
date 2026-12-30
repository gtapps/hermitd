### Changed

- Interrupted routines no longer retry automatically, even with `retry_after_crash: true`. The agent reports uncertain results and offers to check and finish missing work on request. Routines with `"on_interrupt": "technical"` notify only the maintainer, including the five shipped upkeep routines by default. The agent tries a notice once a day for three days, or as many as `routine_interrupt_notice_days` says, and then drops it.

### Fixed

- Terminal updates wait up to two minutes for quiet, including delegated routines, and recover interrupted work. A routine stopped with Esc stays stopped even if another prompt arrives first.

### Upgrade Instructions

1. [script] Set technical interruption notices only for shipped upkeep routines with matching IDs and skills and no saved choice.
   run: settings-edit .hermit/config.json migrate upkeep-notices
   verify: settings-edit .hermit/config.json migrate upkeep-notices
2. Run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/settings-edit.ts .hermit/config.json get routines` now, even if the routines were already read earlier in this upgrade: the step before this one can change them. Use only this new output. Write one `upgrade-attempt note` with `maintainer_only: true`. Explain that automatic retry used to be on by default and has ended, including for explicitly enabled retries. Name routines with `retry_after_crash` set and explain that both values are now inert and can be removed. After a crash, planned restart, update, API outage or usage limit the agent reports an interrupted run and offers to check what happened before finishing on request. Explain that `on_interrupt: "technical"` sends only a maintainer notice and removing it restores the chat offer. Preserve all operator edits. This receipt step writes no config.
