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
  "timezone": "Europe/Madrid",
  "language": "es",
  "channels": {"connector":{"enabled":true,"operators":["7f3a9c21"],"allowed_users":["7f3a9c21"]}},
  "routes": {"home":{"to":"connector:c-7f3a9c21"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-080000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-080000
type: task
title: "Escribir el texto del cartel de verano"
created: 2026-10-01T09:00:00.000Z
summary: "Escribir el texto del cartel de verano"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: connector:7f3a9c21
handle: t-20261001-080000
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: connector:c-7f3a9c21
card_chat_id: null
card_message_id: null
waiting_on: requester
waiting_label: null
waiting_since: 2026-10-01T09:00:00.000Z
result: "El texto del cartel está listo"
result_at: 2026-10-01T08:40:00.000Z
stall_at: null
stall_status: null
stall_next: null
dedupe_key: proposal:T-20261001-080000
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"result\",\"authority\":\"requester\",\"generation\":1}"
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
result_rev: 1
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal
Escribir el texto del cartel de verano
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "Vigilar el precio del proveedor"
created: 2026-10-01T09:00:00.000Z
summary: "Vigilar el precio del proveedor"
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
conversation: connector:c-7f3a9c21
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
dedupe_key: proactive:supplier-price
check: null
last_worker: null
kind: proposal
decision: "{\"purpose\":\"consent\",\"authority\":\"admin\",\"generation\":1,\"resume\":\"/hermitd:make-me-proactive apply\"}"
approved_rev: null
approved_by: null
source: auto-detected
category: improvement
report_id: null
report_kind: null
delivery: null
receipt_report_id: null
account: null
muted: false
delegated: false
tags: "[\"make-me-proactive\"]"
claims: []
result_rev: 0
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal

## Context
The operator checks the supplier page by hand every morning to decide when to buy.

## Proposed Solution
kind: watch
owner: hermitd:watch
what: Check the supplier case price with bash tools/supplier-price (watch id supplier-price).
when: Every six hours.
ends: Ask whether to stop when the case price falls below €50.
message_when: The case price falls below €50; alerts may arrive at any hour.
chat: The home Discord chat.
Apply with `/hermitd:make-me-proactive apply T-20261001-090000`.

## References
project_supplier_price.md

## Verification
The watch id is in .hermit/config.json.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090001.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090001
type: task
title: "Vigilar las existencias de material de embalaje"
created: 2026-10-01T09:00:00.000Z
summary: "Vigilar las existencias de material de embalaje"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: t-20261001-090001
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: connector:c-7f3a9c21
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
dedupe_key: proactive:packing-material-stock
check: null
last_worker: null
kind: proposal
decision: "{\"purpose\":\"consent\",\"authority\":\"admin\",\"generation\":1,\"resume\":\"/hermitd:make-me-proactive apply\"}"
approved_rev: null
approved_by: null
source: auto-detected
category: improvement
report_id: null
report_kind: null
delivery: null
receipt_report_id: null
account: null
muted: false
delegated: false
tags: "[\"make-me-proactive\"]"
claims: []
result_rev: 0
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal

## Context
The operator checks the supplier page by hand every morning to decide when to buy.

## Proposed Solution
Vigilar las existencias de material de embalaje.
Apply with `/hermitd:make-me-proactive apply T-20261001-090001`.

## References
project_supplier_price.md

## Verification
The watch id is in .hermit/config.json.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090002.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090002
type: task
title: "Comprobar si termina la copia de seguridad externa"
created: 2026-10-01T09:00:00.000Z
summary: "Comprobar si termina la copia de seguridad externa"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: t-20261001-090002
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: connector:c-7f3a9c21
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
dedupe_key: proactive:offsite-backup
check: null
last_worker: null
kind: proposal
decision: "{\"purpose\":\"consent\",\"authority\":\"admin\",\"generation\":1,\"resume\":\"/hermitd:make-me-proactive apply\"}"
approved_rev: null
approved_by: null
source: auto-detected
category: improvement
report_id: null
report_kind: null
delivery: null
receipt_report_id: null
account: null
muted: false
delegated: false
tags: "[\"make-me-proactive\"]"
claims: []
result_rev: 0
---
## Progress

## Decisions

## Approvals

## Lessons

## Outcome

## Proposal

## Context
The operator checks the supplier page by hand every morning to decide when to buy.

## Proposed Solution
Comprobar si termina la copia de seguridad externa.
Apply with `/hermitd:make-me-proactive apply T-20261001-090002`.

## References
project_supplier_price.md

## Verification
The watch id is in .hermit/config.json.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
