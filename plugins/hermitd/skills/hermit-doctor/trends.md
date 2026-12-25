# Hermit Doctor — Evolution Trends (`trends`)

Synthesize a coherent evolution report: cost trend and source split, proposal velocity, active routines and watches, top things produced last month, and what grew organically since hatch.

## Step 0 — Channel reply

If this mode was invoked from a channel-arrived message (the inbound prompt contains a `<channel source="...">` tag), reply via that channel's reply tool. Otherwise emit to conversation.

## Step 1 — Dispatch the eval runner

Dispatch `hermitd:skill-eval-runner` pointed at `skills/hermit-doctor/trends-reference.md` under `plugin-root` (from `SKILL.md` Commands). The runner reads the weekly review files, proposal metrics, config, session reports, and INSTRUCTIONS.md — and runs `proposal.ts metrics` and `cost-report.ts reflect` — in an isolated context, then returns the assembled evolution report. This keeps those heavy reads off this session's inherited context.

Copy the `cost-report-reflect`, `proposal-metrics`, and `routines-health` entries from `SKILL.md` Commands verbatim into the dispatch prompt (already absolute); the runner uses them with the reference's arguments. Also pass `plugin_root` (from `SKILL.md` Commands) for template/skill files, because the runner reads `trends-reference.md` as file content without harness substitution.

**Eval runner return schema** — the runner's return value is a JSON object conforming to this block. The schema is byte-identical in `trends-reference.md` (producer) and here (consumer); a contract test asserts this.

<!-- doctor-trends-eval-schema:start -->
```json
{
  "report": "<assembled ≤1500-char report, section structure above>"
}
```
<!-- doctor-trends-eval-schema:end -->

**Failure policy:** if the runner returns null or malformed JSON, fail-open — deliver a one-line "hermit-doctor trends: snapshot unavailable (analysis-runner failed)" via the Step 0 target and stop.

## Step 2 — Deliver

Deliver the runner's `report` verbatim (≤1500 chars) via the Step 0 target. The runner already omits empty sections; do not re-synthesize. For reference, the report uses this section structure:

```
### Cost
- Trend (weekly): $A → $B → $C → $X (Δ +/-N%)
- Last 30d: $X.XX total — scheduled (routines/heartbeat): $Y (N%), interactive: $Z (N%)

### Proposal velocity
- Median resolution: Nd (N proposals, last 30d)
[acceptance-by-source table, rows n>0 only; note triggered kill gates]

### Routines & watches
- heartbeat: every X
- <routine-id>: <cron> · fired N× in last 30d
- watch <monitor-id>: active

### Top-3 produced (inferred)
- <one-line description>
(inferred — no operator-used signal exists)

### Grown since hatch (approximated)
- INSTRUCTIONS.md: <sections added, or "no additions vs template">
- Skills: <project-local skill names, or "none">
(approximated — no hatch baseline stored)
```
