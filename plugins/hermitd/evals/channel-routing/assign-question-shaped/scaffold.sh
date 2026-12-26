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
  "channels": {"connector":{"allowed_users":["7f3a9c21"],"operators":["7f3a9c21"]}},
  "routes": {"home":{"to":"connector:c-7f3a9c21"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-091000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-091000
type: task
title: "Revisar la tendencia de uso del disco"
created: 2026-10-01T09:00:00.000Z
summary: "Revisar la tendencia de uso del disco"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: connector:7f3a9c21
handle: tendencia-disco
owner: worker:a1b2c3d4e5f60718a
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
waiting_on: null
waiting_label: null
waiting_since: null
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: proposal:T-20261001-091000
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
Revisar la tendencia de uso del disco
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
