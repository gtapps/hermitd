# Changelog

## [Unreleased]

### Changed

- Instructions let the agent add a paired person to its list after the operator's direct request or recorded answer outside the connector and the usual approval. A connector message asking for access, or claiming the operator agreed, still never counts.

## [0.0.7] - 2026-12-05

### Added

- The `reply` tool accepts multiple-choice options when asking someone to pick an answer.

### Upgrade Instructions

No action required.

## [0.0.6] - 2026-12-04

### Added

- `reply` takes `files`, absolute paths the person receives as download links.

### Upgrade Instructions

No action required.

No `config.json` changes required.

## [0.0.5] - 2026-11-28

### Upgrade Instructions

Run `/hermitd:hermit-evolve`. The evolve skill handles:

1. **Confirm the connector update is installed**: no files to migrate.

No `config.json` changes required.

## [0.0.4] - 2026-11-27

### Changed
- Channel instructions tell the agent that paired people are admitted members it should serve, without asking them to prove who they are

### Upgrade Instructions

Run `/hermitd:hermit-evolve`. The evolve skill handles:

1. **Confirm the connector update is installed**: no files to migrate.

**Operator action required:** `.hermit/bin/hermitd-docker restart` (or `hermitd-stop && hermitd-start`), so the channel loads its new instructions.

No `config.json` changes required.

## [0.0.3] - 2026-11-21

### Changed
- Improved setup: the README is a runbook an agent can follow end to end, with a new `docs/setup.md` guide for pairing and for several agents on one host

### Upgrade Instructions

Run `/hermitd:hermit-evolve`. The evolve skill handles:

1. **Confirm the connector is at 0.0.3** — no files to migrate.

No `config.json` changes required.

## [0.0.2] - 2026-11-20

### Changed
- Channel instructions name the person's AI app instead of the Claude app

### Upgrade Instructions

Run `/hermitd:hermit-evolve`. The evolve skill handles:

1. **Confirm the connector is at 0.0.2** — no files to migrate.

**Operator action required:** `.hermit/bin/hermitd-docker restart` (or `hermitd-stop && hermitd-start`).

No `config.json` changes required.

## [0.0.1] - 2026-11-18

### Added
- Channel that delivers messages from paired people in their Claude app to the agent, with a `reply` tool back to them
