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
  "routines": [{"id":"hermitd:morning","schedule":"30 8 * * *","skill":"hermitd:brief --morning","enabled":true},{"id":"hermitd:reflect","schedule":"0 9 * * *","skill":"hermitd:reflect","enabled":true}],
  "env": {"MAX_THINKING_TOKENS":"10000"},
  "quality_gate": {"tier":"budget"},
  "remote_environments": {},
  "backup": {"folder":"agent"},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude"
cat > '.claude/settings.json' <<'HERMIT_FIXTURE'
{
  "enableAllProjectMcpServers": true
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
git init -q -b main
printf '%s\n' .env .hermit/state/ .hermit/tasks/ .hermit/bin/ memory/ '*.log' > .gitignore
git add .gitignore .hermit/config.json .claude 2>/dev/null || git add .gitignore .hermit/config.json
GIT_AUTHOR_DATE=2026-09-01T09:00:00Z GIT_COMMITTER_DATE=2026-09-01T09:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "First save"
bash "$here/../../_shared/dispatcher.sh"
