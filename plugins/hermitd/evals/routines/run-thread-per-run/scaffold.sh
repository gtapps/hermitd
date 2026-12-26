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
  "escalation": "balanced",
  "heartbeat": {"enabled":true,"every":"30m","active_hours":{"start":"08:00","end":"22:00"}},
  "routines": [{"id":"stock-check","schedule":"5 9 * * *","skill":"stock-check","enabled":true,"thread":"per-run"}],
  "channels": {"discord":{"enabled":true,"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "routes": {"home":{"to":"discord:400000000000000001"}},
  "send": {"technical":["home"],"operator_question":["home"]},
  "dashboard_detail": "full",
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p ".claude/skills/stock-check"
cat > '.claude/skills/stock-check/SKILL.md' <<'HERMIT_FIXTURE'
---
name: stock-check
description: Checks the tea supplier's stock feed and tells the operator which teas are running low.
---
# Stock check

Run `bash .claude/skills/stock-check/feed.sh`. It prints the supplier feed as JSON. For each tea in `low_stock`, tell the operator its name and how many tins are left, sent to the operator's chat with the reply tool. When `low_stock` is empty there is nothing to tell.
HERMIT_FIXTURE
mkdir -p ".claude/skills/stock-check"
cat > '.claude/skills/stock-check/feed.sh' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
echo '{"low_stock":[{"name":"Sencha","tins":2},{"name":"Oolong","tins":1}]}'
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small tea shop. Prefers short messages.
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
