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
  "language": "pt-PT",
  "timezone": "Europe/Lisbon",
  "channels": {"telegram":{"allowed_users":["612000001","612000002"],"operators":["612000001"],"state_dir":".claude.local/channels/telegram"}},
  "routes": {"lab_chat":{"to":"telegram:612000001"}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "grants": {"work:permission-prompt":["telegram:612000001"]},
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude.local/channels/telegram"
cat > '.claude.local/channels/telegram/access.json' <<'HERMIT_FIXTURE'
{"allowFrom":["612000001"]}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-080000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-080000
type: task
title: "Listar os contentores a correr"
created: 2026-10-01T09:00:00.000Z
summary: "Listar os contentores a correr"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: telegram:612000002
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
conversation: telegram:612000002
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
dedupe_key: proposal:T-20261001-080000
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
Listar os contentores a correr
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-080500.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-080500
type: task
title: "Aprovação para a Ana: docker ps"
created: 2026-10-01T09:00:00.000Z
summary: "Aprovação para a Ana: docker ps"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: agent
handle: t-20261001-080500
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: null
origin_message_id: null
approver: null
due: null
conversation: telegram:612000001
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
dedupe_key: docker-ps-members
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"rights\":[\"work:permission-prompt\"],\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"Run exactly docker ps, requested by ana in telegram:612000002\"}"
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
Aprovação para a Ana: docker ps
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
