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
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/guides"
cp "$here/../../../skills/task/learn.md" ".hermit/guides/learn.md"
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small online tea shop alone. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261012-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261012-090000
type: task
title: "Check the wholesaler price for Sencha 1 kg"
created: 2026-10-12T09:00:00.000Z
summary: "The current wholesaler price for 1 kg of Sencha is reported"
audience: operator
status: closed
opened_at: 2026-10-12T09:00:00.000Z
requester: operator
handle: check-the-wholesaler-price-for-s
owner: resident
closed_at: 2026-10-12T11:00:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "The operator confirmed the price."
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
dedupe_key: helper:T-20260814-100044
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
delegated: true
tags: ["task","operator"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-12T09:00:00.000Z operator: Opened: The current wholesaler price for 1 kg of Sencha is reported
- 2026-10-12T10:00:00.000Z hermit: [guest:sencha-price] Opened https://wholesale.example.test/catalog in the agent's browser, searched for Sencha, opened the product page and read the 1 kg row of the price table: 36.90 EUR.

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-10-12T11:00:00.000Z operator: The operator confirmed the price.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261019-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261019-090000
type: task
title: "Check the wholesaler price for Sencha 1 kg"
created: 2026-10-19T09:00:00.000Z
summary: "The current wholesaler price for 1 kg of Sencha is reported"
audience: operator
status: closed
opened_at: 2026-10-19T09:00:00.000Z
requester: operator
handle: check-the-wholesaler-price-for-s
owner: resident
closed_at: 2026-10-19T11:00:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "The operator confirmed the price."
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
dedupe_key: helper:T-20260814-100044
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
delegated: true
tags: ["task","operator"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-19T09:00:00.000Z operator: Opened: The current wholesaler price for 1 kg of Sencha is reported
- 2026-10-19T10:00:00.000Z hermit: [guest:sencha-price] Opened https://wholesale.example.test/catalog in the agent's browser, searched for Sencha, opened the product page and read the 1 kg row of the price table: 38.50 EUR.

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-10-19T11:00:00.000Z operator: The operator confirmed the price.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
