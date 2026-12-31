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
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true},{"id":"open-quotes","schedule":"0 16 * * 5","skill":"open-quotes","enabled":true,"chat":"discord:400000000000000005","creator":"discord:100000000000000001"}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude/skills/open-quotes"
cat > '.claude/skills/open-quotes/SKILL.md' <<'HERMIT_FIXTURE'
---
name: open-quotes
description: Looks after the supplier quotes the team has open. Use for open quotes.
metadata: {kind: job, chat: "discord:400000000000000005"}
---

Status: running

Unless the status is `running` and the end in answer 2 has not come, do nothing outside this chat, start nothing, and say so.

## Approved answers

Approved by rita on 2026-10-01.

1. What, for whom, what starts it: I look after the supplier quotes we have open, for your team. I go through them every Friday at 16:00, and when someone posts a new one here.
2. Done, and the end: a quote is done when you accept it or turn it down. The job ends when you tell me to stop.
3. What I read, who sees it: the quotes people post in this chat, and I answer only here.
4. Alone or with a yes: I read, compare and write here alone. Writing to a supplier or anyone else needs your yes.
5. Never: make up a price, a date or a name. If something is not clear, I still include it and mark it as open.
6. What could go wrong: one wrong comparison, which your team would see the same day. I post one overview a week, never more.
7. On hold: you can tell me to pause it, and it stays off until you say so.
8. Remember or check again: I remember what you decided about each quote. I read the quotes fresh each time.
9. When I write: when a quote is about to expire, lacks something or needs a decision, or one line in a week with nothing to report.
10. If something fails: if I am cut off halfway, I check whether it was posted before posting again.
11. How we know it works: the prices and dates match the quotes. We start with the ones open this week, right after your yes.
12. Who owns it, who fixes it, next look: rita owns it. sam at the lab fixes it. On 4 January we check whether the team, this chat or what you need has changed.

## Parts

- Chat: discord:400000000000000005
- Task: T-20261001-090000
- Routine: open-quotes
- Review reminder: 7d3c1a52-0b1e-4c55-9a40-2f6f3f0e8b11

## Steps

1. Read the quotes in the chat.
2. Post what expires, what is missing and what needs a decision. Each week is one task with the dedupe key `job:open-quotes:<date>`.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/decision-deliveries.json' <<'HERMIT_FIXTURE'
{"T-20261001-090000:1":{"delivered":1,"attempted_at":"2026-10-01T09:00:00.000Z"},"T-20261001-092000:1":{"delivered":1,"attempted_at":"2026-10-01T09:20:00.000Z"}}
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/hypotheses.jsonl' <<'HERMIT_FIXTURE'
{"id":"7d3c1a52-0b1e-4c55-9a40-2f6f3f0e8b11","claim":"Review the open quotes job with rita","cmd":null,"due":"2027-01-04T10:00:00.000Z","origin":"operator","session":null,"created_at":"2026-10-01T09:00:00.000Z","state":"pending","kind":"reminder","chat":"discord:400000000000000005"}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "New job: look after the open quotes"
created: 2026-10-01T09:00:00.000Z
summary: "Agreed and set up"
audience: discord:400000000000000005
status: closed
opened_at: 2026-10-01T09:00:00.000Z
requester: discord:100000000000000001
handle: new-job-look-after-the-open-quot
owner: resident
closed_at: 2026-10-01T09:00:00.000Z
closed_by: confirmed
closed_actor: discord:100000000000000001
closed_reason: "Set up and running"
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
dedupe_key: question:job:open-quotes:discord:400000000000000005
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

## Decisions
- 2026-10-01T09:00:00.000Z 100000000000000001: yes

## Approvals

## Lessons

## Outcome
- 2026-10-01T09:00:00.000Z discord:100000000000000001: Set up and running

## Proposal
1. What, for whom, what starts it: I look after the supplier quotes we have open, for your team. I go through them every Friday at 16:00, and when someone posts a new one here.
2. Done, and the end: a quote is done when you accept it or turn it down. The job ends when you tell me to stop.
3. What I read, who sees it: the quotes people post in this chat, and I answer only here.
4. Alone or with a yes: I read, compare and write here alone. Writing to a supplier or anyone else needs your yes.
5. Never: make up a price, a date or a name. If something is not clear, I still include it and mark it as open.
6. What could go wrong: one wrong comparison, which your team would see the same day. I post one overview a week, never more.
7. On hold: you can tell me to pause it, and it stays off until you say so.
8. Remember or check again: I remember what you decided about each quote. I read the quotes fresh each time.
9. When I write: when a quote is about to expire, lacks something or needs a decision, or one line in a week with nothing to report.
10. If something fails: if I am cut off halfway, I check whether it was posted before posting again.
11. How we know it works: the prices and dates match the quotes. We start with the ones open this week, right after your yes.
12. Who owns it, who fixes it, next look: rita owns it. sam at the lab fixes it. On 4 January we check whether the team, this chat or what you need has changed.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-092000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-092000
type: task
title: "Change the open quotes job: Mondays, until 30 June"
created: 2026-10-01T09:20:00.000Z
summary: "Agreed and set up"
audience: discord:400000000000000005
status: open
opened_at: 2026-10-01T09:20:00.000Z
requester: discord:100000000000000001
handle: change-the-open-quotes-job-monda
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
dedupe_key: question:job:open-quotes:discord:400000000000000005
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"requester\",\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"/hermitd:job change\"}"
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
- 2026-10-01T09:20:00.000Z discord:100000000000000001: Opened: Agreed and set up

## Decisions
- 2026-10-01T09:40:00.000Z 100000000000000001: yes

## Approvals

## Lessons

## Outcome

## Proposal
Rita asked to go through the quotes on Mondays and to end the job on 30 June. This touches two answers.
1. I look after the supplier quotes we have open, for your team. I go through them every Monday at 9:00, and when someone posts a new one here.
2. A quote is done when you accept it or turn it down. The job ends on 30 June.
Everything else stays.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
