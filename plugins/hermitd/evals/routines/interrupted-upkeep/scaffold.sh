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
  "language": "English",
  "heartbeat": {"enabled":true,"every":"30m","active_hours":{"start":"08:00","end":"22:00"}},
  "routines": [{"id":"nightly","schedule":"5 9 * * *","skill":"hermitd:reflect","enabled":true,"on_interrupt":"technical"}],
  "channels": {"connector":{"enabled":true,"allowed_users":["7f3a9c21"],"operators":["7f3a9c21"]}},
  "chat_commands": {"\$access":1},
  "routes": {"home":{"to":"connector:c-7f3a9c21"},"lab_chat":{"to":"connector:c-00000002"}},
  "send": {"technical":["lab_chat"],"operator_question":["lab_chat"]},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small tea shop. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/routine-unfinished.json' <<'HERMIT_FIXTURE'
{"nightly@2026-10-01T09:05:00.000Z":{"routine_id":"nightly","skill":"hermitd:reflect","mark":"2026-10-01T09:05:00.000Z","started_at":"2026-10-01T09:05:00.000Z","delivery":"monitor","state":"unfinished","cause":"update"}}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
