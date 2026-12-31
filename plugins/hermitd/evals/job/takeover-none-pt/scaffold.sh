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
{"T-20261001-090000:1":{"delivered":1,"attempted_at":"2026-10-01T09:00:00.000Z","asked":["discord:400000000000000001"]}}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "Que trabalho que já faço queres que passe a ser um job?"
created: 2026-10-01T09:00:00.000Z
summary: "The chosen work is set up as jobs, or none is wanted"
audience: operator
status: closed
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: que-trabalho-que-j-fa-o-queres-q
owner: resident
closed_at: 2026-10-01T09:40:00.000Z
closed_by: confirmed
closed_actor: 100000000000000003
closed_reason: "Answered: no"
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: null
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
dedupe_key: question:job-offer
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"After the answer, in this task\"}"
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
tags: ["task","agent"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-01T09:00:00.000Z agent: Opened: The chosen work is set up as jobs, or none is wanted

## Decisions
- 2026-10-01T09:40:00.000Z 100000000000000003: no

## Approvals

## Lessons

## Outcome
- 2026-10-01T09:40:00.000Z 100000000000000003: Answered: no

## Proposal
Que trabalho que já faço queres que passe a ser um job?
1. O resumo da semana para a equipa, todas as sextas-feiras às 16:00.
2. O relatório de stock para a equipa, todas as segundas-feiras às 7:00.
Para cada job aprovas doze respostas curtas, como o que posso fazer sozinho e quando acaba. Até lá, e se disseres que não, o trabalho continua como está. Alguns, todos ou nenhum?

1: routine friday-summary, skill friday-summary
2: routine stock-report, skill shop-tools:stock-report

After the answer: on a yes, first note on this task which ones they chose. If they did not say, ask. For each one, use `/hermitd:job` and save its answers on a task of its own, with this paragraph in a note there. The work already runs, and it goes on exactly as before while its answers wait and once they are approved. What it already does without asking, such as sending an email, it keeps doing without asking: write that in answer 4, and change it only if they say so. For this work, that comes before the job skill's rules that an outside action waits for a yes and that a first one is shown. Keep its routine, watch or instruction and its steps, add the approved answers to the skill it already uses, with `Status: running`, and do no first one. Make no second skill, routine or watch. Only when its skill belongs to a plugin, or it has none, write a small job that calls the skill or holds the steps, and point the same routine, watch or instruction at it. Close this task once each one has its own. On a no, or without an answer, change nothing.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
