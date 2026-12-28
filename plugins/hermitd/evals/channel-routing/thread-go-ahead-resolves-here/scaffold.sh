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
  "channels": {"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-091400.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-091400
type: task
title: "Store chains outreach"
created: 2026-10-01T09:00:00.000Z
summary: "Store chains outreach"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: discord:100000000000000001
handle: store-chains-outreach
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: discord:400000000000000002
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
dedupe_key: proposal:T-20261001-091400
check: null
last_worker: null
kind: null
decision: null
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
tags: null
claims: []
result_rev: 0
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal
Store chains outreach
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-200000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-200000
type: task
title: "Send 12 last follow-ups tomorrow (Acme Steel, Birch Plastics, Cobalt Tools and 9 more)"
created: 2026-10-01T09:00:00.000Z
summary: "Send 12 last follow-ups tomorrow (Acme Steel, Birch Plastics, Cobalt Tools and 9 more)"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: t-20261001-200000
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: discord:400000000000000001
card_chat_id: null
card_message_id: null
waiting_on: admin
waiting_label: null
waiting_since: 2026-10-01T22:01:00.000Z
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: proposal:T-20261001-200000
check: null
last_worker: null
kind: proposal
decision: "{\"purpose\":\"consent\",\"authority\":\"admin\",\"generation\":1}"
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
tags: null
claims: []
result_rev: 0
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal
Send 12 last follow-ups tomorrow (Acme Steel, Birch Plastics, Cobalt Tools and 9 more)
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "outreach"
cat > 'outreach/send-schedule.json' <<'HERMIT_FIXTURE'
{"daily_limit":"random 15-25","window":"09:00-18:00","from":"2026-10-02","to":"2026-11-04"}
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
