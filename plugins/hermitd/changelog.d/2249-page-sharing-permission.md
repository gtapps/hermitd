### Added

- `artifacts.delivery` decides how a page someone asks for reaches them. `file`, the default, attaches it in the chat and publishes nothing. `link` publishes it and sends the link. Change it with `/hermitd:hermit-settings page-delivery`. The dashboard is always a link. See [artifacts](docs/config-reference.md#artifacts).

### Changed

- `artifacts.publish_authorized` and `/hermitd:hermit-settings artifact-authorization` are gone. The agent may publish on claude.ai without asking only while `artifacts.delivery` is `link` or the dashboard is on. The permission now also covers the newer `claude-artifacts` tools.
- Changing `artifacts.dashboard` from chat takes the `settings:change` right, because it now allows publishing.

### Fixed

- With another artifact backend, the agent could still change the data and comments of a page already on claude.ai.

### Upgrade Instructions

1. [script] Replace `artifacts.publish_authorized` with `artifacts.delivery`: approved publishing becomes `link`, anything else becomes `file`. Where publishing was declined, a dashboard on claude.ai is turned off.
   run: settings-edit .hermit/config.json migrate page-delivery
   verify: settings-edit .hermit/config.json migrate page-delivery

2. Read `artifacts` in `.hermit/config.json` and tell the operator how a page someone asks for now arrives:
   - `delivery` is `file`: as a file in the chat, and it is not published. To get links, they ask the agent to send pages as links.
   - `delivery` is `link`: still as a link, because publishing was approved. To get files, they ask the agent to send pages as files.
   - `dashboard` is `true`: also say that the dashboard is still published and keeps updating, and that they can ask the agent to turn it off. Only when `backend` is absent or `claude`, add that it now updates on claude.ai without a permission prompt.
   - `delivery` is `file`, `dashboard` is not `true` and `backend` is absent or `claude`: also say that pages a routine published on claude.ai stop updating.
   - `dashboard` is `false`: also say that the dashboard is off, that this upgrade turns it off where publishing was declined, and that they can ask the agent to turn it on, which allows publishing it.
   The change takes full effect once the agent restarts.

**Leftover check:** `/hermitd:hermit-settings artifact-authorization` is removed; its replacement is `/hermitd:hermit-settings page-delivery`.
