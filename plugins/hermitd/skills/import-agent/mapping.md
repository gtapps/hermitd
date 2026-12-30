# Mapping and writers

Use the commands in [SKILL.md](SKILL.md). The report shows proposed content, destination, evidence and anything left out. Keep the approved content in its original language.

## Persona and standing instructions

- **Name:** show current and proposed names. Replace only on an explicit yes with settings-edit `apply-known name <value>`.
- **Tone:** show current and proposed tone, its size and its token cost on every API call. Mission text belongs in `INSTRUCTIONS.md`. Replace only on an explicit yes. Use settings-edit `set voice.prose '"<text>"'` with a shell-quoted JSON string, then `apply-known voice custom`. Use the voice render command on a terminal turn only. In the Claude app, skip render and say the voice applies at the next restart, which renders it at boot.
- **Mission, red lines, ask-first:** use native Edit of `.hermit/INSTRUCTIONS.md`. Show the exact lines before approval. Add missing lines only and keep the result within 50 lines and 2,000 characters. Show which lines fall outside the budget and report them as left out.
- **Standing checklist:** use native Edit of `.hermit/HEARTBEAT.md` to add missing checklist lines only, then settings-edit `record-file HEARTBEAT.md`.

## User notes and memory

If `memory_dir` is null, show a draft for the native `/memory` command and write nothing for these rows.

Otherwise use `imported-<source>-user.md` and `imported-<source>-memory.md` directly in `memory_dir`, with a safe lowercase source slug. Match the installed auto-memory frontmatter shape. If there are no existing pages, use `name` matching the filename stem, `description` explaining what the page covers and when to read it, and optional `metadata`. Keep existing files and index lines, list conflicts, and never write a `feedback_role_*` file. List large inputs without importing them.

Check that each proposed `MEMORY.md` index entry fits within 160 lines and 20 KB before writing its memory file. Write the memory file before adding its single index line, `- [Title](slug.md): description`. When rerunning, leave an existing file in place and add only its missing index line. Recheck room and avoid duplicate links when editing the index.

## Skills and schedules

- **Skill:** require one explicit yes per skill. Bring it over only if the name matches its folder and `^[a-z0-9][a-z0-9-]{0,63}$`, no skill of that name exists, and the scan has no refusal, skipped, blocked, unlisted or large file in that skill. The allowed files are `SKILL.md`, `references/**` and `templates/**`. The allowed frontmatter keys are `name`, `description`, `when_to_use`, `argument-hint`, `arguments`, `paths`, `disable-model-invocation`, `user-invocable` and `metadata`. Write through native Write under `.claude/skills/<name>/`, then pin it with the skill pin command. List ineligible skills as left out.
- **Recurring schedule:** propose a disabled routine for a valid five-field cron with no time zone or the scan's `timezone`. Put other schedules on the handoff worksheet with the original cron and zone, without shifting the time. For a wake condition, propose the same disabled routine and tell the operator to rebuild the condition as a precheck. Include where the old job reported as handoff information.
- **Routine writer:** for each approved schedule, use the same unique `imported-<slug>` as the skill name and routine ID. Keep the ID within `^[A-Za-z0-9._:-]{1,64}$` and the skill name within its own pattern above. Native Write creates `.claude/skills/imported-<slug>/SKILL.md` with description "Runs the imported routine <name> when that routine fires" and the full old job instruction verbatim as the body. Preserve existing skills and report collisions. If the skill guard refuses that Write, report the schedule as left out and skip its pin and routine row. Pin the new skill with `skills pin imported-<slug> --origin operator` before appending the routine. Use settings-edit `append routines '{"id":"imported-<slug>","schedule":"<cron>","skill":"imported-<slug>","enabled":false}'`. Report a duplicate ID without replacing it. Do not run `load` or enable the routine.
- **Watcher, sub-minute or event job:** list it for manual rebuilding. For a one-shot, skip it if past or list it for `/hermitd:later` if future.

## Connections

- **MCP:** write nothing. Print a proposed `.mcp.json` entry for each eligible server, with empty environment values. Tell the operator to review the command or URL and arguments, paste the entry, supply values locally and, unless `enableAllProjectMcpServers` is `true` in the project's `.claude/settings.json`, enroll it by adding its name to `enabledMcpjsonServers` there, preserving existing entries. See the [enrollment instructions](../../docs/always-on.md#mcp-servers).
- **Channels:** write nothing. Name the platforms and point to `/hermitd:channel-setup`.
