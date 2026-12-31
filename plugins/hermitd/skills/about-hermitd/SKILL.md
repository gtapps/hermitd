---
name: about-hermitd
description: 'Explains how the agent works and why it behaves as it does from installed hermitd docs. Covers settings, routines, updates, release changes, customization, building skills and plugins, and skill evals. Not live state.'
---

# About hermitd

The docs for the running version are in `${CLAUDE_PLUGIN_ROOT}/docs/` and its release notes in `${CLAUDE_PLUGIN_ROOT}/CHANGELOG.md`. They are the source for how the agent works; what you recall may describe another version.

## Choose the source before answering

- **How it works, defaults or customization.** Pick the installed page below. If none is obvious, `Grep` the question's key term across `${CLAUDE_PLUGIN_ROOT}/docs/`. Find the term or heading with `Grep`, then `Read` that section with `offset` and `limit`. A search result can truncate a table row.
- **What changed in a release.** In `${CLAUDE_PLUGIN_ROOT}/CHANGELOG.md`, `Grep` for the requested version heading or the first two numbered headings for the latest release. Read the matching section in bounded chunks, stopping at the next version.
- **What's true here.** Use `/hermitd:hermit-settings` for current values, `/hermitd:hermit-routines` for schedules, `/hermitd:hermit-doctor health` for a health snapshot and `/hermitd:watch` for watches. For a mixed question, distinguish the documented behavior from what you verified in this project. A release note alone cannot tell you whether the project applied an upgrade.

Answer just the question in plain words, in the language of the person who asked. Name the source page by title, preserve setting names and commands, and say "the agent" where the docs say "hermit". Say when the docs don't cover the question or you couldn't verify live state.

## Index

| Page | Answers |
|---|---|
| `how-to-use.md` | Install, first setup, daily use, the browser |
| `company-contact-guide.md` | Short guide for the person who uses the agent day to day |
| `what-the-agent-can-do.md` | Plain-language limits: what the agent may and may not do |
| `faq.md` | Common questions: cost, models, idle behaviour, memory, uninstall, moving machines, context clears |
| `config-reference.md` | Every `config.json` key: type, default and effect |
| `routine-authoring.md` | Scheduled routines: gates, model pins, interrupted and failed runs, the failure pause |
| `task-records.md` | Task records, confirmation, the briefs built from them |
| `always-on.md`, `always-on-ops.md` | Running unattended: tmux and Docker, watchdog, cost and context controls |
| `upgrading.md` | Updating the agent and its plugins, the typed management commands |
| `troubleshooting.md` | Symptoms and fixes |
| `channel-plugins.md`, `access-model.md`, `review-channel.md`, `community-discord.md` | Chat channels, who may do what, who may talk and approve, community servers |
| `security.md`, `docker-security.md` | Permissions, when a chat approval is enough, trust model, container hardening |
| `artifacts.md`, `artifact-naming.md`, `artifacts-republish.md` | Published pages and the dashboard |
| `backup.md` | Backups, restore, moving to another machine, undoing a change |
| `voice-notes.md`, `connector.md`, `remote-endpoint.md`, `external-control-surface.md`, `opentelemetry.md` | Voice, the connector, remote and external control, telemetry |
| `agent-evals.md` | Testing your own skills with `claude plugin eval` before shipping them |
| `build-your-agent.md` | Customize `INSTRUCTIONS.md`, add agents or skills, build a reusable plugin |
| `extension-contract.md`, `frontmatter-contract.md` | Stable extension points and metadata conventions |
| `mods.md`, `recommended-plugins.md` | Mods and companion plugins |
| `package-for-a-lab.md`, `plugin-hermit-storage.md` | Package an agent for a lab or choose where a plugin stores data |
| `architecture.md`, `testing.md` | Internals and repository tests |
