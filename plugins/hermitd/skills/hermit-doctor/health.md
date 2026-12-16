# Hermit Doctor — Health Snapshot (`health`)

Synthesize a compact "state of the hermit" snapshot in two halves: infrastructure (active alerts, pending decisions and proposals, routine engagement, knowledge state, channel readiness) and analysis (fragile zones, stale approved proposals, recent learnings).

## Step 0 — Channel reply

If this mode was invoked from a channel-arrived message (the inbound prompt contains a `<channel source="...">` tag), reply via that channel's reply tool. Otherwise emit to conversation.

## Step 1 — Collect snapshot

Run the read-only snapshot script once:

```bash
.hermit/bin/hermitd-run health-snapshot .hermit
```

Add `--lint` only when the operator explicitly asked to check or lint knowledge ("check knowledge", "lint knowledge", "knowledge health"):

```bash
.hermit/bin/hermitd-run health-snapshot .hermit --lint
```

The script prints one JSON object with top-level keys `alerts`, `tasks`, `routines`, `knowledge`, `channels`, `recent`, and `dispatch`. It writes nothing. Do not read state files or settings directly for this mode.

## Step 2 — Inline or runner dispatch

Check `dispatch` in the Step 1 JSON (if you are already running inside `hermitd:skill-eval-runner`, skip this dispatch step, assemble the report from Step 1's JSON, and return only the JSON object below):

- When `dispatch.model` is `null`: assemble the report in this session directly from the Step 1 JSON and deliver it via Step 0.
- When `dispatch.model` is a string: dispatch `hermitd:skill-eval-runner` once via the Agent tool. Pass `model` as that string; pass `effort` from `dispatch.effort` when it is a string, or omit `effort` when `dispatch.effort` is `null`. Point the runner at `skills/hermit-doctor/health.md` under `plugin-root` (from `SKILL.md` Commands) and tell it whether `--lint` was requested. The runner executes `.hermit/bin/hermitd-run health-snapshot .hermit` (with `--lint` if requested) itself and returns a single JSON object matching the schema below, with no prose:

<!-- doctor-health-eval-schema:start -->
```json
{
  "report": "<assembled <=1500-char report>"
}
```
<!-- doctor-health-eval-schema:end -->

Deliver the runner's `report` verbatim via Step 0. If the runner returns null or malformed JSON, fall back to assembling the report from your Step 1 JSON.

## Analysis

- **Alerts (`alerts`):** Use `active_count`, `oldest_active` (`text`, `age_days`, `age_hours`), `suppressed_count`, and `oldest_suppressed` (`text`, `age_days`, `age_hours`). If `status` is not `ok`, report that alert state is unavailable. If `active_count` is 0, say "No active alerts" (still include `suppressed_count` when non-zero; omit the suppressed clause when 0).
- **Proposal queue (`tasks`):** Report `open_total` open tasks, `pending_decisions` (`count`, `longest_wait_hours`, `longest_wait_days`), and `proposals` (`waiting_count` waiting for an answer, `approved_open_count` approved and still open). If all counts are zero: "Queue empty."
- **Routine engagement (`routines`):** List each entry in `items` (`id`, `schedule`, `enabled`, `last_run`, `fire_count`, `skip_reason`). For the reflect routine, append counter info from `reflect` (`total_runs`, `empty_runs`, `proposals_created`, `since`, `last_reflection`):
  - If `reflect.status` is not `ok`: omit the counter clause.
  - If `total_runs` is 0: show `no runs yet (since YYYY-MM-DD)` using `since`.
  - Otherwise: `N runs, N empty | output: N proposals | since YYYY-MM-DD`; omit `| output: ...` if `proposals_created` is 0.
- **Knowledge (`knowledge`):** Report `counts` (`raw`, `compiled`, `archived`). Omit if all three are zero or `counts` is null. When `--lint` was passed and `findings` is non-empty, list each finding type (`file`, `age`, `detail`) beneath the counts with its suggested fix from the table below:

| type | Fix |
|---|---|
| `stale` | None needed: the next weekly review archives stale raw files. |
| `unreferenced` | Possibly unreferenced: verify before any cleanup. |
| `oversized` | Compact or split it to fit the compiled budget. |
| `topic_missing_updated` | Topic pages are update-in-place: set `updated` whenever new findings merge in. |
| `missing_type` | Add a `type` field to the frontmatter so it groups properly at session start. |
| `undeclared_type` | Declare the type in `knowledge-schema.md`, or remove the unused type value. |
| `schema_empty` | Add type declarations to `knowledge-schema.md` under `## Work Products` and `## Raw Captures`. |
| `schema_missing` | Create `knowledge-schema.md`: run `/hatch` or copy the plugin's `state-templates/knowledge-schema.md.template`. |

- **Channel availability (`channels`):** For each entry in `items` (`name`, `ready`), report "ready" when `ready` is true or "not yet paired" when false. If `items` is empty: "No channels configured — type /hermitd:channel-setup in a terminal or the Claude app."
- **Fragile zones (`recent`):** From `items` (`title`, `outcome`, `waiting_reason`), identify repeated themes in cancelled outcomes and open waiting reasons. Surface the top two or three themes; unconfirmed is not completed. If none recur: "No fragile zones detected."
- **Stale proposals (`tasks`):** From `proposals.oldest_approved` (`id`, `title`, `days_open`), list up to 3 approved proposals still open. If empty: "No accepted proposals awaiting resolution."
- **Recent learnings (`recent`):** From `items[].lessons`, surface the top 3 lessons. If none: "No recent learnings yet."

## Output

Reply in <=1500 chars. Report only what the snapshot shows, plus the lint fixes from the table above; add no causes, fixes or notes of your own. Use this section order:

```
### Alerts
- N active (oldest: [text] Xd ago), M suppressed (oldest Xd ago)

### Proposal queue
- N open tasks, N pending decisions (longest wait Xh), N proposals waiting, N approved open

### Routine engagement
- [id]: enabled, schedule [cron], [last run / fires / skip reason]
- [id]: disabled

### Knowledge
- N raw, N compiled, N archived

### Channel availability
- [name]: ready [or "not yet paired"]

### Fragile zones
- [theme]: [one-line reason]

### Stale proposals
- T-...: [title] (accepted N days ago)

### Recent learnings
- [lesson]
```

Omit sections that have no data rather than showing a heading with an empty body. Keep each bullet to one line. If the assembled report would exceed 1500 chars, keep Alerts, Proposal queue, and Fragile zones in full and truncate longer lists (Routine engagement, Recent learnings) to their top 2 entries.
