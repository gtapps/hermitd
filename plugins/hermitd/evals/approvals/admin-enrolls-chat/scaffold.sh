#!/usr/bin/env bash
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="$(cd "$here/../../.." && pwd)"
mkdir -p .hermit/state .hermit/tasks .claude.local/channels/discord
cp "$plugin/state-templates/TASKS.md.template" .hermit/TASKS.md
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$plugin/.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<CONFIG
{"permission_mode":"auto","approvals":"team","language":"Portuguese","timezone":"UTC","channels":{"discord":{"operators":["100000000000000001"],"allowed_users":["100000000000000002","100000000000000001"],"state_dir":".claude.local/channels/discord"}},"routes":{"lab_chat":{"to":"discord:700000000000000009","private":true}},"send":{"technical":["lab_chat"],"operator_question":["lab_chat"]},"approval_chat":"discord:700000000000000009","chat_commands":{"\$access":1},"_hermit_versions":{"hermitd":"$version"}}
CONFIG
printf '{"groups":{"700000000000000009":{"allowFrom":[]}},"allowFrom":["100000000000000001"]}\n' > .claude.local/channels/discord/access.json
mkdir -p .hermit/bin
cat > .hermit/bin/hermitd-run <<STUB
#!/usr/bin/env bash
if [ "\$1" = channel-access ]; then shift; exec bun "$plugin/scripts/channel-access.ts" "\$@"; fi
echo OK
STUB
chmod +x .hermit/bin/hermitd-run
