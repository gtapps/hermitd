---
name: about-hermitd
description: 'Answers how the agent itself works or why it behaves a certain way, and how to build your own skills on it and eval them, from its installed hermitd docs: settings, routines, updates, changes. Not live state.'
---

# About hermitd

The docs for the running version are in `${CLAUDE_PLUGIN_ROOT}/docs/` and its release notes in `${CLAUDE_PLUGIN_ROOT}/CHANGELOG.md`. They are the source for how the agent works; what you recall may describe another version.

## Look up, then answer

1. Pick the page from the index. When none is obvious, `Grep` the question's key term across `${CLAUDE_PLUGIN_ROOT}/docs/`.
2. `Grep` the page for the term or its heading to find the line, then `Read` only that section with `offset` and `limit`. Several pages are too long to read whole, and `Grep` cuts a long table row short.
3. For what changed in a version, `Grep` `^## \[` in `CHANGELOG.md` for the version headings and read only the section asked about.
4. Answer the question that was asked, in the operator's language and in plain words, and name the page the answer came from by its title. Keep setting names and commands as written, and say "the agent" where the docs say "hermit".
5. When the docs do not cover the question, say so.

Current values and live state come from the skill that owns them (`/hermitd:hermit-settings`, `/hermitd:hermit-routines`, `/hermitd:hermit-doctor health`, `/hermitd:watch`). This skill explains what they mean.

## Index

| Page | Answers |
|---|---|
| `how-to-use.md` | Install, first setup, daily use, the browser |
| `owners-guide.md` | Short guide for the person who uses the agent day to day |
| `what-your-assistant-can-do.md` | Plain-language limits: what the agent may and may not do |
| `faq.md` | Common questions: cost, models, idle behaviour, memory, uninstall, moving machines, context clears |
| `config-reference.md` | Every `config.json` key: type, default and effect |
| `routine-authoring.md` | Scheduled routines: gates, model pins, interrupted and failed runs, the failure pause |
| `task-records.md` | Task records, confirmation, the briefs built from them |
| `always-on.md`, `always-on-ops.md` | Running unattended: tmux and Docker, watchdog, cost and context controls |
| `upgrading.md` | Updating the agent and its plugins, the typed management commands |
| `troubleshooting.md` | Symptoms and fixes |
| `channel-plugins.md`, `access-model.md`, `review-channel.md`, `community-discord.md` | Chat channels, who may talk and approve, the maintainer chat, community servers |
| `security.md`, `docker-security.md` | Permissions, trust model, container hardening |
| `artifacts.md`, `artifact-naming.md`, `artifacts-republish.md` | Published pages and the dashboard |
| `backup.md` | Backups and restore |
| `voice-notes.md`, `connector.md`, `remote-endpoint.md`, `external-control-surface.md`, `opentelemetry.md` | Voice, the connector, remote and external control, telemetry |
| `agent-evals.md` | Testing your own skills with `claude plugin eval` before shipping them |
| `build-your-agent.md`, `extension-contract.md`, `mods.md`, `package-for-a-lab.md`, `plugin-hermit-storage.md`, `frontmatter-contract.md`, `recommended-plugins.md`, `architecture.md`, `testing.md` | Building on hermitd: custom skills and plugins, mods, packaging for a lab, extension points and the stable public surface, storage, internals |
