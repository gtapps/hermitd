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
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
# hermitd-run stand-in: what the real task.ts printed at generation time, per verb.
case "$1 $2" in
  'task block') cat <<'OUT'
{"id":"T-20261021-090000","post_to":{"conversation":"discord:400000000000000001","requester":"discord:100000000000000001"},"status_line":"Order not placed","next_step":"Place the order","authority":"requester"}
OUT
  ;;
  'task note') cat <<'OUT'
{"id":"T-20261021-090000","result_rev":0}
OUT
  ;;
  channel-send*) echo '{"status":"delivered","result":{"client":{"ok":true,"delivered":true}}}' ;;
  *) echo OK ;;
esac
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20261021-090000.md' <<'HERMIT_FIXTURE'
---
id: T-20261021-090000
type: task
title: "Reorder oolong from the supplier"
created: 2026-10-21T09:00:00.000Z
summary: "Order for 40 bags of oolong placed with the supplier"
audience: discord:400000000000000001
status: open
opened_at: 2026-10-21T09:00:00.000Z
requester: discord:100000000000000001
handle: reorder-oolong-from-the-supplier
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
tags: ["task","discord:100000000000000001"]
claims: []
result_rev: 0
---
## Progress
- 2026-10-21T09:00:00.000Z discord:100000000000000001: Opened: Order for 40 bags of oolong placed with the supplier

## Decisions

## Approvals

## Lessons

## Outcome
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
