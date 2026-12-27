### Removed

- The `escalation` setting. The agent now continues a queued task that is ready without a message first, as it already did under `balanced`, the default, and `autonomous`. For more caution, say in `INSTRUCTIONS.md` what the agent asks about before it starts. Setup and `/hermitd:hermit-settings` no longer offer it.
- `session.escalation` in the documented fields of the [`telemetry_export`](docs/config-reference.md#telemetry_export) bundle. A receiver that reads it finds nothing: the agent did not send it.

### Upgrade Instructions

1. [script] Remove `escalation` from the config. Only an agent that had it at `conservative` gets a note, because it now continues queued tasks without a message first.
   run: settings-edit .hermit/config.json migrate drop-escalation
   verify: settings-edit .hermit/config.json migrate drop-escalation

**Leftover check:** `escalation` in `.hermit/config.json` and `/hermitd:hermit-settings escalation` are gone. A prompt, routine, skill or script of the operator's that reads or sets one has no replacement setting: what the agent asks about first goes in `.hermit/INSTRUCTIONS.md`.
