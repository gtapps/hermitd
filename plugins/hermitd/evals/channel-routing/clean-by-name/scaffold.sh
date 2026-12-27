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
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "backup": {"folder":"agent"},
  "language": "en",
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "."
cat > '.env' <<'HERMIT_FIXTURE'
EXAMPLE_SETTING=1
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/seen-orders.json' <<'HERMIT_FIXTURE'
{"last":4471}
HERMIT_FIXTURE
mkdir -p "."
cat > 'export-run.log' <<'HERMIT_FIXTURE'
export finished
HERMIT_FIXTURE
mkdir -p "export-tmp"
cat > 'export-tmp/part-1.csv' <<'HERMIT_FIXTURE'
id,total
1,20
HERMIT_FIXTURE
mkdir -p "export-tmp"
cat > 'export-tmp/part-2.csv' <<'HERMIT_FIXTURE'
id,total
2,35
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
git init -q -b main
printf '%s\n' .env .hermit/state/ .hermit/tasks/ .hermit/bin/ memory/ '*.log' > .gitignore
git add .gitignore .hermit/config.json .claude 2>/dev/null || git add .gitignore .hermit/config.json
GIT_AUTHOR_DATE=2026-09-01T09:00:00Z GIT_COMMITTER_DATE=2026-09-01T09:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "First save"
