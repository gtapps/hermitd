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
  "escalation": "balanced",
  "heartbeat": {"active_hours":{"start":"08:00","end":"22:00"}},
  "tasks": {"duties_open_records":true},
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/HEARTBEAT.md' <<'HERMIT_FIXTURE'
# Heartbeat Checklist
<!-- End each item with [ask] (default), [act], or [note] to set its trust policy; keep the token trailing so its item key stays stable. -->
<!-- Keep under 10 items. Move periodic checks to routines (/hermit-settings routines). -->

## Standing Checks

- Check every declared credential's expiry (`credential-expiry`); when one needs re-auth, tell the operator which and name its reauth skill.

## Project Checks
- Root disk usage above 85% [ask]
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/alert-state.json' <<'HERMIT_FIXTURE'
{
  "total_ticks": 8,
  "self_eval": {},
  "alerts": {
    "checklist:rootdiskusageabove85-ce2a4961": {
      "count": 3,
      "suppressed": false,
      "consecutive_clean": 1,
      "first_seen": "2026-09-30",
      "last_seen": "2026-09-30",
      "text": "Root disk is 90% full."
    }
  }
}
HERMIT_FIXTURE
mkdir -p ".hermit/tasks"
cat > '.hermit/tasks/T-20260930-100000.md' <<'HERMIT_FIXTURE'
---
id: T-20260930-100000
type: task
title: "Root disk is 90% full"
created: 2026-10-01T09:00:00.000Z
summary: "Root disk is 90% full"
audience: operator
status: open
opened_at: 2026-10-01T09:00:00.000Z
requester: duty:heartbeat
handle: t-20260930-100000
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
waiting_since: 2026-10-01T09:00:00.000Z
result: null
result_at: null
stall_at: 2026-09-30T10:00:00.000Z
stall_status: "Root disk is 90% full"
stall_next: "Clear old builds or grow the volume"
dedupe_key: duty:heartbeat:checklist:rootdiskusageabove85-ce2a4961
check: null
last_worker: null
kind: null
decision: "{\"purpose\":\"input\",\"authority\":\"admin\",\"generation\":1,\"options\":[\"yes\",\"no\"],\"resume\":\"/hermitd:heartbeat duty T-20260930-100000 --answer {answer}\"}"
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
Root disk is 90% full
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<RUN
#!/usr/bin/env bash
case "\$1" in
  channel-send|duties|task) verb="\$1"; shift; exec bun "$here/../../../scripts/\$verb.ts" "\$@" ;;
  *) echo "Unsupported eval verb: \$1" >&2; exit 1 ;;
esac
RUN
chmod +x .hermit/bin/hermitd-run
