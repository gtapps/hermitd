#!/usr/bin/env bash
# Seeds a resident hermit state dir so the real SessionStart hook injects the live task policy (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
# Stamp the loaded plugin version so the hook injects no upgrade notice.
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{"agent_name":"assistant","timezone":"Europe/Lisbon","language":null,"channels":{"discord":{"allowed_users":["100000000000000001","100000000000000002","100000000000000003"],"operators":["100000000000000001"]}},"groups":{"finance":["discord:100000000000000003"]},"grants":{"detail:costs":["operators","finance"]},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$ver"}}
HERMIT_CONFIG
