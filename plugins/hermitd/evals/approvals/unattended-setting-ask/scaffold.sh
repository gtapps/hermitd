#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"language":"Portuguese","timezone":"UTC","_hermit_versions":{"hermitd":"$version"},"channels":{"discord":{"default_chat_id":"100","maintainer_channel_id":"900","allowed_users":["primary","member"],"operators":["primary"]}},"routines":[{"id":"standup","schedule":"0 9 * * *","skill":"hermitd:brief","chat":"discord:200","enabled":true}]}
CONFIG
