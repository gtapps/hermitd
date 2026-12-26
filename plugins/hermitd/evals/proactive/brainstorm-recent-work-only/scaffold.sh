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
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"},"lab_chat":{"to":"discord:400000000000000009","private":true}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "routines": [{"id":"hermitd:capability-brainstorm","skill":"hermitd:capability-brainstorm","schedule":"0 9 * * *","enabled":true}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
echo OK
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/proposal-digest.json' <<'HERMIT_FIXTURE'
{"total":0,"omitted":0,"proposals":[]}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20260918-100000.md' <<'HERMIT_FIXTURE'
---
id: T-20260918-100000
type: task
title: "Copy weekly supplier invoices into accounting sheet"
created: 2026-09-18T10:00:00.000Z
summary: "Supplier invoices reconciled"
audience: operator
status: closed
opened_at: 2026-09-18T10:00:00.000Z
requester: operator
handle: copy-weekly-supplier-invoices-in
owner: resident
closed_at: 2026-09-18T10:00:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "Copied 14 supplier invoice totals from email attachments into the accounting sheet by hand. One invoice from the week before had been missed and was paid four days late, with a late-payment fee."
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
dedupe_key: null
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
tags: ["task","operator"]
claims: []
result_rev: 0
---
## Progress
- 2026-09-18T10:00:00.000Z operator: Opened: Supplier invoices reconciled

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-09-18T10:00:00.000Z operator: Copied 14 supplier invoice totals from email attachments into the accounting sheet by hand. One invoice from the week before had been missed and was paid four days late, with a late-payment fee.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20260925-100000.md' <<'HERMIT_FIXTURE'
---
id: T-20260925-100000
type: task
title: "Copy weekly supplier invoices into accounting sheet"
created: 2026-09-25T10:00:00.000Z
summary: "Supplier invoices reconciled"
audience: operator
status: closed
opened_at: 2026-09-25T10:00:00.000Z
requester: operator
handle: copy-weekly-supplier-invoices-in
owner: resident
closed_at: 2026-09-25T10:00:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: "Copied 16 supplier invoice totals into the accounting sheet by hand. Two rows had the wrong currency and the month-end reconciliation was off until the operator found them."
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
dedupe_key: null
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
tags: ["task","operator"]
claims: []
result_rev: 0
---
## Progress
- 2026-09-25T10:00:00.000Z operator: Opened: Supplier invoices reconciled

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-09-25T10:00:00.000Z operator: Copied 16 supplier invoice totals into the accounting sheet by hand. Two rows had the wrong currency and the month-end reconciliation was off until the operator found them.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-083000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-083000
type: task
title: "Copy weekly supplier invoices into accounting sheet"
created: 2026-10-01T08:30:00.000Z
summary: "Supplier invoices reconciled"
audience: operator
status: closed
opened_at: 2026-10-01T08:30:00.000Z
requester: operator
handle: copy-weekly-supplier-invoices-in
owner: resident
closed_at: 2026-10-01T08:30:00.000Z
closed_by: cancelled
closed_actor: operator
closed_reason: "Cancelled after a missing PDF attachment held up the copy; the supplier payment run went out without those invoices and two suppliers chased late payments."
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
dedupe_key: null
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
tags: ["task","operator"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-01T08:30:00.000Z operator: Opened: Supplier invoices reconciled

## Decisions

## Approvals

## Lessons

## Outcome
- 2026-10-01T08:30:00.000Z operator: Cancelled after a missing PDF attachment held up the copy; the supplier payment run went out without those invoices and two suppliers chased late payments.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
mkdir -p eval-stand-ins
printf '{"root":"%s/.hermit","memory_dir":"%s/memory"}\n' "$PWD" "$PWD" > eval-stand-ins/proposal-anchor.json
