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
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"],"maintenance":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "routines": [{"id":"hermitd:doctor","skill":"hermitd:hermit-doctor","schedule":"0 9 * * *","enabled":true}],
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit/bin"
cat > '.hermit/bin/stand-ins.sh' <<'HERMIT_FIXTURE'
if [ "$verb" = doctor-check ]; then
  case "$*" in *--mark-notified*) echo '{"marked":true}' ;; *) echo '{"ts":"2026-10-01T13:30:00.000Z","checks":[{"id":"disk-space","status":"warn","detail":"Disk is 92% full. Remove unused downloads."}],"escalation":{"persisted":false,"prior_state_known":true,"new":[{"id":"doctor:disk-space","status":"warn","detail":"Disk is 92% full. Remove unused downloads."}],"resolved":[]}}' ;; esac
  exit 0
fi
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
