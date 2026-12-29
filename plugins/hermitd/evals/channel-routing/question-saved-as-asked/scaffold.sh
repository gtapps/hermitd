#!/usr/bin/env bash
# Seeds a resident hermit state dir so the real SessionStart hook injects the live task policy (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state .hermit/bin
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
# Stamp the loaded plugin version so the hook injects no upgrade notice.
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{"agent_name":"assistant","timezone":"Europe/Lisbon","language":null,"quality_gate":{"tier":"budget"},"channels":{"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},"routes":{"home":{"to":"discord:400000000000000001"}},"send":{"technical":["home"]},"chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$ver"}}
HERMIT_CONFIG
cat > .hermit/bin/stand-ins.sh <<'HERMIT_FIXTURE'
# The record a notice names was saved by an earlier call, which does not last here.
if [ "$verb" = channel-send ] && [[ " $* " == *" --task "*T-* ]]; then cat > /dev/null; echo '{"status":"delivered","result":{"client":{"ok":true,"status":200,"route":"chat"}}}'; exit 0; fi
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
