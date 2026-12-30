### Changed

- Browser takeover uses the agent-wide `browser:control` grant. New agents give it to operators. Changing controllers takes `grants:manage`. Unmatched controllers lose access on upgrade.

### Upgrade Instructions

1. [script] After lab access conversion, move identifiable browser controllers to explicit grants and retire the admin list. No one receives permission to save logins. Keep the unmatched names from the result for the owner.
   run: settings-edit .hermit/config.json migrate browser-access
   verify: settings-edit .hermit/config.json migrate browser-access
2. Tell the owner privately which controllers or routes could not be matched. Include one message they can use to restore access, “Give browser:control to <verified channel ID or tailscale:login>.” Leave this on the host if there is no private owner destination. For open browser sign-in waits, use the task writer to re-block on the matching identity or ask the owner to choose a replacement. Request a fresh link.
