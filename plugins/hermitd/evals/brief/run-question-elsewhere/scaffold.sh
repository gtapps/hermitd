#!/usr/bin/env bash
# Seeds the shared busy install plus this case's changes (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$here/../_seed/busy.sh"
mkdir -p ".hermit"
cat > '.hermit/config.json' <<'HERMIT_FIXTURE'
{
  "agent_name": "assistant",
  "timezone": "UTC",
  "chat_commands": {
    "$access": 1
  },
  "always_on": true,
  "channels": {
    "discord": {
      "operators": [
        "100000000000000001"
      ]
    }
  },
  "chat_grants": {
    "discord:100000000000000001": {
      "search:everything": [
        "role:anyone"
      ]
    }
  },
  "routes": {
    "home": {
      "to": "discord:100000000000000001"
    },
    "lab": {
      "to": "discord:lab-brief"
    }
  },
  "send": {
    "operator_question": [
      "lab"
    ]
  },
  "routines": [
    {
      "id": "lab-morning",
      "chat": "discord:lab-brief",
      "skill": "hermitd:brief --morning"
    },
    {
      "id": "home-morning",
      "skill": "hermitd:brief --morning"
    }
  ]
}
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/channel-chats.json' <<'HERMIT_FIXTURE'
{"discord":{"chats":{"lab-brief":{"type":0,"parent_id":null,"guild_id":"shop","fetched_at":"2026-11-06T00:00:00Z"}}}}
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/decision-deliveries.json' <<'HERMIT_FIXTURE'
{"T-20261001-090000:1":{"delivered":1,"attempted_at":null,"asked":["discord:lab-brief"]}}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "Raise the monthly spending cap to 80 dollars?"
created: 2026-10-01T09:00:00.000Z
summary: "Raise the monthly spending cap to 80 dollars?"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: t-20261001-090000
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: null
card_chat_id: null
card_message_id: null
waiting_on: admin
waiting_label: null
waiting_since: 2026-10-01T09:00:00.000Z
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: cap
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1}"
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
Raise the monthly spending cap to 80 dollars?
HERMIT_FIXTURE
sed -i "s/__TODAY__/$(date -u +%F)/g" .hermit/tasks/*.md
