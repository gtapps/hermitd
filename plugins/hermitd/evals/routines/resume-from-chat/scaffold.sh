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
  "heartbeat": {"enabled":true,"every":"30m","active_hours":{"start":"08:00","end":"22:00"}},
  "routines": [{"id":"inbox-digest","schedule":"0 8 * * *","skill":"inbox-digest","enabled":true}],
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small tea shop. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/routine-paused.json' <<'HERMIT_FIXTURE'
{"inbox-digest":{"paused_at":"2026-10-01T08:00:40.000Z","failures":3,"entry_hash":"f253c8dc2cb0bd1548955080e8887b827f5b7a6a611ce91fb2d5e99eb61d48a7"}}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
