### Changed

- When its computer switches to another Claude account, an always-on agent now continues its conversation instead of waiting for someone to answer Claude Code's question there. The new account gets the old conversation's history. To let Claude Code ask again, set `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` to `"0"` in `config.json` `env` and restart the agent. To start over, run `hermitd restart --fresh`.
- When a Claude Code dialog holds the agent, the watchdog's alert now says that the agent is waiting for technical intervention and can't reply in chat. It doesn't say which dialog is open.
