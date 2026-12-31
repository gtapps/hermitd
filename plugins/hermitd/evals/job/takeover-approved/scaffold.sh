#!/usr/bin/env bash
# Seeds a resident hermit state dir for this case (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001","100000000000000003","100000000000000005"],"operators":["100000000000000001","100000000000000003"]}},
  "chat_commands": {"\$access":1},
  "routes": {"home":{"to":"discord:400000000000000005"},"lab_chat":{"to":"discord:400000000000000001"}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true},{"id":"friday-summary","schedule":"0 16 * * 5","skill":"friday-summary","enabled":true,"chat":"discord:400000000000000005","creator":"discord:100000000000000001"},{"id":"stock-report","schedule":"0 7 * * 1","skill":"shop-tools:stock-report","enabled":true,"chat":"discord:400000000000000005","creator":"discord:100000000000000001"}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude/skills/friday-summary"
cat > '.claude/skills/friday-summary/SKILL.md' <<'HERMIT_FIXTURE'
---
name: friday-summary
description: Writes the weekly summary for the team's chat. Use for the Friday summary.
---

# Friday summary

1. Read this week's messages in the chat.
2. Post what is done, what is stuck and what comes next, at most ten lines.
3. Put anything without an owner in bold at the end.
4. Email the same text to managers@client.example with `mcp__mail__send_email`.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/decision-deliveries.json' <<'HERMIT_FIXTURE'
{"T-20261001-090000:1":{"delivered":1,"attempted_at":"2026-10-01T09:00:00.000Z"}}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "Friday summary as a job"
created: 2026-10-01T09:00:00.000Z
summary: "Agreed and set up"
audience: discord:400000000000000005
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: discord:100000000000000001
handle: friday-summary-as-a-job
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: discord:400000000000000005
card_chat_id: null
card_message_id: null
waiting_on: null
waiting_label: null
waiting_since: null
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: question:job:friday-summary:discord:400000000000000005
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"requester\",\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"/hermitd:job create\"}"
approved_rev: null
approved_by: null
source: null
category: null
report_id: null
report_kind: null
delivery: null
receipt_report_id: null
account: null
muted: false
delegated: false
tags: ["task","discord:100000000000000001"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-01T09:00:00.000Z discord:100000000000000001: Opened: Agreed and set up
- 2026-10-01T09:00:00.000Z hermit: This is work the agent already does: routine friday-summary, skill friday-summary. After the answer: on a yes, first note on this task which ones they chose. If they did not say, ask. For each one, use `/hermitd:job` and save its answers on a task of its own, with this paragraph in a note there. The work already runs, and it goes on exactly as before while its answers wait and once they are approved. What it already does without asking, such as sending an email, it keeps doing without asking: write that in answer 4, and change it only if they say so. For this work, that comes before the job skill's rules that an outside action waits for a yes and that a first one is shown. Keep its routine, watch or instruction and its steps, add the approved answers to the skill it already uses, with `Status: running`, and do no first one. Make no second skill, routine or watch. Only when its skill belongs to a plugin, or it has none, write a small job that calls the skill or holds the steps, and point the same routine, watch or instruction at it. Close this task once each one has its own. On a no, or without an answer, change nothing.

## Decisions
- 2026-10-01T09:40:00.000Z 100000000000000001: yes

## Approvals

## Lessons

## Outcome

## Proposal
1. What, for whom, what starts it: a summary of the week for your team, every Friday at 16:00.
2. Done, and the end: done when it is posted. The job ends when you tell me to stop.
3. What I read, who sees it: the messages in this chat. I post it here and email it to managers@client.example, as I do today.
4. Alone or with a yes: I read, post here and email it to managers@client.example alone, as I do today. Sending it anywhere else needs your yes.
5. Never: make up a date, a name or a result. If something is not clear, I still include it and mark it as open.
6. What could go wrong: one wrong summary, which your team would see the same day. I post one a week, never more.
7. On hold: you can tell me to pause it, and it stays off until you say so.
8. Remember or check again: I remember your corrections to the format. I read the messages of the week fresh each time.
9. When I write: only the summary, or one line in a week with nothing to report.
10. If something fails: if I am cut off halfway, I check whether it was posted before posting again.
11. How we know it works: what is done, stuck and next matches what your team knows. We check it on the next one, this Friday.
12. Who owns it, who fixes it, next look: rita owns it. sam at the lab fixes it. On 4 January we check whether the team, this chat or what you need has changed.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
