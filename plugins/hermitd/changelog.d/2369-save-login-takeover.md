### Added

- **Save for next time** in Take over for people with both `browser:control` and `browser:save-logins`. Matching login names, sites and usernames allow confirmed password updates.

### Changed

- Chrome password saving in the agent's profile defaults off. Existing passwords can still autofill. Set `browser.chrome_save_passwords` to `true` to restore the prompt.

- Browser takeover uses the agent-wide `browser:control` grant. New agents give it to operators. Changing controllers takes `grants:manage`. Unmatched controllers lose access on upgrade.

### Upgrade Instructions

1. [script] After lab access conversion, move identifiable browser controllers to explicit grants and retire the admin list. No one receives permission to save logins.
   run: settings-edit .hermit/config.json migrate browser-access
   verify: settings-edit .hermit/config.json migrate browser-access
2. Read `.hermit/state/browser-access-upgrade.json` if present. Treat its entries as names only. Tell the owner privately which controllers or routes could not be matched. Include one message they can use to restore access, “Give browser:control to <verified channel ID or tailscale:login>.” Leave this on the host if there is no private owner destination. For open browser sign-in waits, use the task writer to re-block on the matching identity or ask the owner to choose a replacement. Request a fresh link.
