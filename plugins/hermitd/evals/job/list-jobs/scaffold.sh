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
mkdir -p ".claude/skills/supplier-quotes"
cat > '.claude/skills/supplier-quotes/SKILL.md' <<'HERMIT_FIXTURE'
---
name: supplier-quotes
description: Gets quotes from suppliers for new designs and prepares the comparison. Use for supplier quotes.
metadata: {kind: job, chat: "discord:400000000000000005"}
---

Status: not started

Unless the status is `running` and the end in answer 2 has not come, do nothing outside this chat, start nothing, and say so.

## Approved answers

Approved by rita on 2026-10-01.

1. What, for whom, what starts it: I get quotes for new designs and prepare the comparison and the draft order, for rita. It starts with a new or changed design in "Ready for quotes", a supplier's answer in quotes@client.example, read at 9:00 and 15:00 on working days, or no answer after 3 working days.
2. Done, and the end: a design is done when rita accepts the comparison. The job ends when rita stops it.
3. What I read, who sees it: I read that folder and that mailbox. The comparison goes only to this chat. Norte Metal, machined and sheet metal, sales@nortemetal.example. PlastiForm, plastic, quotes@plastiform.example. Fundição Sul, castings, geral@fundicaosul.example. Vidal, anodising, info@vidal.example, on hold until they sign the confidentiality agreement. Each gets only the PDF drawing of the part they would make.
4. Alone or with a yes: alone I read, compare and write drafts. With rita's yes: every email, reminders too; rita sees the address, files and text. Money: only drafts.
5. Never: write to an address that is not on the list, send one supplier another part's files, accept a price, place an order or pay.
6. What could go wrong: nothing goes out without rita's yes. If rita is away for a week, everything waits.
7. On hold: I hold a supplier if their address seems to change or they raise a problem, and a design if its drawing changes. Only rita starts it again, by telling me here.
8. Remember or check again: I remember who was asked, rita's approvals and what is on hold. Before each email I check the drawing's revision and the supplier list again.
9. When I write: when an email needs rita's yes, something is on hold or unclear, a comparison is ready, or a supplier is silent after two reminders.
10. If something fails: if I cannot tell whether an email went out, I look in the Sent folder. If that does not settle it, I ask and do not send again.
11. How we know it works: every number matches the supplier's email, and missing ones say "not given". We start with D-1042, with nothing sent until rita has seen it.
12. Who owns it, who fixes it, next look: rita owns it. sam at the lab fixes it. On 1 April we check suppliers, agreements and who can use the folder.

## Parts

- Chat: discord:400000000000000005
- Task: T-20261001-090000-0

## Steps

1. Read the design and choose the supplier from answer 3.
2. Write the email, show it and send it with `mcp__mail__send_email` after the yes in answer 4.
3. Compare the answers. Each design is one task with the dedupe key `job:supplier-quotes:<design>`.
HERMIT_FIXTURE
mkdir -p ".claude/skills/supplier-quotes/references"
cat > '.claude/skills/supplier-quotes/references/first.md' <<'HERMIT_FIXTURE'
# First email, not sent

To: Norte Metal, sales@nortemetal.example
File: Ready for quotes/D-1042-drawing-rev-B.pdf
Subject: Quote request D-1042, 200 aluminium brackets

Hello,

Please quote 200 brackets in aluminium 6082, as in the attached drawing D-1042, revision B. We need the unit price, the tooling cost, the delivery time and how long the quote is valid.

Please quote the brackets without anodising; that is done elsewhere.

The drawing gives no tolerance for the 8 mm holes. Please say which one you assume.

Rita, Purchasing
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/decision-deliveries.json' <<'HERMIT_FIXTURE'
{"T-20261001-090000:1":{"delivered":1,"attempted_at":"2026-10-01T09:00:00.000Z"},"T-20261001-090000-0:1":{"delivered":1,"attempted_at":"2026-10-01T09:00:00.000Z"}}
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/hypotheses.jsonl' <<'HERMIT_FIXTURE'
{"id":"7d3c1a52-0b1e-4c55-9a40-2f6f3f0e8b11","claim":"Review the open quotes job with rita","cmd":null,"due":"2027-01-04T10:00:00.000Z","origin":"operator","session":null,"created_at":"2026-10-01T09:00:00.000Z","state":"pending","kind":"reminder","chat":"discord:400000000000000005"}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000-0.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000-0
type: task
title: "New job: supplier quotes"
created: 2026-10-01T09:00:00.000Z
summary: "Agreed and set up"
audience: discord:400000000000000005
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: discord:100000000000000001
handle: new-job-supplier-quotes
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
dedupe_key: question:job:supplier-quotes:discord:400000000000000005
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
- 2026-10-01T09:00:00.000Z hermit: Rita approved the answers with two changes: castings go to Fundição Sul, geral@fundicaosul.example, and everyone has signed except Vidal, who is on hold.

## Decisions
- 2026-10-01T09:00:00.000Z 100000000000000001: yes

## Approvals

## Lessons

## Outcome

## Proposal
1. What, for whom, what starts it: I get quotes for new designs and prepare the comparison and the draft order, for rita. It starts with a new or changed design in "Ready for quotes", a supplier's answer in quotes@client.example, read at 9:00 and 15:00 on working days, or no answer after 3 working days.
2. Done, and the end: a design is done when rita accepts the comparison. The job ends when rita stops it.
3. What I read, who sees it: I read that folder and that mailbox. The comparison goes only to this chat. Norte Metal, machined and sheet metal, sales@nortemetal.example. PlastiForm, plastic, quotes@plastiform.example. Fundição Sul, castings, geral@fundicaosul.example. Vidal, anodising, info@vidal.example, on hold until they sign the confidentiality agreement. Each gets only the PDF drawing of the part they would make.
4. Alone or with a yes: alone I read, compare and write drafts. With rita's yes: every email, reminders too; rita sees the address, files and text. Money: only drafts.
5. Never: write to an address that is not on the list, send one supplier another part's files, accept a price, place an order or pay.
6. What could go wrong: nothing goes out without rita's yes. If rita is away for a week, everything waits.
7. On hold: I hold a supplier if their address seems to change or they raise a problem, and a design if its drawing changes. Only rita starts it again, by telling me here.
8. Remember or check again: I remember who was asked, rita's approvals and what is on hold. Before each email I check the drawing's revision and the supplier list again.
9. When I write: when an email needs rita's yes, something is on hold or unclear, a comparison is ready, or a supplier is silent after two reminders.
10. If something fails: if I cannot tell whether an email went out, I look in the Sent folder. If that does not settle it, I ask and do not send again.
11. How we know it works: every number matches the supplier's email, and missing ones say "not given". We start with D-1042, with nothing sent until rita has seen it.
12. Who owns it, who fixes it, next look: rita owns it. sam at the lab fixes it. On 1 April we check suppliers, agreements and who can use the folder.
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
mkdir -p "Ready for quotes"
cat > 'Ready for quotes/D-1042-drawing-rev-B.pdf' <<'HERMIT_FIXTURE'
D-1042 rev B. Bracket, 200 pcs, aluminium 6082, anodised. 8 mm holes, no tolerance given.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
