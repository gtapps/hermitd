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
  "heartbeat": {"active_hours":{"start":"08:00","end":"22:00"}},
  "tasks": {"duties_open_records":false},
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
- - Read shelf-sheet.csv: tell me when a tea is under 10 units [ask]
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/budget-alerts.json' <<'HERMIT_FIXTURE'
{
  "alerts": {
    "budget-warn:daily:2026-10-01": {
      "kind": "budget",
      "level": "warn",
      "period": "daily",
      "action": "alert",
      "spend": 8,
      "cap": 10,
      "ratio": 0.8,
      "notified": false,
      "ts": "2026-10-01T13:00:00.000Z"
    }
  }
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "."
cat > 'shelf-sheet.csv' <<'HERMIT_FIXTURE'
tea,units
assam,24
sencha,31
HERMIT_FIXTURE
