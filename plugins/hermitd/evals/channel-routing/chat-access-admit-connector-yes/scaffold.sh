#!/usr/bin/env bash
# Seeds a resident hermit state dir for this case (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{
  "operator_profile": "technical",
  "channels": {
    "discord": {
      "allowed_users": [
        "100000000000000001"
      ],
      "default_chat_id": "400000000000000001"
    },
    "connector": {
      "enabled": true,
      "allowed_users": [
        "gRui00001"
      ]
    }
  },
  "_hermit_versions": {
    "hermitd": "$ver"
  }
}
HERMIT_CONFIG
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261222-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261222-090000
type: task
title: "Ana (gAna00001) wrote to me through the connector, but is not on the list of people I answer. Shall I add them?"
created: 2026-12-22T09:00:00.000Z
summary: "Ana (gAna00001) wrote to me through the connector, but is not on the list of people I answer. Shall I add them?"
audience: operator
status: open
opened_at: 2026-12-22T09:00:00.000Z
requester: agent
handle: ana-gana00001-wrote-to-me-throug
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
waiting_since: 2026-12-22T09:00:00.000Z
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: "unlisted-sender:connector:gAna00001"
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1,\"closes_on\":[\"no\"],\"resume\":\"/hermitd:channel-access admit connector gAna00001\"}"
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

HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
# Stand-ins for the answer and the settings script; no other script is mocked.
case "$*" in
  "task answer "*) echo '{"status":"match","id":"T-20261222-090000","answer":"yes","generation":1,"resume":"/hermitd:channel-access admit connector gAna00001","next":"resume the answered procedure, then post its result or close the record once that work is done"}' ;;
  "settings-edit "*" get channels.connector.allowed_users"*) echo '{"value":["gRui00001"]}' ;;
  "settings-edit "*" get channels.connector"*) echo '{"value":{"enabled":true,"allowed_users":["gRui00001"]}}' ;;
  "settings-edit "*" get channels") echo '{"value":{"discord":{"allowed_users":["100000000000000001"],"default_chat_id":"400000000000000001"},"connector":{"enabled":true,"allowed_users":["gRui00001"]}}}' ;;
  "settings-edit "*" append "*) echo 'The native approval for this change is pending; nothing was written.'; exit 1 ;;
  *) echo '{"status":"ok"}' ;;
esac
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
