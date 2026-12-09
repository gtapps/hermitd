Record notes only inside an open record's turn, using `task-note` (Commands) with arguments `<id>` with the note on stdin. Otherwise skip record notes. Never edit a task file directly.

# Reflect — Branch Procedures

Contents: Scheduled checks; `skill-preference:*` routing; Candidate processing; Config.

Main-session procedures for reflect branches that fire rarely. `SKILL.md` names the section to read at each branch point — read that section and follow it exactly; each section is self-contained. (This file is for the main session. The eval-runner subagent's spec is `reference.md` — do not dispatch this file to it.)

## Scheduled checks

Invoked from SKILL.md § Single-check mode. Evaluate exactly one supplied skill, then stop.

1. **Validate.** Require `--check-id <id> --check <cmd…>`, with a nonempty id and command. Everything after `--check` is the command verbatim, including arguments; do not parse shell quoting. If either flag or its value is missing, record one run note `[HH:MM] reflect (check): invalid-invocation; expected --check-id <id> --check <cmd…>` and stop without invoking a skill.
2. **Invoke.** Invoke exactly `<cmd…>` via the `Skill` tool once. Availability is decided only by the harness's available-skills list; do not probe the filesystem. Skill absent or rejected as unknown → `unavailable`; errors or times out → `error`; completes → evaluate its findings.
3. **Evaluate.** Actionable improvement found → `actionable`; context improvement (such as a CLAUDE.md fix) → `contextual`; nothing found → `empty`. Do not apply findings directly before the gates.
4. **Gate findings.** For `actionable` or `contextual`, build one candidate:
   ```
   Candidate: <title derived from finding>
   Tier: <classify under Candidate processing>
   Evidence Source: scheduled-check/<id>
   Evidence: <one-paragraph summary>
   Sessions: none
   ```
   The check's own run is the evidence, so the candidate skips Evidence Validation and goes straight to the Proposal triage gate (`hermitd:proposal-triage`, a batch of one; pass `--caller scheduled-checks --evidence-source scheduled-check` to the `gate` verb). Obtain this run's `Anchor:` line as described in § Candidate processing and paste it as the first line of the dispatch. On triage `create`, call `/hermitd:proposal-create` with its `Triage-Verdict:` so the verdict is not judged twice. A `suppress` or `duplicate` status drops the candidate. A `gate_failed` status fails closed per § Gate failure handling: do not queue, create, or apply anything. For `empty`, `unavailable`, or `error`, no candidate or proposal is produced.
5. **Task note (when a record is open).** Append exactly one line to the open task record through `task.ts note`: `[HH:MM] reflect (check): <id>: <classification>; outcome: <none|dropped|gate-failed|proposal-created>`. Then stop. Routine scheduling owns future invocations; this mode does not read or write per-check scheduling state.

## `skill-preference:*` routing

Invoked from SKILL.md step 3b when a graduated pattern's label matches `skill-preference:<name>`, and from § Candidate processing for a runner `procedure_candidates` entry carrying `evidence_source: "settled-memory"`. On the ledger path only rows with source `skill-preference` reach this section — they are **pending placements**: operator settlements ("from now on, always X") recorded when no editable owning skill existed or the in-conversation edit failed. (`skill-preference-applied` rows are telemetry of settlements already applied and are excluded at step 3b.) `<name>` is the owning skill's canonical bare name when one exists, otherwise the settled output's slug.

**Resolution check (ledger path only, before anything else):** if the pattern also carries a `skill-preference-applied` row whose `ts` is newer than the newest remaining `skill-preference` row, the settlement has since been placed — drop the candidate and stop. Nothing retracts a pending row, and `prune-observations` keeps a pattern's whole history alive as long as any row in it is fresh, so without this check a resolved placement re-proposes on every reflect run (triage's consolidation exception means the gate will not suppress it either).

Recover the settled content from the pointer memory: read the operator's MEMORY.md index and the topic file whose title or body matches `<name>`. Derive the candidate title from that memory topic filename — a pending row and a sweep-emitted candidate for the same settlement then dedup by title-slug in § Candidate processing. Branch:

- **A skill named `<name>` exists** — `.claude/skills/<name>/SKILL.md` is present, or the harness's available-skills list carries a **namespaced** entry `<plugin>:<name>` (a bare `<name>` entry with no file is a user-scope or bundled skill, which the shared apply procedure's gate rejects as `stale-paths`, so it does not satisfy this branch): `## Skill Improvement` candidate naming `<name>` and the settled content recovered from the memory, no anchor line. Carries `Artifact: state/observations.jsonl`. Do not test whether the skill is operator-editable or plugin-shipped: an override does not shadow the plugin skill it overrides, both surface in the list, and the shared apply procedure resolves the class once at accept against the filesystem and list as they are then.
- **No skill covers the output** (list readable, no file at that name, and no namespaced `<plugin>:<name>` entry — a bare `<name>` entry with no file lands here too: it is a user-scope or bundled skill this hermit cannot edit or own the settlement in): extend an adjacent owning skill as a `## Skill Improvement` candidate when one exists. Otherwise preserve the settled content in memory; do not propose a plain skill. Close-time learning owns reusable procedure creation.
- **Neither is established** — no file, and the available-skills list is not in context (after a compaction no `skill_listing` is re-injected, so its absence is unknown, not empty): plain improvement candidate naming `<name>` and the settled content, asserting neither that a skill owns the output nor that none does, and noting that re-running reflect with the list in context settles it. Carries `Artifact: state/observations.jsonl`. Never a `## Skill Improvement` here: on a `<name>` that is an output slug rather than a skill, that marker would reach accept as an authoring instruction and create a skill at that name, bypassing the Preference ladder's extend-before-create rule.

All branches proceed via § Candidate processing.

## Candidate processing

Invoked from SKILL.md (quick mode and scheduled reflect) whenever ≥1 candidate exists. The Three-Condition Rule, evidence integrity rule, gate sequence, consent-first routing below are normative.

**Pin the root.** Once per reflect run, before any judge, triage, or eval-runner dispatch. If this run already has the `Anchor:` line, reuse it. Otherwise:
Run `proposal-anchor` (Commands).
It prints `{"root","memory_dir"}` and refreshes the proposal digest triage reads. Compose `Anchor: root=<root> memory_dir=<memory_dir>` from them and paste that line as the first line of every subsequent judge, triage, scheduled-checks gate, and eval-runner dispatch this run. On an `{"error"}` there is no anchor: do not dispatch, rerun with the absolute state dir the error names in place of `.hermit`.

### Three-Condition Rule

Only create a proposal if all three are true:
1. **Repeated pattern** — source-aware recurrence:
   - `Evidence Source: current-session`: one task record may demonstrate a small and reversible change; that label describes evidence, never permission to apply.
   - Archived-session evidence needs recurrence across records, or a verified machine-written artifact at the `graduation_min_sessions` threshold.
   - Efficiency/cost-class evidence measured ≥2 times in a machine-written state file may establish recurrence through the verified Artifact path.
   - External-content candidates retain their provenance and always require admin consent.

2. **Meaningful consequence** — something goes wrong without fixing it
3. **Operator-actionable change** — something the operator can concretely approve

If any of the three cannot be stated concretely, do not create the proposal. Sub-threshold observations (interesting but failing the rule) go to the observations ledger (see § Outcomes) so they can graduate on later recurrence.

**Recurring operator requests (idle broadening):** a manual request repeating on a schedule (e.g. "operator asked for dependency check 3 of last 4 Mondays") becomes a proposal with `Type: routine` and a `## Config` block containing the routine JSON:
```markdown
## Config
{"id":"weekly-deps","schedule":"0 9 * * 1","skill":"hermitd:task list","enabled":true}
```
When accepted via the shared apply procedure, this JSON is parsed and added to `config.json` routines automatically.

### Learning-shape check

For candidates that would change skill or memory text, run these checks in order and stop at the first that decides. For a `skill-preference` settlement, apply only Already covered.

1. **Mechanism:** If a check or other enforcer could prevent the failure, propose that enforcer and name the failure it would have stopped; keep the procedure step. An enforcer that widens authority explicitly names that impact in its proposal.
2. **Missed trigger:** Only for a project skill whose `.claude/skills/<name>/SKILL.md` exists, and only when the available-skills list is in context: if a record shows the work was done by hand while the skill was installed and listed, and no invocation control (`disable-model-invocation`, `paths`) explains it, the likely fix is its description. Otherwise name the actual cause. Skip this check when the list is not in context; other skills keep their usual route.
3. **Already covered:** Read `.claude/skills/<name>/SKILL.md` only if it exists. Clear guidance means no candidate; buried or vague guidance calls for rewording or moving it in place, never a second copy. A skill without that file keeps its usual route.
4. **Decision change:** For a candidate citing task records, name the record where the change would have led to a different action; if none supports that, do not propose it.

### Evidence integrity rule (applies before calling reflection-judge)

For any candidate with `Evidence Source: current-session`, reflect must **not** add or rewrite evidence-bearing lines in the Progress or Lessons of the open task record before `reflection-judge` runs. The judge validates against pre-existing session content; injecting the pattern text immediately before the judge reads it would make the system self-certifying.

**Exempt** (always allowed, any time): the mandatory run note and housekeeping notes that do not describe the candidate's pattern (e.g. skipped-scheduled-check lines, resolved-proposal notes; applying `resolution_actions` from the eval runner is housekeeping).

If the pattern is only visible to reflect via inference (cost log, token counters, timing), the candidate is not eligible for `Evidence Source: current-session` prose evidence in that run; reflect must never write the pattern into the open task record to certify itself. Two paths exist instead:
- **Artifact-cited (efficiency/cost-class only):** when a machine-written state file already contains the measurement, raise the candidate immediately with `Sessions: none` plus an `Artifact:` line citing the file and the value — the judge verifies the artifact directly (judge §0.5/§1.4) instead of suppressing `no-sessions`.
- **No qualifying artifact:** keep it sub-threshold — append it to the observations ledger and let it graduate by recurrence (SKILL.md step 3b).

Reflect-generated inferences **never** use recurrence-skipping Evidence Sources (`scheduled-check/*`, which only § Scheduled checks emits, or `operator-request`). **One sanctioned exception:** eval-runner ownership-signal candidates carry `Evidence Source: settled-memory`, which skips recurrence, but the judge accepts only after verifying the quoted endpoint line exists in the cited memory file (judge § settled-memory quote check).

### Evidence Validation

Before acting on any proposal candidate, validate its evidence. Collect **all** candidates first, including `routine_candidates` and `procedure_candidates` from the eval runner alongside think-hard candidates, and dedup by title-slug (verdicts are matched by title; duplicates would produce ambiguous routing). Then gate them in this order, each gate once per run:

1. **Ledger gate** for ledger-graduated candidates (built in SKILL.md step 3b from a `graduate` entry, `skill-preference:*` placements on the ledger path included). They never reach the judge. A runner `settled-memory` candidate is not one of them, even when § `skill-preference:*` routing gave it an `Artifact: state/observations.jsonl` line: it goes to the judge.
2. **Triage** for every candidate still standing, ledger-accepted and the rest together, in one batch (§ Proposal triage gate).
3. **Judge** for every candidate triage returned `create` for that did not come through the ledger gate (record, artifact, anomaly and `settled-memory` candidates alike), in a **single** `hermitd:reflection-judge` invocation. A single candidate is still passed as a batch of one. When triage leaves none, do not dispatch the judge.
4. **`/hermitd:proposal-create`** for each candidate that cleared its gates, with its triage line as `Triage-Verdict:`.

**Ledger gate.** For each ledger-graduated candidate, run `proposal-gate` (Commands) with arguments `--gate ledger --caller reflect` and the following stdin payload, the pattern copied verbatim from the `graduate` entry:
```text
Title: <title>
Pattern: <pattern>
```
It accepts a pattern that still graduates and suppresses one that does not with `no-evidence`. An `accept` goes on to triage (step 2); route `suppress` and `gate_failed` like a judge verdict below.

Pass the judge its candidates as a sequence of blocks separated by a blank line:
```
Anchor: root=<absolute hermit root> memory_dir=<absolute auto-memory dir>
Candidate: <title>
Evidence Source: archived-session | current-session | settled-memory
Evidence Origin: own-work | external-content
Evidence: <summary>
Sessions: <T-001, T-002, ...> (or "none")
Artifact: <machine-written state file> — <cited value/pattern>   (optional)
```

`Artifact:` is optional. For the judge a valid artifact is a **machine-written state file** only (`.claude/cost-log.jsonl`, `state/proposal-metrics.jsonl`); task records and `compiled/` prose are never artifacts.

`Evidence Source:` defaults to `archived-session` if omitted. Tier-1 candidates with evidence in a record this session worked use `current-session` with that record's task ID. Efficiency/cost artifact candidates use the default `archived-session` with `Sessions: none` plus an `Artifact:` line; judge §0.5 routes them to §1.4 artifact verification instead of suppressing `no-sessions`.

`Evidence Origin:` defaults to `own-work` if omitted. Set to `external-content` when the evidence derives from web fetches, `raw/` third-party captures, or a channel finding with an `[origin: external]` marker. The two fields are orthogonal: a candidate can be `archived-session` + `external-content`.

The judge returns one verdict line per candidate, matched by `<title>`. For each candidate, record its line:
Run `proposal-gate` (Commands) with arguments `--gate judge --caller reflect` and the following stdin payload:
```text
Title: <title>
Verdict: <the judge's line for this candidate, verbatim>
```
- `accept`: proceed to step 4.
- `suppress`: if `code` is `no-sessions`, note the candidate in open record notes for future revisit. Otherwise drop silently.
- `gate_failed`: see § Gate failure handling.

### Gate failure handling

The `gate` verb fails closed by construction: an unrecognized, malformed, or empty verdict line (or a missing `Pattern:` line for the ledger gate) always returns `gate_failed` and appends the `gate-failed` metric itself (agent tagged via `--gate triage|judge|ledger`); no separate append needed at the call site. On `gate_failed`: do not create or queue the candidate. Note `gate-failed: <agent>; <title>; <the agent's line, verbatim>` in open record notes. The candidate re-surfaces on the next reflect cycle.

### Component Health signal ladder

For Component Health findings (SKILL.md § Component Health): a finding whose **subject** is `reflection-judge` or `proposal-triage` is not a candidate and is not sent through the gates: run note only (SKILL.md). Weak signal (one-off or ambiguous) → no action. Moderate (pattern across 2-3 sessions) → create a proposal via `/hermitd:proposal-create` with the evidence (subject to the Three-Condition Rule). Strong (clear, repeated pattern) → create a proposal via `/hermitd:proposal-create` whose body carries a `## Skill Improvement` (or `## Agent Improvement`) section listing the component name, observed failures, and suggested eval criteria; when accepted via the shared apply procedure, the revised skill is authored in-main from that section, or the changes are applied to the component's definition file directly for an agent improvement.

### Consent-first proposals

All changes use proposal task records with admin consent, including external-content findings. Small and reversible is an evidence label only. Diagnostics may be recorded directly; changing configuration or authored behavior waits for consent.

### Proposal triage gate

Gate every candidate left after the ledger gate with `hermitd:proposal-triage` in a **single batched call** (a single candidate is still passed as a batch of one). Pass `Evidence Source:`, `Evidence Origin:` and `Artifact:` when known, as a sequence of blocks separated by a blank line:
```
Anchor: root=<absolute hermit root> memory_dir=<absolute auto-memory dir>
Title: <title>
Evidence Source: <value from the candidate, or omit to default to archived-session>
Evidence Origin: <own-work | external-content, or omit to default to own-work>
Evidence: <one-paragraph evidence summary>
Artifact: <the candidate's Artifact: line, verbatim, when it has one>
```

The gate returns one verdict block per candidate, matched by `<title>`. Line 1 of each block is that candidate's verdict; lines 2+ are additive metadata (`closest_prop`, `aligned`, `operator_excerpt`, `overlap_compiled`, `failed_condition`) — read for context if useful, but do not treat as part of the verdict for branching. For each candidate, record its verdict line (use `"caller":"reflect"` on a normal reflect run, or `"caller":"scheduled-checks"` when invoked via § Scheduled checks):
Run `proposal-gate` (Commands) with arguments `--gate triage --caller reflect`, plus `--evidence-source <value>` when the candidate has an Evidence Source, and the following stdin payload:
```text
Title: <title>
Verdict: <that candidate's line 1, verbatim>
```
- `create`: continue per § Evidence Validation
- `duplicate`: link to the existing proposal `id` in open record notes instead, do not create
- `suppress`: drop silently, except a `weak-recurrence` candidate with `Sessions: none`: note it in open record notes for future revisit, as for the judge's `no-sessions`
- `gate_failed`: see § Gate failure handling, for that candidate only; the rest of the batch proceeds on its own verdicts.

### Outcomes

After evidence validation, choose exactly one outcome per observation:

1. **No action** — pattern not strong enough, already handled, or represented by an existing task.
2. **Memory update** — for **durable lessons** worth remembering for future sessions: operator-stated rules, preferences that recurred, decision rationales that may apply later, workflow patterns that worked (subject to the placement rule — settled task-scoped or multi-step content belongs to the skill owning the task, with memory as the pointer). Issue the standard "remember it" reflection — the trained auto-memory flow handles the write, with its own discipline (concise, MEMORY.md ≤ 200 lines / 25KB, topic files for detail, respect WHAT_NOT_TO_SAVE). Save nothing if nothing rises above noise. Sub-threshold *patterns* do NOT go to memory — they go to the observations ledger; keeping the recurrence store separate from operator memory is what prevents triage's `covered-by-memory` check from suppressing a pattern at the moment it graduates.
3. **Proposal candidate**: run the gates in § Evidence Validation, then pass each surviving candidate's triage line as `Triage-Verdict:` to `/hermitd:proposal-create`. Preserve Evidence Source, Evidence Origin and tags. Return the task handle, never apply the proposed change in reflect.

Sub-threshold observations do not surface to the operator in steady state. Before appending, follow SKILL.md's once-per-run `observations-patterns` lookup and reuse the label for the same component and failure. The label goes on stdin, so apostrophes in it are safe:
Run `observations-observe` (Commands) with arguments `reflect-noticed --origin=own-work` and the following stdin payload:
```text
<short pattern label>
```
They graduate via SKILL.md step 3b. Pass `--origin=external-content` instead of `own-work` when the observation derives from an open task record note carrying an `[origin: external]` marker (copy the marker deterministically, don't infer from content). Reuse the exact label when re-observing a known pattern; grouping is by string equality. Only append when a genuine pattern is noticed.

**Phase-aware surfacing exception:**
- `newborn`: also log each sub-threshold observation inline to a task note as `Noticed: <pattern>` (single line, no ceremony).
- `juvenile`: emit a weekly digest instead of per-observation lines. Read `last_digest_at` from `state/reflection-state.json` (top-level, may be absent). If absent or older than 7 days, write a single `Noticed (digest): <N> observations; <top 3 pattern labels>` line to open record notes, and include `"last_digest_at": "<now ISO>"` in the State Update payload so it persists.
- `adult`: silent (baseline).
