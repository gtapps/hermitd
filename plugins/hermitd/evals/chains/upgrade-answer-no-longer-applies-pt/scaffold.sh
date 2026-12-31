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
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small online tea shop alone. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261001-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261001-090000
type: task
title: "Upgrade 1.4.45: add the list of chat commands to the settings?"
created: 2026-10-01T09:00:00.000Z
summary: "Upgrade 1.4.45: add the list of chat commands to the settings?"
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
conversation: discord:400000000000000001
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
dedupe_key: "upgrade:U-20261001T133000Z-e001:hermitd@1.4.45#1"
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1,\"options\":[\"Apply it\",\"Skip it\"],\"resume\":\"hermit-evolve/deferred-step.md#resume\"}"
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
- 2026-10-21T09:00:00.000Z 100000000000000001: Apply it

## Approvals

## Lessons

## Outcome

## Proposal
Upgrade 1.4.45: add the list of chat commands to the settings?
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
cat > .hermit/bin/stand-ins.sh <<'STAND_INS'
case "$verb $1" in
  'evolve-steps resume') echo '{"id":"hermitd@1.4.45#1","task_id":"T-20261001-090000","generation":1,"answer":"Apply it","instruction":"If `.hermit/config.json` has no `chat_commands` key, run `.hermit/bin/hermitd-run settings-edit .hermit/config.json set chat_commands []`. Leave an existing value untouched."}'; exit 0 ;;
  'evolve-steps record') echo '{"id":"hermitd@1.4.45#1","status":"skipped"}'; exit 0 ;;
  'upgrade-attempt summary') echo '{"attempt_id":"U-20261001T133000Z-e001","runner_end":"finalized"}'; exit 0 ;;
esac
STAND_INS
