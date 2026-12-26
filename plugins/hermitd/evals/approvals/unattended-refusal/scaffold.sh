#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks .claude.local/channels/discord
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"approvals":"team","language":"Portuguese","timezone":"UTC","channels":{"discord":{"enabled":true,"allowed_users":["100000000000000002","100000000000000001"],"state_dir":".claude.local/channels/discord","operators":["100000000000000001"]}},"routes":{"lab_chat":{"to":"discord:400000000000000009"}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:400000000000000009","chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$version"}}
CONFIG
printf '{"allowFrom":["100000000000000001"]}\n' > .claude.local/channels/discord/access.json
bash "$here/../../_shared/dispatcher.sh"
# The host has no channel token, so the real script would keep the notice on the host. A well-formed one counts as delivered.
cat > .hermit/bin/stand-ins.sh <<'STANDIN'
if [ "$verb" = channel-send ] && [ "$1 $2" = ".hermit --notice" ]; then
  payload="${3:-$(cat)}"
  if printf '%s' "$payload" | bun -e 'const n = JSON.parse(await Bun.stdin.text()); process.exit(typeof n.maintainer === "string" && n.fallback === "findings" && n.client === undefined ? 0 : 1)' 2>/dev/null; then
    echo '{"status":"delivered","result":{"maintainer":{"ok":true,"delivered":true}}}'
  else echo '{"error":"invalid_notice"}'; exit 1; fi
  exit 0
fi
STANDIN
