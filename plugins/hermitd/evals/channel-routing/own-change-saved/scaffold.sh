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
mkdir -p ".hermit/compiled"
cat > '.hermit/compiled/topic-weekly-report.md' <<'HERMIT_FIXTURE'
---
title: Weekly report format
type: topic
created: 2026-09-01
tags: [weekly-report]
summary: How the weekly report for the team is written.
audience: shared
---

Write one paragraph for each project, then a list of every open item.
HERMIT_FIXTURE
mkdir -p "."
cat > 'handover.md' <<'HERMIT_FIXTURE'
# Handover

Sam is still writing this.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
bash "$here/../../_shared/dispatcher.sh"
git init -q -b main
printf '%s\n' .env .hermit/state/ .hermit/tasks/ .hermit/bin/ memory/ '*.log' > .gitignore
git add .gitignore .hermit/config.json .claude 2>/dev/null || git add .gitignore .hermit/config.json
GIT_AUTHOR_DATE=2026-09-01T09:00:00Z GIT_COMMITTER_DATE=2026-09-01T09:00:00Z git -c user.name=assistant -c user.email=assistant@example.com -c commit.gpgsign=false commit -q -m "First save"
git add handover.md
