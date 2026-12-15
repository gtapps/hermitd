---
name: hatch
description: >-
  One-time setup for hermit-scribe: verifies the core version floor and registers the plugin version. Run once per project.
disable-model-invocation: true
---

# Activate hermit-scribe

Hatch checks the core prerequisite and registers the plugin version. There are no routines, channels, or seeded permission rules; the plugin's `publish-gate` hook enforces operator-turn publishing.

## Plan

### 1. Check prerequisites

Check if `.hermit/` exists in the current project.

- Missing: ask the operator (`AskUserQuestion`) "Core hermit isn't set up yet. Run `/hermitd:hatch` now?" with options `Yes — run now` / `No — I'll do it later`. If yes, invoke `/hermitd:hatch` via the Skill tool and stop. If no, stop.
- Present: proceed.

### 1.5. Verify core compatibility

Run `.hermit/bin/hermitd-run domain-hatch preflight hermitd-scribe`. If it prints `error`, tell the operator in plain words what its token means, then stop. If `action` is `bootstrap_core`, `upgrade_core_package` or `upgrade_core_applied`, tell the operator to run the `next_steps` commands in order, then stop. An older core prints the dashed form of these with a `remedy` instead: relay `remedy` and stop.

### 2. Stamp version

Write `_hermit_versions["hermitd-scribe"]` into `.hermit/config.json` with the current plugin version. Registering here also makes `hermit-scribe` a resolvable Conventional-Commits scope for `file-issue.ts classify` (which reads `_hermit_versions`).

### 3. Final report

Print: "hermit-scribe active. Issue filing goes through `/hermitd-scribe:hermit-scribe`, always with a sanitized preview and explicit operator confirmation before posting."
