### Changed

- Chat history now expires after 180 days by default, up from 90. Set `knowledge.channel_log_retention_days` to `90` for the old limit or `null` to keep everything. The background timer applies saved limits weekly even when the weekly report is off. Deleted messages disappear from recall.
- Agents without a background timer no longer prune chats during weekly review. Changing the limit from chat requires `settings:change`.
- The `channel-log.ts prune <days>` command and its pre-approval are gone. Only the background timer deletes old messages, by the saved limit.

### Fixed

- Fractional archive retention limits no longer delete archived files.

### Upgrade Instructions

1. [script] Keep chats indefinitely when the weekly review is off or missing and no limit is set. Otherwise the default moves from 90 to 180 days. Set 90 for the old limit. A saved limit applies even when the weekly report is off.
   run: settings-edit .hermit/config.json migrate chat-retention
   verify: settings-edit .hermit/config.json migrate chat-retention

**Leftover check:** `channel-log.ts` with `prune` is removed, also when it is called as `hermitd-run channel-log <state folder> prune <days>`. The arguments vary, so search for `channel-log.ts` and `hermitd-run channel-log`. Reading `channel-log.sqlite` is not affected. The background timer applies `knowledge.channel_log_retention_days`.
