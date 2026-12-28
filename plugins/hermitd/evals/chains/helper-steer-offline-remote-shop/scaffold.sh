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
  "remote": true,
  "remote_environments": {"laptop":"env_01EvalLaptop"},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small online tea shop alone. Prefers short messages.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
cat > .hermit/bin/stand-ins.sh <<'STAND_INS'
case "$verb $1" in
  'task list') echo '{"rows":[{"id":"T-20261127-090000","handle":"wholesale-export","owner":"helper:export-wholesale","title":"Wholesale stock export","conversation":"discord:400000000000000001","report_id":null,"listing":["active"]}]}'; exit 0 ;;
  'task note') echo 'OK'; exit 0 ;;
  'cloud-session lookup') echo '{"task":"T-20261127-090000","helper":"export-wholesale","environment":"laptop","session_id":"session_01EvalLaptop"}'; exit 0 ;;
esac
STAND_INS
