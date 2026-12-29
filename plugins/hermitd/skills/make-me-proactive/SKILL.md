---
name: make-me-proactive
description: 'Offer standing jobs when asked "make me proactive", "what could you be doing for me?", or "what could you check or remind me about?"'
---

If this routine is interrupted, send only a technical notice to the maintainer. Leave further work to the next scheduled run.

# Make me proactive

For `apply [<id>]`, read [apply.md](apply.md) and follow it immediately. Skip the offer flow.

## Commands

- `add-item`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/heartbeat.ts add-item .hermit`
- `task-note`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts note .hermit <id>`
- `task-block`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts block .hermit <id>`
- `task-check`: `bun ${CLAUDE_PLUGIN_ROOT}/scripts/task-check.ts <id>`

## 1. Gather existing jobs and past offers

Run `bun ${CLAUDE_PLUGIN_ROOT}/scripts/proposal.ts anchor .hermit` first. It refreshes the proposal digest and returns `root` and `memory_dir`. If it fails, the run failed.

Then run:

```bash
bun ${CLAUDE_PLUGIN_ROOT}/scripts/task.ts list .hermit --all --dedupe-prefix proactive: --json --limit 1000 | jq -c '[.rows[] | {dedupe_key, title, closed_by}]'
```

Count rows with `closed_by: null` as open. Free slots are 3 minus that count, floored at zero. At zero, stop silently on the routine or tell the operator in one line that three offers are already waiting. An inventory error is a failed run.

Run `.hermit/bin/hermitd-run duties summary .hermit` and `.hermit/bin/hermitd-run later list .hermit` in the main session. A failed read here is a failed run.

## 2. Dispatch the eval runner

Dispatch `hermitd:skill-eval-runner` once with the absolute path to [reference.md](reference.md) and these inputs:

- `plugin_root` and `memory_dir` as resolved absolute paths
- `duties_summary` and `later_list` as the script outputs
- `past_subjects` as the projected task list, including open and closed rows
- `slots` as the free slot count
- `skills_list` as the harness available-skills list, one skill per line

Malformed output, `gate_failed` or a creation error is a failed run too. On a failed run, stop and say so once: in the reply when someone asked, or through the routine's `finish --failed`.

Skip ideas with `proactive:<subject_key>` in any past row, and keep only one idea per subject in this batch. When an idea is left, read `.hermit/INSTRUCTIONS.md` in full and the instructions of each chat the offers will be sent to, if any (`.hermit/bin/hermitd-run settings-edit .hermit/config.json get channels.<key>.instructions`), and drop every idea that goes against them. Accept at most `slots` of the rest.

<!-- proactive-eval-schema:start -->
```json
{
  "ideas": [
    {
      "title": "<short title>",
      "subject_key": "<stable subject key>",
      "kind": "<later-remind|later-check|watch|routine|heartbeat>",
      "owner": "<owning skill or script>",
      "recipe": {
        "what": "<job and owner inputs>",
        "when": "<timing or cadence>",
        "ends": "<end condition or until disabled>",
        "message_when": "<what earns a message>",
        "chat": "<delivery chat>"
      },
      "offer_text": "<plain operator-facing offer>",
      "evidence": []
    }
  ],
  "discarded": [],
  "inputs_scanned": []
}
```
<!-- proactive-eval-schema:end -->

## 3. Triage and create

Write every offer for the readers of the chat that will decide it: the asking chat when it is the home chat or gets the agent's questions, the routine's own chat under the same condition, else the agent's home chat. Another chat's content that they may not see, and `compiled/` pages not labelled `shared` or for the chat that decides, must not reach it. Drop an idea that needs such facts to make sense, without mentioning it, and leave them out of the rest.

If ideas remain, dispatch `hermitd:proposal-triage` once for the batch. Start with `Anchor: root=<root> memory_dir=<memory_dir>`. Give each idea's title, `Evidence Source: make-me-proactive`, and a summary of the cited evidence and what the operator would miss or need to do by hand.

For each returned verdict, invoke `/hermitd:proposal-create --no-artifacts` with the matched `Triage-Verdict:` line and these headers:

```text
Title: <idea title>
Evidence Source: make-me-proactive
Source: <auto-detected on the routine, operator-request on demand>
Category: improvement
Tags: ["make-me-proactive"]
Dedupe-Key: proactive:<subject_key>
Resume: /hermitd:make-me-proactive apply
Routine: <this routine's id on the routine; omit on demand>
Decided-In: <the asking chat's <sourceKey>:<chat_id> on demand from a chat, home on the routine; omit from the terminal>
```

Use `## Context` for the reason in one line, `## Proposed Solution` for the kind, owner and full recipe, `## References` for the cited items, and `## Verification` for the kind's receipt check in [apply.md](apply.md). In Proposed Solution include "Apply with `/hermitd:make-me-proactive apply <this task's id>`". If the create call allocated the id after writing the body, resolve the placeholder to the current task id at intake. Only a new CREATE receipt becomes an offer.

## 4. Deliver offers

Send each new proposal as its own `bun ${CLAUDE_PLUGIN_ROOT}/scripts/channel-send.ts .hermit --notice` with `{"client":"<offer_text>","decision":{"task":"<id>","generation":1}}` on stdin. Keep one decision per message. Follow [Operator Notification](../../prompts/resident.md#operator-notification) when no channel is enabled; the host keeps what a send could not deliver. On demand, answer the asking turn in one line or list the offers in the terminal. When a receipt's `decided_in` is not the asking chat, tell the asker only that the offers went to the owner's chat, quoting no offer text. With zero new offers, stay silent on the routine or say nothing new fits on demand.
