# Heartbeat — Evaluation Reference

This file is the instruction spec for the isolated-context subagent dispatched by SKILL.md `run` step 5.
The subagent reads only files (no inherited session context) and returns **judgment only** — which items
are currently firing, and a human-readable label for each. All bookkeeping (dedup, suppression,
resolution, the daily digest, monitoring lines, operator notifications, `last_clean_eval_at`, and
`heartbeat_result`) is derived deterministically by `heartbeat.ts alert-state` from the returned firing set —
the subagent never authors any of it.
`heartbeat_result` is `ok`, `alert`, or `indeterminate` (this return was rejected — nothing written).

This file is read only on the EVALUATE path, once the precheck determines a full LLM tick is warranted.

## Evaluation Steps

**1. Read inputs**
- `.hermit/HEARTBEAT.md` — the checklist items
- The tick's local date (`today`), used for distinct-day self-evaluation counts

**2. Per-item evaluation.** For each item in HEARTBEAT.md:
- **Default proposals item** (text references `proposals/` and `status: proposed`): skip it entirely.
  `heartbeat.ts alert-state` derives its live state directly from `proposals/` frontmatter every tick,
  independent of anything returned here — there is nothing for you to evaluate or report.
- **Credential items** (the dispatch passes `credential_check`): the tick already probed every credential
  the agent declares (its own sign-in and the tokens its plugins declare), so use that verdict, and
  `detail` for the `text`, for any item about those credentials. Do not read `state/doctor-report.json`
  for credential state. With no item about those credentials, the verdict produces nothing. Anything else that expires, such as a certificate file or a domain, is a custom
  item judged from its own data.
- **Custom items** (disk thresholds, SQL checks, file patterns, etc.): apply LLM judgment using
  available project files and context needed to evaluate the condition. Return `item` per
  the taxonomy table below.
- Collect all firing items with a short human-readable `text` label for each — see
  § Firing Item Text below for the required style. Items with no matching condition produce nothing.

**3. Return JSON** — see § Return Schema below for the required fields and exact format.

## Semantic Key Taxonomy

Produce one firing entry per true item:

| Situation | Return |
|-----------|--------|
| Checklist item | `item`: the HEARTBEAT.md line, verbatim. `checklist:<…>` is owned by the writer, not the model. |
| Waiting timeout | `key`: `waiting-timeout` |
| Finding with no checklist line | `item`: a short name for the condition alone, with no trust token, no end condition and no values that change between ticks. Fallback only. |

The script builds every other key from `item`, so give the same condition the same `item` on every tick.

Pending decisions are never `firing` items. They come from task records and use the confirmed-delivery budget, separately from generic alert suppression and digest. Read `decision-refresh.md` for sends; the script owns counting.

## Firing Item Text

Each firing item's `text` is a channel-voice one-liner: plain language, the concrete condition first, no
internal IDs (no `T-...`, no session IDs, no file paths unless the item itself is about a file). It is
used for a brand-new or newly-suppressed alert in the
operator notification — write it for that audience, not as a debug note to yourself.

## Return Schema

Return exactly this JSON object — no prose, no markdown fences:

`{"firing": [{"item": "<HEARTBEAT.md line, verbatim, or the short name>", "text": "<channel-voice one-liner>"} or {"key": "waiting-timeout", "text": "<channel-voice one-liner>"}, ...]}`

`firing` is required and is `[]` when nothing is currently true — this is the normal "clean tick"
case; do not omit the key or return anything else in its place. Any other key you add is ignored,
except `refresh` when the dispatch also names `decision-refresh.md`.

**Report only; any fix is the main session's.**
