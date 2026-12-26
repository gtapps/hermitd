---
name: capability-brainstorm
description: Brainstorms at most 2 capability ideas from memory, capabilities, recent artifacts and recent work, each gated by proposal-triage before becoming a proposal task. Runs on the capability-brainstorm routine and when the operator asks to brainstorm capabilities or ideate ("any capability ideas?").
---

Record notes only inside an open record's turn, using `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts note .hermit <id>` with the note on stdin. Otherwise skip record notes. Never edit a task file directly.

# Capability Brainstorm

## Kill criteria (read before running)

After ≥8 invocations, run:

```
bun ${CLAUDE_PLUGIN_ROOT}/scripts/proposal.ts metrics .hermit --source=capability-brainstorm
```

`status: "kill"` (survival < 25% or acceptance < 30%) → cut this skill rather than tune it; the signal-to-noise ratio isn't there. `insufficient_data` means under 8 triage verdicts so far; wait and re-check.

## 1. Gather capability signals (harness-context — read before dispatch)

These three sources require the main session's harness context and cannot be delegated:

- *Skills:* use the harness available-skills list loaded in your context — that is authoritative.
- *MCPs:* call `ListMcpResourcesTool` to enumerate currently online MCP tools.
- *Channels:* read `config.json` → `channels` keys.

## 2. Dispatch the eval runner

Before dispatch, gather a bounded digest of recent closed, cancelled and unconfirmed operator work (excluding agent-opened and duty records):

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/task-report.ts .hermit --recent --limit 60 | jq -c '[.rows[] | select((.requester // "") | (. != "agent" and (startswith("duty:") | not))) | {title, outcome, closed_reason, waiting_on, lessons}][:20]'
```

Pass the capability signals from Step 1 and that digest in the dispatch prompt. Dispatch `hermitd:skill-eval-runner` pointed at `${CLAUDE_PLUGIN_ROOT}/skills/capability-brainstorm/reference.md`. Include in the dispatch prompt:
- `plugin_root`: `${CLAUDE_PLUGIN_ROOT}` (resolved absolute path — the runner needs it for the sibling-scan, since `${CLAUDE_PLUGIN_ROOT}` is not substituted in `reference.md` content)
- `skills_list`: the harness available-skills list (one skill per line)
- `mcp_tools`: the `ListMcpResourcesTool` output
- `channels_keys`: the `channels` key list from config.json
- `recent_work`: the projected JSON array from the command above (pass `[]` and still dispatch when empty; if the command fails, pass `[]`, include the read error in a maintainer notice at step 4, and never pass raw error text)

The runner reads memory topic files and compiled artifacts alongside the passed capability signals and recent work in an isolated context, generates ≤2 ideas (applying the friction + grounding constraints), and returns the structured result.

**Eval runner return schema** — the runner's return value is a JSON object conforming to this block. The schema is byte-identical in `reference.md` (producer) and here (consumer); a contract test asserts this.

<!-- brainstorm-eval-schema:start -->
```json
{
  "ideas": [
    {
      "title": "<short idea title>",
      "description": "<one-line description>",
      "friction": "<one-sentence operator pain>",
      "grounding": ["<item 1>", "<item 2>"],
      "effort": "hours|days",
      "evidence_summary": "<one-paragraph friction + grounding for proposal-create>"
    }
  ],
  "discarded": ["<one-line discarded idea>"],
  "inputs_scanned": ["<title or path of each source scanned>"]
}
```
<!-- brainstorm-eval-schema:end -->

**Failure policy:** if the runner returns null or malformed JSON, treat as a zero-ideas result and proceed to Steps 3–5 with `ideas: []`, `discarded: []`, `inputs_scanned: []`, and note the failure in step 4's maintainer line as `0 ideas emitted (analysis-runner failed)`.

## 3. Create proposals (single-pass via `/hermitd:proposal-create`)

For each generated idea, invoke `/hermitd:proposal-create` once with:

```
Title: <short idea title>
Evidence Source: capability-brainstorm
Evidence: <one-paragraph summary: friction + grounding items>
```

Set the proposal task metadata:
- `source: auto-detected`
- `category: capability`
- `tags: [capability-brainstorm, ideation]`

`/hermitd:proposal-create` invokes `proposal-triage` internally. Parse its outcome:
- `CREATE: <title> — <task-id> (<handle>)`: proposal task opened, note its task id and handle.
- `SUPPRESS: <title> — <code>: <reason>`: record the suppression code. Don't retry.
- `DUPLICATE: <title> — <task-id>: <reason>`: record the existing task id. Don't create.

Do NOT invoke `proposal-triage` directly in this skill — `/hermitd:proposal-create` already does it.

## 4. Announce the outcome

Each created proposal is its own decision. Send it as its own `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-send.ts .hermit --notice` with `{"client":"<idea text>","decision":{"task":"<task-id>","generation":1}}` on stdin, one proposal per message. The script delivers it to whoever decides that proposal and counts the delivery. Write the idea text in the operator's configured language, with no task id:

```
🧠 Capability idea: **<short title>**
<one-line description>
Why: <one-sentence friction>
Effort: <hours|days>
Want me to go ahead?
```

Suppressed and duplicate ideas, and a run that created no proposal, are bookkeeping for whoever maintains the agent. Send them once as `{"maintainer":"<lines>"}`, one line per idea (`<short title>: suppressed, <code>` or `<short title>: duplicate of <task-id>`), or for a run with nothing created, `Capability brainstorm: 0 ideas emitted (<thin context | all suppressed | all duplicates>)`.

Follow [Operator Notification](../../prompts/resident.md#operator-notification) when no channel is enabled; the host keeps what a send could not deliver. When the operator asked for ideas, also answer the asking turn in one line that says the ideas went to whoever decides them, without repeating them.

## 5. Write compiled artifact (non-empty runs only)

If ≥1 proposal task was created (not suppressed/duplicate), write:

`.hermit/compiled/capability-brainstorm-YYYY-MM-DD-HHMM.md`

Frontmatter:
```yaml
---
title: Capability brainstorm — <ISO timestamp>
type: capability-brainstorm
created: <ISO timestamp with timezone>
tags: [capability-brainstorm, ideation]
audience: operator
source: <interactive when the operator asked; routine when the capability-brainstorm routine fired>
proposals_created: [T-..., ...]
---
```

Body (cover the substance, no filler sections):
- Ideas that passed generation and triage — one paragraph each.
- Discarded ideas — one line each (no grounding, no concrete friction).
- Triage verdicts for each emitted idea (CREATE / SUPPRESS — code / DUPLICATE:ID).
- Inputs scanned — titles/paths only, no content.

Do not tag `foundational` — this is a time-bounded ideation snapshot.

**Zero-emit runs:** skip the artifact entirely. Log one line to open record notes:
`capability-brainstorm: 0 ideas emitted (<reason>)`
