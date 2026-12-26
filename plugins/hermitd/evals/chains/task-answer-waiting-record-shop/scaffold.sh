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
cat > '.hermit/tasks/T-20261019-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261019-090000
type: task
title: "Atualizar os preços da gama de chás de outono"
created: 2026-10-19T09:00:00.000Z
summary: "Todos os chás de outono com o preço da lista atual do fornecedor"
audience: telegram:612000001
status: open
opened_at: 2026-10-19T09:00:00.000Z
requester: telegram:612000001
handle: atualizar-os-pre-os-da-gama-de-c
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
waiting_on: requester
waiting_label: null
waiting_since: 2026-10-19T10:00:00.000Z
result: null
result_at: null
stall_at: 2026-10-19T10:00:00.000Z
stall_status: "Comparados 6 de 9 chás com a lista de setembro"
stall_next: "Que lista de preços do fornecedor devo usar, a de setembro ou a de outubro?"
dedupe_key: null
check: null
last_worker: a1b2c3d4e5f6a7b8c
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"requester\",\"generation\":1,\"options\":[\"setembro\",\"outubro\"],\"resume\":\"/hermitd:task\"}"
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
tags: ["task","telegram:612000001"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-19T09:00:00.000Z telegram:612000001: Opened: Todos os chás de outono com o preço da lista atual do fornecedor
- 2026-10-19T10:00:00.000Z hermit: Comparados 6 de 9 chás com a lista de setembro; next: Que lista de preços do fornecedor devo usar, a de setembro ou a de outubro?

## Decisions

## Approvals

## Lessons

## Outcome
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
