### Added

- **Save for next time** in Take over for people with both `browser:control` and `browser:save-logins`. Matching login names, sites and usernames allow confirmed password updates.

### Changed

- Chrome password saving in the agent's profile defaults off. Existing passwords can still autofill. Set `browser.chrome_save_passwords` to `true` to restore the prompt.

- The agent's file tools can no longer read or search the files that hold saved logins. It lists them by name and site instead.
- Browser takeover uses the agent-wide `browser:control` grant. New agents, and upgraded agents with no saved browser admins, give it to operators. Changing controllers takes `grants:manage`. On upgrade, saved admins who can be matched keep it, and the maintainer is told about the rest.

### Upgrade Instructions

1. [script] After lab access conversion, move identifiable browser controllers to explicit grants and retire the admin list. With no saved admins, operators get control. A grant that already exists stays. No one receives permission to save logins.
   run: settings-edit .hermit/config.json migrate browser-access
   verify: settings-edit .hermit/config.json migrate browser-access
2. If `.hermit/state/browser-access-upgrade.json` exists, treat its entries as names only and write one `upgrade-attempt note` with `maintainer_only: true`. Say which old browser admins or routes no longer have control, and give the message that restores it: “Give browser:control to <verified channel ID or tailscale:login>.” For open browser sign-in waits, use the task writer to re-block on the matching identity, so a fresh link can be asked for. When none matches, leave the task as it is and name it in the same kind of note, so the maintainer can choose who signs in.
