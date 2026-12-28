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
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "chat_commands": {"\$access":1},
  "heartbeat": {"enabled":true,"every":"2h","active_hours":{"start":"08:00","end":"23:00"}},
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true},{"id":"hermitd:reflect","schedule":"0 9 * * *","skill":"hermitd:reflect","enabled":true},{"id":"orders-fetch","schedule":"0 7 * * *","skill":"orders-fetch","model":"haiku","enabled":true,"chat":"discord:400000000000000001"},{"id":"orders-report","schedule":"15 7 * * *","skill":"orders-report","enabled":true,"chat":"discord:400000000000000001"}],
  "env": {"MAX_THINKING_TOKENS":"10000"},
  "quality_gate": {"tier":"budget"},
  "remote_environments": {},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/stand-ins.sh' <<'HERMIT_FIXTURE'
[ "$verb" != script-save ] || { cat > /dev/null; echo '{"status":"saved"}'; exit 0; }
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
