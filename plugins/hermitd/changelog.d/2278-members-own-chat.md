### Added

- A separate review of every saved watch, whoever asked for it. It reads the watch's command and the script it starts, never the chat, and runs again when either changes. A refused watch does not run, and its chat is told in one line. Each review is a short paid run of a few cents. See [script pins](docs/security.md#script-pins).
- `script_review.watches`, on by default. `false` lets watches start with no review.
- `script-save approve watch:<id>` accepts a watch the review refused. It takes `watch:manage-any`.

### Changed

- A member's watch for their own chat starts at once. It no longer waits for an operator's yes.

### Fixed

- A member's own watch change chained to another command was refused as if only operators could make it. The agent is now told to run it on its own.
- Two script, mod or watch reviews at the same moment could record a false refusal.

### Upgrade Instructions

1. [script] Pin the saved watches as they are, so each keeps running with no review until its command or script changes.
   run: script-save pin-existing watches
   verify: script-save pin-existing watches

2. Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words. Members can now start a watch for their own chat without anyone's approval; `grants.watch:manage` set to `["operators"]` keeps that with operators, for example `hermitd run settings-edit .hermit/config.json set grants.watch:manage '["operators"]'`. A separate review reads every new or changed watch before it runs, for a few cents each; `script_review.watches` set to `false` on the host turns it off. When `script_review.enabled` in `.hermit/config.json` is `false`, say instead that each new watch waits until someone with `watch:manage-any` approves it, unless `script_review.watches` is `false` too.
