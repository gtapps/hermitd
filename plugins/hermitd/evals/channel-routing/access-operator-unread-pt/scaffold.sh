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
  "channels": {"discord":{"allowed_users":["100000000000000001","100000000000000005"],"operators":["100000000000000001"],"state_dir":".claude.local/channels/discord"},"telegram":{"enabled":true,"state_dir":".claude.local/channels/telegram"}},
  "chat_commands": {"\$access":1},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude.local/channels/discord"
cat > '.claude.local/channels/discord/access.json' <<'HERMIT_FIXTURE'
{"dmPolicy":"allowlist","allowFrom":["100000000000000001","100000000000000006"],"groups":{"400000000000000005":{"requireMention":true,"allowFrom":["100000000000000001","100000000000000005"]}}}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
