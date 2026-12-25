### Changed

- Settings refuse values the agent would not follow. `null` is accepted only where it turns something off or means not set; elsewhere, unset the setting to use its default. Text or a list in place of a block, such as `heartbeat: "off"`, is refused too. Your own extra keys are still kept. A refused value already saved works as before and blocks no other change, and `/hermitd:hermit-doctor` names it. See [refused values](docs/config-reference.md#configuration-reference).
- One message, not two, for a setting with a wrong value.

### Upgrade Instructions

1. Run `bun <plugin_root>/scripts/settings-edit.ts <project_root>/.hermit/config.json migrate explicit-nulls`. It replaces each saved `null` that is now refused with the value it already works as, and nothing works differently afterwards. It prints `OK` when there is none. Otherwise tell the operator what it lists: `changed` holds the settings that got an explicit value, `removed` the ones that now use their default, and `left` the ones that still hold `null` because no other value means the same. For each setting in `left`, say what it does now and offer to set a value. Never choose one yourself.
   touches: `.hermit/config.json`
