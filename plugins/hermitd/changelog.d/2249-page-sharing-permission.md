### Added

- `artifacts.delivery` decides how a page someone asks for reaches them. `file`, the default, attaches it in the chat and publishes nothing. `link` publishes it and sends the link. Change it with `/hermitd:hermit-settings page-delivery`. The dashboard is always a link. See [artifacts](docs/config-reference.md#artifacts).

### Changed

- `artifacts.publish_authorized` and `/hermitd:hermit-settings artifact-authorization` are gone. The agent may publish on claude.ai without asking only while `artifacts.delivery` is `link` or the dashboard is on. The permission now also covers the newer `claude-artifacts` tools.
- Changing `artifacts.dashboard` raises the native permission prompt, because it now allows publishing.

### Fixed

- With another artifact backend, the agent could still change the data and comments of a page already on claude.ai.

### Upgrade Instructions

1. [script] Replace `artifacts.publish_authorized` with `artifacts.delivery`: approved publishing becomes `link`, anything else becomes `file`. Where publishing was declined, a dashboard on claude.ai is turned off. Pass the receipt's note to the operator.
   run: settings-edit .hermit/config.json migrate page-delivery
   verify: settings-edit .hermit/config.json migrate page-delivery

2. Tell the operator that the change takes full effect once the agent restarts.

**Leftover check:** `/hermitd:hermit-settings artifact-authorization` is removed; its replacement is `/hermitd:hermit-settings page-delivery`.
