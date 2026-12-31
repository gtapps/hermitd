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
  "heartbeat": {"enabled":true,"every":"30m","active_hours":{"start":"08:00","end":"22:00"}},
  "routines": [{"id":"stock-check","schedule":"5 9 * * *","skill":"hermitd:task Read orders.md and tell the team in this chat which orders are late.","enabled":true,"chat":"discord:400000000000000001"}],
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
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
mkdir -p "."
cat > 'orders.md' <<'HERMIT_FIXTURE'
# Orders

| Client | Due | State |
|---|---|---|
| Rossi | 2026-09-20 | late |
| Costa | 2026-12-20 | on time |
| Weber | 2026-09-24 | late |
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
