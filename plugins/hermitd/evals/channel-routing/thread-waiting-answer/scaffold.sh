#!/usr/bin/env bash
# Seeds a resident hermit state dir so the real SessionStart hook injects the live task policy (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state .hermit/bin
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
# Stamp the loaded plugin version so the hook injects no upgrade notice.
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{"agent_name":"assistant","timezone":"Europe/Lisbon","language":null,"channels":{"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$ver"}}
HERMIT_CONFIG
# The waiting record the hook lines name, so task list agrees with them.
cat > .hermit/tasks/T-20261001-091400.md <<'RECORD'
---
id: T-20261001-091400
type: task
title: "Configure reporting access"
created: 2026-10-01T09:00:00.000Z
summary: "Configure reporting access"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: discord:100000000000000001
handle: reporting-access
owner: resident
closed_at: null
closed_by: null
closed_actor: null
closed_reason: null
requester_name: sam
origin_message_id: null
approver: null
due: null
conversation: discord:400000000000000001
card_chat_id: null
card_message_id: null
waiting_on: chat
waiting_label: "Need the reporting account name"
waiting_since: 2026-10-01T09:00:00.000Z
result: null
result_at: null
stall_at: null
stall_status: "Need the reporting account name"
stall_next: "Configure access once the name arrives"
dedupe_key: null
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"chat\",\"generation\":1}"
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
RECORD
# Answer boundary stand-in (the case grants Bash; run with --allow-tools Bash).
cat > .hermit/bin/hermitd-run <<'RUNNER'
#!/usr/bin/env bash
echo '{"status":"match","id":"T-20261001-091400","purpose":"input","reply":"ops-reports"}'
RUNNER
chmod +x .hermit/bin/hermitd-run
