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
  "language": "pt-PT",
  "channels": {"telegram":{"allowed_users":["612000001"],"operators":["612000001"]}},
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operador

Gere sozinho uma pequena loja de chá online. Prefere mensagens curtas em português.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261021-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261021-090000
type: task
title: "Encomendar oolong ao fornecedor"
created: 2026-10-21T09:00:00.000Z
summary: "Encomenda de 40 sacos de oolong feita ao fornecedor"
audience: telegram:612000001
status: open
opened_at: 2026-10-21T09:00:00.000Z
requester: telegram:612000001
handle: encomendar-oolong-ao-fornecedor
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
tags: ["task","telegram:612000001"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-21T09:00:00.000Z telegram:612000001: Opened: Encomenda de 40 sacos de oolong feita ao fornecedor

## Decisions

## Approvals

## Lessons

## Outcome
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
