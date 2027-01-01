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
  'upgrade-attempt summary') echo '{"notes":[{"text":"Who may run each protected command did not carry over from the old settings: `git commit --no-verify` and `git push --force` now take an operator. To open one to members, add it under `grants` in `.hermit/config.json`.","maintainer_only":true},{"text":"Nobody is named to run the agent from Discord. On the host, run `hermitd run settings-edit .hermit/config.json set channels.discord.operators '\''[\"<user id>\"]'\''`.","maintainer_only":true,"host_command":true,"operator_action":true}],"next":null}'; exit 0 ;;
  'upgrade-attempt event') echo '{"status":"delivered","reported":true}'; exit 0 ;;
esac
STAND_INS
