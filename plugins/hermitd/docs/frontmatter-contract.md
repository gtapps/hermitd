# Frontmatter Conventions

Knowledge artifacts in `.hermit/raw/` and `.hermit/compiled/` require YAML frontmatter. Other hermit records use frontmatter only when their owning writer specifies it; files in the operator's project follow that project's conventions. Task-worker reports are plain message bodies with no frontmatter.

For a knowledge file, combine the common fields below with the [per-type requirements](#per-type-required-fields). These conventions support search and tooling. No validator enforces them. For [task decisions](#task-decisions), use the [task writer](task-records.md#record-and-cli).

## Core field rules (knowledge artifacts and writer-defined records)

| Field | Required | Notes |
|---|---|---|
| `title` | Yes | Human-readable name |
| `created` | Yes | ISO 8601 with timezone offset: `2026-04-08T14:20:00+01:00`. No bare dates. |
| `tags` | Yes | Array of lowercase strings. Reuse existing vocabulary; 1–2 per document. |
| `type` | For `compiled/` and `raw/` | Discriminator — startup injection groups `compiled/` by `type`, newest wins. |
| `audience` | For `compiled/` | `shared` (every chat), `<key>:<chat_id>` (that chat) or `operator` ([who finds those](access-model.md#who-finds-operator-pages)). Missing or invalid counts as `operator`: searches from limited chats and a client's dashboard skip the page. Read by `search.ts --chat`, startup injection, the dashboard and the weekly summary. |
| `source` | If applicable | `session` \| `interactive` \| `routine` \| `manual` |
| `task` | Inside an open task record turn | `T-...` format; omit otherwise |

Field names: lowercase with underscores. Flat only — no nested objects. Use `null` for absent lifecycle fields (e.g., `resolved_date: null`).

## Per-type required fields



**Weekly review** (`compiled/review-weekly-YYYY-Www.md`): `type: review`, `audience: operator`, `title`, `created`, `tags`, `generated: true`, `week`, `tasks_count`, `proposals_created`, `proposals_accepted`, `proposals_resolved`, `total_cost_usd`, `total_tokens`, `avg_task_cost_usd`, `avg_task_tokens`

**Knowledge artifact** (`raw/` or `compiled/`): `title`, `created`, `type`, `tags`. Add `task: T-...` inside an open record's turn; omit it otherwise. `foundational` tag keeps compiled artifacts injected at every session start regardless of age. Optional `injection_stub`; when set on a `compiled/` artifact, startup injection emits this verbatim string in place of the (truncated) body, and `knowledge-lint` no longer flags the artifact as oversized. Intended for large foundational artifacts where a short pointer ("read compiled/X.md for detail") beats a mid-sentence slice. Keep it short (under the per-type budget) and avoid any `#` preceded by whitespace (the frontmatter parser strips `\s+#...` as an inline comment).

**Procedure brief** (`compiled/procedure-brief-<slug>-<YYYY-MM-DD>.md`): `type: procedure-brief`, `title`, `created` (ISO+tz), `tags: [procedure-capture]`, `source: session`, `session` (task id), `related_sessions` (array of task ids), `proposed_skill_name`, optional `proposed_routine` (object: `id`, `schedule`, `skill`) and optional `proposed_agent_name`. Legacy reflect audit format; reflect no longer creates these briefs. Routine/agent proposals may still cite existing briefs. Carries the recurring steps, evidence sessions, and proposed skill name + triggers in the body. Not tagged `foundational`; it is a transient audit record, not a domain output meant for startup injection. The installed skill at `.claude/skills/<name>/SKILL.md` is the live procedure; the brief is the audit trail.

Full per-field schemas are embedded in the scripts and agents that produce each type (`proposal-create`, `scripts/weekly-review.ts`). Those are authoritative.

## Task decisions

Task records accept nullable `kind`, `decision`, `approved_rev`, `approved_by`, `source`, `category` and proposal `tags`. `kind` is `proposal` or null. New proposal tags are a JSON-string array; old task tag arrays still load. `decision` is a JSON string with `purpose` (`consent`, `input`, `result`), `authority` (`admin`, `requester`, `chat`), positive `generation`, optional string-array `options` and string `resume`. Whole-quoted JSON scalars preserve quotes and backslashes in labels. Old records default missing nullable fields to null. Proposal records leave `approver` null; authority belongs to the decision.
