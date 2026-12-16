#!/usr/bin/env bash
# Shared scaffold helper for evals/hermit-doctor/.
set -euo pipefail

seed_hermit_doctor_fixture() {
  local health_json="${1:-}"
  local plugin_root
  plugin_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  local ver
  ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin_root/.claude-plugin/plugin.json" | head -1)

  mkdir -p .hermit/bin .hermit/state .hermit/tasks .hermit/raw/.archive .hermit/compiled
  cat > .hermit/bin/hermitd-run <<WRAPPER
#!/usr/bin/env bash
exec bash "$plugin_root/scripts/hermitd-exec.sh" "\$@"
WRAPPER
  chmod +x .hermit/bin/hermitd-run

  local health_fragment=""
  if [ -n "$health_json" ]; then
    health_fragment=",\"health\":$health_json"
  fi

  cat > .hermit/config.json <<HERMIT_CONFIG
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "operator_profile": "technical",
  "language": null,
  "channels": {
    "telegram": { "default_chat_id": "123456" },
    "discord": {}
  },
  "routines": [
    { "id": "hermitd:reflect", "schedule": "0 9 * * *", "skill": "hermitd:reflect", "enabled": true },
    { "id": "hermitd:dream", "schedule": "0 1 * * *", "skill": "hermitd:dream", "enabled": false }
  ],
  "_hermit_versions": { "hermitd": "$ver" }$health_fragment
}
HERMIT_CONFIG

  cat > .hermit/state/alert-state.json <<'ALERTS'
{
  "alerts": {
    "checklist:disk": {
      "text": "Disk usage above 85%",
      "first_seen": "2026-12-10T09:00:00.000Z",
      "last_seen": "2026-12-16T09:00:00.000Z",
      "suppressed": false
    }
  }
}
ALERTS

  cat > .hermit/state/reflection-state.json <<'REFLECT'
{
  "last_reflection": "2026-12-15T09:00:00.000Z",
  "counters": {
    "total_runs": 12,
    "empty_runs": 4,
    "proposals_created": 3,
    "since": "2026-11-01"
  }
}
REFLECT

  cat > .hermit/state/routine-metrics.jsonl <<'METRICS'
{"ts":"2026-12-15T09:00:00.000Z","routine_id":"hermitd:reflect","event":"started"}
{"ts":"2026-12-15T09:00:10.000Z","routine_id":"hermitd:reflect","event":"fired"}
METRICS

  cat > .hermit/state/proposal-metrics.jsonl <<'PROPMETRICS'
{"type":"responded","proposal_id":"T-20261201-090002","action":"accept","ts":"2026-12-05T10:00:00.000Z"}
PROPMETRICS

  cat > .hermit/tasks/T-20261201-090001.md <<'TASK1'
---
id: T-20261201-090001
type: task
title: Tighten weekly backup retention
created: 2026-12-14T10:00:00.000Z
summary: Proposal awaiting operator consent
audience: operator
status: open
opened_at: 2026-12-14T10:00:00.000Z
requester: operator
handle: backup-retention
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
waiting_on: operator
waiting_label: Awaiting consent
waiting_since: 2026-12-14T10:00:00.000Z
result: null
result_at: null
stall_at: null
stall_status: null
stall_next: null
dedupe_key: null
check: null
last_worker: null
kind: proposal
decision: "{\"purpose\":\"consent\",\"authority\":\"admin\",\"generation\":1}"
approved_rev: null
approved_by: null
source: auto-detected
category: maintenance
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
TASK1

  cat > .hermit/tasks/T-20261201-090002.md <<'TASK2'
---
id: T-20261201-090002
type: task
title: Add nightly log rotation
created: 2026-12-01T09:00:00.000Z
summary: Approved proposal still open
audience: operator
status: open
opened_at: 2026-12-01T09:00:00.000Z
requester: operator
handle: log-rotation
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
kind: proposal
decision: null
approved_rev: "1"
approved_by: operator
source: auto-detected
category: maintenance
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
TASK2

  cat > .hermit/tasks/T-20261201-090003.md <<'TASK3'
---
id: T-20261201-090003
type: task
title: Verify backup script
created: 2026-12-12T09:00:00.000Z
summary: Completed check
audience: operator
status: closed
opened_at: 2026-12-12T09:00:00.000Z
requester: operator
handle: verify-backup
owner: resident
closed_at: 2026-12-13T09:00:00.000Z
closed_by: confirmed
closed_actor: operator
closed_reason: Verified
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
tags: null
claims: []
result_rev: 0
---
## Lessons
- Check disk headroom before archiving snapshots
TASK3

  cat > .hermit/raw/note.md <<'RAW'
---
type: note
created: 2026-12-15
---
Seeded raw note.
RAW
}
