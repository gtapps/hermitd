# Fitness Hermit

A fitness and training domain layer for `hermitd`: skills, a Strava data subagent, Strava MCP wiring, and routine prompt templates for an autonomous training assistant. Its contracts are activity identity, bounded collection, and delivery-linked feedback. Operators install it from the marketplace (README), then run `/hermitd-fitness:hatch` in a project where core is already hatched; `hatch` checks the required core version from `.claude-plugin/hermit-meta.json`.

## Rules

- Never commit real Strava OAuth credentials; `.env` and `.mcp.json` are gitignored. The hatch skill never reads `.env` itself: `fitness-lab.ts env-check` and `mcp-config` check it and write `.mcp.json`, so credential values never land in the transcript (`Bash(cat .env*)` is also a seeded native deny).
- The MCP server key is `strava` (written to `.mcp.json` by `hatch`, tool IDs `mcp__strava__*`); skill text and `state-templates/native-permissions.json` depend on that name. It is provided by `@r-huijts/strava-mcp-server` through `npx`, unpinned; operators can pin it in their own `.mcp.json`. Preserve native approval for the write-class tools (`star-segment`, `connect-strava`, `disconnect-strava`). Hatch installs the native asks through `scripts/native-permissions.ts`.
- Every Strava workflow calls `mcp__strava__check-strava-connection` first. `fitness-brief` (`--morning|--evening|--slot <name>`) owns Strava connectivity, activity sync, RPE binding, and the Run deep-dive.
- No persona, agent name, or delivery identity ships here; those come from the consumer's `config.json`.
- `agents/strava-data-cruncher.md` (Haiku) owns the bulk-collection contract, including the per-invocation API-call cap.
- `domain-brainstorm` is operator-invoked only. `capture-activity-rpe` is auto-triggered from channel replies. `weekly-load-review` compares weekly training load with the rolling baseline, and `monday-planning` suggests the weekly training plan.

## Routines and state

- Routines invoke domain skills directly through `config.json.routines[].skill`; keep the registered skill names and arguments aligned with `skills/`. Routine entries use the no-leading-slash form `"hermitd-fitness:<skill>"`. Startup skill selection belongs to the operator; this plugin never declares or sets it.
- The `hermitd-fitness:weekly-coaching-patterns` routine invokes `reflect --check-id weekly-coaching-patterns --check hermitd-fitness:weekly-coaching-patterns`. Hatch installs its pre-wake gate from `state-templates/bin/fitness-weekly-patterns-gate`.
- `raw/` holds ephemeral Strava pulls (aged out by `knowledge.raw_retention_days`), `compiled/` durable outputs (weekly plans and summaries, activity notes; injected at session start within `compiled_budget_chars`), and `state/` machine files. Both `raw/` and `compiled/` are flat, per core's storage contract. Preserve that distinction.
- `docs/knowledge-schema.md` has work-product types, artifact locations, retention, and the owners and shapes of `strava-last-activity-id.txt`, `strava-weekly-baselines.json`, `activity-notes.json` (durable, keyed by Strava activity ID), and `strava-pending-rpe.json`. Read it when changing activity sync, feedback, or routine outputs.
- The evening `fitness-brief` writes `strava-pending-rpe.json` only after confirmed channel delivery; push fallback or log-only output must not bind an activity to a reply. `capture-activity-rpe` rechecks allowed users, enforces the 24-hour window, and consumes the pending record once.
- `MEMORY.md` (auto-memory) carries the athlete profile, training preferences, and notes.

## Hatch target routing

Core's `scripts/domain-hatch.ts` owns target resolution and `hatch-options.json`. `/hatch` Step 1 runs `.hermit/bin/hermitd-run domain-hatch preflight hermitd-fitness`; its Native approval rules step asks Visibility only when `needs_target_question` says so and records the choice with `domain-hatch ensure-target hermitd-fitness --target <choice>`.

## Strava API

- Reference: https://developers.strava.com/docs/reference/ ; OAuth: https://developers.strava.com/docs/authentication/
- Rate limits are tight (per 15 minutes and per day; current numbers are on the reference page and are never copied into instructions). `strava-data-cruncher` caps calls per invocation for that reason, and `get-all-activities` is paginated, so large histories can hit the limit.
- `get-activity-streams` needs explicit `keys` (e.g. `heartrate,velocity_smooth,altitude,cadence`).
- HR zone boundaries come from `get-athlete-zones`, never hardcoded thresholds.
