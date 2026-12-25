### Changed

- Every time setting takes the same format: a whole or decimal number with `s`, `m`, `h` or `d`, in any letter case, such as `30m`, `1.5h` or `7d`. The interval of a watch takes it too, up to about 24.8 days. See [durations](docs/config-reference.md#configuration-reference).
- `context_hygiene.compact.min_interval` refuses a value the agent cannot read. An unreadable one already saved uses the default of 4 hours, and `/hermitd:hermit-doctor` names it.

### Fixed

- Time settings that were saved but not followed. They start to work after the upgrade, with no change to the file:
  - `watchdog.operator_grace`, `watchdog.wedge_floor`, `heartbeat.every` and `context_hygiene.compact.min_interval` with a capital letter or a space, such as `2H`, counted as zero in the watchdog. It now waits as long as you asked, so it steps in or compacts later than before.
  - `context_hygiene.clear.quiet` and `context_hygiene.clear.max_age` in days or with a decimal, such as `1d` or `1.5h`, were ignored, and the context was cleared after the default 1 hour of quiet or 24 hours. A context can now last longer, which can cost more tokens. `clear.quiet` still clears a quiet context before a longer `clear.max_age` does.
- A time setting the watchdog cannot read uses its default instead of zero. This includes a quoted number without a unit, such as `"900"`, which the watchdog read as seconds.
- A watch with an interval over about 24.8 days ran its check nonstop. That interval is now refused.
